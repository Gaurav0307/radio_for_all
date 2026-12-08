/**
 * Shared dual-deck Web Audio engine supporting:
 * - Per-track loudness trim gain
 * - Equal-power (sin/cos) crossfading between two alternating <audio> decks
 * - Sub-bass rumble high-pass filter & 3-band EQ presets
 * - Two-stage Broadcast Loudness Leveler (AGC + peak ceiling limiter)
 * - Persistent AnalyserNode for AudioVisualizer across track changes & mutes
 */

export const EQ_PRESETS = {
  broadcast: { label: 'Broadcast', low: 1.5, mid: 0.5, high: 1.5 },
  flat: { label: 'Flat (Studio)', low: 0, mid: 0, high: 0 },
  warm: { label: 'Warm Bass', low: 3.5, mid: -0.5, high: 0.5 },
  vocal: { label: 'Vocal Clarity', low: -1.5, mid: 2.5, high: 1.5 },
};

const CURVE_STEPS = 64;
const EQUAL_POWER_IN = new Float32Array(CURVE_STEPS);
const EQUAL_POWER_OUT = new Float32Array(CURVE_STEPS);
for (let i = 0; i < CURVE_STEPS; i++) {
  const t = i / (CURVE_STEPS - 1);
  EQUAL_POWER_IN[i] = Math.sin(t * (Math.PI / 2));
  EQUAL_POWER_OUT[i] = Math.cos(t * (Math.PI / 2));
}

const engineMap = new WeakMap();

