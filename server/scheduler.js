/**
 * Deterministic radio broadcast scheduler.
 * Evaluates exact date schedules, weekly/daily recurring schedules,
 * overnight windows, Play Once vs Play in a Loop modes, and 24/7 fallback playlists.
 */

export function formatLocalDate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function formatLocalTime(date) {
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

export function parseTimeToMinutes(hhmm) {
  if (!hhmm || typeof hhmm !== 'string') return 0;
  const [hStr, mStr] = hhmm.split(':');
  const h = Number(hStr);
  const m = Number(mStr);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return 0;
  return h * 60 + m;
}

export function localDateAtTime(dateStr, hhmm) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = (hhmm || '00:00').split(':').map(Number);
  return new Date(y, m - 1, d, hh || 0, mm || 0, 0, 0).getTime();
}

export function addDaysToDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d + deltaDays, 12, 0, 0, 0);
  return formatLocalDate(dt);
}

export function parseDaysOfWeek(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map(Number).filter((n) => n >= 0 && n <= 6);
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map(Number).filter((n) => n >= 0 && n <= 6)
      : [];
  } catch {
    return [];
  }
}

export function loadPlaylistsWithDetails(db) {
  const playlists = db
    .prepare('SELECT * FROM playlists ORDER BY is_fallback ASC, id DESC')
    .all();

  const tracksStmt = db.prepare(`
    SELECT pt.id AS entry_id, pt.position, t.*
    FROM playlist_tracks pt
    JOIN tracks t ON t.id = pt.track_id
    WHERE pt.playlist_id = ?
    ORDER BY pt.position ASC, pt.id ASC
  `);

  const schedulesStmt = db.prepare(`
    SELECT * FROM schedules
    WHERE playlist_id = ?
    ORDER BY id ASC
  `);

  const trackByIdStmt = db.prepare('SELECT * FROM tracks WHERE id = ?');
  const jingleCfg = loadJingleSettings(db);

  return playlists.map((p) => {
    const tracks = tracksStmt.all(p.id);
    const introJingle = p.intro_jingle_id ? trackByIdStmt.get(p.intro_jingle_id) || null : null;
    const playableTracks = tracks.filter((t) => (Number(t.duration_ms) || 0) > 0);
    const baseTracksDurationMs = playableTracks.reduce(
      (sum, t) => sum + (Number(t.duration_ms) || 0),
      0
    );
    const introDurationMs =
      introJingle && Number(introJingle.duration_ms) > 0 ? Number(introJingle.duration_ms) : 0;

    const everyN =
      Number(p.jingle_every_n) > 0 ? Number(p.jingle_every_n) : jingleCfg.globalInterval || 0;
    const bumperTrack =
      jingleCfg.defaultJingle && Number(jingleCfg.defaultJingle.duration_ms) > 0
        ? jingleCfg.defaultJingle
        : introJingle && Number(introJingle.duration_ms) > 0
          ? introJingle
          : null;
    let bumperDurationMs = 0;
    if (everyN > 0 && bumperTrack && playableTracks.length > 0) {
      const maxIdx = p.play_mode === 'once' ? playableTracks.length - 1 : playableTracks.length;
      bumperDurationMs = Math.floor(maxIdx / everyN) * Number(bumperTrack.duration_ms);
    }

    const totalDurationMs =
      baseTracksDurationMs > 0 ? baseTracksDurationMs + introDurationMs + bumperDurationMs : 0;
    const schedules = schedulesStmt.all(p.id).map((s) => ({
      ...s,
      days_of_week: parseDaysOfWeek(s.days_of_week),
    }));
    return {
      ...p,
      tracks,
      introJingle,
      totalDurationMs,
      schedules,
    };
  });
}

