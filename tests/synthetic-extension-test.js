'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { CONFIG, collectSyntheticRuntime, buildSyntheticExtension } = require('./browser/harness/synthetic-extension');
const root = path.resolve(__dirname, '..');
const source = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const clone = () => JSON.parse(JSON.stringify(source));
const input = clone();
input.description = 'https://do-not-copy.invalid/private';
for (const entry of [...input.content_scripts, ...input.web_accessible_resources]) entry.matches = ['https://do-not-copy.invalid/*'];
const originalRead = fs.readFileSync;
let privateReads = 0, files;
try {
  fs.readFileSync = function(file, ...options) {
    if (['config.js', 'config.local.js'].some(name => path.resolve(String(file)) === path.join(root, name))) {
      privateReads++; throw Error('Private source config read attempted');
    }
    return originalRead.call(this, file, ...options);
  };
  files = collectSyntheticRuntime(root, input).files;
} finally { fs.readFileSync = originalRead; }
assert.equal(privateReads, 0);
assert.equal(files.has('config.local.js'), false);
assert.equal(files.has('AGENTS.md'), false);
assert.equal(files.get('manifest.json').toString().includes('do-not-copy'), false);
assert.equal(files.get('config.js').toString().includes(CONFIG.grafanaHost), true);
assert.equal(files.get('config.js').toString().includes('do-not-copy'), false);
assert.deepEqual(files.get('src/bosun/content.js'), fs.readFileSync(path.join(root, 'src/bosun/content.js')));
const manifest = JSON.parse(files.get('manifest.json'));
assert.equal(manifest.content_scripts[2].world, 'MAIN');
assert.equal(manifest.content_scripts[3].world, 'ISOLATED');
assert.equal(manifest.content_scripts[2].run_at, 'document_start');
assert.deepEqual(manifest.permissions, ['storage']);
for (const entry of [...manifest.content_scripts, ...manifest.web_accessible_resources]) {
  assert.ok(entry.matches.every(match => /^https:\/\/(?:bosun|grafana)\.example\.test\/\*$/.test(match)));
}
let rejected = 0;
for (const change of [
  m => m.content_scripts[0].js.reverse(), m => m.content_scripts[0].js.pop(),
  m => { m.content_scripts[2].world = 'ISOLATED'; }, m => m.content_scripts[0].js.push('config.local.js'),
  m => m.web_accessible_resources[0].resources.push('../config.local.js'),
  m => m.web_accessible_resources[0].resources.push('src/bosun/missing.js'),
  m => m.permissions.push('tabs'), m => m.web_accessible_resources.reverse()
]) {
  const m = clone(); change(m); assert.throws(() => collectSyntheticRuntime(root, m)); rejected++;
}
const fixture = buildSyntheticExtension(root, input);
try {
  for (const [file, buffer] of fixture.files) assert.deepEqual(fs.readFileSync(path.join(fixture.directory, file)), buffer);
} finally { fixture.cleanup(); }
assert.equal(fs.existsSync(fixture.directory), false);
console.log(`Synthetic extension tests passed (${files.size} files, no private config reads, ${rejected} negative cases and guarded cleanup).`);