export function getOrCreateAudioEngine(deckA, deckB) {
  if (!deckA || !deckB) return null;
  const existing = engineMap.get(deckA);
  if (existing) {
    if (existing.audioCtx.state === 'suspended') {
      existing.audioCtx.resume().catch(() => {});
    }
    return existing;
  }

  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;

    const audioCtx = new AudioCtx();
    const sourceA = audioCtx.createMediaElementSource(deckA);
    const sourceB = audioCtx.createMediaElementSource(deckB);

    // Per-track loudness normalization trim (before crossfade gain)
    const trimA = audioCtx.createGain();
    const trimB = audioCtx.createGain();
    trimA.gain.value = 1;
    trimB.gain.value = 1;

    // Crossfade fader gains
    const gainA = audioCtx.createGain();
    const gainB = audioCtx.createGain();
    gainA.gain.value = 1;
    gainB.gain.value = 0;

    const preMix = audioCtx.createGain();
    preMix.gain.value = 1;

    // Sub-bass DC/rumble removal before dynamics & EQ
    const highPass = audioCtx.createBiquadFilter();
    highPass.type = 'highpass';
    highPass.frequency.value = 30;
    highPass.Q.value = 0.707;

    // 3-Band Broadcast / Listener EQ
    const eqLow = audioCtx.createBiquadFilter();
    eqLow.type = 'lowshelf';
    eqLow.frequency.value = 90;
    eqLow.gain.value = EQ_PRESETS.broadcast.low;

    const eqMid = audioCtx.createBiquadFilter();
    eqMid.type = 'peaking';
    eqMid.frequency.value = 2600;
    eqMid.Q.value = 1.1;
    eqMid.gain.value = EQ_PRESETS.broadcast.mid;

    const eqHigh = audioCtx.createBiquadFilter();
    eqHigh.type = 'highshelf';
    eqHigh.frequency.value = 10500;
    eqHigh.gain.value = EQ_PRESETS.broadcast.high;

    // Stage 1: Gentle AGC loudness leveler
    const agcCompressor = audioCtx.createDynamicsCompressor();
    agcCompressor.threshold.value = -20;
    agcCompressor.knee.value = 14;
    agcCompressor.ratio.value = 3.5;
    agcCompressor.attack.value = 0.008;
    agcCompressor.release.value = 0.18;

    const makeupGain = audioCtx.createGain();
    makeupGain.gain.value = 1.16;

    // Stage 2: Fast brickwall ceiling limiter to prevent digital clipping
    const ceilingLimiter = audioCtx.createDynamicsCompressor();
    ceilingLimiter.threshold.value = -1.5;
    ceilingLimiter.knee.value = 0;
    ceilingLimiter.ratio.value = 20;
    ceilingLimiter.attack.value = 0.001;
    ceilingLimiter.release.value = 0.06;

    const masterGain = audioCtx.createGain();
    masterGain.gain.value = 0.85;

    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.78;

    sourceA.connect(trimA);
    sourceB.connect(trimB);
    trimA.connect(gainA);
    trimB.connect(gainB);
    gainA.connect(preMix);
    gainB.connect(preMix);

    preMix.connect(highPass);
    highPass.connect(eqLow);
    eqLow.connect(eqMid);
    eqMid.connect(eqHigh);

    // Default: two-stage broadcast limiter enabled
    eqHigh.connect(agcCompressor);
    agcCompressor.connect(makeupGain);
    makeupGain.connect(ceilingLimiter);
    ceilingLimiter.connect(masterGain);

    masterGain.connect(analyser);
    analyser.connect(audioCtx.destination);

    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    let fadeTimeoutId = null;

    const engine = {
      audioCtx,
      deckA,
      deckB,
      trimA,
      trimB,
      gainA,
      gainB,
      preMix,
      eqLow,
      eqMid,
      eqHigh,
      compressor: agcCompressor,
      agcCompressor,
      makeupGain,
      ceilingLimiter,
      masterGain,
      analyser,
      limiterEnabled: true,
      eqPreset: 'broadcast',

      resume() {
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
      },

      setMasterVolume(vol) {
        const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
        masterGain.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.02);
      },

      setDeckTrim(deckIdx, gainLinear) {
        const n = Number(gainLinear);
        const clamped = Number.isFinite(n) && n > 0 ? Math.max(0.25, Math.min(2.5, n)) : 1;
        const target = deckIdx === 0 ? trimA : trimB;
        target.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.02);
      },

      setEqPreset(presetKey) {
        const preset = EQ_PRESETS[presetKey] || EQ_PRESETS.broadcast;
        engine.eqPreset = EQ_PRESETS[presetKey] ? presetKey : 'broadcast';
        const now = audioCtx.currentTime;
        eqLow.gain.setTargetAtTime(preset.low, now, 0.03);
        eqMid.gain.setTargetAtTime(preset.mid, now, 0.03);
        eqHigh.gain.setTargetAtTime(preset.high, now, 0.03);
      },

      setLimiterEnabled(enabled) {
        const next = Boolean(enabled);
        if (next === engine.limiterEnabled) return;
        engine.limiterEnabled = next;
        try {
          eqHigh.disconnect();
          makeupGain.disconnect();
          ceilingLimiter.disconnect();
        } catch {
          // ignore
        }
        if (next) {
          eqHigh.connect(agcCompressor);
          agcCompressor.connect(makeupGain);
          makeupGain.connect(ceilingLimiter);
          ceilingLimiter.connect(masterGain);
        } else {
          eqHigh.connect(masterGain);
        }
      },

      getDeckGain(deckIndex) {
        return deckIndex === 0 ? gainA : gainB;
      },

      switchDecks(fromIdx, toIdx, crossfadeSec = 0, onFadeOutDone) {
        if (fadeTimeoutId) {
          clearTimeout(fadeTimeoutId);
          fadeTimeoutId = null;
        }
        const now = audioCtx.currentTime;
        const toGain = toIdx === 0 ? gainA : gainB;
        const fromGain = fromIdx === 0 ? gainA : gainB;

        toGain.gain.cancelScheduledValues(now);
        fromGain.gain.cancelScheduledValues(now);

        if (crossfadeSec > 0 && fromIdx !== toIdx) {
          const startFrom = Math.max(0, Math.min(1, fromGain.gain.value || 1));
          const outCurve = EQUAL_POWER_OUT.map((v) => v * startFrom);
          try {
            toGain.gain.setValueCurveAtTime(EQUAL_POWER_IN, now + 0.005, crossfadeSec);
            fromGain.gain.setValueCurveAtTime(outCurve, now + 0.005, crossfadeSec);
          } catch {
            toGain.gain.setValueAtTime(0.001, now);
            toGain.gain.linearRampToValueAtTime(1, now + crossfadeSec);
            fromGain.gain.setValueAtTime(startFrom, now);
            fromGain.gain.linearRampToValueAtTime(0, now + crossfadeSec);
          }
          if (onFadeOutDone) {
            fadeTimeoutId = setTimeout(onFadeOutDone, Math.ceil(crossfadeSec * 1000) + 60);
          }
        } else {
          toGain.gain.setValueAtTime(1, now);
          if (fromIdx !== toIdx) {
            fromGain.gain.setValueAtTime(0, now);
            if (onFadeOutDone) onFadeOutDone();
          }
        }
      },
    };

    engineMap.set(deckA, engine);
    engineMap.set(deckB, engine);
    return engine;
  } catch {
    return null;
  }
}

export function getExistingAudioEngine(deck) {
  return deck ? engineMap.get(deck) || null : null;
}
