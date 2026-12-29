(() => {
  'use strict';

  function createPriorityUi({
    document,
    Map,
    snapshotState,
    settingsStore,
    state,
    PRIORITY_ACTION_CLASS,
    PRIORITY_ROW_CLASS,
    PRIORITY_MARKER_CLASS,
    NO_SELECT_CLASS,
    GRAFANA_QUERY_BUTTON_CLASS,
    COPY_BUTTON_CLASS,
    setExtensionClass,
    getNeedsAckRoot,
    getAcknowledgedRoot,
    getChildAlertPanels,
    getPanelIdFromHeading,
    getChildHeading,
    resolvePriorityActionName,
    clearToolbarStatus,
    handleSettingsWriteError,
    clearOwnedElements,
    getGroupPanels,
    getPanelHeading,
    getChildSubjectNode,
    isFeatureEnabled,
    resolveChildIndexedState,
    resolveGroupPriority,
    applyAcknowledgedCollapse
  }) {
    let priorityRuleUpdatePending = false;

    function ensurePriorityMarker(title, isGroup, priority) {
      if (!title) return;
      setExtensionClass(title.closest('.panel-heading'), PRIORITY_ROW_CLASS, Boolean(priority));
      const selector = `:scope > .${PRIORITY_MARKER_CLASS}${isGroup ? '.bosun-parent-marker' : ':not(.bosun-parent-marker)'}`;
      const markers = Array.from(title.querySelectorAll(selector));
      if (!priority) {
        markers.forEach((marker) => marker.remove());
        return;
      }
      markers.slice(1).forEach((marker) => marker.remove());
      if (markers.length) return;
      const marker = document.createElement('span');
      marker.className = `${PRIORITY_MARKER_CLASS}${isGroup ? ' bosun-parent-marker' : ''} ${NO_SELECT_CLASS}`;
      marker.textContent = '⚑';
      marker.title = 'Приоритетный алерт';
      marker.setAttribute('role', 'img');
      marker.setAttribute('aria-label', 'Приоритетный алерт');
      title.insertBefore(marker, title.firstChild);
    }

    function getPriorityActionContext(panel) {
      for (const [section, root] of [['NeedAck', getNeedsAckRoot()], ['Acknowledged', getAcknowledgedRoot()]]) {
        if (!root?.contains(panel)) continue;
        const counts = new Map();
        for (const child of getChildAlertPanels(root)) {
          const id = getPanelIdFromHeading(getChildHeading(child));
          if (id) counts.set(id, (counts.get(id) || 0) + 1);
        }
        return { root, section, counts };
      }
      return null;
    }

    function throwPriorityRepaintError(error) {
      try {
        for (const button of document.querySelectorAll(`.${PRIORITY_ACTION_CLASS}`)) button.disabled = false;
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Failed to restore Priority controls');
      }
      throw error;
    }

    async function updatePriorityRuleFromRow(panel, expectedName, remove) {
      if (priorityRuleUpdatePending || !settingsStore?.update || state.settingsSnapshot?.preferences?.priorityRuleAction === false) return;
      priorityRuleUpdatePending = true;
      try {
        ensurePriorityActions();
      } catch (error) {
        priorityRuleUpdatePending = false;
        throwPriorityRepaintError(error);
      }
      try {
        await settingsStore.start();
        if (settingsStore.getSnapshot().preferences?.priorityRuleAction === false) return;
        const context = getPriorityActionContext(panel);
        if (!context || resolvePriorityActionName(panel, context.root, context.section, context.counts) !== expectedName) return;
        const rules = settingsStore.getSnapshot().priorityRules.exactAlertNames;
        const next = remove ? rules.filter((name) => name !== expectedName)
          : rules.includes(expectedName) ? rules : [...rules, expectedName];
        if (JSON.stringify(next) !== JSON.stringify(rules)) {
          await settingsStore.update({ 'priorityRules.exactAlertNames': next });
        }
        clearToolbarStatus('storage-write');
      } catch (error) {
        handleSettingsWriteError('priorityRules.exactAlertNames', error);
      } finally {
        priorityRuleUpdatePending = false;
        try {
          ensurePriorityActions();
        } catch (error) {
          throwPriorityRepaintError(error);
        }
      }
    }

    function ensurePriorityActions() {
      if (state.settingsSnapshot?.preferences?.priorityRuleAction === false) {
        clearOwnedElements(`.${PRIORITY_ACTION_CLASS}`);
        return;
      }
      for (const [section, root] of [['NeedAck', getNeedsAckRoot()], ['Acknowledged', getAcknowledgedRoot()]]) {
        if (!root) continue;
        // Удаляем устаревшие действия родителя, сохраняя отображение Priority.
        for (const group of getGroupPanels(root)) {
          getPanelHeading(group)?.querySelectorAll(`.${PRIORITY_ACTION_CLASS}`).forEach((button) => button.remove());
        }
        const children = getChildAlertPanels(root), counts = new Map();
        for (const child of children) {
          const id = getPanelIdFromHeading(getChildHeading(child));
          if (id) counts.set(id, (counts.get(id) || 0) + 1);
        }
        for (const panel of children) {
          const heading = getChildHeading(panel);
          const subject = getChildSubjectNode(panel);
          const buttons = Array.from(heading?.querySelectorAll(`.${PRIORITY_ACTION_CLASS}`) || []);
          const name = settingsStore?.update && snapshotState.alertDataIndexReady && subject
            ? resolvePriorityActionName(panel, root, section, counts) : '';
          if (!name) { buttons.forEach((button) => button.remove()); continue; }
          let button = buttons.shift();
          buttons.forEach((duplicate) => duplicate.remove());
          if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            button.className = PRIORITY_ACTION_CLASS;
            button.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              void updatePriorityRuleFromRow(panel, button.dataset.alertName, button.dataset.removeRule === 'true');
            });
            const neighbor = subject.parentElement?.querySelector(`.${GRAFANA_QUERY_BUTTON_CLASS}, .${COPY_BUTTON_CLASS}`);
            (neighbor || subject).insertAdjacentElement('afterend', button);
          }
          const remove = state.settingsSnapshot?.priorityRules?.exactAlertNames?.includes(name) === true;
          button.dataset.alertName = name;
          button.dataset.removeRule = String(remove);
          const label = remove ? '⚑ Убрать из приоритетных' : '⚑ В приоритетные';
          if (button.textContent !== label) button.textContent = label;
          button.title = remove ? 'Убрать алерт из приоритетных' : 'Добавить алерт в приоритетные';
          button.setAttribute('aria-label', button.title);
          button.disabled = priorityRuleUpdatePending;
        }
      }
    }

    function applyPriorityMarkers() {
      ensurePriorityActions();
      const rules = state.settingsSnapshot?.priorityRules?.exactAlertNames;
      // Без точных правил ни одна строка не может быть приоритетной.
      // Очистку прежних значков и меню оставляем, а чтение модели групп пропускаем.
      const enabled = isFeatureEnabled('priorityAlerts') && snapshotState.alertDataIndexReady &&
        Array.isArray(rules) && rules.length > 0;
      for (const { root, index, show } of [
        { root: getNeedsAckRoot(), index: null, show: enabled },
        {
          root: getAcknowledgedRoot(),
          index: snapshotState.acknowledgedPriorityIndex,
          show: enabled && Boolean(snapshotState.acknowledgedPriorityIndex)
        }
      ]) {
        const childPanels = getChildAlertPanels(root), domIdCounts = new Map();
        for (const panel of show ? childPanels : []) {
          const id = getPanelIdFromHeading(getChildHeading(panel));
          if (id) domIdCounts.set(id, (domIdCounts.get(id) || 0) + 1);
        }
        for (const panel of childPanels) {
          const title = getChildHeading(panel)?.querySelector('.panel-title');
          const priority = show && resolveChildIndexedState(panel, null, index)?.priority === true;
          ensurePriorityMarker(title, false, priority);
        }
        for (const panel of getGroupPanels(root)) {
          const title = getPanelHeading(panel)?.querySelector('.panel-title');
          ensurePriorityMarker(title, true, show && resolveGroupPriority(panel, index, domIdCounts));
        }
      }
      applyAcknowledgedCollapse();
    }

    return { ensurePriorityMarker, getPriorityActionContext, updatePriorityRuleFromRow, ensurePriorityActions, applyPriorityMarkers };
  }

  globalThis.BosunHelperPriorityUi = Object.freeze({ createPriorityUi });
})();
