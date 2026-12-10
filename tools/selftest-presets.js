// Offline checks for command presets (console buttons + player right-click menu).
const assert = require('assert');
const P = require('../core/presets');

// defaults survive validation untouched (so "never customised" == "defaults" exactly)
assert.deepStrictEqual(P.sanitizeConsole(P.DEFAULT_CONSOLE), P.DEFAULT_CONSOLE);
assert.deepStrictEqual(P.sanitizePlayer(P.DEFAULT_PLAYER), P.DEFAULT_PLAYER);

// resolve: missing/null -> defaults, but an explicit empty list is respected
assert.deepStrictEqual(P.resolveConsole({}), P.DEFAULT_CONSOLE);
assert.deepStrictEqual(P.resolveConsole({ consolePresets: null }), P.DEFAULT_CONSOLE);
assert.deepStrictEqual(P.resolveConsole({ consolePresets: [] }), []);
assert.deepStrictEqual(P.resolvePlayer({ playerActions: [] }), []);

// console: trims, drops empties, strips leading "/", flattens control chars/newlines, clips lengths
const c = P.sanitizeConsole([
  { label: '  Day  ', cmd: '/time set day' },
  { label: '', cmd: 'list' },
  { label: 'x', cmd: '   ' },
  { label: 'inject', cmd: 'say hi\nstop\r\n//op Evil' },
  { label: 'L'.repeat(100), cmd: 'c'.repeat(1000) },
  null, 42, {},
]);
assert.strictEqual(c.length, 3);
assert.deepStrictEqual(c[0], { label: 'Day', cmd: 'time set day' });
assert.strictEqual(c[1].cmd, 'say hi stop //op Evil', 'a newline can never smuggle in a second command');
assert.ok(!/[\r\n]/.test(c[1].cmd));
assert.strictEqual(c[2].label.length, 32);
assert.strictEqual(c[2].cmd.length, 256);

// limits
assert.strictEqual(P.sanitizeConsole(Array.from({ length: 80 }, (_, i) => ({ label: 'b' + i, cmd: 'c' + i }))).length, 24);
assert.strictEqual(P.sanitizePlayer(Array.from({ length: 80 }, (_, i) => ({ label: 'b' + i, cmd: 'c' + i }))).length, 40);

// player: show/danger normalised, separators kept, junk dropped
const p = P.sanitizePlayer([
  { label: 'Fly', cmd: 'effect give {player} levitation', show: 'op', danger: 1 },
  { sep: true },
  { label: 'Odd', cmd: 'say {player}', show: 'sudo' },
  { label: 'no command', cmd: '' },
]);
assert.deepStrictEqual(p, [
  { label: 'Fly', cmd: 'effect give {player} levitation', show: 'op', danger: true },
  { sep: true },
  { label: 'Odd', cmd: 'say {player}', show: 'always', danger: false },
]);

// not an array -> null (falls back to defaults), never throws
assert.strictEqual(P.sanitizeConsole('rm -rf'), null);
assert.strictEqual(P.sanitizePlayer({ 0: 'x' }), null);

// the save-settings patch is a whitelist
const hostile = JSON.parse('{"__proto__":{"polluted":true},"settingsVersion":99,"evil":"x","tunnelProvider":"rm","upnpEnabled":0,"autoStart":"yes","consolePresets":[{"label":"a","cmd":"b"}],"playerActions":null}');
const out = P.sanitizePatch(hostile);
assert.deepStrictEqual(out, {
  upnpEnabled: false, tunnelProvider: 'none', autoStart: true, consolePresets: [{ label: 'a', cmd: 'b' }], playerActions: null,
});
assert.strictEqual({}.polluted, undefined, 'no prototype pollution');
assert.deepStrictEqual(P.sanitizePatch(null), {});

// what the renderer receives
const r = P.forRenderer({ consolePresets: [{ label: 'a', cmd: 'b' }] });
assert.deepStrictEqual(r.console, [{ label: 'a', cmd: 'b' }]);
assert.deepStrictEqual(r.player, P.DEFAULT_PLAYER);
assert.deepStrictEqual(r.defaults.console, P.DEFAULT_CONSOLE);
assert.deepStrictEqual(r.limits, { console: 24, player: 40 });

console.log('presets: all checks passed');
