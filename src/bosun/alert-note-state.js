(() => {
  'use strict';

  function createView(fields, records, byEntity, ids, unknown, isCurrent) {
    // Замыкания view не должны разделять контекст временных кандидатов с исходными объектами DOM/API.
    return Object.freeze({ ...fields,
      has: identity => ids.has(identity),
      getById: (identity, section = 'NeedAck') => records[section]?.get(identity) || null,
      get: (entity, section = 'NeedAck') => byEntity[section]?.get(entity) || unknown,
      records: (section = 'NeedAck') => (records[section] || new Map()).values(),
      isCurrent: () => isCurrent(fields.generation) });
  }

  function createAlertNoteState({ readEvidence, normalizeChildren, getChildStableKey, getGroupStableKey,
    getSeverity, getGroupSeverity, now = () => Date.now(), reportDiagnostics = () => {} }) {
    let generation = 0, revision = 0, latest = null, latestPayload = null;
    const unknown = Object.freeze({ note: 'unknown', hasUserComment: false, reason: 'missing-evidence' });
    const isCurrent = value => value === generation;

    function update(payload, metadata = {}) {
      const currentGeneration = ++generation;
      const previous = latest;
      const observedAt = Number.isFinite(metadata.observedAt) ? metadata.observedAt
        : previous && payload === latestPayload && previous.sourceVersion === metadata.sourceVersion ? previous.observedAt : now();
      const candidates = { __proto__: null, NeedAck: new Map(), Acknowledged: new Map() }, rawEvidence = new WeakMap();
      const errors = {};
      let complete = Array.isArray(payload?.Groups?.NeedAck);
      const failed = code => { complete = false; errors[code] = (errors[code] || 0) + 1; };
      if (!Number.isFinite(observedAt)) failed('clock');
      const object = value => value && typeof value === 'object' && !Array.isArray(value);
      function add(entity, group, section, singleton) {
        if (!object(entity)) { complete = false; return; }
        let identity, severity = 'unknown', evidence;
        try { identity = singleton ? getGroupStableKey(entity) : getChildStableKey(entity, group); }
        catch (_) { failed('identity'); return; }
        try {
          evidence = rawEvidence.get(entity);
          if (!evidence) { evidence = readEvidence(entity); rawEvidence.set(entity, evidence || unknown); }
        } catch (_) { evidence = { ...unknown, reason: 'read-error' }; failed('evidence'); }
        try { severity = singleton ? getGroupSeverity(entity) : getSeverity(entity, group); }
        catch (_) { failed('severity'); }
        if (typeof identity !== 'string' || !identity) { complete = false; return; }
        const item = { entity, section, evidence: evidence || unknown, severity };
        const members = candidates[section].get(identity);
        if (members) members.push(item);
        else candidates[section].set(identity, [item]);
      }
      for (const section of ['NeedAck', 'Acknowledged']) {
        const groups = payload?.Groups?.[section];
        if (groups != null && !Array.isArray(groups)) { complete = false; continue; }
        for (const group of Array.isArray(groups) ? groups : []) {
          if (!object(group)) { complete = false; continue; }
          let children;
          try {
            if (group.Children != null && typeof group.Children !== 'object') { complete = false; continue; }
            children = normalizeChildren(group.Children);
            if (!Array.isArray(children)) { complete = false; continue; }
          } catch (_) { failed('children'); continue; }
          if (!children.length) add(group, group, section, true);
          else for (const child of children) add(child, group, section, false);
        }
      }
      const records = { __proto__: null, NeedAck: new Map(), Acknowledged: new Map() };
      const byEntity = { __proto__: null, NeedAck: new WeakMap(), Acknowledged: new WeakMap() }, ids = new Set();
      const counts = { warning: 0, critical: 0, unknown: 0 };
      let unknownCount = 0, total = 0;
      for (const section of ['NeedAck', 'Acknowledged']) for (const [identity, members] of candidates[section]) {
        const first = members[0], ambiguous = members.length !== 1;
        const evidence = ambiguous ? { ...unknown, reason: 'ambiguous-identity' } : first.evidence;
        const note = ['present', 'absent'].includes(evidence.note) ? evidence.note : 'unknown';
        const severity = ['warning', 'critical', 'normal'].includes(first.severity) ? first.severity : 'unknown';
        const hasUserComment = note === 'present' && evidence.hasUserComment === true;
        const reason = note === 'unknown' ? evidence.reason || 'missing-evidence' : '';
        const prior = previous?.getById(identity, section);
        const record = prior && prior.note === note && prior.severity === severity &&
          prior.hasUserComment === hasUserComment && prior.reason === reason && prior.section === first.section
          ? prior : Object.freeze({ identity, section: first.section, note, severity, hasUserComment, reason, revision: ++revision });
        records[section].set(identity, record);
        for (const member of members) byEntity[section].set(member.entity, record);
        if (section === 'NeedAck') {
          ids.add(identity);
          if (note === 'unknown') { complete = false; unknownCount++; }
          if (note === 'absent') { total++; counts[severity] = (counts[severity] || 0) + 1; }
        }
      }
      const frozenCounts = Object.freeze(counts);
      if (Object.keys(errors).length) reportDiagnostics('note-state-read-failed',
        Object.entries(errors).map(([code, count]) => `${code}:${count}`).join(','));
      const view = createView({ generation: currentGeneration, sourceVersion: metadata.sourceVersion,
        markerGeneration: metadata.markerGeneration, observedAt, complete, unknownCount, total,
        errors: Object.freeze(errors), counts: frozenCounts }, records, byEntity, ids, unknown, isCurrent);
      latest = view; latestPayload = payload;
      return view;
    }

    function getSnapshot(payload, sourceVersion, markerGeneration) {
      return latest && payload === latestPayload && latest.sourceVersion === sourceVersion &&
        latest.markerGeneration === markerGeneration && latest.isCurrent() ? latest : null;
    }

    function clear() { generation++; latest = null; latestPayload = null; }
    return Object.freeze({ update, getSnapshot, clear });
  }

  globalThis.BosunHelperAlertNoteState = Object.freeze({ createAlertNoteState });
})();