function scheduleMatchesDateStr(schedule, dateStr) {
  if (schedule.schedule_type === 'date') {
    return schedule.specific_date === dateStr;
  }
  if (schedule.schedule_type === 'daily') {
    return true;
  }
  if (schedule.schedule_type === 'weekly') {
    const [y, m, d] = dateStr.split('-').map(Number);
    const dow = new Date(y, m - 1, d, 12, 0, 0, 0).getDay();
    const days = Array.isArray(schedule.days_of_week)
      ? schedule.days_of_week
      : parseDaysOfWeek(schedule.days_of_week);
    return days.includes(dow);
  }
  return false;
}

export function computeSlotWindow(schedule, anchorDateStr, playlist) {
  const startMs = localDateAtTime(anchorDateStr, schedule.start_time);
  const startMin = parseTimeToMinutes(schedule.start_time);
  let endMs;

  if (schedule.end_time) {
    const endMin = parseTimeToMinutes(schedule.end_time);
    if (endMin > startMin) {
      endMs = localDateAtTime(anchorDateStr, schedule.end_time);
    } else if (endMin < startMin) {
      // Overnight schedule: ends on the following calendar day
      endMs = localDateAtTime(addDaysToDateStr(anchorDateStr, 1), schedule.end_time);
    } else {
      // Equal start/end means 24h block
      endMs = startMs + 24 * 60 * 60 * 1000;
    }
  } else if (playlist.play_mode === 'once') {
    endMs = startMs + playlist.totalDurationMs;
  } else {
    // Loop playlist with no explicit end_time runs until end of that day
    endMs = localDateAtTime(addDaysToDateStr(anchorDateStr, 1), '00:00');
  }

  return { startMs, endMs };
}

function priorityRank(scheduleType) {
  if (scheduleType === 'date') return 3;
  if (scheduleType === 'weekly') return 2;
  if (scheduleType === 'daily') return 1;
  return 0;
}

function loadJingleSettings(db) {
  const rows = db
    .prepare(
      "SELECT key, value FROM station_settings WHERE key IN ('default_jingle_id', 'jingle_interval_tracks')"
    )
    .all();
  const map = {};
  for (const r of rows) map[r.key] = r.value;
  const defaultJingleId = Number(map.default_jingle_id) || 0;
  const globalInterval = Math.max(0, Number(map.jingle_interval_tracks) || 0);
  const defaultJingle = defaultJingleId
    ? db.prepare('SELECT * FROM tracks WHERE id = ?').get(defaultJingleId) || null
    : null;
  return { defaultJingle, globalInterval };
}

