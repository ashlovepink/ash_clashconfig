// One flow policy for collection downloads, file downloads, and Gist publication.
// Node download failures and quota-read failures are independent.
const FLOW_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function flowFields(header) {
  const result = Object.fromEntries(String(header || '').split(';').filter(Boolean)
    .map(pair => { const i = pair.indexOf('='); return [pair.slice(0, i).trim(), decodeURIComponent(pair.slice(i + 1).trim())]; }));
  for (const key of ['upload', 'download', 'total']) {
    if (!/^\d+$/.test(result[key] || '') || !Number.isSafeInteger(Number(result[key]))) {
      throw new Error(`Invalid quota field: ${key}`);
    }
    result[key] = Number(result[key]);
  }
  const expire = result.expire == null ? 0 : Number(result.expire);
  if (!Number.isSafeInteger(expire) || expire < 0) throw new Error('Invalid quota expiry');
  return { upload: result.upload, download: result.download, total: result.total, expire };
}

function flowHeader(fields) {
  return `upload=${fields.upload}; download=${fields.download}; total=${fields.total}` +
    (fields.expire ? `; expire=${fields.expire}` : '');
}

function flowArguments(url) {
  const fragment = url.split('#')[1];
  if (!fragment) return {};
  const decoded = decodeURIComponent(fragment);
  if (decoded.startsWith('{')) return JSON.parse(decoded);
  return Object.fromEntries(fragment.split('&').map(pair => {
    const i = pair.indexOf('=');
    return [i < 0 ? pair : pair.slice(0, i), i < 0 ? true : decodeURIComponent(pair.slice(i + 1))];
  }));
}

function flowIdentity(subscription, url, args) {
  // Stored only in Sub-Store private storage, never in logs or output comments.
  return JSON.stringify([url.split('#')[0], args.flowUrl || '', args.flowHeaders || '',
    args.flowUserAgent || '', subscription.subUserinfo || '']);
}

function usableFlowCache(record, identity, now) {
  if (!record || record.schema !== 1 || record.identity !== identity ||
      !Number.isFinite(record.observedAt) || record.observedAt > now ||
      now - record.observedAt > FLOW_MAX_AGE_MS) return false;
  try {
    const fields = flowFields(record.header);
    return !fields.expire || fields.expire * 1000 > now;
  } catch (_) { return false; }
}

function legacyFlowCache(subscription, url, args, identity, now) {
  // Migrate actual successful HTTP header records already retained by this backend.
  // A cache miss, changed URL, or unavailable provenance never becomes zero quota.
  if (subscription.subUserinfo || args.flowUrl || args.flowHeaders || args.headers || args.noCache) return null;
  try {
    const settings = $substore.read('settings') || {};
    const ua = args.flowUserAgent || settings.defaultFlowUserAgent || 'clash.meta/v1.19.27';
    const key = require('crypto').createHash('md5').update(ua + url.split('#')[0]).digest('hex');
    const records = JSON.parse($substore.read('#sub-store-cached-headers-resource') || '{}');
    const item = records[key];
    const ttl = Number(args.headersCacheTtl || settings.headersCacheTtl || 60) * 1000;
    if (!item || !Number.isFinite(ttl) || ttl <= 0) return null;
    const record = { schema: 1, identity, observedAt: item.time - ttl, header: flowHeader(flowFields(item.data)) };
    return usableFlowCache(record, identity, now) ? record : null;
  } catch (_) { return null; }
}

