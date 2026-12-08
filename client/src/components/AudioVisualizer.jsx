import React, { useEffect, useRef } from 'react';

export default function AudioVisualizer({ audioRef, isPlaying, isOnAir, vizColors }) {
  const canvasRef = useRef(null);
  const analyserRef = useRef(null);
  const ctxRef = useRef(null);
  const sourceAttachedRef = useRef(false);

  useEffect(() => {
    if (!isPlaying || !audioRef?.current) return;
    if (sourceAttachedRef.current) {
      if (ctxRef.current?.state === 'suspended') {
        ctxRef.current.resume().catch(() => {});
      }
      return;
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      const audioCtx = new AudioCtx();
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.82;
      const source = audioCtx.createMediaElementSource(audioRef.current);
      source.connect(analyser);
      analyser.connect(audioCtx.destination);
      ctxRef.current = audioCtx;
      analyserRef.current = analyser;
      sourceAttachedRef.current = true;
    } catch {
      // Fallback to animated bars if Web Audio API cannot attach
    }
  }, [isPlaying, audioRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let rafId;
    let phase = 0;

    const barCount = 48;
    const dataArray = new Uint8Array(64);

    const render = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      if (canvas.width !== Math.floor(rect.width * dpr) || canvas.height !== Math.floor(rect.height * dpr)) {
        canvas.width = Math.floor(rect.width * dpr);
        canvas.height = Math.floor(rect.height * dpr);
      }

      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);

      let hasLiveAudio = false;
      if (isPlaying && analyserRef.current) {
        analyserRef.current.getByteFrequencyData(dataArray);
        for (let i = 0; i < dataArray.length; i++) {
          if (dataArray[i] > 2) {
            hasLiveAudio = true;
            break;
          }
        }
      }

      phase += isPlaying ? 0.08 : 0.025;
      const gap = Math.max(2 * dpr, w * 0.006);
      const barWidth = (w - gap * (barCount - 1)) / barCount;

      for (let i = 0; i < barCount; i++) {
        let ratio;
        if (hasLiveAudio) {
          const bin = Math.min(dataArray.length - 1, Math.floor((i / barCount) * 44));
          ratio = Math.max(0.08, dataArray[bin] / 255);
        } else if (isPlaying && isOnAir) {
          // Gentle fallback wave if browser hasn't populated FFT bins yet
          ratio =
            0.22 +
            0.28 * Math.abs(Math.sin(phase + i * 0.31)) +
            0.18 * Math.abs(Math.cos(phase * 1.4 - i * 0.19));
        } else if (isOnAir) {
          // Station is live on air, listener hasn't tuned in yet
          ratio = 0.1 + 0.08 * Math.abs(Math.sin(phase + i * 0.25));
        } else {
          ratio = 0.05;
        }

        const barHeight = Math.max(3 * dpr, ratio * (h * 0.88));
        const x = i * (barWidth + gap);
        const y = h - barHeight;

        const grad = ctx.createLinearGradient(0, y, 0, h);
        if (isOnAir) {
          const top = vizColors?.vizTop || '#fbbf24';
          const mid = vizColors?.vizMid || '#f59e0b';
          const bot = vizColors?.vizBot || '#dc2626';
          grad.addColorStop(0, isPlaying ? top : '#52525b');
          grad.addColorStop(0.55, isPlaying ? mid : '#3f3f46');
          grad.addColorStop(1, isPlaying ? bot : '#27272a');
        } else {
          grad.addColorStop(0, '#52525b');
          grad.addColorStop(1, '#27272a');
        }

        ctx.fillStyle = grad;
        ctx.beginPath();
        const radius = Math.min(barWidth / 2, 3 * dpr);
        ctx.roundRect(x, y, barWidth, barHeight, [radius, radius, 0, 0]);
        ctx.fill();
      }

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying, isOnAir, vizColors]);

  return (
    <canvas
      ref={canvasRef}
      className="w-full h-24 sm:h-28 block"
      aria-label="Live audio spectrum visualizer"
    />
  );
}