export function seededShuffle(items, seedInt) {
  const copy = [...items];
  let s = (Number(seedInt) >>> 0) || 1;
  for (let i = copy.length - 1; i > 0; i--) {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

function computeCycleSeed(playlistId, slotStartMs, cycleNumber) {
  const a = Math.imul(Number(playlistId) || 1, 2654435761) >>> 0;
  const b = Math.floor((Number(slotStartMs) || 0) / 1000) >>> 0;
  const c = Math.imul(Number(cycleNumber) || 1, 374761393) >>> 0;
  return (a ^ b ^ c) >>> 0 || 1;
}

function buildPlaylistCycleSequence(playlist, jingleConfig, slotStartMs = 0, cycleNumber = 1) {
  let playableTracks = playlist.tracks.filter((t) => (Number(t.duration_ms) || 0) > 0);
  if (playableTracks.length === 0) return { intro: null, cycle: [] };

  if (playlist.shuffle && playableTracks.length > 1) {
    playableTracks = seededShuffle(
      playableTracks,
      computeCycleSeed(playlist.id, slotStartMs, cycleNumber)
    );
  }

  const intro =
    playlist.introJingle && Number(playlist.introJingle.duration_ms) > 0
      ? { ...playlist.introJingle, _isJingleItem: true, _jingleRole: 'Show Intro' }
      : null;

  const everyN =
    Number(playlist.jingle_every_n) > 0
      ? Number(playlist.jingle_every_n)
      : jingleConfig?.globalInterval || 0;

  const bumperSource =
    (jingleConfig?.defaultJingle && Number(jingleConfig.defaultJingle.duration_ms) > 0
      ? jingleConfig.defaultJingle
      : null) ||
    (playlist.introJingle && Number(playlist.introJingle.duration_ms) > 0
      ? playlist.introJingle
      : null);

  const cycle = [];
  for (let i = 0; i < playableTracks.length; i++) {
    const t = playableTracks[i];
    cycle.push({
      ...t,
      _isJingleItem: Boolean(t.is_jingle),
      _jingleRole: t.is_jingle ? 'Station Jingle' : null,
    });
    const isLast = i === playableTracks.length - 1;
    if (
      everyN > 0 &&
      bumperSource &&
      (i + 1) % everyN === 0 &&
      !(playlist.play_mode === 'once' && isLast)
    ) {
      cycle.push({
        ...bumperSource,
        _isJingleItem: true,
        _jingleRole: 'Station ID',
      });
    }
  }

  return { intro, cycle };
}

function resolveTrackAtElapsed(playlist, elapsedMs, nowMs, jingleConfig, slotStartMs = 0) {
  const { intro, cycle: baseCycle } = buildPlaylistCycleSequence(playlist, jingleConfig, slotStartMs, 1);
  if (baseCycle.length === 0) return null;

  const introDurationMs = intro ? Number(intro.duration_ms) : 0;
  const cycleDurationMs = baseCycle.reduce((s, t) => s + Number(t.duration_ms), 0);
  if (cycleDurationMs <= 0) return null;

  const totalOnceDurationMs = introDurationMs + cycleDurationMs;
  if (playlist.play_mode === 'once' && elapsedMs >= totalOnceDurationMs) {
    return null;
  }

  if (intro && elapsedMs < introDurationMs) {
    const remainingInTrackMs = introDurationMs - elapsedMs;
    return {
      track: intro,
      trackIndex: 0,
      totalTracks: baseCycle.length + 1,
      trackOffsetMs: elapsedMs,
      trackEndsAtMs: nowMs + remainingInTrackMs,
      cycleNumber: 1,
      nextTrack: baseCycle[0] || null,
      totalDurationMs: totalOnceDurationMs,
      playlistElapsedMs: elapsedMs,
      sequence: [intro, ...baseCycle],
      nextCycleSequence: playlist.play_mode === 'loop'
        ? buildPlaylistCycleSequence(playlist, jingleConfig, slotStartMs, 2).cycle
        : [],
      sequenceIndex: 0,
      isJingle: true,
      jingleRole: intro._jingleRole,
    };
  }

  const bodyElapsed = Math.max(0, elapsedMs - introDurationMs);
  const cycleNumber =
    playlist.play_mode === 'loop' ? Math.floor(bodyElapsed / cycleDurationMs) + 1 : 1;
  const { cycle } =
    cycleNumber === 1 || !playlist.shuffle
      ? { cycle: baseCycle }
      : buildPlaylistCycleSequence(playlist, jingleConfig, slotStartMs, cycleNumber);
  const nextCycleSequence =
    playlist.play_mode === 'loop'
      ? playlist.shuffle
        ? buildPlaylistCycleSequence(playlist, jingleConfig, slotStartMs, cycleNumber + 1).cycle
        : baseCycle
      : [];

  const effectiveElapsedMs =
    playlist.play_mode === 'loop'
      ? ((bodyElapsed % cycleDurationMs) + cycleDurationMs) % cycleDurationMs
      : bodyElapsed;

  let acc = 0;
  for (let i = 0; i < cycle.length; i++) {
    const track = cycle[i];
    const dur = Number(track.duration_ms);
    if (effectiveElapsedMs < acc + dur) {
      const trackOffsetMs = effectiveElapsedMs - acc;
      const remainingInTrackMs = dur - trackOffsetMs;
      const nextTrack =
        i + 1 < cycle.length
          ? cycle[i + 1]
          : playlist.play_mode === 'loop'
            ? nextCycleSequence[0] || cycle[0]
            : null;
      return {
        track,
        trackIndex: i,
        totalTracks: cycle.length,
        trackOffsetMs,
        trackEndsAtMs: nowMs + remainingInTrackMs,
        cycleNumber,
        nextTrack,
        totalDurationMs: playlist.play_mode === 'once' ? totalOnceDurationMs : cycleDurationMs,
        playlistElapsedMs: effectiveElapsedMs,
        sequence: cycle,
        nextCycleSequence,
        sequenceIndex: i,
        isJingle: Boolean(track._isJingleItem),
        jingleRole: track._jingleRole || null,
      };
    }
    acc += dur;
  }

  return null;
}

export function getNextScheduledSlotStart(playlists, nowMs, horizonHours = 48) {
  const nowDate = new Date(nowMs);
  const todayStr = formatLocalDate(nowDate);
  const daysToCheck = Math.floor(horizonHours / 24) + 2;

  let earliest = null;

  for (const playlist of playlists) {
    if (!playlist.is_active || playlist.totalDurationMs <= 0) continue;
    for (const sched of playlist.schedules) {
      if (!sched.enabled) continue;
      for (let d = 0; d < daysToCheck; d++) {
        const candidateDateStr = addDaysToDateStr(todayStr, d);
        if (!scheduleMatchesDateStr(sched, candidateDateStr)) continue;
        const { startMs } = computeSlotWindow(sched, candidateDateStr, playlist);
        if (startMs > nowMs && (!earliest || startMs < earliest.startMs)) {
          earliest = {
            startMs,
            playlist,
            schedule: sched,
            dateStr: candidateDateStr,
          };
        }
      }
    }
  }

  return earliest;
}

export function resolveBroadcastState(db, nowMs = Date.now()) {
  const playlists = loadPlaylistsWithDetails(db);
  const jingleConfig = loadJingleSettings(db);
  const nowDate = new Date(nowMs);
  const todayStr = formatLocalDate(nowDate);
  const yesterdayStr = addDaysToDateStr(todayStr, -1);

  const queuedRequests = db
    .prepare(`
      SELECT sr.*, t.filename, t.original_name, t.title AS track_title, t.artist AS track_artist,
             t.album AS track_album, t.duration_ms AS track_duration_ms, t.mime_type AS track_mime_type,
             t.likes_count AS track_likes_count, COALESCE(t.loudness_gain, 1.0) AS track_loudness_gain
      FROM song_requests sr
      JOIN tracks t ON t.id = sr.track_id
      WHERE sr.status = 'queued' AND sr.play_at_ms IS NOT NULL AND sr.ends_at_ms IS NOT NULL
      ORDER BY sr.play_at_ms ASC, sr.id ASC
    `)
    .all();

  const activeRequest = queuedRequests.find(
    (r) => nowMs >= Number(r.play_at_ms) && nowMs < Number(r.ends_at_ms)
  );
  const upcomingRequests = queuedRequests.filter((r) => Number(r.play_at_ms) > nowMs);
  const nextSlot = getNextScheduledSlotStart(playlists, nowMs, 72);

  if (activeRequest) {
    const trackOffsetMs = nowMs - Number(activeRequest.play_at_ms);
    const endsAtMs = Number(activeRequest.ends_at_ms);
    const transitionPoints = [endsAtMs];
    if (nextSlot && nextSlot.startMs > nowMs) transitionPoints.push(nextSlot.startMs);
    if (upcomingRequests[0]) transitionPoints.push(Number(upcomingRequests[0].play_at_ms));

    return {
      onAir: true,
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
      isFallback: false,
      isRequest: true,
      request: {
        id: activeRequest.id,
        listenerName: activeRequest.listener_name,
        dedicationNote: activeRequest.dedication_note,
        playAtMs: Number(activeRequest.play_at_ms),
        endsAtMs,
      },
      playlist: {
        id: null,
        name: 'Listener Song Request',
        description: activeRequest.dedication_note
          ? `Dedicated by ${activeRequest.listener_name}: "${activeRequest.dedication_note}"`
          : `Requested by ${activeRequest.listener_name}`,
        playMode: 'once',
        isFallback: false,
        totalDurationMs: Number(activeRequest.track_duration_ms),
        trackCount: 1,
      },
      schedule: null,
      track: {
        id: activeRequest.track_id,
        title: activeRequest.track_title,
        artist: activeRequest.track_artist,
        album: activeRequest.track_album,
        durationMs: Number(activeRequest.track_duration_ms),
        mimeType: activeRequest.track_mime_type,
        streamUrl: `/api/tracks/${activeRequest.track_id}/stream`,
        isJingle: false,
        jingleRole: null,
        likesCount: Number(activeRequest.track_likes_count) || 0,
        loudnessGain: Number(activeRequest.track_loudness_gain) || 1.0,
      },
      playback: {
        trackIndex: 0,
        totalTracks: 1,
        trackOffsetMs,
        trackStartedAtMs: Number(activeRequest.play_at_ms),
        trackEndsAtMs: endsAtMs,
        cycleNumber: 1,
        playlistElapsedMs: trackOffsetMs,
      },
      upNext: upcomingRequests.slice(0, 4).map((r) => ({
        id: r.track_id,
        title: r.track_title,
        artist: r.track_artist,
        durationMs: Number(r.track_duration_ms),
        isRequest: true,
        listenerName: r.listener_name,
      })),
      nextBroadcast: nextSlot
        ? {
            startMs: nextSlot.startMs,
            playlistId: nextSlot.playlist.id,
            playlistName: nextSlot.playlist.name,
            playMode: nextSlot.playlist.play_mode,
            scheduleType: nextSlot.schedule.schedule_type,
          }
        : null,
      nextTransitionMs: Math.min(...transitionPoints),
    };
  }

  const activeCandidates = [];

  for (const playlist of playlists) {
    if (!playlist.is_active || playlist.totalDurationMs <= 0) continue;

    for (const sched of playlist.schedules) {
      if (!sched.enabled) continue;

      for (const anchorDateStr of [yesterdayStr, todayStr]) {
        if (!scheduleMatchesDateStr(sched, anchorDateStr)) continue;
        const { startMs, endMs } = computeSlotWindow(sched, anchorDateStr, playlist);
        if (nowMs >= startMs && nowMs < endMs) {
          const elapsedMs = nowMs - startMs;
          const resolved = resolveTrackAtElapsed(playlist, elapsedMs, nowMs, jingleConfig, startMs);
          if (resolved) {
            activeCandidates.push({
              rank: priorityRank(sched.schedule_type),
              startMs,
              endMs,
              playlist,
              schedule: sched,
              resolved,
              isFallback: false,
            });
          }
        }
      }
    }
  }

  activeCandidates.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (b.startMs !== a.startMs) return b.startMs - a.startMs;
    return b.playlist.id - a.playlist.id;
  });

  let chosen = activeCandidates[0] || null;

  // Fall back to 24/7 fallback playlist if no scheduled slot is active
  if (!chosen) {
    const fallbackPlaylist = playlists.find(
      (p) => p.is_active && p.is_fallback && p.totalDurationMs > 0
    );
    if (fallbackPlaylist) {
      const anchorMs =
        fallbackPlaylist.play_mode === 'once'
          ? Number(fallbackPlaylist.updated_at) || 0
          : 0;
      const elapsedMs = Math.max(0, nowMs - anchorMs);
      const resolved = resolveTrackAtElapsed(fallbackPlaylist, elapsedMs, nowMs, jingleConfig, anchorMs);
      if (resolved) {
        chosen = {
          rank: 0,
          startMs: anchorMs,
          endMs: null,
          playlist: fallbackPlaylist,
          schedule: null,
          resolved,
          isFallback: true,
        };
      }
    }
  }

  if (!chosen) {
    const transitionCandidates = [];
    if (nextSlot) transitionCandidates.push(nextSlot.startMs);
    if (upcomingRequests[0]) transitionCandidates.push(Number(upcomingRequests[0].play_at_ms));
    return {
      onAir: false,
      serverTimeMs: nowMs,
      serverTimeIso: new Date(nowMs).toISOString(),
      nextBroadcast: nextSlot
        ? {
            startMs: nextSlot.startMs,
            playlistId: nextSlot.playlist.id,
            playlistName: nextSlot.playlist.name,
            playMode: nextSlot.playlist.play_mode,
            scheduleType: nextSlot.schedule.schedule_type,
          }
        : null,
      nextTransitionMs:
        transitionCandidates.length > 0 ? Math.min(...transitionCandidates) : null,
    };
  }

  const { resolved, playlist, schedule, startMs, endMs, isFallback } = chosen;

  // Next transition is whichever comes earliest: track ends, slot ends, queued request starts, or higher/equal priority scheduled slot starts
  const transitionPoints = [resolved.trackEndsAtMs];
  if (endMs && endMs > nowMs) transitionPoints.push(endMs);
  if (playlist.play_mode === 'once') {
    const onceEnd = startMs + resolved.totalDurationMs;
    if (onceEnd > nowMs) transitionPoints.push(onceEnd);
  }
  if (nextSlot && nextSlot.startMs > nowMs) {
    transitionPoints.push(nextSlot.startMs);
  }
  if (upcomingRequests[0]) {
    transitionPoints.push(Number(upcomingRequests[0].play_at_ms));
  }
  const nextTransitionMs = Math.min(...transitionPoints);

  // Build upcoming queue: upcoming listener requests + next tracks in active show sequence
  const seq = resolved.sequence || [];
  const upNext = [];
  for (const r of upcomingRequests.slice(0, 2)) {
    upNext.push({
      id: r.track_id,
      title: r.track_title,
      artist: r.track_artist,
      durationMs: Number(r.track_duration_ms),
      isRequest: true,
      listenerName: r.listener_name,
    });
  }
  const nextSeq = resolved.nextCycleSequence || seq;
  const maxUpNext = Math.min(5 - upNext.length, Math.max(0, seq.length - 1));
  for (let offset = 1; offset <= maxUpNext; offset++) {
    const idx = resolved.sequenceIndex + offset;
    if (idx < seq.length) {
      upNext.push(seq[idx]);
    } else if (playlist.play_mode === 'loop' && nextSeq.length > 0) {
      upNext.push(nextSeq[(idx - seq.length) % nextSeq.length]);
    }
  }

  return {
    onAir: true,
    serverTimeMs: nowMs,
    serverTimeIso: new Date(nowMs).toISOString(),
    isFallback,
    isRequest: false,
    playlist: {
      id: playlist.id,
      name: playlist.name,
      description: playlist.description,
      playMode: playlist.play_mode,
      isFallback: Boolean(playlist.is_fallback),
      shuffle: Boolean(playlist.shuffle),
      totalDurationMs: resolved.totalDurationMs,
      trackCount: resolved.totalTracks,
    },
    schedule: schedule
      ? {
          id: schedule.id,
          scheduleType: schedule.schedule_type,
          specificDate: schedule.specific_date,
          daysOfWeek: schedule.days_of_week,
          startTime: schedule.start_time,
          endTime: schedule.end_time,
          slotStartMs: startMs,
          slotEndMs: endMs,
        }
      : null,
    track: {
      id: resolved.track.id,
      title: resolved.track.title,
      artist: resolved.track.artist,
      album: resolved.track.album,
      durationMs: Number(resolved.track.duration_ms),
      mimeType: resolved.track.mime_type,
      streamUrl: `/api/tracks/${resolved.track.id}/stream`,
      isJingle: Boolean(resolved.isJingle),
      jingleRole: resolved.jingleRole || null,
      likesCount: Number(resolved.track.likes_count) || 0,
      loudnessGain: Number(resolved.track.loudness_gain) || 1.0,
    },
    playback: {
      trackIndex: resolved.trackIndex,
      totalTracks: resolved.totalTracks,
      trackOffsetMs: resolved.trackOffsetMs,
      trackStartedAtMs: nowMs - resolved.trackOffsetMs,
      trackEndsAtMs: resolved.trackEndsAtMs,
      cycleNumber: resolved.cycleNumber,
      playlistElapsedMs: resolved.playlistElapsedMs,
    },
    upNext: upNext.map((t) => ({
      id: t.id,
      title: t.title,
      artist: t.artist,
      durationMs: Number(t.duration_ms),
      isJingle: Boolean(t._isJingleItem),
      jingleRole: t._jingleRole || null,
      isRequest: Boolean(t.isRequest),
      listenerName: t.listenerName || null,
    })),
    nextBroadcast: nextSlot
      ? {
          startMs: nextSlot.startMs,
          playlistId: nextSlot.playlist.id,
          playlistName: nextSlot.playlist.name,
          playMode: nextSlot.playlist.play_mode,
          scheduleType: nextSlot.schedule.schedule_type,
        }
      : null,
    nextTransitionMs,
  };
}

