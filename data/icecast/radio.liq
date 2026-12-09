# Liquidsoap 2.x Broadcast Engine for Radio For All
# Consumes scheduled tracks dynamically from /api/internal/liquidsoap/next,
# applies per-track loudness amplification + multiband dynamics + smooth crossfades,
# accepts optional live DJ connections (OBS/Mixxx/BUTT on Harbor port 8005),
# and streams MP3 (256 kbps) & Opus (160 kbps) to Icecast2.

settings.init.daemon.set(false)
settings.log.stdout.set(true)
settings.log.level.set(3)
settings.server.telnet.set(false)

api_url = environment.get(default="http://app:8080/api/internal/liquidsoap/next?format=annotate", "RFA_API_URL")
now_playing_url = environment.get(default="http://app:8080/api/internal/liquidsoap/now-playing", "RFA_NOW_PLAYING_URL")
poll_url = environment.get(default="http://app:8080/api/internal/liquidsoap/poll", "RFA_POLL_URL")
api_token = environment.get(default="", "LIQUIDSOAP_TOKEN")
icecast_host = environment.get(default="icecast", "ICECAST_HOST")
icecast_port = int_of_string(environment.get(default="8000", "ICECAST_PORT"))
icecast_password = environment.get(default="rfa-source-secret", "ICECAST_SOURCE_PASSWORD")
harbor_port = int_of_string(environment.get(default="8005", "HARBOR_DJ_PORT"))
harbor_password = environment.get(default="rfa-dj-live", "HARBOR_DJ_PASSWORD")
station_name = environment.get(default="Radio For All", "STATION_NAME")

def fetch_next_track() =
  try
    headers = api_token != "" ? [("X-Liquidsoap-Token", api_token)] : []
    resp = http.get(headers=headers, timeout=4.0, api_url)
    trimmed = string.trim(resp)
    if resp.status_code == 200 and trimmed != "" then
      request.create(trimmed)
    else
      null()
    end
  catch _ do
    null()
  end
end

# Dynamic Auto-DJ queue driven by Radio For All's SQLite schedule
raw_dj = request.dynamic(
  prefetch=1,
  timeout=10.0,
  fetch_next_track
)

# Normalize each track via its measured loudness gain (`liq_amplify` metadata from annotate URI)
auto_dj = amplify(1.0, override="liq_amplify", raw_dj)

# Smooth crossfade transitions between tracks & jingles
auto_dj = crossfade(duration=2.5, fade_out=1.5, fade_in=1.5, smart=true, auto_dj)

# Optional live DJ input (Mixxx, OBS, BUTT -> icecast/harbor port 8005)
live_dj = input.harbor(
  "live",
  port=harbor_port,
  password=harbor_password,
  icy=true,
  buffer=2.0,
  max=6.0
)

# Smoothly crossfade/switch to Live DJ when connected, else Auto-DJ, else silent standby bed
radio = fallback(
  track_sensitive=false,
  transitions=[
    fun (a, b) -> sequence([fade.out(duration=1.5, a), fade.in(duration=0.8, b)]),
    fun (a, b) -> sequence([fade.out(duration=1.5, a), fade.in(duration=0.8, b)]),
    fun (a, b) -> sequence([fade.out(duration=1.5, a), fade.in(duration=0.8, b)])
  ],
  [live_dj, auto_dj, blank(id="standby")]
)

# Master Broadcast DSP Chain: DC filter + Broadcast Compression + Brickwall Peak Limiter
radio = filter.iir.eq.high(frequency=30., radio)
radio = compress(attack=8.0, release=180.0, threshold=-18.0, ratio=3.5, knee=6.0, gain=2.0, radio)
radio = limit(attack=1.0, release=60.0, threshold=-1.5, radio)
radio = mksafe(radio)

current_cue_id = ref("")

# Inform Radio For All backend when a track actually enters Icecast output
def notify_track_start(m) =
  tid = m["rfa_track_id"]
  cue_id = m["rfa_cue_id"]
  if tid != "" then
    current_cue_id := cue_id
    payload = json.stringify({ trackId = tid, cueId = cue_id })
    thread.run(fast=false, {
      try
        base_headers = [("Content-Type", "application/json")]
        headers = api_token != "" ? list.append(base_headers, [("X-Liquidsoap-Token", api_token)]) : base_headers
        resp = http.post(data=payload, headers=headers, timeout=3.0, now_playing_url)
        log(level=3, "Synced UI now-playing track=#{tid} cue=#{cue_id} http=#{resp.status_code}")
      catch err do
        log(level=2, "Failed now-playing webhook: #{err}")
      end
    })
  end
end

radio.on_metadata(notify_track_start)

# Poll backend every 2s so scheduled show transitions, playlist saves, and mode switches crossfade immediately
def poll_schedule_sync() =
  try
    headers = api_token != "" ? [("X-Liquidsoap-Token", api_token)] : []
    url = "#{poll_url}?cueId=#{current_cue_id()}"
    resp = http.get(headers=headers, timeout=2.0, url)
    action = string.trim(resp)
    if resp.status_code == 200 then
      if action == "SKIP" then
        log(level=3, "Schedule/admin change detected — crossfading to active track")
        list.iter(fun (r) -> request.destroy(r), raw_dj.queue())
        raw_dj.set_queue([])
        raw_dj.skip()
      elsif action == "FLUSH" then
        log(level=3, "Queued request/announcement detected — flushing prefetched queue")
        list.iter(fun (r) -> request.destroy(r), raw_dj.queue())
        raw_dj.set_queue([])
      end
    end
  catch _ do
    ()
  end
end

thread.run(fast=false, delay=3.0, every=2.0, poll_schedule_sync)

# Output 1: Universal 256 kbps MP3 stream (for browsers, Sonos, VLC, mobile)
output.icecast(
  %mp3(bitrate=256, samplerate=44100, stereo=true),
  host=icecast_host,
  port=icecast_port,
  password=icecast_password,
  mount="/radio.mp3",
  name=station_name,
  description="Live Automated Radio Broadcast (MP3 256k)",
  genre="Community Radio",
  public=false,
  radio
)

# Output 2: High-efficiency 160 kbps Opus stream
output.icecast(
  %opus(bitrate=160, application="audio", vbr="constrained"),
  host=icecast_host,
  port=icecast_port,
  password=icecast_password,
  mount="/radio.opus",
  name="#{station_name} (Opus HD)",
  description="Live Automated Radio Broadcast (Opus 160k)",
  genre="Community Radio",
  public=false,
  radio
)
