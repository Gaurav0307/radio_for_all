import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initDatabase } from '../server/db.js';
import {
  localDateAtTime,
  resolveBroadcastState,
  getUpcomingScheduleOccurrences,
} from '../server/scheduler.js';

function setupTestDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rfa-sched-'));
  const db = initDatabase(path.join(dir, 'radio.db'));

  const insertTrack = db.prepare(`
    INSERT INTO tracks (filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, created_at)
    VALUES (?, ?, ?, ?, '', ?, 'audio/wav', 1024, ?)
  `);

  const t1 = Number(insertTrack.run('t1.wav', 't1.wav', 'Track One', 'Artist A', 60_000, Date.now()).lastInsertRowid);
  const t2 = Number(insertTrack.run('t2.wav', 't2.wav', 'Track Two', 'Artist B', 90_000, Date.now()).lastInsertRowid);

  return { dir, db, t1, t2 };
}

function createPlaylist(db, { name, playMode, isFallback = false, trackIds, schedules }) {
  const now = Date.now();
  const pid = Number(
    db
      .prepare(
        'INSERT INTO playlists (name, description, play_mode, is_fallback, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?)'
      )
      .run(name, '', playMode, isFallback ? 1 : 0, now, now).lastInsertRowid
  );

  trackIds.forEach((tid, idx) => {
    db.prepare('INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)').run(
      pid,
      tid,
      idx
    );
  });

  for (const s of schedules) {
    db.prepare(
      'INSERT INTO schedules (playlist_id, schedule_type, specific_date, days_of_week, start_time, end_time, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
    ).run(
      pid,
      s.scheduleType,
      s.specificDate || null,
      s.daysOfWeek ? JSON.stringify(s.daysOfWeek) : null,
      s.startTime,
      s.endTime || null,
      now
    );
  }

  return pid;
}

