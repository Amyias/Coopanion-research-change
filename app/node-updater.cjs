/**
 * The update check and the download over Node's https instead of Electron's network stack. Chromium's
 * connections to github.com time out on machines where something intercepts TLS for programs that are
 * not browsers (a security product, for one); Node reaches the same hosts, so the work happens here and
 * only the install is handed back to the app.
 *
 * The release API answers everything the check needs — the version in its tag and, for each asset, its
 * size and sha256 digest — so nothing is fetched from github.com before a download is actually due.
 * An older answer without a digest falls back to the release's latest.yml (electron-builder's file),
 * which then has to be fetched from the same host.
 *
 * GitHub answers the API 60 times an hour per network address without a login and refuses the rest
 * (403 or 429). A refused check reads that file from the releases page instead, which has no such limit.
 *
 * Requests can go through an HTTP proxy: the app resolves the system proxy per URL (Electron's
 * resolveProxy) and the environment variables HTTPS_PROXY / HTTP_PROXY / ALL_PROXY are the fallback.
 * HTTPS through a proxy uses a CONNECT tunnel; NO_PROXY skips the proxy for matching hosts.
 *
 * The returned object is the surface manageUpdates (updater.cjs) drives: checkForUpdates,
 * downloadUpdate, quitAndInstall.
 */
const { createHash } = require('node:crypto');
const { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { get: httpsGet, request: httpsRequest } = require('node:https');
const { get: httpGet, request: httpRequest } = require('node:http');

const USER_AGENT = 'coopanion-updater';
/** How long a request may wait for the response headers; the body is read with its own idle timeout. */
const REQUEST_TIMEOUT_MS = 20_000;
/** The longest gap between two body chunks before a download fails. */
const BODY_IDLE_MS = 60_000;
const MAX_REDIRECTS = 5;

/** The repository and the cache directory name electron-builder wrote into app-update.yml. */
function releaseSource(file) {
  const fallback = { owner: 'Amyias', repo: 'Coopanion-research-change', cacheDirName: 'coopanion-updater' };
  if (!existsSync(file)) return fallback;
  const read = (key) => new RegExp(`^\\s*${key}:\\s*(\\S+)\\s*$`, 'm').exec(readFileSync(file, 'utf8'))?.[1] ?? null;
  return {
    owner: read('owner') ?? fallback.owner,
    repo: read('repo') ?? fallback.repo,
    cacheDirName: read('updaterCacheDirName') ?? fallback.cacheDirName,
  };
}

/** 1.2.10 above 1.2.9; an unparsable side never counts as newer. */
function isNewer(candidate, current) {
  const parts = (value) => {
    const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(value));
    return match ? match.slice(1).map(Number) : null;
  };
  const left = parts(candidate);
  const right = parts(current);
  if (!left || !right) return false;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

/** The setup this machine's processor runs: the arm64 build on an Arm build, the plain one elsewhere. */
function installerFor(assets, arch) {
  const arm = String(arch) === 'arm64';
  return assets.find((asset) => {
    const name = String(asset.name);
    if (!/\.exe$/i.test(name) || name.endsWith('.blockmap')) return false;
    return arm ? /-arm64\.exe$/i.test(name) : !/-arm64\.exe$/i.test(name);
  });
}

/** The channel file electron-builder writes for this processor. */
function channelName(arch) {
  return String(arch) === 'arm64' ? 'latest-arm64.yml' : 'latest.yml';
}

/** The fields of latest.yml this updater reads; the first file is the setup it downloads. */
function channelInfo(text) {
  const version = /^version:\s*(\S+)\s*$/m.exec(text)?.[1];
  const url = /^\s*-\s*url:\s*(\S+)\s*$/m.exec(text)?.[1];
  const sha512 = /^\s*sha512:\s*(\S+)\s*$/m.exec(text)?.[1];
  const size = Number(/^\s*size:\s*(\d+)\s*$/m.exec(text)?.[1]);
  if (!version || !url || !sha512 || !Number.isInteger(size)) throw new Error('latest.yml is not usable');
  return { version, url, sha512, size };
}

/** A cancellation handle with the shape manageUpdates expects. */
function cancellationToken() {
  const listeners = [];
  const token = {
    cancelled: false,
    cancel() {
      token.cancelled = true;
      for (const listener of listeners.splice(0)) listener();
    },
    onCancel(listener) {
      if (token.cancelled) listener();
      else listeners.push(listener);
    },
  };
  return token;
}

/** Whether NO_PROXY's comma-separated entries exempt host. */
function noProxyMatch(host, list) {
  return String(list).split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean).some((entry) => {
    if (entry === '*') return true;
    const clean = entry.replace(/:\d+$/, '').replace(/^\./, '');
    return host === clean || host.endsWith(`.${clean}`);
  });
}

