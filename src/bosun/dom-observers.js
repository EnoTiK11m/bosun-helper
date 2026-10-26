(() => {
  'use strict';

  function createDomObserverOwner({ Map, MutationObserver, getDesiredRoots, processMutations, onRootObserved }) {
    const scopedObservers = new Map();
    let discoveryObserver = null;

    function sync() {
      const desiredRoots = getDesiredRoots();
      for (const [type, entry] of scopedObservers) {
        if (desiredRoots.get(type) === entry.root) continue;
        entry.observer.disconnect();
        scopedObservers.delete(type);
      }
      for (const [type, root] of desiredRoots) {
        if (scopedObservers.has(type)) continue;
        const observer = new MutationObserver(processMutations);
        observer.observe(root, {
          childList: true,
          characterData: true,
          subtree: true,
          attributes: true,
          attributeOldValue: true,
          attributeFilter: ['class', 'ts-ack-group', 'ts-ack-item']
        });
        scopedObservers.set(type, { root, observer });
        onRootObserved(root);
      }
    }

    function observeDiscovery(getRoot, callback) {
      discoveryObserver = new MutationObserver(callback);
      discoveryObserver.observe(getRoot(), { childList: true, subtree: true });
    }

    return { sync, observeDiscovery };
  }

  globalThis.BosunHelperDomObservers = Object.freeze({ createDomObserverOwner });
})();
