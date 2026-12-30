/**
 * The Node-backed update check, download and install command: a real local release server, a real
 * temporary cache, and a spawn that records instead of installing.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { spawn as realSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { createNodeUpdater, channelInfo, envProxy, proxyFor, isNewer, releaseSource, cancellationToken } = require('../app/node-updater.cjs');
const { manageUpdates } = require('../app/updater.cjs');

const installers = [];
const closing = [];
afterEach(() => {
  for (const close of closing.splice(0)) close();
  installers.splice(0);
});

/**
 * A release answer, and optionally its latest.yml and installer, served from a real local server.
 * `digest: false` models an older API answer without digests, where latest.yml has to be read.
 */
async function releaseServer(options = {}) {
  const version = options.version ?? '1.1.0';
  const body = options.body ?? Buffer.from('installer-bytes');
  const name = `Coopanion-Setup-${version}.exe`;
  const sha512 = createHash('sha512').update(body).digest('base64');
  const sha256 = options.digest ?? createHash('sha256').update(body).digest('hex');
  const withDigest = options.digest !== false;
  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === '/api/latest') {
      const installer = { name, size: body.length, browser_download_url: `${base}/installer` };
      if (withDigest) installer.digest = `sha256:${sha256}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        tag_name: `v${version}`,
        assets: [{ name: 'latest.yml', browser_download_url: `${base}/latest.yml` }, installer],
      }));
      return;
    }
    if (req.url === '/latest.yml') {
      res.writeHead(200, { 'Content-Type': 'text/yaml' });
      res.end(`version: ${version}\nfiles:\n  - url: ${name}\n    sha512: ${sha512}\n    size: ${body.length}\npath: ${name}\n`);
      return;
    }
    if (req.url === '/installer' && options.redirect) {
      res.writeHead(302, { Location: '/installer-real' });
      res.end();
      return;
    }
    if (req.url === '/installer' || req.url === '/installer-real') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  closing.push(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, apiBase: `${base}/api/latest`, body, sha256, name };
}

let cache;
function updaterFor(base, apiBase, currentVersion = '1.0.0', extra = {}) {
  cache = mkdtempSync(join(tmpdir(), 'coo-node-updater-'));
  closing.push(() => rmSync(cache, { recursive: true, force: true }));
  return createNodeUpdater({
    owner: 'Amyias', repo: 'coopanion', currentVersion,
    cacheDir: cache, installDir: 'D:\\Coopanion', releaseApi: apiBase,
    // the fixture builds are the plain (x64) setup, whatever machine runs the tests
    arch: 'x64',
    spawn: (file, args) => { installers.push({ file, args }); return { on() {}, unref() {} }; },
    ...extra,
  });
}

describe('the Node updater', () => {
  it('compares released versions', () => {
    expect(isNewer('1.2.10', '1.2.9')).toBe(true);
    expect(isNewer('v0.2.17', '0.2.16')).toBe(true);
    expect(isNewer('1.2.9', '1.2.10')).toBe(false);
    expect(isNewer('1.2.9', '1.2.9')).toBe(false);
    expect(isNewer('nightly', '1.2.9')).toBe(false);
  });

  it('reads a release channel file, for an answer that states no digest', () => {
    expect(channelInfo('version: 0.2.17\nfiles:\n  - url: Setup.exe\n    sha512: abc=\n    size: 42\n')).toEqual({ version: '0.2.17', url: 'Setup.exe', sha512: 'abc=', size: 42 });
    expect(() => channelInfo('version: 0.2.17\n')).toThrow('latest.yml is not usable');
  });

  it('reads the repository and cache name from app-update.yml, falling back when it is absent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coo-app-update-'));
    closing.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'app-update.yml');
    expect(releaseSource(file)).toMatchObject({ owner: 'Amyias', repo: 'Coopanion-research-change' });
    writeFileSync(file, 'owner: someone\nrepo: something\nprovider: github\nupdaterCacheDirName: my-updater\n');
    expect(releaseSource(file)).toEqual({ owner: 'someone', repo: 'something', cacheDirName: 'my-updater' });
  });

  it('writes what it does, so a check that fails cannot pass unnoticed', async () => {
    const server = await releaseServer();
    const lines = [];
    const updater = updaterFor(server.base, server.apiBase, '1.0.0', { log: (level, message) => lines.push(`${level} ${message}`) });
    await updater.checkForUpdates();
    expect(lines[0]).toMatch(/^info checking for update as 1\.0\.0$/);
    expect(lines.some((line) => line.includes('latest release 1.1.0, Coopanion-Setup-1.1.0.exe'))).toBe(true);
  });

  it('takes version, size and sha256 from the release answer, without fetching latest.yml', async () => {
    const server = await releaseServer();
    const updater = updaterFor(server.base, server.apiBase);
    const result = await updater.checkForUpdates();
    expect(result.isUpdateAvailable).toBe(true);
    expect(result.updateInfo).toMatchObject({ version: '1.1.0', name: server.name, size: server.body.length, algorithm: 'sha256', expected: server.sha256 });
    const [file] = await updater.downloadUpdate(result.cancellationToken);
    expect(readFileSync(file)).toEqual(server.body);
    expect(file).toBe(join(cache, 'pending', server.name));
  });

  it('falls back to latest.yml when the answer states no digest', async () => {
    const server = await releaseServer({ digest: false });
    const updater = updaterFor(server.base, server.apiBase);
    const result = await updater.checkForUpdates();
    expect(result.updateInfo.algorithm).toBe('sha512');
    const [file] = await updater.downloadUpdate(result.cancellationToken);
    expect(readFileSync(file)).toEqual(server.body);
  });

  it.each([403, 429])('reads the releases page when the API refuses with %i, and verifies the download against its channel file', async (status) => {
    const body = Buffer.from('installer-bytes');
    const files = { x64: 'Coopanion-Setup-1.1.0.exe', arm64: 'Coopanion-Setup-1.1.0-arm64.exe' };
    const channel = (name) => `version: 1.1.0\nfiles:\n  - url: ${name}\n    sha512: ${createHash('sha512').update(body).digest('base64')}\n    size: ${body.length}\npath: ${name}\n`;
    const answers = {
      '/releases/latest/download/latest.yml': channel(files.x64),
      '/releases/latest/download/latest-arm64.yml': channel(files.arm64),
      [`/releases/download/v1.1.0/${files.x64}`]: body,
      [`/releases/download/v1.1.0/${files.arm64}`]: body,
    };
    const server = createServer((req, res) => {
      if (req.url === '/api/latest') res.writeHead(status).end('{"message":"API rate limit exceeded"}');
      else if (answers[req.url]) res.end(answers[req.url]);
      else res.writeHead(404).end();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    closing.push(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const arch of ['x64', 'arm64']) {
      const updater = updaterFor(base, `${base}/api/latest`, '1.0.0', { arch, releasePage: `${base}/releases` });
      const result = await updater.checkForUpdates();
      expect(result.updateInfo).toMatchObject({ version: '1.1.0', name: files[arch], size: body.length });
      const [file] = await updater.downloadUpdate(result.cancellationToken);
      expect(readFileSync(file)).toEqual(body);
    }
    const current = updaterFor(base, `${base}/api/latest`, '1.1.0', { releasePage: `${base}/releases` });
    expect((await current.checkForUpdates()).isUpdateAvailable).toBe(false);
  });

  /** A release carrying both processor builds and both channel files; `digests` adds sha256 to the assets. */
  async function dualReleaseServer({ digests = true, sha512 = { x64: 'x64-sha', arm64: 'arm64-sha' } } = {}) {
    const body = Buffer.from('installer-bytes');
    const sha256 = createHash('sha256').update(body).digest('hex');
    const server = createServer((req, res) => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const asset = (name, url) => ({ name, size: body.length, browser_download_url: `${base}${url}`, ...(digests ? { digest: `sha256:${sha256}` } : {}) });
      if (req.url === '/api/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tag_name: 'v1.1.0', assets: [
          asset('latest-arm64.yml', '/latest-arm64.yml'),
          asset('latest.yml', '/latest.yml'),
          asset('Coopanion-Setup-1.1.0-arm64.exe', '/setup-arm64'),
          asset('Coopanion-Setup-1.1.0.exe', '/setup'),
        ] }));
        return;
      }
      const arm = req.url === '/latest-arm64.yml';
      if (arm || req.url === '/latest.yml') {
        const name = arm ? 'Coopanion-Setup-1.1.0-arm64.exe' : 'Coopanion-Setup-1.1.0.exe';
        res.writeHead(200, { 'Content-Type': 'text/yaml' });
        res.end(`version: 1.1.0\nfiles:\n  - url: ${name}\n    sha512: ${arm ? sha512.arm64 : sha512.x64}\n    size: ${body.length}\npath: ${name}\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    closing.push(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    return { apiBase: `${base}/api/latest`, base };
  }

  it('downloads the setup for the processor it runs on, whichever asset sorts first', async () => {
    const server = await dualReleaseServer();
    for (const [arch, name] of [['x64', 'Coopanion-Setup-1.1.0.exe'], ['arm64', 'Coopanion-Setup-1.1.0-arm64.exe']]) {
      const updater = updaterFor(server.base, server.apiBase, '1.0.0', { arch });
      const result = await updater.checkForUpdates();
      expect(result.updateInfo.name).toBe(name);
    }
  });

  it('checks an answer without digests against the channel file of the same processor', async () => {
    const server = await dualReleaseServer({ digests: false });
    for (const [arch, expected] of [['x64', 'x64-sha'], ['arm64', 'arm64-sha']]) {
      const updater = updaterFor(server.base, server.apiBase, '1.0.0', { arch });
      expect((await updater.checkForUpdates()).updateInfo).toMatchObject({ algorithm: 'sha512', expected });
    }
  });

  it('follows the redirect the asset host answers with', async () => {
    const server = await releaseServer({ redirect: true });
    const updater = updaterFor(server.base, server.apiBase);
    await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate(cancellationToken());
    expect(readFileSync(file)).toEqual(server.body);
  });

  it('says nothing is available when the release is the installed version', async () => {
    const server = await releaseServer({ version: '1.0.0' });
    const updater = updaterFor(server.base, server.apiBase, '1.0.0');
    expect((await updater.checkForUpdates()).isUpdateAvailable).toBe(false);
    await expect(updater.downloadUpdate(cancellationToken())).rejects.toThrow('no update was checked for');
  });

  it('refuses a download that does not match the stated sha and leaves no file behind', async () => {
    const server = await releaseServer({ digest: 'not-the-hash' });
    const updater = updaterFor(server.base, server.apiBase);
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate(cancellationToken())).rejects.toThrow('sha');
    const pending = join(cache, 'pending');
    expect(existsSync(pending) ? readdirSync(pending) : []).toEqual([]);
  });

  it('stops a cancelled download without leaving a partial file', async () => {
    const server = await releaseServer({ body: Buffer.alloc(2 * 1024 * 1024, 7) });
    const updater = updaterFor(server.base, server.apiBase);
    const result = await updater.checkForUpdates();
    result.cancellationToken.cancel();
    await expect(updater.downloadUpdate(result.cancellationToken)).rejects.toThrow('cancelled');
    const pending = join(cache, 'pending');
    expect(existsSync(pending) ? readdirSync(pending) : []).toEqual([]);
  });

  it('installs silently into the running program directory, restarting when asked', async () => {
    const server = await releaseServer();
    const updater = updaterFor(server.base, server.apiBase);
    await updater.checkForUpdates();
    await updater.downloadUpdate(cancellationToken());
    updater.quitAndInstall(true, true);
    expect(installers).toEqual([{ file: join(cache, 'pending', server.name), args: ['/S', '--force-run', '/D=D:\\Coopanion'] }]);
  });

  it('logs a check that cannot reach the release, instead of failing silently', async () => {
    const lines = [];
    const updater = createNodeUpdater({
      owner: 'Amyias', repo: 'coopanion', currentVersion: '1.0.0', arch: 'x64',
      cacheDir: mkdtempSync(join(tmpdir(), 'coo-fail-')), installDir: 'D:\\Coopanion',
      releaseApi: 'http://127.0.0.1:1/api/latest',
      log: (level, message) => lines.push(`${level} ${message}`),
      spawn: () => ({ on() {}, unref() {} }),
    });
    await expect(updater.checkForUpdates()).rejects.toThrow();
    expect(lines.some((line) => line.startsWith('error check failed:'))).toBe(true);
  });
});

