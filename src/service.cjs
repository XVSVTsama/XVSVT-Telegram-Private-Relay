'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { openRelay } = require('./relay.cjs');
const { makeApi, checkBot, validToken } = require('./telegram.cjs');

process.umask(0o077);
const dir = path.resolve(process.env.RELAY_DATA_DIR || path.join(__dirname, '..', 'var'));
const file = name => path.join(dir, name);
const db = file('relay.sqlite');
const lock = file('instance.lock');
const health = file('status.json');
const command = process.argv[2];
const bot = (process.env.BOT_USERNAME || '').trim().replace(/^@/, '').toLowerCase();
const validBot = username => /^[a-z0-9_]{5,32}$/.test(username);
// The Node runtime has no verification web server, so Turnstile is Worker-only.
const captchaMode = process.env.CAPTCHA_MODE ?? 'local';
function requireCaptcha() {
  if (captchaMode !== 'local' && captchaMode !== 'off') throw new Error('CAPTCHA_MODE');
}
function requireBot() { if (!validBot(bot)) throw new Error('USERNAME'); }
function requireConfiguration() {
  requireBot();
  if (!validToken(process.env.BOT_TOKEN || '')) throw new Error('TOKEN');
  requireCaptcha();
}
const report = obj => console.log(JSON.stringify(obj));
const safe = error => ['WEBHOOK', 'IDENTITY', 'ALREADY_BOUND', 'TOKEN', 'USERNAME', 'TRANSPORT', 'CAPTCHA_MODE'].includes(error?.message)
  ? error.message : Number.isInteger(error?.code) ? 'TELEGRAM_' + error.code : 'LOCAL_ERROR';

function locked() {
  const probe = spawnSync('flock', ['-n', '-E', '75', lock, 'true']);
  if (probe.status !== 0 && probe.status !== 75) throw new Error('LOCK');
  return probe.status === 75;
}
function info() {
  const live = locked();
  const last = fs.existsSync(health) ? JSON.parse(fs.readFileSync(health, 'utf8')) : {};
  return { ...last, running: live, phase: live ? last.phase || 'starting' : 'stopped' };
}
function start() {
  if (locked()) return report({ ...info(), alreadyRunning: true });
  const child = spawn('flock', ['-n', '-E', '75', '-F', lock, process.execPath,
    '--disable-warning=ExperimentalWarning', __filename, 'worker'], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: true,
  });
  let reported = false;
  child.once('error', () => { report({error: 'START'}); process.exitCode = 1; });
  child.once('exit', code => {
    if (!reported) {
      report(code === 75 ? { alreadyRunning: true } : { error: 'START', code });
      if (code !== 75) process.exitCode = 1;
    }
  });
  child.once('message', data => {
    reported = true;
    report(data);
    if (data.error) process.exitCode = 1;
    if (child.connected) child.disconnect();
    child.unref();
  });
}
function stop() {
  const { running, pid } = info();
  if (!running) return report({running: false});
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('PID');
  const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
  if (!args.includes(__filename) || !args.includes('worker')) throw new Error('PID');
  process.kill(pid, 'SIGTERM');
  report({ stopping: true, pid });
}

async function worker() {
  const standalone = command === 'standalone';
  if (!standalone && (!process.send || !locked())) throw new Error('LOCK');
  requireBot();
  requireCaptcha();
  const data = { bot, pid: process.pid, since: Date.now(), lastPoll: null };
  let announced = false, stopping = false;
  const abort = new AbortController();
  function shutdown() { stopping = true; abort.abort(); }
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  function write(phase, error) {
    const status = { ...data, phase, error };
    if (standalone) console.log(JSON.stringify(status));
    fs.writeFileSync(health + '.next', JSON.stringify(status));
    fs.renameSync(health + '.next', health);
    if (!announced && ['online', 'failed', 'retrying'].includes(phase) && process.connected) {
      announced = true;
      process.send(status);
    }
  }
  let relay;
  try {
    write('starting');
    const token = (process.env.BOT_TOKEN || '').trim();
    if (!validToken(token)) throw new Error('TOKEN');
    const call = makeApi(token);
    relay = openRelay(db, call, Date.now, bot, { captchaMode, log: (...entries) => console.log(...entries) });
    let delayMs = 1000, verified = false, lastWritten = 0;
    while (!stopping) {
      let items;
      try {
        if (!verified) {
          await checkBot(call, Number(token.split(':')[0]), bot);
          verified = true;
        }
        items = await call('getUpdates', { offset: relay.status().offset, limit: 30,
          timeout: data.lastPoll ? 45 : 0, allowed_updates: ['message'] }, abort.signal);
        if (!Array.isArray(items)) throw new Error('RESPONSE');
      } catch (error) {
        if (stopping) break;
        if (![0, 429, 500, 502, 503, 504].includes(error.code)) throw error;
        write('retrying', safe(error));
        lastWritten = 0;
        await delay(Math.max(delayMs, (error.retryAfter || 0) * 1000), null,
          { signal: abort.signal }).catch(() => {});
        delayMs = Math.min(60000, delayMs * 2);
        continue;
      }
      delayMs = 1000;
      data.lastPoll = Date.now();
      if (data.lastPoll - lastWritten >= 30000) {
        write('online');
        lastWritten = data.lastPoll;
      }
      await relay.cleanup();
      for (const update of items) {
        if (stopping) break;
        await relay.handle(update);
      }
    }
    write('stopped');
  } catch (error) {
    write('failed', safe(error));
    process.exitCode = 1;
  } finally {
    relay?.close();
  }
}

async function main() {
  fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  switch (command) {
    case 'start': requireConfiguration(); return start();
    case 'worker': return worker();
    case 'standalone': return worker();
    case 'stop': return stop();
    case 'status':
    case 'invite': {
      if (command === 'invite') requireBot();
      const relay = openRelay(db, null, Date.now, validBot(bot) ? bot : 'telegrambot', { captchaMode });
      try {
        if (command === 'status') return report({ ...info(), ...relay.status() });
        const code = relay.invite();
        return report({ url: 'https://t.me/' + bot + '?start=' + code, expires: relay.status().inviteExpires });
      } finally { relay.close(); }
    }
    default: console.error('Usage: node service.cjs start|status|stop|invite|standalone'); process.exitCode = 2;
  }
}
main().catch(error => { report({error: safe(error)}); process.exitCode = 1; });
