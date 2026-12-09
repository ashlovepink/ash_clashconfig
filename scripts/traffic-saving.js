// Sub-Store file operator: lowest-rate-first fallback over round-robin rate pools.
// Run after node import; keep the lowest three distinct rates for every subscription.
// Airport-independent, explicit multiplier labels only. Never infer from node IDs,
// prices, bandwidth or an unmarked name. NFKC handles full-width digits/symbols.
function explicitRate(name) {
  const text = String(name || '').normalize('NFKC');
  const number = '(?:[0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)';
  const left = '(?:^|[^A-Za-z0-9_.+\\-/]|[A-Za-z0-9\\u0080-\\uFFFF][_-])';
  const right = '(?![A-Za-z0-9_./])';
  const expressions = [
    new RegExp(left + '(' + number + ')\\s*(?:x|×|倍率|倍(?!率))(?!\\s*[:=]?\\s*[0-9.])' + right, 'gi'),
    new RegExp(left + '(?:x|×)\\s*(' + number + ')' + right, 'gi'),
    new RegExp(left + '(?:流量倍率|倍率|multiplier|rate)\\s*[:=]?\\s*(' + number + ')(?![0-9.])(?:\\s*(?:x|×|倍))?' + right, 'gi')
  ];
  const rates = new Set();
  for (const expression of expressions) {
    for (const match of text.matchAll(expression)) {
      const rate = Number(match[1]);
      if (Number.isFinite(rate) && rate >= 0) rates.add(rate);
    }
  }
  return rates.size === 1 ? [...rates][0] : null;
}
function operator(input) {
  const content = input.$content || '{}';
  const configuration = yaml.safeLoad(content) || {};
  const group = (configuration['proxy-groups'] || []).find(g => g.name === '💸 流量节省');
  if (!group) return input;
  if (group.type !== 'fallback' || !group.filter) {
    throw new Error('流量节省需要 fallback 类型和倍率筛选条件');
  }
  const pattern = group.filter.replace(/^\(\?i\)/, '');
  const filter = new RegExp(pattern, group.filter.startsWith('(?i)') ? 'i' : '');
  const members = (configuration.proxies || []).flatMap((node, index) => {
    if (/tailscale/i.test(node.name || '')) return [];
    const rate = explicitRate(node.name);
    // Apply the template's rate eligibility rule to the parsed value; do not
    // require new airports to rename nodes or alter existing group references.
    if (rate === null || !filter.test('[' + rate + 'x]')) return [];
    return [{ name: node.name, rate, index }];
  }).sort((a, b) => a.rate - b.rate || a.index - b.index);
  // Rebuild only our generated helpers, so repeated processing is idempotent.
  const prefix = '💸 节省池 ';
  const groups = configuration['proxy-groups'].filter(g => !g.name.startsWith(prefix));
  const tiers = new Map();
  for (const member of members) {
    if (!tiers.has(member.rate) && tiers.size === 3) break;
    if (!tiers.has(member.rate)) tiers.set(member.rate, []);
    tiers.get(member.rate).push(member.name);
  }
  const pools = [...tiers].map(([rate, names]) => ({
    name: prefix + rate + 'x', type: 'load-balance', strategy: 'round-robin',
    proxies: names, url: group.url, interval: group.interval || 60,
    timeout: group.timeout || 3000, lazy: false,
    'expected-status': group['expected-status'] || 204, hidden: true
  }));
  group.proxies = pools.length ? pools.map(pool => pool.name) : ['REJECT'];
  configuration['proxy-groups'] = [...groups, ...pools];
  // Explicit order is essential: include-all would reintroduce name-based sorting.
  delete group['include-all'];
  delete group['include-all-proxies'];
  delete group['include-all-providers'];
  delete group.use;
  const flowComment = content.match(/^(?:# subscription-(?:userinfo|flow-status): [^\r\n]*\r?\n)+/);
  input.$content = (flowComment ? flowComment[0] : '') + yaml.safeDump(configuration);
  return input;
}
