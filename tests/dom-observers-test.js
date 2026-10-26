'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../src/bosun/dom-observers.js'), 'utf8');
const context = {};
vm.runInNewContext(source, context);
const create = context.BosunHelperDomObservers.createDomObserverOwner;
const calls = [], observers = [];
let desired = new Map(), failObserve = null, failRoot = null, failGet = false;
class Observer {
  constructor(callback) { this.callback = callback; this.id = observers.length; observers.push(this); }
  observe(root, options) {
    calls.push(['observe', this.id, root.id, JSON.parse(JSON.stringify(options))]);
    if (root === failObserve) throw Error('synthetic observe failure');
    this.root = root;
  }
  disconnect() { calls.push(['disconnect', this.id, this.root.id]); this.root = null; }
}
const batches = [];
const processMutations = (...args) => { batches.push(args); if (args[0] === 'fail') throw Error('synthetic callback failure'); };
const owner = create({ Map, MutationObserver: Observer,
  getDesiredRoots() { if (failGet) throw Error('synthetic getter failure'); return desired; },
  processMutations, onRootObserved(root) { calls.push(['root', root.id]); if (root === failRoot) throw Error('synthetic root failure'); } });
assert.equal(observers.length, 0, 'Factory must remain inert');
const body = { id: 'body' }, a = { id: 'a' }, b = { id: 'b' }, c = { id: 'c' };
let discoveries = 0;
owner.observeDiscovery(() => {
  assert.equal(observers.length, 1, 'Discovery root must be read after observer construction');
  return body;
}, () => { discoveries++; });
assert.deepEqual(calls[0], ['observe', 0, 'body', { childList: true, subtree: true }]);
observers[0].callback([]);
assert.equal(discoveries, 1);
desired = new Map([['NeedAck', a], ['Acknowledged', b]]);
owner.sync();
assert.deepEqual(calls.filter(c => c[0] === 'root'), [['root', 'a'], ['root', 'b']]);
assert.deepEqual(calls[1][3], { childList: true, characterData: true, subtree: true, attributes: true,
  attributeOldValue: true, attributeFilter: ['class', 'ts-ack-group', 'ts-ack-item'] });
const beforeRepeat = calls.length;
owner.sync();
assert.equal(calls.length, beforeRepeat, 'Repeated sync must preserve observer instances');
assert.equal(observers[1].callback, processMutations);
const batch = [{ type: 'attributes' }];
observers[1].callback(batch, observers[1]);
assert.equal(batches[0][0], batch);
assert.equal(batches[0][1], observers[1]);
assert.throws(() => observers[1].callback('fail'), /synthetic callback/);
desired = new Map([['NeedAck', c], ['Acknowledged', b]]);
owner.sync();
assert.deepEqual(calls.slice(beforeRepeat, beforeRepeat + 2).map(c => c.slice(0, 3)),
  [['disconnect', 1, 'a'], ['observe', 3, 'c']]);
assert.equal(observers[2].root, b, 'Unchanged root must retain its observer');
failGet = true;
assert.throws(owner.sync, /synthetic getter/);
assert.equal(observers[3].root, c, 'Getter failure must preserve existing registrations');
failGet = false;
failObserve = a;
desired = new Map([['NeedAck', a], ['Acknowledged', b]]);
assert.throws(owner.sync, /synthetic observe/);
assert.equal(observers[3].root, null, 'Replacement disconnect must precede failing observe');
failObserve = null;
owner.sync();
assert.equal(observers[5].root, a, 'Failed registration must be retried');
failRoot = c;
desired = new Map([['NeedAck', c], ['Acknowledged', b]]);
assert.throws(owner.sync, /synthetic root/);
const countAfterRootFailure = observers.length;
owner.sync();
assert.equal(observers.length, countAfterRootFailure, 'Registration survives post-observe hook failure');
failRoot = null;
desired = new Map();
owner.sync();
assert.equal(observers.filter(o => o.root && o.root !== body).length, 0, 'Route leave disconnects scoped roots');
assert.equal(observers[0].root, body, 'Discovery remains document-owned');
desired = new Map([['NeedAck', a], ['Acknowledged', a]]);
owner.sync();
assert.equal(observers.filter(o => o.root === a).length, 2, 'Section keys must remain independent even for the same root');
const other = create({ Map, MutationObserver: Observer, getDesiredRoots: () => new Map(), processMutations,
  onRootObserved() {} });
other.sync();
assert.equal(observers.filter(o => o.root === a).length, 2, 'Owners must not share state');
console.log('DOM observer owner tests passed (live roots, identity, order, independent owners and partial errors).');
