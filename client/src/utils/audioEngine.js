/**
 * Shared dual-deck Web Audio engine supporting:
 * - Seamless crossfading between two alternating <audio> decks
 * - Optional Broadcast Loudness Limiter (DynamicsCompressorNode)
 * - Persistent AnalyserNode for AudioVisualizer across track changes & mutes
 */

const engineMap = new WeakMap();

export function getOrCreateAudioEngine(deckA, deckB) {
  if (!deckA || !deckB) return null;
  let existing = engineMap.get(deckA);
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

    const gainA = audioCtx.createGain();
    const gainB = audioCtx.createGain();
    gainA.gain.value = 1;
    gainB.gain.value = 0;

    const preMix = audioCtx.createGain();
    preMix.gain.value = 1;

    const compressor = audioCtx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 12;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.005;
    compressor.release.value = 0.15;

    const makeupGain = audioCtx.createGain();
    makeupGain.gain.value = 1.15;

    const masterGain = audioCtx.createGain();
    masterGain.gain.value = 0.85;

    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.78;

    sourceA.connect(gainA);
    sourceB.connect(gainB);
    gainA.connect(preMix);
    gainB.connect(preMix);

    // Default: limiter enabled
    preMix.connect(compressor);
    compressor.connect(makeupGain);
    makeupGain.connect(masterGain);
    masterGain.connect(analyser);
    analyser.connect(audioCtx.destination);

    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }

    const engine = {
      audioCtx,
      deckA,
      deckB,
      gainA,
      gainB,
      preMix,
      compressor,
      makeupGain,
      masterGain,
      analyser,
      limiterEnabled: true,

      resume() {
        if (audioCtx.state === 'suspended') {
          audioCtx.resume().catch(() => {});
        }
      },

      setMasterVolume(vol) {
        const clamped = Math.max(0, Math.min(1, Number(vol) || 0));
        masterGain.gain.setTargetAtTime(clamped, audioCtx.currentTime, 0.02);
      },

      setLimiterEnabled(enabled) {
        const next = Boolean(enabled);
        if (next === engine.limiterEnabled) return;
        engine.limiterEnabled = next;
        try {
          preMix.disconnect();
          makeupGain.disconnect();
        } catch {
          // ignore
        }
        if (next) {
          preMix.connect(compressor);
          compressor.connect(makeupGain);
          makeupGain.connect(masterGain);
        } else {
          preMix.connect(masterGain);
        }
      },

      getDeckGain(deckIndex) {
        return deckIndex === 0 ? gainA : gainB;
      },

      switchDecks(fromIdx, toIdx, crossfadeSec = 0, onFadeOutDone) {
        const now = audioCtx.currentTime;
        const toGain = toIdx === 0 ? gainA : gainB;
        const fromGain = fromIdx === 0 ? gainA : gainB;

        toGain.gain.cancelScheduledValues(now);
        fromGain.gain.cancelScheduledValues(now);

        if (crossfadeSec > 0 && fromIdx !== toIdx) {
          toGain.gain.setValueAtTime(0.001, now);
          toGain.gain.linearRampToValueAtTime(1, now + crossfadeSec);
          fromGain.gain.setValueAtTime(fromGain.gain.value || 1, now);
          fromGain.gain.linearRampToValueAtTime(0, now + crossfadeSec);
          if (onFadeOutDone) {
            setTimeout(onFadeOutDone, Math.ceil(crossfadeSec * 1000) + 50);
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
