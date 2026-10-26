(() => {
  'use strict';

  function createAcknowledgedCompact({
    document,
    Map,
    Set,
    state,
    snapshotState,
    priorityApi,
    groupIdentityApi,
    ACKNOWLEDGED_COLLAPSED_CLASS,
    ACKNOWLEDGED_CONTROLS_ID,
    ACKNOWLEDGED_HEADER_ROW_CLASS,
    HIDDEN_CLASS,
    setExtensionClass,
    isDashboardEnhancementsPage,
    clearOwnedElements,
    clearOwnedClass,
    ensureAcknowledgedCollapseControls,
    getAcknowledgedHeading,
    isFeatureEnabled,
    updateAcknowledgedCollapseControl,
    getGroupPanels,
    getNeedsAckRoot,
    getChildAlertPanels,
    getPanelIdFromHeading,
    getChildHeading,
    getAcknowledgedRoot,
    getPanelHeading,
    getGroupChildPanels,
    findParentGroupPanelForChild,
    resolvePriorityActionName,
    resolveChildIndexedState
  }) {
    function applyAcknowledgedCollapse() {
      const roots = document.querySelectorAll('[ts-ack-group="schedule.Groups.Acknowledged"]');
      const root = roots[0] || null;
      // Копия или замена секции может сохранить наши скрывающие классы. Неоднозначные корни
      // не подтверждают принадлежность; восстанавливаем все копии, включая дочерние элементы и устаревшие
      // узлы вне текущей секции. Не переключаем корректно скрытые узлы
      // при каждой перерисовке: это повторно запускало бы наши наблюдатели за DOM.
      for (const node of document.querySelectorAll(`.${ACKNOWLEDGED_COLLAPSED_CLASS}`)) {
        if (roots.length !== 1 || !root.contains(node)) {
          setExtensionClass(node, ACKNOWLEDGED_COLLAPSED_CLASS, false);
        }
      }
      if (!isDashboardEnhancementsPage() || !root) {
        clearOwnedElements(`#${ACKNOWLEDGED_CONTROLS_ID}`);
        clearOwnedClass(ACKNOWLEDGED_HEADER_ROW_CLASS);
        clearOwnedClass(ACKNOWLEDGED_COLLAPSED_CLASS);
        return;
      }
      ensureAcknowledgedCollapseControls();
      const heading = getAcknowledgedHeading();
      // Отказываемся от скрытия секции целиком; модели Angular и штатные счётчики сохраняются.
      setExtensionClass(root, ACKNOWLEDGED_COLLAPSED_CLASS, false);
      setExtensionClass(heading, ACKNOWLEDGED_COLLAPSED_CLASS, false);
      const compact = state.acknowledgedCollapseEnabled && isFeatureEnabled('priorityAlerts');
      const summary = document.querySelector(`#${ACKNOWLEDGED_CONTROLS_ID} .bosun-ack-summary`);
      if (!compact) {
        for (const panel of root.querySelectorAll(`.${ACKNOWLEDGED_COLLAPSED_CLASS}`)) {
          setExtensionClass(panel, ACKNOWLEDGED_COLLAPSED_CLASS, false);
        }
        if (summary) {
          for (const label of summary.querySelectorAll('.bosun-ack-priority-label, .bosun-ack-hidden-label')) {
            if (label.textContent) label.textContent = '';
          }
          summary.hidden = true;
          summary.removeAttribute('aria-label');
          summary.removeAttribute('title');
        }
        updateAcknowledgedCollapseControl();
        return;
      }
      const groups = getGroupPanels(root), counts = new Map();
      for (const section of [getNeedsAckRoot(), root]) for (const child of getChildAlertPanels(section)) {
        const id = getPanelIdFromHeading(getChildHeading(child));
        if (id) counts.set(id, (counts.get(id) || 0) + 1);
      }
      const decisions = groups.map(panel => readAcknowledgedCompactState(panel, counts));
      const recordCounts = new Map();
      for (const decision of decisions) if (decision) {
        recordCounts.set(decision.record, (recordCounts.get(decision.record) || 0) + 1);
      }
      const hidden = new Set();
      let hiddenAlerts = 0, hiddenGroups = 0, priorityCount = 0, complete = true;
      groups.forEach((panel, position) => {
        const decision = decisions[position];
        if (!decision || recordCounts.get(decision.record) !== 1) { complete = false; return; }
        const { children, priorities } = decision;
        priorityCount += priorities.filter((priority, index) => priority &&
          !(children[index] || panel).closest(`.${HIDDEN_CLASS}`)).length;
        if (priorities.every(priority => !priority)) {
          hidden.add(panel); hiddenGroups += 1; hiddenAlerts += priorities.length;
        }
        children.forEach((child, index) => {
          if (!priorities[index]) {
            hidden.add(child);
            if (!hidden.has(panel)) hiddenAlerts += 1;
          }
        });
      });
      for (const panel of root.querySelectorAll(`.${ACKNOWLEDGED_COLLAPSED_CLASS}`)) {
        if (!hidden.has(panel)) setExtensionClass(panel, ACKNOWLEDGED_COLLAPSED_CLASS, false);
      }
      for (const panel of hidden) setExtensionClass(panel, ACKNOWLEDGED_COLLAPSED_CLASS, true);
      if (summary) {
        const priorityLabel = summary.querySelector('.bosun-ack-priority-label');
        const hiddenLabel = summary.querySelector('.bosun-ack-hidden-label');
        const label = `${complete ? '' : '≥ '}${formatAcknowledgedPriorityCount(priorityCount)}`;
        if (priorityLabel && priorityLabel.textContent !== label) priorityLabel.textContent = label;
        const hiddenText = `${hiddenAlerts} скрыто`;
        if (hiddenLabel && hiddenLabel.textContent !== hiddenText) hiddenLabel.textContent = hiddenText;
        summary.hidden = false;
        summary.title = `${complete ? '' : 'Как минимум '}${formatAcknowledgedPriorityCount(priorityCount)}. Приоритетные — с учётом Silenced. ` +
          `Скрыто обычных алертов: ${hiddenAlerts}, групп: ${hiddenGroups}. ` +
          (complete ? '' : 'Непроверенные алерты оставлены видимыми. ') + 'Фильтры Silenced и компактного режима могут пересекаться.';
        summary.setAttribute('aria-label', summary.title);
      }
      updateAcknowledgedCollapseControl();
    }

    function formatAcknowledgedPriorityCount(count) {
      const tail = count % 100;
      const singular = count % 10 === 1 && tail !== 11;
      return `${count} ${singular ? 'приоритетный' : 'приоритетных'}`;
    }

    function readAcknowledgedCompactState(panel, counts) {
      // Отсутствие маркера Priority не доказывает обычный статус панели. Для скрытия
      // нужны полный состав, глобально уникальные ID и ключи снимка и существующие
      // разрешение имени и сопоставление Priority. При любом отказе панель остаётся видимой.
      if (!snapshotState.alertDataIndexReady || !snapshotState.acknowledgedPriorityIndex || !snapshotState.modelGroupSnapshotIndexes ||
        !snapshotState.priorityRuleIdentityIndex || !isFeatureEnabled('priorityAlerts')) return null;
      const root = getAcknowledgedRoot(), heading = getPanelHeading(panel);
      const payload = snapshotState.latestAlertsPayload, settings = state.settingsSnapshot;
      const generation = snapshotState.alertsPayloadApplyVersion, indexGeneration = snapshotState.alertMarkerIndexGeneration;
      const indexes = snapshotState.modelGroupSnapshotIndexes, children = getGroupChildPanels(panel);
      const current = () => root?.isConnected && panel.isConnected && root === getAcknowledgedRoot() &&
        document.querySelectorAll('[ts-ack-group="schedule.Groups.Acknowledged"]').length === 1 &&
        panel.closest('[ts-ack-group]') === root && getPanelHeading(panel) === heading &&
        snapshotState.latestAlertsPayload === payload && state.settingsSnapshot === settings &&
        generation === snapshotState.alertsPayloadApplyVersion && indexGeneration === snapshotState.alertMarkerIndexGeneration &&
        indexes === snapshotState.modelGroupSnapshotIndexes;
      if (!current()) return null;
      let rows, priorities;
      if (children.length) {
        rows = []; priorities = [];
        for (const child of children) {
          if (findParentGroupPanelForChild(child) !== panel) return null;
          const name = resolvePriorityActionName(child, root, 'Acknowledged', counts);
          const state = resolveChildIndexedState(child, panel, snapshotState.acknowledgedPriorityIndex);
          const id = getPanelIdFromHeading(getChildHeading(child));
          if (!name || !state || !id) return null;
          const priority = priorityApi?.classify?.({ identity: 'resolved', alertName: name }, settings)?.priority;
          if (typeof priority !== 'boolean' || priority !== state.priority) return null;
          rows.push({ id }); priorities.push(priority);
        }
      } else {
        let identity;
        try { identity = groupIdentityApi?.read?.(panel); } catch (_) { return null; }
        if (!current() || !identity || identity.rejected || identity.section !== 'Acknowledged' ||
          !Array.isArray(identity.children) || !identity.children.length ||
          identity.children.some(row => typeof row?.id !== 'string' || typeof row.key !== 'string') ||
          getGroupChildPanels(panel).length) return null;
        rows = identity.children;
      }
      const record = indexes.Acknowledged?.get(rows.map(row => row.id).sort().join(','));
      if (!record || record.children.length !== rows.length || new Set(rows.map(row => row.id)).size !== rows.length) return null;
      if (!children.length) {
        if (rows.some(row => !record.children.some(expected => expected.id === row.id && expected.key === row.key))) return null;
        priorities = rows.map(row => {
          const name = snapshotState.priorityRuleIdentityIndex.childrenBySection.get('Acknowledged')?.get(row.id)?.name;
          return name ? priorityApi?.classify?.({ identity: 'resolved', alertName: name }, settings)?.priority : null;
        });
      }
      if (priorities.some(value => typeof value !== 'boolean') || !current()) return null;
      return { record, children, priorities };
    }

    return { applyAcknowledgedCollapse, readAcknowledgedCompactState, formatAcknowledgedPriorityCount };
  }

  globalThis.BosunHelperAcknowledgedCompact = Object.freeze({ createAcknowledgedCompact });
})();
