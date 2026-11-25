// Evaluates an expression in the running app's page via CDP.
// Usage: node tools/cdp-eval.js "<js expression>"
const expr = process.argv[2];
(async () => {
  const targets = await (await fetch('http://localhost:9222/json')).json();
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = {};
  const send = (m, p = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending[i] = { res, rej };
    ws.send(JSON.stringify({ id: i, method: m, params: p }));
  });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending[m.id]) { pending[m.id].res(m.result); delete pending[m.id]; }
  };
  await new Promise((r) => (ws.onopen = r));
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) console.log('EXC:', JSON.stringify(r.exceptionDetails).slice(0, 500));
  else console.log(JSON.stringify(r.result && r.result.value));
  ws.close();
  process.exit(0);
})().catch((e) => { console.log('ERR', e.message); process.exit(1); });