test('Play Once playlist plays tracks in order once and stops after finishing', () => {
  const { dir, db, t1, t2 } = setupTestDb();
  try {
    // Total duration = 60s + 90s = 150s (2m30s)
    createPlaylist(db, {
      name: 'Special One-Time Show',
      playMode: 'once',
      trackIds: [t1, t2],
      schedules: [
        {
          scheduleType: 'date',
          specificDate: '2026-12-10',
          startTime: '10:00',
          endTime: '11:00',
        },
      ],
    });

    // At 10:00:30 -> Track 1 at 30s
    const s1 = resolveBroadcastState(db, localDateAtTime('2026-12-10', '10:00') + 30_000);
    assert.equal(s1.onAir, true);
    assert.equal(s1.track.title, 'Track One');
    assert.equal(s1.playback.trackOffsetMs, 30_000);

    // At 10:01:15 -> Track 2 at 15s
    const s2 = resolveBroadcastState(db, localDateAtTime('2026-12-10', '10:00') + 75_000);
    assert.equal(s2.onAir, true);
    assert.equal(s2.track.title, 'Track Two');
    assert.equal(s2.playback.trackOffsetMs, 15_000);

    // At 10:03:00 (180s > 150s) -> Finished playing once, should be Off Air!
    const s3 = resolveBroadcastState(db, localDateAtTime('2026-12-10', '10:00') + 180_000);
    assert.equal(s3.onAir, false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Play in a Loop playlist repeats across multiple cycles within window', () => {
  const { dir, db, t1, t2 } = setupTestDb();
  try {
    createPlaylist(db, {
      name: 'Morning Loop',
      playMode: 'loop',
      trackIds: [t1, t2],
      schedules: [
        {
          scheduleType: 'daily',
          startTime: '08:00',
          endTime: '10:00',
        },
      ],
    });

    // Total = 150s. At +170s -> cycle 2, Track One at 20s!
    const s = resolveBroadcastState(db, localDateAtTime('2026-12-10', '08:00') + 170_000);
    assert.equal(s.onAir, true);
    assert.equal(s.playlist.playMode, 'loop');
    assert.equal(s.track.title, 'Track One');
    assert.equal(s.playback.cycleNumber, 2);
    assert.equal(s.playback.trackOffsetMs, 20_000);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Specific Date overrides Weekly, which overrides 24/7 Fallback, and supports overnight windows', () => {
  const { dir, db, t1, t2 } = setupTestDb();
  try {
    createPlaylist(db, {
      name: '24/7 Fallback',
      playMode: 'loop',
      isFallback: true,
      trackIds: [t1],
      schedules: [],
    });

    // 2026-12-10 is Thursday (day 4)
    createPlaylist(db, {
      name: 'Thursday Night Overnight',
      playMode: 'loop',
      trackIds: [t2],
      schedules: [
        {
          scheduleType: 'weekly',
          daysOfWeek: [4],
          startTime: '22:00',
          endTime: '02:00',
        },
      ],
    });

    createPlaylist(db, {
      name: 'Special Holiday Date',
      playMode: 'loop',
      trackIds: [t1, t2],
      schedules: [
        {
          scheduleType: 'date',
          specificDate: '2026-12-10',
          startTime: '23:00',
          endTime: '23:30',
        },
      ],
    });

    // 14:00 on 2026-12-10 -> Fallback
    const afternoon = resolveBroadcastState(db, localDateAtTime('2026-12-10', '14:00'));
    assert.equal(afternoon.playlist.name, '24/7 Fallback');
    assert.equal(afternoon.isFallback, true);

    // 22:15 on 2026-12-10 -> Thursday Night Overnight
    const night = resolveBroadcastState(db, localDateAtTime('2026-12-10', '22:15'));
    assert.equal(night.playlist.name, 'Thursday Night Overnight');

    // 23:10 on 2026-12-10 -> Specific Date overrides Weekly!
    const override = resolveBroadcastState(db, localDateAtTime('2026-12-10', '23:10'));
    assert.equal(override.playlist.name, 'Special Holiday Date');

    // 01:15 on 2026-12-11 (early Friday morning) -> Overnight from Thursday still active!
    const afterMidnight = resolveBroadcastState(db, localDateAtTime('2026-12-11', '01:15'));
    assert.equal(afterMidnight.playlist.name, 'Thursday Night Overnight');

    // Upcoming schedule helper returns occurrences cleanly
    const upcoming = getUpcomingScheduleOccurrences(db, localDateAtTime('2026-12-10', '00:00'), 3);
    assert.ok(upcoming.length >= 2);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Show intro jingle and periodic bumper jingles insert deterministically', () => {
  const { dir, db, t1, t2 } = setupTestDb();
  try {
    const jingleId = Number(
      db
        .prepare(
          "INSERT INTO tracks (filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, is_jingle, created_at) VALUES ('j.wav', 'j.wav', 'Station ID Jingle', 'Radio For All', '', 15000, 'audio/wav', 512, 1, ?)"
        )
        .run(Date.now()).lastInsertRowid
    );

    const now = Date.now();
    const pid = Number(
      db
        .prepare(
          'INSERT INTO playlists (name, description, play_mode, is_fallback, is_active, intro_jingle_id, jingle_every_n, created_at, updated_at) VALUES (?, ?, ?, 0, 1, ?, 1, ?, ?)'
        )
        .run('Jingle Show', '', 'loop', jingleId, now, now).lastInsertRowid
    );
    db.prepare('INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, 0)').run(pid, t1);
    db.prepare('INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, 1)').run(pid, t2);
    db.prepare(
      'INSERT INTO schedules (playlist_id, schedule_type, specific_date, start_time, end_time, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
    ).run(pid, 'date', '2026-12-12', '09:00', '11:00', now);

    const baseMs = localDateAtTime('2026-12-12', '09:00');
    // 09:00:05 -> Intro jingle (15s)
    const atIntro = resolveBroadcastState(db, baseMs + 5_000);
    assert.equal(atIntro.track.title, 'Station ID Jingle');
    assert.equal(atIntro.track.isJingle, true);
    assert.equal(atIntro.track.jingleRole, 'Show Intro');

    // 09:00:25 -> Track One (60s)
    const atTrack1 = resolveBroadcastState(db, baseMs + 25_000);
    assert.equal(atTrack1.track.title, 'Track One');
    assert.equal(atTrack1.track.isJingle, false);

    // 09:01:20 (80s elapsed: 15s intro + 60s track1 = 75s -> bumper jingle at 75s..90s!)
    const atBumper = resolveBroadcastState(db, baseMs + 80_000);
    assert.equal(atBumper.track.title, 'Station ID Jingle');
    assert.equal(atBumper.track.isJingle, true);
    assert.equal(atBumper.track.jingleRole, 'Station ID');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Deterministic shuffle produces repeatable track order within a cycle', () => {
  const { dir, db, t1, t2 } = setupTestDb();
  try {
    const insertTrack = db.prepare(
      "INSERT INTO tracks (filename, original_name, title, artist, album, duration_ms, mime_type, size_bytes, created_at) VALUES (?, ?, ?, 'Artist', '', 60000, 'audio/wav', 1024, ?)"
    );
    const t3 = Number(insertTrack.run('t3.wav', 't3.wav', 'Track Three', Date.now()).lastInsertRowid);
    const t4 = Number(insertTrack.run('t4.wav', 't4.wav', 'Track Four', Date.now()).lastInsertRowid);
    const t5 = Number(insertTrack.run('t5.wav', 't5.wav', 'Track Five', Date.now()).lastInsertRowid);

    const now = Date.now();
    const pid = Number(
      db
        .prepare(
          'INSERT INTO playlists (name, description, play_mode, shuffle, is_fallback, is_active, created_at, updated_at) VALUES (?, ?, ?, 1, 0, 1, ?, ?)'
        )
        .run('Shuffle Mix', '', 'loop', now, now).lastInsertRowid
    );
    [t1, t2, t3, t4, t5].forEach((tid, idx) => {
      db.prepare('INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)').run(pid, tid, idx);
    });
    db.prepare(
      'INSERT INTO schedules (playlist_id, schedule_type, specific_date, start_time, end_time, enabled, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)'
    ).run(pid, 'date', '2026-12-14', '09:00', '14:00', now);

    const baseMs = localDateAtTime('2026-12-14', '09:00');
    const a1 = resolveBroadcastState(db, baseMs + 5_000);
    const a2 = resolveBroadcastState(db, baseMs + 5_000);
    assert.equal(a1.playlist.shuffle, true);
    assert.equal(a1.track.id, a2.track.id);
    assert.deepEqual(
      a1.upNext.map((t) => t.id),
      a2.upNext.map((t) => t.id)
    );
    // Cycle duration invariant
    const uniqueIds = new Set([a1.track.id, ...a1.upNext.map((t) => t.id)]);
    assert.equal(uniqueIds.size, 5);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
