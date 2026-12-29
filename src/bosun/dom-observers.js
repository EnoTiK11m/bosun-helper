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
      if (discoveryObserver) return;
      const observer = new MutationObserver(callback);
      observer.observe(getRoot(), { childList: true, subtree: true });
      discoveryObserver = observer;
    }

    function disconnect() {
      discoveryObserver?.disconnect();
      discoveryObserver = null;
      for (const { observer } of scopedObservers.values()) observer.disconnect();
      scopedObservers.clear();
    }

    return { sync, observeDiscovery, disconnect };
  }

  function createMutationProcessor({
    window,
    document,
    Set,
    state,
    expectedExtensionClassStates,
    expectedExtensionClassNodes,
    singleAlertAgeApi,
    pageUtils,
    ACKNOWLEDGED_CONTROLS_ID,
    TOP_BAR_ID,
    TOGGLE_ID,
    OLD_NO_NOTE_ICON_CLASS,
    HAS_NOTE_ICON_CLASS,
    PRIORITY_MARKER_CLASS,
    SILENCED_BADGE_CLASS,
    COPY_BUTTON_CLASS,
    COPY_ALL_BUTTON_CLASS,
    COPY_LAST_ACTION_BUTTON_CLASS,
    LAST_ACTION_LINK_CLASS,
    LAST_ACTION_TIME_TEXT_CLASS,
    GRAFANA_QUERY_BUTTON_CLASS,
    PRIORITY_ACTION_CLASS,
    uniqueNodes,
    isDashboardEnhancementsPage,
    isActionPage,
    isFeatureEnabled,
    markUserActivity,
    resetNeedAckSoundBaseline,
    handleRouteChange,
    getNeedsAckRoot,
    scheduleRefresh,
    scheduleAlertsDataRefresh,
    syncScopedDomObservers,
    getAcknowledgedControlsMount
  }) {
    function isExtensionOwnedNode(node) {
      if (!node || node.nodeType !== 1) return false;
      return Boolean(
        node.id === ACKNOWLEDGED_CONTROLS_ID || node.closest?.(`#${ACKNOWLEDGED_CONTROLS_ID}`) ||
        singleAlertAgeApi?.isSynchronizedMutationNode?.(node) ||
        node.id === TOP_BAR_ID ||
        node.closest?.(`#${TOP_BAR_ID}`) ||
        node.matches?.(
          `.${OLD_NO_NOTE_ICON_CLASS}, .${HAS_NOTE_ICON_CLASS}, .${PRIORITY_MARKER_CLASS}, .${SILENCED_BADGE_CLASS}, ` +
          `.${COPY_BUTTON_CLASS}, .${COPY_ALL_BUTTON_CLASS}, .${COPY_LAST_ACTION_BUTTON_CLASS}, ` +
          `.${LAST_ACTION_LINK_CLASS}, .${LAST_ACTION_TIME_TEXT_CLASS}, ` +
          `.${GRAFANA_QUERY_BUTTON_CLASS}, .${PRIORITY_ACTION_CLASS}`
        )
      );
    }

    function isExtensionOwnedClassMutation(mutation) {
      if (mutation?.type !== 'attributes' || mutation.attributeName !== 'class') return false;
      const target = mutation.target;
      if (!target || target.nodeType !== 1) return false;
      const expectedStates = expectedExtensionClassStates.get(target);
      if (!expectedStates?.size) return false;
      const before = new Set(String(mutation.oldValue || '').split(/\s+/).filter(Boolean));
      const after = new Set(Array.from(target.classList || []));
      const changed = new Set([
        ...Array.from(before).filter((name) => !after.has(name)),
        ...Array.from(after).filter((name) => !before.has(name))
      ]);
      if (changed.size && Array.from(changed).some((name) => !expectedStates.has(name))) return false;
      return Array.from(expectedStates).every(([name, expected]) => after.has(name) === expected);
    }

    function isNeedsAckNode(node, needsAckRoot) {
      if (!node || node.nodeType !== 1 || isExtensionOwnedNode(node)) return false;

      if (needsAckRoot && (node === needsAckRoot || needsAckRoot.contains(node))) {
        return true;
      }

      if (node.matches?.('[ts-ack-group="schedule.Groups.NeedAck"]')) {
        return true;
      }

      return !!node.querySelector?.('[ts-ack-group="schedule.Groups.NeedAck"]');
    }

    function mutationChangesNeedsAckGroups(mutation, changedChildren, needsAckRoot) {
      if (mutation?.type !== 'childList' || !changedChildren.length) return false;
      if (changedChildren.some((node) => (
        node.matches?.('[ts-ack-group="schedule.Groups.NeedAck"]') ||
        node.querySelector?.('[ts-ack-group="schedule.Groups.NeedAck"]')
      ))) return true;
      const target = mutation.target;
      const groupList = needsAckRoot?.querySelector?.(':scope > .panel-group');
      return target === groupList && changedChildren.some((node) => node.matches?.('.panel'));
    }

    function collectRelevantMutationNodes(mutation) {
      const nodes = [];
      if (mutation.target && mutation.target.nodeType === 1) {
        nodes.push(mutation.target);
      } else if (mutation.target?.parentElement) {
        nodes.push(mutation.target.parentElement);
      }

      if (mutation.type === 'childList') {
        if (mutation.addedNodes) nodes.push(...Array.from(mutation.addedNodes));
        if (mutation.removedNodes) nodes.push(...Array.from(mutation.removedNodes));
      }

      return uniqueNodes(nodes);
    }

    function isUiRelevantNode(node) {
      if (!node || node.nodeType !== 1) return false;
      if (node.id === ACKNOWLEDGED_CONTROLS_ID || node.closest?.(`#${ACKNOWLEDGED_CONTROLS_ID}`)) return false;
      if (singleAlertAgeApi?.isSynchronizedMutationNode?.(node)) return false;
      if (node.id === TOGGLE_ID || node.closest?.(`#${TOGGLE_ID}`)) return false;
      if (node.id === TOP_BAR_ID || node.closest?.(`#${TOP_BAR_ID}`)) return false;
      if (node.classList?.contains(OLD_NO_NOTE_ICON_CLASS) || node.closest?.(`.${OLD_NO_NOTE_ICON_CLASS}`)) return false;
      if (node.classList?.contains(HAS_NOTE_ICON_CLASS) || node.closest?.(`.${HAS_NOTE_ICON_CLASS}`)) return false;
      if (node.classList?.contains(PRIORITY_MARKER_CLASS) || node.closest?.(`.${PRIORITY_MARKER_CLASS}`)) return false;
      if (node.classList?.contains(PRIORITY_ACTION_CLASS) || node.closest?.(`.${PRIORITY_ACTION_CLASS}`)) return false;

      if (
        node === document.body ||
        node.matches?.('.container, .panel, .panel-heading, .navbar, [ts-ack-group], [ts-ack-item], [ng-repeat], [ng-bind]') ||
        node.closest?.('.container, .panel, .navbar, [ts-ack-group], [ts-ack-item]') ||
        node.querySelector?.('.panel, [ts-ack-group], [ts-ack-item], [ng-repeat], [ng-bind]')
      ) {
        return true;
      }

      return false;
    }

    const processMutations = (mutations) => {
      if (isDashboardEnhancementsPage()) {
        for (const mutation of mutations) {
          if (mutation.type !== 'childList') continue;
          for (const node of mutation.addedNodes || []) {
            if (node?.nodeType === 1) {
              if (isFeatureEnabled('checkboxImprovements')) {
                pageUtils?.ensureDashboardGroupCheckboxHitAreaGuards?.(node);
              }
            }
          }
        }
      }
      const currentUrl = window.location.href;
      if (currentUrl !== state.lastKnownUrl) {
        state.lastKnownUrl = currentUrl;
        markUserActivity();
        resetNeedAckSoundBaseline();
        handleRouteChange();
      }
      if (!isDashboardEnhancementsPage() && !isActionPage()) {
        for (const node of expectedExtensionClassNodes) expectedExtensionClassStates.delete(node);
        expectedExtensionClassNodes.clear();
        return;
      }

      let shouldRefreshUi = false;
      let shouldRefreshData = false;
      const needsAckRoot = getNeedsAckRoot();
      const ageResetProblems = [];
      const ageDebugEnabled = isFeatureEnabled('singleAlertAge') && singleAlertAgeApi?.isDebugEnabled?.() === true;

      for (const mutation of mutations) {
        if (isExtensionOwnedClassMutation(mutation)) continue;
        const changedNodes = collectRelevantMutationNodes(mutation);
        if (!changedNodes.length) continue;
        const changedChildren = mutation.type === 'childList'
          ? [...Array.from(mutation.addedNodes || []), ...Array.from(mutation.removedNodes || [])]
              .filter((node) => node?.nodeType === 1)
          : [];
        const extensionOnlyChildChange =
          changedChildren.length > 0 &&
          changedChildren.every(isExtensionOwnedNode);
        const mutationConsideredOwn = ageDebugEnabled && changedNodes.some(isExtensionOwnedNode);
        let mutationRequestsRepaint = false;

        for (const node of changedNodes) {
          if (isUiRelevantNode(node)) {
            mutationRequestsRepaint = true;
            shouldRefreshUi = true;
          }

          const mutationCanChangeAlertData =
            (!extensionOnlyChildChange && mutationChangesNeedsAckGroups(mutation, changedChildren, needsAckRoot)) ||
            mutation.attributeName === 'ts-ack-group';
          const agePresentationMutation = isFeatureEnabled('singleAlertAge') && singleAlertAgeApi?.isManagedNode?.(node) === true;
          if (mutationCanChangeAlertData && !agePresentationMutation && isNeedsAckNode(node, needsAckRoot)) {
            shouldRefreshData = true;
            break;
          }
        }
        if (ageDebugEnabled) {
          const problem = singleAlertAgeApi?.captureAgeReset?.(mutation, {
            consideredOwn: mutationConsideredOwn,
            repaint: mutationRequestsRepaint
          });
          if (problem) ageResetProblems.push(problem);
        }
      }

      for (const node of expectedExtensionClassNodes) expectedExtensionClassStates.delete(node);
      expectedExtensionClassNodes.clear();

      if (shouldRefreshUi) {
        singleAlertAgeApi?.diagnostics?.repaint?.('start');
        if (isDashboardEnhancementsPage() && isFeatureEnabled('singleAlertAge')) singleAlertAgeApi?.refresh?.();
        singleAlertAgeApi?.diagnostics?.repaint?.('end');
        scheduleRefresh({ skipSingleAlertAge: true });
      }

      for (const problem of ageResetProblems) {
        singleAlertAgeApi?.completeAgeReset?.(problem, shouldRefreshUi);
      }

      if (shouldRefreshData) {
        scheduleAlertsDataRefresh();
      }
    };

    function mutationContainsDashboardRoot(mutation) {
      const nodes = [...Array.from(mutation.addedNodes || []), ...Array.from(mutation.removedNodes || [])];
      return nodes.some((node) => node?.nodeType === 1 && (
        node.matches?.('[ts-ack-group="schedule.Groups.NeedAck"], [ts-ack-group="schedule.Groups.Acknowledged"]') ||
        node.querySelector?.('[ts-ack-group="schedule.Groups.NeedAck"], [ts-ack-group="schedule.Groups.Acknowledged"]')
      ));
    }

    const processDiscoveryMutations = (mutations) => {
      const previousUrl = state.lastKnownUrl;
      const currentUrl = window.location.href;
      if (currentUrl !== previousUrl) {
        state.lastKnownUrl = currentUrl;
        markUserActivity();
        resetNeedAckSoundBaseline();
        handleRouteChange();
      } else {
        syncScopedDomObservers();
      }
      if (isActionPage()) {
        processMutations(mutations);
      } else if (isDashboardEnhancementsPage()) {
        const rootMutations = mutations.filter(mutationContainsDashboardRoot);
        if (rootMutations.length) processMutations(rootMutations);
        else {
          // Замена одного заголовка Angular может оказаться вне наблюдаемых корней.
          // Повторно обновляем интерфейс, не запрашивая новые данные алертов.
          const mount = getAcknowledgedControlsMount();
          const controls = document.getElementById(ACKNOWLEDGED_CONTROLS_ID);
          if (mount.root && (controls?.parentElement !== mount.parent ||
            (mount.bound && mount.parent.lastElementChild !== controls))) {
            scheduleRefresh({ skipSingleAlertAge: true });
          }
        }
      }
    };

    return { processMutations, processDiscoveryMutations };
  }

  globalThis.BosunHelperDomObservers = Object.freeze({ createDomObserverOwner, createMutationProcessor });
})();
