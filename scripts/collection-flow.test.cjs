const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const script = fs.readFileSync(__dirname + '/collection-flow.js', 'utf8');
const GiB = 2 ** 30;

function fixture() {
  let now = Date.parse('2026-11-30T03:00:00+08:00');
  const col = { name: 'combined', subscriptions: ['a', 'b'], ignoreFailedRemoteSub: 'quiet' };
  const subs = [{ name: 'a', url: 'https://a.example/token' }, { name: 'b', url: 'https://b.example/token' }];
  const store = new Map([['collections', [col]], ['subs', subs]]);
  const headers = { a: `upload=100; download=200; total=${100 * GiB}`,
    b: `upload=10; download=20; total=${60 * GiB}; expire=2000000000` };
  const failed = new Set();
  const options = {};
  const warns = [];
  class Clock extends Date { static now() { return now; } }
  const ctx = vm.createContext({ Date: Clock, require,
    $substore: { read: key => store.get(key), write: (value, key) => store.set(key, value), warn: msg => warns.push(msg) },
    $options: options,
    flowUtils: { getFlowHeaders: async url => {
      const sub = subs.find(s => s.url === url);
      if (!sub || failed.has(sub.name)) throw Error('Upstream unavailable');
      return headers[sub.name];
    }, normalizeFlowHeader: header => ({ 'subscription-userinfo': header }) }
  });
  vm.runInContext(script, ctx);
  const run = () => ctx.operator([], 'mihomo', { source: { _collection: col } });
  const file = async () => {
    const input = { $content: 'proxies: []\n', $file: { sourceType: 'collection', sourceName: col.name }, $options: {} };
    await ctx.operator(input);
    return input;
  };
  return { ctx, store, col, subs, headers, failed, options, warns, run, file, advance: ms => { now += ms; }, now: () => now };
}

test('all live members aggregate without changing member lists', async () => {
  const f = fixture(); await f.run();
  assert.match(f.col.subUserinfo, new RegExp(`total=${160 * GiB}`));
  assert.equal(f.options._res.headers['x-sub-store-flow-source'], 'upstream');
  assert.deepEqual(f.col.subscriptions, ['a', 'b']);
});

test('temporary source failure keeps verified quota and marks cached source across ordinary/file output', async () => {
  const f = fixture(); await f.run(); f.advance(3600000); f.failed.add('b'); await f.run();
  assert.match(f.col.subUserinfo, new RegExp(`total=${160 * GiB}`));
  assert.equal(f.options._res.headers['x-sub-store-flow-cached'], 'b');
  assert.equal(f.options._res.headers['x-sub-store-flow-skipped'], null);
  assert.ok(f.warns.length);
  const input = await f.file();
  assert.equal(input.$content.split('\n')[0], '# subscription-userinfo: ' + f.col.subUserinfo);
  assert.equal(input.$options._res.headers['subscription-userinfo'], f.col.subUserinfo);
  assert.match(input.$content.split('\n')[1], /"cached":\["b"\]/);
});

test('cold failure refuses partial sum even with ignoreFailedRemoteSub=quiet', async () => {
  const f = fixture(); f.col.subUserinfo = 'last complete snapshot'; f.failed.add('b');
  await assert.rejects(f.run, /No complete quota: b/);
  assert.equal(f.col.subUserinfo, 'last complete snapshot');
  assert.equal(f.store.has('ash_flow_state_v1:combined'), false);
});

test('changing subscription URL cannot reuse old account quota', async () => {
  const f = fixture(); await f.run(); f.subs[1].url = 'https://new-account.example/token'; f.failed.add('b');
  await assert.rejects(f.run, /No complete quota: b/);
});

test('cache older than 24 hours refuses successful-looking partial total', async () => {
  const f = fixture(); await f.run(); const prior = f.col.subUserinfo;
  f.advance(24 * 3600000 + 1); f.failed.add('b');
  await assert.rejects(f.run, /No complete quota: b/);
  assert.equal(f.col.subUserinfo, prior);
});

test('freshly confirmed expired account is excluded; failed expired cache is rejected', async () => {
  const f = fixture(); f.headers.b = `upload=1; download=2; total=${60 * GiB}; expire=${Math.floor(f.now()/1000)+60}`;
  await f.run(); f.advance(120000); f.failed.add('b'); await assert.rejects(f.run, /No complete quota: b/);
  f.failed.clear(); await f.run(); assert.match(f.col.subUserinfo, new RegExp(`total=${100 * GiB}`));
});

test('duplicate URL counts once and tag members are included', async () => {
  const f = fixture(); f.subs.push({ name: 'duplicate', url: f.subs[0].url, tag: ['extra'] });
  f.col.subscriptionTags = ['extra']; await f.run();
  assert.match(f.col.subUserinfo, new RegExp(`total=${160 * GiB}`));
});

test('existing backend successful header record migrates using exact URL+UA provenance', async () => {
  const f = fixture(); const key = crypto.createHash('md5').update('clash.meta/v1.19.27' + f.subs[1].url).digest('hex');
  f.store.set('#sub-store-cached-headers-resource', JSON.stringify({ [key]: { time: f.now() - 3600000 + 60000, data: f.headers.b } }));
  f.failed.add('b'); await f.run(); assert.match(f.col.subUserinfo, new RegExp(`total=${160 * GiB}`));
  assert.equal(f.options._res.headers['x-sub-store-flow-cached'], 'b');
  assert.equal(f.store.get('ash_flow_cache_v1:b').observedAt, f.now() - 3600000);
});

test('invalid new header uses verified cache, while corrupted cache cannot fabricate quota', async () => {
  const f = fixture(); await f.run(); f.headers.b = '<html>gateway error</html>'; await f.run();
  assert.equal(f.options._res.headers['x-sub-store-flow-cached'], 'b');
  f.store.get('ash_flow_cache_v1:b').header = 'invalid'; await assert.rejects(f.run, /No complete quota: b/);
});
