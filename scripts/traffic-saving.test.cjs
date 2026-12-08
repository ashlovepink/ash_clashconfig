const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/traffic-saving.js', 'utf8');
// JSON is a YAML subset; live Sub-Store previews cover the actual YAML parser.
const context = vm.createContext({ yaml: {
  safeLoad: text => JSON.parse(text.replace(/^(?:#.*\n)+/, '')),
  safeDump: JSON.stringify
} });
vm.runInContext(source, context);
const name = '💸 流量节省';
function run(names, extra = {}) {
  const cfg = { proxies: names.map(name => ({ name, type: 'socks5' })),
    'proxy-groups': [{ name, type: 'fallback', filter: '(?i)\\[[0-9]+(?:\\.[0-9]+)?x\\]', proxies: ['REJECT'], ...extra }] };
  const input = { $content: '# subscription-userinfo: upload=1; download=2; total=3\n' + JSON.stringify(cfg), $options: { marker: 1 } };
  return context.operator(input);
}
test('lowest three distinct rates, unknown and ambiguous names, stable ties', () => {
  const names = ['A [0.5x]', 'B [0.2x]', 'C [0.1x]', 'D [0.5x]', 'E [0.6x]', 'unknown', 'boundary [0.5001x]', 'ambiguous [0.1x] [2x]'];
  const out = run(names, { 'include-all': true });
  const cfg = JSON.parse(out.$content.split('\n').slice(1).join('\n'));
  assert.deepEqual(cfg['proxy-groups'][0].proxies, ['💸 节省池 0.1x', '💸 节省池 0.2x', '💸 节省池 0.5x']);
  assert.deepEqual(cfg['proxy-groups'].slice(1).map(g => g.proxies), [['C [0.1x]'], ['B [0.2x]'], ['A [0.5x]', 'D [0.5x]']]);
  assert.ok(cfg['proxy-groups'].slice(1).every(g => g.type === 'load-balance' && g.strategy === 'round-robin' && g.hidden));
  assert.deepEqual(cfg.proxies.map(n => n.name), names);
  assert.equal(cfg['proxy-groups'][0]['include-all'], undefined);
  assert.ok(out.$content.startsWith('# subscription-userinfo: upload=1; download=2; total=3\n'));
  assert.equal(out.$options.marker, 1);
  assert.equal(context.operator(out).$content, out.$content);
});
test('new fractional rate enters correct position automatically', () => {
  const cfg = JSON.parse(run(['A [0.5x]', 'new [0.15x]', 'B [0.1x]']).$content.split('\n').slice(1).join('\n'));
  assert.deepEqual(cfg['proxy-groups'][0].proxies, ['💸 节省池 0.1x', '💸 节省池 0.15x', '💸 节省池 0.5x']);
});
test('Pokemon-only subscriptions use their own lowest rates and balance accounts', () => {
  const cfg = JSON.parse(run(['A [1x]', 'B [1x]', 'C [2x]', 'D [3x]', 'E [4x]']).$content.split('\n').slice(1).join('\n'));
  assert.deepEqual(cfg['proxy-groups'][0].proxies, ['💸 节省池 1x', '💸 节省池 2x', '💸 节省池 3x']);
  assert.deepEqual(cfg['proxy-groups'][1].proxies, ['A [1x]', 'B [1x]']);
});
test('no valid rate rejects; unmarked, ambiguous and Tailscale nodes cannot become the default', () => {
  const cfg = JSON.parse(run(['unmarked', 'bad [0.1x] [2x]', 'Tailscale [0x]']).$content.split('\n').slice(1).join('\n'));
  assert.deepEqual(cfg['proxy-groups'][0].proxies, ['REJECT']);
});
test('new lower rates displace the highest tier, not same-rate accounts', () => {
  const cfg = JSON.parse(run(['A [0.1x]', 'B [0.15x]', 'C [0.2x]', 'D [0.5x]', 'E [0.1x]']).$content.split('\n').slice(1).join('\n'));
  assert.deepEqual(cfg['proxy-groups'][0].proxies, ['💸 节省池 0.1x', '💸 节省池 0.15x', '💸 节省池 0.2x']);
  assert.deepEqual(cfg['proxy-groups'][1].proxies, ['A [0.1x]', 'E [0.1x]']);
});
test('cached quota provenance survives node sorting and repeated processing', () => {
  const input = run(['A [0.1x]']);
  const status = '# subscription-flow-status: {"complete":true,"cached":["source-b"]}\n';
  input.$content = input.$content.replace('\n', '\n' + status);
  const out = context.operator(input);
  assert.ok(out.$content.includes(status));
  assert.equal(context.operator(out).$content, out.$content);
});

test('same-rate accounts share one pool; stale generated helpers are replaced', () => {
  const out = run(['A [0.1x] [account_a]', 'B [0.1x] [account_b]', 'C [0.2x]']);
  const cfg = JSON.parse(out.$content.split('\n').slice(1).join('\n'));
  assert.deepEqual(cfg['proxy-groups'][1].proxies, ['A [0.1x] [account_a]', 'B [0.1x] [account_b]']);
  cfg.proxies.splice(0, 2);
  out.$content = JSON.stringify(cfg);
  const updated = JSON.parse(context.operator(out).$content);
  assert.deepEqual(updated['proxy-groups'].map(g => g.name), [name, '💸 节省池 0.2x']);
});