/** The proxy URL for url from the environment (HTTPS_PROXY/HTTP_PROXY/ALL_PROXY/NO_PROXY), or null for direct. */
function envProxy(url, env = process.env) {
  let target;
  try { target = new URL(url); } catch { return null; }
  const no = env.NO_PROXY ?? env.no_proxy ?? '';
  if (no && noProxyMatch(target.hostname.toLowerCase(), no)) return null;
  const pickVar = (...names) => names.map((name) => env[name]).find(Boolean);
  const raw = target.protocol === 'https:'
    ? pickVar('HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy')
    : pickVar('HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy');
  if (!raw) return null;
  try {
    const value = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
    return new URL(value).href;
  } catch {
    return null;
  }
}

/**
 * The proxy for url: none for a host NO_PROXY exempts, else the environment's, else what `system` answers.
 * @param {string} url
 * @param {(url: string) => Promise<string | null>} system
 */
async function proxyFor(url, system, env = process.env) {
  if (noProxyMatch(new URL(url).hostname.toLowerCase(), env.NO_PROXY ?? env.no_proxy ?? '')) return null;
  return envProxy(url, env) ?? system(url);
}

/**
 * One response for url through proxyUrl (or direct). The deadline covers the wait for headers; the body
 * is read by the caller with its own idle timeout. Supports HTTP proxies with or without credentials.
 */
function openResponse(url, proxyUrl, token, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer;
    let req;
    let tunnel;
    const cleanup = () => clearTimeout(timer);
    const fail = (error) => {
      if (done) return;
      done = true;
      cleanup();
      try { req?.destroy(); } catch { /* already gone */ }
      try { tunnel?.destroy(); } catch { /* already gone */ }
      reject(error);
    };
    const succeed = (res) => {
      if (done) { res.resume(); return; }
      done = true;
      cleanup();
      resolve(res);
    };
    timer = setTimeout(() => fail(new Error(`${url} timed out`)), timeoutMs);
    token?.onCancel(() => fail(new Error('cancelled')));
    const headers = { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' };
    try {
      const target = new URL(url);
      if (!proxyUrl) {
        const client = target.protocol === 'https:' ? httpsGet : httpGet;
        req = client(url, { headers }, (res) => succeed(res));
        req.on('error', fail);
        return;
      }
      const proxy = new URL(proxyUrl);
      if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') throw new Error(`the proxy scheme ${proxy.protocol} is not supported`);
      const proxySecure = proxy.protocol === 'https:';
      const proxyRequest = proxySecure ? httpsRequest : httpRequest;
      const proxyTarget = {
        agent: false, host: proxy.hostname, port: Number(proxy.port) || (proxySecure ? 443 : 80),
        ...(proxySecure ? { servername: proxy.hostname } : {}),
      };
      const proxyHeaders = { ...headers };
      if (proxy.username || proxy.password) {
        const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
        proxyHeaders['Proxy-Authorization'] = `Basic ${Buffer.from(credentials).toString('base64')}`;
      }
      if (target.protocol === 'http:') {
        req = proxyRequest({
          ...proxyTarget, method: 'GET', path: url,
          headers: { ...proxyHeaders, Host: target.host },
        }, (res) => succeed(res));
        req.on('error', fail);
        req.end();
        return;
      }
      const targetPort = Number(target.port) || 443;
      tunnel = proxyRequest({
        ...proxyTarget, method: 'CONNECT',
        path: `${target.hostname}:${targetPort}`,
        headers: { ...proxyHeaders, Host: `${target.hostname}:${targetPort}` },
      });
      tunnel.on('connect', (res, socket) => {
        if (res.statusCode !== 200) { socket.destroy(); fail(new Error(`proxy CONNECT -> HTTP ${res.statusCode}`)); return; }
        if (done) { socket.destroy(); return; }
        req = httpsGet(url, { headers, socket, agent: false, servername: target.hostname }, (response) => succeed(response));
        req.on('error', fail);
      });
      tunnel.on('error', fail);
      tunnel.end();
    } catch (error) {
      fail(error);
    }
  });
}

