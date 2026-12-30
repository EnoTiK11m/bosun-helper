(() => {
  'use strict';

  const STORAGE_KEY = 'bosunShowSilenced';
  const AUTO_REFRESH_ENABLED_KEY = 'bosunAutoRefreshEnabled';
  const AUTO_REFRESH_IDLE_SECONDS_KEY = 'bosunAutoRefreshIdleSeconds';
  const USER_COMMENT_FILTER_ENABLED_KEY = 'bosunNoUserCommentFilterEnabled';
  const ACKNOWLEDGED_COLLAPSE_ENABLED_KEY = 'bosunAcknowledgedCollapseEnabled';
  const HIDDEN_CLASS = 'bosun-silence-hidden';
  const USER_COMMENT_FILTER_HIDDEN_CLASS = 'bosun-user-comment-hidden';
  const ACKNOWLEDGED_COLLAPSED_CLASS = 'bosun-acknowledged-collapsed';
  const ACKNOWLEDGED_CONTROLS_ID = 'bosun-acknowledged-controls';
  const ACKNOWLEDGED_HEADER_ROW_CLASS = 'bosun-acknowledged-header-row';
  const acknowledgedControlNodes = new WeakSet();
  const TOP_BAR_ID = 'bosun-top-controls-bar';
  const TOP_BAR_STATUS_ID = 'bosun-top-controls-status';
  const NEW_ALERT_NOTICE_ID = 'bosun-new-alerts-notice';
  const NEW_ALERT_TRACKER_STORAGE_KEY = 'bosunNewAlertsAwaitingNoteV1';
  const TOGGLE_ID = 'bosun-silence-toggle';
  const TOGGLE_COUNTER_ID = 'bosun-silence-toggle-counter';
  const AUTO_REFRESH_TOGGLE_ID = 'bosun-auto-refresh-toggle';
  const AUTO_REFRESH_INPUT_ID = 'bosun-auto-refresh-idle-seconds';
  const AUTO_REFRESH_COUNTDOWN_ID = 'bosun-auto-refresh-countdown';
  const USER_COMMENT_FILTER_TOGGLE_ID = 'bosun-user-comment-filter-toggle';
  const ACKNOWLEDGED_COLLAPSE_TOGGLE_ID = 'bosun-acknowledged-collapse-toggle';
  const SOUND_ALERTS_ENABLED_KEY = 'bosunSoundAlertsEnabled';
  const SOUND_ALERTS_TOGGLE_ID = 'bosun-sound-alerts-toggle';
  const DIAGNOSTICS_ENABLED_KEY = 'bosunDiagnosticsEnabled';
  const DIAGNOSTICS_TOGGLE_ID = 'bosun-diagnostics-toggle';
  const DIAGNOSTICS_OPEN_BUTTON_ID = 'bosun-diagnostics-open-button';
  const DIAGNOSTICS_MODAL_ID = 'bosun-diagnostics-modal';
  const DIAGNOSTICS_LOG_LIST_ID = 'bosun-diagnostics-log-list';

  const DIAGNOSTICS_LOG_STORAGE_KEY = 'bosunDiagnosticsLogV1';
  const NEED_ACK_SOUND_BASELINE_SESSION_KEY = 'bosunNeedAckSoundBaselineV1';
  const SOUND_FILE_ALERT = 'assets/sounds/bosun_notification_alert_chime.wav';
  const SOUND_FILE_SOFT = 'assets/sounds/bosun_notification_soft_chime.wav';
  const COPY_BUTTON_CLASS = 'bosun-copy-alert-btn';
  const PRIORITY_ACTION_CLASS = 'bosun-priority-action';
  const snapshotIndexApi = globalThis.BosunHelperSnapshotIndex;
  const snapshotStateApi = globalThis.BosunHelperSnapshotState;
  const snapshotState = snapshotStateApi.createSnapshotState({ Map, Set });
  const COPY_ALL_BUTTON_CLASS = 'bosun-copy-all-alerts-btn';
  const COPY_LAST_ACTION_BUTTON_CLASS = 'bosun-copy-last-action-btn';
  const LAST_ACTION_LINK_CLASS = 'bosun-last-action-link';
  const LAST_ACTION_TIME_TEXT_CLASS = 'bosun-last-action-time-text';
  const LAST_ACTION_MESSAGE_SELECTOR =
    '[ng-show="state.LastAction.Message"], [ng-bind="state.LastAction.Message"]';
  const GRAFANA_QUERY_BUTTON_CLASS = 'bosun-grafana-query-btn';
  const NO_SELECT_CLASS = 'bosun-no-select';
  const SILENCED_BADGE_CLASS = 'bosun-silenced-badge';
  const DEFAULT_EXTENSION_CONFIG = {
    bosunHosts: ['bosun.example.com', 'bosun-test.example.com'],
    grafanaHost: 'grafana.example.com',
    grafanaPanelUrl: 'https://grafana.example.com/d/example/example?orgId=1&from=now-1h&to=now&timezone=browser&editPanel=1'
  };

  function normalizeExtensionConfig(rawConfig) {
    const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
    const normalizeHost = (value) => {
      const host = typeof value === 'string' ? value.trim().toLowerCase() : '';
      return /^[a-z0-9.-]+(?::\d+)?$/.test(host) ? host : '';
    };
    const configuredBosunHosts = Array.isArray(raw.bosunHosts)
      ? raw.bosunHosts.map(normalizeHost).filter(Boolean)
      : [];
    const bosunHosts = configuredBosunHosts.length
      ? Array.from(new Set(configuredBosunHosts))
      : DEFAULT_EXTENSION_CONFIG.bosunHosts;
    const grafanaHost = normalizeHost(raw.grafanaHost) || DEFAULT_EXTENSION_CONFIG.grafanaHost;

    let grafanaPanelUrl = '';
    try {
      const candidate = new URL(String(raw.grafanaPanelUrl || ''));
      if (candidate.protocol === 'https:' && candidate.host.toLowerCase() === grafanaHost) {
        grafanaPanelUrl = candidate.toString();
      }
    } catch (_) {}

    return Object.freeze({
      bosunHosts: Object.freeze(bosunHosts),
      grafanaHost,
      grafanaPanelUrl
    });
  }

  const extensionConfig = normalizeExtensionConfig(globalThis.BosunHelperLocalConfig);

  /**
   * Показывать ли в тулбаре блок «Диагностика» (чекбокс, кнопки «Открыть лог» / модалка журнала).
   * Сейчас выключено: в обычной работе UI отладки не нужен.
   *
   * Как включить снова:
   * — поставьте значение true ниже;
   * — перезагрузите расширение в chrome://extensions (кнопка «Обновить» у пакета).
   *
   * Запись в chrome.storage и внутренний diagnosticsApi при этом остаются; при скрытом UI
   * переключатель недоступен, но флаг из storage всё ещё читается при старте.
   */
  const DIAGNOSTICS_TOOLBAR_UI_ENABLED = false;

  const OLD_NO_NOTE_ICON_CLASS = 'bosun-old-no-note-icon';
  const HAS_NOTE_ICON_CLASS = 'bosun-has-note-icon';
  const PRIORITY_MARKER_CLASS = 'bosun-priority-marker';
  const PRIORITY_ROW_CLASS = 'bosun-priority-row';

  const DATA_REFRESH_MS = 4000;
  const DATA_REFRESH_HIDDEN_MS = 10000;
  const DATA_REFRESH_DEBOUNCE_MS = 250;
  const STATUS_MESSAGE_TTL_MS = 8000;
  const OLD_NO_NOTE_MINUTES = 0;
  const AUTO_REFRESH_DEFAULT_IDLE_SECONDS = 60;
  const AUTO_REFRESH_MIN_IDLE_SECONDS = 10;
  const AUTO_REFRESH_MAX_IDLE_SECONDS = 3600;
  const AUTO_REFRESH_FORCE_REENABLE_MS = 0;
  const CHECKBOX_IMPROVEMENTS_DISABLED_BODY_CLASS = 'bosun-checkbox-improvements-disabled';

  let showSilenced = false;
  let refreshTimer = null;
  let observerStarted = false;
  const startupLifecycle = {
    initialized: false,
    settingsReady: false,
    completed: false,
    suspended: false,
    destroyed: false,
    finishing: false,
    followupPending: false,
    followupTimer: null,
    followupDueAt: 0
  };
  let syncScopedDomObservers = () => {};
  let suspendDomObservers = () => {};
  let resumeDomObservers = () => {};
  let hiddenCount = 0;

  let dataRefreshInFlight = false;
  let dataRefreshTimer = null;
  let dataRefreshQueued = false;
  let dataRefreshDebounceTimer = null;
  let dataVisibilityTrackingInstalled = false;
  let primedAlertsPayload = null;
  let pendingPrimePresentation = null;
  let markerPresentationLifecycle = 0;
  let markerSettingsReady = false;
  let autoRefreshEnabled = true;
  let autoRefreshIdleSeconds = AUTO_REFRESH_DEFAULT_IDLE_SECONDS;
  let lastUserActivityTs = Date.now();
  let lastKnownUrl = window.location.href;
  let topBarMountObserver = null;
  let resumeTopBarMountObserver = false;
  let userCommentFilterEnabled = false;
  let acknowledgedCollapseEnabled = false;
  let soundAlertsEnabled = true;
  let diagnosticsEnabled = false;
  const settingsCompatApi = globalThis.BosunHelperSettingsCompat;
  const settingsApi = globalThis.BosunHelperSettings || null;
  const settingsStore = settingsApi?.createSettingsStore?.({
    storage: globalThis.chrome?.storage?.local || null,
    storageChanges: globalThis.chrome?.storage?.onChanged || null,
    getLastError: () => globalThis.chrome?.runtime?.lastError || null,
    warn: (message, error) => console.warn(`[Bosun plugin] ${message}`, error || '')
  }) || null;
  let settingsSnapshot = settingsApi?.DEFAULTS
    ? JSON.parse(JSON.stringify(settingsApi.DEFAULTS))
    : settingsCompatApi.createFallbackSnapshot();

  const settingsCompatibility = settingsCompatApi.createSettingsCompatibility({
    settingsStore,
    getSettingsSnapshot: () => settingsSnapshot,
    getStorageChanges: () => globalThis.chrome?.storage?.onChanged,
    warn: (...args) => console.warn(...args),
    state: {
      get showSilenced() { return showSilenced; },
      set showSilenced(value) { showSilenced = value; },
      get autoRefreshEnabled() { return autoRefreshEnabled; },
      set autoRefreshEnabled(value) { autoRefreshEnabled = value; },
      get autoRefreshIdleSeconds() { return autoRefreshIdleSeconds; },
      set autoRefreshIdleSeconds(value) { autoRefreshIdleSeconds = value; },
      get userCommentFilterEnabled() { return userCommentFilterEnabled; },
      set userCommentFilterEnabled(value) { userCommentFilterEnabled = value; },
      get acknowledgedCollapseEnabled() { return acknowledgedCollapseEnabled; },
      set acknowledgedCollapseEnabled(value) { acknowledgedCollapseEnabled = value; },
      get soundAlertsEnabled() { return soundAlertsEnabled; },
      set soundAlertsEnabled(value) { soundAlertsEnabled = value; },
      get diagnosticsEnabled() { return diagnosticsEnabled; },
      set diagnosticsEnabled(value) { diagnosticsEnabled = value; }
    },
    STORAGE_KEY,
    AUTO_REFRESH_ENABLED_KEY,
    AUTO_REFRESH_IDLE_SECONDS_KEY,
    USER_COMMENT_FILTER_ENABLED_KEY,
    ACKNOWLEDGED_COLLAPSE_ENABLED_KEY,
    SOUND_ALERTS_ENABLED_KEY,
    DIAGNOSTICS_ENABLED_KEY,
    DIAGNOSTICS_TOOLBAR_UI_ENABLED,
    getChromeLocalStorage: (...args) => getChromeLocalStorage(...args),
    getChromeStorageLastError: (...args) => getChromeStorageLastError(...args),
    normalizeAutoRefreshIdleSeconds: (...args) => normalizeAutoRefreshIdleSeconds(...args),
    reportDiagnostics: (...args) => reportDiagnostics(...args),
    setToolbarStatus: (...args) => setToolbarStatus(...args),
    clearToolbarStatus: (...args) => clearToolbarStatus(...args),
    applySettingsSnapshot: (...args) => applySettingsSnapshot(...args),
    scheduleAutoRefreshReEnable: (...args) => scheduleAutoRefreshReEnable(...args),
    applyVisibility: (...args) => applyVisibility(...args),
    clearAutoRefreshReEnableTimer: (...args) => clearAutoRefreshReEnableTimer(...args),
    updateAutoRefreshControls: (...args) => updateAutoRefreshControls(...args),
    applyUserCommentFilter: (...args) => applyUserCommentFilter(...args),
    updateUserCommentFilterControl: (...args) => updateUserCommentFilterControl(...args),
    applyAcknowledgedCollapse: (...args) => applyAcknowledgedCollapse(...args),
    updateAcknowledgedCollapseControl: (...args) => updateAcknowledgedCollapseControl(...args),
    updateSoundAlertsControl: (...args) => updateSoundAlertsControl(...args),
    updateDiagnosticsControl: (...args) => updateDiagnosticsControl(...args)
  });
  const settingsUi = globalThis.BosunHelperSettingsUi?.createSettingsUi?.({
    settingsStore,
    schema: settingsApi?.SCHEMA || [],
    previewTheme: globalThis.BosunHelperTheme?.preview,
    toolbarId: TOP_BAR_ID,
    reportStatus: (message, level = 'info', title = '') => {
      setToolbarStatus('settings-ui', message, level, { title });
    }
  }) || null;
  let toolbarStatusSource = '';
  let toolbarStatusLevel = '';
  let toolbarStatusMessage = '';
  let toolbarStatusTitle = '';
  let toolbarStatusTimer = null;
  let newAlertNoticeCounts = { warning: 0, critical: 0, unknown: 0 };
  let newAlertNoticeStatus = 'loading';
  let alertMarkersFromCache = false;
  let alertMarkerCacheObservedAt = 0;
  const alertPayloadReceiptTimes = new WeakMap();
  let newAlertTrackerMutationAllowed = true;
  const groupIdentityApi = globalThis.BosunHelperGroupIdentity || null;
  let visualTrackerLifecycleGeneration = 0;
  let ruleGraphLifecycleGeneration = 0;
  const DIAGNOSTICS_LOG_MAX_ENTRIES = 750;

  // Коллекции snapshot/index state сохраняют прежние экземпляры.
  const {
    childOldNoNoteById, childOldNoNoteByKey, childHasNoteById,
    childHasNoteByKey, childHasUserCommentById, childHasUserCommentByKey,
    childPriorityById, childPriorityByKey, ambiguousChildIds,
    ambiguousChildKeys, groupHasOldNoNoteByKey, groupHasAnyNoteByKey,
    groupHasPriorityByKey, groupHasAnyUserCommentByKey, groupHasOldNoNoteBySubject,
    groupHasAnyNoteBySubject, groupHasPriorityBySubject, groupHasAnyUserCommentBySubject,
    groupHasStrongIdentityBySubject, groupCountBySubject, grafanaQueryById, ambiguousGrafanaIds
  } = snapshotState;

  const expectedExtensionClassStates = new WeakMap();
  const expectedExtensionClassNodes = new Set();
  let expectedExtensionClassRevision = 0;
  let expectedExtensionClassCleanupQueued = false;
  const sharedUtils = globalThis.BosunSilenceHiderSharedUtils || null;
  const promqlApi = globalThis.BosunHelperPromQL || null;
  const ruleGraphApi = globalThis.BosunHelperRuleGraph || null;
  const ruleGraphResolver = ruleGraphApi?.createRuleGraphResolver?.({
    onInvalidate: () => handleRuleGraphInvalidation()
  }) || null;
  const diagnosticsApi = globalThis.BosunSilenceHiderDiagnostics?.createDiagnostics?.({
    modalId: DIAGNOSTICS_MODAL_ID,
    logListId: DIAGNOSTICS_LOG_LIST_ID,
    logStorageKey: DIAGNOSTICS_LOG_STORAGE_KEY,
    maxEntries: DIAGNOSTICS_LOG_MAX_ENTRIES,
    getEnabled: () => diagnosticsEnabled
  }) || null;
  const soundApi = globalThis.BosunSilenceHiderSound?.createSound?.({
    alertFile: SOUND_FILE_ALERT,
    softFile: SOUND_FILE_SOFT,
    getEnabled: () => isFeatureEnabled('soundNotifications') && soundAlertsEnabled,
    reportDiagnostics: (eventName, details = '') => reportDiagnostics(eventName, details),
    crossTabStorageKey: 'bosunNeedAckSoundClaimV1'
  }) || null;
  const slaRuntimeProvider = globalThis.BosunHelperSlaRuntime;
  const slaConfig = isConfiguredBosunHost() ? slaRuntimeProvider?.readConfig(globalThis.BosunHelperLocalConfig?.sla) : null;
  const slaClockReader = slaConfig?.trustHttpDate ? slaRuntimeProvider.createClockReader() : null;
  const alertsDataApi = globalThis.BosunSilenceHiderAlertsData?.createAlertsData?.({
    oldNoNoteMinutes: OLD_NO_NOTE_MINUTES,
    ...(slaClockReader ? { slaClockReader } : {})
  }) || null;
  const priorityApi = globalThis.BosunHelperPriorityAlerts || null;
  const needAckSeverityApi = globalThis.BosunSilenceHiderNeedAckSeverity?.createNeedAckSeverity?.({
    normalizeNeedAckChildren: (raw) => {
      if (sharedUtils?.normalizeNeedAckChildren) {
        return sharedUtils.normalizeNeedAckChildren(raw);
      }
      if (raw == null) return [];
      if (Array.isArray(raw)) return raw;
      return [raw];
    }
  }) || null;
  const noteActionState = globalThis.BosunHelperNoteActionState?.createNoteActionState?.({
    origin: window.location.origin,
    getIdentity: entity => alertsDataApi?.getNoteActionIdentity?.(entity),
    readHistory: (entity, context) => alertsDataApi?.getNoteActionHistory?.(entity, context),
    normalizeChildren: raw => sharedUtils?.normalizeNeedAckChildren?.(raw) ?? (raw == null ? [] : Array.isArray(raw) ? raw : [raw])
  }) || null;
  const slaRuntime = slaConfig ? slaRuntimeProvider.createSlaRuntime({
    origin: window.location.origin,
    config: slaConfig,
    ...(slaClockReader ? { clockReader: slaClockReader } : {}),
    getExactIdentity: entity => alertsDataApi?.getNoteActionIdentity?.(entity),
    isPending: (id, key) => noteActionState?.status(id, key)?.status === 'pending',
    canReadDetails: () => !startupLifecycle.destroyed && !startupLifecycle.suspended && isDashboardEnhancementsPage() &&
      (!refreshCoordinatorApi || refreshCoordinatorApi.ownsCoordinatedSnapshot?.(snapshotState.latestAlertsPayload) === true),
    publishLeaderUpdate: (data, generation) => refreshCoordinatorApi?.publishLeaderUpdate?.(data, generation),
    withLeaderRead: async (generation, incidentId, read) => refreshCoordinatorApi
      ? refreshCoordinatorApi.withLeaderRead(generation, incidentId, read)
      : { accepted: true, value: await read() }
  }) : null;
  if (slaRuntime) globalThis.BosunHelperSlaView = slaRuntime.view;
  const alertNoteStateApi = globalThis.BosunHelperAlertNoteState?.createAlertNoteState?.({
    actionState: noteActionState,
    getIdentity: entity => alertsDataApi?.getNoteActionIdentity?.(entity),
    readHistory: (entity, context) => alertsDataApi?.getNoteActionHistory?.(entity, context),
    readEvidence: (entity, context) => alertsDataApi?.getEntityNoteEvidence?.(entity, context) || { note: 'unknown', hasUserComment: false },
    normalizeChildren: raw => sharedUtils?.normalizeNeedAckChildren?.(raw) ?? (raw == null ? [] : Array.isArray(raw) ? raw : [raw]),
    getChildStableKey: (child, group) => needAckSeverityApi?.needAckStableKey?.(child, group) || null,
    getGroupStableKey: group => needAckSeverityApi?.needAckGroupStableKey?.(group) || null,
    getSeverity: (child, group) => needAckSeverityApi?.getNeedAckSeverityBucket?.(child, group) || 'unknown',
    getGroupSeverity: group => needAckSeverityApi?.getNeedAckSeverityFromGroupOnly?.(group) || 'unknown',
    now: () => Date.now(),
    reportDiagnostics: (event, details) => reportDiagnostics(event, details)
  }) || null;
  function getAlertNoteSnapshot(payload = snapshotState.latestAlertsPayload) {
    return alertNoteStateApi?.getSnapshot(payload, snapshotState.alertsPayloadApplyVersion,
      snapshotState.alertMarkerIndexGeneration) || null;
  }
  const NOTE_ACTION_CACHE_KEY = 'bosunNoteActionStateV1';
  let lastSavedNoteActionRevision = 0;
  function persistNoteActionStateToSession() {
    if (startupLifecycle.destroyed || startupLifecycle.suspended || !noteActionState ||
      noteActionState.getCacheRevision() === lastSavedNoteActionRevision) return;
    try {
      const value = noteActionState.exportCache();
      if (value) window.sessionStorage.setItem(NOTE_ACTION_CACHE_KEY, JSON.stringify(value));
      else window.sessionStorage.removeItem(NOTE_ACTION_CACHE_KEY);
      lastSavedNoteActionRevision = noteActionState.getCacheRevision();
    } catch (_) { reportDiagnostics('note-action-cache-save-failed'); }
  }
  function restoreNoteActionStateFromSession() {
    if (startupLifecycle.destroyed || startupLifecycle.suspended || !noteActionState ||
      noteActionState.getCacheRevision() !== 0 || getAlertNoteSnapshot()) return;
    try {
      const raw = window.sessionStorage.getItem(NOTE_ACTION_CACHE_KEY);
      if (raw && !noteActionState.restoreCache(raw)) window.sessionStorage.removeItem(NOTE_ACTION_CACHE_KEY);
      lastSavedNoteActionRevision = noteActionState.getCacheRevision();
    } catch (_) { reportDiagnostics('note-action-cache-restore-failed'); }
  }
  const newAlertTrackerApi = globalThis.BosunHelperNewAlertTracker?.createNewAlertTracker?.({
    getNoteSnapshot: payload => getAlertNoteSnapshot(payload),
    getRestoredNoteSnapshot: () => alertNoteStateApi?.getRestoredSnapshot(),
    getNoteReadStatus: () => alertNoteStateApi?.getReadStatus(),
    storageKey: `${NEW_ALERT_TRACKER_STORAGE_KEY}:${window.location.origin}`,
    getStorage: () => getChromeLocalStorage(),
    getLastError: () => getChromeStorageLastError(),
    collectCurrentIdsAndSeverity: (payload) =>
      needAckSeverityApi?.collectCurrentIdsAndSeverity?.(payload) ?? {
        currentIds: new Set(),
        idToSeverity: new Map()
      },
    normalizeChildren: (raw) => {
      if (sharedUtils?.normalizeNeedAckChildren) return sharedUtils.normalizeNeedAckChildren(raw);
      if (raw == null) return [];
      return Array.isArray(raw) ? raw : [raw];
    },
    getChildStableKey: (child, group) => needAckSeverityApi?.needAckStableKey?.(child, group) || null,
    getGroupStableKey: (group) => needAckSeverityApi?.needAckGroupStableKey?.(group) || null,
    hasNoteFromActions: (actions) => alertsDataApi?.hasNoteFromActions?.(actions) === true,
    onChange: ({ counts, status }) => {
      newAlertNoticeCounts = counts;
      newAlertNoticeStatus = status || 'unverified';
      if (isFeatureEnabled('visualNewAlertNotifications')) updateNewAlertNotice();
    },
    reportDiagnostics: (eventName, details = '') => reportDiagnostics(eventName, details)
  }) || null;
  const needAckBaselineApi = globalThis.BosunSilenceHiderNeedAckBaseline?.createNeedAckBaseline?.({
    sessionKey: NEED_ACK_SOUND_BASELINE_SESSION_KEY,
    isSoundEnabled: () => isFeatureEnabled('soundNotifications') && soundAlertsEnabled,
    reportDiagnostics: (eventName, details = '') => reportDiagnostics(eventName, details),
    playNeedAckChime: (kind) => soundApi?.playNeedAckChime?.(kind),
    onNewAlerts: ({ newIds, idToSeverity }) => {
      if (newAlertTrackerMutationAllowed && isFeatureEnabled('visualNewAlertNotifications')) {
        newAlertTrackerApi?.add?.(newIds, idToSeverity);
      }
    },
    collectCurrentIdsAndSeverity: (payload) =>
      needAckSeverityApi?.collectCurrentIdsAndSeverity?.(payload) ?? {
        currentIds: new Set(),
        idToSeverity: new Map()
      }
  }) || null;
  const refreshCoordinatorApi = globalThis.BosunHelperRefreshCoordinator?.createRefreshCoordinator?.({
    fetchSnapshot: (options) => consumeAlertsPayload(options),
    getSnapshotFetchedAt: payload => alertPayloadReceiptTimes.get(payload) ?? Date.now(),
    getSnapshotRequestStartedAt: payload => alertsDataApi?.getReadTiming?.(payload)?.requestStartedAt ?? null,
    applySnapshot: (payload, metadata) => applyAlertsPayload(payload, metadata),
    ...(slaRuntime ? {
      getSnapshotExtensionData: payload => slaRuntime.getSnapshotExtensionData(alertsDataApi?.getReadTiming?.(payload)?.serverClock),
      onLeaderExtensionUpdate: (data, metadata) => slaRuntime.applyLeaderExtensionUpdate(data, metadata),
      // Скрытая вкладка получает узкий SLA-результат без запуска обновления DOM.
      onDeferredSnapshot: (payload, metadata) => {
        if (metadata.extensionData?.complete === true) applySlaPayload(payload, metadata, true);
      }
    } : {}),
    isVisible: () => document.visibilityState !== 'hidden',
    shouldRun: () => isDashboardEnhancementsPage(),
    reportDiagnostics: (eventName, details = '') => {
      reportDiagnostics(eventName, details);
      if (eventName === 'refresh-coordinator-fetch-failed' || eventName === 'refresh-coordinator-peer-fetch-failed') {
        if (isDashboardEnhancementsPage()) {
          alertNoteStateApi?.markReadError();
          slaRuntime?.markUnavailable();
          newAlertTrackerApi?.refreshPresentation();
          applyNeedsAckMarkersFromData({ preserveExistingOnNone: true });
        }
        setToolbarStatus('refresh', 'Не удалось синхронизировать алерты', 'error', {
          title: details,
          ttlMs: 12000
        });
      }
    },
    visiblePollMs: DATA_REFRESH_MS,
    hiddenPollMs: DATA_REFRESH_HIDDEN_MS
  }) || null;

  if (
    isConfiguredBosunHost() &&
    (!soundApi || !needAckBaselineApi || !needAckSeverityApi || !alertsDataApi || !alertNoteStateApi || !newAlertTrackerApi)
  ) {
    console.warn(
      '[Bosun plugin] One or more extension modules failed to load; sound, NeedAck baseline, severity, or alerts index may be disabled.',
      {
        soundApi: Boolean(soundApi),
        needAckBaselineApi: Boolean(needAckBaselineApi),
        needAckSeverityApi: Boolean(needAckSeverityApi),
        alertsDataApi: Boolean(alertsDataApi),
        alertNoteStateApi: Boolean(alertNoteStateApi),
        newAlertTrackerApi: Boolean(newAlertTrackerApi)
      }
    );
  }

  const pageUtils = globalThis.BosunSilenceHiderPageUtils?.createPageUtils?.() || null;
  const stylesApi = globalThis.BosunSilenceHiderStyles || null;
  const singleAlertAgeApi = globalThis.BosunHelperSingleAlertAge?.createSingleAlertAge?.({
    normalizeChildren: (raw) => {
      if (sharedUtils?.normalizeNeedAckChildren) return sharedUtils.normalizeNeedAckChildren(raw);
      if (raw == null) return [];
      return Array.isArray(raw) ? raw : [raw];
    },
    buildGroupKeyFromData: buildGroupMarkerKeyFromData,
    buildGroupKeyFromDom: buildGroupMarkerKeyFromDom,
    getRoots: () => [
      { type: 'NeedAck', root: getNeedsAckRoot() },
      { type: 'Acknowledged', root: getAcknowledgedRoot() }
    ],
    getGroupPanels: (root) => Array.from(root.querySelectorAll('.panel-group > .panel'))
      .filter((panel) => isGroupPanel(panel)),
    getGroupSubject: (panel) => getGroupSubjectFromPanel(panel),
    getRawGroupSubject: (panel) => getGroupSubjectNode(panel)?.textContent,
    getGroupCountNode: (panel) => getGroupCountNode(panel),
    getRenderedChildAge: (panel) => panel
      ?.querySelector('[ng-repeat="child in group.Children"] [ts-since="child.Ago"]')
      ?.textContent,
    getDomChildCount: (panel) => getGroupChildPanels(panel).length,
    hasStrongDomIdentity: hasStrongGroupMarkerIdentityFromDom,
    readModelIdentity: readSingleAlertAgeModelIdentity,
    readExpandedModelIdentity: readSingleAlertAgeExpandedModelIdentity,
    sanitizeExpandedReaderReason: groupIdentityApi?.expandedReaderReasonCode,
    buildModelSnapshotIndexes: groupIdentityApi?.buildSnapshotIndexes
  }) || null;
  // В DevTools нужно выбрать изолированный контекст этого расширения. Моста в контекст страницы нет.
  if (singleAlertAgeApi?.diagnostics) {
    const diagnosticApi = singleAlertAgeApi.diagnostics;
    globalThis.BosunHelperSingleAlertAgeDiagnostics = Object.freeze({
      start: diagnosticApi.start, stop: diagnosticApi.stop,
      report: diagnosticApi.report, clear: diagnosticApi.clear
    });
  }
  const actionTemplatesApi = globalThis.BosunHelperActionTemplates?.createActionTemplates?.({
    isActionPage: () => isActionPage(),
    settingsStore
  }) || null;
  const grafanaHandoffApi = globalThis.BosunHelperGrafanaHandoff?.createGrafanaHandoff?.({
    config: extensionConfig,
    getStorage: () => getChromeLocalStorage(),
    getLastError: () => getChromeStorageLastError(),
    reportDiagnostics: (eventName, details = '') => reportDiagnostics(eventName, details),
    showFeedback: (button, message, ok) => flashButtonState(button, message, ok)
  }) || null;
  const activityApi = globalThis.BosunSilenceHiderActivity?.createActivityTracker?.({
    pageUtils: pageUtils || {
      isDashboardHome: () => window.location.pathname === '/',
      isActionPage: () => window.location.pathname === '/action'
    },
    getAutoRefreshEnabled: () => isFeatureEnabled('autoRefresh') && autoRefreshEnabled,
    setAutoRefreshEnabled: (value) => { autoRefreshEnabled = Boolean(value); },
    getAutoRefreshIdleSeconds: () => autoRefreshIdleSeconds,
    getLastUserActivityTs: () => lastUserActivityTs,
    setLastUserActivityTs: (value) => { lastUserActivityTs = value; },
    getLastKnownUrl: () => lastKnownUrl,
    setLastKnownUrl: (value) => { lastKnownUrl = value; },
    onActivity: () => updateAutoRefreshCountdown(),
    onUrlChanged: () => {
      resetNeedAckSoundBaseline();
      handleRouteChange();
    },
    saveAutoRefreshState: () => saveAutoRefreshState(),
    updateAutoRefreshControls: () => updateAutoRefreshControls(),
    reportDiagnostics: (eventName, details = '') => reportDiagnostics(eventName, details),
    autoRefreshForceReenableMs: AUTO_REFRESH_FORCE_REENABLE_MS
  }) || null;

  function scheduleExpectedClassCleanup() {
    if (expectedExtensionClassCleanupQueued) return;
    expectedExtensionClassCleanupQueued = true;
    const revision = expectedExtensionClassRevision;
    Promise.resolve().then(() => {
      expectedExtensionClassCleanupQueued = false;
      // Повторная запись из observer callback должна дождаться следующей доставки mutations.
      if (revision !== expectedExtensionClassRevision) {
        scheduleExpectedClassCleanup();
        return;
      }
      for (const node of expectedExtensionClassNodes) expectedExtensionClassStates.delete(node);
      expectedExtensionClassNodes.clear();
    });
  }

  function setExtensionClass(element, className, enabled) {
    if (!element?.classList || typeof className !== 'string' || !className) return;
    const expected = Boolean(enabled);
    if (element.classList.contains(className) === expected) return;
    let states = expectedExtensionClassStates.get(element);
    if (!states) {
      states = new Map();
      expectedExtensionClassStates.set(element, states);
    }
    states.set(className, expected);
    expectedExtensionClassNodes.add(element);
    try {
      element.classList.toggle(className, expected);
    } finally {
      expectedExtensionClassRevision += 1;
      scheduleExpectedClassCleanup();
    }
  }

  function isActionPage() {
    return pageUtils?.isActionPage?.() ?? (window.location.pathname === '/action' && window.location.search.includes('type='));
  }

  function isConfiguredBosunHost() {
    return Array.isArray(extensionConfig.bosunHosts) &&
      extensionConfig.bosunHosts.includes(window.location.host);
  }

  function isDashboardHome() {
    return pageUtils?.isDashboardHome?.() ?? window.location.pathname === '/';
  }

  function isFeatureEnabled(name) {
    // Сохраняем совместимость записанных значений, но приостанавливаем фильтр комментариев
    // и показываем компактный режим Ack прямо на странице без дополнительного флага включения.
    if (name === 'noCommentFilter') return false;
    if (name === 'acknowledgedCollapse') return true;
    return settingsSnapshot?.features?.[name] !== false;
  }

  function applyActionPageTweaks() {
    if (!isFeatureEnabled('checkboxImprovements')) return;
    if (pageUtils?.applyActionPageTweaks) {
      pageUtils.applyActionPageTweaks();
      return;
    }
  }

  function injectStyles() {
    if (!stylesApi?.injectStyles) return;

    stylesApi.injectStyles({
      hiddenClass: HIDDEN_CLASS,
      userCommentFilterHiddenClass: USER_COMMENT_FILTER_HIDDEN_CLASS,
      acknowledgedCollapsedClass: ACKNOWLEDGED_COLLAPSED_CLASS,
      copyButtonClass: COPY_BUTTON_CLASS,
      copyAllButtonClass: COPY_ALL_BUTTON_CLASS,
      copyLastActionButtonClass: COPY_LAST_ACTION_BUTTON_CLASS,
      grafanaQueryButtonClass: GRAFANA_QUERY_BUTTON_CLASS,
      noSelectClass: NO_SELECT_CLASS,
      silencedBadgeClass: SILENCED_BADGE_CLASS,
      oldNoNoteIconClass: OLD_NO_NOTE_ICON_CLASS,
      hasNoteIconClass: HAS_NOTE_ICON_CLASS,
      topBarId: TOP_BAR_ID,
      topBarStatusId: TOP_BAR_STATUS_ID,
      toggleId: TOGGLE_ID,
      toggleCounterId: TOGGLE_COUNTER_ID,
      autoRefreshToggleId: AUTO_REFRESH_TOGGLE_ID,
      autoRefreshInputId: AUTO_REFRESH_INPUT_ID,
      autoRefreshCountdownId: AUTO_REFRESH_COUNTDOWN_ID,
      soundAlertsToggleId: SOUND_ALERTS_TOGGLE_ID,
      diagnosticsToggleId: DIAGNOSTICS_TOGGLE_ID,
      diagnosticsOpenButtonId: DIAGNOSTICS_OPEN_BUTTON_ID,
      diagnosticsModalId: DIAGNOSTICS_MODAL_ID,
      diagnosticsLogListId: DIAGNOSTICS_LOG_LIST_ID,
      checkboxImprovementsDisabledClass: CHECKBOX_IMPROVEMENTS_DISABLED_BODY_CLASS
    });
  }

  function getGroupSubjectNode(groupPanel) {
    return getPanelHeading(groupPanel)?.querySelector('[ng-bind="group.Subject"]') || null;
  }

  function getChildSubjectNode(childPanel) {
    return getChildHeading(childPanel)?.querySelector('[ng-bind="child.Subject || child.AlertKey"]') || null;
  }

  function getPanelTitle(panel) {
    return getPanelHeading(panel)?.querySelector('.panel-title') || null;
  }

  function isGroupPanel(panel) {
    return !!getGroupSubjectNode(panel);
  }

  function getGroupCountNode(groupPanel) {
    return getPanelTitle(groupPanel)?.querySelector('.pull-right.ng-binding') || null;
  }

  function parseGroupAlertCount(groupPanel) {
    const countNode = getGroupCountNode(groupPanel);
    const text = countNode?.textContent?.replace(/\s+/g, ' ').trim() || '';
    const match = text.match(/^(\d+)\s+alerts?$/i);
    return match ? Number(match[1]) : 0;
  }

  const {
    copyTextToClipboard = async () => false,
    flashCopyButtonState = () => {},
    ensureCopyButtons = () => {},
    installSelectionGuard = () => {},
    installSelectionCopySanitizer = () => {}
  } = globalThis.BosunHelperCopy?.createCopyEnhancements?.({
    window, document, navigator, setTimeout, clearTimeout,
    isFeatureEnabled, clearToolbarStatus,
    getGroupSubjectNode, getChildSubjectNode, isGroupPanel, getPanelTitle,
    getGroupCountNode, parseGroupAlertCount, getAcknowledgedPanels, getGroupPanels, getChildAlertPanels,
    copyButtonClass: COPY_BUTTON_CLASS, copyAllButtonClass: COPY_ALL_BUTTON_CLASS
  }) || {};

  function markNoSelectElements() {
    document
      .querySelectorAll('.panel-title > a > span.pull-right.ng-binding')
      .forEach((el) => setExtensionClass(el, NO_SELECT_CLASS, true));

    document
      .querySelectorAll('.panel-title > span.pull-right[ts-since="child.Ago"]')
      .forEach((el) => setExtensionClass(el, NO_SELECT_CLASS, true));

    document
      .querySelectorAll('.panel-title > span[ng-show="state.Id"], .panel-title > span.ng-binding')
      .forEach((el) => {
        if (/^#\d+:$/.test((el.textContent || '').trim())) {
          setExtensionClass(el, NO_SELECT_CLASS, true);
        }
      });
  }

  const noteLedgerClient = globalThis.BosunHelperNoteLedger?.createClient?.({
    getRuntime: () => globalThis.chrome?.runtime,
    canRun: () => isConfiguredBosunHost() && isDashboardEnhancementsPage(),
    canPublish: () => Boolean(snapshotState.latestAlertsTrackerOwner && getAlertNoteSnapshot() &&
      (!refreshCoordinatorApi || refreshCoordinatorApi.ownsSnapshot?.(snapshotState.latestAlertsPayload) === true)),
    restore: raw => {
      if (getAlertNoteSnapshot()) return;
      const incoming = JSON.parse(raw), current = alertNoteStateApi?.getRestoredSnapshot();
      if (current && current.observedAt >= incoming?.noteState?.observedAt) return;
      if (alertMarkerCacheApi.restoreAlertMarkerCacheFromSession(raw)) {
        applyNeedsAckMarkersFromData();
        newAlertTrackerApi?.refreshPresentation?.();
      }
    },
    reportDiagnostics
  }) || null;
  const noteActionLedgerClient = globalThis.BosunHelperNoteLedger?.createActionClient?.({
    getRuntime: () => globalThis.chrome?.runtime,
    getChanges: () => globalThis.chrome?.storage?.onChanged,
    getOrigin: () => window.location.origin,
    createState: options => globalThis.BosunHelperNoteActionState.createNoteActionState(options),
    canRun: () => isConfiguredBosunHost() && !startupLifecycle.destroyed && !startupLifecycle.suspended,
    restore: (raw, metadata) => {
      if (startupLifecycle.destroyed || startupLifecycle.suspended || !noteActionState?.mergeLedger(raw, metadata)) return;
      if (isDashboardEnhancementsPage() && snapshotState.latestAlertsPayload) {
        rebuildAlertDataIndex(snapshotState.latestAlertsPayload, { skipGrafanaQueryIndex: true });
        applyNeedsAckMarkersFromData();
        newAlertTrackerApi?.refreshPresentation?.();
        publishNoteContextLedger();
      }
      persistNoteActionStateToSession();
    },
    reportDiagnostics
  }) || null;
  function publishNoteContextLedger() {
    if (startupLifecycle.destroyed || startupLifecycle.suspended || !noteActionLedgerClient ||
      !snapshotState.latestAlertsTrackerOwner || getAlertNoteSnapshot()?.sourceComplete !== true ||
      refreshCoordinatorApi && refreshCoordinatorApi.ownsSnapshot?.(snapshotState.latestAlertsPayload) !== true) return;
    try {
      alertNoteStateApi.captureActionContext();
      const context = noteActionState?.exportContextLedger(), value = noteActionState?.exportLedger();
      if (context) void noteActionLedgerClient.publishContext(JSON.stringify(context), value ? JSON.stringify(value) : undefined)
        .then(ok => { if (!ok) reportDiagnostics('note-context-ledger-publish-failed'); },
          () => reportDiagnostics('note-context-ledger-publish-failed'));
    } catch (_) { reportDiagnostics('note-action-ledger-publish-failed'); }
  }
  const alertMarkerCacheApi = globalThis.BosunHelperAlertMarkerCache.createAlertMarkerCache({
    window, Date, setTimeout, clearTimeout, getAlertMarkerCacheMaps, reportDiagnostics,
    canRestore: () => !getAlertNoteSnapshot(),
    getNoteCache: () => {
      const view = getAlertNoteSnapshot();
      if (!view) return null;
      // Отложенная запись после TTL не должна выдавать старое серверное наблюдение за свежий кеш прежнего формата.
      return alertNoteStateApi.exportCache() || { version: 1, observedAt: view.observedAt, truncated: true, entries: [] };
    },
    restoreNoteCache: cache => alertNoteStateApi?.restoreCache(cache) === true,
    onSaved: raw => noteLedgerClient?.publish(raw),
    onRestored: ({ hasNoteState, observedAt } = {}) => {
      snapshotState.alertDataIndexReady = true;
      alertMarkersFromCache = true;
      alertMarkerCacheObservedAt = observedAt;
      if (!hasNoteState) alertNoteStateApi?.clear({ preserveActionContext: true });
      newAlertTrackerApi?.refreshPresentation?.();
    }
  });

  const priorityUiApi = globalThis.BosunHelperPriorityUi.createPriorityUi({
    document,
    Map,
    snapshotState,
    settingsStore,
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
    applyAcknowledgedCollapse,
    state: { get settingsSnapshot() { return settingsSnapshot; } }
  });

  const acknowledgedCompactApi = globalThis.BosunHelperAcknowledgedCompact.createAcknowledgedCompact({
    document,
    Map,
    Set,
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
    resolveChildIndexedState,
    state: {
      get settingsSnapshot() { return settingsSnapshot; },
      get acknowledgedCollapseEnabled() { return acknowledgedCollapseEnabled; }
    }
  });

  const toolbarStatusApi = globalThis.BosunHelperToolbarStatus?.createToolbarStatus?.({
    STATUS_MESSAGE_TTL_MS,
    TOP_BAR_STATUS_ID,
    clearTimeout,
    document,
    setTimeout,
    state: {
      get toolbarStatusLevel() { return toolbarStatusLevel; },
      set toolbarStatusLevel(value) { toolbarStatusLevel = value; },
      get toolbarStatusMessage() { return toolbarStatusMessage; },
      set toolbarStatusMessage(value) { toolbarStatusMessage = value; },
      get toolbarStatusSource() { return toolbarStatusSource; },
      set toolbarStatusSource(value) { toolbarStatusSource = value; },
      get toolbarStatusTimer() { return toolbarStatusTimer; },
      set toolbarStatusTimer(value) { toolbarStatusTimer = value; },
      get toolbarStatusTitle() { return toolbarStatusTitle; },
      set toolbarStatusTitle(value) { toolbarStatusTitle = value; }
    }
  });

  const toolbarApi = globalThis.BosunHelperToolbar?.createToolbar?.({
    ACKNOWLEDGED_COLLAPSE_TOGGLE_ID,
    ACKNOWLEDGED_CONTROLS_ID,
    ACKNOWLEDGED_HEADER_ROW_CLASS,
    AUTO_REFRESH_COUNTDOWN_ID,
    AUTO_REFRESH_INPUT_ID,
    AUTO_REFRESH_MAX_IDLE_SECONDS,
    AUTO_REFRESH_MIN_IDLE_SECONDS,
    AUTO_REFRESH_TOGGLE_ID,
    DIAGNOSTICS_MODAL_ID,
    DIAGNOSTICS_OPEN_BUTTON_ID,
    DIAGNOSTICS_TOGGLE_ID,
    DIAGNOSTICS_TOOLBAR_UI_ENABLED,
    Date,
    MutationObserver,
    NEW_ALERT_NOTICE_ID,
    SOUND_ALERTS_TOGGLE_ID,
    TOGGLE_COUNTER_ID,
    TOGGLE_ID,
    TOP_BAR_ID,
    USER_COMMENT_FILTER_TOGGLE_ID,
    acknowledgedControlNodes,
    activityApi,
    applyAcknowledgedCollapse,
    applyUserCommentFilter,
    applyVisibility,
    clearOwnedElements,
    diagnosticsApi,
    document,
    ensureToolbarStatusIndicator,
    getAcknowledgedHeading,
    getAcknowledgedRoot,
    isDashboardEnhancementsPage,
    isDashboardHome,
    isFeatureEnabled,
    markUserActivity,
    normalizeAutoRefreshIdleSeconds,
    reportDiagnostics,
    requestAnimationFrame,
    saveAcknowledgedCollapseState,
    saveAutoRefreshState,
    saveDiagnosticsState,
    saveSoundAlertsState,
    saveState,
    saveUserCommentFilterState,
    setDiagnosticsModalOpen,
    setExtensionClass,
    settingsUi,
    state: {
      get acknowledgedCollapseEnabled() { return acknowledgedCollapseEnabled; },
      set acknowledgedCollapseEnabled(value) { acknowledgedCollapseEnabled = value; },
      get autoRefreshEnabled() { return autoRefreshEnabled; },
      set autoRefreshEnabled(value) { autoRefreshEnabled = value; },
      get autoRefreshIdleSeconds() { return autoRefreshIdleSeconds; },
      set autoRefreshIdleSeconds(value) { autoRefreshIdleSeconds = value; },
      get diagnosticsEnabled() { return diagnosticsEnabled; },
      set diagnosticsEnabled(value) { diagnosticsEnabled = value; },
      get hiddenCount() { return hiddenCount; },
      get lastUserActivityTs() { return lastUserActivityTs; },
      get newAlertNoticeCounts() { return newAlertNoticeCounts; },
      get newAlertNoticeStatus() { return newAlertNoticeStatus; },
      get showSilenced() { return showSilenced; },
      set showSilenced(value) { showSilenced = value; },
      get soundAlertsEnabled() { return soundAlertsEnabled; },
      set soundAlertsEnabled(value) { soundAlertsEnabled = value; },
      get topBarMountObserver() { return topBarMountObserver; },
      set topBarMountObserver(value) { topBarMountObserver = value; },
      get userCommentFilterEnabled() { return userCommentFilterEnabled; },
      set userCommentFilterEnabled(value) { userCommentFilterEnabled = value; }
    }
  });

  function flashButtonState(button, text, ok = true) {
    return toolbarStatusApi?.flashButtonState?.(...arguments);
  }

  function extractPromrasQuery(expr) {
    return promqlApi?.extractPromrasQuery?.(expr) || '';
  }

  function applyAlertTagsToPromQuery(query, rawTags, alertKey = '') {
    const result = promqlApi?.applyAlertTagsToPromQuery?.(query, rawTags, alertKey);
    return typeof result === 'string' ? result : '';
  }

  function getGrafanaTargetForPanel(panel) {
    const heading = getChildHeading(panel);
    if (!heading) return null;
    const panelId = getPanelIdFromHeading(heading);
    return panelId && !ambiguousGrafanaIds.has(panelId) ? grafanaQueryById.get(panelId) || null : null;
  }

  function getGrafanaQueryForPanel(panel) {
    return getGrafanaTargetForPanel(panel)?.query || '';
  }

  function ensureGrafanaQueryButton(panel) {
    if (!isFeatureEnabled('grafanaIntegration')) return;
    if (!grafanaHandoffApi?.openQuery) return;
    if (!getChildSubjectNode(panel)) return;

    const subjectNode = getChildSubjectNode(panel);
    if (!subjectNode || subjectNode.parentElement?.querySelector(`.${GRAFANA_QUERY_BUTTON_CLASS}`)) return;

    const query = getGrafanaQueryForPanel(panel);
    if (!query) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = GRAFANA_QUERY_BUTTON_CLASS;
    btn.textContent = 'Grafana';
    btn.title = 'Показать запрос и открыть панель Grafana';
    btn.setAttribute('unselectable', 'on');

    btn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const target = getGrafanaTargetForPanel(panel);
      if (!target) return;
      await grafanaHandoffApi.openQuery(target.query, btn, {
        start: target.start,
        isCurrent: () => {
          const current = panel.isConnected && getGrafanaTargetForPanel(panel);
          return current?.id === target.id && current?.alertKey === target.alertKey &&
            current?.query === target.query && current?.start === target.start;
        }
      });
    });

    const copyButton = subjectNode.parentElement?.querySelector(`.${COPY_BUTTON_CLASS}`);
    if (copyButton) {
      copyButton.insertAdjacentElement('afterend', btn);
    } else {
      subjectNode.insertAdjacentElement('afterend', btn);
    }
  }

  const lastActionApi = globalThis.BosunHelperLastAction?.createLastActionEnhancements?.({
    isFeatureEnabled, copyTextToClipboard, flashCopyButtonState,
    copyLastActionButtonClass: COPY_LAST_ACTION_BUTTON_CLASS,
    lastActionLinkClass: LAST_ACTION_LINK_CLASS,
    lastActionTimeTextClass: LAST_ACTION_TIME_TEXT_CLASS,
    lastActionMessageSelector: LAST_ACTION_MESSAGE_SELECTOR
  });

  function getLastActionMessageText(messageNode) {
    return lastActionApi?.getLastActionMessageText?.(messageNode) || '';
  }

  function ensureLastActionCopyButtons() {
    lastActionApi?.ensureLastActionCopyButtons?.();
  }

  function ensureGrafanaQueryButtons() {
    document.querySelectorAll(`.${GRAFANA_QUERY_BUTTON_CLASS}`).forEach((button) => {
      const panel = button.closest?.('.panel');
      if (
        !isFeatureEnabled('grafanaIntegration') ||
        !panel ||
        !getGrafanaQueryForPanel(panel)
      ) button.remove();
    });
    if (isFeatureEnabled('grafanaIntegration')) {
      getAcknowledgedPanels().forEach(ensureGrafanaQueryButton);
      getChildAlertPanels().forEach(ensureGrafanaQueryButton);
    }
  }

  function getPanelHeading(panel) {
    return panel?.querySelector(':scope > .panel-heading') || panel?.querySelector('.panel-heading') || null;
  }

  function isSilencedPanel(panel) {
    const heading = getPanelHeading(panel);
    return !!heading?.querySelector('.fa-volume-off');
  }

  function ensureSilencedBadge(panel) {
    const heading = getPanelHeading(panel);
    if (!heading) return;

    const muteIcon = heading.querySelector('.fa-volume-off');
    if (!muteIcon) return;

    let badge = muteIcon.parentElement?.querySelector(`.${SILENCED_BADGE_CLASS}`);
    if (badge) return;

    badge = document.createElement('span');
    badge.className = `${SILENCED_BADGE_CLASS} ${NO_SELECT_CLASS}`;
    badge.textContent = 'Silenced';

    muteIcon.insertAdjacentElement('afterend', badge);
  }

  function removeSilencedBadge(panel) {
    panel?.querySelector(`.${SILENCED_BADGE_CLASS}`)?.remove();
  }

  function refreshSilencedBadges() {
    if (!isFeatureEnabled('silencedFilter')) return;
    const roots = [getNeedsAckRoot(), getAcknowledgedRoot()].filter(Boolean);
    const panels = uniqueNodes(
      roots.flatMap((root) => Array.from(root.querySelectorAll('.panel')))
    );
    panels.forEach((panel) => {
      if (isSilencedPanel(panel)) {
        ensureSilencedBadge(panel);
      } else {
        removeSilencedBadge(panel);
      }
    });
  }

  function getAcknowledgedRoot() {
    return document.querySelector('[ts-ack-group="schedule.Groups.Acknowledged"]');
  }

  function getAcknowledgedHeading() {
    const root = getAcknowledgedRoot();
    if (!root) return null;
    const headingLabel = heading => Array.from(heading.childNodes)
      .filter(node => node.id !== ACKNOWLEDGED_CONTROLS_ID)
      .map(node => node.textContent || '').join(' ').trim();
    // Штатный ackgroup.html выводит этот заголовок внутри корня директивы.
    // Содержимым управляет ng-bind, поэтому элементы управления должны быть соседями в строке заголовка.
    const headings = Array.from(root.querySelectorAll('h1, h2, h3, [role="heading"]')).filter(heading =>
      !heading.closest('.panel') && (heading.getAttribute('ng-bind') === 'ack' ||
        /^Acknowledged\b/i.test(headingLabel(heading))));
    if (headings.length) return headings.length === 1 ? headings[0] : null;
    let node = root?.previousElementSibling || null;
    let guard = 0;

    while (node && guard < 8) {
      const text = node.textContent?.replace(/\s+/g, ' ').trim() || '';
      if (node.hasAttribute('ts-ack-group')) return null;
      if (node.id !== ACKNOWLEDGED_CONTROLS_ID) {
        const heading = node.matches('h1, h2, h3, [role="heading"]')
          ? node : node.querySelector('h1, h2, h3, [role="heading"]');
        if (heading && /^Acknowledged\b/i.test(headingLabel(heading))) return heading;
      }
      if (/^Needs Acknowledgement\b/i.test(text)) return null;
      node = node.previousElementSibling;
      guard += 1;
    }

    return null;
  }

  function getAcknowledgedPanels() {
    const root = getAcknowledgedRoot();
    if (!root) return [];

    return Array.from(root.querySelectorAll('.panel-group > .panel'));
  }

  function isDashboardEnhancementsPage() {
    return isDashboardHome();
  }

  function clearAlertDerivedState() {
    slaRuntime?.clear();
    alertMarkerCacheApi.flushPending();
    noteLedgerClient?.stop();
    invalidatePrimePresentation();
    alertNoteStateApi?.captureActionContext();
    persistNoteActionStateToSession();
    alertNoteStateApi?.clear({ preserveActionContext: true });
    snapshotState.alertsPayloadApplyVersion += 1;
    ruleGraphLifecycleGeneration += 1;
    ruleGraphResolver?.stop?.();
    snapshotState.latestAlertsPayload = null;
    snapshotState.modelGroupSnapshotIndexes = null;
    snapshotState.latestAlertsTrackerOwner = false;
    try { primedAlertsPayload?.controller?.abort?.(); } catch (_) {}
    primedAlertsPayload = null;
    rebuildAlertDataIndex({ Groups: {} });
    alertNoteStateApi?.clear({ preserveActionContext: true });
    singleAlertAgeApi?.clear?.();
    clearOwnedClass(PRIORITY_ROW_CLASS);
    snapshotState.alertDataIndexReady = false;
    document.querySelectorAll(
      `.${GRAFANA_QUERY_BUTTON_CLASS}, .${OLD_NO_NOTE_ICON_CLASS}, .${HAS_NOTE_ICON_CLASS}, .${PRIORITY_MARKER_CLASS}, .${PRIORITY_ACTION_CLASS}`
    ).forEach((element) => element.remove());
  }

  function runDomRefreshPass(options = {}) {
    const preserveExistingOnNone = options.preserveExistingOnNone === true;
    const skipSingleAlertAge = options.skipSingleAlertAge === true;

    ensureToggleExists();
    if (isFeatureEnabled('silencedFilter')) applyVisibility();
    if (isFeatureEnabled('acknowledgedCollapse')) applyAcknowledgedCollapse();
    applyUserCommentFilter();
    ensureCopyButtons();
    ensureGrafanaQueryButtons();
    ensurePriorityActions();
    if (isFeatureEnabled('lastActionEnhancements')) ensureLastActionCopyButtons();
    if (isFeatureEnabled('checkboxImprovements')) pageUtils?.ensureDashboardGroupCheckboxHitAreaGuards?.();
    markNoSelectElements();
    refreshSilencedBadges();
    if (!skipSingleAlertAge && isFeatureEnabled('singleAlertAge')) singleAlertAgeApi?.refresh?.();
    applyActionPageTweaks();
    if (isFeatureEnabled('actionTemplates')) actionTemplatesApi?.refresh?.();

    if (preserveExistingOnNone) {
      repaintNeedsAckMarkersFast();
    }
  }

  function handleRouteChange() {
    if (isDashboardEnhancementsPage()) {
      if (!snapshotState.alertDataIndexReady) restoreAlertMarkerCacheFromSession();
      void noteLedgerClient?.start();
      scheduleTopBarMount();
      refreshCoordinatorApi?.start?.();
      refreshCoordinatorApi?.requestRefresh?.('route-change');
    } else {
      alertMarkerCacheApi.flushPending();
      disconnectTopBarMountObserver();
      refreshCoordinatorApi?.stop?.();
      settingsUi?.close?.({ restoreFocus: false });
      document.getElementById(TOP_BAR_ID)?.remove();
      clearOwnedElements(`#${ACKNOWLEDGED_CONTROLS_ID}`);
      clearOwnedClass(ACKNOWLEDGED_HEADER_ROW_CLASS);
      clearOwnedClass(ACKNOWLEDGED_COLLAPSED_CLASS);
      clearAlertDerivedState();
    }

    if (!isActionPage()) {
      actionTemplatesApi?.destroy?.();
    }

    syncScopedDomObservers();
    runDomRefreshPass({ preserveExistingOnNone: true });
  }

  function applyVisibility() {
    const panels = getAcknowledgedPanels();
    let nextHiddenCount = 0;
    let nextTotalSilencedCount = 0;

    for (const panel of panels) {
      if (isSilencedPanel(panel)) {
        nextTotalSilencedCount++;
        if (!showSilenced) {
          setExtensionClass(panel, HIDDEN_CLASS, true);
          nextHiddenCount++;
        } else {
          setExtensionClass(panel, HIDDEN_CLASS, false);
        }
      } else {
        setExtensionClass(panel, HIDDEN_CLASS, false);
      }
    }

    // На всякий случай гарантируем, что в Needs Acknowledgement ничего не скрыто
    const needsAckRoot = getNeedsAckRoot();
    needsAckRoot?.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((panel) => {
      setExtensionClass(panel, HIDDEN_CLASS, false);
    });

    hiddenCount = nextTotalSilencedCount;
    updateToggleText();
  }

  function applyAcknowledgedCollapse() {
    return acknowledgedCompactApi.applyAcknowledgedCollapse();
  }

  function formatAcknowledgedPriorityCount(count) {
    return acknowledgedCompactApi.formatAcknowledgedPriorityCount(count);
  }

  function readAcknowledgedCompactState(panel, counts) {
    return acknowledgedCompactApi.readAcknowledgedCompactState(panel, counts);
  }

  function readChildIndexedState(key, identityType, index = null) {
    if (!key) return null;
    const maps = identityType === 'id'
      ? [index ? index.childOldNoNoteById : childOldNoNoteById,
          index ? index.childHasNoteById : childHasNoteById,
          index ? index.childHasUserCommentById : childHasUserCommentById]
      : [index ? index.childOldNoNoteByKey : childOldNoNoteByKey,
          index ? index.childHasNoteByKey : childHasNoteByKey,
          index ? index.childHasUserCommentByKey : childHasUserCommentByKey];
    if (!maps.every((map) => map?.has(key))) return null;
    const priorityMap = identityType === 'id'
      ? index ? index.childPriorityById : childPriorityById
      : index ? index.childPriorityByKey : childPriorityByKey;
    if (index && !priorityMap?.has(key)) return null;
    return {
      oldNoNote: maps[0].get(key) === true,
      hasNote: maps[1].get(key) === true,
      hasUserComment: maps[2].get(key) === true,
      priority: priorityMap?.get(key) === true
    };
  }

  function childIndexedStatesMatch(first, second) {
    return first && second &&
      first.oldNoNote === second.oldNoNote &&
      first.hasNote === second.hasNote &&
      first.hasUserComment === second.hasUserComment &&
      first.priority === second.priority;
  }

  function resolveChildIndexedState(panel, parentGroupPanel = null, index = null) {
    const heading = getChildHeading(panel);
    if (!heading) return null;

    const panelId = getPanelIdFromHeading(heading);
    const groupPanel = parentGroupPanel || findParentGroupPanelForChild(panel);
    const childKey = buildChildMarkerKeyFromHeading(heading, groupPanel);

    const ambiguousIds = index ? index.ambiguousChildIds : ambiguousChildIds;
    const ambiguousKeys = index ? index.ambiguousChildKeys : ambiguousChildKeys;
    if (!ambiguousIds || !ambiguousKeys) return null;
    if (panelId) {
      if (ambiguousIds.has(panelId) || (childKey && ambiguousKeys.has(childKey))) {
        return null;
      }
      const byId = readChildIndexedState(panelId, 'id', index);
      const byKey = readChildIndexedState(childKey, 'key', index);
      return childIndexedStatesMatch(byId, byKey) ? byId : null;
    }

    if (!childKey || ambiguousKeys.has(childKey)) return null;
    return readChildIndexedState(childKey, 'key', index);
  }

  function resolveChildHasUserComment(panel, parentGroupPanel = null) {
    if (!getChildHeading(panel)) return true;
    return resolveChildIndexedState(panel, parentGroupPanel)?.hasUserComment === true;
  }

  function resolveGroupHasUserComment(groupPanel) {
    const groupKey = buildGroupMarkerKeyFromDom(groupPanel);
    const groupSubject = getGroupSubjectFromPanel(groupPanel);
    const hasUniqueSubject = Boolean(
      groupSubject && groupCountBySubject.get(groupSubject) === 1
    );

    if (groupKey && groupHasAnyUserCommentByKey.has(groupKey)) {
      return groupHasAnyUserCommentByKey.get(groupKey) === true;
    }

    if (
      hasStrongGroupMarkerIdentityFromDom(groupPanel) ||
      (hasUniqueSubject && groupHasStrongIdentityBySubject.get(groupSubject) === true)
    ) {
      return false;
    }

    if (
      hasUniqueSubject &&
      groupHasAnyUserCommentBySubject.has(groupSubject)
    ) {
      return groupHasAnyUserCommentBySubject.get(groupSubject) === true;
    }

    return false;
  }

  function shouldShowAlertByUserCommentFilter(panel, parentGroupPanel = null) {
    if (!userCommentFilterEnabled || !snapshotState.alertDataIndexReady) return true;
    return !resolveChildHasUserComment(panel, parentGroupPanel);
  }

  function applyUserCommentFilter() {
    const needsAckRoot = getNeedsAckRoot();
    if (!needsAckRoot) return;

    if (!isFeatureEnabled('noCommentFilter') || !userCommentFilterEnabled || !snapshotState.alertDataIndexReady) {
      needsAckRoot.querySelectorAll(`.${USER_COMMENT_FILTER_HIDDEN_CLASS}`).forEach((panel) => {
        setExtensionClass(panel, USER_COMMENT_FILTER_HIDDEN_CLASS, false);
      });
      return;
    }

    const groupPanels = getGroupPanels();
    for (const groupPanel of groupPanels) {
      const childPanels = getGroupChildPanels(groupPanel);

      for (const childPanel of childPanels) {
        const shouldShow = shouldShowAlertByUserCommentFilter(childPanel, groupPanel);
        setExtensionClass(childPanel, USER_COMMENT_FILTER_HIDDEN_CLASS, !shouldShow);
      }

      const hasVisibleChild = childPanels.some((childPanel) => {
        return !childPanel.classList.contains(USER_COMMENT_FILTER_HIDDEN_CLASS);
      });
      const shouldShowGroup = childPanels.length ? hasVisibleChild : !resolveGroupHasUserComment(groupPanel);
      setExtensionClass(groupPanel, USER_COMMENT_FILTER_HIDDEN_CLASS, !shouldShowGroup);
    }
  }

  function scheduleRefresh(options = {}) {
    if (refreshTimer) clearTimeout(refreshTimer);

    refreshTimer = setTimeout(() => {
      refreshTimer = null;

      // Быстрая локальная перерисовка по текущим картам индексов,
      // но без удаления значков, если DOM ещё не устаканился.
      if (isDashboardEnhancementsPage() && !snapshotState.alertDataIndexReady) {
        restoreAlertMarkerCacheFromSession();
      }
      runDomRefreshPass({
        preserveExistingOnNone: true,
        skipSingleAlertAge: options.skipSingleAlertAge === true
      });
    }, 120);
  }

  function scheduleAlertsDataRefresh() {
    if (refreshCoordinatorApi?.requestRefresh) {
      refreshCoordinatorApi.requestRefresh('dom-mutation');
      return;
    }
    if (dataRefreshDebounceTimer) clearTimeout(dataRefreshDebounceTimer);

    dataRefreshDebounceTimer = setTimeout(() => {
      dataRefreshDebounceTimer = null;
      refreshAlertsData();
    }, DATA_REFRESH_DEBOUNCE_MS);
  }

  function getChromeStorageLastError() {
    return globalThis.chrome?.runtime?.lastError || null;
  }

  function clearToolbarStatusTimer() {
    return toolbarStatusApi?.clearToolbarStatusTimer?.(...arguments);
  }

  function updateToolbarStatus() {
    return toolbarStatusApi?.updateToolbarStatus?.(...arguments);
  }

  function clearToolbarStatus(source) {
    return toolbarStatusApi?.clearToolbarStatus?.(...arguments);
  }

  function setToolbarStatus(source, message, level = 'info', options = {}) {
    return toolbarStatusApi?.setToolbarStatus?.(...arguments);
  }

  function updateNewAlertNotice() {
    return toolbarApi?.updateNewAlertNotice?.(...arguments);
  }

  function ensureNewAlertNotice() {
    return toolbarApi?.ensureNewAlertNotice?.(...arguments);
  }

  function getChromeLocalStorage() {
    return globalThis.chrome?.storage?.local || null;
  }

  function saveToLocalStorage(values, context) {
    const storage = getChromeLocalStorage();
    if (!storage) {
      setToolbarStatus('storage-read', 'Storage unavailable; using in-memory settings', 'warn', {
        sticky: true,
        title: 'chrome.storage.local is unavailable, so settings will not persist after reload'
      });
      return;
    }

    try {
      storage.set(values, () => {
        const err = getChromeStorageLastError();
        if (!err) {
          clearToolbarStatus('storage-write');
          return;
        }
        console.warn(`[Bosun plugin] Failed to save ${context}:`, err.message || err);
        reportDiagnostics('storage-save-failed', `${context}: ${err.message || err}`);
        setToolbarStatus('storage-write', 'Settings were not saved', 'warn', {
          title: `${context}: ${err.message || err}`,
          sticky: true
        });
      });
    } catch (err) {
      console.warn(`[Bosun plugin] Failed to save ${context}:`, err);
      reportDiagnostics('storage-save-failed', `${context}: ${err?.message || 'unknown-error'}`);
      setToolbarStatus('storage-write', 'Settings were not saved', 'warn', {
        title: `${context}: ${err?.message || 'unknown-error'}`,
        sticky: true
      });
    }
  }

  function saveState() {
    if (settingsStore?.update) {
      persistSettingsUpdate({ 'preferences.showSilenced': showSilenced }, STORAGE_KEY);
      return;
    }
    saveToLocalStorage({ [STORAGE_KEY]: showSilenced }, STORAGE_KEY);
  }

  function normalizeAutoRefreshIdleSeconds(value) {
    if (sharedUtils?.normalizeAutoRefreshIdleSeconds) {
      return sharedUtils.normalizeAutoRefreshIdleSeconds(value, {
        min: AUTO_REFRESH_MIN_IDLE_SECONDS,
        max: AUTO_REFRESH_MAX_IDLE_SECONDS,
        fallback: AUTO_REFRESH_DEFAULT_IDLE_SECONDS
      });
    }
    const numericValue = Number(value);
    if (!Number.isFinite(numericValue)) return AUTO_REFRESH_DEFAULT_IDLE_SECONDS;
    return Math.min(
      AUTO_REFRESH_MAX_IDLE_SECONDS,
      Math.max(AUTO_REFRESH_MIN_IDLE_SECONDS, Math.round(numericValue))
    );
  }

  function uniqueNodes(nodes) {
    if (sharedUtils?.uniqueNodes) {
      return sharedUtils.uniqueNodes(nodes);
    }
    const seen = new Set();
    const result = [];
    for (const node of nodes) {
      if (!node || seen.has(node)) continue;
      seen.add(node);
      result.push(node);
    }
    return result;
  }

  function saveAutoRefreshState() {
    if (settingsStore?.update) {
      persistSettingsUpdate({
        'preferences.autoRefreshEnabled': autoRefreshEnabled,
        'preferences.autoRefreshIdleSeconds': autoRefreshIdleSeconds
      }, 'auto-refresh');
      return;
    }
    saveToLocalStorage({
      [AUTO_REFRESH_ENABLED_KEY]: autoRefreshEnabled,
      [AUTO_REFRESH_IDLE_SECONDS_KEY]: autoRefreshIdleSeconds
    }, 'auto-refresh');
  }

  function saveUserCommentFilterState() {
    if (settingsStore?.update) {
      persistSettingsUpdate(
        { 'preferences.noCommentFilterActive': userCommentFilterEnabled },
        USER_COMMENT_FILTER_ENABLED_KEY
      );
      return;
    }
    saveToLocalStorage({ [USER_COMMENT_FILTER_ENABLED_KEY]: userCommentFilterEnabled }, USER_COMMENT_FILTER_ENABLED_KEY);
  }

  function saveAcknowledgedCollapseState() {
    if (settingsStore?.update) {
      persistSettingsUpdate(
        { 'preferences.acknowledgedCollapsed': acknowledgedCollapseEnabled },
        ACKNOWLEDGED_COLLAPSE_ENABLED_KEY
      );
      return;
    }
    saveToLocalStorage({ [ACKNOWLEDGED_COLLAPSE_ENABLED_KEY]: acknowledgedCollapseEnabled }, ACKNOWLEDGED_COLLAPSE_ENABLED_KEY);
  }

  function saveSoundAlertsState() {
    if (settingsStore?.update) {
      persistSettingsUpdate({ 'preferences.soundEnabled': soundAlertsEnabled }, SOUND_ALERTS_ENABLED_KEY);
      return;
    }
    saveToLocalStorage({ [SOUND_ALERTS_ENABLED_KEY]: soundAlertsEnabled }, SOUND_ALERTS_ENABLED_KEY);
  }


  function saveDiagnosticsState() {
    if (settingsStore?.update) {
      persistSettingsUpdate({ 'internal.diagnosticsEnabled': diagnosticsEnabled }, DIAGNOSTICS_ENABLED_KEY);
      return;
    }
    saveToLocalStorage({ [DIAGNOSTICS_ENABLED_KEY]: diagnosticsEnabled }, DIAGNOSTICS_ENABLED_KEY);
  }

  function persistSettingsUpdate(values, context) {
    settingsStore.update(values).then(() => {
      clearToolbarStatus('storage-write');
    }).catch((error) => {
      const persisted = settingsStore.getSnapshot?.();
      if (persisted) {
        applySettingsSnapshot(persisted, {
          previous: settingsSnapshot,
          changedPaths: Object.keys(values),
          initial: false
        });
      }
      handleSettingsWriteError(context, error);
    });
  }

  function handleSettingsWriteError(context, error) {
    console.warn(`[Bosun plugin] Failed to save ${context}:`, error);
    setToolbarStatus('storage-write', 'Settings were not saved', 'warn', {
      title: `${context}: ${error?.message || error || 'unknown-error'}`,
      sticky: true
    });
  }

  function resetNeedAckSoundBaseline() {
    needAckBaselineApi?.reset?.();
  }

  function restoreNeedAckSoundBaselineFromSession() {
    needAckBaselineApi?.restoreFromSession?.();
  }

  function getAlertMarkerCacheMaps() {
    return snapshotStateApi.getAlertMarkerCacheMaps(snapshotState);
  }

  function serializeAlertMarkerMap(map) {
    return alertMarkerCacheApi.serializeAlertMarkerMap(map);
  }

  function flushAlertMarkerCacheToSession() {
    return alertMarkerCacheApi.flushAlertMarkerCacheToSession();
  }

  function persistAlertMarkerCacheToSession() {
    return alertMarkerCacheApi.persistAlertMarkerCacheToSession();
  }

  function restoreAlertMarkerCacheFromSession() {
    return alertMarkerCacheApi.restoreAlertMarkerCacheFromSession();
  }

  function restoreDiagnosticsLogFromStorage() {
    diagnosticsApi?.restoreLogFromStorage?.();
  }

  function setDiagnosticsModalOpen(isOpen) {
    diagnosticsApi?.setModalOpen?.(isOpen);
  }

  function reportDiagnostics(eventName, details = '') {
    diagnosticsApi?.report?.(eventName, details);
  }

  function clearOwnedElements(selector) {
    document.querySelectorAll(selector).forEach((element) => {
      if (element.dataset?.flashTimer) clearTimeout(Number(element.dataset.flashTimer));
      element.remove();
    });
  }

  function clearOwnedClass(className) {
    document.querySelectorAll(`.${className}`).forEach((element) => {
      setExtensionClass(element, className, false);
    });
  }

  function applyFeatureLifecycle(name, enabled, initial) {
    if (name === 'lastActionEnhancements') return;
    if (name === 'noCommentFilter') {
      clearOwnedClass(USER_COMMENT_FILTER_HIDDEN_CLASS);
      clearOwnedElements('.bosun-user-comment-filter-wrap');
      return;
    }
    if (name === 'acknowledgedCollapse') {
      applyAcknowledgedCollapse();
      return;
    }

    if (!enabled) {
      if (name === 'singleAlertAge') singleAlertAgeApi?.clear?.();
      if (name === 'checkboxImprovements') {
        document.body?.classList?.add(CHECKBOX_IMPROVEMENTS_DISABLED_BODY_CLASS);
        pageUtils?.clearDashboardGroupCheckboxHitAreaGuards?.();
      }
      if (name === 'copyButtons') {
        clearOwnedElements(`.${COPY_BUTTON_CLASS}, .${COPY_ALL_BUTTON_CLASS}`);
      }
      if (name === 'silencedFilter') {
        clearOwnedClass(HIDDEN_CLASS);
        clearOwnedElements(`.${SILENCED_BADGE_CLASS}, #${TOGGLE_ID}`);
        hiddenCount = 0;
      }
      if (name === 'soundNotifications') {
        soundApi?.destroy?.();
        clearOwnedElements('.bosun-sound-alerts-wrap');
      }
      if (name === 'visualNewAlertNotifications') {
        visualTrackerLifecycleGeneration += 1;
        newAlertTrackerApi?.destroy?.();
        clearOwnedElements(`#${NEW_ALERT_NOTICE_ID}, #${NEW_ALERT_NOTICE_ID}-data-status`);
      }
      if (name === 'autoRefresh') {
        activityApi?.destroy?.();
        clearOwnedElements('.bosun-auto-refresh-group');
      }
      if (name === 'actionTemplates') actionTemplatesApi?.destroy?.();
      if (name === 'grafanaIntegration') {
        ruleGraphLifecycleGeneration += 1;
        ruleGraphResolver?.stop?.();
        clearOwnedElements(`.${GRAFANA_QUERY_BUTTON_CLASS}`);
        grafanaHandoffApi?.destroy?.();
      }
      return;
    }

    if (name === 'checkboxImprovements') {
      document.body?.classList?.remove(CHECKBOX_IMPROVEMENTS_DISABLED_BODY_CLASS);
      pageUtils?.ensureDashboardGroupCheckboxHitAreaGuards?.();
    }
    if (name === 'singleAlertAge') singleAlertAgeApi?.refresh?.();
    if (name === 'soundNotifications' && soundAlertsEnabled) {
      soundApi?.installAudioUnlockTracking?.();
      soundApi?.ensureAudioObjects?.();
    }
    if (name === 'visualNewAlertNotifications') {
      const generation = ++visualTrackerLifecycleGeneration;
      Promise.resolve(newAlertTrackerApi?.start?.()).then(() => {
        if (
          generation !== visualTrackerLifecycleGeneration ||
          !isFeatureEnabled('visualNewAlertNotifications') ||
          !canReconcileAlertTracker(snapshotState.latestAlertsPayload)
        ) return;
        const payload = snapshotState.latestAlertsPayload;
        return newAlertTrackerApi?.reconcile?.(payload, () => canReconcileAlertTracker(payload));
      }).catch((error) => {
        reportDiagnostics('new-alert-tracker-start-failed', error?.message || 'unknown-error');
      });
      ensureNewAlertNotice();
    }
    if (name === 'autoRefresh') {
      installUserActivityTracking();
      startAutoRefreshLoop();
    }
    if (name === 'actionTemplates') actionTemplatesApi?.refresh?.();
    if (name === 'grafanaIntegration' && snapshotState.latestAlertsPayload) {
      rebuildGrafanaQueryIndex(snapshotState.latestAlertsPayload);
      ensureGrafanaQueryButtons();
      refreshRuleGraphDefinitions(snapshotState.latestAlertsPayload);
    }
    if (!initial) {
      scheduleTopBarMount();
      scheduleRefresh({ skipSingleAlertAge: name !== 'singleAlertAge' });
    }
  }

  function applySettingsSnapshot(next, options = {}) {
    if (!next || typeof next !== 'object') return;
    const previous = options.previous || settingsSnapshot;
    const initial = options.initial === true;
    const changedPaths = Array.isArray(options.changedPaths) ? options.changedPaths : [];
    settingsSnapshot = next;

    showSilenced = next.preferences?.showSilenced === true;
    autoRefreshEnabled = next.preferences?.autoRefreshEnabled !== false;
    autoRefreshIdleSeconds = normalizeAutoRefreshIdleSeconds(next.preferences?.autoRefreshIdleSeconds);
    userCommentFilterEnabled = next.preferences?.noCommentFilterActive === true;
    acknowledgedCollapseEnabled = next.preferences?.acknowledgedCollapsed === true;
    soundAlertsEnabled = next.preferences?.soundEnabled !== false;
    diagnosticsEnabled = DIAGNOSTICS_TOOLBAR_UI_ENABLED && next.internal?.diagnosticsEnabled === true;

    const featureNames = Object.keys(next.features || {});
    for (const name of featureNames) {
      const changed = initial || changedPaths.includes(`features.${name}`) ||
        previous?.features?.[name] !== next.features[name];
      if (changed) applyFeatureLifecycle(name, next.features[name] !== false, initial);
    }

    if (initial || changedPaths.includes('preferences.showSilenced')) {
      if (isFeatureEnabled('silencedFilter')) applyVisibility();
    }
    if (initial || changedPaths.includes('preferences.noCommentFilterActive')) {
      if (isFeatureEnabled('noCommentFilter')) applyUserCommentFilter();
      updateUserCommentFilterControl();
    }
    if (initial || changedPaths.includes('preferences.acknowledgedCollapsed')) {
      if (isFeatureEnabled('acknowledgedCollapse')) applyAcknowledgedCollapse();
      updateAcknowledgedCollapseControl();
    }
    if (initial || changedPaths.includes('preferences.soundEnabled')) {
      if (isFeatureEnabled('soundNotifications')) {
        if (soundAlertsEnabled) {
          soundApi?.installAudioUnlockTracking?.();
          soundApi?.ensureAudioObjects?.();
        } else {
          soundApi?.destroy?.();
        }
      }
      updateSoundAlertsControl();
    }
    if (
      initial ||
      changedPaths.includes('preferences.autoRefreshEnabled') ||
      changedPaths.includes('preferences.autoRefreshIdleSeconds')
    ) {
      if (autoRefreshEnabled) clearAutoRefreshReEnableTimer();
      else if (isFeatureEnabled('autoRefresh')) scheduleAutoRefreshReEnable();
      updateAutoRefreshControls();
    }
    if (initial || changedPaths.includes('internal.diagnosticsEnabled')) updateDiagnosticsControl();
    if (initial || [
      'features.priorityAlerts',
      'priorityRules.exactAlertNames'
    ].some((path) => changedPaths.includes(path))) {
      if (snapshotState.latestAlertsPayload) rebuildAlertDataIndex(snapshotState.latestAlertsPayload, { skipGrafanaQueryIndex: true });
      applyPriorityMarkers();
    }
    if (changedPaths.includes('preferences.priorityRuleAction')) ensurePriorityActions();
    if (initial) {
      markerSettingsReady = true;
      applyPrimeMarkerPresentation();
    }
  }

  function loadState(callback) {
    return settingsCompatibility.loadState(callback);
  }

  function installStorageChangeTracking() {
    return settingsCompatibility.installStorageChangeTracking();
  }

  function updateToggleText() {
    return toolbarApi?.updateToggleText?.(...arguments);
  }

  function handleToggleClick(e) {
    return toolbarApi?.handleToggleClick?.(...arguments);
  }

  function markUserActivity() {
    if (activityApi?.markUserActivity) {
      activityApi.markUserActivity();
      return;
    }
    lastUserActivityTs = Date.now();
    updateAutoRefreshCountdown();
  }

  function setToolbarToggleButtonState(button, enabled, options = {}) {
    return toolbarApi?.setToolbarToggleButtonState?.(...arguments);
  }

  function getAutoRefreshButtonLabel() {
    return toolbarApi?.getAutoRefreshButtonLabel?.(...arguments);
  }

  function getAutoRefreshRemainingSeconds() {
    return toolbarApi?.getAutoRefreshRemainingSeconds?.(...arguments);
  }

  function updateAutoRefreshCountdown() {
    return toolbarApi?.updateAutoRefreshCountdown?.(...arguments);
  }

  function updateAutoRefreshControls() {
    return toolbarApi?.updateAutoRefreshControls?.(...arguments);
  }

  function clearAutoRefreshReEnableTimer() {
    activityApi?.clearAutoRefreshReEnableTimer?.();
  }

  function scheduleAutoRefreshReEnable() {
    activityApi?.scheduleAutoRefreshReEnable?.();
  }

  function handleAutoRefreshToggleChange(e) {
    return toolbarApi?.handleAutoRefreshToggleChange?.(...arguments);
  }

  function handleAutoRefreshIdleChange(e) {
    return toolbarApi?.handleAutoRefreshIdleChange?.(...arguments);
  }

  function handleAutoRefreshIdleInput(e) {
    return toolbarApi?.handleAutoRefreshIdleInput?.(...arguments);
  }

  function handleAutoRefreshIdleKeydown(e) {
    return toolbarApi?.handleAutoRefreshIdleKeydown?.(...arguments);
  }

  function handleAutoRefreshCountdownClick() {
    return toolbarApi?.handleAutoRefreshCountdownClick?.(...arguments);
  }

  function updateSoundAlertsControl() {
    return toolbarApi?.updateSoundAlertsControl?.(...arguments);
  }




  function updateUserCommentFilterControl() {
    return toolbarApi?.updateUserCommentFilterControl?.(...arguments);
  }

  function updateAcknowledgedCollapseControl() {
    return toolbarApi?.updateAcknowledgedCollapseControl?.(...arguments);
  }

  function updateDiagnosticsControl() {
    return toolbarApi?.updateDiagnosticsControl?.(...arguments);
  }

  function handleSoundAlertsToggle(e) {
    return toolbarApi?.handleSoundAlertsToggle?.(...arguments);
  }


  function handleUserCommentFilterToggle(e) {
    return toolbarApi?.handleUserCommentFilterToggle?.(...arguments);
  }

  function handleAcknowledgedCollapseToggle(e) {
    return toolbarApi?.handleAcknowledgedCollapseToggle?.(...arguments);
  }

  function handleDiagnosticsToggle(e) {
    return toolbarApi?.handleDiagnosticsToggle?.(...arguments);
  }

  function handleDiagnosticsOpenClick(e) {
    return toolbarApi?.handleDiagnosticsOpenClick?.(...arguments);
  }

  function ensureDiagnosticsModal() {
    return toolbarApi?.ensureDiagnosticsModal?.(...arguments);
  }

  function ensureSoundAlertsControls(actions) {
    return toolbarApi?.ensureSoundAlertsControls?.(...arguments);
  }



  function ensureUserCommentFilterControls(actions) {
    return toolbarApi?.ensureUserCommentFilterControls?.(...arguments);
  }

  function getAcknowledgedControlsMount() {
    return toolbarApi?.getAcknowledgedControlsMount?.(...arguments);
  }

  function ensureAcknowledgedCollapseControls() {
    return toolbarApi?.ensureAcknowledgedCollapseControls?.(...arguments);
  }

  function ensureDiagnosticsControls(actions) {
    return toolbarApi?.ensureDiagnosticsControls?.(...arguments);
  }

  function ensureAutoRefreshControls(actions) {
    return toolbarApi?.ensureAutoRefreshControls?.(...arguments);
  }

  function ensureToolbarStatusIndicator(actions) {
    return toolbarStatusApi?.ensureToolbarStatusIndicator?.(...arguments);
  }

  function startAutoRefreshLoop() {
    if (!isFeatureEnabled('autoRefresh')) return;
    if (activityApi?.startAutoRefreshLoop) {
      activityApi.startAutoRefreshLoop(updateAutoRefreshCountdown);
      return;
    }
    console.warn('[Bosun plugin] Activity module unavailable; auto-refresh is disabled.');
  }

  function installUserActivityTracking() {
    if (!isFeatureEnabled('autoRefresh')) return;
    if (activityApi?.installUserActivityTracking) {
      activityApi.installUserActivityTracking();
      return;
    }
    console.warn('[Bosun plugin] Activity module unavailable; activity tracking is disabled.');
  }

  function findMainContentAnchor() {
    return toolbarApi?.findMainContentAnchor?.(...arguments);
  }

  function disconnectTopBarMountObserver() {
    return toolbarApi?.disconnectTopBarMountObserver?.(...arguments);
  }

  function scheduleTopBarMount() {
    return toolbarApi?.scheduleTopBarMount?.(...arguments);
  }

  function ensureTopBarExists() {
    return toolbarApi?.ensureTopBarExists?.(...arguments);
  }

  function getTopBarActionsContainer() {
    return toolbarApi?.getTopBarActionsContainer?.(...arguments);
  }

  function ensureToolbarUtilityGroup(actions) {
    return toolbarApi?.ensureToolbarUtilityGroup?.(...arguments);
  }

  function ensureToggleExists() {
    return toolbarApi?.ensureToggleExists?.(...arguments);
  }

  function getNeedsAckRoot() {
    return document.querySelector('[ts-ack-group="schedule.Groups.NeedAck"]');
  }

  function getGroupPanels(root = getNeedsAckRoot()) {
    if (!root) return [];

    return Array.from(root.querySelectorAll('.panel-group > .panel')).filter((panel) => {
      const heading = getPanelHeading(panel);
      return !!heading?.querySelector('[ng-bind="group.Subject"]');
    });
  }

  function getChildAlertPanels(root = getNeedsAckRoot()) {
    if (!root) return [];

    const byHeading = Array.from(root.querySelectorAll('.panel-heading[ng-click="toggle()"]'))
      .filter((heading) => {
        return !!(
          heading.querySelector('[ts-since="child.Ago"]') ||
          heading.querySelector('[ng-bind="child.Subject || child.AlertKey"]')
        );
      })
      .map((heading) => heading.closest('.panel'));

    const byRepeat = Array.from(root.querySelectorAll('[ng-repeat="child in group.Children"]'))
      .map((node) => node.closest('.panel') || node);

    return uniqueNodes([...byHeading, ...byRepeat]).filter(Boolean);
  }

  function getChildHeading(panel) {
    return panel?.querySelector(':scope > .panel-heading') || panel?.querySelector('.panel-heading') || null;
  }

  function getPanelIdFromHeading(heading) {
    const idNode = heading?.querySelector('span[ng-show="state.Id"]');
    if (!idNode) return null;
    const match = idNode.textContent.match(/#(\d+)/);
    return match ? match[1] : null;
  }

  function getPanelSubjectFromHeading(heading) {
    const subjectNode = heading?.querySelector('[ng-bind="child.Subject || child.AlertKey"]');
    if (subjectNode?.textContent?.trim()) return subjectNode.textContent.trim();

    const idNode = heading?.querySelector('span[ng-show="state.Id"]');
    let text = heading?.querySelector('.panel-title')?.textContent || heading?.textContent || '';

    if (idNode?.textContent) text = text.replace(idNode.textContent, '');

    const ageNode = heading?.querySelector('[ts-since="child.Ago"], .pull-right[ts-since]');
    if (ageNode?.textContent) text = text.replace(ageNode.textContent, '');

    return text.replace(/\s+/g, ' ').trim() || null;
  }

  function getGroupSubjectFromPanel(groupPanel) {
    const subjectNode = getPanelHeading(groupPanel)?.querySelector('[ng-bind="group.Subject"]');
    return subjectNode?.textContent?.replace(/\s+/g, ' ').trim() || null;
  }

  function buildChildMarkerKey(id, groupSubject, childSubject, ago) {
    const normalizedId = id != null && String(id).trim() ? String(id).trim() : '';
    if (normalizedId) return `id:${normalizedId}`;

    const g = typeof groupSubject === 'string' ? groupSubject.trim() : '';
    const c = typeof childSubject === 'string' ? childSubject.trim() : '';
    const a = typeof ago === 'string' ? ago.trim() : '';

    if (g && c && a) return `g:${g}|c:${c}|ago:${a}`;
    if (g && c) return `g:${g}|c:${c}`;
    if (c && a) return `c:${c}|ago:${a}`;
    if (c) return `c:${c}`;
    if (g) return `g:${g}`;
    return null;
  }

  function getPanelAgoFromHeading(heading) {
    const ageNode = heading?.querySelector('[ts-since="child.Ago"], .pull-right[ts-since]');
    return ageNode?.textContent?.replace(/\s+/g, ' ').trim() || null;
  }

  function hasStrongChildMarkerIdentity(id, childSubject) {
    if (id != null && String(id).trim()) return true;
    return typeof childSubject === 'string' && Boolean(childSubject.trim());
  }

  function hasStrongChildMarkerIdentityFromData(child) {
    const childSubject = (typeof child?.Subject === 'string' && child.Subject.trim())
      ? child.Subject
      : (typeof child?.AlertKey === 'string' ? child.AlertKey : '');
    return hasStrongChildMarkerIdentity(child?.State?.Id, childSubject);
  }

  function hasStrongChildMarkerIdentityFromHeading(heading) {
    return hasStrongChildMarkerIdentity(
      getPanelIdFromHeading(heading),
      getPanelSubjectFromHeading(heading)
    );
  }

  function hasStrongGroupMarkerIdentityFromDom(groupPanel) {
    return getGroupChildPanels(groupPanel).some((childPanel) => (
      hasStrongChildMarkerIdentityFromHeading(getChildHeading(childPanel))
    ));
  }

  function buildChildMarkerKeyFromData(child, group) {
    return buildChildMarkerKey(
      child?.State?.Id,
      typeof group?.Subject === 'string' ? group.Subject : '',
      (typeof child?.Subject === 'string' && child.Subject.trim())
        ? child.Subject
        : (typeof child?.AlertKey === 'string' ? child.AlertKey : ''),
      typeof child?.Ago === 'string' ? child.Ago : ''
    );
  }

  function buildChildMarkerKeyFromHeading(heading, groupPanel) {
    if (!heading) return null;
    const panelId = getPanelIdFromHeading(heading);
    const groupSubject = getGroupSubjectFromPanel(groupPanel);
    const subject = getPanelSubjectFromHeading(heading);
    const ago = getPanelAgoFromHeading(heading);
    return buildChildMarkerKey(panelId, groupSubject, subject, ago);
  }

  function getGroupChildPanels(groupPanel) {
    if (!groupPanel) return [];
    return Array.from(groupPanel.querySelectorAll('[ng-repeat="child in group.Children"]'))
      .map((node) => node.closest('.panel') || node)
      .filter(Boolean);
  }

  function buildGroupMarkerKey(groupSubject, childKeys) {
    const g = typeof groupSubject === 'string' ? groupSubject.trim() : '';
    const normalizedChildKeys = Array.isArray(childKeys)
      ? childKeys.filter((key) => typeof key === 'string' && key)
      : [];

    if (g && normalizedChildKeys.length) {
      return `group:${g}|children:${normalizedChildKeys.slice().sort().join(',')}`;
    }
    if (g) return `group:${g}`;
    if (normalizedChildKeys.length) return `children:${normalizedChildKeys.slice().sort().join(',')}`;
    return null;
  }

  function buildGroupMarkerKeyFromData(group) {
    const groupSubject = typeof group?.Subject === 'string' ? group.Subject : '';
    const children = sharedUtils?.normalizeNeedAckChildren
      ? sharedUtils.normalizeNeedAckChildren(group?.Children)
      : (Array.isArray(group?.Children) ? group.Children : (group?.Children ? [group.Children] : []));
    const childKeys = children
      .map((child) => buildChildMarkerKeyFromData(child, group))
      .filter((key) => typeof key === 'string' && key);
    return buildGroupMarkerKey(groupSubject, childKeys);
  }

  function getAlertGroupsFromPayload(payload) {
    const groups = payload?.Groups;
    if (!groups || typeof groups !== 'object') return [];

    const result = [];
    Object.keys(groups).forEach((name) => {
      const list = groups[name];
      if (Array.isArray(list)) result.push(...list);
    });
    return result;
  }

  function getExactAlertName(child) {
    const candidates = [child?.Alert, child?.State?.Alert]
      .filter((value) => typeof value === 'string' && value.trim())
      .map((value) => value.trim());
    const unique = Array.from(new Set(candidates));
    return unique.length === 1 ? unique[0] : '';
  }

  function getRuleGraphAlertNames(payload) {
    const names = new Set();
    for (const group of getAlertGroupsFromPayload(payload)) {
      const children = sharedUtils?.normalizeNeedAckChildren
        ? sharedUtils.normalizeNeedAckChildren(group?.Children)
        : (Array.isArray(group?.Children) ? group.Children : (group?.Children ? [group.Children] : []));
      for (const child of children) {
        const name = getExactAlertName(child);
        if (name) names.add(name);
      }
    }
    return Array.from(names);
  }

  function getRuleGraphRawQuery(child) {
    const expr = child?.State?.Expr || child?.Expr || '';
    if (!ruleGraphResolver) return extractPromrasQuery(expr);

    const sourceState = ruleGraphResolver.getSnapshot?.() || { available: false };
    const alertName = getExactAlertName(child);
    if (!alertName) return '';
    const resolution = alertName ? ruleGraphResolver.getResolution?.(alertName) : null;
    if (resolution?.ok && typeof resolution.query === 'string') {
      return resolution.query;
    }
    if (resolution && resolution.reason !== 'no_usage_graph') return '';
    if (sourceState.available && !resolution) return '';
    const fallbackAllowed = resolution?.reason === 'no_usage_graph' ||
      sourceState.reason === 'config_unavailable' ||
      sourceState.reason === 'hash_unavailable';
    return fallbackAllowed ? extractPromrasQuery(expr) : '';
  }

  function reportRuleGraphRejections(alertNames) {
    const allowedReasons = new Set([
      'no_usage_graph',
      'multi_query_graph',
      'computed_graph',
      ...['prom', 'promrate'].flatMap((name) => ['', 'arity', 'arguments', 'metric', 'grouping',
        'aggregation', 'matchers', 'duration', 'query'].map((detail) => `legacy_${name}${detail ? '_' + detail : ''}`)),
      'unresolved_variable',
      'cyclic_variable',
      'invalid_promras',
      'invalid_rule_source'
    ]);
    const counts = new Map();
    for (const alertName of alertNames) {
      const resolution = ruleGraphResolver?.getResolution?.(alertName);
      const reason = resolution?.ok ? '' : resolution?.reason;
      if (!allowedReasons.has(reason)) continue;
      counts.set(reason, (counts.get(reason) || 0) + 1);
    }
    if (counts.size) {
      const summary = Array.from(counts.entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([reason, count]) => `${reason}=${count}`)
        .join(',');
      reportDiagnostics('grafana-rule-graph-rejected', summary);
    }
  }

  function handleRuleGraphInvalidation() {
    if (
      !snapshotState.latestAlertsPayload ||
      !isDashboardEnhancementsPage() ||
      !isFeatureEnabled('grafanaIntegration')
    ) return;
    rebuildGrafanaQueryIndex(snapshotState.latestAlertsPayload);
    ensureGrafanaQueryButtons();
  }

  function refreshRuleGraphDefinitions(payload) {
    if (
      !ruleGraphResolver?.refresh ||
      !isFeatureEnabled('grafanaIntegration') ||
      !isDashboardEnhancementsPage()
    ) return;
    const names = getRuleGraphAlertNames(payload);
    if (!names.length) return;
    const generation = ++ruleGraphLifecycleGeneration;
    ruleGraphResolver.refresh(names).then((sourceState) => {
      if (
        generation !== ruleGraphLifecycleGeneration ||
        !snapshotState.latestAlertsPayload ||
        !isDashboardEnhancementsPage() ||
        !isFeatureEnabled('grafanaIntegration')
      ) return;
      rebuildGrafanaQueryIndex(snapshotState.latestAlertsPayload);
      ensureGrafanaQueryButtons();
      if (sourceState?.available) reportRuleGraphRejections(names);
      if (!sourceState?.available) {
        reportDiagnostics('grafana-rule-source-unavailable', sourceState?.reason || 'config_unavailable');
      }
    }).catch(() => {
      if (generation !== ruleGraphLifecycleGeneration) return;
      rebuildGrafanaQueryIndex(snapshotState.latestAlertsPayload);
      ensureGrafanaQueryButtons();
      reportDiagnostics('grafana-rule-source-unavailable', 'config_unavailable');
    });
  }

  function rebuildGrafanaQueryIndex(payload) {
    grafanaQueryById.clear();
    ambiguousGrafanaIds.clear();
    const entries = [];
    const idCounts = new Map();
    const rejectedTransforms = new Map();

    for (const group of getAlertGroupsFromPayload(payload)) {
      const children = sharedUtils?.normalizeNeedAckChildren
        ? sharedUtils.normalizeNeedAckChildren(group?.Children)
        : (Array.isArray(group?.Children) ? group.Children : (group?.Children ? [group.Children] : []));

      for (const child of children) {
        const rawQuery = getRuleGraphRawQuery(child);
        const rawTags = child?.State?.Tags || child?.Tags || '';
        const alertKey = child?.State?.AlertKey || child?.AlertKey || '';
        const conflictingKeys = child?.State?.AlertKey && child?.AlertKey && child.State.AlertKey !== child.AlertKey;
        const transformed = !conflictingKeys && rawQuery && promqlApi?.transformAlertQuery?.(rawQuery, rawTags, alertKey);
        const query = transformed
          ? (transformed.ok ? transformed.query : '')
          : conflictingKeys ? '' : applyAlertTagsToPromQuery(rawQuery, rawTags, alertKey);
        // В диагностику попадают только ограниченные коды причин и счётчики, без данных экземпляров.
        if (transformed && !transformed.ok && /^[a-z_]{1,64}$/.test(transformed.reason || '')) {
          rejectedTransforms.set(transformed.reason, (rejectedTransforms.get(transformed.reason) || 0) + 1);
        }
        const idText = String(child?.State?.Id ?? '');
        const childId = /^[1-9]\d{0,15}$/.test(idText) && Number.isSafeInteger(Number(idText)) ? idText : null;
        entries.push({
          childId,
          query,
          alertKey,
          start: typeof child?.State?.Start === 'string' ? child.State.Start : ''
        });
        if (childId) idCounts.set(childId, (idCounts.get(childId) || 0) + 1);
      }
    }

    for (const entry of entries) {
      if (!entry.childId) continue;
      if (idCounts.get(entry.childId) > 1) {
        ambiguousGrafanaIds.add(entry.childId);
        continue;
      }
      if (!entry.query) continue;
      grafanaQueryById.set(entry.childId, {
        id: entry.childId, query: entry.query, alertKey: entry.alertKey, start: entry.start
      });
    }
    if (rejectedTransforms.size) {
      reportDiagnostics('grafana-query-transform-rejected', Array.from(rejectedTransforms)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([reason, count]) => `${reason}=${count}`).join(','));
    }
  }

  function buildGroupMarkerKeyFromDom(groupPanel) {
    const groupSubject = getGroupSubjectFromPanel(groupPanel) || '';
    const childKeys = getGroupChildPanels(groupPanel)
      .map((childPanel) => buildChildMarkerKeyFromHeading(getChildHeading(childPanel), groupPanel))
      .filter((key) => typeof key === 'string' && key);
    return buildGroupMarkerKey(groupSubject, childKeys);
  }

  function findParentGroupPanelForChild(childPanel) {
    if (!childPanel) return null;

    let ancestor = childPanel.parentElement;
    while (ancestor) {
      if (
        ancestor.classList?.contains('panel') &&
        getPanelHeading(ancestor)?.querySelector('[ng-bind="group.Subject"]')
      ) {
        return ancestor;
      }
      ancestor = ancestor.parentElement;
    }
    return null;
  }

  function rebuildAlertDataIndex(payload, options = {}) {
    const result = snapshotIndexApi.rebuildAlertDataIndex(payload, options, {
      snapshotState, priorityApi, alertsDataApi, groupIdentityApi, needAckSeverityApi, sharedUtils, alertNoteStateApi,
      requireNoteState: true,
      noteResponseComplete: alertPayloadReceiptTimes.has(payload),
      buildChildMarkerKeyFromData, buildGroupMarkerKeyFromData, hasStrongChildMarkerIdentityFromData,
      isFeatureEnabled, getSettingsSnapshot: () => settingsSnapshot, rebuildGrafanaQueryIndex, Map, Set
    });
    alertMarkersFromCache = false;
    return result;
  }

  function updateNoteMarkerFreshness(icon, label) {
    const readError = alertNoteStateApi?.getReadStatus() === 'error';
    const view = getAlertNoteSnapshot();
    const unverified = alertMarkersFromCache || readError || !view || view.complete === false;
    const text = label + (alertMarkersFromCache ? ' — восстановлено из кеша, состояние не проверено'
      : readError ? ' — ошибка обновления, последнее известное состояние не проверено'
        : view?.freshness === 'stale' ? ' — устаревший ответ, состояние не проверено'
          : view?.freshness === 'partial' ? ' — данные неполные, состояние не проверено'
            : unverified ? ' — состояние не проверено' : '');
    if (icon.title !== text) icon.title = text;
    if (icon.getAttribute('aria-label') !== text) icon.setAttribute('aria-label', text);
    if (unverified) {
      if (icon.getAttribute('data-note-freshness') !== 'unverified') icon.setAttribute('data-note-freshness', 'unverified');
    } else if (icon.hasAttribute('data-note-freshness')) icon.removeAttribute('data-note-freshness');
  }

  function ensureStateIcon(title, type) {
    if (!title) return;

    const warnSelector = `.${OLD_NO_NOTE_ICON_CLASS}:not(.bosun-parent-marker)`;
    const noteSelector = `.${HAS_NOTE_ICON_CLASS}:not(.bosun-parent-marker)`;

    const warnIcon = title.querySelector(warnSelector);
    const noteIcon = title.querySelector(noteSelector);

    if (type === 'warning') {
      if (noteIcon) noteIcon.remove();
      if (!warnIcon) {
        const icon = document.createElement('span');
        icon.className = `fa fa-exclamation-triangle ${OLD_NO_NOTE_ICON_CLASS} ${NO_SELECT_CLASS}`;
        icon.title = OLD_NO_NOTE_MINUTES > 0
          ? `Старше ${OLD_NO_NOTE_MINUTES} мин. и без Note`
          : 'Нет активного Note';
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', icon.title);
        title.insertBefore(icon, title.firstChild);
      }
      updateNoteMarkerFreshness(title.querySelector(warnSelector), 'Требуется реакция или её наличие не подтверждено');
      return;
    }

    if (type === 'note') {
      if (warnIcon) warnIcon.remove();
      if (!noteIcon) {
        const icon = document.createElement('span');
        icon.className = `fa fa-comment ${HAS_NOTE_ICON_CLASS} ${NO_SELECT_CLASS}`;
        icon.title = 'Есть активный Note';
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', icon.title);
        title.insertBefore(icon, title.firstChild);
      }
      updateNoteMarkerFreshness(title.querySelector(noteSelector), 'Есть активный Note');
      return;
    }

    if (warnIcon) warnIcon.remove();
    if (noteIcon) noteIcon.remove();
  }

  function ensureChildStateIcon(panel, state) {
    const heading = getChildHeading(panel);
    const title = heading?.querySelector('.panel-title');
    ensureStateIcon(title, state === 'pending' ? 'note' : state);
    const icon = title?.querySelector(`.${HAS_NOTE_ICON_CLASS}`);
    if (icon && state === 'pending') {
      icon.dataset.noteReaction = 'pending';
      icon.dataset.noteFreshness = 'unverified';
      icon.title = 'Note отправлен; сохранение ещё не подтверждено';
      icon.setAttribute('aria-label', icon.title);
    } else if (icon) delete icon.dataset.noteReaction;
  }

  function ensureParentStateIcon(groupPanel, state) {
    const heading = getPanelHeading(groupPanel);
    const title = heading?.querySelector('.panel-title');
    if (!title) return;

    const warnSelector = `.${OLD_NO_NOTE_ICON_CLASS}.bosun-parent-marker`;
    const noteSelector = `.${HAS_NOTE_ICON_CLASS}.bosun-parent-marker`;

    const warnIcon = title.querySelector(warnSelector);
    const noteIcon = title.querySelector(noteSelector);

    if (state === 'warning' || state === 'unknown') {
      if (noteIcon) noteIcon.remove();
      const icon = warnIcon || document.createElement('span');
      const unknown = state === 'unknown';
      const classes = `fa ${unknown ? 'fa-question' : 'fa-exclamation-triangle'} ${OLD_NO_NOTE_ICON_CLASS} bosun-parent-marker ${NO_SELECT_CLASS}`;
      if (icon.className !== classes) icon.className = classes;
      if (!warnIcon) {
        icon.setAttribute('role', 'img');
        title.insertBefore(icon, title.firstChild);
      }
      if (unknown) {
        const label = 'Наличие активного Note в группе не проверено';
        if (icon.title !== label) icon.title = label;
        if (icon.getAttribute('aria-label') !== label) icon.setAttribute('aria-label', label);
        if (icon.dataset.noteFreshness !== 'unverified') icon.dataset.noteFreshness = 'unverified';
      } else {
        const label = 'Есть алерты без активного Note';
        if (icon.title !== label) icon.title = label;
        if (icon.getAttribute('aria-label') !== label) icon.setAttribute('aria-label', label);
        if (icon.hasAttribute('data-note-freshness')) icon.removeAttribute('data-note-freshness');
      }
      return;
    }

    if (state === 'note') {
      if (warnIcon) warnIcon.remove();
      if (!noteIcon) {
        const icon = document.createElement('span');
        icon.className = `fa fa-comment ${HAS_NOTE_ICON_CLASS} bosun-parent-marker ${NO_SELECT_CLASS}`;
        icon.title = 'Есть алерты с активным Note';
        icon.setAttribute('role', 'img');
        icon.setAttribute('aria-label', icon.title);
        title.insertBefore(icon, title.firstChild);
      }
      const confirmed = title.querySelector(noteSelector);
      if (confirmed.hasAttribute('data-note-freshness')) confirmed.removeAttribute('data-note-freshness');
      return;
    }

    if (warnIcon) warnIcon.remove();
    if (noteIcon) noteIcon.remove();
  }
  function resolveChildState(panel, parentGroupPanel = null) {
    if (!getChildHeading(panel)) return 'none';
    const state = resolveChildIndexedState(panel, parentGroupPanel);
    const id = getPanelIdFromHeading(getChildHeading(panel));
    if (state && noteActionState?.hasPending(id) && getAlertNoteSnapshot()?.getById('id:' + id)?.reason !== 'ambiguous-identity') {
      const parent = parentGroupPanel || findParentGroupPanelForChild(panel);
      try {
        const identity = groupIdentityApi?.read?.(parent);
        const match = identity?.section === 'NeedAck' && identity.children?.find(row => row.id === id);
        const reaction = match && noteActionState.status(match.id, match.key);
        if (reaction?.type === 'note' && reaction.status === 'pending') return 'pending';
      } catch (_) { reportDiagnostics('note-action-marker-failed'); }
    }
    return state?.hasNote === true ? 'note' : 'warning';
  }
  function resolveGroupState(groupPanel, domIdCounts = null) {
    if (!getNeedsAckRoot()?.contains(groupPanel)) return 'none';
    const snapshot = getAlertNoteSnapshot();
    if (!snapshot || snapshot.freshness === 'stale' || snapshot.freshness === 'restored' ||
      snapshot.freshness === 'unverified' || alertMarkersFromCache || alertNoteStateApi?.getReadStatus() === 'error') return 'unknown';
    let record;
    try { record = resolveModelGroupRecord(groupPanel, null, true); }
    catch (_) { reportDiagnostics('note-group-identity-failed', 'reader-error'); return 'unknown'; }
    if (record === false) return 'unknown';

    const panels = getGroupChildPanels(groupPanel);
    const visibleIds = panels.map(panel => getPanelIdFromHeading(getChildHeading(panel)));
    const ids = new Set(visibleIds);
    if (ids.size !== visibleIds.length || visibleIds.some(id => !id || (domIdCounts && domIdCounts.get(id) !== 1))) return 'unknown';
    if (!record && ids.size) {
      // Без Angular-модели требуется полный состав и совпадение стабильных ключей видимых строк.
      record = snapshotState.modelGroupSnapshotIndexes?.NeedAck?.get(visibleIds.slice().sort().join(','));
      if (!record || record.key !== buildGroupMarkerKeyFromDom(groupPanel) ||
        panels.some(panel => !resolveChildIndexedState(panel, groupPanel))) return 'unknown';
    }
    if (!record || visibleIds.some(id => !record.children.some(row => row.id === id))) return 'unknown';

    let absent = false;
    for (const row of record.children) {
      const child = snapshot.getById('id:' + row.id);
      if (!child || child.alertKey !== row.key || child.note === 'unknown' || noteActionState?.hasPending(row.id)) return 'unknown';
      absent ||= child.note === 'absent';
    }
    return absent ? 'warning' : 'note';
  }

  function ensurePriorityMarker(title, isGroup, priority) {
    return priorityUiApi.ensurePriorityMarker(title, isGroup, priority);
  }

  function resolveVisibleChildrenState(groupPanel, index, domIdCounts) {
    const panels = getGroupChildPanels(groupPanel);
    if (!panels.length) return null;
    const root = index ? getAcknowledgedRoot() : getNeedsAckRoot();
    if (!root?.contains(groupPanel)) return null;
    const counts = domIdCounts || new Map();
    if (!domIdCounts) for (const panel of getChildAlertPanels(root)) {
      const id = getPanelIdFromHeading(getChildHeading(panel));
      if (id) counts.set(id, (counts.get(id) || 0) + 1);
    }
    const combined = { oldNoNote: false, hasNote: false, priority: false };
    const seenIds = new Set();
    for (const panel of panels) {
      const heading = getChildHeading(panel);
      const id = getPanelIdFromHeading(heading);
      // Здесь объединяется отображение фактически вложенных дочерних элементов; это не
      // замена идентичности API-группы и не поиск по Subject. Кешированные флаги DOM не используются.
      if (!id || heading.querySelectorAll('span[ng-show="state.Id"]').length !== 1 ||
        seenIds.has(id) || counts.get(id) !== 1 || findParentGroupPanelForChild(panel) !== groupPanel) return null;
      seenIds.add(id);
      const state = resolveChildIndexedState(panel, groupPanel, index);
      if (!state) return null;
      combined.oldNoNote ||= state.oldNoNote === true;
      combined.hasNote ||= state.hasNote === true;
      combined.priority ||= state.priority === true;
    }
    return combined;
  }

  function readSingleAlertAgeModelIdentity(section, panel, countNode, payload) {
    const diagnostic = singleAlertAgeApi?.diagnostics;
    if (typeof groupIdentityApi?.read !== 'function') { diagnostic?.modelReader?.(panel, 'reader-unavailable'); return null; }
    const rootForSection = () => section === 'NeedAck' ? getNeedsAckRoot() : getAcknowledgedRoot();
    const root = rootForSection(), heading = getPanelHeading(panel);
    const generation = snapshotState.alertsPayloadApplyVersion, settings = settingsSnapshot;
    const subjectNode = getGroupSubjectNode(panel), subject = getGroupSubjectFromPanel(panel);
    const current = () => payload === snapshotState.latestAlertsPayload && snapshotState.alertsPayloadApplyVersion === generation &&
      settingsSnapshot === settings && isFeatureEnabled('singleAlertAge') && isDashboardEnhancementsPage() &&
      panel.isConnected && root?.isConnected && rootForSection() === root && root.contains(panel) &&
      panel.closest('[ts-ack-group]') === root && root.getAttribute('ts-ack-group') === 'schedule.Groups.' + section &&
      getPanelHeading(panel) === heading && getGroupCountNode(panel) === countNode && countNode?.isConnected &&
      getGroupSubjectNode(panel) === subjectNode && getGroupSubjectFromPanel(panel) === subject &&
      getGroupChildPanels(panel).length === 0;
    if (!heading || !subjectNode || !current()) { diagnostic?.modelReader?.(panel, 'stale-before-read'); return { status: 'stale' }; }
    let identity = null;
    let readerThrew = false;
    diagnostic?.modelReader?.(panel, 'reader-called');
    try { identity = groupIdentityApi.read(panel); } catch (_) { readerThrew = true; diagnostic?.modelReader?.(panel, 'reader-threw'); }
    if (!current()) { diagnostic?.modelReader?.(panel, 'stale-after-read'); return { status: 'stale' }; }
    // Не добавляем асинхронную работу моста и отложенную запись. Отклоняем неожиданные
    // thenable-объекты и обрабатываем их отказ без планирования перерисовки возраста.
    if (identity && typeof identity.then === 'function') {
      Promise.resolve(identity).catch(() => {});
      diagnostic?.modelReader?.(panel, 'unexpected-promise');
      return current() ? null : { status: 'stale' };
    }
    if (!readerThrew) diagnostic?.modelReader?.(panel, identity ? (identity.rejected ? 'reader-rejected' : 'reader-returned') : 'reader-empty');
    return identity ? { status: 'read', identity } : null;
  }

  function readSingleAlertAgeExpandedModelIdentity(section, panel, countNode, payload) {
    const diagnostic = singleAlertAgeApi?.diagnostics;
    if (typeof groupIdentityApi?.readExpandedSingleton !== 'function') {
      diagnostic?.modelReader?.(panel, 'reader-unavailable'); return null;
    }
    const rootForSection = () => section === 'NeedAck' ? getNeedsAckRoot() : getAcknowledgedRoot();
    const root = rootForSection(), heading = getPanelHeading(panel);
    const generation = snapshotState.alertsPayloadApplyVersion, settings = settingsSnapshot;
    const subjectNode = getGroupSubjectNode(panel), subject = getGroupSubjectFromPanel(panel);
    const children = getGroupChildPanels(panel), child = children.length === 1 ? children[0] : null;
    const childHeading = child ? getChildHeading(child) : null;
    const groupKey = buildGroupMarkerKeyFromDom(panel);
    const current = () => payload === snapshotState.latestAlertsPayload && snapshotState.alertsPayloadApplyVersion === generation &&
      settingsSnapshot === settings && isFeatureEnabled('singleAlertAge') && isDashboardEnhancementsPage() &&
      panel.isConnected && root?.isConnected && rootForSection() === root && root.contains(panel) &&
      panel.closest('[ts-ack-group]') === root && root.getAttribute('ts-ack-group') === 'schedule.Groups.' + section &&
      getPanelHeading(panel) === heading && getGroupCountNode(panel) === countNode && countNode?.isConnected &&
      getGroupSubjectNode(panel) === subjectNode && getGroupSubjectFromPanel(panel) === subject &&
      child?.isConnected && getGroupChildPanels(panel).length === 1 && getGroupChildPanels(panel)[0] === child &&
      getChildHeading(child) === childHeading && buildGroupMarkerKeyFromDom(panel) === groupKey;
    if (!heading || !subjectNode || !childHeading || !groupKey || !current()) {
      diagnostic?.modelReader?.(panel, 'stale-before-read'); return { status: 'stale' };
    }
    let identity = null, readerThrew = false;
    diagnostic?.modelReader?.(panel, 'reader-called');
    try { identity = groupIdentityApi.readExpandedSingleton(panel); }
    catch (_) { readerThrew = true; diagnostic?.modelReader?.(panel, 'reader-threw'); }
    if (!current()) { diagnostic?.modelReader?.(panel, 'stale-after-read'); return { status: 'stale' }; }
    if (identity && typeof identity.then === 'function') {
      Promise.resolve(identity).catch(() => {});
      diagnostic?.modelReader?.(panel, 'unexpected-promise');
      return current() ? null : { status: 'stale' };
    }
    if (!readerThrew) diagnostic?.modelReader?.(panel, identity ? (identity.rejected ? 'reader-rejected' : 'reader-returned') : 'reader-empty',
      identity?.rejected ? (identity.reason || 'unknown') : null);
    return identity ? { status: 'read', identity } : null;
  }

  function resolveModelGroupRecord(panel, index, allowExpanded = false) {
    if (!snapshotState.alertDataIndexReady || !groupIdentityApi || !snapshotState.modelGroupSnapshotIndexes) return null;
    const section = index ? 'Acknowledged' : 'NeedAck';
    const root = index ? getAcknowledgedRoot() : getNeedsAckRoot();
    const heading = getPanelHeading(panel);
    const payload = snapshotState.latestAlertsPayload, settings = settingsSnapshot;
    const snapshotGeneration = snapshotState.alertsPayloadApplyVersion, indexGeneration = snapshotState.alertMarkerIndexGeneration;
    const snapshotIndexes = snapshotState.modelGroupSnapshotIndexes;
    if (!root?.contains(panel) || !heading || (index && index !== snapshotState.acknowledgedPriorityIndex)) return false;
    const identity = groupIdentityApi.read(panel);
    if (!identity) return null; // Читатель недоступен: новые способы определения идентичности не добавляем.
    // Повторяем проверку после вызова кода страницы, даже при синхронном мосте.
    if (identity.rejected || identity.section !== section || snapshotState.latestAlertsPayload !== payload || settingsSnapshot !== settings ||
      snapshotState.alertsPayloadApplyVersion !== snapshotGeneration || snapshotState.alertMarkerIndexGeneration !== indexGeneration ||
      snapshotState.modelGroupSnapshotIndexes !== snapshotIndexes || !panel.isConnected || !root.isConnected ||
      (index ? getAcknowledgedRoot() : getNeedsAckRoot()) !== root ||
      !root.contains(panel) || getPanelHeading(panel) !== heading || (!allowExpanded && getGroupChildPanels(panel).length) ||
      (index && index !== snapshotState.acknowledgedPriorityIndex)) return false;
    const signature = identity.children.map(row => row.id).sort().join(',');
    const record = snapshotIndexes[section]?.get(signature);
    if (!record || record.children.length !== identity.children.length || identity.children.some(row =>
      !record.children.some(expected => expected.id === row.id && expected.key === row.key))) return false;
    return record;
  }

  function resolveModelGroupPriority(panel, index) {
    const record = resolveModelGroupRecord(panel, index);
    if (record === null || record === false) return record;
    const byKey = index ? index.groupHasPriorityByKey : groupHasPriorityByKey;
    return byKey.has(record.key) && byKey.get(record.key) === true;
  }
  function resolveGroupPriority(groupPanel, index = null, domIdCounts = null) {
    if (!getGroupChildPanels(groupPanel).length) {
      const modelPriority = resolveModelGroupPriority(groupPanel, index);
      if (modelPriority !== null) return modelPriority;
    }
    const groupKey = buildGroupMarkerKeyFromDom(groupPanel);
    const byKey = index ? index.groupHasPriorityByKey : groupHasPriorityByKey;
    const bySubject = index ? index.groupHasPriorityBySubject : groupHasPriorityBySubject;
    const countBySubject = index ? index.groupCountBySubject : groupCountBySubject;
    if (!byKey || !bySubject || !countBySubject) return false;
    if (groupKey && byKey.has(groupKey)) {
      return byKey.get(groupKey) === true;
    }
    if (hasStrongGroupMarkerIdentityFromDom(groupPanel)) {
      return resolveVisibleChildrenState(groupPanel, index, domIdCounts)?.priority === true;
    }
    const subject = getGroupSubjectFromPanel(groupPanel);
    return Boolean(subject && countBySubject.get(subject) === 1 &&
      bySubject.get(subject) === true);
  }

  function resolvePriorityActionName(panel, root, section, counts) {
    if (!panel?.isConnected || !root?.contains(panel) || isGroupPanel(panel)) return '';
    const heading = getChildHeading(panel);
    const id = getPanelIdFromHeading(heading);
    if (!id || heading.querySelectorAll('span[ng-show="state.Id"]').length !== 1 || counts.get(id) !== 1) return '';
    const record = snapshotState.priorityRuleIdentityIndex?.childrenBySection.get(section)?.get(id);
    // Отсутствие или конфликт сильного ID не разрешает поиск по Subject либо в другой секции.
    return record && record.subjects.includes(getPanelSubjectFromHeading(heading)) ? record.name : '';
  }

  function getPriorityActionContext(panel) {
    return priorityUiApi.getPriorityActionContext(panel);
  }

  function updatePriorityRuleFromRow(panel, expectedName, remove) {
    return priorityUiApi.updatePriorityRuleFromRow(panel, expectedName, remove);
  }

  function ensurePriorityActions() {
    return priorityUiApi.ensurePriorityActions();
  }

  function applyPriorityMarkers() {
    return priorityUiApi.applyPriorityMarkers();
  }

  function applyNeedsAckMarkersFromData(options = {}) {
    document.querySelectorAll(
      '[ts-ack-group="schedule.Groups.Acknowledged"] .bosun-has-note-icon, ' +
      '[ts-ack-group="schedule.Groups.Acknowledged"] .bosun-old-no-note-icon, .bosun-unknown-note-icon'
    ).forEach(icon => icon.remove());
    const expired = expireRestoredNoteMarkers();
    const preserveExistingOnNone = !expired && options.preserveExistingOnNone === true;

    const childPanels = getChildAlertPanels();
    const domIdCounts = new Map();
    for (const childPanel of childPanels) {
      const id = getPanelIdFromHeading(getChildHeading(childPanel));
      if (id) domIdCounts.set(id, (domIdCounts.get(id) || 0) + 1);
      const state = resolveChildState(childPanel);
      if (state !== 'none') {
        ensureChildStateIcon(childPanel, state);
      } else if (!preserveExistingOnNone) {
        ensureChildStateIcon(childPanel, 'none');
      }
    }

    const groupPanels = getGroupPanels();
    for (const groupPanel of groupPanels) {
      const state = resolveGroupState(groupPanel, domIdCounts);
      if (state !== 'none') {
        ensureParentStateIcon(groupPanel, state);
      } else if (!preserveExistingOnNone) {
        ensureParentStateIcon(groupPanel, 'none');
      }
    }
    applyPriorityMarkers();
  }

  function expireRestoredNoteMarkers() {
    if (!alertMarkersFromCache || (Date.now() >= alertMarkerCacheObservedAt &&
      Date.now() - alertMarkerCacheObservedAt <= 10 * 60 * 1000)) return false;
    alertMarkersFromCache = false;
    for (const map of Object.values(getAlertMarkerCacheMaps())) map.clear();
    snapshotState.alertDataIndexReady = false;
    alertNoteStateApi?.clear({ preserveReadError: true, preserveActionContext: true });
    getNeedsAckRoot()?.querySelectorAll(`.${OLD_NO_NOTE_ICON_CLASS}, .${HAS_NOTE_ICON_CLASS}`).forEach(icon => icon.remove());
    newAlertTrackerApi?.refreshPresentation?.();
    return true;
  }

  function repaintNeedsAckMarkersFast() {
    applyNeedsAckMarkersFromData({ preserveExistingOnNone: true });
  }

  async function fetchAlertsPayload(options = {}, diagnosticSource = 'regular') {
    const received = payload => {
      if (payload && typeof payload === 'object') alertPayloadReceiptTimes.set(payload, Date.now());
      singleAlertAgeApi?.diagnostics?.received?.(payload, diagnosticSource);
      return payload;
    };
    if (!alertsDataApi?.fetchAlertsDataWithRetry && (!alertsDataApi?.fetchAlertsDataViaFetch || !alertsDataApi?.fetchAlertsDataViaXHR)) {
      throw new Error('alerts-data module unavailable');
    }
    try {
      if (alertsDataApi?.fetchAlertsDataWithRetry) {
        return received(await alertsDataApi.fetchAlertsDataWithRetry(options));
      }
      try {
        return received(await alertsDataApi.fetchAlertsDataViaFetch(options));
      } catch (_) {
        return received(await alertsDataApi.fetchAlertsDataViaXHR(options));
      }
    } catch (err) {
      singleAlertAgeApi?.diagnostics?.failed?.(diagnosticSource);
      if (err?.name === 'AbortError') throw err;
      console.warn('[Bosun plugin] Failed to refresh alerts data:', err);
      reportDiagnostics('refresh-failed', err?.message || 'unknown-error');
      setToolbarStatus('refresh', 'Не удалось синхронизировать алерты', 'error', {
        title: err?.message || 'unknown-error',
        ttlMs: 12000
      });
      throw err;
    }
  }

  function invalidatePrimePresentation() {
    markerPresentationLifecycle += 1;
    try { pendingPrimePresentation?.controller?.abort?.(); } catch (_) {}
    try { primedAlertsPayload?.controller?.abort?.(); } catch (_) {}
    pendingPrimePresentation = null;
    primedAlertsPayload = null;
  }

  function applyPrimeMarkerPresentation() {
    const entry = pendingPrimePresentation;
    if (!markerSettingsReady || !entry?.payload) return;
    const age = Date.now() - entry.receivedAt;
    if (!isDashboardEnhancementsPage() || entry.lifecycle !== markerPresentationLifecycle ||
      entry.controller?.signal.aborted || entry.applyVersion !== snapshotState.alertsPayloadApplyVersion ||
      !Number.isFinite(entry.receivedAt) || age < 0 || age > DATA_REFRESH_MS) {
      pendingPrimePresentation = null;
      return;
    }
    const payload = entry.payload;
    const groups = payload?.Groups;
    if (!groups || typeof groups !== 'object' || Array.isArray(groups) ||
      !['NeedAck', 'Acknowledged'].some(section => Array.isArray(groups[section])) ||
      ['NeedAck', 'Acknowledged'].some(section => groups[section] != null &&
        (!Array.isArray(groups[section]) || groups[section].some(group =>
          !group || typeof group !== 'object' || Array.isArray(group))))) {
      pendingPrimePresentation = null;
      return;
    }
    pendingPrimePresentation = null;
    // Первичное свежее отображение не является снимком, полученным координатором. В частности,
    // не обрабатываем базу уведомлений, звук и трекер и не публикуем снимок.
    snapshotState.latestAlertsPayload = payload;
    snapshotState.latestAlertsTrackerOwner = false;
    snapshotState.alertsPayloadApplyVersion += 1;
    rebuildAlertDataIndex(payload, { skipGrafanaQueryIndex: true, noteObservedAt: entry.receivedAt,
      noteRequestStartedAt: alertsDataApi?.getReadTiming?.(payload)?.requestStartedAt });
    applyNeedsAckMarkersFromData();
    if (isFeatureEnabled('visualNewAlertNotifications')) newAlertTrackerApi?.refreshPresentation?.();
  }

  function primeAlertsPayload() {
    if (primedAlertsPayload || !isDashboardEnhancementsPage()) return;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const entry = {
      receivedAt: null,
      applyVersion: snapshotState.alertsPayloadApplyVersion,
      lifecycle: markerPresentationLifecycle,
      controller,
      promise: fetchAlertsPayload({ signal: controller?.signal }, 'prime')
    };
    primedAlertsPayload = entry;
    pendingPrimePresentation = entry;
    entry.promise.then((payload) => {
      entry.receivedAt = alertPayloadReceiptTimes.get(payload) ?? Date.now();
      entry.payload = payload;
      if (isDashboardEnhancementsPage() && snapshotState.alertsPayloadApplyVersion === entry.applyVersion &&
        entry.lifecycle === markerPresentationLifecycle && !entry.controller?.signal.aborted) {
        // Prime уже прочитан штатным транспортом. SLA не зависит от AngularJS и выбора лидера.
        if (slaRuntime && alertsDataApi?.getReadTiming?.(payload) && alertPayloadReceiptTimes.has(payload)) {
          applySlaPayload(payload, { source: 'prime', fetchedAt: entry.receivedAt }, true);
        }
        singleAlertAgeApi?.update?.(payload, { source: 'prime', fetchedAt: Date.now(), previousPayload: snapshotState.latestAlertsPayload });
        if (isFeatureEnabled('singleAlertAge')) singleAlertAgeApi?.refresh?.();
      }
      applyPrimeMarkerPresentation();
    }).catch(() => {
      if (pendingPrimePresentation === entry) pendingPrimePresentation = null;
      if (primedAlertsPayload === entry && entry.receivedAt === null) primedAlertsPayload = null;
    });
  }

  function consumeAlertsPayload(options = {}) {
    const entry = primedAlertsPayload;
    primedAlertsPayload = null;
    const age = entry?.receivedAt == null ? null : Date.now() - entry.receivedAt;
    // Ожидание ответа не делает ещё не полученные данные устаревшими и не требует второго запроса.
    if (entry && (age === null || (age >= 0 && age <= DATA_REFRESH_MS))) {
      if (options.signal?.aborted) entry.controller?.abort?.();
      const onAbort = () => entry.controller?.abort?.();
      options.signal?.addEventListener?.('abort', onAbort, { once: true });
      return entry.promise.finally(() => options.signal?.removeEventListener?.('abort', onAbort));
    }
    entry?.controller?.abort?.();
    return fetchAlertsPayload(options);
  }

  function canReconcileAlertTracker(payload) {
    return Boolean(payload && payload === snapshotState.latestAlertsPayload && snapshotState.latestAlertsTrackerOwner &&
      isFeatureEnabled('visualNewAlertNotifications') &&
      (!refreshCoordinatorApi || refreshCoordinatorApi.ownsSnapshot?.(payload) === true));
  }

  function applySlaPayload(payload, metadata, sourceComplete) {
    if (!slaRuntime || startupLifecycle.destroyed || startupLifecycle.suspended || !isDashboardEnhancementsPage()) return;
    const timing = alertsDataApi?.getReadTiming?.(payload);
    try {
      slaRuntime.update(payload, {
        source: metadata.source || 'direct',
        requestStartedAt: metadata.requestStartedAt ?? timing?.requestStartedAt,
        observedAt: metadata.fetchedAt ?? alertPayloadReceiptTimes.get(payload),
        sourceComplete,
        serverClock: timing?.serverClock,
        extensionData: metadata.extensionData,
        coordination: metadata.coordination
      });
    } catch (_) {
      // Ошибка расчетного слоя не прерывает штатное обновление алертов.
      slaRuntime.markUnavailable('unverified');
    }
  }

  function applyAlertsPayload(payload, metadata = {}) {
    if (metadata?.source === 'follower') singleAlertAgeApi?.diagnostics?.received?.(payload, 'follower');
    if (!isDashboardEnhancementsPage()) return;
    // Follower получает payload только после проверки lease/term/TTL координатором.
    if (payload && typeof payload === 'object' && ['leader', 'follower'].includes(metadata?.source) && Number.isFinite(metadata.fetchedAt)) {
      alertPayloadReceiptTimes.set(payload, metadata.fetchedAt);
    }
    pendingPrimePresentation = null;
    const previousAlertsPayload = snapshotState.latestAlertsPayload;
    snapshotState.latestAlertsPayload = payload;
    snapshotState.latestAlertsTrackerOwner = metadata?.source !== 'follower';
    snapshotState.alertsPayloadApplyVersion += 1;
    singleAlertAgeApi?.update?.(payload, {
      source: metadata?.source || 'direct',
      previousPayload: previousAlertsPayload,
      fetchedAt: metadata?.fetchedAt || Date.now()
    });
    refreshRuleGraphDefinitions(payload);
    rebuildAlertDataIndex(payload, { noteObservedAt: alertPayloadReceiptTimes.get(payload) ??
      (Number.isFinite(metadata.fetchedAt) ? metadata.fetchedAt : Date.now()),
      noteRequestStartedAt: metadata?.requestStartedAt ?? alertsDataApi?.getReadTiming?.(payload)?.requestStartedAt });
    if (slaRuntime) applySlaPayload(payload, metadata, getAlertNoteSnapshot(payload)?.sourceComplete === true);
    persistAlertMarkerCacheToSession();
    // Окно нового API-read — causal watermark, даже когда Note/status остались прежними.
    publishNoteContextLedger();
    persistNoteActionStateToSession();
    const trackerOwner = metadata?.source !== 'follower';
    const previousTrackerPermission = newAlertTrackerMutationAllowed;
    newAlertTrackerMutationAllowed = trackerOwner;
    try {
      const noteSnapshot = getAlertNoteSnapshot(payload);
      needAckBaselineApi?.process?.(payload, {
        complete: noteSnapshot?.sourceComplete,
        notify: trackerOwner
      });
    } finally {
      newAlertTrackerMutationAllowed = previousTrackerPermission;
    }
    if (trackerOwner && isFeatureEnabled('visualNewAlertNotifications')) {
      newAlertTrackerApi?.reconcile?.(payload, () => canReconcileAlertTracker(payload));
    }
    applyNeedsAckMarkersFromData();
    if (isFeatureEnabled('visualNewAlertNotifications')) newAlertTrackerApi?.refreshPresentation?.();
    if (isFeatureEnabled('noCommentFilter')) applyUserCommentFilter();
    ensureCopyButtons();
    ensureGrafanaQueryButtons();
    if (isFeatureEnabled('lastActionEnhancements')) ensureLastActionCopyButtons();
    if (isFeatureEnabled('checkboxImprovements')) pageUtils?.ensureDashboardGroupCheckboxHitAreaGuards?.();
    markNoSelectElements();
    refreshSilencedBadges();
    if (isFeatureEnabled('singleAlertAge')) singleAlertAgeApi?.refresh?.();
    reportDiagnostics('refresh-ok', 'alerts payload received');
    clearToolbarStatus('refresh');
  }

  async function refreshAlertsData() {
    if (!isDashboardEnhancementsPage()) {
      dataRefreshQueued = false;
      return;
    }
    if (refreshCoordinatorApi?.requestRefresh) {
      refreshCoordinatorApi.requestRefresh('direct');
      return;
    }
    if (dataRefreshInFlight) {
      dataRefreshQueued = true;
      return;
    }
    dataRefreshInFlight = true;
    try {
      applyAlertsPayload(await consumeAlertsPayload());
    } catch (error) {
      if (error?.name !== 'AbortError') slaRuntime?.markUnavailable();
      // fetchAlertsPayload уже сообщил пользователю об ошибке.
    } finally {
      dataRefreshInFlight = false;
      if (dataRefreshQueued) {
        dataRefreshQueued = false;
        setTimeout(() => refreshAlertsData(), 50);
      }
    }
  }

  function startDataRefreshLoop() {
    if (refreshCoordinatorApi?.start) {
      if (isDashboardEnhancementsPage()) refreshCoordinatorApi.start();
      return;
    }
    if (dataRefreshTimer) return;

    const scheduleNext = () => {
      const delayMs = document.visibilityState === 'hidden' || !isDashboardEnhancementsPage()
        ? DATA_REFRESH_HIDDEN_MS
        : DATA_REFRESH_MS;
      dataRefreshTimer = setTimeout(async () => {
        dataRefreshTimer = null;
        await refreshAlertsData();
        scheduleNext();
      }, delayMs);
    };

    scheduleNext();

    if (!dataVisibilityTrackingInstalled) {
      dataVisibilityTrackingInstalled = true;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && isDashboardEnhancementsPage()) {
          scheduleAlertsDataRefresh();
        }
      }, { passive: true });
    }
  }

  function startObserver() {
    if (observerStarted || !document.body) return;
    observerStarted = true;
    for (const node of expectedExtensionClassNodes) expectedExtensionClassStates.delete(node);
    expectedExtensionClassNodes.clear();

    const { processMutations, processDiscoveryMutations } = globalThis.BosunHelperDomObservers.createMutationProcessor({
      window,
      document,
      Set,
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
      getAcknowledgedControlsMount,
      syncScopedDomObservers: () => syncScopedDomObservers(),
      state: {
        get lastKnownUrl() { return lastKnownUrl; },
        set lastKnownUrl(value) { lastKnownUrl = value; }
      }
    });

    const observerOwner = globalThis.BosunHelperDomObservers.createDomObserverOwner({
      Map,
      MutationObserver,
      getDesiredRoots: () => {
        const desiredRoots = new Map();
        if (isDashboardEnhancementsPage()) {
          const needsAckRoot = getNeedsAckRoot();
          const acknowledgedRoot = getAcknowledgedRoot();
          if (needsAckRoot) desiredRoots.set('NeedAck', needsAckRoot);
          if (acknowledgedRoot) desiredRoots.set('Acknowledged', acknowledgedRoot);
        }
        return desiredRoots;
      },
      processMutations,
      onRootObserved: (root) => {
        if (isFeatureEnabled('checkboxImprovements')) {
          pageUtils?.ensureDashboardGroupCheckboxHitAreaGuards?.(root);
        }
      }
    });
    syncScopedDomObservers = () => {
      if (!startupLifecycle.suspended && !startupLifecycle.destroyed) observerOwner.sync();
    };
    suspendDomObservers = observerOwner.disconnect;
    resumeDomObservers = () => {
      observerOwner.observeDiscovery(() => document.body, processDiscoveryMutations);
      syncScopedDomObservers();
    };
    resumeDomObservers();
  }

  function scheduleStartupFollowup() {
    if (!startupLifecycle.followupPending || startupLifecycle.followupTimer !== null ||
      startupLifecycle.suspended || startupLifecycle.destroyed) return;
    const timer = setTimeout(() => {
      if (startupLifecycle.followupTimer !== timer) return;
      startupLifecycle.followupTimer = null;
      if (startupLifecycle.suspended || startupLifecycle.destroyed) return;
      startupLifecycle.followupPending = false;
      runDomRefreshPass();
    }, Math.max(0, startupLifecycle.followupDueAt - Date.now()));
    startupLifecycle.followupTimer = timer;
  }

  function finishStartupIfActive() {
    if (!startupLifecycle.settingsReady || startupLifecycle.completed || startupLifecycle.finishing ||
      startupLifecycle.suspended || startupLifecycle.destroyed) return;
    startupLifecycle.finishing = true;
    try {
      markUserActivity();
      runDomRefreshPass({ preserveExistingOnNone: true });
      startObserver();
      startDataRefreshLoop();
      if (!refreshCoordinatorApi) refreshAlertsData();
      startAutoRefreshLoop();
      startupLifecycle.followupPending = true;
      startupLifecycle.followupDueAt = Date.now() + 1000;
      scheduleStartupFollowup();
      startupLifecycle.completed = true;
    } finally {
      startupLifecycle.finishing = false;
    }
  }

  function init() {
    if (!isConfiguredBosunHost() || startupLifecycle.initialized) return;
    startupLifecycle.initialized = true;

    grafanaHandoffApi?.cleanupExpired?.();
    if (DIAGNOSTICS_TOOLBAR_UI_ENABLED) restoreDiagnosticsLogFromStorage();
    injectStyles();
    installSelectionGuard();
    installSelectionCopySanitizer();
    installStorageChangeTracking();
    restoreNeedAckSoundBaselineFromSession();
    restoreNoteActionStateFromSession();
    restoreAlertMarkerCacheFromSession();
    void noteLedgerClient?.start();
    void noteActionLedgerClient?.start();
    globalThis.BosunHelperNoteActionObserver?.start(receipt => {
      if (startupLifecycle.destroyed || startupLifecycle.suspended || !noteActionState) return;
      const before = noteActionState.getCacheRevision(), accepted = noteActionState.accept(receipt);
      // Worker может дополнить выбранную identity только подходящим предшествующим снимком.
      try {
        const resolved = noteActionState.exportLedger();
        void noteActionLedgerClient?.receiveReceipt(JSON.stringify(receipt), resolved ? JSON.stringify(resolved) : undefined);
      } catch (_) { reportDiagnostics('note-action-ledger-publish-failed'); }
      if (!accepted && noteActionState.getCacheRevision() === before) return;
      persistNoteActionStateToSession();
      if (isDashboardEnhancementsPage() && snapshotState.latestAlertsPayload) {
        rebuildAlertDataIndex(snapshotState.latestAlertsPayload, { skipGrafanaQueryIndex: true });
        persistNoteActionStateToSession();
      }
      if (isDashboardEnhancementsPage()) {
        applyNeedsAckMarkersFromData();
        newAlertTrackerApi?.refreshPresentation?.();
      }
    });
    window.addEventListener('pagehide', (event) => {
      persistNoteActionStateToSession();
      startupLifecycle.suspended = true;
      slaRuntime?.clear();
      suspendDomObservers();
      resumeTopBarMountObserver ||= Boolean(topBarMountObserver);
      disconnectTopBarMountObserver();
      if (event?.persisted !== true) {
        startupLifecycle.destroyed = true;
        startupLifecycle.followupPending = false;
        globalThis.BosunHelperNoteActionObserver?.stop();
        noteActionState?.clear();
      }
      if (startupLifecycle.followupTimer !== null) clearTimeout(startupLifecycle.followupTimer);
      startupLifecycle.followupTimer = null;
      invalidatePrimePresentation();
      ruleGraphLifecycleGeneration += 1;
      ruleGraphResolver?.stop?.();
      if (event?.persisted !== true) settingsUi?.destroy?.();
      alertMarkerCacheApi.flushPending();
      noteLedgerClient?.stop();
      noteActionLedgerClient?.stop();
    });
    window.addEventListener('pageshow', (event) => {
      if (event?.persisted !== true || startupLifecycle.destroyed) return;
      const wasSuspended = startupLifecycle.suspended;
      startupLifecycle.suspended = false;
      if (wasSuspended) {
        resumeDomObservers();
        if (resumeTopBarMountObserver) {
          resumeTopBarMountObserver = false;
          scheduleTopBarMount();
        }
      }
      expireRestoredNoteMarkers();
      void noteLedgerClient?.start();
      void noteActionLedgerClient?.start();
      finishStartupIfActive();
      scheduleStartupFollowup();
    });
    primeAlertsPayload();

    loadState(() => {
      // Отмена prime не лишает восстановленный документ права завершить startup.
      startupLifecycle.settingsReady = true;
      finishStartupIfActive();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