async function readMemberFlow(subscription, collection, now) {
  const url = String(subscription.url || '').split(/[\r\n]+/).map(v => v.trim()).find(Boolean);
  if (!url || subscription.noFlow) throw new Error(`Missing quota source: ${subscription.name}`);
  const args = flowArguments(url);
  if (args.noFlow) throw new Error(`Quota reading disabled: ${subscription.name}`);
  const identity = flowIdentity(subscription, url, args);
  const cacheKey = `ash_flow_cache_v1:${subscription.name}`;
  // Read the old successful record BEFORE a failed request can alter backend cache state.
  const cached = $substore.read(cacheKey) || legacyFlowCache(subscription, url, args, identity, now);
  let record;
  let usedCache = false;
  try {
    let header = await flowUtils.getFlowHeaders(url, args.flowUserAgent, undefined,
      subscription.proxy || collection.proxy, args.flowUrl, args.flowHeaders);
    if (subscription.subUserinfo) {
      const custom = /^https?:\/\//.test(subscription.subUserinfo)
        ? await flowUtils.getFlowHeaders(undefined, undefined, undefined,
          subscription.proxy || collection.proxy, subscription.subUserinfo)
        : subscription.subUserinfo;
      header = [custom, header].filter(Boolean).join(';');
    }
    const fields = flowFields(flowUtils.normalizeFlowHeader(header, true)?.['subscription-userinfo']);
    record = { schema: 1, identity, observedAt: now, header: flowHeader(fields) };
  } catch (_) {
    if (!usableFlowCache(cached, identity, now)) {
      throw new Error(`No complete quota: ${subscription.name}; upstream failed and no recent verified record is available`);
    }
    record = cached;
    usedCache = true;
    $substore.warn(`Quota ${subscription.name}: using successful record from ${new Date(record.observedAt).toISOString()}; quota is not live`);
  }
  $substore.write(record, cacheKey);
  return { name: subscription.name, fields: flowFields(record.header),
    observedAt: record.observedAt, cached: usedCache };
}

async function operator(input, targetPlatform, context) {
  const file = input && !Array.isArray(input) && input.$file;
  const collections = $substore.read('collections') || [];
  let collection = context?.source?._collection;
  if (file) {
    if (file.sourceType !== 'collection') throw new Error('File quota requires a collection source');
    collection = collections.find(c => c.name === file.sourceName);
  }
  if (!collection) throw new Error('Quota aggregation requires a collection');
  const subscriptions = $substore.read('subs') || [];
  const names = new Set(collection.subscriptions || []);
  for (const sub of subscriptions) {
    if ((sub.tag || []).some(tag => (collection.subscriptionTags || []).includes(tag))) names.add(sub.name);
  }
  const now = Date.now();
  const seen = new Set();
  const sources = [];
  const fields = { upload: 0, download: 0, total: 0, expire: 0 };
  for (const name of names) {
    const subscription = subscriptions.find(s => s.name === name);
    if (!subscription) throw new Error(`Missing subscription: ${name}`);
    const url = String(subscription.url || '').split(/[\r\n]+/).map(v => v.trim()).find(Boolean);
    const key = String(url || '').split('#')[0];
    if (!key) throw new Error(`Missing subscription URL: ${name}`);
    if (seen.has(key)) continue;
    seen.add(key);
    const source = await readMemberFlow(subscription, collection, now);
    // Only a successful read confirming expiry can exclude a member.
    if (source.fields.expire && source.fields.expire * 1000 <= now) continue;
    sources.push(source);
    for (const field of ['upload', 'download', 'total']) {
      fields[field] += source.fields[field];
      if (!Number.isSafeInteger(fields[field])) throw new Error('Quota sum overflow');
    }
    if (source.fields.expire) fields.expire = fields.expire
      ? Math.min(fields.expire, source.fields.expire) : source.fields.expire;
  }
  if (!sources.length) throw new Error('No valid quota sources; refusing empty quota');
  const header = flowHeader(fields);
  const cached = sources.filter(s => s.cached).map(s => s.name);
  const status = { version: 1, complete: true, cached, sources: sources.map(s =>
    ({ name: s.name, observedAt: new Date(s.observedAt).toISOString(), cached: s.cached })) };
  // Commit the combined state only after EVERY current member has been accounted for.
  const stored = collections.find(c => c.name === collection.name);
  if (stored) { stored.subUserinfo = header; $substore.write(collections, 'collections'); }
  $substore.write({ ...status, header, updatedAt: new Date(now).toISOString() }, `ash_flow_state_v1:${collection.name}`);
  const options = file ? input.$options : $options;
  if (options) {
    options._res = options._res || {};
    options._res.headers = { ...(options._res.headers || {}), 'subscription-userinfo': header,
      'x-sub-store-flow-source': cached.length ? 'last-known' : 'upstream',
      'x-sub-store-flow-cached': cached.length ? cached.join(',') : null,
      'x-sub-store-flow-skipped': null };
  }
  if (file) {
    input.$content = `# subscription-userinfo: ${header}\n# subscription-flow-status: ${JSON.stringify(status)}\n` +
      String(input.$content || '').replace(/^(?:# subscription-(?:userinfo|flow-status): [^\r\n]*\r?\n)+/, '');
  }
  return input;
}
