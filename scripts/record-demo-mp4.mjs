#!/usr/bin/env node
// 逐帧驱动自包含演示 HTML（window.__paint(t) 时间纯函数），
// 通过 Chrome DevTools Protocol 截图 → ffmpeg 合成 MP4。
// 用法：node scripts/record-demo-mp4.mjs <input.html> <output.mp4> [fps]
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const INPUT  = resolve(process.argv[2] || 'generated-knowledge/windrise-yaw-hydraulic-demo.html');
const OUTPUT = resolve(process.argv[3] || 'generated-knowledge/windrise-yaw-hydraulic-demo.mp4');
const FPS    = Number(process.argv[4] || 24);
const W = 1920, H = 1080;
const PORT = 9411 + Math.floor((process.pid % 500));
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const userDir = mkdtempSync(join(tmpdir(), 'winrec-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--force-device-scale-factor=1', `--window-size=${W},${H}`,
  '--remote-allow-origins=*', `--remote-debugging-port=${PORT}`,
  '--user-data-dir=' + userDir, 'about:blank',
], { stdio: ['ignore', 'ignore', 'inherit'] });

let ws, chromeAlive = true;
chrome.on('exit', () => { chromeAlive = false; });

function cleanup(code) {
  try { ws && ws.close(); } catch {}
  try { chrome.kill('SIGKILL'); } catch {}
  try { rmSync(userDir, { recursive: true, force: true }); } catch {}
  if (code !== undefined) process.exit(code);
}
process.on('SIGINT', () => cleanup(130));

// ---- discover browser websocket endpoint ----
async function browserWS() {
  for (let i = 0; i < 100; i++) {
    if (!chromeAlive) throw new Error('Chrome 进程提前退出');
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const j = await r.json();
      if (j.webSocketDebuggerUrl) return j.webSocketDebuggerUrl;
    } catch {}
    await sleep(150);
  }
  throw new Error('无法连接 Chrome 调试端口');
}

// ---- minimal CDP client over native WebSocket ----
let msgId = 0;
const pending = new Map();
function connect(url) {
  return new Promise((res, rej) => {
    ws = new WebSocket(url);
    ws.onopen = () => res();
    ws.onerror = (e) => rej(new Error('WS error: ' + (e.message || e.type)));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { resolve, reject } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? reject(new Error(m.method + ': ' + m.error.message)) : resolve(m.result);
      } else if (m.method && evHandlers.has(m.method)) {
        evHandlers.get(m.method)(m.params, m.sessionId);
      }
    };
  });
}
const evHandlers = new Map();
function on(method, fn) { evHandlers.set(method, fn); }
function send(method, params = {}, sessionId) {
  const id = ++msgId;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify(payload));
  });
}

async function main() {
  const wsUrl = await browserWS();
  await connect(wsUrl);

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const S = (m, p) => send(m, p, sessionId);

  await S('Page.enable');
  await S('Runtime.enable');
  await S('Emulation.setDeviceMetricsOverride',
    { width: W, height: H, deviceScaleFactor: 1, mobile: false });

  let loaded = false;
  on('Page.loadEventFired', () => { loaded = true; });
  await S('Page.navigate', { url: pathToFileURL(INPUT).href });
  for (let i = 0; i < 100 && !loaded; i++) await sleep(50);

  // stop the live rAF loop; wait until paint hook + timeline are ready
  let total = 0;
  for (let i = 0; i < 100; i++) {
    const { result } = await S('Runtime.evaluate', {
      expression: 'window.__RECORDING=true; (typeof window.__paint==="function" && window.__TOTAL_MS)||0',
      returnByValue: true,
    });
    if (result.value) { total = result.value; break; }
    await sleep(80);
  }
  if (!total) throw new Error('演示页未暴露 window.__paint / __TOTAL_MS');

  const frameMs = 1000 / FPS;
  const nFrames = Math.ceil(total / frameMs) + 1;
  console.log(`时长 ${(total/1000).toFixed(1)}s · ${FPS}fps · 共 ${nFrames} 帧 · ${W}x${H}`);

  const ff = spawn('ffmpeg', [
    '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-i', 'pipe:0',
    '-vf', 'format=yuv420p', '-c:v', 'libx264', '-preset', 'medium',
    '-crf', '20', '-movflags', '+faststart', OUTPUT,
  ], { stdio: ['pipe', 'ignore', 'inherit'] });

  const writeFrame = (buf) => new Promise((res) => {
    ff.stdin.write(buf) ? res() : ff.stdin.once('drain', res);
  });

  const t0 = process.hrtime.bigint();
  for (let f = 0; f < nFrames; f++) {
    const t = Math.min(total, f * frameMs);
    await S('Runtime.evaluate', { expression: `window.__paint(${t})`, returnByValue: true });
    const { data } = await S('Page.captureScreenshot', {
      format: 'jpeg', quality: 92,
      clip: { x: 0, y: 0, width: W, height: H, scale: 1 },
      captureBeyondViewport: true,
    });
    await writeFrame(Buffer.from(data, 'base64'));
    if (f % 40 === 0 || f === nFrames - 1) {
      const el = Number(process.hrtime.bigint() - t0) / 1e9;
      process.stdout.write(`\r  帧 ${f + 1}/${nFrames}  (${((f+1)/nFrames*100).toFixed(0)}%, ${el.toFixed(0)}s)   `);
    }
  }
  process.stdout.write('\n');

  ff.stdin.end();
  await new Promise((res, rej) => { ff.on('close', c => c === 0 ? res() : rej(new Error('ffmpeg 退出码 ' + c))); });
  console.log('✅ 已生成:', OUTPUT);
}

main().then(() => cleanup(0)).catch((e) => { console.error('\n❌', e.message); cleanup(1); });
