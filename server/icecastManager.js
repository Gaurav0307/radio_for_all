import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

function isPortAvailable(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '0.0.0.0');
  });
}

async function pickPortExcluding(preferred, exclude, attempts = 10) {
  for (let i = 0; i < attempts; i++) {
    const cand = preferred + i;
    if (cand === exclude) continue;
    if (await isPortAvailable(cand)) {
      return cand;
    }
  }
  return 0;
}

function xmlEscape(val) {
  return String(val || '').replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]
  ));
}

function waitTcp(port, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      const sock = net.createConnection({ host: '127.0.0.1', port });
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() < deadline) {
          setTimeout(attempt, 200);
        } else {
          resolve(false);
        }
      });
    };
    attempt();
  });
}

function hasBinary(name) {
  try {
    execFileSync('which', [name], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function createIcecastManager({ dataDir, uploadsDir, getStationSettings }) {
  let appPort = 0;
  let enabled = false;
  let iceProc = null;
  let liqProc = null;
  let streamUrl = '';
  let gen = 0;
  let status = { managed: false, state: 'stopped', message: '' };
  let reconciling = false;
  let pendingReconcile = false;

  function stopChildren() {
    gen += 1;
    streamUrl = '';
    for (const p of [liqProc, iceProc]) {
      if (p && p.exitCode === null && p.signalCode === null) {
        try {
          p.kill('SIGTERM');
          const killTimer = setTimeout(() => {
            try {
              if (p.exitCode === null && p.signalCode === null) {
                p.kill('SIGKILL');
              }
            } catch {
              // ignore
            }
          }, 2000);
          killTimer.unref();
        } catch {
          // ignore
        }
      }
    }
    liqProc = null;
    iceProc = null;
  }

  async function runReconcile() {
    if (!enabled || appPort <= 0) return;
    const st = getStationSettings();
    const mode = st.broadcast_mode || 'direct';
    const customUrl = String(st.icecast_stream_url || '').trim();
    const envUrl = String(process.env.ICECAST_STREAM_URL || '').trim();

    if (mode !== 'icecast') {
      if (iceProc || liqProc) {
        console.log('[icecast] Switching back to Direct mode — stopping managed Icecast & Liquidsoap');
        stopChildren();
      }
      status = { managed: false, state: 'stopped', message: '' };
      return;
    }

    if (process.env.ICECAST_MANAGED === '0' || customUrl || envUrl) {
      if (iceProc || liqProc) stopChildren();
      status = {
        managed: false,
        state: 'external',
        message: 'Using configured external Icecast stream.',
        streamUrl: customUrl || envUrl,
      };
      return;
    }

    if (iceProc && liqProc) return;

    const missing = ['icecast2', 'liquidsoap', 'ffmpeg'].filter((b) => !hasBinary(b));
    if (missing.length > 0) {
      status = {
        managed: false,
        state: 'missing_binaries',
        message: `Missing system binaries: ${missing.join(', ')} (install icecast2, liquidsoap, ffmpeg or run Docker Compose).`,
      };
      console.warn('[icecast]', status.message);
      return;
    }

    const liqScriptSrc = [
      path.resolve(process.cwd(), 'broadcast/radio.liq'),
      path.resolve(process.cwd(), '../broadcast/radio.liq'),
      path.resolve(process.cwd(), 'golang/internal/icecast/radio.liq'),
    ].find((p) => fs.existsSync(p));
    if (!liqScriptSrc) {
      status = { managed: true, state: 'error', message: 'broadcast/radio.liq script not found' };
      return;
    }

    stopChildren();
    const curGen = gen;

    let icePort = await pickPortExcluding(8000, 0, 10);
    if (!icePort) icePort = await pickPortExcluding(8002, 0, 10);
    if (!icePort) {
      status = { managed: true, state: 'error', message: 'No free TCP port available for Icecast2 (8000-8011)' };
      return;
    }
    const harborPort = await pickPortExcluding(8005, icePort, 10);
    if (!harborPort) {
      status = { managed: true, state: 'error', message: 'No free TCP port available for Harbor DJ input' };
      return;
    }

    const iceSrcPass = process.env.ICECAST_SOURCE_PASSWORD || 'rfa-source-secret';
    const iceAdminPass = process.env.ICECAST_ADMIN_PASSWORD || 'rfa-icecast-admin';
    const harborPass = process.env.HARBOR_DJ_PASSWORD || 'rfa-dj-live';

    const absData = path.resolve(dataDir);
    const absUploads = path.resolve(uploadsDir);
    const iceDir = path.join(absData, 'icecast');
    const logDir = path.join(iceDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });

    const xmlPath = path.join(iceDir, 'icecast.xml');
    fs.writeFileSync(
      xmlPath,
      `<icecast>
  <location>Radio For All Local Studio</location>
  <admin>admin@localhost</admin>
  <limits>
    <clients>250</clients>
    <sources>4</sources>
    <queue-size>524288</queue-size>
    <client-timeout>30</client-timeout>
    <header-timeout>15</header-timeout>
    <source-timeout>10</source-timeout>
    <burst-on-connect>1</burst-on-connect>
    <burst-size>32768</burst-size>
  </limits>
  <authentication>
    <source-password>${xmlEscape(iceSrcPass)}</source-password>
    <relay-password>rfa-relay-secret</relay-password>
    <admin-user>admin</admin-user>
    <admin-password>${xmlEscape(iceAdminPass)}</admin-password>
  </authentication>
  <hostname>127.0.0.1</hostname>
  <listen-socket>
    <port>${icePort}</port>
    <bind-address>0.0.0.0</bind-address>
  </listen-socket>
  <http-headers>
    <header name="Access-Control-Allow-Origin" value="*" />
    <header name="Access-Control-Allow-Headers" value="Origin, Accept, Content-Type, Icy-MetaData" />
  </http-headers>
  <mount type="normal">
    <mount-name>/radio.mp3</mount-name>
    <charset>UTF-8</charset>
    <public>0</public>
  </mount>
  <mount type="normal">
    <mount-name>/radio.opus</mount-name>
    <charset>UTF-8</charset>
    <public>0</public>
  </mount>
  <fileserve>1</fileserve>
  <paths>
    <basedir>/usr/share/icecast2</basedir>
    <logdir>${xmlEscape(logDir)}</logdir>
    <webroot>/usr/share/icecast2/web</webroot>
    <adminroot>/usr/share/icecast2/admin</adminroot>
    <alias source="/" destination="/status.xsl"/>
  </paths>
  <logging>
    <accesslog>access.log</accesslog>
    <errorlog>error.log</errorlog>
    <loglevel>3</loglevel>
    <logsize>10000</logsize>
  </logging>
</icecast>
`
    );

    const onError = (procName) => (err) => {
      if (gen !== curGen || !enabled) return;
      stopChildren();
      status = { managed: true, state: 'error', message: `${procName} error: ${err?.message || err}` };
    };
    const onExit = (procName) => (code) => {
      if (gen !== curGen || !enabled) return;
      stopChildren();
      status = { managed: true, state: 'error', message: `${procName} exited (${code})` };
    };

    const iceOutFd = fs.openSync(path.join(logDir, 'icecast-proc.log'), 'a');
    try {
      iceProc = spawn('icecast2', ['-c', xmlPath], { stdio: ['ignore', iceOutFd, iceOutFd] });
    } finally {
      fs.closeSync(iceOutFd);
    }
    iceProc.once('error', onError('icecast2'));
    iceProc.once('exit', onExit('icecast2'));

    streamUrl = `http://127.0.0.1:${icePort}/radio.mp3`;
    status = {
      managed: true,
      state: 'starting',
      message: `Starting local Icecast2 (port ${icePort}) + Liquidsoap...`,
      streamUrl,
      icecastPort: icePort,
      harborPort,
    };

    await waitTcp(icePort, 4000);
    if (gen !== curGen || !enabled || !iceProc) return;

    const baseUrl = `http://127.0.0.1:${appPort}`;
    const liqOutFd = fs.openSync(path.join(logDir, 'liquidsoap.log'), 'a');
    try {
      liqProc = spawn('liquidsoap', [liqScriptSrc], {
        stdio: ['ignore', liqOutFd, liqOutFd],
        env: {
          ...process.env,
          RFA_API_URL: `${baseUrl}/api/internal/liquidsoap/next?format=annotate`,
          RFA_NOW_PLAYING_URL: `${baseUrl}/api/internal/liquidsoap/now-playing`,
          RFA_POLL_URL: `${baseUrl}/api/internal/liquidsoap/poll`,
          ICECAST_HOST: '127.0.0.1',
          ICECAST_PORT: String(icePort),
          ICECAST_SOURCE_PASSWORD: iceSrcPass,
          HARBOR_DJ_PORT: String(harborPort),
          HARBOR_DJ_PASSWORD: harborPass,
          LIQUIDSOAP_UPLOADS_DIR: absUploads,
        },
      });
    } finally {
      fs.closeSync(liqOutFd);
    }
    liqProc.once('error', onError('liquidsoap'));
    liqProc.once('exit', onExit('liquidsoap'));

    if (gen !== curGen || !enabled || !liqProc) return;

    status = {
      managed: true,
      state: 'running',
      message: `Icecast2 (:${icePort}) & Liquidsoap active (Harbor DJ :${harborPort})`,
      streamUrl,
      icecastPort: icePort,
      harborPort,
    };
    console.log(`[icecast] Managed broadcast started: Icecast=${streamUrl} Harbor=:${harborPort}`);
  }

  async function reconcile() {
    if (reconciling) {
      pendingReconcile = true;
      return;
    }
    reconciling = true;
    try {
      await runReconcile();
    } catch (err) {
      status = { managed: true, state: 'error', message: err?.message || 'Icecast reconcile failed' };
    } finally {
      reconciling = false;
      if (pendingReconcile) {
        pendingReconcile = false;
        reconcile().catch(() => {});
      }
    }
  }

  return {
    enable(port) {
      appPort = port;
      enabled = true;
      reconcile().catch(() => {});
    },
    reconcile,
    stop() {
      enabled = false;
      stopChildren();
      status = { managed: false, state: 'stopped', message: '' };
    },
    getStatus() {
      return status;
    },
    resolveStreamUrl(configured) {
      const cleaned = String(configured || '').trim();
      if (cleaned) return cleaned;
      const envUrl = String(process.env.ICECAST_STREAM_URL || '').trim();
      if (envUrl) return envUrl;
      return streamUrl || 'http://127.0.0.1:8000/radio.mp3';
    },
  };
}
