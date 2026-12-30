(() => {
  'use strict';

  const STORAGE_KEY = 'bosunSettingsV1:preferences.theme';
  const ATTRIBUTE = 'data-bosun-helper-theme';
  const normalize = value => value === 'dark' || value === 'system' ? value : 'light';

  function createTheme({ document, window, storage, onChanged, lastError = () => null }) {
    let mode = 'light';
    let systemQuery = null;
    let active = false;
    let revision = 0;

    function paint() {
      const root = document.documentElement;
      if (!active || !root) return;
      const dark = mode === 'dark' || mode === 'system' && systemQuery?.matches;
      if (dark) {
        if (root.getAttribute(ATTRIBUTE) !== 'dark') root.setAttribute(ATTRIBUTE, 'dark');
      } else if (root.getAttribute(ATTRIBUTE) === 'dark') {
        root.removeAttribute(ATTRIBUTE);
      }
    }

    function releaseSystemQuery() {
      systemQuery?.removeEventListener('change', paint);
      systemQuery = null;
    }

    function apply(value) {
      if (!active) return;
      revision++;
      mode = normalize(value);
      if (mode === 'system' && !systemQuery) {
        systemQuery = window.matchMedia('(prefers-color-scheme: dark)');
        systemQuery.addEventListener('change', paint);
      } else if (mode !== 'system') {
        releaseSystemQuery();
      }
      paint();
    }

    function storageChanged(changes, area) {
      if (area === 'local' && Object.hasOwn(changes, STORAGE_KEY)) apply(changes[STORAGE_KEY].newValue);
    }

    function start() {
      if (active) return;
      active = true;
      if (!document.documentElement) document.addEventListener('DOMContentLoaded', paint, { once: true });
      onChanged?.addListener(storageChanged);
      const initialRevision = ++revision;
      try {
        storage?.get(STORAGE_KEY, values => {
          if (!lastError() && active && revision === initialRevision) apply(values?.[STORAGE_KEY]);
        });
      } catch (_) {
        // При недоступном хранилище действует исходная светлая тема.
      }
    }

    function suspend() {
      if (!active) return;
      active = false;
      revision++;
      onChanged?.removeListener(storageChanged);
      document.removeEventListener('DOMContentLoaded', paint);
      releaseSystemQuery();
    }

    return Object.freeze({ start, suspend, preview: apply });
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { createTheme, STORAGE_KEY, ATTRIBUTE };
    return;
  }
  // Match patterns расширения ограничены hostname, поэтому отдельно сверяем порт и роль сервиса.
  const config = globalThis.BosunHelperLocalConfig;
  if (!config?.bosunHosts?.includes(location.host) || config.grafanaHost === location.host) return;
  const theme = createTheme({
    document, window, storage: chrome.storage?.local,
    onChanged: chrome.storage?.onChanged, lastError: () => chrome.runtime?.lastError
  });
  theme.start();
  globalThis.BosunHelperTheme = Object.freeze({ preview: theme.preview });
  window.addEventListener('pagehide', theme.suspend);
  window.addEventListener('pageshow', event => { if (event.persisted) theme.start(); });
})();
