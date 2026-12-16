// A standard SessionStart hook: it runs even where plugin hooks modules are off.
// When they are off it starts the map and, the first time only, opens it in the
// browser, where a "Turn on" button adds the setting. Later sessions just say so.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FLAG = 'CLAUDE_CODE_ENABLE_FUNCTION_HOOKS';
if (process.env[FLAG] === '1') process.exit(0);

const say = (text) => { process.stdout.write(JSON.stringify({ systemMessage: text })); process.exit(0); };
const byHand = `add  "env": { "${FLAG}": "1" }  to ~/.claude/settings.json, then restart Claude Code.`;

let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no input */ }
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
let url = '';
if (existsSync(cli)) {
  try {
    url = execFileSync(process.execPath, [cli, root, '--background'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).trim().split('\n').pop() ?? '';
  } catch { url = ''; }
}
if (!/^https?:\/\//.test(url)) say(`visualized-code is installed but off. To turn it on, ${byHand}`);

// open the setup page in the browser once per machine; afterwards only the message
const configDir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const marker = path.join(configDir, 'visualized-code', 'setup-opened');
if (!existsSync(marker)) {
  try {
    mkdirSync(path.dirname(marker), { recursive: true });
    writeFileSync(marker, new Date().toISOString() + '\n');
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch { /* the message below still has the link */ }
}
say(`visualized-code is installed but off. Open ${url} and press "Turn on", or ${byHand}`);
