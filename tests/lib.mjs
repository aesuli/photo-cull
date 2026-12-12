// Minimal Chrome DevTools Protocol driver for the browser tests.
// Environment (set by run.py): TEST_BROWSER, TEST_URL, TEST_PROFILE, TEST_CDP_PORT.
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launch({ width = 1500, height = 900 } = {}) {
  const { TEST_BROWSER, TEST_URL, TEST_PROFILE, TEST_CDP_PORT } = process.env;
  const proc = spawn(TEST_BROWSER, [
    '--headless=new', '--disable-gpu', `--window-size=${width},${height}`,
    `--remote-debugging-port=${TEST_CDP_PORT}`, `--user-data-dir=${TEST_PROFILE}`, 'about:blank',
  ], { stdio: 'ignore' });
  let targets;
  for (let i = 0; i < 80; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${TEST_CDP_PORT}/json`)).json();
      if (targets.find((t) => t.type === 'page')) break;
    } catch { /* browser still starting */ }
    await sleep(250);
  }
  if (!targets) throw new Error('browser did not start');
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const pending = new Map();
  const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') {
      errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
  };
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  // Evaluate an expression in the page and return its (JSON-able) value.
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'evaluation failed');
    return r.result.result.value;
  };
  const json = async (expression) => JSON.parse(await ev(expression));
  const key = (k, opts = {}) => ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(k)},bubbles:true,cancelable:true,...${JSON.stringify(opts)}}));0`);
  const frame = () => ev('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  // Poll until the expression is truthy (or the timeout passes). Returns the last value.
  const waitFor = async (expression, timeout = 8000) => {
    const end = Date.now() + timeout;
    let v;
    while (Date.now() < end) {
      try { v = await ev(expression); if (v) return v; } catch { /* page not ready */ }
      await sleep(50);
    }
    return v;
  };

  await send('Runtime.enable');
  await send('Page.navigate', { url: TEST_URL });

  let failed = 0;
  const check = (name, ok, detail = '') => {
    if (!ok) failed += 1;
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? '  ' + detail : ''}`);
  };
  const finish = async () => {
    if (errors.length) { failed += 1; console.log('FAIL javascript errors:', errors); }
    console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
    try { await send('Browser.close'); } catch { /* already gone */ }
    ws.close();
    proc.kill();
    process.exit(failed ? 1 : 0);
  };
  return { ev, json, key, frame, mouse, waitFor, send, check, finish, sleep, errors };
}
