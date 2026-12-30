'use strict';

const assert = require('node:assert/strict');

const CONTENT = 'src/bosun/content.js';
// Это состав поставки, а не строгая цепочка между независимыми factories.
const BOSUN_PROVIDERS = Object.freeze([
  'config.js',
  'src/shared/shared-utils.js',
  'src/settings/settings.js',
  'src/settings/settings-compat.js',
  'src/settings/settings-ui.js',
  'src/shared/diagnostics.js',
  'src/shared/sound.js',
  'src/bosun/alerts-data.js',
  'src/bosun/note-action-state.js',
  'src/bosun/alert-note-state.js',
  'src/shared/note-ledger.js',
  'src/bosun/single-alert-age.js',
  'src/bosun/needack-baseline.js',
  'src/bosun/needack-severity.js',
  'src/grafana/promql.js',
  'src/grafana/rule-graph-parser.js',
  'src/grafana/bosun-rule-graph.js',
  'src/bosun/page-utils.js',
  'src/shared/styles.js',
  'src/bosun/activity.js',
  'src/bosun/action-templates.js',
  'src/grafana/grafana-handoff.js',
  'src/bosun/new-alert-tracker.js',
  'src/shared/refresh-coordinator.js',
  'src/bosun/priority-alerts.js',
  'src/bosun/toolbar-status.js',
  'src/bosun/toolbar.js',
  'src/bosun/copy.js',
  'src/bosun/last-action.js',
  'src/bosun/snapshot-index.js',
  'src/bosun/snapshot-state.js',
  'src/bosun/alert-marker-cache.js',
  'src/bosun/dom-observers.js',
  'src/bosun/acknowledged-compact.js',
  'src/bosun/priority-ui.js',
  'src/bosun/sla-core.js',
  'src/bosun/sla-runtime.js'
]);
const BOSUN_EDGES = Object.freeze([
  ...BOSUN_PROVIDERS.map(provider => Object.freeze([provider, CONTENT])),
  // Rule graph захватывает PromQL во время IIFE, до composition root.
  Object.freeze(['src/grafana/promql.js', 'src/grafana/bosun-rule-graph.js']),
  Object.freeze(['src/grafana/rule-graph-parser.js', 'src/grafana/bosun-rule-graph.js']),
  // Сохранены прежние консервативные ограничения manifest, хотя factories получают store явно.
  Object.freeze(['src/settings/settings.js', 'src/settings/settings-ui.js']),
  Object.freeze(['src/settings/settings.js', 'src/bosun/action-templates.js']),
  Object.freeze(['src/bosun/sla-core.js', 'src/bosun/sla-runtime.js'])
]);
const IDENTITY = Object.freeze([
  Object.freeze(['src/bosun/group-identity-page.js', 'MAIN']),
  Object.freeze(['src/bosun/group-identity.js', 'ISOLATED']),
  Object.freeze(['src/bosun/note-action-page.js', 'MAIN']),
  Object.freeze(['src/bosun/note-action-observer.js', 'ISOLATED'])
]);
const LEDGER_WORKER = 'src/background/note-ledger-worker.js';
const LEDGER_IMPORTS = Object.freeze(['config.js', 'src/bosun/note-action-state.js', 'src/bosun/alert-note-state.js', 'src/bosun/snapshot-state.js',
  'src/bosun/alert-marker-cache.js', 'src/shared/note-ledger.js']);
function validateLedgerWorker(source) {
  const matches = [...source.matchAll(/\bimportScripts\(([^)]*)\)/g)];
  assert.equal(matches.length, 1, 'Expected one static worker import list');
  const paths = [...matches[0][1].matchAll(/'([^']+)'/g)].map(match =>
    require('node:path').posix.normalize(require('node:path').posix.join('src/background', match[1])));
  assert.equal(matches[0][1].replace(/'[^']+'/g, '').replace(/[\s,]/g, ''), '', 'Dynamic worker imports are forbidden');
  assert.deepEqual(paths, LEDGER_IMPORTS, 'Worker imports drifted from packaging contract');
}

function validateManifestContract(manifest) {
  assert.equal(manifest.manifest_version, 3, 'Expected MV3');
  assert.deepEqual(manifest.background, { service_worker: LEDGER_WORKER }, 'Unexpected ledger worker');
  const entries = manifest.content_scripts;
  assert.ok(Array.isArray(entries) && entries.length === 7, 'Expected seven content entries');
  for (const entry of entries) {
    assert.ok(Array.isArray(entry.js), 'Content entry must declare scripts');
    assert.equal(new Set(entry.js).size, entry.js.length, 'Duplicate script in content entry');
    assert.ok(!entry.all_frames, 'Content scripts must remain top-frame only');
  }
  const bosun = entries[0];
  assert.equal(bosun.run_at, 'document_end', 'Bosun must run at document_end');
  assert.equal(bosun.world || 'ISOLATED', 'ISOLATED', 'Bosun must remain isolated');
  for (const file of [...BOSUN_PROVIDERS, CONTENT]) {
    assert.ok(bosun.js.includes(file), `Missing Bosun script: ${file}`);
    if (file !== 'config.js') {
      assert.equal(entries.filter(entry => entry.js.includes(file)).length, 1,
        `Bosun script must not run in another entry: ${file}`);
    }
  }
  for (const [before, after] of BOSUN_EDGES) {
    assert.ok(bosun.js.indexOf(before) < bosun.js.indexOf(after), `${before} must precede ${after}`);
  }
  const grafana = entries[1];
  assert.deepEqual(grafana.js, ['config.js', 'src/grafana/grafana-content.js'], 'Unexpected Grafana scripts');
  assert.equal(grafana.run_at, 'document_end', 'Grafana must run at document_end');
  assert.equal(grafana.world || 'ISOLATED', 'ISOLATED', 'Grafana must remain isolated');
  const theme = entries[6];
  assert.deepEqual(theme.js, ['config.js', 'src/settings/theme.js'], 'Unexpected theme bootstrap scripts');
  assert.deepEqual(theme.css, ['src/settings/dark-theme.css'], 'Unexpected theme styles');
  assert.deepEqual([...theme.matches].sort(), [...bosun.matches].sort(), 'Theme hosts must match Bosun');
  assert.equal(theme.world, 'ISOLATED', 'Theme must remain isolated');
  assert.equal(theme.run_at, 'document_start', 'Theme must run at document_start');
  assert.ok(entries.slice(0, 6).every(entry => !entry.css && !entry.js.includes('src/settings/theme.js')),
    'Theme must not run in another entry');
  const positions = IDENTITY.map(([file, world]) => {
    const matching = entries.filter(entry => entry.js.includes(file));
    assert.equal(matching.length, 1, `Exactly one identity entry required: ${file}`);
    const entry = matching[0];
    assert.deepEqual(entry.js, [file], 'Identity entry must remain standalone');
    assert.equal(entry.world, world, 'Unexpected identity world');
    assert.equal(entry.run_at, 'document_start', 'Identity must run at document_start');
    return entries.indexOf(entry);
  });
  assert.ok(positions[0] < positions[1], 'MAIN identity guard must precede isolated bootstrap');
  assert.ok(positions[2] < positions[3], 'MAIN action guard must precede isolated observer');
}

module.exports = { BOSUN_PROVIDERS, BOSUN_EDGES, LEDGER_WORKER, LEDGER_IMPORTS, validateLedgerWorker, validateManifestContract };
