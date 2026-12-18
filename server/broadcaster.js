import { resolveBroadcastState } from './scheduler.js';

export function createBroadcaster(db) {
  const clients = new Set();
  let timer = null;
  let lastTrackSignature = '';

  // Liquidsoap Icecast synchronization state
  let liqHasCursor = false;
  let liqCursorEndMs = 0;
  let liqResetPending = false;
  let liqFlushPending = false;
  let liqAdminRev = 0;
  let liqGen = 0;
  let liqLiveAdminRev = 0;
  let liqLiveCueSeq = 0;
  let liqLiveSlotKey = '';
  let liqCueSeq = 0;
  const liqPendingCues = new Map();
  const liqCuedRequestSeqs = new Map();
  const liqAiredRequestIds = new Set();
  const liqSkippedCueRev = new Map();
  let liqLiveState = null;
  let liqDelayTimer = null;
  let onAdminChange = null;

  function buildSlotKey(st) {
    if (!st?.onAir) return 'off';
    if (st.isRequest) return `req:${st.request?.id || ''}`;
    const pid = st.playlist?.id || '';
    const sid = st.schedule?.id || 'fallback';
    const sm = st.schedule?.slotStartMs || 0;
    return `pl:${pid}:sch:${sid}:st:${sm}`;
  }

  function getStationSettings() {
    const rows = db.prepare('SELECT key, value FROM station_settings').all();
    const settings = {};
    for (const row of rows) {
      settings[row.key] = row.value;
    }
    settings.artworkUrl = settings.station_artwork
      ? `/api/station/artwork?v=${encodeURIComponent(settings.station_artwork)}`
      : null;
    if (settings.donation_qr_image) {
      settings.donationQrUrl = `/api/station/donation-qr?v=${encodeURIComponent(settings.donation_qr_image)}`;
    } else if (settings.donation_link) {
      settings.donationQrUrl = `/api/station/donation-qr?text=${encodeURIComponent(settings.donation_link)}`;
    } else {
      settings.donationQrUrl = null;
    }
    return settings;
  }

  function settleFinishedRequests(nowMs) {
    const expired = db
      .prepare(
        "SELECT 1 FROM song_requests WHERE status = 'queued' AND ends_at_ms IS NOT NULL AND ends_at_ms <= ? LIMIT 1"
      )
      .get(nowMs);
    if (expired) {
      db.prepare(
        "UPDATE song_requests SET status = 'played', updated_at = ? WHERE status = 'queued' AND ends_at_ms IS NOT NULL AND ends_at_ms <= ?"
      ).run(nowMs, nowMs);
    }
  }

  function buildFullState(nowMs = Date.now()) {
    settleFinishedRequests(nowMs);
    const station = getStationSettings();

    if (
      station.broadcast_mode === 'icecast' &&
      liqLiveState &&
      liqLiveState.onAir &&
      liqLiveState.playback &&
      nowMs < Number(liqLiveState.playback.trackEndsAtMs) + 20000
    ) {
      const dur = Number(liqLiveState.track?.durationMs) || 0;
      const started = Number(liqLiveState.playback.trackStartedAtMs) || nowMs;
      const offsetMs = dur > 0 ? Math.max(0, Math.min(dur, nowMs - started)) : Math.max(0, nowMs - started);
      let likesCount = Number(liqLiveState.track?.likesCount) || 0;
      if (liqLiveState.track?.id) {
        const row = db.prepare('SELECT likes_count FROM tracks WHERE id = ?').get(liqLiveState.track.id);
        if (row) likesCount = Number(row.likes_count) || 0;
      }
      return {
        ...liqLiveState,
        serverTimeMs: nowMs,
        serverTimeIso: new Date(nowMs).toISOString(),
        track: liqLiveState.track ? { ...liqLiveState.track, likesCount } : null,
        playback: {
          ...liqLiveState.playback,
          trackOffsetMs: offsetMs,
          playlistElapsedMs: offsetMs,
        },
        station,
        listenerCount: clients.size,
      };
    }

    const state = resolveBroadcastState(db, nowMs);
    return {
      ...state,
      station,
      listenerCount: clients.size,
    };
  }

  function getNextLiquidsoapCue(nowMs = Date.now()) {
    settleFinishedRequests(nowMs);
    const queuedRows = db
      .prepare("SELECT id, play_at_ms FROM song_requests WHERE status = 'queued' AND play_at_ms IS NOT NULL ORDER BY play_at_ms ASC, id ASC")
      .all();

    const horizonMs = Math.max(
      nowMs,
      Number(liqLiveState?.playback?.trackEndsAtMs) || 0,
      liqCursorEndMs || 0
    ) + 15000;
    const dueReq = queuedRows.find(
      (r) => !liqCuedRequestSeqs.has(r.id) && !liqAiredRequestIds.has(r.id) && Number(r.play_at_ms) <= horizonMs
    );

    let targetMs = nowMs;
    let isFresh = true;
    let cuedReqId = 0;
    if (dueReq) {
      targetMs = Math.max(nowMs, Number(dueReq.play_at_ms)) + 100;
      cuedReqId = Number(dueReq.id) || 0;
      isFresh = false;
    } else if (
      liqHasCursor &&
      !liqResetPending &&
      nowMs <= liqCursorEndMs + 30000
    ) {
      targetMs = liqCursorEndMs + 500;
      isFresh = false;
    }

    let state = resolveBroadcastState(db, targetMs);
    if (!state?.onAir || !state.track || !state.playback) {
      liqHasCursor = false;
      liqCursorEndMs = 0;
      liqResetPending = false;
      return { state, cueId: '', cueInMs: 0 };
    }

    let cueInMs = 0;
    const dur = Math.max(1000, Number(state.track.durationMs) || 0);
    if (isFresh) {
      const offMs = Math.max(0, Number(state.playback.trackOffsetMs) || 0);
      if (offMs > 1500) {
        if (dur - offMs < 3000 && state.playback.trackEndsAtMs) {
          // Skip tiny sliver at very end of track and start next cleanly
          state = resolveBroadcastState(db, Number(state.playback.trackEndsAtMs) + 500);
          if (!state?.onAir || !state.track || !state.playback) {
            liqHasCursor = false;
            liqCursorEndMs = 0;
            liqResetPending = false;
            return { state, cueId: '', cueInMs: 0 };
          }
        } else {
          cueInMs = offMs;
        }
      }
    }

    const activeDur = Math.max(1000, Number(state.track.durationMs) || 0);
    const endsAtMs = Number(state.playback.trackEndsAtMs) || targetMs + activeDur;
    liqCursorEndMs = endsAtMs > targetMs ? endsAtMs : targetMs + activeDur;
    liqHasCursor = true;
    liqResetPending = false;
    liqFlushPending = false;

    liqCueSeq += 1;
    if (cuedReqId > 0) {
      liqCuedRequestSeqs.delete(cuedReqId);
      liqCuedRequestSeqs.set(cuedReqId, liqCueSeq);
      if (liqCuedRequestSeqs.size > 50) {
        const first = liqCuedRequestSeqs.keys().next().value;
        liqCuedRequestSeqs.delete(first);
      }
    }
    const cueId = `${nowMs}-${liqCueSeq}`;
    liqPendingCues.set(cueId, {
      state,
      cueInMs,
      adminRev: liqAdminRev,
      slotKey: buildSlotKey(state),
      reqId: cuedReqId,
    });
    if (liqPendingCues.size > 12) {
      const oldestKey = liqPendingCues.keys().next().value;
      liqPendingCues.delete(oldestKey);
    }

    return { state, cueId, cueInMs };
  }

  function parseCueSeq(cueId) {
    const str = String(cueId || '');
    const idx = str.lastIndexOf('-');
    if (idx === -1) return 0;
    return Number(str.slice(idx + 1)) || 0;
  }

  function releasePrefetchedRequestsAfter(cueKey) {
    const afterSeq = parseCueSeq(cueKey) || liqLiveCueSeq;
    for (const [reqId, seq] of liqCuedRequestSeqs.entries()) {
      if (seq > afterSeq) {
        liqCuedRequestSeqs.delete(reqId);
      }
    }
  }

  function getLiquidsoapPollAction(currentCueId = '', nowMs = Date.now()) {
    if (liqFlushPending) {
      liqFlushPending = false;
      liqResetPending = true;
      releasePrefetchedRequestsAfter(currentCueId);
      return 'FLUSH';
    }
    const cueKey = String(currentCueId || '');
    if (cueKey) {
      const skippedRev = liqSkippedCueRev.get(cueKey);
      if (skippedRev !== undefined && skippedRev >= liqAdminRev) {
        return 'OK';
      }
    }

    const nowState = resolveBroadcastState(db, nowMs);
    const nowSlotKey = buildSlotKey(nowState);

    let shouldSkip = false;
    if (liqLiveState && liqAdminRev > liqLiveAdminRev) {
      shouldSkip = true;
    } else if (liqLiveSlotKey && liqLiveSlotKey !== nowSlotKey) {
      if (!liqLiveSlotKey.startsWith('req:') || nowSlotKey.startsWith('req:')) {
        shouldSkip = true;
      }
    }

    if (shouldSkip) {
      if (cueKey) {
        liqSkippedCueRev.delete(cueKey);
        liqSkippedCueRev.set(cueKey, liqAdminRev);
        if (liqSkippedCueRev.size > 20) {
          const oldest = liqSkippedCueRev.keys().next().value;
          liqSkippedCueRev.delete(oldest);
        }
      }
      liqResetPending = true;
      releasePrefetchedRequestsAfter(cueKey);
      return 'SKIP';
    }
    return 'OK';
  }

  function reportLiquidsoapTrackStarted({ cueId, trackId, delayMs } = {}) {
    const now = Date.now();
    const cueEntry = cueId ? liqPendingCues.get(String(cueId)) : null;
    let snap = cueEntry?.state || null;
    const cueInMs = cueEntry?.cueInMs || 0;
    const cueAdminRev = cueEntry?.adminRev ?? liqAdminRev;
    const cueSlotKey = cueEntry?.slotKey || '';
    if (!snap && trackId) {
      snap = resolveBroadcastState(db, now);
      if (snap?.track?.id !== Number(trackId)) {
        const tr = db.prepare('SELECT * FROM tracks WHERE id = ?').get(Number(trackId));
        if (tr) {
          snap = {
            onAir: true,
            serverTimeMs: now,
            serverTimeIso: new Date(now).toISOString(),
            isFallback: false,
            isRequest: false,
            request: null,
            playlist: {
              id: snap?.playlist?.id ?? null,
              name: snap?.playlist?.name || 'Live Stream',
              description: snap?.playlist?.description || '',
              playMode: snap?.playlist?.playMode || 'loop',
              isFallback: Boolean(snap?.playlist?.isFallback),
              shuffle: Boolean(snap?.playlist?.shuffle),
              totalDurationMs: Number(tr.duration_ms) || 0,
              trackCount: snap?.playlist?.trackCount || 1,
            },
            schedule: snap?.schedule || null,
            track: {
              id: tr.id,
              title: tr.title,
              artist: tr.artist,
              album: tr.album,
              durationMs: Number(tr.duration_ms) || 0,
              mimeType: tr.mime_type,
              streamUrl: `/api/tracks/${tr.id}/stream`,
              isJingle: Boolean(tr.is_jingle),
              jingleRole: tr.is_jingle ? 'Station ID' : null,
              likesCount: Number(tr.likes_count) || 0,
              loudnessGain: Number(tr.loudness_gain) || 1.0,
            },
            playback: {
              trackIndex: 0,
              totalTracks: 1,
              trackOffsetMs: 0,
              trackStartedAtMs: now,
              trackEndsAtMs: now + (Number(tr.duration_ms) || 0),
              cycleNumber: 1,
              playlistElapsedMs: 0,
            },
            upNext: snap?.upNext || [],
            nextBroadcast: snap?.nextBroadcast || null,
            nextTransitionMs: null,
          };
        }
      }
    }
    if (!snap?.onAir || !snap.track) return false;

    const startedSeq = parseCueSeq(cueId);
    if (startedSeq > liqLiveCueSeq) {
      liqLiveCueSeq = startedSeq;
    }
    if (cueEntry?.reqId) {
      liqAiredRequestIds.add(cueEntry.reqId);
      if (liqAiredRequestIds.size > 50) {
        const oldest = liqAiredRequestIds.values().next().value;
        liqAiredRequestIds.delete(oldest);
      }
    }
    if (liqDelayTimer) {
      clearTimeout(liqDelayTimer);
      liqDelayTimer = null;
    }
    liqGen += 1;
    const timerGen = liqGen;

    const parsedDelay =
      delayMs !== undefined && delayMs !== null && Number.isFinite(Number(delayMs))
        ? Math.max(0, Math.min(10000, Number(delayMs)))
        : Math.max(0, Math.min(10000, Number(process.env.ICECAST_BUFFER_MS ?? 1500) || 0));

    const applySnapshot = () => {
      const applyNow = Date.now();
      const dur = Math.max(1000, Number(snap.track.durationMs) || 0);
      const effectiveOffset = cueInMs > 0 && cueInMs < dur ? cueInMs : 0;
      const effectiveStart = applyNow - effectiveOffset;
      liqLiveState = {
        ...snap,
        playback: {
          ...snap.playback,
          trackOffsetMs: effectiveOffset,
          trackStartedAtMs: effectiveStart,
          trackEndsAtMs: effectiveStart + dur,
          playlistElapsedMs: effectiveOffset,
        },
        nextTransitionMs: null,
      };
      liqLiveAdminRev = cueAdminRev;
      liqLiveSlotKey = cueSlotKey || buildSlotKey(liqLiveState);
      lastTrackSignature = `${liqLiveState.playlist?.id}:${liqLiveState.track.id}:${effectiveStart}`;
      broadcastState('transition');
    };

    if (parsedDelay <= 0) {
      applySnapshot();
    } else {
      liqDelayTimer = setTimeout(() => {
        liqDelayTimer = null;
        if (liqGen !== timerGen) return;
        applySnapshot();
      }, parsedDelay);
    }
    return true;
  }

  function sendSse(res, event, data) {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  function recordPlayHistory(state) {
    if (!state?.onAir || !state.track || !state.playback) return;
    const trackId = state.track.id;
    const startedAtMs = Math.round(state.playback.trackStartedAtMs);
    const last = db
      .prepare('SELECT track_id, started_at_ms FROM play_history ORDER BY id DESC LIMIT 1')
      .get();
    if (
      last &&
      last.track_id === trackId &&
      Math.abs(Number(last.started_at_ms) - startedAtMs) <= 2000
    ) {
      return;
    }

    db.prepare(`
      INSERT INTO play_history (
        track_id, playlist_id, title, artist, playlist_name, started_at_ms, is_request, listener_name, is_jingle
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trackId,
      state.playlist?.id ?? null,
      state.track.title,
      state.track.artist,
      state.playlist?.name || '',
      startedAtMs,
      state.isRequest ? 1 : 0,
      state.request?.listenerName || '',
      state.track.isJingle ? 1 : 0
    );

    db.prepare('UPDATE tracks SET play_count = play_count + 1 WHERE id = ?').run(trackId);
    db.prepare(
      'DELETE FROM play_history WHERE id NOT IN (SELECT id FROM play_history ORDER BY id DESC LIMIT 200)'
    ).run();
  }

  function broadcastState(reason = 'tick') {
    const state = buildFullState(Date.now());
    recordPlayHistory(state);
    for (const res of clients) {
      try {
        sendSse(res, 'broadcast_state', { ...state, reason });
      } catch {
        clients.delete(res);
      }
    }
    scheduleNextTick(state);
    return state;
  }

  function scheduleNextTick(currentState) {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const now = Date.now();
    let delayMs = 15000; // Heartbeat every 15s for clock sync

    if (currentState?.nextTransitionMs && currentState.nextTransitionMs > now) {
      const untilTransition = currentState.nextTransitionMs - now + 40; // +40ms to land cleanly past boundary
      delayMs = Math.min(delayMs, Math.max(100, untilTransition));
    }

    timer = setTimeout(() => {
      const nowState = buildFullState(Date.now());
      const sig = nowState.onAir
        ? `${nowState.playlist.id}:${nowState.track.id}:${nowState.playback.trackStartedAtMs}`
        : `off:${nowState.nextBroadcast?.startMs || 'none'}`;
      const reason = sig !== lastTrackSignature ? 'transition' : 'heartbeat';
      lastTrackSignature = sig;
      broadcastState(reason);
    }, delayMs);
  }

  function addClient(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    clients.add(res);
    const cleanup = () => {
      clients.delete(res);
      broadcastListenerCount();
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
    res.on('close', cleanup);

    try {
      const state = buildFullState(Date.now());
      sendSse(res, 'broadcast_state', { ...state, reason: 'initial' });
      broadcastListenerCount();
    } catch {
      clients.delete(res);
    }
  }

  function broadcastListenerCount() {
    const count = clients.size;
    for (const res of clients) {
      try {
        sendSse(res, 'listener_count', { listenerCount: count });
      } catch {
        clients.delete(res);
      }
    }
  }

  function notifyAdminChange(mode = 'skip') {
    lastTrackSignature = '';
    liqResetPending = true;
    liqGen += 1;
    if (liqDelayTimer) {
      clearTimeout(liqDelayTimer);
      liqDelayTimer = null;
    }
    if (mode === 'flush') {
      liqFlushPending = true;
    } else {
      liqAdminRev += 1;
    }
    const st = getStationSettings();
    if (st.broadcast_mode !== 'icecast') {
      liqLiveState = null;
      liqLiveSlotKey = '';
    }
    if (typeof onAdminChange === 'function') {
      try {
        onAdminChange();
      } catch {
        // ignore callback errors
      }
    }
    return broadcastState('admin_update');
  }

  function notifyTrackLiked(trackId, likesCount) {
    for (const res of clients) {
      try {
        sendSse(res, 'track_liked', { trackId, likesCount });
      } catch {
        clients.delete(res);
      }
    }
  }

  function start() {
    const initial = buildFullState(Date.now());
    lastTrackSignature = initial.onAir
      ? `${initial.playlist?.id}:${initial.track?.id}:${initial.playback?.trackStartedAtMs}`
      : `off:${initial.nextBroadcast?.startMs || 'none'}`;
    recordPlayHistory(initial);
    scheduleNextTick(initial);
  }

  function stop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (liqDelayTimer) {
      clearTimeout(liqDelayTimer);
      liqDelayTimer = null;
    }
    liqGen += 1;
    for (const res of clients) {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
    clients.clear();
  }

  return {
    start,
    stop,
    addClient,
    buildFullState,
    notifyAdminChange,
    notifyTrackLiked,
    getStationSettings,
    getNextLiquidsoapCue,
    getLiquidsoapPollAction,
    reportLiquidsoapTrackStarted,
    setOnAdminChange(fn) {
      onAdminChange = fn;
    },
  };
}
