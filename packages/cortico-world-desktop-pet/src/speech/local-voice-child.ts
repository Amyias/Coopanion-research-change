/**
 * Keeps the local voice's program (`argv`: the program and its arguments) alive as long as the bot's process: when that
 * one ends, however it ends, the IPC channel closes and the program is stopped, so its video memory is freed.
 */
import { spawn } from 'node:child_process';

const [program = '', ...args] = process.argv.slice(2);
const server = spawn(program, args, { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
server.on('error', (err) => { console.error(err.message); process.exit(1); });
server.on('exit', (code) => process.exit(code ?? 1));
process.on('disconnect', () => { server.kill(); });
