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
  Shuffle,
  History,
  Sliders,
} from 'lucide-react';
import AudioVisualizer from './AudioVisualizer.jsx';
import { EQ_PRESETS, getOrCreateAudioEngine } from '../utils/audioEngine.js';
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
  const [eqPreset, setEqPreset] = useState(() => {
    try {
      const saved = localStorage.getItem('rfa_eq_preset');
      return saved && EQ_PRESETS[saved] ? saved : 'broadcast';
    } catch {
      return 'broadcast';
    }
  });
  const [syncNotice, setSyncNotice] = useState('');
  const [audioError, setAudioError] = useState('');
  const [historyList, setHistoryList] = useState([]);
  const [likedTrackIds, setLikedTrackIds] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('rfa_liked_tracks') || '{}') || {};
    } catch {
      return {};
    }
  });
  const [likingId, setLikingId] = useState(null);

  const deckARef = useRef(null);
  const deckBRef = useRef(null);
  const audioRef = useRef(null);
  const engineRef = useRef(null);
  const activeDeckIdxRef = useRef(0);
  const standbyLoadedTrackIdRef = useRef(null);
  const pendingSeekRef = useRef({ deckIdx: null, sec: null });
  const broadcastRef = useRef(null);
  const clockOffsetRef = useRef(0);
  const loadedSignatureRef = useRef('');
  const lastStateSignatureRef = useRef('');
  const tunedInRef = useRef(false);
  const volumeRef = useRef(volume);
  const isMutedRef = useRef(isMuted);
  const tuneReqSeqRef = useRef(0);
  const syncNoticeTimerRef = useRef(null);
  const icecastRetryTimerRef = useRef(null);
  const endWaitTimerRef = useRef(null);
  const toggleTuneInRef = useRef(null);

  useEffect(() => {
    tunedInRef.current = tunedIn;
  }, [tunedIn]);

  useEffect(() => {
    volumeRef.current = volume;
    isMutedRef.current = isMuted;
  }, [volume, isMuted]);

  useEffect(() => {
    broadcastRef.current = broadcast;
  }, [broadcast]);

  useEffect(() => {
    return () => {
      tunedInRef.current = false;
      if (syncNoticeTimerRef.current) clearTimeout(syncNoticeTimerRef.current);
      if (icecastRetryTimerRef.current) clearTimeout(icecastRetryTimerRef.current);
      if (endWaitTimerRef.current) clearTimeout(endWaitTimerRef.current);
      for (const d of [deckARef.current, deckBRef.current]) {
        if (d) {
          d.pause();
          d.removeAttribute('src');
          d.load();
        }
      }
      if (engineRef.current) {
        engineRef.current.close();
        engineRef.current = null;
      }
    };
  }, []);

  const ensureEngine = useCallback(() => {
    const engine = getOrCreateAudioEngine(deckARef.current, deckBRef.current);
    if (engine) {
      engineRef.current = engine;
      engine.resume();
    }
    if (!audioRef.current) {
      audioRef.current = activeDeckIdxRef.current === 0 ? deckARef.current : deckBRef.current;
    }
    return engine;
  }, []);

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

  const fetchHistory = useCallback(async () => {
    try {
      const res = await fetch('/api/radio/history?limit=15');
      if (res.ok) {
        const data = await res.json();
        setHistoryList(data.history || []);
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

  const preloadStandbyDeck = useCallback((state) => {
    const standbyIdx = 1 - activeDeckIdxRef.current;
    const standbyDeck = standbyIdx === 0 ? deckARef.current : deckBRef.current;
    if (!standbyDeck) return;

    const nextTrack =
      tunedInRef.current && state?.onAir && state?.station?.broadcast_mode !== 'icecast'
        ? state?.upNext?.[0]
        : null;
    if (!nextTrack?.id) {
      if (standbyLoadedTrackIdRef.current !== null && standbyDeck.paused) {
        standbyLoadedTrackIdRef.current = null;
        standbyDeck.removeAttribute('src');
        standbyDeck.load();
      }
      return;
    }
    if (standbyLoadedTrackIdRef.current !== nextTrack.id && standbyDeck.paused) {
      standbyLoadedTrackIdRef.current = nextTrack.id;
      standbyDeck.src = `/api/tracks/${nextTrack.id}/stream`;
      standbyDeck.load();
    }
  }, []);

  const syncAudioToState = useCallback(
    (state, forcePlay = false) => {
      const deckA = deckARef.current;
      const deckB = deckBRef.current;
      if (!deckA || !deckB) return;

      const decks = [deckA, deckB];
      const activeIdx = activeDeckIdxRef.current;
      const activeDeck = decks[activeIdx];
      audioRef.current = activeDeck;
      const isIcecast = state?.station?.broadcast_mode === 'icecast';

      if (isIcecast) {
        if (!tunedInRef.current && !forcePlay) return;
        const iceSig = 'icecast:/stream';
        if (loadedSignatureRef.current !== iceSig || activeDeck.paused) {
          if (deckBRef.current) {
            deckBRef.current.pause();
            deckBRef.current.removeAttribute('src');
            deckBRef.current.load();
          }
          activeDeckIdxRef.current = 0;
          audioRef.current = deckA;
          standbyLoadedTrackIdRef.current = null;
          pendingSeekRef.current = { deckIdx: null, sec: null };
          loadedSignatureRef.current = iceSig;
          setAudioError('');
          deckA.playbackRate = 1.0;
          deckA.src = `/stream?t=${Date.now()}`;
          deckA.load();
          const engine = ensureEngine();
          if (engine) {
            engine.setDeckTrim(0, 1);
            engine.switchDecks(activeIdx, 0, 0);
          } else {
            deckA.volume = isMutedRef.current ? 0 : volumeRef.current;
            if (deckBRef.current) deckBRef.current.volume = 0;
          }
          deckA
            .play()
            .then(() => setIsPlaying(true))
            .catch((err) => {
              setIsPlaying(false);
              if (err?.name === 'NotAllowedError') {
                setTunedIn(false);
              } else {
                setAudioError('Icecast stream unavailable — check server/container status.');
              }
            });
        }
        return;
      }

      if (!state?.onAir || !state.track) {
        for (const d of decks) {
          d.pause();
          d.removeAttribute('src');
          d.load();
        }
        standbyLoadedTrackIdRef.current = null;
        loadedSignatureRef.current = '';
        pendingSeekRef.current = { deckIdx: null, sec: null };
        setIsPlaying(false);
        return;
      }

      if (!tunedInRef.current && !forcePlay) return;

      const sig = `${state.playlist.id}:${state.track.id}:${state.playback.trackStartedAtMs}`;
      const expectedSec = computeExpectedOffsetSec(state);

      if (loadedSignatureRef.current !== sig) {
        const wasPlayingPrev = Boolean(loadedSignatureRef.current) && !activeDeck.paused;
        const baseFade = Math.max(0, Math.min(10, Number(state.station?.crossfade_seconds ?? 2) || 0));
        const crossfadeSec = state.track?.isJingle ? Math.min(baseFade, 0.8) : baseFade;
        const shouldSwitchDeck = wasPlayingPrev || standbyLoadedTrackIdRef.current === state.track.id;
        const nextIdx = shouldSwitchDeck ? 1 - activeIdx : activeIdx;
        const nextDeck = decks[nextIdx];
        const prevDeck = decks[activeIdx];

        loadedSignatureRef.current = sig;
        setAudioError('');
        const targetSeek = expectedSec > 1.2 ? expectedSec : null;

        const alreadyPreloaded = nextIdx !== activeIdx && standbyLoadedTrackIdRef.current === state.track.id;
        standbyLoadedTrackIdRef.current = null;
        nextDeck.playbackRate = 1.0;

        if (!alreadyPreloaded) {
          pendingSeekRef.current = { deckIdx: nextIdx, sec: targetSeek };
          nextDeck.src = state.track.streamUrl;
          nextDeck.load();
        } else if (nextDeck.readyState >= 1) {
          pendingSeekRef.current = { deckIdx: null, sec: null };
          const seekTo = targetSeek || 0;
          if (Number.isFinite(nextDeck.duration) && nextDeck.duration > 0) {
            nextDeck.currentTime = Math.min(Math.max(0, nextDeck.duration - 0.25), seekTo);
          } else {
            nextDeck.currentTime = seekTo;
          }
        } else {
          pendingSeekRef.current = { deckIdx: nextIdx, sec: targetSeek };
        }

        const engine = ensureEngine();
        activeDeckIdxRef.current = nextIdx;
        audioRef.current = nextDeck;

        const finishPrevDeck = () => {
          if (prevDeck !== nextDeck) {
            prevDeck.pause();
            prevDeck.removeAttribute('src');
            prevDeck.load();
          }
          preloadStandbyDeck(broadcastRef.current);
        };

        if (engine) {
          engine.setDeckTrim(nextIdx, state.track.loudnessGain ?? 1);
          const effectiveFade = wasPlayingPrev && nextIdx !== activeIdx ? crossfadeSec : 0;
          engine.switchDecks(activeIdx, nextIdx, effectiveFade, finishPrevDeck);
        } else {
          nextDeck.volume = isMutedRef.current ? 0 : volumeRef.current;
          if (prevDeck !== nextDeck) prevDeck.volume = 0;
          finishPrevDeck();
        }

        nextDeck
          .play()
          .then(() => {
            setIsPlaying(true);
            setAudioError('');
          })
          .catch((err) => {
            setIsPlaying(false);
            if (err?.name === 'NotAllowedError') {
              setTunedIn(false);
              tunedInRef.current = false;
            }
          });
      } else {
        // Never interrupt active buffering/seeking
        if (!activeDeck.seeking && activeDeck.readyState >= 3) {
          const drift = expectedSec - activeDeck.currentTime; // positive = behind live clock
          const absDrift = Math.abs(drift);
          if (absDrift > 10) {
            activeDeck.playbackRate = 1.0;
            const targetTime =
              Number.isFinite(activeDeck.duration) && activeDeck.duration > 0
                ? Math.min(Math.max(0, activeDeck.duration - 0.25), expectedSec)
                : expectedSec;
            activeDeck.currentTime = targetTime;
            setSyncNotice('Resynced to live broadcast');
            if (syncNoticeTimerRef.current) clearTimeout(syncNoticeTimerRef.current);
            syncNoticeTimerRef.current = setTimeout(() => setSyncNotice(''), 2500);
          } else if (absDrift > 3.5) {
            // Subtle 1.5% nudge keeps pitch/timbre clean without time-stretch artifacts
            activeDeck.playbackRate = drift > 0 ? 1.015 : 0.985;
          } else if (absDrift < 1.2 && activeDeck.playbackRate !== 1.0) {
            activeDeck.playbackRate = 1.0;
          }
        }
        if (activeDeck.paused && !activeDeck.ended && (tunedInRef.current || forcePlay)) {
          activeDeck
            .play()
            .then(() => {
              setIsPlaying(true);
              setAudioError('');
            })
            .catch(() => {});
        }
      }
    },
    [computeExpectedOffsetSec, ensureEngine, preloadStandbyDeck]
  );

  // Connect to SSE stream for instant live track transitions & schedule updates
  useEffect(() => {
    let active = true;
    let gotSseState = false;
    let es = null;
    let reconnectTimer = null;
    let hadStreamError = false;

    fetch('/api/radio/state')
      .then((r) => r.json())
      .then((data) => {
        if (!active || gotSseState) return;
        if (data.serverTimeMs) {
          clockOffsetRef.current = data.serverTimeMs - Date.now();
        }
        lastStateSignatureRef.current = JSON.stringify({
          onAir: data.onAir,
          pl: data.playlist?.id,
          sh: data.playlist?.shuffle,
          tr: data.track?.id,
          tl: data.track?.likesCount,
          st: data.playback?.trackStartedAtMs,
          lc: data.listenerCount,
          sn: data.station,
          nb: data.nextBroadcast?.startMs,
        });
        setBroadcast(data);
      })
      .catch(() => {});

    fetchSchedule();
    fetchRequestsAndCatalog();
    fetchHistory();

    const connectSse = () => {
      if (!active) return;
      es = new EventSource('/api/radio/events');

      es.addEventListener('broadcast_state', (e) => {
        try {
          gotSseState = true;
          const data = JSON.parse(e.data);
          if (data.serverTimeMs) {
            clockOffsetRef.current = data.serverTimeMs - Date.now();
          }
          const visualSig = JSON.stringify({
            onAir: data.onAir,
            pl: data.playlist?.id,
            sh: data.playlist?.shuffle,
            tr: data.track?.id,
            tl: data.track?.likesCount,
            st: data.playback?.trackStartedAtMs,
            lc: data.listenerCount,
            sn: data.station,
            nb: data.nextBroadcast?.startMs,
          });
          if (lastStateSignatureRef.current !== visualSig || data.reason !== 'heartbeat') {
            lastStateSignatureRef.current = visualSig;
            setBroadcast(data);
          }
          if (
            data.reason === 'admin_update' ||
            data.reason === 'transition' ||
            (hadStreamError && data.reason === 'initial')
          ) {
            hadStreamError = false;
            fetchSchedule();
            fetchRequestsAndCatalog();
            fetchHistory();
          }
          syncAudioToState(data, false);
        } catch {
          // ignore parse errors
        }
      });

      es.addEventListener('track_liked', (e) => {
        try {
          const { trackId, likesCount } = JSON.parse(e.data);
          setBroadcast((prev) => {
            if (!prev) return prev;
            const next = { ...prev };
            if (next.track?.id === trackId) {
              next.track = { ...next.track, likesCount };
            }
            return next;
          });
          setHistoryList((prev) =>
            prev.map((h) => (h.track_id === trackId ? { ...h, likes_count: likesCount } : h))
          );
        } catch {
          // ignore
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

      es.onerror = () => {
        hadStreamError = true;
        if (es && es.readyState === EventSource.CLOSED && active) {
          es.close();
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(connectSse, 3000);
        }
      };
    };

    connectSse();

    return () => {
      active = false;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (es) es.close();
    };
  }, [fetchSchedule, fetchRequestsAndCatalog, fetchHistory, syncAudioToState]);

  // Preload the next track into the standby deck for zero-gap crossfade transitions
  useEffect(() => {
    preloadStandbyDeck(broadcast);
  }, [tunedIn, broadcast, preloadStandbyDeck]);

  // Apply master volume & broadcast limiter setting via Web Audio engine
  useEffect(() => {
    const engine = engineRef.current;
    if (engine) {
      engine.setMasterVolume(isMuted ? 0 : volume);
      if (deckARef.current) deckARef.current.volume = 1;
      if (deckBRef.current) deckBRef.current.volume = 1;
    } else {
      if (deckARef.current) deckARef.current.volume = activeDeckIdxRef.current === 0 && !isMuted ? volume : 0;
      if (deckBRef.current) deckBRef.current.volume = activeDeckIdxRef.current === 1 && !isMuted ? volume : 0;
    }
  }, [volume, isMuted]);

  const limiterEnabled = broadcast?.station?.audio_limiter_enabled !== '0';
  useEffect(() => {
    if (engineRef.current) {
      engineRef.current.setLimiterEnabled(limiterEnabled);
    }
  }, [limiterEnabled]);

  useEffect(() => {
    try {
      localStorage.setItem('rfa_eq_preset', eqPreset);
    } catch {
      // ignore
    }
    if (engineRef.current) {
      engineRef.current.setEqPreset(eqPreset);
    }
  }, [eqPreset]);

  const handleToggleTuneIn = async () => {
    const decks = [deckARef.current, deckBRef.current];
    const activeDeck = decks[activeDeckIdxRef.current];
    if (!activeDeck) return;
    const myReqId = ++tuneReqSeqRef.current;

    if (tunedIn) {
      setTunedIn(false);
      tunedInRef.current = false;
      if (icecastRetryTimerRef.current) {
        clearTimeout(icecastRetryTimerRef.current);
        icecastRetryTimerRef.current = null;
      }
      const isIcecast = broadcastRef.current?.station?.broadcast_mode === 'icecast';
      for (const d of decks) {
        if (d) {
          d.pause();
          if (isIcecast) {
            d.removeAttribute('src');
            d.load();
          }
        }
      }
      if (isIcecast) {
        loadedSignatureRef.current = '';
      }
      setIsPlaying(false);
      return;
    }

    setTunedIn(true);
    tunedInRef.current = true;
    setAudioError('');
    // Initialize/resume Web Audio context synchronously inside user click gesture
    const engine = ensureEngine();
    if (engine) {
      engine.setMasterVolume(isMuted ? 0 : volume);
      engine.setLimiterEnabled(limiterEnabled);
      engine.setEqPreset(eqPreset);
    }

    // Start/unlock playback immediately within user gesture before async /state fetch
    if (broadcast?.onAir || broadcast?.station?.broadcast_mode === 'icecast') {
      loadedSignatureRef.current = '';
      syncAudioToState(broadcast, true);
      try {
        const res = await fetch('/api/radio/state');
        if (!tunedInRef.current || tuneReqSeqRef.current !== myReqId) return;
        if (res.ok) {
          const fresh = await res.json();
          if (!tunedInRef.current || tuneReqSeqRef.current !== myReqId) return;
          if (fresh.serverTimeMs) {
            clockOffsetRef.current = fresh.serverTimeMs - Date.now();
          }
          setBroadcast(fresh);
          syncAudioToState(fresh, true);
        }
      } catch {
        // already playing with existing broadcast state
      }
    }
  };
  toggleTuneInRef.current = handleToggleTuneIn;

  // Sync Media Session lock-screen & Bluetooth metadata/controls
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const st = broadcast?.station;

    if (!broadcast?.onAir || !broadcast?.track) {
      ms.metadata = null;
      ms.playbackState = 'none';
      return;
    }

    const artworkUrl = st?.artworkUrl
      ? new URL(st.artworkUrl, window.location.origin).href
      : new URL('/icon.svg', window.location.origin).href;

    try {
      ms.metadata = new MediaMetadata({
        title: broadcast.track.title || 'Live Broadcast',
        artist: broadcast.track.artist || st?.station_name || 'Radio For All',
        album: broadcast.playlist?.name || st?.station_name || 'Live Radio',
        artwork: [{ src: artworkUrl, sizes: '512x512' }],
      });
      ms.playbackState = isPlaying ? 'playing' : tunedIn ? 'paused' : 'none';
    } catch {
      // ignore unsupported MediaMetadata errors
    }

    const handlePlayAction = () => {
      if (!tunedInRef.current) {
        toggleTuneInRef.current?.();
      } else {
        const activeDeck = activeDeckIdxRef.current === 0 ? deckARef.current : deckBRef.current;
        ensureEngine();
        activeDeck?.play().then(() => setIsPlaying(true)).catch(() => {});
      }
    };
    const handlePauseAction = () => {
      if (tunedInRef.current) {
        setTunedIn(false);
        tunedInRef.current = false;
        const isIcecast = broadcastRef.current?.station?.broadcast_mode === 'icecast';
        for (const d of [deckARef.current, deckBRef.current]) {
          if (d) {
            d.pause();
            if (isIcecast) {
              d.removeAttribute('src');
              d.load();
            }
          }
        }
        if (isIcecast) loadedSignatureRef.current = '';
        setIsPlaying(false);
      }
    };

    try {
      ms.setActionHandler('play', handlePlayAction);
      ms.setActionHandler('pause', handlePauseAction);
    } catch {
      // ignore unsupported actions
    }
    return () => {
      try {
        ms.setActionHandler('play', null);
        ms.setActionHandler('pause', null);
      } catch {
        // ignore
      }
    };
  }, [broadcast, isPlaying, tunedIn, ensureEngine]);

  const handleLoadedMetadata = (deckIdx, e) => {
    const audio = e.currentTarget;
    if (!audio) return;
    if (pendingSeekRef.current.deckIdx === deckIdx && pendingSeekRef.current.sec !== null && broadcastRef.current?.onAir) {
      const freshExpected = computeExpectedOffsetSec(broadcastRef.current);
      const target = Number.isFinite(freshExpected) ? freshExpected : pendingSeekRef.current.sec;
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        audio.currentTime = Math.min(Math.max(0, audio.duration - 0.25), target);
      } else {
        audio.currentTime = target;
      }
      pendingSeekRef.current = { deckIdx: null, sec: null };
    }
  };

  const handleAudioEnded = (deckIdx) => {
    if (deckIdx !== activeDeckIdxRef.current || !tunedInRef.current) return;
    if (broadcastRef.current?.station?.broadcast_mode === 'icecast') {
      loadedSignatureRef.current = '';
    }
    const pollForNextTrack = () => {
      if (!tunedInRef.current) return;
      fetch('/api/radio/state')
        .then((r) => r.json())
        .then((fresh) => {
          if (!tunedInRef.current) return;
          if (fresh.serverTimeMs) {
            clockOffsetRef.current = fresh.serverTimeMs - Date.now();
          }
          const isIcecast = fresh?.station?.broadcast_mode === 'icecast';
          const freshSig =
            fresh?.onAir && fresh?.track
              ? `${fresh.playlist?.id}:${fresh.track.id}:${fresh.playback?.trackStartedAtMs}`
              : '';
          if (!isIcecast && freshSig && freshSig === loadedSignatureRef.current) {
            // Audio finished slightly before server transition boundary; wait briefly for boundary instead of replaying from 0:00
            const endsInMs = Math.max(
              150,
              Math.min(1500, (fresh.playback?.trackEndsAtMs || 0) - (Date.now() + clockOffsetRef.current) + 80)
            );
            if (endWaitTimerRef.current) clearTimeout(endWaitTimerRef.current);
            endWaitTimerRef.current = setTimeout(pollForNextTrack, endsInMs);
            return;
          }
          setBroadcast(fresh);
          syncAudioToState(fresh, true);
        })
        .catch(() => {});
    };
    pollForNextTrack();
  };

  const handleToggleLike = async (trackId) => {
    if (!trackId || likingId === trackId) return;
    const alreadyLiked = Boolean(likedTrackIds[trackId]);
    const action = alreadyLiked ? 'unlike' : 'like';
    setLikingId(trackId);
    try {
      const res = await fetch(`/api/tracks/${trackId}/like`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        const data = await res.json();
        const nextMap = { ...likedTrackIds };
        if (alreadyLiked) {
          delete nextMap[trackId];
        } else {
          nextMap[trackId] = true;
        }
        setLikedTrackIds(nextMap);
        try {
          localStorage.setItem('rfa_liked_tracks', JSON.stringify(nextMap));
        } catch {
          // ignore
        }
        setBroadcast((prev) => {
          if (!prev) return prev;
          const next = { ...prev };
          if (next.track?.id === trackId) {
            next.track = { ...next.track, likesCount: data.likesCount };
          }
          return next;
        });
      }
    } catch {
      // ignore
    } finally {
      setLikingId(null);
    }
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
        ref={deckARef}
        preload="auto"
        onLoadedMetadata={(e) => handleLoadedMetadata(0, e)}
        onEnded={() => handleAudioEnded(0)}
        onPlay={() => {
          if (activeDeckIdxRef.current === 0) {
            setIsPlaying(true);
            setAudioError('');
          }
        }}
        onPause={() => {
          if (activeDeckIdxRef.current === 0) setIsPlaying(false);
        }}
        onError={() => {
          if (activeDeckIdxRef.current === 0) {
            setIsPlaying(false);
            setAudioError('Audio stream interrupted — retrying...');
            if (tunedInRef.current && broadcastRef.current?.station?.broadcast_mode === 'icecast') {
              if (icecastRetryTimerRef.current) clearTimeout(icecastRetryTimerRef.current);
              icecastRetryTimerRef.current = setTimeout(() => {
                if (tunedInRef.current && broadcastRef.current?.station?.broadcast_mode === 'icecast') {
                  loadedSignatureRef.current = '';
                  syncAudioToState(broadcastRef.current, true);
                }
              }, 3000);
            }
          }
        }}
      />
      <audio
        ref={deckBRef}
        preload="auto"
        className="hidden"
        aria-hidden="true"
        onLoadedMetadata={(e) => handleLoadedMetadata(1, e)}
        onEnded={() => handleAudioEnded(1)}
        onPlay={() => {
          if (activeDeckIdxRef.current === 1) {
            setIsPlaying(true);
            setAudioError('');
          }
        }}
        onPause={() => {
          if (activeDeckIdxRef.current === 1) setIsPlaying(false);
        }}
        onError={() => {
          if (activeDeckIdxRef.current === 1) {
            setIsPlaying(false);
            setAudioError('Audio stream interrupted — retrying on next broadcast tick.');
          }
        }}
      />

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

              {onAir && broadcast.playlist?.shuffle && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-xs font-medium">
                  <Shuffle className="w-3.5 h-3.5" />
                  Shuffle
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

              {station.broadcast_mode === 'icecast' && (
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-sky-500/15 border border-sky-500/40 text-sky-300 text-xs font-medium">
                  <Radio className="w-3 h-3" />
                  Icecast Live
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
                    <div className="flex items-start justify-between gap-4">
                      <div className="min-w-0 flex-1">
                        <h2 className="text-2xl sm:text-4xl font-bold text-white tracking-tight leading-tight break-words">
                          {broadcast.track.title}
                        </h2>
                        <p className="text-base sm:text-lg text-zinc-300 break-words">
                          {broadcast.track.artist}
                          {broadcast.track.album ? (
                            <span className="text-zinc-500"> — {broadcast.track.album}</span>
                          ) : null}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleToggleLike(broadcast.track.id)}
                        disabled={likingId === broadcast.track.id}
                        className={`shrink-0 inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-semibold transition cursor-pointer ${
                          likedTrackIds[broadcast.track.id]
                            ? 'bg-rose-500/15 border-rose-500/50 text-rose-300'
                            : 'bg-zinc-900/90 border-zinc-700/80 text-zinc-300 hover:border-rose-500/40 hover:text-rose-300'
                        }`}
                        title={likedTrackIds[broadcast.track.id] ? 'Unlike track' : 'Like this track'}
                      >
                        <Heart
                          className={`w-4 h-4 ${
                            likedTrackIds[broadcast.track.id] ? 'fill-rose-500 text-rose-500' : ''
                          }`}
                        />
                        <span>{broadcast.track.likesCount || 0}</span>
                      </button>
                    </div>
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
                      ensureEngine();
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

                <div
                  className="flex items-center gap-2 px-3.5 py-2.5 rounded-2xl bg-zinc-900/90 border border-zinc-800 text-xs"
                  title="Broadcast Sound Profile (EQ)"
                >
                  <Sliders className={`w-4 h-4 ${theme.textAccent} shrink-0`} />
                  <select
                    value={eqPreset}
                    onChange={(e) => {
                      ensureEngine();
                      setEqPreset(e.target.value);
                    }}
                    aria-label="Sound Profile"
                    className="bg-transparent text-zinc-200 font-medium focus:outline-none cursor-pointer"
                  >
                    {Object.entries(EQ_PRESETS).map(([key, preset]) => (
                      <option key={key} value={key} className="bg-zinc-900 text-zinc-100">
                        EQ: {preset.label}
                      </option>
                    ))}
                  </select>
                </div>

                {station.broadcast_mode === 'icecast' && (
                  <a
                    href="/api/radio/stream.m3u"
                    download="radio-for-all.m3u"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-2xl bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-300 text-xs font-semibold transition"
                    title="Open live Icecast stream in VLC or another external media player"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>VLC / Player (.m3u)</span>
                  </a>
                )}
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

        {/* Recently Played History */}
        <section className="rounded-2xl bg-zinc-900/70 border border-zinc-800/80 p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-semibold text-white flex items-center gap-2">
              <History className={`w-4 h-4 ${theme.textAccent}`} />
              Recently Played
            </h3>
            <span className="text-xs text-zinc-500">Last {historyList.length} tracks</span>
          </div>

          {historyList.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {historyList.slice(0, 9).map((item) => (
                <div
                  key={item.id}
                  className="p-3.5 rounded-xl bg-zinc-950/70 border border-zinc-800/80 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-zinc-100 truncate">{item.title}</div>
                    <div className="text-xs text-zinc-400 truncate">
                      {item.artist} • <span className="text-zinc-500">{item.playlist_name}</span>
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-0.5 flex items-center gap-2">
                      <span>
                        {new Date(item.started_at_ms).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      {item.is_request ? (
                        <span className="text-amber-300">Req • {item.listener_name}</span>
                      ) : null}
                    </div>
                  </div>
                  <div className="shrink-0 flex items-center gap-1 text-xs text-zinc-400">
                    <Heart
                      className={`w-3.5 h-3.5 ${
                        item.likes_count > 0 ? 'text-rose-400 fill-rose-400/30' : 'text-zinc-600'
                      }`}
                    />
                    <span>{item.likes_count || 0}</span>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="py-4 text-sm text-zinc-500">
              No broadcast playback history recorded yet.
            </div>
          )}
        </section>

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
