import React, { useEffect, useRef, useState } from 'react';
import { Mic, Square, Upload, Radio, X, Trash2 } from 'lucide-react';
import { formatDurationMs } from '../utils/format.js';

export default function VoiceRecorderModal({ onClose, onSaved }) {
  const [recording, setRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [blob, setBlob] = useState(null);
  const [previewUrl, setPreviewUrl] = useState('');
  const [title, setTitle] = useState('Studio Voice Announcement');
  const [studioMic, setStudioMic] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');

  const mediaRecorderRef = useRef(null);
  const streamRef = useRef(null);
  const voiceCtxRef = useRef(null);
  const chunksRef = useRef([]);
  const timerRef = useRef(null);
  const startTimeRef = useRef(0);
  const startingRef = useRef(false);
  const mountedRef = useRef(true);
  const previewUrlRef = useRef('');

  useEffect(() => {
    previewUrlRef.current = previewUrl;
  }, [previewUrl]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) {
        clearInterval(timerRef.current);
        timerRef.current = null;
      }
      if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
        try {
          mediaRecorderRef.current.stop();
        } catch {
          // ignore
        }
      }
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (voiceCtxRef.current) {
        voiceCtxRef.current.close().catch(() => {});
        voiceCtxRef.current = null;
      }
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
      }
    };
  }, []);

  const startRecording = async () => {
    if (recording || startingRef.current) return;
    setError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('Microphone recording is not supported in this browser (HTTPS or localhost is required).');
      return;
    }
    startingRef.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 48000,
          echoCancellation: false,
          autoGainControl: !studioMic,
          noiseSuppression: !studioMic,
        },
      });
      if (!mountedRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;

      // Apply clean vocal DSP chain (85 Hz rumble filter + broadcast voice compression)
      let recordStream = stream;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          const ctx = new AudioCtx({ sampleRate: 48000 });
          voiceCtxRef.current = ctx;
          const src = ctx.createMediaStreamSource(stream);
          const hp = ctx.createBiquadFilter();
          hp.type = 'highpass';
          hp.frequency.value = 85;
          hp.Q.value = 0.707;

          const comp = ctx.createDynamicsCompressor();
          comp.threshold.value = -20;
          comp.knee.value = 10;
          comp.ratio.value = 3;
          comp.attack.value = 0.004;
          comp.release.value = 0.14;

          const gain = ctx.createGain();
          gain.gain.value = 1.25;

          const dest = ctx.createMediaStreamDestination();
          src.connect(hp);
          hp.connect(comp);
          comp.connect(gain);
          gain.connect(dest);
          recordStream = dest.stream;
        }
      } catch {
        recordStream = stream;
      }

      const mimeCandidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
      const chosenMime = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
      const recorderOpts = chosenMime
        ? { mimeType: chosenMime, audioBitsPerSecond: 128000 }
        : { audioBitsPerSecond: 128000 };
      const recorder = new MediaRecorder(recordStream, recorderOpts);

      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) chunksRef.current.push(e.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
        if (voiceCtxRef.current) {
          voiceCtxRef.current.close().catch(() => {});
          voiceCtxRef.current = null;
        }
        if (!mountedRef.current) return;
        const finalBlob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        setBlob(finalBlob);
        if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
        setPreviewUrl(URL.createObjectURL(finalBlob));
      };

      mediaRecorderRef.current = recorder;
      startTimeRef.current = Date.now();
      setElapsedMs(0);
      setBlob(null);
      recorder.start(250);
      setRecording(true);

      timerRef.current = setInterval(() => {
        setElapsedMs(Date.now() - startTimeRef.current);
      }, 200);
    } catch (err) {
      if (streamRef.current) {
        streamRef.current.getTracks().forEach((t) => t.stop());
        streamRef.current = null;
      }
      if (voiceCtxRef.current) {
        voiceCtxRef.current.close().catch(() => {});
        voiceCtxRef.current = null;
      }
      if (mountedRef.current) {
        setError(err?.message || 'Microphone permission denied.');
      }
    } finally {
      startingRef.current = false;
    }
  };

  const stopRecording = () => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setRecording(false);
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  const handleUpload = async (airNext = false) => {
    if (!blob) return;
    setUploading(true);
    setError('');
    try {
      const mime = blob.type || 'audio/webm';
      const ext = mime.includes('ogg') ? '.ogg' : mime.includes('mp4') ? '.m4a' : '.webm';
      const safeName = `${(title.trim() || 'voice_announcement').replace(/[^a-zA-Z0-9_-]+/g, '_')}-${Date.now()}${ext}`;
      const file = new File([blob], safeName, { type: mime });
      const durationSec = Math.max(1, elapsedMs / 1000);

      const fd = new FormData();
      fd.append('isJingle', '1');
      fd.append('durations', JSON.stringify({ [safeName]: durationSec }));
      fd.append('files', file);

      const upRes = await fetch('/api/admin/tracks/upload', { method: 'POST', body: fd });
      const upData = await upRes.json();
      if (!upRes.ok || !upData.tracks?.[0]) {
        throw new Error(upData.error || 'Failed to save recording');
      }

      const savedTrack = upData.tracks[0];
      if (title.trim() && savedTrack.title !== title.trim()) {
        await fetch(`/api/admin/tracks/${savedTrack.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: title.trim(), artist: 'Studio DJ', is_jingle: true }),
        });
      }

      if (airNext) {
        const annRes = await fetch(`/api/admin/tracks/${savedTrack.id}/announce`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'next' }),
        });
        if (!annRes.ok) {
          throw new Error('Saved to library, but failed to queue announcement.');
        }
      }

      onSaved(savedTrack, airNext);
    } catch (err) {
      setError(err.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto">
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-3xl bg-zinc-900 border border-zinc-800 p-6 shadow-2xl space-y-5 my-auto">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-purple-500/15 border border-purple-500/40 flex items-center justify-center text-purple-400">
              <Mic className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Record Voice Announcement</h3>
              <p className="text-xs text-zinc-400">Record from your mic and save as a jingle or air next</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {error && (
          <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-300">
            {error}
          </div>
        )}

        <div>
          <label className="block text-xs text-zinc-400 mb-1">Announcement Title</label>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
          />
        </div>

        <label className="flex items-start gap-2.5 p-3 rounded-xl bg-zinc-950 border border-zinc-800 text-xs cursor-pointer">
          <input
            type="checkbox"
            checked={studioMic}
            disabled={recording}
            onChange={(e) => setStudioMic(e.target.checked)}
            className="mt-0.5 accent-amber-500 rounded"
          />
          <div>
            <div className="font-medium text-zinc-200">Studio Unfiltered Mic (48 kHz, 128 kbps)</div>
            <div className="text-[11px] text-zinc-500">
              Disables aggressive browser AGC/noise gates with an 85 Hz vocal high-pass + broadcast compressor. Uncheck in noisy rooms.
            </div>
          </div>
        </label>

        <div className="p-5 rounded-2xl bg-zinc-950 border border-zinc-800 flex flex-col items-center gap-3">
          <div className="text-2xl font-mono-tech font-bold text-white">
            {formatDurationMs(elapsedMs)}
          </div>
          {!recording ? (
            <button
              type="button"
              onClick={startRecording}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-red-500 hover:bg-red-400 text-white font-semibold text-sm cursor-pointer shadow-lg shadow-red-500/20"
            >
              <Mic className="w-4 h-4" />
              {blob ? 'Record Again' : 'Start Recording'}
            </button>
          ) : (
            <button
              type="button"
              onClick={stopRecording}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-red-500/50 text-red-300 font-semibold text-sm cursor-pointer animate-pulse"
            >
              <Square className="w-4 h-4 fill-current" />
              Stop Recording
            </button>
          )}
        </div>

        {previewUrl && !recording && (
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <audio src={previewUrl} controls className="w-full h-10" />
              <button
                type="button"
                onClick={() => {
                  setBlob(null);
                  URL.revokeObjectURL(previewUrl);
                  setPreviewUrl('');
                  setElapsedMs(0);
                }}
                className="p-2 rounded-lg text-zinc-400 hover:text-red-400 cursor-pointer"
                title="Discard recording"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                disabled={uploading}
                onClick={() => handleUpload(false)}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                <Upload className="w-3.5 h-3.5" />
                Save to Library
              </button>
              <button
                type="button"
                disabled={uploading}
                onClick={() => handleUpload(true)}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                <Radio className="w-3.5 h-3.5" />
                {uploading ? 'Saving...' : 'Save & Air Next'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
