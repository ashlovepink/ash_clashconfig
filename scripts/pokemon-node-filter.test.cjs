const test = require('node:test');
const assert = require('node:assert/strict');
const pattern = require('./pokemon-node-filter.json').high_multiplier_regex;
const filter = new RegExp(pattern.replace(/^\(\?i\)/, ''), 'i');
test('low and normal rates survive without matching their decimal tails', () => {
  for (const rate of ['0.1', '0.15', '0.4', '0.5', '0.99', '1', '1.5', '2', '3', '3.99']) {
    for (const suffix of ['x', 'X', '×', '倍']) assert.equal(filter.test('香港01【' + rate + suffix + '】'), false, rate + suffix);
  }
});
test('rates at or above four remain excluded across real node name styles', () => {
  for (const rate of ['4', '4.5', '6', '10', '15', '104']) {
    for (const name of [rate+'x', '日本01【'+rate+'x】', '美国01 '+rate+' 倍', '香港01 ['+rate+'X]']) assert.equal(filter.test(name), true, name);
  }
});

const rename = require('./pokemon-node-filter.json').fallback_rate_rename;
function normalize(name) { for (const {expr, now} of rename) name = name.replace(new RegExp(expr), now); return name; }
test('new node naming formats retain explicit fractional and normal rates', () => {
  assert.equal(normalize('日本-FW-JP3-流量倍率:0.6'), '日本-FW-JP3 [0.6x]');
  assert.equal(normalize('韩国01三网优化 2x'), '韩国01三网优化 [2x]');
  assert.equal(normalize('新节点 倍率:0.15'), '新节点 [0.15x]');
  assert.equal(normalize('新节点【0.5x】'), '新节点 [0.5x]');
});
test('existing normalized labels and unknown rates remain unchanged', () => {
  for (const name of ['日本01 [0.5x] [ss_a]', 'unknown node', '香港01']) assert.equal(normalize(name), name);
});