export function getUpcomingScheduleOccurrences(db, nowMs = Date.now(), daysAhead = 7) {
  const playlists = loadPlaylistsWithDetails(db);
  const nowDate = new Date(nowMs);
  const todayStr = formatLocalDate(nowDate);
  const occurrences = [];

  for (let d = -1; d < daysAhead; d++) {
    const dateStr = addDaysToDateStr(todayStr, d);
    for (const playlist of playlists) {
      if (!playlist.is_active || playlist.totalDurationMs <= 0) continue;
      for (const sched of playlist.schedules) {
        if (!sched.enabled) continue;
        if (!scheduleMatchesDateStr(sched, dateStr)) continue;
        const { startMs, endMs } = computeSlotWindow(sched, dateStr, playlist);
        if (endMs <= nowMs) continue;
        occurrences.push({
          dateStr,
          startMs,
          endMs,
          isCurrentlyActive: nowMs >= startMs && nowMs < endMs,
          playlistId: playlist.id,
          playlistName: playlist.name,
          description: playlist.description,
          playMode: playlist.play_mode,
          trackCount: playlist.tracks.length,
          totalDurationMs: playlist.totalDurationMs,
          scheduleId: sched.id,
          scheduleType: sched.schedule_type,
          startTime: sched.start_time,
          endTime: sched.end_time,
          daysOfWeek: sched.days_of_week,
          specificDate: sched.specific_date,
        });
      }
    }
  }

  occurrences.sort((a, b) => a.startMs - b.startMs || b.playlistId - a.playlistId);
  return occurrences;
}

export function detectScheduleConflicts(db, daysAhead = 14) {
  const occurrences = getUpcomingScheduleOccurrences(db, Date.now(), daysAhead);
  const conflicts = [];

  for (let i = 0; i < occurrences.length; i++) {
    for (let j = i + 1; j < occurrences.length; j++) {
      const a = occurrences[i];
      const b = occurrences[j];
      if (b.startMs >= a.endMs) break;
      if (a.playlistId === b.playlistId) continue;
      if (priorityRank(a.scheduleType) === priorityRank(b.scheduleType)) {
        conflicts.push({
          dateStr: a.dateStr,
          overlapStartMs: Math.max(a.startMs, b.startMs),
          overlapEndMs: Math.min(a.endMs, b.endMs),
          first: {
            playlistId: a.playlistId,
            playlistName: a.playlistName,
            scheduleType: a.scheduleType,
            startTime: a.startTime,
            endTime: a.endTime,
          },
          second: {
            playlistId: b.playlistId,
            playlistName: b.playlistName,
            scheduleType: b.scheduleType,
            startTime: b.startTime,
            endTime: b.endTime,
          },
        });
      }
    }
  }

  return conflicts.slice(0, 20);
}
