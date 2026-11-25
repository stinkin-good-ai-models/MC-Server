// Drives the running Electron app via CDP: clicks each panel, screenshots,
// and reports DOM state. Usage: node tools/cdp-test.js
const fs = require('fs');
const path = require('path');

(async () => {
  const targets = await (await fetch('http://localhost:9222/json')).json();
  const page = targets.find((t) => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = {};
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id;
    pending[i] = { res, rej };
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending[m.id]) {
      m.error ? pending[m.id].rej(new Error(m.error.message)) : pending[m.id].res(m.result);
      delete pending[m.id];
    }
  };
  await new Promise((r) => (ws.onopen = r));
  await send('Page.enable');

  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('JS: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(__dirname, '..', 'downloads', 'panel-' + name + '.png'), Buffer.from(r.data, 'base64'));
    console.log('shot:', name);
  };

  for (const p of ['servers', 'console', 'network', 'settings', 'dashboard']) {
    await evalJs(`document.querySelector('[data-panel="${p}"]').click(); 'ok'`);
    await new Promise((r) => setTimeout(r, 700));
    await shot(p);
  }

  console.log('console lines:', await evalJs(`document.getElementById("console-log").children.length`));
  console.log('server list items:', await evalJs(`document.getElementById("server-list").children.length`));
  console.log('version options:', await evalJs(`document.getElementById("f-version").options.length`));
  console.log('first version:', await evalJs(`document.getElementById("f-version").options[0] && document.getElementById("f-version").options[0].value`));
  console.log('lan addr:', await evalJs(`document.getElementById("lan-addr").textContent`));
  console.log('public ip:', await evalJs(`document.getElementById("net-public-ip").textContent`));
  console.log('tunnel provider:', await evalJs(`document.getElementById("net-tunnel-provider").value`));
  console.log('java list:', await evalJs(`document.getElementById("java-list").textContent`));
  ws.close();
  process.exit(0);
})().catch((e) => { console.log('ERR', e.message); process.exit(1); });