/** One GET, following redirects; the caller reads the returned response stream. */
async function request(url, token, options = {}, redirects = MAX_REDIRECTS) {
  if (token?.cancelled) throw new Error('cancelled');
  const proxyUrl = await options.proxy(url);
  if (token?.cancelled) throw new Error('cancelled');
  const res = await openResponse(url, proxyUrl, token, options.timeoutMs);
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
    res.resume();
    return request(new URL(res.headers.location, url).href, token, options, redirects - 1);
  }
  if (status !== 200) {
    res.resume();
    throw Object.assign(new Error(`${url} -> HTTP ${status}`), { status });
  }
  return res;
}

async function requestText(url, token, options) {
  const res = await request(url, token, options);
  res.setTimeout(BODY_IDLE_MS, () => res.destroy(new Error(`${url} timed out`)));
  token?.onCancel(() => res.destroy(new Error('cancelled')));
  const chunks = [];
  for await (const chunk of res) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function requestJson(url, token, options) {
  return JSON.parse(await requestText(url, token, options));
}

/** Removes the files in the pending directory except the installer at `keep`. */
function prunePending(dir, keep = null) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const entry of entries) {
    if (join(dir, entry) === keep) continue;
    try { rmSync(join(dir, entry), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

/** Streams url into file.partial while hashing it; a cancelled or failed transfer leaves nothing behind. */
async function downloadTo(url, file, token, algorithm = 'sha512', options = {}) {
  const partial = `${file}.partial`;
  rmSync(partial, { force: true });
  const hash = createHash(algorithm);
  const res = await request(url, token, options);
  const out = createWriteStream(partial);
  let size = 0;
  let failed = false;
  try {
    await new Promise((resolve, reject) => {
      res.on('data', (chunk) => {
        size += chunk.length;
        hash.update(chunk);
        if (!out.write(chunk)) res.pause();
      });
      out.on('drain', () => res.resume());
      res.on('end', resolve);
      res.on('error', reject);
      out.on('error', reject);
      res.setTimeout(BODY_IDLE_MS, () => res.destroy(new Error('the download stalled')));
      token?.onCancel(() => { res.destroy(new Error('cancelled')); reject(new Error('cancelled')); });
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await new Promise((done) => out.end(done));
    if (failed) rmSync(partial, { force: true });
  }
  if (token?.cancelled) { rmSync(partial, { force: true }); throw new Error('cancelled'); }
  return { file: partial, size, digest: algorithm === 'sha256' ? hash.digest('hex') : hash.digest('base64'), algorithm };
}

/**
 * The updater object manageUpdates drives. log writes one line to updater.log; spawn is
 * child_process.spawn, injected so a test can read the install command instead of running it.
 * proxy resolves a URL to an HTTP proxy URL or null; it defaults to the environment variables.
 */
function createNodeUpdater(options) {
  const {
    owner, repo, currentVersion, cacheDir, installDir,
    log = () => {}, spawn, arch = process.arch, proxy = envProxy, requestTimeoutMs = REQUEST_TIMEOUT_MS,
    releaseApi = `https://api.github.com/repos/${owner}/${repo}/releases/latest`,
    releasePage = `https://github.com/${owner}/${repo}/releases`,
  } = options;
  let lastCheck = null;
  let ready = null;
  const reqOptions = { proxy, timeoutMs: requestTimeoutMs };

  /** What the download is checked against: the asset's sha256 from the API, or the processor's channel file. */
  const verification = async (assets, installer) => {
    const digest = typeof installer.digest === 'string' ? installer.digest.replace(/^sha256:/, '') : '';
    if (digest) return { algorithm: 'sha256', expected: digest };
    const file = channelName(arch);
    const channelAsset = assets.find((asset) => asset.name === file);
    if (!channelAsset) throw new Error(`the release states no digest for its installer (${file})`);
    const channel = channelInfo(await requestText(channelAsset.browser_download_url, null, reqOptions));
    return { algorithm: 'sha512', expected: channel.sha512 };
  };

  /** The latest release as the API states it; `check` gives what its installer is verified against. */
  const latestFromApi = async () => {
    const release = await requestJson(releaseApi, null, reqOptions);
    const version = String(release.tag_name ?? '').replace(/^v/, '');
    if (!version) throw new Error('the latest release has no tag');
    const assets = Array.isArray(release.assets) ? release.assets : [];
    const installer = installerFor(assets, arch);
    if (!installer) throw new Error(`the latest release has no installer for ${arch}`);
    return { version, name: installer.name, url: installer.browser_download_url, size: installer.size, check: () => verification(assets, installer) };
  };

  /** The same from the processor's channel file on the releases page. */
  const latestFromPage = async () => {
    const { version, url: name, sha512, size } = channelInfo(await requestText(`${releasePage}/latest/download/${channelName(arch)}`, null, reqOptions));
    return { version, name, url: `${releasePage}/download/v${version}/${name}`, size, check: async () => ({ algorithm: 'sha512', expected: sha512 }) };
  };

  const checkForUpdates = async () => {
    log('info', `checking for update as ${currentVersion}`);
    try {
      const { version, name, url, size, check: checkOf } = await latestFromApi().catch((error) => {
        if (error.status !== 403 && error.status !== 429) throw error;
        log('warn', `${error.message}, reading the releases page instead`);
        return latestFromPage();
      });
      log('info', `latest release ${version}, ${name} ${size} bytes`);
      if (!isNewer(version, currentVersion)) {
        lastCheck = null;
        // up to date: an installer left in the cache is for an older version, unless this run downloaded it to install on quit
        prunePending(join(cacheDir, 'pending'), ready?.file);
        return { isUpdateAvailable: false, updateInfo: { version: currentVersion } };
      }
      const check = await checkOf();
      const result = {
        isUpdateAvailable: true,
        updateInfo: { version, name, url, size, ...check },
        cancellationToken: cancellationToken(),
      };
      lastCheck = result;
      return result;
    } catch (error) {
      log('error', `check failed: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
  };

  const downloadUpdate = async (token) => {
    if (!lastCheck?.isUpdateAvailable) throw new Error('no update was checked for');
    const { version, name, url, size, algorithm, expected } = lastCheck.updateInfo;
    const pendingDir = join(cacheDir, 'pending');
    mkdirSync(pendingDir, { recursive: true });
    const file = join(pendingDir, name);
    // the installer that is ready stays until this one is verified: it still installs on quit if this download fails
    prunePending(pendingDir, ready?.file);
    log('info', `downloading ${version} from ${url}`);
    let got;
    try {
      got = await downloadTo(url, file, token, algorithm, reqOptions);
    } catch (error) {
      log('error', `download failed: ${error instanceof Error ? error.message : error}`);
      throw error;
    }
    if (got.size !== size) {
      rmSync(got.file, { force: true });
      throw new Error(`downloaded ${got.size} bytes, expected ${size}`);
    }
    if (got.digest !== expected) {
      rmSync(got.file, { force: true });
      throw new Error('downloaded file does not match the release sha');
    }
    renameSync(got.file, file);
    ready = { file, version };
    prunePending(pendingDir, file);
    log('info', `${version} downloaded to ${file}`);
    return [file];
  };

  const quitAndInstall = (silent, runAfter) => {
    if (!ready) return;
    // no --updated: this setup aborts (exit 2) when the flag is passed; /S plus --force-run installs
    // silently into the running program's directory and starts it again.
    const args = [...(silent ? ['/S'] : []), ...(runAfter ? ['--force-run'] : []), `/D=${installDir}`];
    log('info', `installing ${ready.version}: ${ready.file} ${args.join(' ')}`);
    const setup = spawn(ready.file, args, { detached: true, stdio: 'ignore', windowsHide: true });
    // the file can be gone by now (a security product took it): without a listener the error would crash the app
    setup.on('error', (error) => log('error', `the installer did not start: ${error.message}`));
    setup.unref();
    ready = null;
  };

  return { autoDownload: false, autoInstallOnAppQuit: false, checkForUpdates, downloadUpdate, quitAndInstall };
}

module.exports = { createNodeUpdater, channelInfo, channelName, installerFor, isNewer, releaseSource, cancellationToken, envProxy, proxyFor };
