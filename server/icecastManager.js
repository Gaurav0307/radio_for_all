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
    srv.listen(port, '127.0.0.1');
  });
}

async function pickPort(preferred, attempts = 10) {
  for (let i = 0; i < attempts; i++) {
    if (await isPortAvailable(preferred + i)) {
      return preferred + i;
    }
  }
  return preferred;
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
      if (p && !p.killed) {
        try {
          p.kill('SIGTERM');
          setTimeout(() => {
            try {
              if (!p.killed) p.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 2000).unref();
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
    ].find((p) => fs.existsSync(p));
    if (!liqScriptSrc) {
      status = { managed: true, state: 'error', message: 'broadcast/radio.liq script not found' };
      return;
    }

    stopChildren();
    const curGen = gen;

    const icePort = await pickPort(8000, 10);
    const harborPort = await pickPort(8005, 10);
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
    <source-password>rfa-source-secret</source-password>
    <relay-password>rfa-relay-secret</relay-password>
    <admin-user>admin</admin-user>
    <admin-password>rfa-icecast-admin</admin-password>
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
    <logdir>${logDir}</logdir>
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

    const iceOutFd = fs.openSync(path.join(logDir, 'icecast-proc.log'), 'a');
    iceProc = spawn('icecast2', ['-c', xmlPath], { stdio: ['ignore', iceOutFd, iceOutFd] });
    fs.closeSync(iceOutFd);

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
    if (gen !== curGen || !enabled) return;

    const baseUrl = `http://127.0.0.1:${appPort}`;
    const liqOutFd = fs.openSync(path.join(logDir, 'liquidsoap.log'), 'a');
    liqProc = spawn('liquidsoap', [liqScriptSrc], {
      stdio: ['ignore', liqOutFd, liqOutFd],
      env: {
        ...process.env,
        RFA_API_URL: `${baseUrl}/api/internal/liquidsoap/next?format=annotate`,
        RFA_NOW_PLAYING_URL: `${baseUrl}/api/internal/liquidsoap/now-playing`,
        RFA_POLL_URL: `${baseUrl}/api/internal/liquidsoap/poll`,
        ICECAST_HOST: '127.0.0.1',
        ICECAST_PORT: String(icePort),
        ICECAST_SOURCE_PASSWORD: 'rfa-source-secret',
        HARBOR_DJ_PORT: String(harborPort),
        HARBOR_DJ_PASSWORD: 'rfa-dj-live',
        LIQUIDSOAP_UPLOADS_DIR: absUploads,
      },
    });
    fs.closeSync(liqOutFd);

    status = {
      managed: true,
      state: 'running',
      message: `Icecast2 (:${icePort}) & Liquidsoap active (Harbor DJ :${harborPort})`,
      streamUrl,
      icecastPort: icePort,
      harborPort,
    };
    console.log(`[icecast] Managed broadcast started: Icecast=${streamUrl} Harbor=:${harborPort}`);

    const onExit = (procName) => (code) => {
      if (gen !== curGen || !enabled) return;
      status = { managed: true, state: 'error', message: `${procName} exited (${code})` };
      if (procName === 'icecast2') iceProc = null;
      else liqProc = null;
    };
    iceProc.once('exit', onExit('icecast2'));
    liqProc.once('exit', onExit('liquidsoap'));
  }

  async function reconcile() {
    if (reconciling) {
      pendingReconcile = true;
      return;
    }
    reconciling = true;
    try {
      await runReconcile();
    } finally {
      reconciling = false;
      if (pendingReconcile) {
        pendingReconcile = false;
        reconcile();
      }
    }
  }

  return {
    enable(port) {
      appPort = port;
      enabled = true;
      reconcile();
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
