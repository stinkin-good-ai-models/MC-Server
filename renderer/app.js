/* global mc */

const $ = (id) => document.getElementById(id);
const state = {
  servers: [],
  running: { state: 'offline' },
  settings: {},
  lanIp: null,
  netInfo: { lan: null, public: null, tunnel: null },
  selected: null,      // server id shown on dashboard/console
  editing: null,       // server id in form, null = create mode
  worldImport: null,   // map path to import after create
  uptimeTimer: null,
};

// ---------- helpers ----------
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, kind = 'ok') {
  const t = document.createElement('div');
  t.className = `toast ${kind}`;
  t.textContent = msg;
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), 4500);
}

const PHASE_LABELS = {
  'fetch-info': 'Fetching server info…',
  'download-jar': 'Downloading server jar',
  'download-java': 'Downloading Java runtime',
  'extract-java': 'Installing Java…',
  'download-playit': 'Downloading playit.gg agent',
  'done': 'Done',
};

function showProgress(phase, downloaded, total) {
  const bar = $('progress-bar');
  if (phase === 'done') { bar.classList.remove('show'); return; }
  bar.classList.add('show');
  const pct = total ? Math.round((downloaded / total) * 100) : null;
  $('progress-fill').style.width = pct !== null ? pct + '%' : '35%';
  const mb = (b) => (b / 1024 / 1024).toFixed(1) + ' MB';
  $('progress-label').textContent = PHASE_LABELS[phase] || phase +
    (pct !== null ? ` — ${pct}% (${mb(downloaded)} / ${mb(total)})` : downloaded ? ` — ${mb(downloaded)}` : '');
}

function classifyLine(text) {
  if (/\[manager\]|\[network\]|\[tunnel/.test(text)) return 'cl-sys';
  if (/ERROR|Exception|FAILED|Caused by/i.test(text)) return 'cl-err';
  if (/WARN/.test(text)) return 'cl-warn';
  if (/joined the game/.test(text)) return 'cl-join';
  if (/left the game/.test(text)) return 'cl-leave';
  if (/<\w+>/.test(text)) return 'cl-chat';
  return 'cl-info';
}

function appendConsole(text, isErr) {
  const log = $('console-log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const div = document.createElement('div');
    div.className = isErr ? 'cl-err' : classifyLine(line);
    div.textContent = line;
    log.appendChild(div);
  }
  while (log.children.length > 3000) log.removeChild(log.firstChild);
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function sysLine(text) { appendConsole(`[manager] ${text}`, false); }

// ---------- player context menu ----------
// ---------- command presets (console buttons + player menu) ----------
// Lists come from the backend (defaults or the user's saved version).
const drafts = { console: [], player: [] };   // what the Settings editors are showing
const saveSeq = { console: 0, player: 0 };
const saveTimers = {};
const clone = (v) => JSON.parse(JSON.stringify(v));

function runConsolePreset(cmd) {
  if (state.running.state !== 'online') return toast('No server is running', 'err');
  mc.sendCommand(cmd).catch((e) => toast(e.message, 'err'));
  sysLine('> ' + cmd);
}

function renderChips() {
  const wrap = $('console-chips');
  wrap.innerHTML = '';
  for (const p of state.presets.console) {
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = p.label;
    b.title = p.cmd;
    b.onclick = () => runConsolePreset(p.cmd);
    wrap.appendChild(b);
  }
  if (!state.presets.console.length) {
    const m = document.createElement('span');
    m.className = 'muted small';
    m.textContent = 'No quick buttons yet — add some with ✎ Edit';
    wrap.appendChild(m);
  }
}

const KINDS = {
  console: { key: 'consolePresets', limit: () => state.presets.limits.console, label: 32, add: () => ({ label: '', cmd: '' }) },
  player: { key: 'playerActions', limit: () => state.presets.limits.player, label: 48, add: () => ({ label: '', cmd: '', show: 'always', danger: false }) },
};

async function savePresets(kind) {
  const seq = ++saveSeq[kind];
  try {
    const r = await mc.saveSettings({ [KINDS[kind].key]: clone(drafts[kind]) });
    if (seq !== saveSeq[kind]) return; // a newer save is in flight
    state.presets = r.presets;
    if (kind === 'console') renderChips();
  } catch (e) { toast('Could not save: ' + e.message, 'err'); }
}
function scheduleSave(kind) {
  clearTimeout(saveTimers[kind]);
  saveTimers[kind] = setTimeout(() => savePresets(kind), 450);
}

function iconBtn(text, title, disabled, fn, cls = '') {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'icon-btn ' + cls;
  b.textContent = text;
  b.title = title;
  b.disabled = disabled;
  b.onclick = fn;
  return b;
}

// Search-as-you-type for command fields: shows matching MC commands under the
// input; click (or arrows + Enter) fills the field. Player editors also get
// {player}-templated suggestions; a leading "/" is optional everywhere.
function attachSuggest(input, forPlayer) {
  const wrap = document.createElement('div');
  wrap.className = 'cmd-wrap';
  input.parentNode.insertBefore(wrap, input);
  wrap.appendChild(input);
  const dd = document.createElement('div');
  dd.className = 'cmd-suggest';
  dd.hidden = true;
  wrap.appendChild(dd);
  const items = () => (state.presets.commands || []).filter((c) => forPlayer || !c.includes('{player}'));
  const pick = (m) => { input.value = m; input.dispatchEvent(new Event('input')); dd.hidden = true; input.focus(); };
  input.addEventListener('input', () => {
    const q = input.value.trim().replace(/^\/+/, '').toLowerCase();
    const hits = q ? items().filter((c) => c.toLowerCase().startsWith(q) || c.split(' ')[0].startsWith(q)).slice(0, 8) : [];
    if (!hits.length || hits[0] === input.value.trim().replace(/^\/+/, '')) { dd.hidden = true; return; }
    dd.innerHTML = '';
    for (const m of hits) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cmd-sug-item';
      b.textContent = m;
      b.onmousedown = (e) => { e.preventDefault(); pick(m); }; // fires before blur
      dd.appendChild(b);
    }
    dd.hidden = false;
  });
  input.addEventListener('blur', () => setTimeout(() => { dd.hidden = true; }, 120));
  input.addEventListener('keydown', (e) => {
    if (dd.hidden) return;
    const btns = [...dd.children];
    const cur = btns.findIndex((b) => b.classList.contains('sel'));
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const n = e.key === 'ArrowDown' ? Math.min(cur + 1, btns.length - 1) : Math.max(cur - 1, 0);
      btns.forEach((b, i) => b.classList.toggle('sel', i === n));
    } else if (e.key === 'Enter' && cur >= 0) {
      e.preventDefault();
      pick(btns[cur].textContent);
    } else if (e.key === 'Escape') dd.hidden = true;
  });
}

