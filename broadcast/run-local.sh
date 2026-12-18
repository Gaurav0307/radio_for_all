#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

for bin in icecast2 liquidsoap ffmpeg; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "Missing required system package: $bin"
    echo "Install all three with:"
    echo "  sudo DEBIAN_FRONTEND=noninteractive apt-get update && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y icecast2 liquidsoap ffmpeg"
    exit 1
  fi
done

if [ -z "${ICECAST_PORT:-}" ]; then
  ICECAST_PORT=""
  for cand in 8000 8002 8001 8003 8004; do
    if ! (echo >/dev/tcp/127.0.0.1/"$cand") >/dev/null 2>&1; then
      ICECAST_PORT="$cand"
      break
    fi
  done
  ICECAST_PORT="${ICECAST_PORT:-8000}"
fi
ICECAST_SOURCE_PASSWORD="${ICECAST_SOURCE_PASSWORD:-rfa-source-secret}"
ICECAST_RELAY_PASSWORD="${ICECAST_RELAY_PASSWORD:-rfa-relay-secret}"
ICECAST_ADMIN_PASSWORD="${ICECAST_ADMIN_PASSWORD:-rfa-icecast-admin}"
HARBOR_DJ_PASSWORD="${HARBOR_DJ_PASSWORD:-rfa-dj-live}"

APP_PORT="${PORT:-8080}"
if [ -x "$ROOT_DIR/golang/radio-for-all" ]; then
  USE_GO=1
else
  USE_GO=0
fi

export PORT="$APP_PORT"
export ICECAST_MANAGED=0
export ICECAST_STREAM_URL="http://127.0.0.1:${ICECAST_PORT}/radio.mp3"
export LIQUIDSOAP_UPLOADS_DIR="$ROOT_DIR/uploads/audio"

ICECAST_DIR="$ROOT_DIR/data/icecast"
mkdir -p "$ICECAST_DIR/logs"

cat > "$ICECAST_DIR/icecast.xml" <<EOF
<icecast>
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
    <source-password>${ICECAST_SOURCE_PASSWORD}</source-password>
    <relay-password>${ICECAST_RELAY_PASSWORD}</relay-password>
    <admin-user>admin</admin-user>
    <admin-password>${ICECAST_ADMIN_PASSWORD}</admin-password>
  </authentication>
  <hostname>127.0.0.1</hostname>
  <listen-socket>
    <port>${ICECAST_PORT}</port>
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
    <logdir>${ICECAST_DIR}/logs</logdir>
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
EOF

PIDS=()
cleanup() {
  for pid in "${PIDS[@]:-}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

if [ "$USE_GO" -eq 1 ]; then
  echo "Starting Radio For All (Go server) on http://localhost:${APP_PORT}..."
  "$ROOT_DIR/golang/radio-for-all" &
else
  echo "Starting Radio For All (Node server) on http://localhost:${APP_PORT}..."
  NODE_ENV=production node "$ROOT_DIR/server/index.js" &
fi
PIDS+=($!)

for _ in $(seq 1 30); do
  if command -v curl >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:${APP_PORT}/api/radio/state" >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done

echo "Starting Icecast2 on http://127.0.0.1:${ICECAST_PORT}..."
icecast2 -c "$ICECAST_DIR/icecast.xml" &
PIDS+=($!)
for _ in $(seq 1 25); do
  if (echo >/dev/tcp/127.0.0.1/"${ICECAST_PORT}") >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done

echo "Starting Liquidsoap + FFmpeg broadcast engine..."
RFA_API_URL="http://127.0.0.1:${APP_PORT}/api/internal/liquidsoap/next?format=annotate" \
RFA_NOW_PLAYING_URL="http://127.0.0.1:${APP_PORT}/api/internal/liquidsoap/now-playing" \
RFA_POLL_URL="http://127.0.0.1:${APP_PORT}/api/internal/liquidsoap/poll" \
ICECAST_HOST="127.0.0.1" \
ICECAST_PORT="${ICECAST_PORT}" \
ICECAST_SOURCE_PASSWORD="${ICECAST_SOURCE_PASSWORD}" \
HARBOR_DJ_PORT="${HARBOR_DJ_PORT:-8005}" \
HARBOR_DJ_PASSWORD="${HARBOR_DJ_PASSWORD}" \
liquidsoap "$ROOT_DIR/broadcast/radio.liq" &
PIDS+=($!)

echo ""
echo "=============================================================="
echo " Radio For All (Icecast + Liquidsoap + FFmpeg) is LIVE!"
echo " - Web App & Admin Studio: http://localhost:${APP_PORT}"
echo " - Direct Icecast Status : http://localhost:${ICECAST_PORT}"
echo " - Live DJ Harbor Input  : host 127.0.0.1 port 8005 mount /live"
echo " Press Ctrl+C to stop all services."
echo "=============================================================="

wait
