import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';

function createSilentWavBuffer(durationSec = 2, sampleRate = 8000) {
  const numSamples = durationSec * sampleRate;
  const dataSize = numSamples * 2; // 16-bit mono
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16); // PCM chunk size
  buffer.writeUInt16LE(1, 20); // PCM format
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

test('End-to-end Admin auth, WAV upload, scheduled playlist broadcast & Range streaming', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rfa-api-'));
  const dataDir = path.join(tmpRoot, 'data');
  const uploadsDir = path.join(tmpRoot, 'uploads');

  const { app, db, broadcaster } = createApp({ dataDir, uploadsDir });
  broadcaster.start();

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated admin call must fail with 401
    const unauth = await fetch(`${baseUrl}/api/admin/playlists`);
    assert.equal(unauth.status, 401);

    // 2. Login as default admin
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie');
    assert.ok(setCookie && setCookie.includes('rfa_session='));
    const cookieHeader = setCookie.split(';')[0];

    // 3. Upload a real 2-second WAV audio file
    const wavBuf = createSilentWavBuffer(2, 8000);
    const form = new FormData();
    form.append('files', new Blob([wavBuf], { type: 'audio/wav' }), 'studio_jingle.wav');

    const uploadRes = await fetch(`${baseUrl}/api/admin/tracks/upload`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: form,
    });
    assert.equal(uploadRes.status, 201);
    const uploadData = await uploadRes.json();
    assert.equal(uploadData.tracks.length, 1);
    const track = uploadData.tracks[0];
    assert.equal(track.duration_ms, 2000);

    // 4. Create a daily looping playlist covering 00:00 - 23:59
    const createPlRes = await fetch(`${baseUrl}/api/admin/playlists`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookieHeader,
      },
      body: JSON.stringify({
        name: 'All Day Radio',
        description: 'Automated test station',
        playMode: 'loop',
        isFallback: false,
        isActive: true,
        trackIds: [track.id],
        schedules: [
          {
            scheduleType: 'daily',
            startTime: '00:00',
            endTime: '23:59',
          },
        ],
      }),
    });
    assert.equal(createPlRes.status, 201);

    // 5. Public radio state shows On Air with our track
    const stateRes = await fetch(`${baseUrl}/api/radio/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.onAir, true);
    assert.equal(state.playlist.name, 'All Day Radio');
    assert.equal(state.playlist.playMode, 'loop');
    assert.equal(state.track.id, track.id);

    // 6. Stream track with HTTP Range header (206 Partial Content)
    const streamRes = await fetch(`${baseUrl}${state.track.streamUrl}`, {
      headers: { Range: 'bytes=0-63' },
    });
    assert.equal(streamRes.status, 206);
    assert.equal(streamRes.headers.get('accept-ranges'), 'bytes');
    assert.ok(streamRes.headers.get('content-range')?.startsWith('bytes 0-63/'));
    const chunk = Buffer.from(await streamRes.arrayBuffer());
    assert.equal(chunk.length, 64);
    assert.equal(chunk.subarray(0, 4).toString('ascii'), 'RIFF');
  } finally {
    broadcaster.stop();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