function buildPresetRow(kind, item, i, n) {
  const list = drafts[kind];
  const row = document.createElement('div');
  row.className = `preset-row ${kind === 'console' ? 'pc' : kind}` + (item.sep ? ' sep' : '');

  const mv = document.createElement('div');
  mv.className = 'preset-mv';
  const swap = (j) => () => { [list[i], list[j]] = [list[j], list[i]]; renderEditor(kind); savePresets(kind); };
  mv.append(iconBtn('▲', 'Move up', i === 0, swap(i - 1)), iconBtn('▼', 'Move down', i === n - 1, swap(i + 1)));
  row.appendChild(mv);

  const del = iconBtn('✕', 'Remove', false, () => { list.splice(i, 1); renderEditor(kind); savePresets(kind); }, 'del');

  if (item.sep) {
    const line = document.createElement('div');
    line.className = 'sep-line';
    row.append(line, del);
    return row;
  }

  const mk = (cls, max, ph, val, onInput) => {
    const inp = document.createElement('input');
    inp.className = 'input ' + cls;
    inp.maxLength = max;
    inp.placeholder = ph;
    inp.value = val;
    inp.spellcheck = false;
    inp.oninput = () => { onInput(inp.value); row.classList.toggle('invalid', !item.label.trim() || !item.cmd.trim()); scheduleSave(kind); };
    return inp;
  };
  const label = mk('', KINDS[kind].label, 'Button text', item.label, (v) => { item.label = v; });
  const cmd = mk('mono', 256, kind === 'player' ? 'command, e.g. gamemode creative {player}' : 'command, e.g. time set day', item.cmd, (v) => { item.cmd = v; });
  row.append(label, cmd);
  attachSuggest(cmd, kind === 'player');

  if (kind === 'player') {
    const sel = document.createElement('select');
    sel.className = 'input';
    for (const [v, t] of [['always', 'Everyone'], ['nonop', 'Non-operators'], ['op', 'Operators'], ['quiet', 'Silent (app console only)']]) {
      const o = document.createElement('option');
      o.value = v; o.textContent = t;
      sel.appendChild(o);
    }
    sel.value = item.show || 'always';
    sel.onchange = () => { item.show = sel.value; scheduleSave(kind); };
    const red = document.createElement('label');
    red.className = 'preset-red';
    red.title = 'Show in red (for risky actions like ban)';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!item.danger;
    cb.onchange = () => { item.danger = cb.checked; scheduleSave(kind); };
    red.appendChild(cb);
    row.append(sel, red);
  }
  row.appendChild(del);
  row.classList.toggle('invalid', !!(item.label || item.cmd) && (!item.label.trim() || !item.cmd.trim()));
  return row;
}

function renderEditor(kind) {
  const list = $('edit-' + kind);
  list.innerHTML = '';
  const d = drafts[kind];
  d.forEach((item, i) => list.appendChild(buildPresetRow(kind, item, i, d.length)));
  if (!d.length) {
    const m = document.createElement('div');
    m.className = 'muted small';
    m.textContent = 'Nothing here yet — add one below, or reset to the defaults.';
    list.appendChild(m);
  }
  const full = d.length >= KINDS[kind].limit();
  $(kind + '-add').disabled = full;
  if (kind === 'player') $('player-add-sep').disabled = full;
}

function loadDrafts() {
  drafts.console = clone(state.presets.console);
  drafts.player = clone(state.presets.player);
  renderEditor('console');
  renderEditor('player');
}

function addPreset(kind, item) {
  if (drafts[kind].length >= KINDS[kind].limit()) return;
  drafts[kind].push(item);
  renderEditor(kind);
  const rows = $('edit-' + kind).querySelectorAll('.preset-row');
  const inp = rows[rows.length - 1].querySelector('input');
  if (inp && !item.sep) inp.focus();
  if (item.sep) savePresets(kind);
}

async function resetPresets(kind) {
  if (!confirm('Replace this list with the built-in defaults? Your changes to it will be lost.')) return;
  const r = await mc.saveSettings({ [KINDS[kind].key]: null });
  state.presets = r.presets;
  drafts[kind] = clone(state.presets.defaults[kind]);
  renderEditor(kind);
  if (kind === 'console') renderChips();
  toast('Defaults restored');
}

function closeCtx() { $('ctx-menu').hidden = true; }

