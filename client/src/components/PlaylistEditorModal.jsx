import React, { useRef, useState } from 'react';
import {
  X,
  Upload,
  Music,
  Plus,
  Trash2,
  ArrowUp,
  ArrowDown,
  Repeat,
  PlayCircle,
  Calendar,
  Clock,
  Sparkles,
  Check,
  FolderPlus,
  FolderOpen,
  Megaphone,
  Shuffle,
  GripVertical,
} from 'lucide-react';
import {
  DAY_NAMES_SHORT,
  describeSchedule,
  formatDurationMs,
  getNowTimeInputValue,
  getTodayDateInputValue,
  probeAudioInfo,
} from '../utils/format.js';

function createDefaultSlot(type = 'weekly') {
  const nowTime = getNowTimeInputValue();
  const today = getTodayDateInputValue();
  return {
    scheduleType: type,
    specificDate: today,
    daysOfWeek: [1, 2, 3, 4, 5],
    startTime: nowTime,
    endTime: '',
    enabled: true,
  };
}

function normalizeIncomingSlot(s) {
  return {
    scheduleType: s.schedule_type || s.scheduleType || 'weekly',
    specificDate: s.specific_date || s.specificDate || getTodayDateInputValue(),
    daysOfWeek: Array.isArray(s.days_of_week || s.daysOfWeek)
      ? [...(s.days_of_week || s.daysOfWeek)]
      : [1, 2, 3, 4, 5],
    startTime: s.start_time || s.startTime || '09:00',
    endTime: s.end_time ?? s.endTime ?? '',
    enabled: s.enabled !== 0 && s.enabled !== false,
  };
}

