// Command presets: the console quick-buttons and the player right-click menu.
// Defaults live here (single source of truth). A user's customised list is stored
// in settings.json; "never customised" stays null so future default
// improvements still reach them.
//
// Console preset : { label, cmd }
// Player action  : { label, cmd, show: 'always'|'op'|'nonop', danger } | { sep: true }
//   {player} in a player action's command is replaced by the clicked player's name.

const DEFAULT_CONSOLE = [
  { label: 'list', cmd: 'list' },
  { label: 'save-all', cmd: 'save-all' },
  { label: 'time set day', cmd: 'time set day' },
  { label: 'weather clear', cmd: 'weather clear' },
  { label: 'say hello', cmd: 'say Hello from the manager!' },
];

const DEFAULT_PLAYER = [
  { label: 'Gamemode: Survival', cmd: 'gamemode survival {player}', show: 'always', danger: false },
  { label: 'Gamemode: Creative', cmd: 'gamemode creative {player}', show: 'always', danger: false },
  { label: 'Gamemode: Adventure', cmd: 'gamemode adventure {player}', show: 'always', danger: false },
  { label: 'Gamemode: Spectator', cmd: 'gamemode spectator {player}', show: 'always', danger: false },
  { sep: true },
  { label: 'Make operator (allow commands)', cmd: 'op {player}', show: 'nonop', danger: false },
  { label: 'Remove operator', cmd: 'deop {player}', show: 'op', danger: false },
  { sep: true },
  { label: 'Kick player', cmd: 'kick {player}', show: 'always', danger: false },
  { label: 'Ban player', cmd: 'ban {player}', show: 'always', danger: true },
];

// Command suggestions shown while editing presets and in the console input.
// Entries containing {player} are only offered where a player target exists
// (the player-menu editor; not the console button editor or console input).
const COMMANDS = [
  // moderation (player-targeted)
  'kick {player}', 'ban {player}', 'pardon {player}', 'op {player}', 'deop {player}',
  'whitelist add {player}', 'whitelist remove {player}',
  // gameplay (player-targeted)
  'gamemode survival {player}', 'gamemode creative {player}', 'gamemode adventure {player}',
  'gamemode spectator {player}', 'tp {player} ~ ~ ~',
  'give {player} minecraft:diamond 16', 'xp add {player} 10 levels',
  'effect give {player} instant_health 1 5', 'effect give {player} night_vision infinite',
  'effect clear {player}', 'clear {player}', 'kill {player}', 'spectate',
  'msg {player} Hello!', 'title {player} title "Welcome"',
  // world / server control
  'list', 'say Hello everyone!', 'stop', 'save-all', 'save-off', 'save-on',
  'difficulty peaceful', 'difficulty easy', 'difficulty normal', 'difficulty hard',
  'time set day', 'time set noon', 'time set night', 'weather clear', 'weather rain', 'weather thunder',
  'gamerule keepInventory true', 'gamerule doDaylightCycle false', 'gamerule doMobSpawning true',
  'gamerule sendCommandFeedback false', 'gamerule broadcastConsoleToOps false',
  'seed', 'mspt', 'tps', 'worldborder set 1000', 'whitelist on', 'whitelist off', 'whitelist list',
  'defaultgamemode survival', 'setworldspawn', 'spawnpoint', 'locate structure village',
];

const MAX_CONSOLE = 24;
const MAX_PLAYER = 40;

// one line, no control characters, bounded length
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const cleanCmd = (s) => clip(s, 256).replace(/^\/+/, '').trim();

function sanitizeConsole(list) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, MAX_CONSOLE)
    .map((p) => ({ label: clip(p && p.label, 32), cmd: cleanCmd(p && p.cmd) }))
    .filter((p) => p.label && p.cmd);
}

function sanitizePlayer(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const a of list.slice(0, MAX_PLAYER)) {
    if (a && a.sep) { out.push({ sep: true }); continue; }
    const label = clip(a && a.label, 48);
    const cmd = cleanCmd(a && a.cmd);
    if (!label || !cmd) continue;
    out.push({ label, cmd, show: ['always', 'op', 'nonop', 'quiet'].includes(a.show) ? a.show : 'always', danger: !!a.danger });
  }
  return out;
}

const resolveConsole = (settings) => (Array.isArray(settings && settings.consolePresets) ? sanitizeConsole(settings.consolePresets) : DEFAULT_CONSOLE);
const resolvePlayer = (settings) => (Array.isArray(settings && settings.playerActions) ? sanitizePlayer(settings.playerActions) : DEFAULT_PLAYER);

// Keys the UI may change through save-settings; everything else is ignored.
const SETTING_KEYS = ['upnpEnabled', 'tunnelProvider', 'autoStart', 'activeServerId', 'consolePresets', 'playerActions', 'appAutoUpdate'];

function sanitizePatch(patch) {
  const out = {};
  for (const k of SETTING_KEYS) {
    if (!(k in (patch || {}))) continue;
    if (k === 'consolePresets') out[k] = patch[k] === null ? null : sanitizeConsole(patch[k]);
    else if (k === 'playerActions') out[k] = patch[k] === null ? null : sanitizePlayer(patch[k]);
    else if (k === 'tunnelProvider') out[k] = ['none', 'auto', 'pinggy', 'playit'].includes(patch[k]) ? patch[k] : 'none';
    else if (k === 'activeServerId') out[k] = patch[k] == null ? null : clip(patch[k], 64);
    else out[k] = !!patch[k];
  }
  return out;
}

// what the renderer needs: the effective lists plus the defaults (for "reset")
function forRenderer(settings) {
  return {
    console: resolveConsole(settings),
    player: resolvePlayer(settings),
    defaults: { console: DEFAULT_CONSOLE, player: DEFAULT_PLAYER },
    limits: { console: MAX_CONSOLE, player: MAX_PLAYER },
    commands: COMMANDS,
  };
}

module.exports = {
  DEFAULT_CONSOLE, DEFAULT_PLAYER, sanitizeConsole, sanitizePlayer, sanitizePatch, resolveConsole, resolvePlayer, forRenderer,
};