function openPlayerMenu(name, x, y) {
  const menu = $('ctx-menu');
  const ops = new Set(state.running.ops || []);
  const isOp = ops.has(name);
  menu.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'ctx-name';
  head.textContent = name + (isOp ? ' ★ operator' : '');
  menu.appendChild(head);

  // visible entries only, with no leading/trailing/double dividers
  const vis = [];
  for (const a of state.presets.player) {
    if (!a.sep && ((a.show === 'op' && !isOp) || (a.show === 'nonop' && isOp))) continue;
    if (a.sep && (!vis.length || vis[vis.length - 1].sep)) continue;
    vis.push(a);
  }
  while (vis.length && vis[vis.length - 1].sep) vis.pop();

  if (!vis.length) {
    const m = document.createElement('div');
    m.className = 'ctx-name';
    m.textContent = 'No actions — add some in Settings';
    menu.appendChild(m);
  }
  for (const a of vis) {
    if (a.sep) {
      const s = document.createElement('div');
      s.className = 'ctx-sep';
      menu.appendChild(s);
      continue;
    }
    const b = document.createElement('button');
    b.className = 'ctx-item' + (a.danger ? ' danger' : '');
    b.textContent = a.label;
    b.title = a.cmd.split('{player}').join(name);
    b.onclick = async () => {
      closeCtx();
      const cmd = a.cmd.split('{player}').join(name).replace(/^\/+/, '');
      try {
        if (a.show === 'quiet') {
          // silent: hide feedback, run, restore the server's configured state
          const restore = (state.running.cfg && state.running.cfg.hideFeedback === false) ? 'true' : 'false';
          await mc.sendCommand('gamerule sendCommandFeedback false');
          await mc.sendCommand(cmd);
          await mc.sendCommand(`gamerule sendCommandFeedback ${restore}`);
        } else {
          await mc.sendCommand(cmd);
        }
      } catch (e) { toast(e.message, 'err'); }
    };
    menu.appendChild(b);
  }
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
}

