import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Radio,
  Volume2,
  VolumeX,
  Users,
  Calendar,
  Clock,
  Disc3,
  Repeat,
  PlayCircle,
  Pause,
  Play,
  Shield,
  Waves,
  Sparkles,
} from 'lucide-react';
import AudioVisualizer from './AudioVisualizer.jsx';
import {
  describeSchedule,
  formatClockTime,
  formatDurationMs,
  formatShortDateTime,
} from '../utils/format.js';

export default function ListenerView({ onOpenAdmin }) {
  const [broadcast, setBroadcast] = useState(null);
  const [scheduleList, setScheduleList] = useState([]);
  const [tunedIn, setTunedIn] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(0.85);
  const [livePositionMs, setLivePositionMs] = useState(0);
  const [clockNowMs, setClockNowMs] = useState(Date.now());
  const [syncNotice, setSyncNotice] = useState('');
  const [audioError, setAudioError] = useState('');

  const audioRef = useRef(null);
  const clockOffsetRef = useRef(0);
  const loadedSignatureRef = useRef('');
  const pendingSeekSecRef = useRef(null);
  const tunedInRef = useRef(false);

  useEffect(() => {
    tunedInRef.current = tunedIn;
  }, [tunedIn]);

  const fetchSchedule = useCallback(async () => {
    try {
      const res = await fetch('/api/radio/schedule?days=7');
      if (res.ok) {
        const data = await res.json();
        setScheduleList(data.occurrences || []);
      }
    } catch {
      // ignore transient network errors
    }
  }, []);

  const computeExpectedOffsetSec = useCallback((state) => {
    if (!state?.onAir || !state.playback) return 0;
    const serverNow = Date.now() + clockOffsetRef.current;
    const elapsedMs = Math.max(0, serverNow - state.playback.trackStartedAtMs);
    const maxSec = Math.max(0.1, (state.track?.durationMs || 0) / 1000 - 0.25);
    return Math.min(maxSec, elapsedMs / 1000);
  }, []);

  const syncAudioToState = useCallback(
    (state, forcePlay = false) => {
      const audio = audioRef.current;
      if (!audio) return;

      if (!state?.onAir || !state.track) {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        loadedSignatureRef.current = '';
        setIsPlaying(false);
        return;
      }

      if (!tunedInRef.current && !forcePlay) return;

      const sig = `${state.playlist.id}:${state.track.id}:${state.playback.trackStartedAtMs}`;
      const expectedSec = computeExpectedOffsetSec(state);

      if (loadedSignatureRef.current !== sig) {
        loadedSignatureRef.current = sig;
        pendingSeekSecRef.current = expectedSec;
        setAudioError('');
        audio.src = state.track.streamUrl;
        audio.load();
        audio
          .play()
          .then(() => {
            setIsPlaying(true);
          })
          .catch((err) => {
            setIsPlaying(false);
            if (err?.name === 'NotAllowedError') {
              setTunedIn(false);
            }
          });
      } else {
        const drift = Math.abs(audio.currentTime - expectedSec);
        if (drift > 2.5 && audio.readyState >= 1) {
          audio.currentTime = expectedSec;
          setSyncNotice('Resynced to live broadcast');
          setTimeout(() => setSyncNotice(''), 2500);
        }
        if (audio.paused && (tunedInRef.current || forcePlay)) {
          audio
            .play()
            .then(() => setIsPlaying(true))
            .catch(() => {});
        }
      }
    },
    [computeExpectedOffsetSec]
  );

  // Connect to SSE stream for instant live track transitions & schedule updates
  useEffect(() => {
    let active = true;

    fetch('/api/radio/state')
      .then((r) => r.json())
      .then((data) => {
        if (!active) return;
        if (data.serverTimeMs) {
          clockOffsetRef.current = data.serverTimeMs - Date.now();
        }
        setBroadcast(data);
      })
      .catch(() => {});

    fetchSchedule();

    const es = new EventSource('/api/radio/events');

    es.addEventListener('broadcast_state', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.serverTimeMs) {
          clockOffsetRef.current = data.serverTimeMs - Date.now();
        }
        setBroadcast(data);
        if (data.reason === 'admin_update' || data.reason === 'transition') {
          fetchSchedule();
        }
        syncAudioToState(data, false);
      } catch {
        // ignore parse errors
      }
    });

    es.addEventListener('listener_count', (e) => {
      try {
        const { listenerCount } = JSON.parse(e.data);
        setBroadcast((prev) => (prev ? { ...prev, listenerCount } : prev));
      } catch {
        // ignore
      }
    });

    return () => {
      active = false;
      es.close();
    };
  }, [fetchSchedule, syncAudioToState]);

  // Smooth progress & station clock ticker
  useEffect(() => {
    const id = setInterval(() => {
      const serverNow = Date.now() + clockOffsetRef.current;
      setClockNowMs(serverNow);
      if (broadcast?.onAir && broadcast.playback) {
        const pos = Math.min(
          broadcast.track.durationMs,
          Math.max(0, serverNow - broadcast.playback.trackStartedAtMs)
        );
        setLivePositionMs(pos);
      } else {
        setLivePositionMs(0);
      }
    }, 250);
    return () => clearInterval(id);
  }, [broadcast]);

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = isMuted ? 0 : volume;
    }
  }, [volume, isMuted]);

  const handleToggleTuneIn = async () => {
    const audio = audioRef.current;
    if (!audio) return;

    if (tunedIn) {
      setTunedIn(false);
      tunedInRef.current = false;
      audio.pause();
      setIsPlaying(false);
      return;
    }

    setTunedIn(true);
    tunedInRef.current = true;
    setAudioError('');

    if (broadcast?.onAir) {
      // Fetch freshest state right at click time for tight sync
      try {
        const res = await fetch('/api/radio/state');
        if (res.ok) {
          const fresh = await res.json();
          if (fresh.serverTimeMs) {
            clockOffsetRef.current = fresh.serverTimeMs - Date.now();
          }
          setBroadcast(fresh);
          loadedSignatureRef.current = '';
          syncAudioToState(fresh, true);
          return;
        }
      } catch {
        // fallback to existing state
      }
      loadedSignatureRef.current = '';
      syncAudioToState(broadcast, true);
    }
  };

  const handleLoadedMetadata = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (pendingSeekSecRef.current !== null && broadcast?.onAir) {
      const freshExpected = computeExpectedOffsetSec(broadcast);
      const target = Number.isFinite(freshExpected) ? freshExpected : pendingSeekSecRef.current;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.min(Math.max(0, audio.duration - 0.25), target);
      } else {
        audio.currentTime = target;
      }
      pendingSeekSecRef.current = null;
    }
  };

  const handleAudioEnded = () => {
    if (!tunedInRef.current) return;
    fetch('/api/radio/state')
      .then((r) => r.json())
      .then((fresh) => {
        if (fresh.serverTimeMs) {
          clockOffsetRef.current = fresh.serverTimeMs - Date.now();
        }
        setBroadcast(fresh);
        syncAudioToState(fresh, true);
      })
      .catch(() => {});
  };

  const station = broadcast?.station || {
    station_name: 'Radio For All',
    station_tagline: 'Live Curated Internet Broadcast',
    station_genre: 'Community Radio',
  };

  const onAir = Boolean(broadcast?.onAir);
  const progressPct =
    onAir && broadcast?.track?.durationMs > 0
      ? Math.min(100, (livePositionMs / broadcast.track.durationMs) * 100)
      : 0;

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      <audio
        ref={audioRef}
        preload="auto"
        onLoadedMetadata={handleLoadedMetadata}
        onEnded={handleAudioEnded}
        onPlay={() => setIsPlaying(true)}
        onPause={() => setIsPlaying(false)}
        onError={() => {
          setIsPlaying(false);
          setAudioError('Audio stream interrupted — retrying on next broadcast tick.');
        }}
      />

      {/* Ambient radial studio glow */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div
          className={`absolute -top-40 left-1/2 -translate-x-1/2 w-[780px] h-[420px] rounded-full blur-[140px] transition-colors duration-1000 ${
            onAir ? 'bg-amber-500/15' : 'bg-zinc-700/10'
          }`}
        />
      </div>

      {/* Top Header */}
      <header className="relative z-10 border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div
              className={`relative w-11 h-11 rounded-xl flex items-center justify-center border ${
                onAir
                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-400'
                  : 'bg-zinc-900 border-zinc-800 text-zinc-500'
              }`}
            >
              <Radio className="w-5 h-5" />
              {onAir && (
                <span className="absolute -top-1 -right-1 w-3 h-3 rounded-full bg-red-500 border-2 border-zinc-950" />
              )}
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-lg sm:text-xl font-bold tracking-tight text-white">
                  {station.station_name}
                </h1>
                <span className="hidden sm:inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-zinc-900 border border-zinc-800 text-zinc-400">
                  {station.station_genre || 'Live Radio'}
                </span>
              </div>
              <p className="text-xs sm:text-sm text-zinc-400">{station.station_tagline}</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <div className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-lg bg-zinc-900/90 border border-zinc-800 text-xs text-zinc-300 font-mono-tech">
              <Clock className="w-3.5 h-3.5 text-amber-400" />
              <span>{formatClockTime(clockNowMs)}</span>
            </div>

            <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900/90 border border-zinc-800 text-xs text-zinc-300">
              <Users className="w-3.5 h-3.5 text-emerald-400" />
              <span className="font-semibold">{broadcast?.listenerCount ?? 1}</span>
              <span className="text-zinc-500 hidden sm:inline">listening</span>
            </div>

            <button
              onClick={onOpenAdmin}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700/80 text-xs font-medium text-zinc-200 transition cursor-pointer"
            >
              <Shield className="w-3.5 h-3.5 text-amber-400" />
              <span>Admin Studio</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="relative z-10 flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-8 space-y-8">
        {/* Live Broadcast Console */}
        <section className="rounded-3xl bg-gradient-to-b from-zinc-900/95 to-zinc-950 border border-zinc-800/90 shadow-2xl overflow-hidden">
          {/* Console Top Status Bar */}
          <div className="px-6 py-4 border-b border-zinc-800/80 flex flex-wrap items-center justify-between gap-3 bg-zinc-900/60">
            <div className="flex items-center gap-3">
              {onAir ? (
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-red-500/15 border border-red-500/40 text-red-400 text-xs font-bold tracking-wider uppercase">
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="on-air-pulse absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75" />
                    <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-red-500" />
                  </span>
                  On Air • Live Broadcast
                </div>
              ) : (
                <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-zinc-800 border border-zinc-700 text-zinc-400 text-xs font-semibold tracking-wider uppercase">
                  <span className="h-2 w-2 rounded-full bg-zinc-500" />
                  Off Air • Standby
                </div>
              )}

              {onAir && broadcast.playlist && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs font-medium">
                  {broadcast.playlist.playMode === 'loop' ? (
                    <>
                      <Repeat className="w-3.5 h-3.5" />
                      Play in a Loop
                    </>
                  ) : (
                    <>
                      <PlayCircle className="w-3.5 h-3.5" />
                      Play Once
                    </>
                  )}
                </span>
              )}

              {onAir && broadcast.isFallback && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-zinc-800 text-zinc-300 text-xs">
                  <Sparkles className="w-3 h-3 text-amber-400" />
                  24/7 Auto-DJ
                </span>
              )}
            </div>

            <div className="flex items-center gap-2 text-xs text-zinc-400">
              {syncNotice && <span className="text-emerald-400 font-medium">{syncNotice}</span>}
              {onAir && broadcast.schedule && (
                <span className="font-mono-tech text-zinc-400">
                  Slot: {broadcast.schedule.startTime}
                  {broadcast.schedule.endTime ? `–${broadcast.schedule.endTime}` : ' (Play Once)'}
                </span>
              )}
            </div>
          </div>

          {/* Main Player Area */}
          <div className="p-6 sm:p-8 grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
            {/* Turntable / Deck Visual */}
            <div className="lg:col-span-4 flex flex-col items-center justify-center">
              <div className="relative w-48 h-48 sm:w-56 sm:h-56 rounded-full bg-zinc-950 border-4 border-zinc-800 shadow-inner flex items-center justify-center">
                <div
                  className={`w-40 h-40 sm:w-44 sm:h-44 rounded-full bg-gradient-to-tr from-zinc-900 via-zinc-800 to-zinc-900 border border-zinc-700/60 flex items-center justify-center ${
                    isPlaying && onAir ? 'animate-[spin_10s_linear_infinite]' : ''
                  }`}
                >
                  <div className="w-16 h-16 rounded-full bg-gradient-to-br from-amber-400 to-red-600 flex items-center justify-center shadow-lg">
                    <Disc3 className="w-8 h-8 text-zinc-950" />
                  </div>
                </div>
                {onAir && (
                  <div className="absolute -bottom-3 px-3 py-1 rounded-full bg-zinc-900 border border-zinc-700 text-[11px] font-mono-tech text-amber-400 shadow">
                    TRACK {broadcast.playback.trackIndex + 1} / {broadcast.playback.totalTracks}
                  </div>
                )}
              </div>
            </div>

            {/* Now Playing Metadata + Controls */}
            <div className="lg:col-span-8 space-y-6">
              {onAir ? (
                <>
                  <div className="space-y-1.5">
                    <div className="text-xs font-semibold uppercase tracking-widest text-amber-400/90 flex items-center gap-2">
                      <Waves className="w-3.5 h-3.5" />
                      <span>Now Broadcasting • {broadcast.playlist.name}</span>
                    </div>
                    <h2 className="text-2xl sm:text-4xl font-bold text-white tracking-tight leading-tight">
                      {broadcast.track.title}
                    </h2>
                    <p className="text-base sm:text-lg text-zinc-300">
                      {broadcast.track.artist}
                      {broadcast.track.album ? (
                        <span className="text-zinc-500"> — {broadcast.track.album}</span>
                      ) : null}
                    </p>
                  </div>

                  {/* Live Spectrum Visualizer */}
                  <div className="rounded-2xl bg-zinc-950/90 border border-zinc-800/90 px-4 pt-4 pb-2">
                    <AudioVisualizer
                      audioRef={audioRef}
                      isPlaying={isPlaying}
                      isOnAir={onAir}
                    />
                  </div>

                  {/* Read-only Live Broadcast Progress */}
                  <div className="space-y-2">
                    <div className="h-2 w-full rounded-full bg-zinc-800 overflow-hidden">
                      <div
                        className="h-full bg-gradient-to-r from-amber-500 to-red-500 transition-all duration-200"
                        style={{ width: `${progressPct}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs font-mono-tech text-zinc-400">
                      <span>{formatDurationMs(livePositionMs)}</span>
                      <span className="text-zinc-500">
                        Live radio stream • synced to station clock
                      </span>
                      <span>{formatDurationMs(broadcast.track.durationMs)}</span>
                    </div>
                  </div>
                </>
              ) : (
                <div className="py-8 space-y-4">
                  <h2 className="text-2xl sm:text-3xl font-bold text-zinc-200">
                    Station is currently between broadcasts
                  </h2>
                  <p className="text-zinc-400 max-w-xl">
                    No playlist is scheduled for this exact moment. Tune in or check the upcoming
                    broadcast schedule below — playback will start automatically as soon as the
                    next show goes on air.
                  </p>
                  {broadcast?.nextBroadcast && (
                    <div className="inline-flex items-center gap-3 px-4 py-3 rounded-xl bg-zinc-900 border border-zinc-800">
                      <Calendar className="w-5 h-5 text-amber-400" />
                      <div className="text-sm">
                        <div className="text-zinc-400 text-xs">Next Scheduled Show</div>
                        <div className="font-semibold text-white">
                          {broadcast.nextBroadcast.playlistName} •{' '}
                          {formatShortDateTime(broadcast.nextBroadcast.startMs)}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {audioError && (
                <div className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                  {audioError}
                </div>
              )}

              {/* Primary Tune In + Volume Controls */}
              <div className="flex flex-wrap items-center gap-4 pt-1">
                <button
                  onClick={handleToggleTuneIn}
                  className={`inline-flex items-center gap-3 px-7 py-3.5 rounded-2xl font-semibold text-sm sm:text-base transition cursor-pointer shadow-lg ${
                    tunedIn
                      ? 'bg-zinc-800 hover:bg-zinc-700 text-white border border-zinc-600'
                      : 'bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-400 hover:to-orange-400 text-zinc-950 shadow-amber-500/20'
                  }`}
                >
                  {tunedIn ? (
                    <>
                      <Pause className="w-5 h-5" />
                      <span>Mute / Disconnect Stream</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-5 h-5 fill-current" />
                      <span>{onAir ? 'Tune In Live' : 'Wait for Next Broadcast'}</span>
                    </>
                  )}
                </button>

                <div className="flex items-center gap-3 px-4 py-2.5 rounded-2xl bg-zinc-900/90 border border-zinc-800">
                  <button
                    onClick={() => setIsMuted((m) => !m)}
                    className="text-zinc-300 hover:text-white transition cursor-pointer"
                    aria-label={isMuted ? 'Unmute' : 'Mute'}
                  >
                    {isMuted || volume === 0 ? (
                      <VolumeX className="w-5 h-5 text-zinc-500" />
                    ) : (
                      <Volume2 className="w-5 h-5 text-amber-400" />
                    )}
                  </button>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.02"
                    value={isMuted ? 0 : volume}
                    onChange={(e) => {
                      setIsMuted(false);
                      setVolume(parseFloat(e.target.value));
                    }}
                    className="w-24 sm:w-32 accent-amber-500 cursor-pointer"
                    aria-label="Volume"
                  />
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Bottom Grid: Up Next & Broadcast Schedule */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Up Next in Active Show */}
          <section className="lg:col-span-5 rounded-2xl bg-zinc-900/70 border border-zinc-800/80 p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white flex items-center gap-2">
                <Disc3 className="w-4 h-4 text-amber-400" />
                Up Next in This Show
              </h3>
              {onAir && broadcast?.playlist && (
                <span className="text-xs text-zinc-500">
                  {broadcast.playlist.trackCount} tracks total
                </span>
              )}
            </div>

            {onAir && broadcast?.upNext?.length > 0 ? (
              <ul className="divide-y divide-zinc-800/80">
                {broadcast.upNext.map((t, idx) => (
                  <li
                    key={`${t.id}-${idx}`}
                    className="py-3 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-medium text-zinc-200 truncate">
                        {t.title}
                      </div>
                      <div className="text-xs text-zinc-500 truncate">{t.artist}</div>
                    </div>
                    <span className="text-xs font-mono-tech text-zinc-400 shrink-0">
                      {formatDurationMs(t.durationMs)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="py-6 text-sm text-zinc-500">
                {onAir
                  ? broadcast?.playlist?.playMode === 'once'
                    ? 'Final track of this Play Once broadcast.'
                    : 'Single-track loop broadcast.'
                  : 'Waiting for the next scheduled playlist to begin.'}
              </div>
            )}
          </section>

          {/* Upcoming Station Schedule */}
          <section className="lg:col-span-7 rounded-2xl bg-zinc-900/70 border border-zinc-800/80 p-6 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white flex items-center gap-2">
                <Calendar className="w-4 h-4 text-amber-400" />
                Upcoming Broadcast Schedule
              </h3>
              <span className="text-xs text-zinc-500">Next 7 days</span>
            </div>

            {scheduleList.length > 0 ? (
              <div className="space-y-2.5 max-h-80 overflow-y-auto pr-1">
                {scheduleList.slice(0, 12).map((occ, idx) => (
                  <div
                    key={`${occ.scheduleId}-${occ.dateStr}-${idx}`}
                    className={`p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
                      occ.isCurrentlyActive
                        ? 'bg-amber-500/10 border-amber-500/40'
                        : 'bg-zinc-950/70 border-zinc-800/80'
                    }`}
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-white truncate">
                          {occ.playlistName}
                        </span>
                        {occ.isCurrentlyActive && (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-red-500 text-white">
                            Live Now
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-zinc-400">
                        {describeSchedule(occ)}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span
                        className={`px-2.5 py-1 rounded-full text-[11px] font-medium border ${
                          occ.playMode === 'loop'
                            ? 'bg-zinc-900 border-zinc-700 text-amber-300'
                            : 'bg-zinc-900 border-zinc-700 text-sky-300'
                        }`}
                      >
                        {occ.playMode === 'loop' ? 'Loop' : 'Play Once'}
                      </span>
                      <span className="text-xs text-zinc-500">
                        {occ.trackCount} tracks
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-sm text-zinc-500">
                No scheduled playlists in the next 7 days yet. Admins can create playlists and
                schedules in the Admin Studio.
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
