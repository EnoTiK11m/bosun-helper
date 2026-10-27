(() => {
  'use strict';

  function createFallbackSnapshot() {
    return {
      schemaVersion: 1,
      features: {
        singleAlertAge: true,
        checkboxImprovements: true,
        copyButtons: true,
        lastActionEnhancements: true,
        silencedFilter: true,
        noCommentFilter: true,
        acknowledgedCollapse: true,
        soundNotifications: true,
        visualNewAlertNotifications: true,
        autoRefresh: true,
        actionTemplates: true,
        grafanaIntegration: true
      }
    };
  }

  function createSettingsCompatibility(options) {
    const {
      settingsStore,
      state,
      getSettingsSnapshot,
      getStorageChanges,
      warn,
      STORAGE_KEY,
      AUTO_REFRESH_ENABLED_KEY,
      AUTO_REFRESH_IDLE_SECONDS_KEY,
      USER_COMMENT_FILTER_ENABLED_KEY,
      ACKNOWLEDGED_COLLAPSE_ENABLED_KEY,
      SOUND_ALERTS_ENABLED_KEY,
      DIAGNOSTICS_ENABLED_KEY,
      DIAGNOSTICS_TOOLBAR_UI_ENABLED,
      getChromeLocalStorage,
      getChromeStorageLastError,
      normalizeAutoRefreshIdleSeconds,
      reportDiagnostics,
      setToolbarStatus,
      clearToolbarStatus,
      applySettingsSnapshot,
      scheduleAutoRefreshReEnable,
      applyVisibility,
      clearAutoRefreshReEnableTimer,
      updateAutoRefreshControls,
      applyUserCommentFilter,
      updateUserCommentFilterControl,
      applyAcknowledgedCollapse,
      updateAcknowledgedCollapseControl,
      updateSoundAlertsControl,
      updateDiagnosticsControl
    } = options;

    function loadState(callback) {
      if (settingsStore?.start) {
        settingsStore.start().then(() => {
          clearToolbarStatus('storage-read');
          applySettingsSnapshot(settingsStore.getSnapshot(), { initial: true });
          callback();
        }).catch((error) => {
          warn('[Bosun plugin] Failed to load saved settings:', error);
          setToolbarStatus('storage-read', 'Saved settings were not loaded', 'warn', {
            title: error?.message || String(error),
            sticky: true
          });
          applySettingsSnapshot(getSettingsSnapshot(), { initial: true });
          callback();
        });
        return;
      }
      const storage = getChromeLocalStorage();
      if (!storage) {
        warn('[Bosun plugin] chrome.storage.local unavailable; using defaults');
        reportDiagnostics('storage-load-unavailable', 'chrome.storage.local unavailable');
        setToolbarStatus('storage-read', 'Storage unavailable; using defaults', 'warn', {
          sticky: true,
          title: 'chrome.storage.local is unavailable, so saved settings cannot be loaded'
        });
        callback();
        return;
      }

      try {
        storage.get(
          [
            STORAGE_KEY,
            AUTO_REFRESH_ENABLED_KEY,
            AUTO_REFRESH_IDLE_SECONDS_KEY,
            USER_COMMENT_FILTER_ENABLED_KEY,
            ACKNOWLEDGED_COLLAPSE_ENABLED_KEY,
            SOUND_ALERTS_ENABLED_KEY,
            DIAGNOSTICS_ENABLED_KEY
          ],
          (result) => {
            const err = getChromeStorageLastError();
            if (err) {
              warn('[Bosun plugin] Failed to load saved settings:', err.message || err);
              reportDiagnostics('storage-load-failed', err.message || 'unknown-error');
              setToolbarStatus('storage-read', 'Saved settings were not loaded', 'warn', {
                title: err.message || String(err)
              });
            }
            if (!err) clearToolbarStatus('storage-read');
            result = result && typeof result === 'object' ? result : {};
            state.showSilenced = Boolean(result[STORAGE_KEY]);
            state.autoRefreshEnabled = typeof result[AUTO_REFRESH_ENABLED_KEY] === 'boolean'
              ? result[AUTO_REFRESH_ENABLED_KEY]
              : true;
            state.autoRefreshIdleSeconds = normalizeAutoRefreshIdleSeconds(result[AUTO_REFRESH_IDLE_SECONDS_KEY]);
            state.userCommentFilterEnabled = typeof result[USER_COMMENT_FILTER_ENABLED_KEY] === 'boolean'
              ? result[USER_COMMENT_FILTER_ENABLED_KEY]
              : false;
            state.acknowledgedCollapseEnabled = typeof result[ACKNOWLEDGED_COLLAPSE_ENABLED_KEY] === 'boolean'
              ? result[ACKNOWLEDGED_COLLAPSE_ENABLED_KEY]
              : false;
            state.soundAlertsEnabled = typeof result[SOUND_ALERTS_ENABLED_KEY] === 'boolean'
              ? result[SOUND_ALERTS_ENABLED_KEY]
              : true;
            state.diagnosticsEnabled = DIAGNOSTICS_TOOLBAR_UI_ENABLED &&
              typeof result[DIAGNOSTICS_ENABLED_KEY] === 'boolean'
              ? result[DIAGNOSTICS_ENABLED_KEY]
              : false;
            if (!DIAGNOSTICS_TOOLBAR_UI_ENABLED && result[DIAGNOSTICS_ENABLED_KEY] === true) {
              storage.set({ [DIAGNOSTICS_ENABLED_KEY]: false });
            }
            if (!state.autoRefreshEnabled) {
              scheduleAutoRefreshReEnable();
            }
            callback();
          }
        );
      } catch (err) {
        warn('[Bosun plugin] Failed to load saved settings:', err);
        reportDiagnostics('storage-load-failed', err?.message || 'unknown-error');
        setToolbarStatus('storage-read', 'Saved settings were not loaded', 'warn', {
          title: err?.message || 'unknown-error'
        });
        callback();
      }
    }

    function installStorageChangeTracking() {
      if (settingsStore?.subscribe) {
        settingsStore.subscribe((next, previous, changedPaths) => {
          applySettingsSnapshot(next, { previous, changedPaths, initial: false });
        });
        return;
      }
      const onChanged = getStorageChanges();
      if (!onChanged?.addListener) return;

      onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local' || !changes || typeof changes !== 'object') return;

        if (STORAGE_KEY in changes) {
          state.showSilenced = Boolean(changes[STORAGE_KEY].newValue);
          applyVisibility();
        }
        if (AUTO_REFRESH_ENABLED_KEY in changes) {
          state.autoRefreshEnabled = changes[AUTO_REFRESH_ENABLED_KEY].newValue !== false;
          if (state.autoRefreshEnabled) clearAutoRefreshReEnableTimer();
          updateAutoRefreshControls();
        }
        if (AUTO_REFRESH_IDLE_SECONDS_KEY in changes) {
          state.autoRefreshIdleSeconds = normalizeAutoRefreshIdleSeconds(
            changes[AUTO_REFRESH_IDLE_SECONDS_KEY].newValue
          );
          updateAutoRefreshControls();
        }
        if (USER_COMMENT_FILTER_ENABLED_KEY in changes) {
          state.userCommentFilterEnabled = Boolean(changes[USER_COMMENT_FILTER_ENABLED_KEY].newValue);
          applyUserCommentFilter();
          updateUserCommentFilterControl();
        }
        if (ACKNOWLEDGED_COLLAPSE_ENABLED_KEY in changes) {
          state.acknowledgedCollapseEnabled = Boolean(
            changes[ACKNOWLEDGED_COLLAPSE_ENABLED_KEY].newValue
          );
          applyAcknowledgedCollapse();
          updateAcknowledgedCollapseControl();
        }
        if (SOUND_ALERTS_ENABLED_KEY in changes) {
          state.soundAlertsEnabled = changes[SOUND_ALERTS_ENABLED_KEY].newValue !== false;
          updateSoundAlertsControl();
        }
        if (DIAGNOSTICS_ENABLED_KEY in changes) {
          state.diagnosticsEnabled = Boolean(changes[DIAGNOSTICS_ENABLED_KEY].newValue);
          updateDiagnosticsControl();
        }
      });
    }

    return { loadState, installStorageChangeTracking };
  }

  globalThis.BosunHelperSettingsCompat = { createFallbackSnapshot, createSettingsCompatibility };
})();
