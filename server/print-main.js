/**
 * `npm run printer`: prints KOTs and bills on the restaurant's network
 * printers, for phones that sign in with staff logins. Run it on one computer
 * in the restaurant and keep its window open. See server/print-agent.js.
 *
 * It signs in once with a staff login of its own (the Admin makes one, such as
 * "printer" with the Kitchen role) and keeps that session on this computer in
 * data/print-agent.json. The password is never saved.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLOUD } from '../app/src/cloud.js';
import { createPrintAgent } from './print-agent.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROUND_MS = 2000;

const stamp = () => new Date().toLocaleTimeString();
const log = (message) => console.log(`${stamp()}  ${message}`);

function ask(question, { hidden = false } = {}) {
  const line = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    // Show nothing while the password is typed.
    line._writeToOutput = (text) => { if (text.includes(question)) process.stdout.write(question); };
  }
  return new Promise((resolve) => line.question(question, (answer) => {
    if (hidden) process.stdout.write('\n');
    line.close();
    resolve(answer.trim());
  }));
}

/** Only one printer program per computer, or every ticket would print twice. */
function lock(path) {
  if (existsSync(path)) {
    const pid = Number(readFileSync(path, 'utf8'));
    try { if (pid && pid !== process.pid) { process.kill(pid, 0); return false; } } catch { /* it has stopped */ }
  }
  writeFileSync(path, String(process.pid));
  const free = () => { try { rmSync(path, { force: true }); } catch { /* already gone */ } };
  process.on('exit', free);
  return true;
}

async function main() {
  const url = String(CLOUD.url || '').trim().replace(/\/+$/, '');
  const key = String(CLOUD.key || '').trim();
  if (!url || !key) {
    console.error('Fill in app/src/cloud.js with the Supabase project URL and anon key first (see docs/INSTALL.md).');
    process.exit(1);
  }
  const dataDir = process.env.SABA_DATA || join(ROOT, 'data');
  mkdirSync(dataDir, { recursive: true });
  if (!lock(join(dataDir, 'print-agent.lock'))) {
    console.error('The Saba printer program is already running on this computer. Close the other window first.');
    process.exit(1);
  }
  const file = join(dataDir, 'print-agent.json');
  let state = {};
  try { state = JSON.parse(readFileSync(file, 'utf8')); } catch { /* first start */ }
  const save = (next) => {
    const temp = `${file}.tmp`;
    writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    renameSync(temp, file);
  };
  const agent = createPrintAgent({ url, key, state, save, log });

  console.log('Saba printer program. Keep this window open while the restaurant is working.\n');
  async function signIn() {
    if (!process.stdin.isTTY) {
      console.error('Sign in is needed. Run "npm run printer" in a window and sign in with the printer login.');
      process.exit(1);
    }
    for (;;) {
      const login = await ask('Printer login ID: ');
      const password = await ask('Password: ', { hidden: true });
      try {
        const me = await agent.signIn(login, password);
        log(`Signed in as ${me.name}.`);
        return;
      } catch (error) {
        console.log(`${error.message}\n`);
      }
    }
  }
  if (!agent.signedIn()) await signIn();

  let last = '';
  const say = (message) => { if (message !== last) log(message); last = message; };
  for (;;) {
    const result = await agent.tick();
    if (result.signIn) { say('The sign-in has run out.'); await signIn(); continue; }
    if (result.error) say(`Waiting: ${result.error}. Trying again.`);
    else if (!result.printers.length) say('No printers are listed yet. The Admin adds them in Configuration, Printers.');
    else say(`Ready. Printing on: ${result.printers.join(', ')}.`);
    await new Promise((resolve) => { setTimeout(resolve, ROUND_MS); });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`The Saba printer program stopped: ${error.message}`);
    process.exit(1);
  });
}