function fmtUptime(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`;
}

// ---------- rendering ----------
function renderServerSelect() {
  const sel = $('dash-server-select');
  sel.innerHTML = '';
  if (!state.servers.length) {
    const o = document.createElement('option');
    o.textContent = '— create a server first —';
    sel.appendChild(o);
    return;
  }
  for (const s of state.servers) {
    const o = document.createElement('option');
    o.value = s.id;
    o.textContent = `${s.name}  ·  ${s.type === 'paper' ? 'Paper' : 'Vanilla'} ${s.version}`;
    sel.appendChild(o);
  }
  sel.value = state.selected || state.servers[0].id;
  state.selected = sel.value;
}

function renderStatus() {
  const r = state.running;
  const selIsRunning = r.id === state.selected && r.state && r.state !== 'offline';
  const st = selIsRunning ? r.state : 'offline';
  const otherRunning = !selIsRunning && r.id && r.state && r.state !== 'offline'
    ? state.servers.find((x) => x.id === r.id) : null;

  const dot = $('dash-dot');
  dot.className = 'dot ' + st;
  $('dash-status-text').textContent =
    st === 'online' ? 'Online' : st === 'starting' ? 'Starting…' : st === 'stopping' ? 'Stopping…' : 'Offline';

  const sidebarState = r.state || 'offline';
  if (state.sidebarKey !== sidebarState) {
    state.sidebarKey = sidebarState;
    $('sidebar-status').innerHTML = `<span class="dot ${sidebarState}"></span> ${sidebarState === 'online' ? 'Server online' : sidebarState === 'offline' ? 'Offline' : sidebarState === 'starting' ? 'Starting…' : 'Stopping…'}`;
  }

  const note = $('dash-note');
  if (otherRunning) {
    note.hidden = false;
    note.textContent = `⚠ "${otherRunning.name || r.id}" is currently running — stop it to start a different server.`;
  } else {
    note.hidden = true;
  }

  $('btn-start').disabled = st !== 'offline' || !state.servers.length || !!otherRunning;
  $('btn-stop').disabled = !selIsRunning || !(r.state === 'online' || r.state === 'starting');
  $('btn-restart').disabled = !(selIsRunning && r.state === 'online');

  if (selIsRunning && st === 'online' && r.startedAt) {
    if (!state.uptimeTimer) {
      const tick = () => $('dash-uptime').textContent = '· up ' + fmtUptime(Date.now() - r.startedAt);
      tick();
      state.uptimeTimer = setInterval(tick, 1000);
    }
  } else {
    clearInterval(state.uptimeTimer);
    state.uptimeTimer = null;
    $('dash-uptime').textContent = '';
  }

  const players = selIsRunning ? (r.players || []) : [];
  const ops = new Set(selIsRunning ? (r.ops || []) : []);
  $('stat-players').textContent = players.length;
  const cap = selIsRunning && r.cfg ? `(${players.length}/${r.cfg.maxPlayers})` : '';
  $('players-cap').textContent = cap ? ' ' + cap : '';
  // renderStatus runs on every tick — only touch the DOM when the list really changed
  const key = players.map((p) => p + (ops.has(p) ? '*' : '')).join('|');
  if (key !== state.playersKey) {
    state.playersKey = key;
    $('players-list').innerHTML = players.length
      ? players.map((p) => `<span class="player-tag${ops.has(p) ? ' op' : ''}" data-name="${esc(p)}" title="${ops.has(p) ? 'Operator · ' : ''}Right-click for actions">${esc(p)}</span>`).join('')
      : '<span class="muted">No one is online</span>';
  }
}

function renderMetrics(running, metrics) {
  const r = running || state.running;
  const selIsRunning = r.id === state.selected && r.state && r.state !== 'offline';
  if (selIsRunning && metrics) {
    const cpu = metrics.cpuPct;
    $('res-cpu-val').textContent = cpu == null ? '…' : cpu.toFixed(0) + '%';
    $('res-cpu-fill').style.width = (cpu || 0) + '%';
    const allocMb = (r.cfg && r.cfg.ramMb) || 1;
    $('res-ram-val').textContent = `${(metrics.memMb / 1024).toFixed(1)} / ${(allocMb / 1024).toFixed(0)} GB`;
    $('res-ram-fill').style.width = Math.min(100, metrics.memMb / allocMb * 100) + '%';
    $('res-uptime').textContent = r.startedAt ? fmtUptime(Date.now() - r.startedAt) : '—';
    const mspt = r.lastMspt;
    $('res-tps').textContent = mspt ? Math.min(20, 1000 / mspt).toFixed(1) : (r.cfg && r.cfg.type === 'vanilla' ? 'n/a' : '…');
  } else {
    $('res-cpu-val').textContent = '—';
    $('res-ram-val').textContent = '—';
    $('res-uptime').textContent = '—';
    $('res-tps').textContent = '—';
    $('res-cpu-fill').style.width = '0%';
    $('res-ram-fill').style.width = '0%';
  }
}

function renderStats() {
  const s = state.servers.find((x) => x.id === state.selected);
  $('stat-version').textContent = s ? `${s.type === 'paper' ? 'Paper' : 'Vanilla'} ${s.version}` : '—';
  $('stat-ram').textContent = s ? (s.ramMb / 1024).toFixed(s.ramMb % 1024 ? 1 : 0) + ' GB' : '—';
  $('stat-port').textContent = s ? s.port : '—';
  $('lan-addr').textContent = s && state.lanIp ? `${state.lanIp}:${s.port}` : '—';
  $('net-lan').textContent = s && state.lanIp ? `${state.lanIp}:${s.port}` : '—';
  $('console-server-name').textContent = s ? '· ' + s.name : '';
  document.querySelectorAll('.playit-port').forEach((e) => e.textContent = s ? s.port : 25565);
}

function renderNetwork(info) {
  if (!info) return;
  state.netInfo = info;
  const pub = info.tunnel || info.public;
  if (pub) {
    $('public-addr').textContent = pub;
    $('net-public-addr').textContent = pub;
    $('public-addr-hint').textContent = info.tunnel && !info.public
      ? 'Via tunnel — share this address with friends'
      : info.reachable ? 'Direct connection ✔ confirmed reachable — share this address' : 'Direct connection — share this address with friends';
  } else {
    $('public-addr').textContent = state.running.state === 'online' ? 'Not reachable yet — see Network panel' : 'Start the server';
    $('net-public-addr').textContent = '—';
    $('public-addr-hint').textContent = 'Friends enter this in Minecraft → Add Server';
  }
  const how = info.method === 'natpmp' ? 'NAT-PMP' : 'UPnP';
  $('net-upnp-status').textContent = info.upnp
    ? (info.upnp.ok ? `✔ Port forwarded automatically (${how})` : '✘ ' + (info.upnp.error || 'Failed'))
    : 'Unknown';
  const warn = $('net-warning');
  warn.hidden = !info.warning;
  warn.textContent = info.warning ? '⚠ ' + info.warning : '';
}

function renderServerList() {
  const wrap = $('server-list');
  wrap.innerHTML = '';
  if (!state.servers.length) {
    wrap.innerHTML = '<div class="empty-list">No servers yet.<br>Create your first one →</div>';
    return;
  }
  for (const s of state.servers) {
    const div = document.createElement('div');
    div.className = 'server-item' + (s.id === state.editing ? ' selected' : '');
    const running = state.running.id === s.id && state.running.state !== 'offline';
    div.innerHTML = `<div class="si-name"><span class="dot ${running ? state.running.state : 'offline'}"></span>${esc(s.name)}</div>
      <div class="si-meta">${s.type === 'paper' ? 'Paper' : 'Vanilla'} ${esc(s.version)} · port ${Number(s.port)} · ${(s.ramMb / 1024).toFixed(0)} GB</div>`;
    div.onclick = () => fillForm(s);
    wrap.appendChild(div);
  }
}

// ---------- server form ----------
let versionCache = {};
async function loadVersions(type, selected) {
  const sel = $('f-version');
  sel.innerHTML = '<option>Loading…</option>';
  try {
    if (!versionCache[type]) versionCache[type] = await mc.getVersions(type);
    sel.innerHTML = '';
    for (const v of versionCache[type]) {
      const o = document.createElement('option');
      o.value = v; o.textContent = v;
      sel.appendChild(o);
    }
    if (selected) {
      // the running version may be older than the newest listed, or a
      // snapshot/auto-updated value not in the cache — keep it selectable
      if (!versionCache[type].includes(selected)) {
        const o = document.createElement('option');
        o.value = selected; o.textContent = selected;
        sel.appendChild(o);
      }
      sel.value = selected;
    }
  } catch (e) {
    sel.innerHTML = '<option>Failed to load — check internet</option>';
    toast('Could not fetch versions: ' + e.message, 'err');
  }
}

function fillForm(s) {
  state.editing = s ? s.id : null;
  renderServerList();
  $('form-title').textContent = s ? `Edit — ${s.name}` : 'Create a server';
  $('form-submit').textContent = s ? 'Save changes' : 'Create server';
  $('form-cancel').hidden = !s;
  $('form-delete').hidden = !s;
  $('eula-row').style.display = s ? 'none' : '';
  $('f-type').disabled = !!s;
  $('f-version').disabled = false;

  state.worldImport = null;
  $('world-picked').hidden = true;
  $('btn-reset-world').hidden = true;
  $('btn-backup-world').hidden = true;
  if (s) {
    $('world-status').textContent = 'Checking…';
    refreshWorldStatus(s.id);
  } else {
    $('world-status').textContent = 'A new world will be generated on first start';
  }

  if (s) {
    $('f-name').value = s.name;
    $('f-type').value = s.type;
    loadVersions(s.type, s.version);
    $('f-port').value = s.port;
    $('f-motd').value = s.motd;
    $('f-gamemode').value = s.gamemode;
    $('f-difficulty').value = s.difficulty;
    $('f-maxplayers').value = s.maxPlayers;
    $('f-viewdistance').value = s.viewDistance;
    $('f-simdistance').value = s.simulationDistance || 10;
    $('f-spawnprot').value = s.spawnProtection;
    $('f-seed').value = s.seed || '';
    $('f-ram').value = Math.round(s.ramMb / 1024);
    $('ram-value').textContent = $('f-ram').value + ' GB';
    $('f-pvp').checked = s.pvp;
    $('f-onlinemode').checked = s.onlineMode;
    $('f-whitelist').checked = s.whitelist;
    $('f-hidefeedback').checked = s.hideFeedback !== false;
    $('f-autoupdate').checked = s.autoUpdate !== false;
  } else {
    $('server-form').reset();
    $('f-port').value = 25565;
    $('f-ram').value = 4;
    $('ram-value').textContent = '4 GB';
    $('f-pvp').checked = true;
    $('f-onlinemode').checked = true;
    $('f-difficulty').value = 'normal';
    loadVersions($('f-type').value);
  }
}

async function refreshWorldStatus(id) {
  try {
    const w = await mc.worldInfo(id);
    $('world-status').textContent = w.exists
      ? (w.source ? `Custom map: ${w.source}` : 'Generated world') +
        (w.backups.length ? ` · ${w.backups.length} backup(s)` : '')
      : 'No world yet — will generate on first start';
    $('btn-reset-world').hidden = !w.exists;
    $('btn-backup-world').hidden = !w.exists;
  } catch { $('world-status').textContent = '—'; }
}

function formConfig() {
  return {
    name: $('f-name').value.trim(),
    type: $('f-type').value,
    version: $('f-version').value,
    port: Number($('f-port').value),
    motd: $('f-motd').value.trim() || 'A Minecraft Server',
    gamemode: $('f-gamemode').value,
    difficulty: $('f-difficulty').value,
    maxPlayers: Number($('f-maxplayers').value),
    viewDistance: Number($('f-viewdistance').value),
    simulationDistance: Number($('f-simdistance').value),
    spawnProtection: Number($('f-spawnprot').value),
    seed: $('f-seed').value.trim(),
    ramMb: Number($('f-ram').value) * 1024,
    pvp: $('f-pvp').checked,
    onlineMode: $('f-onlinemode').checked,
    whitelist: $('f-whitelist').checked,
    hideFeedback: $('f-hidefeedback').checked,
    autoUpdate: $('f-autoupdate').checked,
  };
}

// ---------- events ----------
function bind() {
  // nav
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.nav-item').forEach((x) => x.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      $('panel-' + b.dataset.panel).classList.add('active');
    };
  });

  $('dash-server-select').onchange = (e) => { state.selected = e.target.value; renderStats(); renderStatus(); renderMetrics(); };

  // player context menu (delegated — the list is re-rendered every tick)
  $('players-list').addEventListener('contextmenu', (e) => {
    const tag = e.target.closest('.player-tag');
    if (!tag) return;
    e.preventDefault();
    openPlayerMenu(tag.dataset.name || tag.textContent.trim(), e.clientX, e.clientY);
  });
  document.addEventListener('click', (e) => { if (!e.target.closest('#ctx-menu')) closeCtx(); });
  document.addEventListener('contextmenu', (e) => {
    if (!e.target.closest('#ctx-menu') && !e.target.closest('.player-tag')) closeCtx();
  });
  window.addEventListener('blur', closeCtx);
  window.addEventListener('resize', closeCtx);

  $('btn-restart').onclick = async () => {
    const id = state.selected;
    if (!id) return;
    $('btn-restart').disabled = true;
    try {
      sysLine('Restarting server…');
      await mc.restartServer(id);
    } catch (e) { toast(e.message, 'err'); }
  };

  $('btn-start').onclick = async () => {
    const id = state.selected;
    if (!id) return toast('Create a server first', 'err');
    $('btn-start').disabled = true;
    try {
      sysLine('Starting server…');
      await mc.startServer(id);
    } catch (e) {
      toast(e.message, 'err');
      sysLine('Start failed: ' + e.message);
      renderStatus();
    }
  };
  $('btn-stop').onclick = async () => {
    try { await mc.stopServer(state.running.id || state.selected); } catch (e) { toast(e.message, 'err'); }
  };

  // copy buttons
  document.querySelectorAll('.copy-btn').forEach((b) => {
    b.onclick = () => {
      const v = $(b.dataset.copy).textContent.trim();
      if (/^[\w.-]+:\d+$/.test(v)) { navigator.clipboard.writeText(v); toast('Copied: ' + v); }
      else toast('Nothing to copy yet', 'err');
    };
  });

  // servers form
  $('btn-new-server').onclick = () => fillForm(null);
  $('f-type').onchange = (e) => loadVersions(e.target.value);
  $('f-ram').oninput = (e) => $('ram-value').textContent = e.target.value + ' GB';
  $('eula-link').onclick = (e) => { e.preventDefault(); mc.openUrl('https://aka.ms/MinecraftEULA'); };
  $('form-cancel').onclick = () => fillForm(null);
  $('btn-pick-world').onclick = async () => {
    const p = await mc.pickPath({
      title: 'Choose a map (.zip or world folder)',
      properties: ['openFile', 'openDirectory'],
      filters: [{ name: 'Minecraft map', extensions: ['zip'] }],
    });
    if (!p) return;
    if (state.editing) {
      const w = await mc.worldInfo(state.editing);
      if (w.exists && !confirm('Replace the current world? It will be moved to a backup.')) return;
      try {
        const r = await mc.importWorld(state.editing, p);
        toast(`Map "${r.name}" imported`);
        refreshWorldStatus(state.editing);
      } catch (e) { toast(e.message, 'err'); }
    } else {
      state.worldImport = p;
      $('world-picked').hidden = false;
      $('world-picked').textContent = 'Will import after creation: ' + p.split(/[\\/]/).pop();
    }
  };
  $('btn-backup-world').onclick = async () => {
    const id = state.editing;
    if (!id) return;
    $('btn-backup-world').disabled = true;
    try {
      const r = await mc.backupWorld(id);
      toast('World backed up');
      sysLine(`World backed up to ${r.name}`);
      refreshWorldStatus(id);
    } catch (e) { toast(e.message, 'err'); }
    $('btn-backup-world').disabled = false;
  };
  $('btn-reset-world').onclick = async () => {
    if (!state.editing) return;
    if (!confirm('Delete the current world? A fresh one generates on next start (your seed applies).')) return;
    try {
      await mc.resetWorld(state.editing);
      toast('World reset');
      refreshWorldStatus(state.editing);
    } catch (e) { toast(e.message, 'err'); }
  };
  $('form-delete').onclick = async () => {
    if (!state.editing) return;
    const s = state.servers.find((x) => x.id === state.editing);
    if (!confirm(`Delete "${s.name}" and all its worlds? This cannot be undone.`)) return;
    try {
      await mc.deleteServer(state.editing);
      toast('Server deleted');
      fillForm(null);
    } catch (e) { toast(e.message, 'err'); }
  };
  $('server-form').onsubmit = async (e) => {
    e.preventDefault();
    const cfg = formConfig();
    if (!cfg.name) return toast('Name your server', 'err');
    if (state.editing) {
      try {
        const s = await mc.updateServer(state.editing, cfg);
        toast('Saved "' + s.name + '"');
        fillForm(null);
      } catch (e2) { toast(e2.message, 'err'); }
      return;
    }
    if (!$('f-eula').checked) return toast('You must agree to the Minecraft EULA', 'err');
    if (!cfg.version || cfg.version.includes('…') || cfg.version.includes('Failed')) return toast('Pick a version', 'err');
    $('form-submit').disabled = true;
    try {
      const s = await mc.createServer(cfg);
      toast(`Server "${s.name}" created!`, 'ok');
      sysLine(`Created ${s.type} ${s.version} server "${s.name}"`);
      if (state.worldImport) {
        sysLine('Importing map…');
        try {
          const r = await mc.importWorld(s.id, state.worldImport);
          toast(`Map "${r.name}" imported`);
        } catch (e2) { toast('Map import failed: ' + e2.message, 'err'); }
        state.worldImport = null;
      }
      state.selected = s.id;
      fillForm(null);
    } catch (e2) {
      toast(e2.message, 'err');
    } finally {
      $('form-submit').disabled = false;
    }
  };

  // console
  const sendCmd = () => {
    const inp = $('console-input');
    const cmd = inp.value.trim().replace(/^\/+/, ''); // "/" is optional
    if (!cmd) return;
    if (state.running.state !== 'online' && state.running.state !== 'starting') {
      return toast('No server is running', 'err');
    }
    mc.sendCommand(cmd);
    sysLine('> ' + cmd);
    inp.value = '';
  };
  attachSuggest($('console-input'), false);
  $('console-send').onclick = sendCmd;
  $('console-input').onkeydown = (e) => { if (e.key === 'Enter' && !e.defaultPrevented) sendCmd(); };
  $('console-clear').onclick = () => { $('console-log').innerHTML = ''; };
  $('chips-edit').onclick = () => {
    document.querySelector('.nav-item[data-panel="settings"]').click();
    $('card-console-presets').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  $('console-add').onclick = () => addPreset('console', KINDS.console.add());
  $('player-add').onclick = () => addPreset('player', KINDS.player.add());
  $('player-add-sep').onclick = () => addPreset('player', { sep: true });
  $('console-reset').onclick = () => resetPresets('console');
  $('player-reset').onclick = () => resetPresets('player');

  // network
  $('net-refresh-ip').onclick = async () => {
    $('net-public-ip').textContent = '…';
    $('net-public-ip').textContent = (await mc.getPublicIp()) || 'unavailable';
  };
  $('btn-upnp-map').onclick = async () => {
    const s = state.servers.find((x) => x.id === state.selected);
    const port = s ? s.port : 25565;
    $('net-upnp-status').textContent = 'Mapping…';
    const r = await mc.upnpMap(port);
    $('net-upnp-status').textContent = r.ok
      ? `✔ Port ${port} forwarded (${r.method === 'natpmp' ? 'NAT-PMP' : 'UPnP'}${r.router ? ' · ' + r.router : ''}) — public IP ${r.publicIp || '?'}`
      : '✘ ' + r.error;
    const warn = $('net-warning');
    const msg = r.ok ? (r.warning || '') : '';
    warn.hidden = !msg;
    warn.textContent = msg ? '⚠ ' + msg : '';
    if (r.ok && r.direct) {
      $('net-public-addr').textContent = `${r.publicIp}:${r.externalPort || port}`;
      $('public-addr').textContent = `${r.publicIp}:${r.externalPort || port}`;
    }
  };
  $('btn-upnp-unmap').onclick = async () => {
    await mc.upnpUnmap();
    $('net-upnp-status').textContent = 'Not mapped';
  };
  $('net-tunnel-provider').onchange = async (e) => {
    const v = e.target.value;
    await mc.saveSettings({ tunnelProvider: v === 'auto' ? 'auto' : v });
    $('playit-setup').hidden = v !== 'playit';
    $('s-tunnelfb').checked = v !== 'none';
    if (v === 'playit') mc.playitRefresh();
  };
  $('btn-tunnel-start').onclick = async () => {
    const s = state.servers.find((x) => x.id === state.selected);
    const port = s ? s.port : 25565;
    const v = $('net-tunnel-provider').value;
    const provider = v === 'auto' ? 'pinggy' : v;
    if (provider === 'none') return toast('Pick a tunnel provider', 'err');
    $('net-tunnel-status').textContent = 'Starting…';
    try {
      const r = await mc.tunnelStart(provider, port);
      $('net-tunnel-status').textContent = r.address ? `Active: ${r.address}` : 'Running (waiting for address…)';
      if (r.address) { $('net-public-addr').textContent = r.address; $('public-addr').textContent = r.address; }
    } catch (e2) {
      $('net-tunnel-status').textContent = 'Failed: ' + e2.message;
    }
  };
  $('btn-tunnel-stop').onclick = async () => {
    await mc.tunnelStop();
    $('net-tunnel-status').textContent = 'Inactive';
  };
  $('playit-open-claim').onclick = () => {
    const u = $('playit-claim-url').textContent;
    if (u && u.startsWith('https://')) mc.openUrl(u);
  };
  // playit in-app account linking
  $('btn-playit-link').onclick = async () => {
    $('btn-playit-link').disabled = true;
    try { await mc.playitLinkStart(); }
    catch (e) { toast('playit link failed: ' + e.message, 'err'); }
    finally { $('btn-playit-link').disabled = false; }
  };
  $('playit-link-cancel').onclick = () => mc.playitLinkCancel();
  $('playit-open-link').onclick = () => {
    if (playit.link && playit.link.url) mc.openUrl(playit.link.url);
  };
  $('playit-code-box').querySelector('[data-copy="playit-code"]').onclick = async () => {
    const c = $('playit-code').textContent.trim();
    if (c && c !== '—') { await navigator.clipboard.writeText(c); toast('Copied: ' + c); }
  };
  $('playit-dash-link').onclick = (e) => { e.preventDefault(); mc.openUrl('https://playit.gg/account'); };
  $('btn-firewall').onclick = async () => {
    const r = await mc.firewallAllow();
    toast(r.ok ? 'Firewall rule added (or already existed)' : r.error, r.ok ? 'ok' : 'err');
  };

  // settings
  $('s-autostart').onchange = (e) => mc.saveSettings({ autoStart: e.target.checked });
  $('s-appupdate').onchange = (e) => mc.saveSettings({ appAutoUpdate: e.target.checked });
  $('update-check').onclick = async () => {
    const st = $('update-status');
    st.textContent = 'Checking…';
    const r = await mc.updateCheck();
    if (r && r.error) st.textContent = 'Could not check: ' + r.error + ' (the releases repo may be private)';
    else if (r && r.update) st.textContent = `Update ${r.tag} available (${Math.round((r.size || 0) / 1e6)} MB).`;
    else st.textContent = 'You are on the latest version.';
  };
  $('update-get').onclick = async () => {
    const st = $('update-status');
    st.textContent = 'Downloading…';
    try {
      const r = await mc.updateDownload();
      if (r.ok) { $('update-apply').classList.remove('hidden'); st.textContent = 'Downloaded — restart to finish updating.'; }
    } catch (e) { st.textContent = 'Download failed: ' + e.message; }
  };
  $('update-apply').onclick = async () => {
    try { await mc.updateApply(); } catch (e) { toast(e.message, 'err'); }
  };
  mc.on('update-available', (u) => {
    $('update-get').classList.toggle('hidden', !u || u.downloaded || !u.url);
    $('update-apply').classList.toggle('hidden', !u || !u.downloaded);
    $('update-status').textContent = u ? (u.downloaded
      ? `Update ${u.tag} downloaded — restart to finish updating.`
      : `Update ${u.tag} available${u.url ? '' : ' (no download for this platform)'}.`) : '';
  });
  $('s-upnp').onchange = (e) => mc.saveSettings({ upnpEnabled: e.target.checked });
  $('s-tunnelfb').onchange = (e) => mc.saveSettings({ tunnelProvider: e.target.checked ? 'auto' : 'none' });
  $('set-open-folder').onclick = () => mc.openPath('root');
  $('open-folder').onclick = () => mc.openPath('root');
}

// ---------- playit account state ----------
let playit = { installed: false, claimed: false, link: null, tunnels: [] };

function renderPlayit() {
  const isPlayit = $('net-tunnel-provider').value === 'playit';
  $('playit-setup').hidden = !isPlayit;
  if (!isPlayit) return;
  const waiting = playit.link && playit.link.status === 'waiting';
  $('playit-acct').textContent = playit.claimed
    ? '✔ Linked'
    : playit.installed ? 'Not linked' : 'Agent not installed';
  $('playit-acct').className = playit.claimed ? 'green' : '';
  $('playit-pre-link').hidden = playit.claimed || waiting;
  $('btn-playit-link').textContent = playit.installed ? 'Link this PC' : 'Install agent & link';
  $('playit-code-box').hidden = !waiting;
  if (waiting) $('playit-code').textContent = playit.link.code;
  $('playit-tunlist').hidden = !playit.claimed;
  if (playit.claimed) {
    const wrap = $('playit-tuns');
    wrap.innerHTML = '';
    if (!playit.tunnels.length) {
      const row = document.createElement('div');
      row.className = 'tun-row';
      const cell = document.createElement('span');
      cell.className = 'tun-none';
      cell.textContent = 'No tunnels on the account yet';
      row.appendChild(cell);
      wrap.appendChild(row);
    }
    for (const t of playit.tunnels) {
      const row = document.createElement('div');
      row.className = 'tun-row';
      const name = document.createElement('span');
      name.textContent = t.name || 'tunnel';
      const port = document.createElement('span');
      port.className = 'small-mono';
      port.textContent = t.localPort != null ? ':' + t.localPort : '—';
      const addr = document.createElement('span');
      if (t.address) { addr.className = 'tun-addr'; addr.textContent = t.address; }
      else { addr.className = 'tun-none'; addr.textContent = t.allocStatus === 'pending' ? 'Allocating…' : 'No address'; }
      row.append(name, port, addr);
      wrap.appendChild(row);
    }
  }
}

// ---------- backend events ----------
mc.on('playit-state', (st) => { Object.assign(playit, st); renderPlayit(); });
mc.on('playit-link', (link) => {
  playit.link = link;
  if (link.status === 'done') { playit.claimed = true; toast('playit account linked ✔'); mc.playitRefresh(); }
  if (link.status === 'failed') toast('playit linking failed', 'err');
  renderPlayit();
});
mc.on('console', (d) => appendConsole(d.text, d.isErr));
mc.on('tick', (t) => {
  if (t.running) {
    const keep = state.running;
    state.running = { ...keep, ...t.running };
    renderStatus();
  }
  renderMetrics(t.running, t.metrics);
});
mc.on('server-status', (d) => {
  if (d.servers) state.servers = d.servers;
  if (d.state === 'offline') {
    if (d.code !== undefined && d.code !== null && d.code !== 0) {
      toast(`Server exited with code ${d.code} — check the console`, 'err');
    }
    state.running = { state: 'offline' };
    renderNetwork({ lan: state.netInfo.lan, public: null, tunnel: null, upnp: { mapped: false } });
    $('net-tunnel-status').textContent = 'Inactive';
    renderMetrics();
  } else {
    state.running = { ...state.running, ...d, state: d.state };
    if (d.state === 'online' && !state.running.startedAt) state.running.startedAt = Date.now();
    if (d.state === 'online') sysLine('Server is online! Share the public address with friends.');
  }
  renderStatus();
  renderServerList();
});
mc.on('servers', (list) => { state.servers = list; renderServerSelect(); renderServerList(); renderStats(); });
mc.on('progress', (d) => showProgress(d.phase, d.downloaded, d.total));
mc.on('network', (info) => renderNetwork(info));
mc.on('tunnel-claim', ({ url }) => {
  $('playit-claim-row').hidden = false;
  $('playit-claim-url').textContent = url;
  toast('playit: open the claim link to connect your free account');
});
mc.on('tunnel-status', (t) => {
  if (!t) return;
  if (t.active) {
    $('net-tunnel-status').textContent = t.address ? `Active: ${t.address}` : 'Running (waiting for address…)';
    if (t.address) { $('net-public-addr').textContent = t.address; $('public-addr').textContent = t.address; }
    if (t.claimUrl) { $('playit-claim-row').hidden = false; $('playit-claim-url').textContent = t.claimUrl; }
  } else {
    $('net-tunnel-status').textContent = 'Inactive';
  }
});

// ---------- init ----------
(async function init() {
  bind();
  const s = await mc.getState();
  state.servers = s.servers;
  state.running = s.running;
  state.settings = s.settings;
  state.presets = s.presets;
  renderChips();
  loadDrafts();
  state.lanIp = s.lanIp;
  state.selected = s.settings.activeServerId || (s.servers[0] && s.servers[0].id) || null;

  // platform-specific labels
  if (s.platform === 'darwin') {
    $('firewall-title').textContent = 'macOS Firewall';
    $('firewall-text').textContent = "macOS may ask to allow incoming Java connections the first time a server starts. If friends can't connect, click below once (asks for your password).";
    document.querySelector('label.toggle.big').childNodes[2].textContent = ' Start at login';
  }

  // Reserve ~20% of total RAM for the OS rather than a fixed 4 GB.
  const maxRam = Math.max(8, Math.min(64, Math.floor(s.totalMemMb / 1024 * 0.8)));
  $('ram-max-label').textContent = maxRam + ' GB';
  $('f-ram').max = maxRam;
  $('s-autostart').checked = !!s.settings.autoStart;
  $('s-upnp').checked = s.settings.upnpEnabled !== false;
  $('s-tunnelfb').checked = (s.settings.tunnelProvider || 'none') !== 'none';
  $('net-tunnel-provider').value = s.settings.tunnelProvider || 'none';
  $('s-appupdate').checked = s.settings.appAutoUpdate !== false;
  $('net-public-ip').textContent = '—';
  $('set-root').textContent = s.root;
  $('console-server-name').textContent = '';
  $('playit-setup').hidden = $('net-tunnel-provider').value !== 'playit';
  document.querySelectorAll('.playit-port').forEach((e) => e.textContent = '25565');

  // java info
  const jl = [];
  if (s.java.system) jl.push(`System Java ${s.java.system.major}`);
  for (const r of s.java.managed) jl.push(`Bundled JRE ${r.major || '?'} (${r.name})`);
  $('java-list').textContent = jl.length ? jl.join(' · ') : 'None yet — downloaded automatically on first start.';

  if (s.tunnel && s.tunnel.active) {
    $('net-tunnel-status').textContent = s.tunnel.address ? `Active: ${s.tunnel.address}` : 'Running';
    if (s.tunnel.claimUrl) { $('playit-claim-row').hidden = false; $('playit-claim-url').textContent = s.tunnel.claimUrl; }
  }
  $('net-upnp-status').textContent = s.upnp && s.upnp.mapped ? `✔ Port ${s.upnp.port} mapped` : 'Not mapped';
  mc.playitState().then((st) => { Object.assign(playit, st); renderPlayit(); });

  renderServerSelect();
  renderStatus();
  renderStats();
  renderServerList();
  fillForm(null);
  mc.getPublicIp().then((ip) => { $('net-public-ip').textContent = ip || 'unavailable'; });
  sysLine('Minecraft Server Manager ready. Create a server, hit Start, share the address.');
})();
