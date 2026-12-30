'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BOSUN_PROVIDERS, BOSUN_EDGES, LEDGER_WORKER, validateLedgerWorker, validateManifestContract } = require('../scripts/manifest-contract');
const root = path.resolve(__dirname, '..');
// Только состав/порядок: адреса локального manifest не попадают в fixtures или output.
const source = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const fixture = () => ({ manifest_version: source.manifest_version,
  background: { ...source.background },
  content_scripts: source.content_scripts.map(({ js, css, world, run_at, all_frames }, index) =>
    ({ js: [...js], ...(css ? {css: [...css]} : {}), world, run_at, all_frames,
      matches: [index === 1 ? 'https://grafana.example.test/*' : 'https://bosun.example.test/*'] })) });
let rejected = 0;
function rejects(mutate, label) {
  const manifest = fixture();
  mutate(manifest);
  assert.throws(() => validateManifestContract(manifest), { name: 'AssertionError' }, label);
  rejected++;
}
validateManifestContract(fixture());
const workerSource = fs.readFileSync(path.join(root, LEDGER_WORKER), 'utf8');
validateLedgerWorker(workerSource);
assert.throws(() => validateLedgerWorker(workerSource.replace('../bosun/alert-note-state.js', '../config.local.js')));
assert.throws(() => validateLedgerWorker(workerSource.replace("'../../config.js'", 'location.href')));
rejects(m => { delete m.background; }, 'missing worker');
rejects(m => { m.background.type = 'module'; }, 'worker type');
rejects(m => { m.background.service_worker = 'config.local.js'; }, 'worker path');
for (const file of [...BOSUN_PROVIDERS, 'src/bosun/content.js']) {
  rejects(m => m.content_scripts[0].js.splice(m.content_scripts[0].js.indexOf(file), 1), `remove ${file}`);
  rejects(m => m.content_scripts[0].js.push(file), `duplicate ${file}`);
  if (file !== 'config.js') rejects(m => m.content_scripts[1].js.push(file), `cross-entry ${file}`);
}
for (const [before, after] of BOSUN_EDGES) {
  rejects(m => {
    const scripts = m.content_scripts[0].js;
    scripts.splice(scripts.indexOf(before), 1);
    scripts.splice(scripts.indexOf(after) + 1, 0, before);
  }, `reverse ${before} -> ${after}`);
}
for (let i = 0; i < source.content_scripts.length; i++) {
  rejects(m => { m.content_scripts[i].all_frames = true; }, `all_frames ${i}`);
  rejects(m => { m.content_scripts[i].run_at = i < 2 ? 'document_start' : 'document_end'; }, `run_at ${i}`);
  rejects(m => { m.content_scripts[i].world = i >= 2 && i < 6 && i % 2 === 0 ? 'ISOLATED' : 'MAIN'; }, `world ${i}`);
  rejects(m => { m.content_scripts[i].js.push(m.content_scripts[i].js[0]); }, `duplicate entry ${i}`);
}
rejects(m => m.content_scripts.reverse(), 'reverse entries');
rejects(m => { [m.content_scripts[2], m.content_scripts[3]] = [m.content_scripts[3], m.content_scripts[2]]; }, 'reverse identity');
rejects(m => { [m.content_scripts[4], m.content_scripts[5]] = [m.content_scripts[5], m.content_scripts[4]]; }, 'reverse action');
rejects(m => m.content_scripts[2].js.push('config.js'), 'mixed identity entry');
rejects(m => m.content_scripts[1].js.reverse(), 'config after Grafana');
rejects(m => m.content_scripts.pop(), 'missing entry');
rejects(m => { m.content_scripts[6].css = []; }, 'missing theme CSS');
rejects(m => { m.content_scripts[6].matches = m.content_scripts[1].matches; }, 'theme on Grafana');
rejects(m => { m.manifest_version = 2; }, 'MV2');
// Не вводим зависимость между соседними factories с явными options.
const independent = fixture();
const scripts = independent.content_scripts[0].js;
const a = scripts.indexOf('src/shared/sound.js');
const b = scripts.indexOf('src/bosun/alerts-data.js');
[scripts[a], scripts[b]] = [scripts[b], scripts[a]];
validateManifestContract(independent);
// Матрица поставки покрывает composition root и достижимые зависимости его providers.
const content = fs.readFileSync(path.join(root, 'src/bosun/content.js'), 'utf8');
const readCaptures = source => [...source.matchAll(/globalThis\.(Bosun(?:Helper|SilenceHider)[A-Za-z]+)/g)]
  .filter(match => !/^\s*=(?!=)/.test(source.slice(match.index + match[0].length))).map(match => match[1]);
const captures = new Set(readCaptures(content));
const sources = new Map();
for (const file of [...BOSUN_PROVIDERS, ...source.content_scripts[6].js].filter(file => file.startsWith('src/'))) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  for (const match of text.matchAll(/globalThis\.(Bosun[A-Za-z]+)\s*=/g)) sources.set(match[1], text);
}
for (const name of captures) {
  const source = sources.get(name);
  if (source) for (const dependency of readCaptures(source)) captures.add(dependency);
}
for (const name of ['BosunHelperLocalConfig', 'BosunHelperGroupIdentity', 'BosunHelperSingleAlertAgeDiagnostics', 'BosunHelperNoteActionObserver']) captures.delete(name);
const provided = new Set(sources.keys());
assert.deepEqual([...captures].sort(), [...provided].sort(), 'Captured providers and manifest contract must agree');
console.log(`Manifest contract tests passed (${rejected} rejected mutations, independent reorder and capture coverage).`);
