import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Radio,
  LogOut,
  Plus,
  Music,
  Calendar,
  Settings,
  Repeat,
  PlayCircle,
  Trash2,
  Edit3,
  Upload,
  AlertTriangle,
  Sparkles,
  ArrowLeft,
  Clock,
  CheckCircle2,
  Power,
  Search,
  Play,
  Square,
  Sliders,
} from 'lucide-react';
import PlaylistEditorModal from './PlaylistEditorModal.jsx';
import {
  describeSchedule,
  formatBytes,
  formatDurationMs,
  getNowTimeInputValue,
  getTodayDateInputValue,
  probeAudioDurationSeconds,
} from '../utils/format.js';

export default function AdminView({ onBackToRadio }) {
  const [authLoading, setAuthLoading] = useState(true);
  const [admin, setAdmin] = useState(null);
  const [loginUser, setLoginUser] = useState('admin');
  const [loginPass, setLoginPass] = useState('');
  const [loginError, setLoginError] = useState('');

  const [activeTab, setActiveTab] = useState('playlists');
  const [playlists, setPlaylists] = useState([]);
  const [conflicts, setConflicts] = useState([]);
  const [tracks, setTracks] = useState([]);
  const [liveState, setLiveState] = useState(null);
  const [station, setStation] = useState({
    station_name: 'Radio For All',
    station_tagline: '',
    station_genre: '',
  });
  const [upcoming, setUpcoming] = useState([]);

  const [editorPlaylist, setEditorPlaylist] = useState(null);
  const [showEditor, setShowEditor] = useState(false);

  // Media library states
  const [trackSearch, setTrackSearch] = useState('');
  const [editingTrackId, setEditingTrackId] = useState(null);
  const [editTrackForm, setEditTrackForm] = useState({ title: '', artist: '', album: '' });
  const [previewTrackId, setPreviewTrackId] = useState(null);
  const previewAudioRef = useRef(null);
  const libraryUploadRef = useRef(null);
  const [libraryUploading, setLibraryUploading] = useState(false);

  // Simulator states
  const [simDate, setSimDate] = useState(getTodayDateInputValue());
  const [simTime, setSimTime] = useState(getNowTimeInputValue());
  const [simResult, setSimResult] = useState(null);

  // Settings & Password states
  const [stationNotice, setStationNotice] = useState('');
  const [pwForm, setPwForm] = useState({
    currentPassword: '',
    newUsername: '',
    newPassword: '',
  });
  const [pwNotice, setPwNotice] = useState('');
  const [pwError, setPwError] = useState('');

  const loadAdminData = useCallback(async () => {
    try {
      const [plRes, trRes, stRes, liveRes, schRes] = await Promise.all([
        fetch('/api/admin/playlists'),
        fetch('/api/admin/tracks'),
        fetch('/api/admin/station'),
        fetch('/api/radio/state'),
        fetch('/api/radio/schedule?days=7'),
      ]);

      if (plRes.ok) {
        const d = await plRes.json();
        setPlaylists(d.playlists || []);
        setConflicts(d.conflicts || []);
      }
      if (trRes.ok) {
        const d = await trRes.json();
        setTracks(d.tracks || []);
      }
      if (stRes.ok) {
        const d = await stRes.json();
        if (d.station) setStation(d.station);
      }
      if (liveRes.ok) {
        setLiveState(await liveRes.json());
      }
      if (schRes.ok) {
        const d = await schRes.json();
        setUpcoming(d.occurrences || []);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    fetch('/api/admin/me')
      .then((r) => r.json())
      .then((d) => {
        if (d.authenticated) {
          setAdmin(d.admin);
          loadAdminData();
        }
      })
      .finally(() => setAuthLoading(false));
  }, [loadAdminData]);

  // Keep live monitor updated
  useEffect(() => {
    if (!admin) return;
    const es = new EventSource('/api/radio/events');
    es.addEventListener('broadcast_state', (e) => {
      try {
        setLiveState(JSON.parse(e.data));
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [admin]);

  const handleLogin = async (e) => {
    e.preventDefault();
    setLoginError('');
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: loginUser, password: loginPass }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Login failed');
      setAdmin(data.admin);
      setLoginPass('');
      loadAdminData();
    } catch (err) {
      setLoginError(err.message);
    }
  };

  const handleLogout = async () => {
    await fetch('/api/admin/logout', { method: 'POST' });
    setAdmin(null);
  };

  const handleTogglePlaylistActive = async (pl) => {
    await fetch(`/api/admin/playlists/${pl.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isActive: !pl.is_active }),
    });
    loadAdminData();
  };

  const handleDeletePlaylist = async (pl) => {
    if (!window.confirm(`Delete playlist "${pl.name}" and its schedules?`)) return;
    await fetch(`/api/admin/playlists/${pl.id}`, { method: 'DELETE' });
    loadAdminData();
  };

  const handleBulkLibraryUpload = async (fileList) => {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;
    setLibraryUploading(true);
    try {
      const durations = {};
      await Promise.all(
        files.map(async (f) => {
          const sec = await probeAudioDurationSeconds(f);
          if (sec > 0) durations[f.name] = sec;
        })
      );
      const fd = new FormData();
      fd.append('durations', JSON.stringify(durations));
      for (const f of files) fd.append('files', f);
      const res = await fetch('/api/admin/tracks/upload', { method: 'POST', body: fd });
      if (res.ok) {
        loadAdminData();
      }
    } finally {
      setLibraryUploading(false);
      if (libraryUploadRef.current) libraryUploadRef.current.value = '';
    }
  };

  const handleSaveTrackEdit = async (trackId) => {
    await fetch(`/api/admin/tracks/${trackId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(editTrackForm),
    });
    setEditingTrackId(null);
    loadAdminData();
  };

  const handleDeleteTrack = async (track) => {
    if (!window.confirm(`Permanently delete "${track.title}" from the server?`)) return;
    if (previewTrackId === track.id) {
      previewAudioRef.current?.pause();
      setPreviewTrackId(null);
    }
    await fetch(`/api/admin/tracks/${track.id}`, { method: 'DELETE' });
    loadAdminData();
  };

  const togglePreviewTrack = (track) => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    if (previewTrackId === track.id) {
      audio.pause();
      setPreviewTrackId(null);
      return;
    }
    audio.src = `/api/tracks/${track.id}/stream`;
    audio.play().then(() => setPreviewTrackId(track.id)).catch(() => {});
  };

  const handleSimulate = async (e) => {
    e.preventDefault();
    const res = await fetch(
      `/api/admin/schedule/simulate?date=${encodeURIComponent(simDate)}&time=${encodeURIComponent(simTime)}`
    );
    if (res.ok) {
      setSimResult(await res.json());
    }
  };

  const handleSaveStation = async (e) => {
    e.preventDefault();
    setStationNotice('');
    const res = await fetch('/api/admin/station', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(station),
    });
    if (res.ok) {
      setStationNotice('Station details updated.');
      loadAdminData();
      setTimeout(() => setStationNotice(''), 3000);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setPwError('');
    setPwNotice('');
    const res = await fetch('/api/admin/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pwForm),
    });
    const data = await res.json();
    if (!res.ok) {
      setPwError(data.error || 'Failed to update credentials');
      return;
    }
    setAdmin(data.admin);
    setPwForm({ currentPassword: '', newUsername: '', newPassword: '' });
    setPwNotice('Admin credentials updated successfully.');
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-zinc-950 flex items-center justify-center text-zinc-400 text-sm">
        Loading Admin Studio...
      </div>
    );
  }

  // Login Screen
  if (!admin) {
    return (
      <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col items-center justify-center p-4">
        <div className="w-full max-w-md rounded-3xl bg-zinc-900/90 border border-zinc-800 p-8 shadow-2xl space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/40 flex items-center justify-center text-amber-400">
                <Radio className="w-5 h-5" />
              </div>
              <div>
                <h1 className="text-lg font-bold text-white">Broadcast Admin Studio</h1>
                <p className="text-xs text-zinc-400">Sign in to manage playlists & schedules</p>
              </div>
            </div>
            <button
              onClick={onBackToRadio}
              className="text-xs text-zinc-400 hover:text-white flex items-center gap-1 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Live Radio
            </button>
          </div>

          {loginError && (
            <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-300">
              {loginError}
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                Username
              </label>
              <input
                type="text"
                value={loginUser}
                onChange={(e) => setLoginUser(e.target.value)}
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-amber-500"
                required
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-400 mb-1.5">
                Password
              </label>
              <input
                type="password"
                value={loginPass}
                onChange={(e) => setLoginPass(e.target.value)}
                placeholder="Enter admin password"
                className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white focus:outline-none focus:border-amber-500"
                required
              />
            </div>

            <button
              type="submit"
              className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition cursor-pointer"
            >
              Sign In to Studio
            </button>
          </form>

          <div className="p-3 rounded-xl bg-zinc-950 border border-zinc-800/80 text-[11px] text-zinc-400">
            Default first-time login: <code className="text-amber-400">admin</code> /{' '}
            <code className="text-amber-400">admin123</code> (change in Station Settings after
            signing in).
          </div>
        </div>
      </div>
    );
  }

  const filteredTracks = tracks.filter((t) => {
    if (!trackSearch.trim()) return true;
    const q = trackSearch.toLowerCase();
    return (
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      t.original_name.toLowerCase().includes(q)
    );
  });

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100 flex flex-col">
      <audio
        ref={previewAudioRef}
        onEnded={() => setPreviewTrackId(null)}
        onError={() => setPreviewTrackId(null)}
      />

      {/* Top Studio Header */}
      <header className="border-b border-zinc-800 bg-zinc-900/80 backdrop-blur-md sticky top-0 z-30">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <button
              onClick={onBackToRadio}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-medium text-zinc-200 transition cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              Listener View
            </button>
            <div>
              <h1 className="text-base sm:text-lg font-bold text-white flex items-center gap-2">
                <span>{station.station_name}</span>
                <span className="text-xs font-normal text-amber-400 bg-amber-500/10 border border-amber-500/30 px-2 py-0.5 rounded-full">
                  Admin Studio
                </span>
              </h1>
            </div>
          </div>

          {/* Live Monitor Strip */}
          <div className="flex items-center gap-3">
            <div className="hidden md:flex items-center gap-2.5 px-3.5 py-1.5 rounded-xl bg-zinc-950 border border-zinc-800 text-xs">
              {liveState?.onAir ? (
                <>
                  <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" />
                  <span className="text-zinc-400">On Air:</span>
                  <span className="font-semibold text-white max-w-[180px] truncate">
                    {liveState.track?.title}
                  </span>
                  <span className="text-zinc-500">({liveState.playlist?.name})</span>
                </>
              ) : (
                <>
                  <span className="w-2 h-2 rounded-full bg-zinc-600" />
                  <span className="text-zinc-400">Off Air / Standby</span>
                </>
              )}
            </div>

            <span className="text-xs text-zinc-400 hidden sm:inline">
              Signed in as <strong className="text-zinc-200">{admin.username}</strong>
            </span>
            <button
              onClick={handleLogout}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 transition cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              Logout
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="max-w-7xl mx-auto px-4 sm:px-6 flex items-center gap-1 overflow-x-auto">
          {[
            { id: 'playlists', label: 'Playlists & Schedules', icon: Radio },
            { id: 'library', label: `Music Library (${tracks.length})`, icon: Music },
            { id: 'simulator', label: 'Schedule Preview & Simulator', icon: Calendar },
            { id: 'settings', label: 'Station Settings', icon: Settings },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-2 px-4 py-3 text-xs sm:text-sm font-medium border-b-2 transition whitespace-nowrap cursor-pointer ${
                  active
                    ? 'border-amber-500 text-amber-400'
                    : 'border-transparent text-zinc-400 hover:text-zinc-200'
                }`}
              >
                <Icon className="w-4 h-4" />
                {tab.label}
              </button>
            );
          })}
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-6 space-y-6">
        {admin.mustChangePassword && (
          <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs sm:text-sm text-amber-200">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                You are using the default initial password. Update your admin password in{' '}
                <strong>Station Settings</strong>.
              </span>
            </div>
            <button
              onClick={() => setActiveTab('settings')}
              className="px-3 py-1.5 rounded-lg bg-amber-500 text-zinc-950 text-xs font-semibold cursor-pointer"
            >
              Update Password
            </button>
          </div>
        )}

        {/* TAB 1: PLAYLISTS & SCHEDULES */}
        {activeTab === 'playlists' && (
          <div className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-xl font-bold text-white">Broadcast Playlists & Schedules</h2>
                <p className="text-sm text-zinc-400">
                  Create playlists from local music files, set Play Once or Play in a Loop, and
                  assign dates, days & times.
                </p>
              </div>
              <button
                onClick={() => {
                  setEditorPlaylist(null);
                  setShowEditor(true);
                }}
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition cursor-pointer shadow-lg shadow-amber-500/15"
              >
                <Plus className="w-4 h-4" />
                Create Playlist & Schedule
              </button>
            </div>

            {conflicts.length > 0 && (
              <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 space-y-1.5">
                <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
                  <AlertTriangle className="w-4 h-4" />
                  Schedule Overlaps Detected (higher-priority or newer playlist takes air):
                </div>
                <ul className="text-xs text-amber-200/80 space-y-1 pl-6 list-disc">
                  {conflicts.slice(0, 4).map((c, idx) => (
                    <li key={idx}>
                      {c.dateStr}: <strong>{c.first.playlistName}</strong> ({c.first.startTime})
                      overlaps with <strong>{c.second.playlistName}</strong> ({c.second.startTime})
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {playlists.length === 0 ? (
              <div className="rounded-3xl border border-dashed border-zinc-800 bg-zinc-900/40 p-12 text-center space-y-3">
                <Radio className="w-10 h-10 text-zinc-600 mx-auto" />
                <h3 className="text-lg font-semibold text-zinc-200">
                  No broadcast playlists yet
                </h3>
                <p className="text-sm text-zinc-400 max-w-md mx-auto">
                  Click "Create Playlist & Schedule" to select local audio files from your computer
                  and schedule your radio station.
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                {playlists.map((pl) => {
                  const isLiveNow = liveState?.onAir && liveState.playlist?.id === pl.id;
                  return (
                    <div
                      key={pl.id}
                      className={`rounded-2xl border p-5 space-y-4 transition ${
                        isLiveNow
                          ? 'bg-zinc-900 border-amber-500/60 shadow-lg shadow-amber-500/5'
                          : 'bg-zinc-900/70 border-zinc-800'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="space-y-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-bold text-white truncate">
                              {pl.name}
                            </h3>
                            {isLiveNow && (
                              <span className="px-2 py-0.5 rounded-full bg-red-500 text-white text-[10px] font-bold uppercase tracking-wider">
                                On Air
                              </span>
                            )}
                            {!pl.is_active && (
                              <span className="px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400 text-[10px] font-semibold uppercase">
                                Paused
                              </span>
                            )}
                          </div>
                          {pl.description && (
                            <p className="text-xs text-zinc-400 line-clamp-2">
                              {pl.description}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            onClick={() => handleTogglePlaylistActive(pl)}
                            className={`p-2 rounded-lg transition cursor-pointer ${
                              pl.is_active
                                ? 'text-emerald-400 hover:bg-emerald-500/10'
                                : 'text-zinc-500 hover:bg-zinc-800'
                            }`}
                            title={pl.is_active ? 'Pause playlist' : 'Enable playlist'}
                          >
                            <Power className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => {
                              setEditorPlaylist(pl);
                              setShowEditor(true);
                            }}
                            className="p-2 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 transition cursor-pointer"
                            title="Edit playlist"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDeletePlaylist(pl)}
                            className="p-2 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-red-500/10 transition cursor-pointer"
                            title="Delete playlist"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      {/* Metadata Badges */}
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border font-medium ${
                            pl.play_mode === 'loop'
                              ? 'bg-amber-500/10 border-amber-500/30 text-amber-300'
                              : 'bg-sky-500/10 border-sky-500/30 text-sky-300'
                          }`}
                        >
                          {pl.play_mode === 'loop' ? (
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

                        <span className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-300">
                          {pl.tracks.length} tracks • {formatDurationMs(pl.totalDurationMs)}
                        </span>

                        {Boolean(pl.is_fallback) && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-500/10 border border-purple-500/30 text-purple-300 font-medium">
                            <Sparkles className="w-3 h-3" />
                            24/7 Fallback
                          </span>
                        )}
                      </div>

                      {/* Schedule Slots Summary */}
                      <div className="rounded-xl bg-zinc-950/80 border border-zinc-800/80 p-3 space-y-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                          Broadcast Schedules
                        </div>
                        {pl.schedules.length === 0 ? (
                          <div className="text-xs text-zinc-500">
                            {pl.is_fallback
                              ? 'Airs automatically whenever no scheduled show is active.'
                              : 'No schedules assigned — edit to add date/day/time slots.'}
                          </div>
                        ) : (
                          <ul className="space-y-1">
                            {pl.schedules.map((s) => (
                              <li
                                key={s.id}
                                className={`text-xs flex items-center gap-2 ${
                                  s.enabled ? 'text-zinc-200' : 'text-zinc-500 line-through'
                                }`}
                              >
                                <Clock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                                <span>{describeSchedule(s)}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: MEDIA LIBRARY */}
        {activeTab === 'library' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-xl font-bold text-white">Station Music Library</h2>
                <p className="text-sm text-zinc-400">
                  Upload local music files once and reuse them across any scheduled playlists.
                </p>
              </div>
              <div>
                <input
                  ref={libraryUploadRef}
                  type="file"
                  accept="audio/*"
                  multiple
                  className="hidden"
                  onChange={(e) => handleBulkLibraryUpload(e.target.files)}
                />
                <button
                  onClick={() => libraryUploadRef.current?.click()}
                  disabled={libraryUploading}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-4 h-4" />
                  {libraryUploading ? 'Uploading...' : 'Upload Local Audio Files'}
                </button>
              </div>
            </div>

            <div className="relative max-w-md">
              <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={trackSearch}
                onChange={(e) => setTrackSearch(e.target.value)}
                placeholder="Search by title, artist, or filename..."
                className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-amber-500"
              />
            </div>

            <div className="rounded-2xl bg-zinc-900/70 border border-zinc-800 overflow-hidden">
              {filteredTracks.length === 0 ? (
                <div className="p-10 text-center text-sm text-zinc-500">
                  No audio tracks found. Upload local music files to build your station library.
                </div>
              ) : (
                <div className="divide-y divide-zinc-800/80">
                  {filteredTracks.map((t) => {
                    const isEditing = editingTrackId === t.id;
                    const isPreviewing = previewTrackId === t.id;
                    return (
                      <div
                        key={t.id}
                        className="p-4 flex flex-wrap items-center justify-between gap-4 hover:bg-zinc-900/90"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <button
                            onClick={() => togglePreviewTrack(t)}
                            className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 transition cursor-pointer ${
                              isPreviewing
                                ? 'bg-amber-500 text-zinc-950'
                                : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                            }`}
                            title={isPreviewing ? 'Stop preview' : 'Preview track'}
                          >
                            {isPreviewing ? (
                              <Square className="w-4 h-4 fill-current" />
                            ) : (
                              <Play className="w-4 h-4 fill-current" />
                            )}
                          </button>

                          {isEditing ? (
                            <div className="flex flex-wrap items-center gap-2 flex-1">
                              <input
                                type="text"
                                value={editTrackForm.title}
                                onChange={(e) =>
                                  setEditTrackForm((f) => ({ ...f, title: e.target.value }))
                                }
                                placeholder="Title"
                                className="px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-700 text-xs text-white"
                              />
                              <input
                                type="text"
                                value={editTrackForm.artist}
                                onChange={(e) =>
                                  setEditTrackForm((f) => ({ ...f, artist: e.target.value }))
                                }
                                placeholder="Artist"
                                className="px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-700 text-xs text-white"
                              />
                              <button
                                onClick={() => handleSaveTrackEdit(t.id)}
                                className="px-3 py-1.5 rounded-lg bg-amber-500 text-zinc-950 text-xs font-semibold cursor-pointer"
                              >
                                Save
                              </button>
                              <button
                                onClick={() => setEditingTrackId(null)}
                                className="px-3 py-1.5 rounded-lg bg-zinc-800 text-zinc-300 text-xs cursor-pointer"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <div className="min-w-0">
                              <div className="text-sm font-medium text-white truncate">
                                {t.title}
                              </div>
                              <div className="text-xs text-zinc-400 truncate">
                                {t.artist}
                                {t.album ? ` • ${t.album}` : ''} •{' '}
                                <span className="text-zinc-500">{t.original_name}</span>
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-4 text-xs text-zinc-400 shrink-0">
                          <span className="font-mono-tech">
                            {formatDurationMs(t.duration_ms)}
                          </span>
                          <span className="hidden sm:inline text-zinc-500">
                            {formatBytes(t.size_bytes)}
                          </span>
                          <span className="hidden md:inline px-2 py-0.5 rounded bg-zinc-950 border border-zinc-800 text-zinc-400">
                            {t.playlist_count || 0} playlists
                          </span>
                          <button
                            onClick={() => {
                              setEditingTrackId(t.id);
                              setEditTrackForm({
                                title: t.title,
                                artist: t.artist,
                                album: t.album || '',
                              });
                            }}
                            className="p-1.5 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-white cursor-pointer"
                            title="Edit track info"
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDeleteTrack(t)}
                            className="p-1.5 rounded-lg hover:bg-red-500/10 text-zinc-500 hover:text-red-400 cursor-pointer"
                            title="Delete track"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: SCHEDULE SIMULATOR & TIMELINE */}
        {activeTab === 'simulator' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-5 rounded-2xl bg-zinc-900/70 border border-zinc-800 p-6 space-y-5">
              <div>
                <h2 className="text-lg font-bold text-white flex items-center gap-2">
                  <Sliders className="w-4 h-4 text-amber-400" />
                  Broadcast Time Simulator
                </h2>
                <p className="text-xs text-zinc-400 mt-1">
                  Verify your "set once and forget" schedule by checking what will broadcast at any
                  future date and time.
                </p>
              </div>

              <form onSubmit={handleSimulate} className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Date</label>
                    <input
                      type="date"
                      value={simDate}
                      onChange={(e) => setSimDate(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Time</label>
                    <input
                      type="time"
                      value={simTime}
                      onChange={(e) => setSimTime(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm cursor-pointer"
                >
                  Check Broadcast at This Time
                </button>
              </form>

              {simResult && (
                <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800 space-y-2">
                  {simResult.state.onAir ? (
                    <>
                      <div className="flex items-center gap-2 text-xs font-bold text-emerald-400 uppercase">
                        <CheckCircle2 className="w-4 h-4" />
                        On Air at {simDate} {simTime}
                      </div>
                      <div className="text-sm font-semibold text-white">
                        Playlist: {simResult.state.playlist.name}
                      </div>
                      <div className="text-xs text-zinc-300">
                        Track: <strong>{simResult.state.track.title}</strong> (
                        {simResult.state.track.artist})
                      </div>
                      <div className="text-xs text-zinc-400">
                        Mode:{' '}
                        {simResult.state.playlist.playMode === 'loop'
                          ? 'Play in a Loop'
                          : 'Play Once'}{' '}
                        • Offset {formatDurationMs(simResult.state.playback.trackOffsetMs)}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="text-xs font-bold text-zinc-400 uppercase">
                        Off Air / Standby at {simDate} {simTime}
                      </div>
                      <div className="text-xs text-zinc-500">
                        No playlist or 24/7 fallback is scheduled for this time.
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="lg:col-span-7 rounded-2xl bg-zinc-900/70 border border-zinc-800 p-6 space-y-4">
              <h2 className="text-lg font-bold text-white flex items-center gap-2">
                <Calendar className="w-4 h-4 text-amber-400" />
                Upcoming 7-Day Automated Schedule
              </h2>
              {upcoming.length === 0 ? (
                <p className="text-sm text-zinc-500">
                  No scheduled slots found in the next 7 days.
                </p>
              ) : (
                <div className="space-y-2.5 max-h-[460px] overflow-y-auto pr-1">
                  {upcoming.map((occ, idx) => (
                    <div
                      key={`${occ.scheduleId}-${occ.dateStr}-${idx}`}
                      className="p-3.5 rounded-xl bg-zinc-950 border border-zinc-800 flex flex-wrap items-center justify-between gap-3"
                    >
                      <div>
                        <div className="text-sm font-semibold text-white">
                          {occ.playlistName}
                        </div>
                        <div className="text-xs text-zinc-400">{describeSchedule(occ)}</div>
                      </div>
                      <span
                        className={`px-2.5 py-1 rounded-full text-xs font-medium ${
                          occ.playMode === 'loop'
                            ? 'bg-amber-500/10 text-amber-300'
                            : 'bg-sky-500/10 text-sky-300'
                        }`}
                      >
                        {occ.playMode === 'loop' ? 'Loop' : 'Play Once'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 4: STATION SETTINGS */}
        {activeTab === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <form
              onSubmit={handleSaveStation}
              className="rounded-2xl bg-zinc-900/70 border border-zinc-800 p-6 space-y-4"
            >
              <h2 className="text-lg font-bold text-white">Station Identity</h2>
              {stationNotice && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300">
                  {stationNotice}
                </div>
              )}
              <div>
                <label className="block text-xs text-zinc-400 mb-1">Station Name</label>
                <input
                  type="text"
                  value={station.station_name || ''}
                  onChange={(e) =>
                    setStation((s) => ({ ...s, station_name: e.target.value }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400 mb-1">Tagline</label>
                <input
                  type="text"
                  value={station.station_tagline || ''}
                  onChange={(e) =>
                    setStation((s) => ({ ...s, station_tagline: e.target.value }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400 mb-1">Genre / Format</label>
                <input
                  type="text"
                  value={station.station_genre || ''}
                  onChange={(e) =>
                    setStation((s) => ({ ...s, station_genre: e.target.value }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                />
              </div>
              <button
                type="submit"
                className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm cursor-pointer"
              >
                Save Station Details
              </button>
            </form>

            <form
              onSubmit={handleChangePassword}
              className="rounded-2xl bg-zinc-900/70 border border-zinc-800 p-6 space-y-4"
            >
              <h2 className="text-lg font-bold text-white">Admin Credentials</h2>
              {pwError && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300">
                  {pwError}
                </div>
              )}
              {pwNotice && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300">
                  {pwNotice}
                </div>
              )}
              <div>
                <label className="block text-xs text-zinc-400 mb-1">
                  New Username (optional, keep blank to keep "{admin.username}")
                </label>
                <input
                  type="text"
                  value={pwForm.newUsername}
                  onChange={(e) =>
                    setPwForm((f) => ({ ...f, newUsername: e.target.value }))
                  }
                  placeholder={admin.username}
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400 mb-1">Current Password *</label>
                <input
                  type="password"
                  value={pwForm.currentPassword}
                  onChange={(e) =>
                    setPwForm((f) => ({ ...f, currentPassword: e.target.value }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                  required
                />
              </div>
              <div>
                <label className="block text-xs text-zinc-400 mb-1">
                  New Password * (min 6 characters)
                </label>
                <input
                  type="password"
                  value={pwForm.newPassword}
                  onChange={(e) =>
                    setPwForm((f) => ({ ...f, newPassword: e.target.value }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                  required
                />
              </div>
              <button
                type="submit"
                className="px-5 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-white font-semibold text-sm cursor-pointer"
              >
                Update Admin Login
              </button>
            </form>
          </div>
        )}
      </main>

      {showEditor && (
        <PlaylistEditorModal
          playlist={editorPlaylist}
          allTracks={tracks}
          onClose={() => setShowEditor(false)}
          onTracksUploaded={() => loadAdminData()}
          onSaved={() => {
            setShowEditor(false);
            loadAdminData();
          }}
        />
      )}
    </div>
  );
}
