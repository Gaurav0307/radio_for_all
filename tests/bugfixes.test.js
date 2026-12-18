import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.js';

function createSilentWav(durationSec = 2, sampleRate = 8000) {
  const numSamples = durationSec * sampleRate;
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

test('Node security, upload resilience, Range clamping, session invalidation, and Icecast FLUSH fixes', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rfa-bugfix-'));
  const dataDir = path.join(tmpRoot, 'data');
  const uploadsDir = path.join(tmpRoot, 'uploads');
  const brandingDir = path.join(tmpRoot, 'branding');
  const distDir = path.join(tmpRoot, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), '<html>SPA</html>');

  const { app, db, broadcaster } = createApp({ dataDir, uploadsDir, brandingDir, distDir });
  broadcaster.start();

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginRes = await fetch(`${baseUrl}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(loginRes.status, 200);
    const oldCookie = loginRes.headers.get('set-cookie').split(';')[0];

    // 1. Disallowed extension (.html) with audio/mpeg MIME rejected & orphaned batch cleaned up
    const badForm = new FormData();
    badForm.append('files', new Blob([createSilentWav(2, 8000)], { type: 'audio/wav' }), 'first_ok.wav');
    badForm.append('files', new Blob(['<script>alert(1)</script>'], { type: 'audio/mpeg' }), 'evil.html');
    const badUploadRes = await fetch(`${baseUrl}/api/admin/tracks/upload`, {
      method: 'POST',
      headers: { Cookie: oldCookie },
      body: badForm,
    });
    assert.equal(badUploadRes.status, 400);
    assert.equal(fs.readdirSync(uploadsDir).length, 0);

    // 2. Upload with malformed JSON fields (`null`) succeeds safely without crashing Node
    const wavForm = new FormData();
    wavForm.append('durations', 'null');
    wavForm.append('loudnessGains', 'null');
    wavForm.append('files', new Blob([createSilentWav(2, 8000)], { type: 'audio/wav' }), 'alpha.wav');
    const okRes = await fetch(`${baseUrl}/api/admin/tracks/upload`, {
      method: 'POST',
      headers: { Cookie: oldCookie },
      body: wavForm,
    });
    assert.equal(okRes.status, 201);
    const track = (await okRes.json()).tracks[0];

    // 3. Suffix Range & oversized end Range clamping per RFC 9110
    const suffixRes = await fetch(`${baseUrl}/api/tracks/${track.id}/stream`, {
      headers: { Range: 'bytes=-10' },
    });
    assert.equal(suffixRes.status, 206);
    const suffixBytes = await suffixRes.arrayBuffer();
    assert.equal(suffixBytes.byteLength, 10);

    const clampRes = await fetch(`${baseUrl}/api/tracks/${track.id}/stream`, {
      headers: { Range: 'bytes=0-99999999' },
    });
    assert.equal(clampRes.status, 206);
    const clampBytes = await clampRes.arrayBuffer();
    assert.equal(clampBytes.byteLength, track.size_bytes);

    // 4. Invalid :id returns 400 Bad Request, unmatched /api/* returns JSON 404
    const badIdRes = await fetch(`${baseUrl}/api/admin/playlists/abc`, {
      method: 'PUT',
      headers: { Cookie: oldCookie },
    });
    assert.equal(badIdRes.status, 400);

    const api404 = await fetch(`${baseUrl}/api/nonexistent/route`);
    assert.equal(api404.status, 404);
    assert.ok((api404.headers.get('content-type') || '').includes('application/json'));

    // 5. /stream blocks cloud metadata SSRF and sanitizes upstream text/html Content-Type
    const evilServer = http.createServer((_req, rRes) => {
      rRes.writeHead(200, { 'Content-Type': 'text/html' });
      rRes.end('<script>alert(1)</script>');
    });
    await new Promise((resolve) => evilServer.listen(0, '127.0.0.1', resolve));
    try {
      await fetch(`${baseUrl}/api/admin/station`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: oldCookie },
        body: JSON.stringify({
          broadcast_mode: 'icecast',
          icecast_stream_url: `http://127.0.0.1:${evilServer.address().port}/evil`,
        }),
      });
      const relayRes = await fetch(`${baseUrl}/stream`);
      assert.equal(relayRes.status, 200);
      assert.equal(relayRes.headers.get('content-type'), 'audio/mpeg');
      await relayRes.arrayBuffer();

      await fetch(`${baseUrl}/api/admin/station`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: oldCookie },
        body: JSON.stringify({ icecast_stream_url: 'http://169.254.169.254/latest/meta-data/' }),
      });
      const ssrfRes = await fetch(`${baseUrl}/stream`);
      assert.equal(ssrfRes.status, 400);
    } finally {
      await new Promise((resolve) => evilServer.close(resolve));
    }

    // 6. Password change invalidates old cookie while keeping new cookie valid
    const pwRes = await fetch(`${baseUrl}/api/admin/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oldCookie },
      body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'newsecret456' }),
    });
    assert.equal(pwRes.status, 200);
    const newCookie = pwRes.headers.get('set-cookie').split(';')[0];

    const staleAttempt = await fetch(`${baseUrl}/api/admin/tracks`, { headers: { Cookie: oldCookie } });
    assert.equal(staleAttempt.status, 401);

    const freshAttempt = await fetch(`${baseUrl}/api/admin/tracks`, { headers: { Cookie: newCookie } });
    assert.equal(freshAttempt.status, 200);
  } finally {
    broadcaster.stop();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
