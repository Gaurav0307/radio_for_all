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

    // Stage 1: 3-Band Linkwitz-Riley (24 dB/oct) Multiband Broadcast Compressor
    // Eliminates bass-induced vocal pumping while keeping tight low end & crisp highs
    const createLR4Pair = (type, freq) => {
      const f1 = audioCtx.createBiquadFilter();
      const f2 = audioCtx.createBiquadFilter();
      f1.type = type;
      f2.type = type;
      f1.frequency.value = freq;
      f2.frequency.value = freq;
      f1.Q.value = Math.SQRT1_2;
      f2.Q.value = Math.SQRT1_2;
      f1.connect(f2);
      return { input: f1, output: f2 };
    };

    const lowSplit = createLR4Pair('lowpass', 180);
    const upperSplit = createLR4Pair('highpass', 180);
    const midSplit = createLR4Pair('lowpass', 3400);
    const highSplit = createLR4Pair('highpass', 3400);

    const lowComp = audioCtx.createDynamicsCompressor();
    lowComp.threshold.value = -20;
    lowComp.knee.value = 12;
    lowComp.ratio.value = 4;
    lowComp.attack.value = 0.012;
    lowComp.release.value = 0.22;

    const midComp = audioCtx.createDynamicsCompressor();
    midComp.threshold.value = -18;
    midComp.knee.value = 14;
    midComp.ratio.value = 3;
    midComp.attack.value = 0.008;
    midComp.release.value = 0.16;

    const highComp = audioCtx.createDynamicsCompressor();
    highComp.threshold.value = -19;
    highComp.knee.value = 12;
    highComp.ratio.value = 3.5;
    highComp.attack.value = 0.004;
    highComp.release.value = 0.12;

    const bandSum = audioCtx.createGain();
    bandSum.gain.value = 1;

    const makeupGain = audioCtx.createGain();
    makeupGain.gain.value = 1.14;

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

    // Wire internal multiband topology
    lowSplit.output.connect(lowComp);
    upperSplit.output.connect(midSplit.input);
    upperSplit.output.connect(highSplit.input);
    midSplit.output.connect(midComp);
    highSplit.output.connect(highComp);
    lowComp.connect(bandSum);
    midComp.connect(bandSum);
    highComp.connect(bandSum);
    bandSum.connect(makeupGain);
    makeupGain.connect(ceilingLimiter);

    // Default: multiband broadcast processor + ceiling limiter enabled
    eqHigh.connect(lowSplit.input);
    eqHigh.connect(upperSplit.input);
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
      compressor: midComp,
      lowComp,
      midComp,
      highComp,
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
          ceilingLimiter.disconnect();
        } catch {
          // ignore
        }
        if (next) {
          eqHigh.connect(lowSplit.input);
          eqHigh.connect(upperSplit.input);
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

        const curTo = Math.max(0, Math.min(1, toGain.gain.value));
        const curFrom = Math.max(0, Math.min(1, fromGain.gain.value));

        toGain.gain.cancelScheduledValues(now);
        fromGain.gain.cancelScheduledValues(now);
        toGain.gain.setValueAtTime(curTo, now);
        fromGain.gain.setValueAtTime(curFrom, now);

        if (crossfadeSec > 0 && fromIdx !== toIdx) {
          const outCurve = EQUAL_POWER_OUT.map((v) => v * curFrom);
          try {
            toGain.gain.setValueCurveAtTime(EQUAL_POWER_IN, now + 0.005, crossfadeSec);
            fromGain.gain.setValueCurveAtTime(outCurve, now + 0.005, crossfadeSec);
          } catch {
            toGain.gain.setValueAtTime(Math.max(0.001, curTo), now);
            toGain.gain.linearRampToValueAtTime(1, now + crossfadeSec);
            fromGain.gain.setValueAtTime(curFrom, now);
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

      close() {
        if (fadeTimeoutId) {
          clearTimeout(fadeTimeoutId);
          fadeTimeoutId = null;
        }
        engineMap.delete(deckA);
        engineMap.delete(deckB);
        return audioCtx.close().catch(() => {});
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
