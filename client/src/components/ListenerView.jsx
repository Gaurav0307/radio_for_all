import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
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
  Megaphone,
  HeartHandshake,
  Send,
  QrCode,
  ExternalLink,
  Heart,
} from 'lucide-react';
import AudioVisualizer, { ensureAudioVisualizerContext } from './AudioVisualizer.jsx';
import { getAccentTheme } from '../utils/theme.js';
import {
  describeSchedule,
  formatClockTime,
  formatDurationMs,
  formatShortDateTime,
} from '../utils/format.js';

const StationClock = memo(function StationClock({ clockOffsetRef }) {
  const [nowMs, setNowMs] = useState(() => Date.now() + clockOffsetRef.current);

  useEffect(() => {
    const id = setInterval(() => {
      setNowMs(Date.now() + clockOffsetRef.current);
    }, 1000);
    return () => clearInterval(id);
  }, [clockOffsetRef]);

  return (
    <div className="hidden md:flex items-center gap-2 px-3 py-1.5 rounded-lg bg-zinc-900/90 border border-zinc-800 text-xs text-zinc-300 font-mono-tech">
      <Clock className="w-3.5 h-3.5 text-amber-400" />
      <span>{formatClockTime(nowMs)}</span>
    </div>
  );
});

const LiveProgressBar = memo(function LiveProgressBar({
  trackStartedAtMs,
  durationMs,
  clockOffsetRef,
  progressClass,
}) {
  const [posMs, setPosMs] = useState(0);

  useEffect(() => {
    const update = () => {
      const serverNow = Date.now() + clockOffsetRef.current;
      setPosMs(Math.min(durationMs, Math.max(0, serverNow - trackStartedAtMs)));
    };
    update();
    const id = setInterval(update, 500);
    return () => clearInterval(id);
  }, [trackStartedAtMs, durationMs, clockOffsetRef]);

  const pct = durationMs > 0 ? Math.min(100, (posMs / durationMs) * 100) : 0;

  return (
    <div className="space-y-2">
      <div className="h-2 w-full rounded-full bg-zinc-800 overflow-hidden">
        <div
          className={`h-full bg-gradient-to-r ${progressClass} transition-all duration-300`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <div className="flex items-center justify-between text-xs font-mono-tech text-zinc-400">
        <span>{formatDurationMs(posMs)}</span>
        <span className="text-zinc-500">Live radio stream • synced to station clock</span>
        <span>{formatDurationMs(durationMs)}</span>
      </div>
    </div>
  );
});

export default function ListenerView({ onOpenAdmin }) {
  const [broadcast, setBroadcast] = useState(null);
  const [scheduleList, setScheduleList] = useState([]);
  const [catalogTracks, setCatalogTracks] = useState([]);
  const [requestsEnabled, setRequestsEnabled] = useState(true);
  const [recentRequests, setRecentRequests] = useState([]);
  const [reqForm, setReqForm] = useState({
    listenerName: '',
    trackId: '',
    requestedTitle: '',
    requestedArtist: '',
    dedicationNote: '',
  });
  const [reqSubmitting, setReqSubmitting] = useState(false);
  const [reqNotice, setReqNotice] = useState('');
  const [reqError, setReqError] = useState('');

  const [tunedIn, setTunedIn] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [volume, setVolume] = useState(0.85);
  const [syncNotice, setSyncNotice] = useState('');
  const [audioError, setAudioError] = useState('');

  const audioRef = useRef(null);
  const preloadAudioRef = useRef(null);
  const preloadedTrackIdRef = useRef(null);
  const clockOffsetRef = useRef(0);
  const loadedSignatureRef = useRef('');
  const lastStateSignatureRef = useRef('');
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

  const fetchRequestsAndCatalog = useCallback(async () => {
    try {
      const [catRes, reqRes] = await Promise.all([
        fetch('/api/radio/catalog'),
        fetch('/api/radio/requests'),
      ]);
      if (catRes.ok) {
        const d = await catRes.json();
        setRequestsEnabled(d.enabled !== false);
        setCatalogTracks(d.tracks || []);
      }
      if (reqRes.ok) {
        const d = await reqRes.json();
        setRecentRequests(d.requests || []);
      }
    } catch {
      // ignore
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
        // Skip seeking on fresh track starts (< 1.2s in) to avoid an extra range round-trip
        pendingSeekSecRef.current = expectedSec > 1.2 ? expectedSec : null;
        setAudioError('');
        audio.playbackRate = 1.0;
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
        // Never interrupt active buffering/seeking
        if (!audio.seeking && audio.readyState >= 3) {
          const drift = expectedSec - audio.currentTime; // positive = behind live clock
          const absDrift = Math.abs(drift);
          if (absDrift > 10) {
            audio.playbackRate = 1.0;
            audio.currentTime = expectedSec;
            setSyncNotice('Resynced to live broadcast');
            setTimeout(() => setSyncNotice(''), 2500);
          } else if (absDrift > 2.5) {
            // Smooth rate catch-up prevents audio jumps and Wi-Fi re-buffering stutters
            audio.playbackRate = drift > 0 ? 1.04 : 0.96;
          } else if (absDrift < 0.8 && audio.playbackRate !== 1.0) {
            audio.playbackRate = 1.0;
          }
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
    fetchRequestsAndCatalog();

    const es = new EventSource('/api/radio/events');

    es.addEventListener('broadcast_state', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.serverTimeMs) {
          clockOffsetRef.current = data.serverTimeMs - Date.now();
        }
        const visualSig = JSON.stringify({
          onAir: data.onAir,
          pl: data.playlist?.id,
          tr: data.track?.id,
          st: data.playback?.trackStartedAtMs,
          lc: data.listenerCount,
          sn: data.station,
          nb: data.nextBroadcast?.startMs,
        });
        if (lastStateSignatureRef.current !== visualSig || data.reason !== 'heartbeat') {
          lastStateSignatureRef.current = visualSig;
          setBroadcast(data);
        }
        if (data.reason === 'admin_update' || data.reason === 'transition') {
          fetchSchedule();
          fetchRequestsAndCatalog();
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
  }, [fetchSchedule, fetchRequestsAndCatalog, syncAudioToState]);

  // Preload the next track in the background when tuned in for seamless Wi-Fi transitions
  useEffect(() => {
    const pre = preloadAudioRef.current;
    if (!pre) return;
    const nextTrack = tunedIn && broadcast?.onAir ? broadcast?.upNext?.[0] : null;
    if (!nextTrack?.id) {
      if (preloadedTrackIdRef.current !== null) {
        preloadedTrackIdRef.current = null;
        pre.removeAttribute('src');
      }
      return;
    }
    if (preloadedTrackIdRef.current !== nextTrack.id) {
      preloadedTrackIdRef.current = nextTrack.id;
      pre.src = `/api/tracks/${nextTrack.id}/stream`;
      pre.load();
    }
  }, [tunedIn, broadcast]);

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
    // Initialize/resume Web Audio context synchronously inside user click gesture
    ensureAudioVisualizerContext(audio);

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

  const handleSubmitRequest = async (e) => {
    e.preventDefault();
    setReqError('');
    setReqNotice('');
    setReqSubmitting(true);
    try {
      const payload = {
        listenerName: reqForm.listenerName,
        trackId: reqForm.trackId || null,
        requestedTitle: reqForm.requestedTitle,
        requestedArtist: reqForm.requestedArtist,
        dedicationNote: reqForm.dedicationNote,
      };
      const res = await fetch('/api/radio/requests', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not submit song request');
      setReqForm({
        listenerName: reqForm.listenerName,
        trackId: '',
        requestedTitle: '',
        requestedArtist: '',
        dedicationNote: '',
      });
      setReqNotice('Request sent to the station admin! Check the queue below.');
      fetchRequestsAndCatalog();
      setTimeout(() => setReqNotice(''), 5000);
    } catch (err) {
      setReqError(err.message);
    } finally {
      setReqSubmitting(false);
    }
  };

  const station = broadcast?.station || {
    station_name: 'Radio For All',
    station_tagline: 'Live Curated Internet Broadcast',
    station_genre: 'Community Radio',
    station_accent: 'amber',
    station_announcement: '',
    artworkUrl: null,
    requests_enabled: '1',
    donation_enabled: '0',
    donation_title: 'Support Our Station',
    donation_description: '',
    donation_link: '',
    donationQrUrl: null,
  };
  const theme = getAccentTheme(station.station_accent);
  const showSongRequests =
    station.requests_enabled !== undefined ? station.requests_enabled !== '0' : requestsEnabled;
  const showDonation = station.donation_enabled === '1';
  const safeDonationHref =
    station.donation_link && /^(https?:\/\/|upi:\/\/)/i.test(station.donation_link.trim())
      ? station.donation_link.trim()
      : null;

  const onAir = Boolean(broadcast?.onAir);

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
      <audio ref={preloadAudioRef} preload="auto" muted className="hidden" aria-hidden="true" />

      {/* Ambient radial studio glow */}
      <div className="pointer-events-none fixed inset-0 overflow-hidden">
        <div
          className={`absolute -top-40 left-1/2 -translate-x-1/2 w-[780px] h-[420px] rounded-full blur-[140px] transition-colors duration-1000 ${
            onAir ? theme.glow : 'bg-zinc-700/10'
          }`}
        />
      </div>

      {/* Top Header */}
      <header className="relative z-10 border-b border-zinc-800/80 bg-zinc-950/80 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5">
            <div
              className={`relative w-12 h-12 rounded-xl flex items-center justify-center border overflow-hidden ${
                onAir
                  ? theme.iconBox
                  : 'bg-zinc-900 border-zinc-800 text-zinc-500'
              }`}
            >
              {station.artworkUrl ? (
                <img
                  src={station.artworkUrl}
                  alt={station.station_name}
                  className="w-full h-full object-cover"
                />
              ) : (
                <Radio className="w-5 h-5" />
              )}
              {onAir && (
                <span className="absolute top-1 right-1 w-2.5 h-2.5 rounded-full bg-red-500 ring-2 ring-zinc-950" />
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
            <StationClock clockOffsetRef={clockOffsetRef} />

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
        {station.station_announcement && (
          <div className={`rounded-2xl border px-4 py-3 flex items-center gap-3 text-sm ${theme.pill}`}>
            <Megaphone className="w-4 h-4 shrink-0" />
            <span className="font-medium">{station.station_announcement}</span>
          </div>
        )}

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
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-xs font-medium ${theme.pill}`}>
                  {broadcast.isRequest ? (
                    <>
                      <HeartHandshake className="w-3.5 h-3.5" />
                      Listener Request
                    </>
                  ) : broadcast.playlist.playMode === 'loop' ? (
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

              {onAir && broadcast.track?.isJingle && (
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-purple-500/15 border border-purple-500/40 text-purple-300 text-xs font-medium">
                  <Megaphone className="w-3.5 h-3.5" />
                  {broadcast.track.jingleRole || 'Station ID'}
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
                  <div className="w-20 h-20 rounded-full bg-zinc-900 border-2 border-zinc-700 overflow-hidden flex items-center justify-center shadow-lg">
                    {station.artworkUrl ? (
                      <img
                        src={station.artworkUrl}
                        alt={station.station_name}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className={`w-full h-full bg-gradient-to-br ${theme.progress} flex items-center justify-center`}>
                        <Disc3 className="w-8 h-8 text-zinc-950" />
                      </div>
                    )}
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
                    <div className={`text-xs font-semibold uppercase tracking-widest flex items-center gap-2 ${theme.textAccent}`}>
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
                    {broadcast.isRequest && broadcast.request && (
                      <div className={`mt-2 inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs ${theme.pill}`}>
                        <HeartHandshake className="w-3.5 h-3.5 shrink-0" />
                        <span>
                          Requested by <strong>{broadcast.request.listenerName}</strong>
                          {broadcast.request.dedicationNote
                            ? ` — "${broadcast.request.dedicationNote}"`
                            : ''}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Live Spectrum Visualizer */}
                  <div className="rounded-2xl bg-zinc-950/90 border border-zinc-800/90 px-4 pt-4 pb-2">
                    <AudioVisualizer
                      audioRef={audioRef}
                      isPlaying={isPlaying}
                      isMuted={isMuted}
                      isOnAir={onAir}
                      vizColors={theme}
                    />
                  </div>

                  {/* Read-only Live Broadcast Progress */}
                  <LiveProgressBar
                    trackStartedAtMs={broadcast.playback.trackStartedAtMs}
                    durationMs={broadcast.track.durationMs}
                    clockOffsetRef={clockOffsetRef}
                    progressClass={theme.progress}
                  />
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
                      : `bg-gradient-to-r ${theme.cta}`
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
                    onClick={() => {
                      ensureAudioVisualizerContext(audioRef.current);
                      setIsMuted((m) => !m);
                    }}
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
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium text-zinc-200 truncate">
                          {t.title}
                        </span>
                        {t.isRequest && (
                          <span className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${theme.pill}`}>
                            Request • {t.listenerName}
                          </span>
                        )}
                        {t.isJingle && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-purple-500/15 text-purple-300 border border-purple-500/30">
                            {t.jingleRole || 'Jingle'}
                          </span>
                        )}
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

        {/* Listener Song Requests & Dedications */}
        {showSongRequests && (
          <section className="rounded-2xl bg-zinc-900/70 border border-zinc-800/80 p-6 grid grid-cols-1 lg:grid-cols-12 gap-6">
            <form onSubmit={handleSubmitRequest} className="lg:col-span-6 space-y-4">
              <div>
                <h3 className="text-base font-semibold text-white flex items-center gap-2">
                  <HeartHandshake className={`w-4 h-4 ${theme.textAccent}`} />
                  Request a Song & Send a Dedication
                </h3>
                <p className="text-xs text-zinc-400 mt-1">
                  Pick a song from the station library or suggest one for the DJ to queue live.
                </p>
              </div>

              {reqError && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-300">
                  {reqError}
                </div>
              )}
              {reqNotice && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/40 text-xs text-emerald-300">
                  {reqNotice}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">Your Name</label>
                  <input
                    type="text"
                    value={reqForm.listenerName}
                    onChange={(e) =>
                      setReqForm((f) => ({ ...f, listenerName: e.target.value }))
                    }
                    placeholder="e.g., Alex"
                    className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-zinc-400 mb-1">
                    Pick from Station Library (Optional)
                  </label>
                  <select
                    value={reqForm.trackId}
                    onChange={(e) => {
                      const val = e.target.value;
                      const match = catalogTracks.find((t) => String(t.id) === val);
                      setReqForm((f) => ({
                        ...f,
                        trackId: val,
                        requestedTitle: match ? match.title : '',
                        requestedArtist: match ? match.artist : '',
                      }));
                    }}
                    className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                  >
                    <option value="">-- Or type a custom song below --</option>
                    {catalogTracks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title} — {t.artist}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {!reqForm.trackId && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">Song Title *</label>
                    <input
                      type="text"
                      value={reqForm.requestedTitle}
                      onChange={(e) =>
                        setReqForm((f) => ({ ...f, requestedTitle: e.target.value }))
                      }
                      placeholder="Enter song name"
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                      required={!reqForm.trackId}
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-zinc-400 mb-1">Artist</label>
                    <input
                      type="text"
                      value={reqForm.requestedArtist}
                      onChange={(e) =>
                        setReqForm((f) => ({ ...f, requestedArtist: e.target.value }))
                      }
                      placeholder="Artist name"
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">
                  Dedication / Shoutout Note (Optional)
                </label>
                <input
                  type="text"
                  value={reqForm.dedicationNote}
                  onChange={(e) =>
                    setReqForm((f) => ({ ...f, dedicationNote: e.target.value }))
                  }
                  placeholder="Happy Friday everyone!"
                  className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                />
              </div>

              <button
                type="submit"
                disabled={reqSubmitting}
                className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-xs transition cursor-pointer shadow bg-gradient-to-r ${theme.cta} disabled:opacity-50`}
              >
                <Send className="w-3.5 h-3.5" />
                <span>{reqSubmitting ? 'Sending...' : 'Submit Song Request'}</span>
              </button>
            </form>

            <div className="lg:col-span-6 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-sm font-semibold text-white">Recent Listener Requests</h4>
                <span className="text-xs text-zinc-500">{recentRequests.length} recent</span>
              </div>
              {recentRequests.length === 0 ? (
                <div className="rounded-xl bg-zinc-950/60 border border-zinc-800/80 p-6 text-xs text-zinc-500">
                  No requests yet — be the first listener to request a track!
                </div>
              ) : (
                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                  {recentRequests.slice(0, 10).map((r) => (
                    <div
                      key={r.id}
                      className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800/80 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-zinc-200 truncate">
                          {r.requested_title}
                          {r.requested_artist ? (
                            <span className="text-zinc-400 font-normal"> — {r.requested_artist}</span>
                          ) : null}
                        </div>
                        <div className="text-[11px] text-zinc-500 truncate">
                          By {r.listener_name}
                          {r.dedication_note ? ` • "${r.dedication_note}"` : ''}
                        </div>
                      </div>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase shrink-0 ${
                          r.status === 'queued'
                            ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                            : r.status === 'played'
                              ? 'bg-zinc-800 text-zinc-400'
                              : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                        }`}
                      >
                        {r.status === 'queued'
                          ? 'Queued Air'
                          : r.status === 'played'
                            ? 'Aired'
                            : 'Pending'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        )}

        {/* Listener Support / Donation QR Code Section */}
        {showDonation && (
          <section className="rounded-2xl bg-zinc-900/70 border border-zinc-800/80 p-6 flex flex-col sm:flex-row items-center justify-between gap-6">
            <div className="space-y-2.5 text-center sm:text-left max-w-xl">
              <div className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full border text-xs font-medium ${theme.pill}`}>
                <Heart className="w-3.5 h-3.5" />
                Support the Station
              </div>
              <h3 className="text-xl font-bold text-white">
                {station.donation_title || 'Support Our Station'}
              </h3>
              {station.donation_description && (
                <p className="text-sm text-zinc-400 leading-relaxed">
                  {station.donation_description}
                </p>
              )}
              {safeDonationHref && (
                <div className="pt-1">
                  <a
                    href={safeDonationHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`inline-flex items-center gap-2 px-5 py-2.5 rounded-xl font-semibold text-xs transition shadow bg-gradient-to-r ${theme.cta}`}
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open Donation Link</span>
                  </a>
                </div>
              )}
            </div>

            {station.donationQrUrl ? (
              <div className="shrink-0 flex flex-col items-center gap-2">
                <div className="p-3 rounded-2xl bg-white shadow-xl border border-zinc-200">
                  <img
                    src={station.donationQrUrl}
                    alt="Donation QR Code"
                    className="w-40 h-40 object-contain block"
                  />
                </div>
                <span className="text-[11px] text-zinc-400 flex items-center gap-1">
                  <QrCode className="w-3.5 h-3.5" />
                  Scan QR code to donate
                </span>
              </div>
            ) : (
              <div className="shrink-0 w-40 h-40 rounded-2xl bg-zinc-950 border border-dashed border-zinc-800 flex flex-col items-center justify-center text-center p-4 text-xs text-zinc-500">
                <QrCode className="w-8 h-8 mb-2 text-zinc-600" />
                QR code not uploaded yet
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