describe('the Node updater behind manageUpdates', () => {
  it('drives downloading to ready and installs once, like the Electron path does', async () => {
    const server = await releaseServer();
    const updater = updaterFor(server.base, server.apiBase);
    const steps = [];
    const controller = manageUpdates(updater, { enabled: true, tell: (step) => steps.push(step) });
    await expect.poll(() => controller.hasUpdate()).toBe(true);
    expect(steps.map((step) => step?.phase)).toEqual(['downloading', 'ready']);
    expect(controller.installOnQuit(true)).toBe(true);
    expect(installers).toHaveLength(1);
    expect(controller.installOnQuit()).toBe(false);
    controller.setEnabled(false);
  });
});

describe('a newer release while an installer is ready', () => {
  /** A release server whose version changes and whose installer can break off. */
  async function movingServer() {
    const state = { version: '1.1.0', broken: false };
    const body = Buffer.from('installer-bytes');
    const server = createServer((req, res) => {
      if (req.url === '/api/latest') {
        res.end(JSON.stringify({ tag_name: `v${state.version}`, assets: [{
          name: `Coopanion-Setup-${state.version}.exe`, size: body.length, digest: `sha256:${createHash('sha256').update(body).digest('hex')}`,
          browser_download_url: `http://127.0.0.1:${server.address().port}/installer`,
        }] }));
      } else if (state.broken) res.destroy();
      else res.end(body);
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    closing.push(() => server.close());
    return { state, apiBase: `http://127.0.0.1:${server.address().port}/api/latest` };
  }
  const pendingFiles = () => readdirSync(join(cache, 'pending'));

  it('keeps the ready installer when the newer download fails, and installs it', async () => {
    const { state, apiBase } = await movingServer();
    const updater = updaterFor('', apiBase);
    await updater.checkForUpdates();
    await updater.downloadUpdate(cancellationToken());
    state.version = '1.2.0';
    state.broken = true;
    await updater.checkForUpdates();
    await expect(updater.downloadUpdate(cancellationToken())).rejects.toThrow();
    expect(pendingFiles()).toEqual(['Coopanion-Setup-1.1.0.exe']);
    updater.quitAndInstall(true, true);
    expect(installers.map((run) => existsSync(run.file))).toEqual([true]);
  });

  it('keeps the ready installer when the newer release is withdrawn', async () => {
    const { state, apiBase } = await movingServer();
    const updater = updaterFor('', apiBase);
    await updater.checkForUpdates();
    await updater.downloadUpdate(cancellationToken());
    state.version = '1.0.0';
    expect((await updater.checkForUpdates()).isUpdateAvailable).toBe(false);
    expect(pendingFiles()).toEqual(['Coopanion-Setup-1.1.0.exe']);
  });

  it('holds only the newer installer once that one is verified', async () => {
    const { state, apiBase } = await movingServer();
    const updater = updaterFor('', apiBase);
    await updater.checkForUpdates();
    await updater.downloadUpdate(cancellationToken());
    state.version = '1.2.0';
    await updater.checkForUpdates();
    await updater.downloadUpdate(cancellationToken());
    expect(pendingFiles()).toEqual(['Coopanion-Setup-1.2.0.exe']);
  });

  it('logs an installer that is gone when it should start', async () => {
    const { apiBase } = await movingServer();
    const lines = [];
    const updater = updaterFor('', apiBase, '1.0.0', { spawn: realSpawn, log: (level, message) => lines.push(`${level} ${message}`) });
    await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate(cancellationToken());
    rmSync(file);
    updater.quitAndInstall(true, true);
    await expect.poll(() => lines.some((line) => line.startsWith('error the installer did not start:'))).toBe(true);
  });
});

describe('Node updater: deadline, cleanup and proxy', () => {
  /** A release server whose answers can be delayed or streamed slowly, or cut off midway. */
  async function slowServer({ headerDelayMs = 0, streamMs = 0, body = Buffer.from('installer-bytes'), failMidway = false } = {}) {
    const sha256 = createHash('sha256').update(body).digest('hex');
    const server = createServer((req, res) => {
      const base = `http://127.0.0.1:${server.address().port}`;
      const answer = () => {
        if (req.url === '/api/latest') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ tag_name: 'v1.1.0', assets: [{ name: 'Coopanion-Setup-1.1.0.exe', size: body.length, browser_download_url: `${base}/installer`, digest: `sha256:${sha256}` }] }));
          return;
        }
        if (req.url === '/installer') {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
          if (streamMs <= 0) { res.end(body); return; }
          const chunkCount = 4;
          const chunkSize = Math.ceil(body.length / chunkCount);
          let sent = 0;
          let i = 0;
          const step = () => {
            if (res.destroyed) return;
            if (failMidway && i === 1) { res.destroy(); return; }
            const chunk = body.subarray(sent, Math.min(body.length, sent + chunkSize));
            sent += chunk.length;
            res.write(chunk);
            i += 1;
            if (sent >= body.length) res.end();
            else setTimeout(step, streamMs / chunkCount);
          };
          step();
          return;
        }
        res.writeHead(404);
        res.end();
      };
      if (headerDelayMs > 0) setTimeout(answer, headerDelayMs);
      else answer();
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    closing.push(() => server.close());
    return { base: `http://127.0.0.1:${server.address().port}`, body };
  }

  it('lets a download finish after the headers deadline, while its body is still streaming', async () => {
    const server = await slowServer({ streamMs: 500 });
    const updater = updaterFor(server.base, `${server.base}/api/latest`, '1.0.0', { requestTimeoutMs: 150 });
    const result = await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate(result.cancellationToken);
    expect(readFileSync(file)).toEqual(server.body);
  });

  it('fails a request whose headers do not arrive in time', async () => {
    const server = await slowServer({ headerDelayMs: 500 });
    const updater = updaterFor(server.base, `${server.base}/api/latest`, '1.0.0', { requestTimeoutMs: 120 });
    await expect(updater.checkForUpdates()).rejects.toThrow('timed out');
  });

  it('leaves no partial file when the download breaks midway, and clears old installers', async () => {
    const server = await slowServer({ streamMs: 400, body: Buffer.alloc(64 * 1024, 1), failMidway: true });
    const updater = updaterFor(server.base, `${server.base}/api/latest`, '1.0.0');
    const pending = join(cache, 'pending');
    mkdirSync(pending, { recursive: true });
    writeFileSync(join(pending, 'Coopanion-Setup-0.9.0.exe'), 'old');
    writeFileSync(join(pending, 'stale.partial'), 'partial');
    const result = await updater.checkForUpdates();
    await expect(updater.downloadUpdate(result.cancellationToken)).rejects.toThrow();
    expect(readdirSync(pending)).toEqual([]);
  });

  it('removes an installer left from an older version once the app is up to date', async () => {
    const server = await releaseServer();
    const updater = updaterFor(server.base, server.apiBase, '1.1.0');
    const pending = join(cache, 'pending');
    mkdirSync(pending, { recursive: true });
    writeFileSync(join(pending, 'Coopanion-Setup-1.0.0.exe'), 'old');
    expect((await updater.checkForUpdates()).isUpdateAvailable).toBe(false);
    expect(readdirSync(pending)).toEqual([]);
  });

  it('checks and downloads through an HTTP proxy when one is given', async () => {
    const server = await releaseServer();
    const seen = [];
    const proxy = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      const target = new URL(req.url);
      const forward = httpRequest({ host: target.hostname, port: target.port, path: target.pathname + target.search, method: req.method, headers: req.headers }, (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      forward.on('error', () => { res.writeHead(502); res.end(); });
      forward.end();
    });
    await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
    closing.push(() => proxy.close());
    const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
    const updater = updaterFor(server.base, server.apiBase, '1.0.0', { proxy: async () => proxyUrl });
    const result = await updater.checkForUpdates();
    const [file] = await updater.downloadUpdate(result.cancellationToken);
    expect(readFileSync(file)).toEqual(server.body);
    expect(seen[0]).toBe(`GET ${server.base}/api/latest`);
  });

  it('uses a CONNECT tunnel for an https target through the proxy', async () => {
    const seen = [];
    const proxy = createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      res.writeHead(502);
      res.end();
    });
    proxy.on('connect', (req, socket) => {
      seen.push(`CONNECT ${req.url}`);
      socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    await new Promise((done) => proxy.listen(0, '127.0.0.1', done));
    closing.push(() => proxy.close());
    const updater = updaterFor('http://unused', 'https://api.example.invalid/latest', '1.0.0', { proxy: async () => `http://127.0.0.1:${proxy.address().port}` });
    await expect(updater.checkForUpdates()).rejects.toThrow('proxy CONNECT -> HTTP 502');
    expect(seen).toEqual(['CONNECT api.example.invalid:443']);
  });

  it('asks for the system proxy only where the environment neither names a proxy nor exempts the host', async () => {
    const asked = [];
    const system = async (url) => { asked.push(url); return 'http://127.0.0.1:9000'; };
    const target = 'https://api.example.com/x';
    expect(await proxyFor(target, system, { NO_PROXY: '.example.com' })).toBeNull();
    expect(await proxyFor(target, system, { HTTPS_PROXY: 'http://127.0.0.1:7890' })).toBe('http://127.0.0.1:7890/');
    expect(asked).toEqual([]);
    expect(await proxyFor(target, system, {})).toBe('http://127.0.0.1:9000');
    expect(asked).toEqual([target]);
  });

  it('reads proxy settings from the environment and honors NO_PROXY', () => {
    const env = { HTTPS_PROXY: 'http://127.0.0.1:7890', HTTP_PROXY: '127.0.0.1:7891', NO_PROXY: 'localhost, .example.com' };
    expect(envProxy('https://api.github.com/x', env)).toBe('http://127.0.0.1:7890/');
    expect(envProxy('http://api.github.com/x', env)).toBe('http://127.0.0.1:7891/');
    expect(envProxy('https://api.example.com/x', env)).toBeNull();
    expect(envProxy('https://localhost/x', env)).toBeNull();
    expect(envProxy('https://api.github.com/x', {})).toBeNull();
    expect(envProxy('https://api.github.com/x', { HTTPS_PROXY: 'https://proxy.example:8443' })).toBe('https://proxy.example:8443/');
  });
});
