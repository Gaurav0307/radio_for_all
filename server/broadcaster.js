import { resolveBroadcastState } from './scheduler.js';

export function createBroadcaster(db) {
  const clients = new Set();
  let timer = null;
  let lastTrackSignature = '';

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
    const state = resolveBroadcastState(db, nowMs);
    return {
      ...state,
      station: getStationSettings(),
      listenerCount: clients.size,
    };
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
    const state = buildFullState(Date.now());
    sendSse(res, 'broadcast_state', { ...state, reason: 'initial' });
    broadcastListenerCount();

    req.on('close', () => {
      clients.delete(res);
      broadcastListenerCount();
    });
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

  function notifyAdminChange() {
    lastTrackSignature = '';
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
    recordPlayHistory(initial);
    scheduleNextTick(initial);
  }

  function stop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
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
  };
}
