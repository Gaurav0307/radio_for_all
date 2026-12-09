import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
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
  const brandingDir = path.join(tmpRoot, 'branding');

  const { app, db, broadcaster } = createApp({ dataDir, uploadsDir, brandingDir });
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

    // 3. Upload a real 2-second WAV audio file with loudness metadata
    const wavBuf = createSilentWavBuffer(2, 8000);
    const form = new FormData();
    form.append('loudnessGains', JSON.stringify({ 'studio_jingle.wav': 1.35 }));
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
    assert.equal(track.loudness_gain, 1.35);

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

    // 7. Station branding artwork upload + theme update
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const artForm = new FormData();
    artForm.append('artwork', new Blob([fakePng], { type: 'image/png' }), 'logo.png');
    const artRes = await fetch(`${baseUrl}/api/admin/station/artwork`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: artForm,
    });
    assert.equal(artRes.status, 200);
    const artData = await artRes.json();
    assert.ok(artData.station.artworkUrl?.startsWith('/api/station/artwork'));

    const fetchedArt = await fetch(`${baseUrl}${artData.station.artworkUrl}`);
    assert.equal(fetchedArt.status, 200);
    assert.equal(fetchedArt.headers.get('content-type'), 'image/png');

    const brandRes = await fetch(`${baseUrl}/api/admin/station`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        station_accent: 'emerald',
        station_announcement: 'Live Friday Requests Open!',
      }),
    });
    assert.equal(brandRes.status, 200);

    // 8. Listener submits a song request & Admin approves it to air immediately
    const reqCreateRes = await fetch(`${baseUrl}/api/radio/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        listenerName: 'Maya',
        trackId: track.id,
        dedicationNote: 'For the weekend crew!',
      }),
    });
    assert.equal(reqCreateRes.status, 201);
    const reqCreated = await reqCreateRes.json();

    const approveRes = await fetch(
      `${baseUrl}/api/admin/requests/${reqCreated.request.id}/approve`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ mode: 'immediate' }),
      }
    );
    assert.equal(approveRes.status, 200);

    const liveReqStateRes = await fetch(`${baseUrl}/api/radio/state`);
    const liveReqState = await liveReqStateRes.json();
    assert.equal(liveReqState.onAir, true);
    assert.equal(liveReqState.isRequest, true);
    assert.equal(liveReqState.request.listenerName, 'Maya');
    assert.equal(liveReqState.station.station_accent, 'emerald');
    assert.equal(liveReqState.station.station_announcement, 'Live Friday Requests Open!');

    // 9. Donation QR code generation + custom upload + show/hide toggles
    const donEnableRes = await fetch(`${baseUrl}/api/admin/station`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({
        donation_enabled: '1',
        donation_title: 'Support Community Radio',
        donation_link: 'https://example.com/donate',
        requests_enabled: '0',
      }),
    });
    assert.equal(donEnableRes.status, 200);
    const donState = await (await fetch(`${baseUrl}/api/radio/state`)).json();
    assert.equal(donState.station.donation_enabled, '1');
    assert.equal(donState.station.requests_enabled, '0');
    assert.ok(donState.station.donationQrUrl?.startsWith('/api/station/donation-qr'));

    // Auto-generated SVG QR code from donation_link
    const qrSvgRes = await fetch(`${baseUrl}${donState.station.donationQrUrl}`);
    assert.equal(qrSvgRes.status, 200);
    assert.ok(qrSvgRes.headers.get('content-type')?.includes('image/svg+xml'));
    const svgText = await qrSvgRes.text();
    assert.ok(svgText.includes('<svg'));

    // Song requests hidden -> submitting new request is blocked (403)
    const blockedReq = await fetch(`${baseUrl}/api/radio/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ listenerName: 'Sam', requestedTitle: 'Hello' }),
    });
    assert.equal(blockedReq.status, 403);

    // Upload custom donation QR image -> overrides auto-generated SVG
    const qrForm = new FormData();
    qrForm.append('qr', new Blob([fakePng], { type: 'image/png' }), 'qr.png');
    const qrUploadRes = await fetch(`${baseUrl}/api/admin/station/donation-qr`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: qrForm,
    });
    assert.equal(qrUploadRes.status, 200);
    const qrImgRes = await fetch(`${baseUrl}/api/station/donation-qr`);
    assert.equal(qrImgRes.status, 200);
    assert.equal(qrImgRes.headers.get('content-type'), 'image/png');

    // 10. Duplicate song upload is blocked & temp file is cleaned up
    const filesBeforeDup = fs.readdirSync(uploadsDir).length;
    const dupForm = new FormData();
    dupForm.append('files', new Blob([wavBuf], { type: 'audio/wav' }), 'studio_jingle_copy.wav');
    const dupRes = await fetch(`${baseUrl}/api/admin/tracks/upload`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: dupForm,
    });
    assert.equal(dupRes.status, 409);
    const dupData = await dupRes.json();
    assert.equal(dupData.duplicates.length, 1);
    assert.equal(fs.readdirSync(uploadsDir).length, filesBeforeDup);

    // Mixed batch: 1 new 3s WAV + 1 duplicate 2s WAV -> only new one saved
    const wav3s = createSilentWavBuffer(3, 8000);
    const mixedForm = new FormData();
    mixedForm.append('files', new Blob([wavBuf], { type: 'audio/wav' }), 'dup.wav');
    mixedForm.append('files', new Blob([wav3s], { type: 'audio/wav' }), 'brand_new_song.wav');
    const mixedRes = await fetch(`${baseUrl}/api/admin/tracks/upload`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: mixedForm,
    });
    assert.equal(mixedRes.status, 201);
    const mixedData = await mixedRes.json();
    assert.equal(mixedData.tracks.length, 1);
    assert.equal(mixedData.duplicates.length, 1);
    assert.equal(fs.readdirSync(uploadsDir).length, filesBeforeDup + 1);

    // 11. Admin tracks endpoint exposes blocked duplicate logs and can clear them
    const tracksListRes = await fetch(`${baseUrl}/api/admin/tracks`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(tracksListRes.status, 200);
    const tracksListData = await tracksListRes.json();
    assert.equal(tracksListData.duplicateLogs.length, 2);
    assert.ok(Array.isArray(tracksListData.duplicateGroups));
    assert.equal(tracksListData.duplicateLogs[0].file_name, 'dup.wav');

    const clearLogsRes = await fetch(`${baseUrl}/api/admin/tracks/duplicates/logs`, {
      method: 'DELETE',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(clearLogsRes.status, 200);
    const afterClearData = await (
      await fetch(`${baseUrl}/api/admin/tracks`, { headers: { Cookie: cookieHeader } })
    ).json();
    assert.equal(afterClearData.duplicateLogs.length, 0);

    // 12. Play history, track likes, voice announcement queueing & station backup zip
    const histRes = await fetch(`${baseUrl}/api/radio/history`);
    assert.equal(histRes.status, 200);
    const histData = await histRes.json();
    assert.ok(Array.isArray(histData.history));
    assert.ok(histData.history.length >= 1);

    const trackIdToLike = tracksListData.tracks[0].id;
    const likeRes = await fetch(`${baseUrl}/api/tracks/${trackIdToLike}/like`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'like' }),
    });
    assert.equal(likeRes.status, 200);
    assert.equal((await likeRes.json()).likesCount, 1);

    const unlikeRes = await fetch(`${baseUrl}/api/tracks/${trackIdToLike}/like`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'unlike' }),
    });
    assert.equal(unlikeRes.status, 200);
    assert.equal((await unlikeRes.json()).likesCount, 0);

    const annRes = await fetch(`${baseUrl}/api/admin/tracks/${trackIdToLike}/announce`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ mode: 'next' }),
    });
    assert.equal(annRes.status, 201);
    const annData = await annRes.json();
    assert.ok(annData.playAtMs > 0);

    const audioCfgRes = await fetch(`${baseUrl}/api/admin/station`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
      body: JSON.stringify({ crossfade_seconds: '3', audio_limiter_enabled: '0' }),
    });
    assert.equal(audioCfgRes.status, 200);
    const stCheck = await (await fetch(`${baseUrl}/api/radio/state`)).json();
    assert.equal(stCheck.station.crossfade_seconds, '3');
    assert.equal(stCheck.station.audio_limiter_enabled, '0');
    assert.equal(stCheck.track.loudnessGain, 1.35);

    const backupRes = await fetch(`${baseUrl}/api/admin/backup`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(backupRes.status, 200);
    assert.equal(backupRes.headers.get('content-type'), 'application/zip');
    const zipBytes = Buffer.from(await backupRes.arrayBuffer());
    assert.equal(zipBytes.subarray(0, 4).toString('latin1'), 'PK\x03\x04');
    assert.ok(zipBytes.includes(Buffer.from('radio.db')));
    assert.ok(zipBytes.includes(Buffer.from('station_export.json')));

    // 13. Liquidsoap dynamic source bridge, .m3u playlist, and Icecast /stream proxy
    const liqRes = await fetch(`${baseUrl}/api/internal/liquidsoap/next`);
    assert.equal(liqRes.status, 200);
    const liqData = await liqRes.json();
    assert.equal(liqData.onAir, true);
    assert.ok(liqData.annotateUri.startsWith('annotate:'));
    assert.ok(liqData.annotateUri.includes('liq_amplify='));

    const liqTxtRes = await fetch(`${baseUrl}/api/internal/liquidsoap/next?format=annotate`);
    assert.equal(liqTxtRes.status, 200);
    assert.ok((await liqTxtRes.text()).startsWith('annotate:'));

    const m3uRes = await fetch(`${baseUrl}/api/radio/stream.m3u`);
    assert.equal(m3uRes.status, 200);
    const m3uBody = await m3uRes.text();
    assert.ok(m3uBody.includes('#EXTM3U'));
    assert.ok(m3uBody.includes('/stream'));

    const mockIcecast = http.createServer((_req, rRes) => {
      rRes.writeHead(200, { 'Content-Type': 'audio/mpeg' });
      rRes.end(Buffer.from('MOCK-ICECAST-BYTES'));
    });
    await new Promise((resolve) => mockIcecast.listen(0, '127.0.0.1', resolve));
    try {
      const icePort = mockIcecast.address().port;
      const modeRes = await fetch(`${baseUrl}/api/admin/station`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({
          broadcast_mode: 'icecast',
          icecast_stream_url: `http://127.0.0.1:${icePort}/radio.mp3`,
        }),
      });
      assert.equal(modeRes.status, 200);
      const relayRes = await fetch(`${baseUrl}/stream`);
      assert.equal(relayRes.status, 200);
      assert.equal(await relayRes.text(), 'MOCK-ICECAST-BYTES');

      const cueRes = await fetch(`${baseUrl}/api/internal/liquidsoap/next`);
      assert.equal(cueRes.status, 200);
      const cueData = await cueRes.json();
      assert.ok(cueData.cueId);
      const npRes = await fetch(`${baseUrl}/api/internal/liquidsoap/now-playing`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cueId: cueData.cueId, trackId: cueData.trackId, delayMs: 0 }),
      });
      assert.equal(npRes.status, 200);
      const syncedState = await (await fetch(`${baseUrl}/api/radio/state`)).json();
      assert.equal(syncedState.track.id, cueData.trackId);
      assert.ok(syncedState.playback.trackOffsetMs < 1000);

      // Queue distinct track via Air Next while in Icecast mode -> poll returns FLUSH and next cue picks it up
      const distinctId = mixedData.tracks[0].id;
      const airNextRes = await fetch(`${baseUrl}/api/admin/tracks/${distinctId}/announce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ mode: 'next' }),
      });
      assert.equal(airNextRes.status, 201);
      assert.equal(await (await fetch(`${baseUrl}/api/internal/liquidsoap/poll?cueId=${cueData.cueId}`)).text(), 'FLUSH');
      const nextCue = await (await fetch(`${baseUrl}/api/internal/liquidsoap/next`)).json();
      assert.equal(nextCue.trackId, distinctId);

      // Admin immediate announcement -> poll returns SKIP so Liquidsoap cuts over cleanly
      const airImmRes = await fetch(`${baseUrl}/api/admin/tracks/${distinctId}/announce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ mode: 'immediate' }),
      });
      assert.equal(airImmRes.status, 201);
      assert.equal(await (await fetch(`${baseUrl}/api/internal/liquidsoap/poll?cueId=${cueData.cueId}`)).text(), 'SKIP');
      assert.equal(await (await fetch(`${baseUrl}/api/internal/liquidsoap/poll?cueId=${cueData.cueId}`)).text(), 'OK');

      // Switch back to Direct Mode cleanly
      const directModeRes = await fetch(`${baseUrl}/api/admin/station`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({ broadcast_mode: 'direct' }),
      });
      assert.equal(directModeRes.status, 200);
      const backToDirect = await (await fetch(`${baseUrl}/api/radio/state`)).json();
      assert.equal(backToDirect.station.broadcast_mode, 'direct');
    } finally {
      await new Promise((resolve) => mockIcecast.close(resolve));
    }
  } finally {
    broadcaster.stop();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