export default function PlaylistEditorModal({
  playlist,
  allTracks,
  onClose,
  onSaved,
  onTracksUploaded,
}) {
  const isEditing = Boolean(playlist?.id);
  const [name, setName] = useState(playlist?.name || '');
  const [description, setDescription] = useState(playlist?.description || '');
  const [playMode, setPlayMode] = useState(playlist?.play_mode || 'loop');
  const [isFallback, setIsFallback] = useState(Boolean(playlist?.is_fallback));
  const [shuffle, setShuffle] = useState(Boolean(playlist?.shuffle));
  const [isActive, setIsActive] = useState(
    playlist ? Boolean(playlist.is_active) : true
  );
  const [introJingleId, setIntroJingleId] = useState(
    playlist?.intro_jingle_id ? String(playlist.intro_jingle_id) : ''
  );
  const [jingleEveryN, setJingleEveryN] = useState(
    playlist?.jingle_every_n ? String(playlist.jingle_every_n) : '0'
  );
  const [selectedTracks, setSelectedTracks] = useState(
    () => playlist?.tracks?.map((t) => ({ ...t })) || []
  );
  const [schedules, setSchedules] = useState(() =>
    playlist?.schedules?.length
      ? playlist.schedules.map(normalizeIncomingSlot)
      : [createDefaultSlot('date')]
  );

  const [showLibraryPicker, setShowLibraryPicker] = useState(false);
  const [librarySearch, setLibrarySearch] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadStatus, setUploadStatus] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [dragIndex, setDragIndex] = useState(null);
  const [dragOverIndex, setDragOverIndex] = useState(null);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);

  const totalDurationMs = selectedTracks.reduce(
    (sum, t) => sum + (Number(t.duration_ms) || 0),
    0
  );

  const handleLocalFileUpload = async (fileList) => {
    const audioExtRe = /\.(mp3|wav|ogg|m4a|aac|flac|opus|webm)$/i;
    const files = Array.from(fileList || [])
      .filter((f) => f.type?.startsWith('audio/') || audioExtRe.test(f.name))
      .sort((a, b) =>
        (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name)
      );
    if (files.length === 0) {
      if (fileList && fileList.length > 0) {
        setError('No supported audio files found in that selection (MP3, WAV, OGG, M4A, AAC, FLAC, OPUS).');
      }
      if (folderInputRef.current) folderInputRef.current.value = '';
      if (fileInputRef.current) fileInputRef.current.value = '';
      return;
    }

    const maxBytes = 500 * 1024 * 1024;
    const oversized = files.find((f) => f.size > maxBytes);
    if (oversized) {
      setError(`"${oversized.name}" exceeds the 500 MB per-file upload limit.`);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (folderInputRef.current) folderInputRef.current.value = '';
      return;
    }

    setUploading(true);
    setError('');
    setUploadStatus(`Reading metadata for ${files.length} file(s)...`);

    try {
      const durations = {};
      const loudnessGains = {};
      for (const f of files) {
        const info = await probeAudioInfo(f);
        if (info.durationSec > 0) durations[f.name] = info.durationSec;
        if (info.loudnessGain && info.loudnessGain !== 1) loudnessGains[f.name] = info.loudnessGain;
      }

      setUploadStatus(`Uploading ${files.length} audio file(s) to broadcast server...`);
      const formData = new FormData();
      formData.append('durations', JSON.stringify(durations));
      formData.append('loudnessGains', JSON.stringify(loudnessGains));
      for (const f of files) {
        formData.append('files', f);
      }

      const res = await fetch('/api/admin/tracks/upload', {
        method: 'POST',
        body: formData,
      });
      const data = await res.json();
      if (!res.ok) {
        if (res.status === 409 && onTracksUploaded) {
          onTracksUploaded([]);
        }
        throw new Error(data.error || 'Upload failed');
      }

      const uploaded = data.tracks || [];
      const duplicates = data.duplicates || [];
      setSelectedTracks((prev) => [...prev, ...uploaded]);
      if (onTracksUploaded) onTracksUploaded(uploaded);
      if (duplicates.length > 0) {
        const dupNames = duplicates.map((d) => `"${d.fileName}"`).join(', ');
        setError(
          `Skipped duplicate song(s): ${dupNames} already in library (use "Add from Library" to reuse existing tracks).`
        );
      }
      setUploadStatus(`Added ${uploaded.length} new track(s) from your computer.`);
      setTimeout(() => setUploadStatus(''), 3500);
    } catch (err) {
      setError(err.message || 'Failed to upload audio files');
      setUploadStatus('');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (folderInputRef.current) folderInputRef.current.value = '';
    }
  };

  const handleTrackDrop = (dropIdx) => {
    if (dragIndex === null || dragIndex === dropIdx) {
      setDragIndex(null);
      setDragOverIndex(null);
      return;
    }
    setSelectedTracks((prev) => {
      const copy = [...prev];
      const [moved] = copy.splice(dragIndex, 1);
      copy.splice(dropIdx, 0, moved);
      return copy;
    });
    setDragIndex(null);
    setDragOverIndex(null);
  };

  const moveTrack = (index, delta) => {
    const target = index + delta;
    if (target < 0 || target >= selectedTracks.length) return;
    setSelectedTracks((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeTrackAt = (index) => {
    setSelectedTracks((prev) => prev.filter((_, i) => i !== index));
  };

  const addFromLibrary = (track) => {
    setSelectedTracks((prev) => [...prev, { ...track }]);
  };

  const updateSlot = (idx, patch) => {
    setSchedules((prev) =>
      prev.map((s, i) => (i === idx ? { ...s, ...patch } : s))
    );
  };

  const toggleDayInSlot = (idx, dayNum) => {
    setSchedules((prev) =>
      prev.map((s, i) => {
        if (i !== idx) return s;
        const exists = s.daysOfWeek.includes(dayNum);
        const nextDays = exists
          ? s.daysOfWeek.filter((d) => d !== dayNum)
          : [...s.daysOfWeek, dayNum].sort((a, b) => a - b);
        return { ...s, daysOfWeek: nextDays };
      })
    );
  };

  const removeSlot = (idx) => {
    setSchedules((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (saving || uploading) return;
    setError('');
    if (!name.trim()) {
      setError('Please enter a playlist name.');
      return;
    }
    if (selectedTracks.length === 0) {
      setError('Please select at least one music file for this playlist.');
      return;
    }

    for (const s of schedules) {
      if (!s.startTime) {
        setError('Each schedule slot needs a start time.');
        return;
      }
      if (s.scheduleType === 'date' && !s.specificDate) {
        setError('Specific Date schedule slots require a date.');
        return;
      }
      if (s.scheduleType === 'weekly' && (!s.daysOfWeek || s.daysOfWeek.length === 0)) {
        setError('Weekly schedule slots require at least one day of the week.');
        return;
      }
    }

    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        description: description.trim(),
        playMode,
        isFallback,
        shuffle,
        isActive,
        introJingleId: introJingleId ? Number(introJingleId) : null,
        jingleEveryN: Math.max(0, Number(jingleEveryN) || 0),
        trackIds: selectedTracks.map((t) => t.id),
        schedules: schedules.map((s) => ({
          scheduleType: s.scheduleType,
          specificDate: s.scheduleType === 'date' ? s.specificDate : null,
          daysOfWeek: s.scheduleType === 'weekly' ? s.daysOfWeek : null,
          startTime: s.startTime,
          endTime: s.endTime || null,
          enabled: s.enabled,
        })),
      };

      const url = isEditing
        ? `/api/admin/playlists/${playlist.id}`
        : '/api/admin/playlists';
      const method = isEditing ? 'PUT' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to save playlist');
      onSaved(data.playlist);
    } catch (err) {
      setError(err.message || 'Failed to save playlist');
    } finally {
      setSaving(false);
    }
  };

  const filteredLibrary = allTracks.filter((t) => {
    if (!librarySearch.trim()) return true;
    const q = librarySearch.toLowerCase();
    return (
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      t.original_name.toLowerCase().includes(q)
    );
  });

  return (
    <div className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 overflow-y-auto">
      <div className="w-full max-w-4xl bg-zinc-900 border border-zinc-800 rounded-3xl shadow-2xl overflow-hidden my-auto max-h-[92vh] flex flex-col">
        {/* Header */}
        <div className="px-6 py-4 border-b border-zinc-800 flex items-center justify-between bg-zinc-900/95">
          <div>
            <h2 className="text-lg font-bold text-white">
              {isEditing ? `Edit Playlist: ${playlist.name}` : 'Create Broadcast Playlist'}
            </h2>
            <p className="text-xs text-zinc-400">
              Select local music files, choose Play Once or Loop, and schedule dates, days & times.
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Scrollable Form Body */}
        <form onSubmit={handleSave} className="flex-1 overflow-y-auto p-6 space-y-7">
          {error && (
            <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/40 text-sm text-red-300">
              {error}
            </div>
          )}

          {/* Section 1: Basic Info & Play Mode */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1.5">
                  Playlist Name *
                </label>
                <input
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g., Morning Acoustic Drive"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-amber-500"
                  required
                />
              </div>
              <div>
                <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400 mb-1.5">
                  Show Description (Optional)
                </label>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Chill acoustic & indie tracks to start the day"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-amber-500"
                />
              </div>
            </div>

            {/* Playback Mode Selector */}
            <div className="space-y-2.5">
              <label className="block text-xs font-semibold uppercase tracking-wider text-zinc-400">
                Broadcast Playback Mode *
              </label>
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setPlayMode('loop')}
                  className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                    playMode === 'loop'
                      ? 'bg-amber-500/15 border-amber-500 text-white'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold text-sm mb-1">
                    <Repeat className="w-4 h-4 text-amber-400" />
                    Play in a Loop
                  </div>
                  <p className="text-[11px] leading-relaxed text-zinc-400">
                    Repeats all tracks continuously throughout the scheduled time window.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => setPlayMode('once')}
                  className={`p-3.5 rounded-xl border text-left transition cursor-pointer ${
                    playMode === 'once'
                      ? 'bg-sky-500/15 border-sky-500 text-white'
                      : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold text-sm mb-1">
                    <PlayCircle className="w-4 h-4 text-sky-400" />
                    Play Once
                  </div>
                  <p className="text-[11px] leading-relaxed text-zinc-400">
                    Plays every track once in order and stops when finished (never repeats).
                  </p>
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isActive}
                    onChange={(e) => setIsActive(e.target.checked)}
                    className="accent-amber-500 rounded"
                  />
                  Playlist Enabled
                </label>

                <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isFallback}
                    onChange={(e) => setIsFallback(e.target.checked)}
                    className="accent-amber-500 rounded"
                  />
                  <Sparkles className="w-3.5 h-3.5 text-amber-400" />
                  Use as 24/7 Fallback Auto-DJ when nothing else is scheduled
                </label>

                <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={shuffle}
                    onChange={(e) => setShuffle(e.target.checked)}
                    className="accent-emerald-500 rounded"
                  />
                  <Shuffle className="w-3.5 h-3.5 text-emerald-400" />
                  Shuffle track order (Deterministic per cycle)
                </label>
              </div>
            </div>
          </div>

          {/* Section 2: Music Tracks */}
          <div className="space-y-3 pt-2 border-t border-zinc-800/80">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Music className="w-4 h-4 text-amber-400" />
                  Playlist Tracks ({selectedTracks.length})
                  <span className="text-xs font-mono-tech text-zinc-400 font-normal">
                    • Total {formatDurationMs(totalDurationMs)}
                  </span>
                </h3>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="audio/*"
                  multiple
                  className="hidden"
                  onChange={(e) => handleLocalFileUpload(e.target.files)}
                />
                <input
                  ref={folderInputRef}
                  type="file"
                  webkitdirectory=""
                  directory=""
                  multiple
                  className="hidden"
                  onChange={(e) => handleLocalFileUpload(e.target.files)}
                />
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs transition cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{uploading ? 'Uploading...' : 'Select Files'}</span>
                </button>

                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => folderInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-medium text-xs transition cursor-pointer disabled:opacity-50"
                >
                  <FolderOpen className="w-3.5 h-3.5 text-amber-400" />
                  <span>Select Folder</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowLibraryPicker((v) => !v)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-medium text-xs transition cursor-pointer"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-amber-400" />
                  <span>{showLibraryPicker ? 'Hide Station Library' : 'Add from Library'}</span>
                </button>
              </div>
            </div>

            {uploadStatus && (
              <div className="text-xs text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-2">
                {uploadStatus}
              </div>
            )}

            {/* Library Picker Drawer */}
            {showLibraryPicker && (
              <div className="p-4 rounded-2xl bg-zinc-950 border border-zinc-800 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <input
                    type="text"
                    value={librarySearch}
                    onChange={(e) => setLibrarySearch(e.target.value)}
                    placeholder="Search uploaded tracks..."
                    className="flex-1 px-3 py-1.5 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                  />
                  <span className="text-xs text-zinc-500">
                    {filteredLibrary.length} available
                  </span>
                </div>
                <div className="max-h-44 overflow-y-auto divide-y divide-zinc-800/70">
                  {filteredLibrary.length === 0 ? (
                    <div className="py-4 text-xs text-zinc-500 text-center">
                      No matching tracks in library yet. Upload local music files above!
                    </div>
                  ) : (
                    filteredLibrary.map((t) => (
                      <div
                        key={t.id}
                        className="py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="text-zinc-200 font-medium truncate">{t.title}</div>
                          <div className="text-zinc-500 truncate">
                            {t.artist} • {formatDurationMs(t.duration_ms)}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => addFromLibrary(t)}
                          className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-amber-500 hover:text-zinc-950 text-zinc-200 font-medium transition cursor-pointer shrink-0"
                        >
                          + Add
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}

            {/* Selected Tracks List */}
            {selectedTracks.length === 0 ? (
              <div
                onClick={() => {
                  if (!uploading) fileInputRef.current?.click();
                }}
                className="border-2 border-dashed border-zinc-800 hover:border-amber-500/50 rounded-2xl p-8 text-center cursor-pointer transition bg-zinc-950/50"
              >
                <Upload className="w-7 h-7 text-zinc-500 mx-auto mb-2" />
                <div className="text-sm font-medium text-zinc-300">
                  Click to select local music files from your computer
                </div>
                <div className="text-xs text-zinc-500 mt-1">
                  Supports MP3, WAV, OGG, M4A, FLAC, AAC, OPUS • Up to 500 MB per file • Duplicates blocked
                </div>
              </div>
            ) : (
              <div className="rounded-2xl bg-zinc-950 border border-zinc-800 divide-y divide-zinc-800/80 max-h-60 overflow-y-auto">
                {selectedTracks.map((t, idx) => (
                  <div
                    key={`${t.id}-${idx}`}
                    draggable
                    onDragStart={() => setDragIndex(idx)}
                    onDragOver={(e) => {
                      e.preventDefault();
                      if (dragOverIndex !== idx) setDragOverIndex(idx);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      handleTrackDrop(idx);
                    }}
                    onDragEnd={() => {
                      setDragIndex(null);
                      setDragOverIndex(null);
                    }}
                    className={`px-3.5 py-2.5 flex items-center justify-between gap-3 transition ${
                      dragOverIndex === idx && dragIndex !== idx
                        ? 'bg-amber-500/15 ring-1 ring-inset ring-amber-500/50'
                        : dragIndex === idx
                          ? 'opacity-40'
                          : 'hover:bg-zinc-900/60'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className="text-zinc-600 hover:text-zinc-300 cursor-grab active:cursor-grabbing shrink-0"
                        title="Drag to reorder"
                      >
                        <GripVertical className="w-4 h-4" />
                      </span>
                      <span className="w-6 text-center text-xs font-mono-tech text-zinc-500">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-zinc-100 truncate">
                          {t.title}
                        </div>
                        <div className="text-xs text-zinc-500 truncate">{t.artist}</div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className="text-xs font-mono-tech text-zinc-400 mr-2">
                        {formatDurationMs(t.duration_ms)}
                      </span>
                      <button
                        type="button"
                        onClick={() => moveTrack(idx, -1)}
                        disabled={idx === 0}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 disabled:opacity-30 cursor-pointer"
                        title="Move up"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveTrack(idx, 1)}
                        disabled={idx === selectedTracks.length - 1}
                        className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 disabled:opacity-30 cursor-pointer"
                        title="Move down"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeTrackAt(idx)}
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-red-500/10 cursor-pointer"
                        title="Remove from playlist"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Section 2b: Show Intro & Station Jingles */}
          <div className="space-y-3 pt-2 border-t border-zinc-800/80">
            <div>
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <Megaphone className="w-4 h-4 text-purple-400" />
                Announcements & Jingles (Optional)
              </h3>
              <p className="text-xs text-zinc-400">
                Play an intro announcement when this show starts, or insert a Station ID jingle every few songs.
              </p>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">
                  Show Intro Jingle / Announcement
                </label>
                <select
                  value={introJingleId}
                  onChange={(e) => setIntroJingleId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                >
                  <option value="">None</option>
                  {allTracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.is_jingle ? '[Jingle] ' : ''}
                      {t.title} ({formatDurationMs(t.duration_ms)})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-[11px] text-zinc-400 mb-1">
                  Insert Bumper Jingle Every N Tracks
                </label>
                <select
                  value={jingleEveryN}
                  onChange={(e) => setJingleEveryN(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                >
                  <option value="0">Use Station Default (or Off)</option>
                  <option value="1">Every 1 track</option>
                  <option value="2">Every 2 tracks</option>
                  <option value="3">Every 3 tracks</option>
                  <option value="5">Every 5 tracks</option>
                  <option value="10">Every 10 tracks</option>
                </select>
              </div>
            </div>
          </div>

          {/* Section 3: Broadcast Schedule Rules */}
          <div className="space-y-3 pt-2 border-t border-zinc-800/80">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-amber-400" />
                  Broadcast Schedule (Date, Day & Time)
                </h3>
                <p className="text-xs text-zinc-400">
                  Set one or more schedules so this playlist broadcasts automatically forever.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSchedules((prev) => [...prev, createDefaultSlot('date')])}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 transition cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 text-amber-400" />
                  Add Date/Time Slot
                </button>
                <button
                  type="button"
                  onClick={() => setSchedules((prev) => [...prev, createDefaultSlot('weekly')])}
                  className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 transition cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5 text-amber-400" />
                  Add Weekly Slot
                </button>
              </div>
            </div>

            {schedules.length === 0 ? (
              <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-zinc-400">
                No time/day/date schedules attached.{' '}
                {isFallback
                  ? 'This playlist will broadcast as the 24/7 Fallback Auto-DJ whenever no other schedule is active.'
                  : 'Add at least one schedule slot or enable 24/7 Fallback above so it airs automatically.'}
              </div>
            ) : (
              <div className="space-y-3">
                {schedules.map((slot, idx) => (
                  <div
                    key={idx}
                    className="p-4 rounded-2xl bg-zinc-950 border border-zinc-800 space-y-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 bg-zinc-900 p-1 rounded-xl border border-zinc-800">
                        {[
                          { id: 'date', label: 'Specific Date' },
                          { id: 'weekly', label: 'Days of Week' },
                          { id: 'daily', label: 'Every Day' },
                        ].map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => updateSlot(idx, { scheduleType: tab.id })}
                            className={`px-3 py-1 rounded-lg text-xs font-medium transition cursor-pointer ${
                              slot.scheduleType === tab.id
                                ? 'bg-amber-500 text-zinc-950'
                                : 'text-zinc-400 hover:text-white'
                            }`}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>

                      <div className="flex items-center gap-3">
                        <label className="inline-flex items-center gap-1.5 text-xs text-zinc-400 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={slot.enabled}
                            onChange={(e) => updateSlot(idx, { enabled: e.target.checked })}
                            className="accent-amber-500"
                          />
                          Enabled
                        </label>
                        <button
                          type="button"
                          onClick={() => removeSlot(idx)}
                          className="p-1.5 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-red-500/10 cursor-pointer"
                          title="Remove schedule slot"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
                      {slot.scheduleType === 'date' && (
                        <div className="sm:col-span-4">
                          <label className="block text-[11px] text-zinc-400 mb-1">
                            Broadcast Date
                          </label>
                          <input
                            type="date"
                            value={slot.specificDate}
                            onChange={(e) =>
                              updateSlot(idx, { specificDate: e.target.value })
                            }
                            className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                          />
                        </div>
                      )}

                      {slot.scheduleType === 'weekly' && (
                        <div className="sm:col-span-6">
                          <label className="block text-[11px] text-zinc-400 mb-1">
                            Repeat on Days
                          </label>
                          <div className="flex flex-wrap gap-1.5">
                            {DAY_NAMES_SHORT.map((dayLabel, dayIdx) => {
                              const active = slot.daysOfWeek.includes(dayIdx);
                              return (
                                <button
                                  key={dayIdx}
                                  type="button"
                                  onClick={() => toggleDayInSlot(idx, dayIdx)}
                                  className={`px-2.5 py-1.5 rounded-lg text-xs font-medium border transition cursor-pointer ${
                                    active
                                      ? 'bg-amber-500/20 border-amber-500 text-amber-300'
                                      : 'bg-zinc-900 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                                  }`}
                                >
                                  {dayLabel}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      <div className="sm:col-span-3">
                        <label className="block text-[11px] text-zinc-400 mb-1">
                          Start Time
                        </label>
                        <input
                          type="time"
                          value={slot.startTime}
                          onChange={(e) => updateSlot(idx, { startTime: e.target.value })}
                          className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                        />
                      </div>

                      <div className="sm:col-span-3">
                        <label className="block text-[11px] text-zinc-400 mb-1">
                          End Time {playMode === 'once' ? '(Optional)' : ''}
                        </label>
                        <input
                          type="time"
                          value={slot.endTime || ''}
                          onChange={(e) => updateSlot(idx, { endTime: e.target.value })}
                          className="w-full px-3 py-2 rounded-xl bg-zinc-900 border border-zinc-800 text-xs text-white focus:outline-none focus:border-amber-500"
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-400 pt-1">
                      <span className="flex items-center gap-1.5">
                        <Clock className="w-3.5 h-3.5 text-amber-400" />
                        {describeSchedule(slot)}
                        {slot.endTime && slot.endTime < slot.startTime
                          ? ' (Overnight into next day)'
                          : ''}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          updateSlot(idx, {
                            scheduleType: 'date',
                            specificDate: getTodayDateInputValue(),
                            startTime: getNowTimeInputValue(),
                          })
                        }
                        className="text-amber-400 hover:text-amber-300 underline cursor-pointer"
                      >
                        Set to Right Now
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </form>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-zinc-800 bg-zinc-900/95 flex items-center justify-end gap-3">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-sm text-zinc-200 transition cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || uploading}
            className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition cursor-pointer disabled:opacity-50"
          >
            <Check className="w-4 h-4" />
            <span>{saving ? 'Saving...' : isEditing ? 'Save Changes' : 'Save & Schedule Playlist'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
