import React, { useEffect, useRef } from 'react';

// Cache Web Audio MediaElementSource per <audio> element so it persists
// cleanly across track changes, pause/play, Tune In/Disconnect, and StrictMode.
const mediaSourceCache = new WeakMap();

export function ensureAudioVisualizerContext(audio) {
  if (!audio) return null;
  let entry = mediaSourceCache.get(audio);
  if (!entry) {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      const audioCtx = new AudioCtx();
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.78;

      const source = audioCtx.createMediaElementSource(audio);
      source.connect(analyser);
      analyser.connect(audioCtx.destination);

      entry = { audioCtx, analyser, source };
      mediaSourceCache.set(audio, entry);
    } catch {
      return null;
    }
  }
  if (entry.audioCtx.state === 'suspended') {
    entry.audioCtx.resume().catch(() => {});
  }
  return entry;
}

export default function AudioVisualizer({ audioRef, isPlaying, isMuted = false, isOnAir, vizColors }) {
  const canvasRef = useRef(null);
  const analyserRef = useRef(null);
  const stateRef = useRef({ isPlaying, isMuted, isOnAir, vizColors });

  useEffect(() => {
    stateRef.current = { isPlaying, isMuted, isOnAir, vizColors };
  }, [isPlaying, isMuted, isOnAir, vizColors]);

  useEffect(() => {
    const audio = audioRef?.current;
    if (!audio) return;

    const attach = () => {
      const entry = ensureAudioVisualizerContext(audio);
      if (entry) {
        analyserRef.current = entry.analyser;
      }
    };

    if (isPlaying) {
      attach();
    }

    audio.addEventListener('play', attach);
    audio.addEventListener('playing', attach);
    return () => {
      audio.removeEventListener('play', attach);
      audio.removeEventListener('playing', attach);
    };
  }, [isPlaying, audioRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');

    let rafId = 0;
    let phase = 0;
    let cachedGrad = null;
    let cachedGradHeight = 0;
    let cachedGradActive = null;
    let cachedGradColorsKey = '';

    const barCount = 48;
    const dataArray = new Uint8Array(128);
    const smoothBars = new Float32Array(barCount);

    const syncCanvasSize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const rect = canvas.getBoundingClientRect();
      const targetW = Math.max(1, Math.floor(rect.width * dpr));
      const targetH = Math.max(1, Math.floor(rect.height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        cachedGrad = null;
      }
    };

    syncCanvasSize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncCanvasSize) : null;
    if (ro) ro.observe(canvas);

    const getBarGradient = (h, activePlaying, onAirFlag, colors) => {
      const top = colors?.vizTop || '#fbbf24';
      const mid = colors?.vizMid || '#f59e0b';
      const bot = colors?.vizBot || '#dc2626';
      const colorsKey = `${top}|${mid}|${bot}`;
      const activeKey = onAirFlag ? (activePlaying ? 'live' : 'idle') : 'off';

      if (
        cachedGrad &&
        cachedGradHeight === h &&
        cachedGradActive === activeKey &&
        cachedGradColorsKey === colorsKey
      ) {
        return cachedGrad;
      }

      const grad = ctx.createLinearGradient(0, 0, 0, h);
      if (onAirFlag) {
        grad.addColorStop(0, activePlaying ? top : '#52525b');
        grad.addColorStop(0.55, activePlaying ? mid : '#3f3f46');
        grad.addColorStop(1, activePlaying ? bot : '#27272a');
      } else {
        grad.addColorStop(0, '#52525b');
        grad.addColorStop(1, '#27272a');
      }

      cachedGrad = grad;
      cachedGradHeight = h;
      cachedGradActive = activeKey;
      cachedGradColorsKey = colorsKey;
      return grad;
    };

    const render = () => {
      if (document.hidden) {
        rafId = requestAnimationFrame(render);
        return;
      }

      const { isPlaying: playing, isMuted: muted, isOnAir: onAirFlag, vizColors: colors } =
        stateRef.current;
      const activeVisual = playing && !muted && onAirFlag;

      const w = canvas.width;
      const h = canvas.height;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      ctx.clearRect(0, 0, w, h);

      let analyserReady = Boolean(analyserRef.current);
      if (activeVisual && analyserRef.current) {
        analyserRef.current.getByteFrequencyData(dataArray);
      }

      phase += activeVisual ? 0.08 : 0.025;
      const gap = Math.max(2 * dpr, w * 0.006);
      const barWidth = (w - gap * (barCount - 1)) / barCount;
      ctx.fillStyle = getBarGradient(h, activeVisual, onAirFlag, colors);

      for (let i = 0; i < barCount; i++) {
        let targetRatio;
        if (activeVisual && analyserReady) {
          const bin = Math.min(dataArray.length - 1, Math.floor((i / barCount) * 72) + 1);
          targetRatio = Math.max(0.06, dataArray[bin] / 255);
        } else if (activeVisual) {
          targetRatio =
            0.2 +
            0.25 * Math.abs(Math.sin(phase + i * 0.31)) +
            0.15 * Math.abs(Math.cos(phase * 1.4 - i * 0.19));
        } else if (onAirFlag) {
          targetRatio = 0.06 + 0.04 * Math.abs(Math.sin(phase + i * 0.25));
        } else {
          targetRatio = 0.05;
        }

        // Smooth rise/fall so transitions between songs or mute/unmute never snap abruptly
        smoothBars[i] += (targetRatio - smoothBars[i]) * 0.35;
        const ratio = smoothBars[i];

        const barHeight = Math.max(3 * dpr, ratio * (h * 0.88));
        const x = i * (barWidth + gap);
        const y = h - barHeight;
        const radius = Math.min(barWidth / 2, 3 * dpr);

        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barHeight, [radius, radius, 0, 0]);
        ctx.fill();
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => {
      cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      className="w-full h-24 sm:h-28 block"
      aria-label="Live audio spectrum visualizer"
    />
  );
}
