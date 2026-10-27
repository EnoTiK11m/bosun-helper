'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'src/grafana/rule-graph-parser.js'), 'utf8');
const host = {};
for (const name of ['fetch', 'chrome', 'localStorage', 'sessionStorage', 'setTimeout', 'setInterval', 'BosunHelperPromQL']) {
  Object.defineProperty(host, name, { get() { throw Error('Unexpected implicit dependency: ' + name); } });
}
vm.runInNewContext(source, host);
assert.deepEqual(Object.keys(host), ['BosunHelperRuleGraphParser']);
const factory = host.BosunHelperRuleGraphParser.createRuleGraphParser;
const absent = factory();
const context = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'src/grafana/promql.js'), 'utf8'), context);
const promql = context.BosunHelperPromQL;
let validations = 0;
const dependency = { ...promql, applyAlertTagsToPromQuery(...args) {
  validations++; return promql.applyAlertTagsToPromQuery(...args);
} };
const first = factory({ promqlApi: dependency });
const second = factory({ promqlApi: promql });
const config = `alert synthetic.parser {
  $usage_graph = promras('''sum by (site) (synthetic_metric)''', '5m', '2h', '')
  warn = 1
}`;
const resolve = parser => parser.resolveAlertGraph(config, 'synthetic.parser');
const plain = value => JSON.parse(JSON.stringify(value));
assert.equal(resolve(absent).ok, false);
assert.equal(resolve(first).ok, true);
assert.ok(validations > 0);
assert.deepEqual(plain(resolve(first)), plain(resolve(second)));
assert.notEqual(first.resolveAlertGraphs, second.resolveAlertGraphs);
assert.deepEqual([first.MAX_CONFIG_LENGTH, first.MAX_ALERT_BLOCK_LENGTH, first.MAX_ASSIGNMENTS, first.MAX_RESOLVE_DEPTH],
  [8 * 1024 * 1024, 512 * 1024, 256, 16]);
const names = [' synthetic.parser ', 'synthetic.parser', null, 'bad name'];
assert.deepEqual(Array.from(first.normalizeAlertNames(names)), ['synthetic.parser']);
assert.deepEqual(names, [' synthetic.parser ', 'synthetic.parser', null, 'bad name']);
assert.equal(first.normalizeAlertNames(Array.from({ length: 2100 }, (_, i) => 'synthetic.' + i)).length, 2000);
const one = first.buildAlertResolutionIndex(config), two = first.buildAlertResolutionIndex(config);
assert.notEqual(one, two);
assert.deepEqual(plain(one.get('synthetic.parser')), plain(resolve(first)));
assert.deepEqual(Array.from(first.resolveAlertGraphs(config, names).keys()), ['synthetic.parser']);
assert.deepEqual(plain(resolve(first)), plain(resolve(first)));
dependency.applyAlertTagsToPromQuery = () => '';
assert.equal(resolve(first).ok, false, 'Explicit dependency must remain live by reference');
assert.equal(resolve(second).ok, true, 'Independent factory must retain its own dependency');
assert.equal(first.buildAlertResolutionIndex('not a rule').size, 0);
assert.equal(first.resolveAlertGraph('not a rule', 'synthetic.parser').ok, false);
assert.equal(resolve(second).ok, true, 'Rejected calls must not poison later work');
const facade = fs.readFileSync(path.join(root, 'src/grafana/bosun-rule-graph.js'), 'utf8');
assert.throws(() => vm.runInNewContext(facade, {}), /createRuleGraphParser/,
  'Missing required parser must fail visibly before any source request');
console.log('Rule graph parser tests passed (inert factories, explicit/live dependencies, isolated state, contracts and loading failure).');
