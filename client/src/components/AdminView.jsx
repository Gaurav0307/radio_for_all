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
  HeartHandshake,
  Megaphone,
  Image as ImageIcon,
  XCircle,
  QrCode,
  Eye,
  EyeOff,
  FolderOpen,
  Mic,
  Shuffle,
  Heart,
  Download,
  Volume2,
} from 'lucide-react';
import PlaylistEditorModal from './PlaylistEditorModal.jsx';
import VoiceRecorderModal from './VoiceRecorderModal.jsx';
import { ACCENT_THEMES } from '../utils/theme.js';
import {
  describeSchedule,
  formatBytes,
  formatDurationMs,
  getNowTimeInputValue,
  getTodayDateInputValue,
  probeAudioInfo,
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
    station_accent: 'amber',
    station_announcement: '',
    default_jingle_id: '',
    jingle_interval_tracks: '0',
    crossfade_seconds: '2',
    audio_limiter_enabled: '1',
    broadcast_mode: 'direct',
    icecast_stream_url: '',
    requests_enabled: '1',
    artworkUrl: null,
    donation_enabled: '0',
    donation_title: 'Support Our Station',
    donation_description: '',
    donation_link: '',
    donationQrUrl: null,
  });
  const [icecastRuntime, setIcecastRuntime] = useState(null);
  const [upcoming, setUpcoming] = useState([]);
  const [requests, setRequests] = useState([]);
  const [requestTrackMap, setRequestTrackMap] = useState({});
  const [requestError, setRequestError] = useState('');

  const [editorPlaylist, setEditorPlaylist] = useState(null);
  const [showEditor, setShowEditor] = useState(false);
  const [showVoiceRecorder, setShowVoiceRecorder] = useState(false);

  // Media library states
  const [trackSearch, setTrackSearch] = useState('');
  const [trackFilter, setTrackFilter] = useState('all');
  const [duplicateGroups, setDuplicateGroups] = useState([]);
  const [duplicateLogs, setDuplicateLogs] = useState([]);
  const [editingTrackId, setEditingTrackId] = useState(null);
  const [editTrackForm, setEditTrackForm] = useState({ title: '', artist: '', album: '' });
  const [previewTrackId, setPreviewTrackId] = useState(null);
  const previewAudioRef = useRef(null);
  const libraryUploadRef = useRef(null);
  const folderUploadRef = useRef(null);
  const jingleUploadRef = useRef(null);
  const artworkUploadRef = useRef(null);
  const donationQrUploadRef = useRef(null);
  const [libraryUploading, setLibraryUploading] = useState(false);
  const [libraryError, setLibraryError] = useState('');
  const [libraryNotice, setLibraryNotice] = useState('');
  const [artworkUploading, setArtworkUploading] = useState(false);
  const [donationQrUploading, setDonationQrUploading] = useState(false);

  // Simulator states
  const [simDate, setSimDate] = useState(getTodayDateInputValue());
  const [simTime, setSimTime] = useState(getNowTimeInputValue());
  const [simResult, setSimResult] = useState(null);

  // Settings & Password states
  const [stationNotice, setStationNotice] = useState('');
  const [stationError, setStationError] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);
  const [stationSaving, setStationSaving] = useState(false);
  const [pwSaving, setPwSaving] = useState(false);
  const [announcingId, setAnnouncingId] = useState(null);
  const [requestActionId, setRequestActionId] = useState(null);
  const [pwForm, setPwForm] = useState({
    currentPassword: '',
    newUsername: '',
    newPassword: '',
  });
  const [pwNotice, setPwNotice] = useState('');
  const [pwError, setPwError] = useState('');

  const loadAdminData = useCallback(async () => {
    try {
      const [plRes, trRes, stRes, liveRes, schRes, reqRes] = await Promise.all([
        fetch('/api/admin/playlists'),
        fetch('/api/admin/tracks'),
        fetch('/api/admin/station'),
        fetch('/api/radio/state'),
        fetch('/api/radio/schedule?days=7'),
        fetch('/api/admin/requests'),
      ]);

      if (plRes.ok) {
        const d = await plRes.json();
        setPlaylists(d.playlists || []);
        setConflicts(d.conflicts || []);
      }
      if (trRes.ok) {
        const d = await trRes.json();
        setTracks(d.tracks || []);
        setDuplicateGroups(d.duplicateGroups || []);
        setDuplicateLogs(d.duplicateLogs || []);
      }
      if (stRes.ok) {
        const d = await stRes.json();
        if (d.station) setStation(d.station);
        if (d.icecastRuntime) setIcecastRuntime(d.icecastRuntime);
      }
      if (liveRes.ok) {
        setLiveState(await liveRes.json());
      }
      if (schRes.ok) {
        const d = await schRes.json();
        setUpcoming(d.occurrences || []);
      }
      if (reqRes.ok) {
        const d = await reqRes.json();
        setRequests(d.requests || []);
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

  useEffect(() => {
    if (!admin || icecastRuntime?.state !== 'starting') return;
    const t = setTimeout(() => {
      fetch('/api/admin/station')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.icecastRuntime) setIcecastRuntime(d.icecastRuntime);
        })
        .catch(() => {});
    }, 1500);
    return () => clearTimeout(t);
  }, [admin, icecastRuntime?.state, icecastRuntime?.message]);

  const handleLogin = async (e) => {
    e.preventDefault();
    if (loginSubmitting) return;
    setLoginError('');
    setLoginSubmitting(true);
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
    } finally {
      setLoginSubmitting(false);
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

  const handleBulkLibraryUpload = async (fileList, asJingle = false) => {
    const audioExtRe = /\.(mp3|wav|ogg|m4a|aac|flac|opus|webm)$/i;
    const files = Array.from(fileList || [])
      .filter((f) => f.type?.startsWith('audio/') || audioExtRe.test(f.name))
      .sort((a, b) =>
        (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name)
      );
    if (files.length === 0) {
      if (fileList && fileList.length > 0) {
        setLibraryError('No supported audio files found in selection (MP3, WAV, OGG, M4A, AAC, FLAC, OPUS).');
      }
      if (folderUploadRef.current) folderUploadRef.current.value = '';
      if (libraryUploadRef.current) libraryUploadRef.current.value = '';
      if (jingleUploadRef.current) jingleUploadRef.current.value = '';
      return;
    }

    const maxBytes = 500 * 1024 * 1024;
    const oversized = files.find((f) => f.size > maxBytes);
    if (oversized) {
      setLibraryError(`"${oversized.name}" exceeds the 500 MB per-file upload limit.`);
      if (libraryUploadRef.current) libraryUploadRef.current.value = '';
      if (folderUploadRef.current) folderUploadRef.current.value = '';
      if (jingleUploadRef.current) jingleUploadRef.current.value = '';
      return;
    }

    setLibraryUploading(true);
    setLibraryError('');
    setLibraryNotice('');
    try {
      const durations = {};
      const loudnessGains = {};
      for (const f of files) {
        const info = await probeAudioInfo(f);
        if (info.durationSec > 0) durations[f.name] = info.durationSec;
        if (info.loudnessGain && info.loudnessGain !== 1) loudnessGains[f.name] = info.loudnessGain;
      }
      const fd = new FormData();
      fd.append('durations', JSON.stringify(durations));
      fd.append('loudnessGains', JSON.stringify(loudnessGains));
      if (asJingle) fd.append('isJingle', '1');
      for (const f of files) fd.append('files', f);
      const res = await fetch('/api/admin/tracks/upload', { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) {
        setLibraryError(data.error || 'Upload failed.');
        loadAdminData();
        return;
      }
      const added = data.tracks?.length || 0;
      const dups = data.duplicates || [];
      if (added > 0) {
        setLibraryNotice(`Uploaded ${added} new audio file(s).`);
        setTimeout(() => setLibraryNotice(''), 4000);
      }
      if (dups.length > 0) {
        const dupNames = dups.map((d) => `"${d.fileName}"`).join(', ');
        setLibraryError(`Duplicate song upload blocked: ${dupNames} already exists in library.`);
      }
      loadAdminData();
    } catch (err) {
      setLibraryError(err.message || 'Upload failed.');
    } finally {
      setLibraryUploading(false);
      if (libraryUploadRef.current) libraryUploadRef.current.value = '';
      if (folderUploadRef.current) folderUploadRef.current.value = '';
      if (jingleUploadRef.current) jingleUploadRef.current.value = '';
    }
  };

  const handleAnnounceTrack = async (track) => {
    if (announcingId === track.id) return;
    setLibraryError('');
    setLibraryNotice('');
    setAnnouncingId(track.id);
    try {
      const res = await fetch(`/api/admin/tracks/${track.id}/announce`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'next' }),
      });
      const data = await res.json();
      if (!res.ok) {
        setLibraryError(data.error || 'Could not queue announcement.');
        return;
      }
      setLibraryNotice(`"${track.title}" queued to air next right after the current track!`);
      loadAdminData();
      setTimeout(() => setLibraryNotice(''), 4000);
    } catch {
      setLibraryError('Failed to queue announcement.');
    } finally {
      setAnnouncingId(null);
    }
  };

  const handleToggleTrackJingle = async (track) => {
    await fetch(`/api/admin/tracks/${track.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_jingle: !track.is_jingle }),
    });
    loadAdminData();
  };

  const handleClearDuplicateLogs = async () => {
    await fetch('/api/admin/tracks/duplicates/logs', { method: 'DELETE' });
    loadAdminData();
  };

  const handleDismissDuplicateLog = async (logId) => {
    await fetch(`/api/admin/tracks/duplicates/logs/${logId}`, { method: 'DELETE' });
    loadAdminData();
  };

  const handleArtworkUpload = async (file) => {
    if (!file) return;
    setArtworkUploading(true);
    setStationNotice('');
    setStationError('');
    try {
      const fd = new FormData();
      fd.append('artwork', file);
      const res = await fetch('/api/admin/station/artwork', {
        method: 'POST',
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStationError(data.error || 'Failed to upload station artwork.');
        return;
      }
      if (data.station) {
        setStation((s) => ({ ...s, artworkUrl: data.station.artworkUrl, station_artwork: data.station.station_artwork }));
        setStationNotice('Station artwork updated.');
        setTimeout(() => setStationNotice(''), 3000);
      }
    } catch {
      setStationError('Network error uploading station artwork.');
    } finally {
      setArtworkUploading(false);
      if (artworkUploadRef.current) artworkUploadRef.current.value = '';
    }
  };

  const handleRemoveArtwork = async () => {
    setStationError('');
    const res = await fetch('/api/admin/station/artwork', { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setStationError(data.error || 'Failed to remove station artwork.');
      return;
    }
    if (data.station) {
      setStation((s) => ({ ...s, artworkUrl: null, station_artwork: '' }));
      setStationNotice('Station artwork removed.');
      setTimeout(() => setStationNotice(''), 3000);
    }
  };

  const handleDonationQrUpload = async (file) => {
    if (!file) return;
    setDonationQrUploading(true);
    setStationNotice('');
    setStationError('');
    try {
      const fd = new FormData();
      fd.append('qr', file);
      const res = await fetch('/api/admin/station/donation-qr', {
        method: 'POST',
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStationError(data.error || 'Failed to upload donation QR image.');
        return;
      }
      if (data.station) {
        setStation((s) => ({ ...s, donationQrUrl: data.station.donationQrUrl, donation_qr_image: data.station.donation_qr_image }));
        setStationNotice('Donation QR image uploaded.');
        setTimeout(() => setStationNotice(''), 3000);
      }
    } catch {
      setStationError('Network error uploading donation QR image.');
    } finally {
      setDonationQrUploading(false);
      if (donationQrUploadRef.current) donationQrUploadRef.current.value = '';
    }
  };

  const handleRemoveDonationQr = async () => {
    setStationError('');
    const res = await fetch('/api/admin/station/donation-qr', { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setStationError(data.error || 'Failed to remove donation QR image.');
      return;
    }
    if (data.station) {
      setStation((s) => ({ ...s, donationQrUrl: data.station.donationQrUrl, donation_qr_image: '' }));
      setStationNotice('Uploaded donation QR image removed.');
      setTimeout(() => setStationNotice(''), 3000);
    }
  };

  const handleToggleStationFlag = async (key, nextVal) => {
    const prevVal = station[key];
    const value = nextVal ? '1' : '0';
    setStationError('');
    setStation((s) => ({ ...s, [key]: value }));
    try {
      const res = await fetch('/api/admin/station', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [key]: value }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStation((s) => ({ ...s, [key]: prevVal }));
        setStationError(data.error || 'Failed to update setting.');
        return;
      }
      setStation((s) => ({ ...s, [key]: data.station?.[key] ?? value }));
      setStationNotice('Website visibility updated.');
      setTimeout(() => setStationNotice(''), 2500);
    } catch {
      setStation((s) => ({ ...s, [key]: prevVal }));
      setStationError('Failed to update setting.');
    }
  };

  const handleApproveRequest = async (reqItem, mode = 'next') => {
    if (requestActionId === reqItem.id) return;
    setRequestError('');
    setRequestActionId(reqItem.id);
    try {
      const chosenTrackId = requestTrackMap[reqItem.id] || reqItem.track_id;
      const res = await fetch(`/api/admin/requests/${reqItem.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ trackId: chosenTrackId, mode }),
      });
      const data = await res.json();
      if (!res.ok) {
        setRequestError(data.error || 'Could not approve request');
        return;
      }
      loadAdminData();
    } catch {
      setRequestError('Could not approve request');
    } finally {
      setRequestActionId(null);
    }
  };

  const handleDeclineRequest = async (reqId) => {
    await fetch(`/api/admin/requests/${reqId}/decline`, { method: 'POST' });
    loadAdminData();
  };

  const handleDeleteRequest = async (reqId) => {
    await fetch(`/api/admin/requests/${reqId}`, { method: 'DELETE' });
    loadAdminData();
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
    if (stationSaving) return;
    setStationNotice('');
    setStationError('');
    setStationSaving(true);
    try {
      const res = await fetch('/api/admin/station', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(station),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStationError(d.error || 'Failed to update station settings.');
        return;
      }
      if (d?.icecastRuntime) setIcecastRuntime(d.icecastRuntime);
      setStationNotice('Station details updated.');
      loadAdminData();
      setTimeout(() => setStationNotice(''), 3000);
    } catch {
      setStationError('Network error saving station settings.');
    } finally {
      setStationSaving(false);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    if (pwSaving) return;
    setPwError('');
    setPwNotice('');
    setPwSaving(true);
    try {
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
    } catch {
      setPwError('Network error updating credentials');
    } finally {
      setPwSaving(false);
    }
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
              disabled={loginSubmitting}
              className="w-full py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition cursor-pointer disabled:opacity-50"
            >
              {loginSubmitting ? 'Signing In...' : 'Sign In to Studio'}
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

  const matchedExistingIds = new Set(
    duplicateLogs.map((l) => l.existing_track_id).filter(Boolean)
  );

  const filteredTracks = tracks.filter((t) => {
    if (trackFilter === 'music' && t.is_jingle) return false;
    if (trackFilter === 'jingles' && !t.is_jingle) return false;
    if (trackFilter === 'duplicates' && !t.is_duplicate && !matchedExistingIds.has(t.id)) {
      return false;
    }
    if (!trackSearch.trim()) return true;
    const q = trackSearch.toLowerCase();
    return (
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      t.original_name.toLowerCase().includes(q)
    );
  });

  const duplicateCountTotal = duplicateGroups.length + duplicateLogs.length;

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
            { id: 'library', label: `Music & Jingles (${tracks.length})`, icon: Music },
            {
              id: 'requests',
              label: `Song Requests (${requests.filter((r) => r.status === 'pending').length})`,
              icon: HeartHandshake,
            },
            { id: 'simulator', label: 'Schedule Preview & Simulator', icon: Calendar },
            { id: 'settings', label: 'Branding & Settings', icon: Settings },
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

                        {Boolean(pl.shuffle) && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 font-medium">
                            <Shuffle className="w-3 h-3" />
                            Shuffle
                          </span>
                        )}

                        {Boolean(pl.is_fallback) && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-purple-500/10 border border-purple-500/30 text-purple-300 font-medium">
                            <Sparkles className="w-3 h-3" />
                            24/7 Fallback
                          </span>
                        )}

                        {(pl.intro_jingle_id || pl.jingle_every_n > 0) && (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800 text-purple-300">
                            <Megaphone className="w-3 h-3" />
                            {pl.intro_jingle_id ? 'Intro Jingle' : ''}
                            {pl.intro_jingle_id && pl.jingle_every_n > 0 ? ' + ' : ''}
                            {pl.jingle_every_n > 0 ? `ID every ${pl.jingle_every_n}` : ''}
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
                <h2 className="text-xl font-bold text-white">Station Music & Jingles Library</h2>
                <p className="text-sm text-zinc-400">
                  Upload local music files or jingles (up to 500 MB per file; duplicate songs are blocked).
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  ref={libraryUploadRef}
                  type="file"
                  accept="audio/*"
                  multiple
                  className="hidden"
                  onChange={(e) => handleBulkLibraryUpload(e.target.files, false)}
                />
                <input
                  ref={folderUploadRef}
                  type="file"
                  webkitdirectory=""
                  directory=""
                  multiple
                  className="hidden"
                  onChange={(e) => handleBulkLibraryUpload(e.target.files, false)}
                />
                <input
                  ref={jingleUploadRef}
                  type="file"
                  accept="audio/*"
                  multiple
                  className="hidden"
                  onChange={(e) => handleBulkLibraryUpload(e.target.files, true)}
                />
                <button
                  onClick={() => libraryUploadRef.current?.click()}
                  disabled={libraryUploading}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm transition cursor-pointer disabled:opacity-50"
                >
                  <Upload className="w-4 h-4" />
                  {libraryUploading ? 'Uploading...' : 'Upload Music Files'}
                </button>
                <button
                  onClick={() => folderUploadRef.current?.click()}
                  disabled={libraryUploading}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-zinc-100 font-semibold text-sm transition cursor-pointer disabled:opacity-50"
                >
                  <FolderOpen className="w-4 h-4 text-amber-400" />
                  Upload Folder
                </button>
                <button
                  onClick={() => jingleUploadRef.current?.click()}
                  disabled={libraryUploading}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-purple-500/15 hover:bg-purple-500/25 border border-purple-500/40 text-purple-300 font-semibold text-sm transition cursor-pointer disabled:opacity-50"
                >
                  <Megaphone className="w-4 h-4" />
                  Upload Jingle / Announcement
                </button>
                <button
                  onClick={() => setShowVoiceRecorder(true)}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 font-semibold text-sm transition cursor-pointer"
                >
                  <Mic className="w-4 h-4" />
                  Record Voice Announcement
                </button>
              </div>
            </div>

            {libraryError && (
              <div className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-300">
                {libraryError}
              </div>
            )}
            {libraryNotice && (
              <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/40 text-xs text-emerald-300">
                {libraryNotice}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 min-w-[240px] max-w-md">
                <Search className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={trackSearch}
                  onChange={(e) => setTrackSearch(e.target.value)}
                  placeholder="Search by title, artist, or filename..."
                  className="w-full pl-10 pr-4 py-2.5 rounded-xl bg-zinc-900 border border-zinc-800 text-sm text-white focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="flex flex-wrap items-center gap-1.5 bg-zinc-900 p-1 rounded-xl border border-zinc-800">
                {[
                  { id: 'all', label: `All (${tracks.length})` },
                  {
                    id: 'music',
                    label: `Music (${tracks.filter((t) => !t.is_jingle).length})`,
                  },
                  {
                    id: 'jingles',
                    label: `Jingles (${tracks.filter((t) => Boolean(t.is_jingle)).length})`,
                  },
                  {
                    id: 'duplicates',
                    label: `Duplicate Files (${duplicateCountTotal})`,
                  },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setTrackFilter(f.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer ${
                      trackFilter === f.id
                        ? f.id === 'duplicates'
                          ? 'bg-red-500/20 text-red-300 border border-red-500/40'
                          : 'bg-amber-500 text-zinc-950 font-semibold'
                        : 'text-zinc-400 hover:text-white'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Duplicate Files Panel */}
            {(duplicateLogs.length > 0 || duplicateGroups.length > 0 || trackFilter === 'duplicates') && (
              <div className="rounded-2xl bg-zinc-900/80 border border-amber-500/30 p-5 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-bold text-amber-300">
                    <AlertTriangle className="w-4 h-4 shrink-0" />
                    <span>Duplicate Files Monitor ({duplicateCountTotal})</span>
                  </div>
                  {duplicateLogs.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearDuplicateLogs}
                      className="px-3 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-300 cursor-pointer"
                    >
                      Clear Blocked Log
                    </button>
                  )}
                </div>

                {duplicateLogs.length === 0 && duplicateGroups.length === 0 ? (
                  <p className="text-xs text-zinc-400">
                    No duplicate files detected in your library or blocked upload history.
                  </p>
                ) : (
                  <div className="space-y-4">
                    {duplicateLogs.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                          Blocked Duplicate Upload Attempts ({duplicateLogs.length})
                        </div>
                        <div className="space-y-2 max-h-60 overflow-y-auto pr-1">
                          {duplicateLogs.map((log) => (
                            <div
                              key={log.id}
                              className="p-3 rounded-xl bg-zinc-950 border border-zinc-800 flex flex-wrap items-center justify-between gap-3"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-xs font-semibold text-red-300 truncate">
                                    {log.file_name}
                                  </span>
                                  <span className="text-[11px] text-zinc-500">
                                    ({formatBytes(log.size_bytes)})
                                  </span>
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-red-500/15 border border-red-500/30 text-red-300">
                                    Blocked Duplicate
                                  </span>
                                </div>
                                <div className="text-xs text-zinc-400">
                                  {log.reason} • Matches:{' '}
                                  <strong className="text-zinc-200">
                                    {log.current_existing_title || log.existing_title || log.title}
                                  </strong>
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                <span className="text-[11px] text-zinc-500">
                                  {new Date(log.created_at).toLocaleTimeString()}
                                </span>
                                {(log.current_existing_title || log.existing_title) && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setTrackFilter('all');
                                      setTrackSearch(log.current_existing_title || log.existing_title);
                                    }}
                                    className="px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[11px] text-amber-300 cursor-pointer"
                                  >
                                    Find Existing
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleDismissDuplicateLog(log.id)}
                                  className="p-1 rounded-lg text-zinc-500 hover:text-red-400 cursor-pointer"
                                  title="Dismiss"
                                >
                                  <XCircle className="w-4 h-4" />
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {duplicateGroups.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
                          Existing Duplicate Tracks Found in Library ({duplicateGroups.length} group(s))
                        </div>
                        <div className="space-y-2">
                          {duplicateGroups.map((grp) => (
                            <div
                              key={grp.key}
                              className="p-3 rounded-xl bg-zinc-950 border border-amber-500/30 space-y-2"
                            >
                              <div className="text-xs font-medium text-amber-300">
                                {grp.reason} ({grp.tracks.length} files)
                              </div>
                              <div className="divide-y divide-zinc-800/70">
                                {grp.tracks.map((gt) => (
                                  <div
                                    key={gt.id}
                                    className="py-1.5 flex items-center justify-between gap-3 text-xs"
                                  >
                                    <div className="min-w-0 truncate">
                                      <span className="text-zinc-200 font-medium">{gt.title}</span>
                                      <span className="text-zinc-500"> — {gt.original_name} ({formatBytes(gt.size_bytes)})</span>
                                    </div>
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteTrack(gt)}
                                      className="px-2 py-1 rounded bg-red-500/10 hover:bg-red-500/20 text-red-300 text-[11px] cursor-pointer shrink-0"
                                    >
                                      Delete Copy
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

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
                              <div className="flex items-center gap-2">
                                <span className="text-sm font-medium text-white truncate">
                                  {t.title}
                                </span>
                                {Boolean(t.is_jingle) && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-500/15 border border-purple-500/30 text-purple-300">
                                    Jingle / ID
                                  </span>
                                )}
                                {t.is_duplicate && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-red-500/15 border border-red-500/30 text-red-300">
                                    Duplicate Copy
                                  </span>
                                )}
                                {!t.is_duplicate && matchedExistingIds.has(t.id) && (
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 border border-amber-500/30 text-amber-300">
                                    Duplicate Upload Blocked
                                  </span>
                                )}
                              </div>
                              <div className="text-xs text-zinc-400 truncate">
                                {t.artist}
                                {t.album ? ` • ${t.album}` : ''} •{' '}
                                <span className="text-zinc-500">{t.original_name}</span>
                              </div>
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-3 text-xs text-zinc-400 shrink-0">
                          <span
                            className="hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800 text-zinc-400"
                            title="Broadcast plays"
                          >
                            <Play className="w-3 h-3 text-amber-400" />
                            {t.play_count || 0}
                          </span>
                          <span
                            className="hidden md:inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-zinc-950 border border-zinc-800 text-zinc-400"
                            title="Listener likes"
                          >
                            <Heart className="w-3 h-3 text-rose-400" />
                            {t.likes_count || 0}
                          </span>
                          <span className="font-mono-tech">
                            {formatDurationMs(t.duration_ms)}
                          </span>
                          <span className="hidden sm:inline text-zinc-500">
                            {formatBytes(t.size_bytes)}
                          </span>
                          {Boolean(t.is_jingle) && (
                            <button
                              onClick={() => handleAnnounceTrack(t)}
                              className="px-2 py-1 rounded-lg border bg-amber-500/15 border-amber-500/40 text-amber-300 hover:bg-amber-500/25 text-[11px] font-semibold transition cursor-pointer"
                              title="Queue to air right after the current playing track"
                            >
                              Air Next
                            </button>
                          )}
                          <button
                            onClick={() => handleToggleTrackJingle(t)}
                            className={`px-2 py-1 rounded-lg border text-[11px] transition cursor-pointer ${
                              t.is_jingle
                                ? 'bg-purple-500/15 border-purple-500/40 text-purple-300'
                                : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:text-zinc-200'
                            }`}
                            title="Mark or unmark as Station Jingle / Announcement"
                          >
                            {t.is_jingle ? 'Jingle' : 'Mark Jingle'}
                          </button>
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

        {/* TAB 2b: LISTENER SONG REQUESTS */}
        {activeTab === 'requests' && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h2 className="text-xl font-bold text-white">Listener Song Requests</h2>
                <p className="text-sm text-zinc-400">
                  Review song requests & dedications submitted by listeners and queue them into the live broadcast.
                </p>
              </div>
              <span className="text-xs text-zinc-400">
                {requests.filter((r) => r.status === 'pending').length} pending •{' '}
                {requests.filter((r) => r.status === 'queued').length} queued
              </span>
            </div>

            {requestError && (
              <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/40 text-xs text-red-300">
                {requestError}
              </div>
            )}

            {requests.length === 0 ? (
              <div className="rounded-3xl border border-dashed border-zinc-800 bg-zinc-900/40 p-12 text-center space-y-2">
                <HeartHandshake className="w-9 h-9 text-zinc-600 mx-auto" />
                <div className="text-base font-semibold text-zinc-200">No listener requests yet</div>
                <p className="text-xs text-zinc-400">
                  Listeners can request tracks directly from the public radio page.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {requests.map((r) => (
                  <div
                    key={r.id}
                    className="rounded-2xl bg-zinc-900/70 border border-zinc-800 p-4 flex flex-wrap items-center justify-between gap-4"
                  >
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-bold text-white break-words">
                          {r.requested_title}
                        </span>
                        {r.requested_artist && (
                          <span className="text-xs text-zinc-400">— {r.requested_artist}</span>
                        )}
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                            r.status === 'pending'
                              ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                              : r.status === 'queued'
                                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                : r.status === 'played'
                                  ? 'bg-zinc-800 text-zinc-400'
                                  : 'bg-red-500/15 text-red-300'
                          }`}
                        >
                          {r.status}
                        </span>
                      </div>
                      <div className="text-xs text-zinc-400">
                        Requested by <strong className="text-zinc-200">{r.listener_name}</strong>
                        {r.dedication_note ? ` • Dedication: "${r.dedication_note}"` : ''}
                      </div>
                      {r.status === 'queued' && r.play_at_ms && (
                        <div className="text-[11px] text-emerald-400 font-mono-tech">
                          Scheduled to air at {new Date(r.play_at_ms).toLocaleTimeString()}
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      {r.status === 'pending' && (
                        <>
                          {!r.track_id && (
                            <select
                              value={requestTrackMap[r.id] || ''}
                              onChange={(e) =>
                                setRequestTrackMap((m) => ({ ...m, [r.id]: e.target.value }))
                              }
                              className="px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-700 text-xs text-white max-w-[200px]"
                            >
                              <option value="">Match library track...</option>
                              {tracks
                                .filter((t) => !t.is_jingle)
                                .map((t) => (
                                  <option key={t.id} value={t.id}>
                                    {t.title} — {t.artist}
                                  </option>
                                ))}
                            </select>
                          )}
                          <button
                            onClick={() => handleApproveRequest(r, 'next')}
                            className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-xs cursor-pointer"
                          >
                            Queue Next
                          </button>
                          <button
                            onClick={() => handleApproveRequest(r, 'immediate')}
                            className="px-3 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-300 font-semibold text-xs cursor-pointer"
                          >
                            Play Now
                          </button>
                          <button
                            onClick={() => handleDeclineRequest(r.id)}
                            className="p-1.5 rounded-lg text-zinc-400 hover:text-red-400 hover:bg-red-500/10 cursor-pointer"
                            title="Decline request"
                          >
                            <XCircle className="w-4 h-4" />
                          </button>
                        </>
                      )}
                      <button
                        onClick={() => handleDeleteRequest(r.id)}
                        className="p-1.5 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-red-500/10 cursor-pointer"
                        title="Delete request"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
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

        {/* TAB 4: STATION SETTINGS & BRANDING */}
        {activeTab === 'settings' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
            <form
              onSubmit={handleSaveStation}
              className="rounded-2xl bg-zinc-900/70 border border-zinc-800 p-6 space-y-5"
            >
              <h2 className="text-lg font-bold text-white">Station Branding, Jingles & Broadcast</h2>
              {stationError && (
                <div className="p-3 rounded-xl bg-red-500/10 border border-red-500/30 text-xs text-red-300">
                  {stationError}
                </div>
              )}
              {stationNotice && (
                <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-300">
                  {stationNotice}
                </div>
              )}

              {/* Cover Artwork Upload */}
              <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800 flex flex-wrap items-center gap-4">
                <div className="w-16 h-16 rounded-xl bg-zinc-900 border border-zinc-800 overflow-hidden flex items-center justify-center shrink-0">
                  {station.artworkUrl ? (
                    <img
                      src={station.artworkUrl}
                      alt="Station Artwork"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <ImageIcon className="w-6 h-6 text-zinc-600" />
                  )}
                </div>
                <div className="flex-1 min-w-0 space-y-2">
                  <div className="text-xs font-semibold text-zinc-200">
                    Station Logo / Cover Artwork
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      ref={artworkUploadRef}
                      type="file"
                      accept="image/png,image/jpeg,image/webp,image/gif"
                      className="hidden"
                      onChange={(e) => handleArtworkUpload(e.target.files?.[0])}
                    />
                    <button
                      type="button"
                      disabled={artworkUploading}
                      onClick={() => artworkUploadRef.current?.click()}
                      className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-white font-medium cursor-pointer"
                    >
                      {artworkUploading ? 'Uploading...' : 'Upload Image'}
                    </button>
                    {station.artworkUrl && (
                      <button
                        type="button"
                        onClick={handleRemoveArtwork}
                        className="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 cursor-pointer"
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-zinc-400 mb-1">Station Name</label>
                  <input
                    type="text"
                    value={station.station_name || ''}
                    onChange={(e) =>
                      setStation((s) => ({ ...s, station_name: e.target.value }))
                    }
                    className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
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
                    className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-zinc-400 mb-1">Tagline</label>
                <input
                  type="text"
                  value={station.station_tagline || ''}
                  onChange={(e) =>
                    setStation((s) => ({ ...s, station_tagline: e.target.value }))
                  }
                  className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                />
              </div>

              <div>
                <label className="block text-xs text-zinc-400 mb-1.5">
                  Station Theme Color
                </label>
                <div className="flex flex-wrap gap-2">
                  {Object.values(ACCENT_THEMES).map((t) => {
                    const active = (station.station_accent || 'amber') === t.id;
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() =>
                          setStation((s) => ({ ...s, station_accent: t.id }))
                        }
                        className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border text-xs cursor-pointer transition ${
                          active
                            ? 'bg-zinc-800 border-white text-white font-semibold'
                            : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                        }`}
                      >
                        <span className={`w-3 h-3 rounded-full ${t.swatch}`} />
                        {t.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label className="block text-xs text-zinc-400 mb-1">
                  Live Listener Announcement Banner (Optional)
                </label>
                <input
                  type="text"
                  value={station.station_announcement || ''}
                  onChange={(e) =>
                    setStation((s) => ({ ...s, station_announcement: e.target.value }))
                  }
                  placeholder="e.g., Special Weekend Mix tonight at 8 PM!"
                  className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                />
              </div>

              <div className="pt-2 border-t border-zinc-800 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-zinc-400 mb-1">
                    Default Station ID / Jingle
                  </label>
                  <select
                    value={station.default_jingle_id || ''}
                    onChange={(e) =>
                      setStation((s) => ({ ...s, default_jingle_id: e.target.value }))
                    }
                    className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white"
                  >
                    <option value="">None</option>
                    {tracks.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.is_jingle ? '[Jingle] ' : ''}
                        {t.title}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-zinc-400 mb-1">
                    Auto-Play Jingle Every N Songs
                  </label>
                  <select
                    value={station.jingle_interval_tracks || '0'}
                    onChange={(e) =>
                      setStation((s) => ({ ...s, jingle_interval_tracks: e.target.value }))
                    }
                    className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white"
                  >
                    <option value="0">Disabled</option>
                    <option value="2">Every 2 songs</option>
                    <option value="3">Every 3 songs</option>
                    <option value="5">Every 5 songs</option>
                    <option value="8">Every 8 songs</option>
                  </select>
                </div>
              </div>

              {/* Audio Engine: Crossfade & Loudness Limiter */}
              <div className="pt-2 border-t border-zinc-800 space-y-3">
                <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400 flex items-center gap-2">
                  <Volume2 className="w-4 h-4 text-amber-400" />
                  Audio Transitions & Broadcast Limiter
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">
                      Track Crossfade Duration
                    </label>
                    <select
                      value={station.crossfade_seconds ?? '2'}
                      onChange={(e) =>
                        setStation((s) => ({ ...s, crossfade_seconds: e.target.value }))
                      }
                      className="w-full px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-xs text-white"
                    >
                      <option value="0">Off (Hard Cut)</option>
                      <option value="1">1 second</option>
                      <option value="2">2 seconds (Recommended)</option>
                      <option value="3">3 seconds</option>
                      <option value="5">5 seconds</option>
                    </select>
                  </div>
                  <div className="p-3 rounded-xl bg-zinc-950 border border-zinc-800 flex items-center justify-between gap-3">
                    <div>
                      <div className="text-xs font-medium text-white">Broadcast Loudness Limiter</div>
                      <div className="text-[11px] text-zinc-400">
                        Levels volume across loud & quiet tracks
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        handleToggleStationFlag(
                          'audio_limiter_enabled',
                          station.audio_limiter_enabled === '0'
                        )
                      }
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer shrink-0 ${
                        station.audio_limiter_enabled !== '0'
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                          : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                      }`}
                    >
                      {station.audio_limiter_enabled !== '0' ? 'Enabled' : 'Bypassed'}
                    </button>
                  </div>
                </div>

                {/* Broadcast Delivery Engine (Direct vs Icecast + Liquidsoap) */}
                <div className="pt-2 space-y-2.5">
                  <div className="text-xs font-medium text-zinc-300">Broadcast Delivery Mode</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setStation((s) => ({ ...s, broadcast_mode: 'direct' }))}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        (station.broadcast_mode || 'direct') !== 'icecast'
                          ? 'bg-amber-500/15 border-amber-500/60 text-white'
                          : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                      }`}
                    >
                      <div className="text-xs font-semibold">Direct Sync Engine (Default)</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">
                        Zero dependencies; browser mixes crossfades, LUFS trim & 3-band EQ.
                      </div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setStation((s) => ({ ...s, broadcast_mode: 'icecast' }))}
                      className={`p-3 rounded-xl border text-left transition cursor-pointer ${
                        station.broadcast_mode === 'icecast'
                          ? 'bg-sky-500/15 border-sky-500/60 text-white'
                          : 'bg-zinc-950 border-zinc-800 text-zinc-400 hover:border-zinc-700'
                      }`}
                    >
                      <div className="text-xs font-semibold">Icecast + Liquidsoap Stream</div>
                      <div className="text-[11px] text-zinc-400 mt-0.5">
                        Continuous FFmpeg-mastered live relay via <code className="text-zinc-300">/stream</code> + VLC support.
                      </div>
                    </button>
                  </div>

                  {station.broadcast_mode === 'icecast' && (
                    <div className="p-3.5 rounded-xl bg-zinc-950 border border-zinc-800 space-y-2.5">
                      {icecastRuntime && (
                        <div
                          className={`px-3 py-2 rounded-lg border text-[11px] flex items-center gap-2 ${
                            icecastRuntime.state === 'running'
                              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                              : icecastRuntime.state === 'starting'
                                ? 'bg-sky-500/10 border-sky-500/30 text-sky-300'
                                : icecastRuntime.state === 'external'
                                  ? 'bg-zinc-900 border-zinc-700 text-zinc-300'
                                  : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                          }`}
                        >
                          <span
                            className={`w-2 h-2 rounded-full shrink-0 ${
                              icecastRuntime.state === 'running'
                                ? 'bg-emerald-400 animate-pulse'
                                : icecastRuntime.state === 'starting'
                                  ? 'bg-sky-400 animate-pulse'
                                  : icecastRuntime.state === 'external'
                                    ? 'bg-zinc-400'
                                    : 'bg-rose-400'
                            }`}
                          />
                          <div className="min-w-0">
                            <div className="font-medium truncate">
                              {icecastRuntime.message || `Status: ${icecastRuntime.state}`}
                            </div>
                            {icecastRuntime.state === 'running' && (
                              <div className="text-[10px] opacity-80">
                                Mount: {icecastRuntime.streamUrl} &bull; Harbor DJ Port: {icecastRuntime.harborPort || 8005}
                              </div>
                            )}
                          </div>
                        </div>
                      )}
                      <label className="block text-xs text-zinc-400">
                        Icecast Upstream Mount URL (proxied through <code className="text-zinc-300">/stream</code>)
                      </label>
                      <input
                        type="text"
                        value={station.icecast_stream_url || ''}
                        onChange={(e) =>
                          setStation((s) => ({ ...s, icecast_stream_url: e.target.value }))
                        }
                        placeholder="Leave blank for automatic built-in Icecast2 + Liquidsoap"
                        className="w-full px-3 py-2 rounded-lg bg-zinc-900 border border-zinc-700 text-xs text-white"
                      />
                      <p className="text-[11px] text-zinc-500">
                        Leave blank to automatically start local Icecast2 + Liquidsoap + FFmpeg alongside the server (or enter a custom URL / use <code className="text-zinc-400">ICECAST_STREAM_URL</code>).
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* Website Sections Visibility */}
              <div className="pt-2 border-t border-zinc-800 space-y-3">
                <div className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                  Public Website Sections (Show / Hide)
                </div>

                <div className="p-3.5 rounded-xl bg-zinc-950 border border-zinc-800 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-sm font-medium text-white">Song Request Section</div>
                    <div className="text-xs text-zinc-400">
                      Show or hide the listener song request & dedication box on the radio page.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleToggleStationFlag(
                        'requests_enabled',
                        station.requests_enabled === '0'
                      )
                    }
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer shrink-0 ${
                      station.requests_enabled !== '0'
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                    }`}
                  >
                    {station.requests_enabled !== '0' ? (
                      <>
                        <Eye className="w-3.5 h-3.5" />
                        Shown
                      </>
                    ) : (
                      <>
                        <EyeOff className="w-3.5 h-3.5" />
                        Hidden
                      </>
                    )}
                  </button>
                </div>

                <div className="p-3.5 rounded-xl bg-zinc-950 border border-zinc-800 flex items-center justify-between gap-3">
                  <div>
                    <div className="text-sm font-medium text-white">Donation QR Section</div>
                    <div className="text-xs text-zinc-400">
                      Show or hide the listener donation & QR code section on the radio page.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      handleToggleStationFlag(
                        'donation_enabled',
                        station.donation_enabled !== '1'
                      )
                    }
                    className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer shrink-0 ${
                      station.donation_enabled === '1'
                        ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                    }`}
                  >
                    {station.donation_enabled === '1' ? (
                      <>
                        <Eye className="w-3.5 h-3.5" />
                        Shown
                      </>
                    ) : (
                      <>
                        <EyeOff className="w-3.5 h-3.5" />
                        Hidden
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Donation QR Code Settings */}
              <div className="pt-2 border-t border-zinc-800 space-y-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <QrCode className="w-4 h-4 text-amber-400" />
                  Donation QR Code Configuration
                </div>

                <div className="p-4 rounded-xl bg-zinc-950 border border-zinc-800 flex flex-wrap items-center gap-4">
                  <div className="w-20 h-20 rounded-xl bg-white border border-zinc-700 overflow-hidden flex items-center justify-center shrink-0 p-1">
                    {station.donationQrUrl ? (
                      <img
                        src={station.donationQrUrl}
                        alt="Donation QR Preview"
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <QrCode className="w-8 h-8 text-zinc-400" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0 space-y-2">
                    <div className="text-xs font-semibold text-zinc-200">
                      Upload Custom Donation QR Image (or enter a link below)
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        ref={donationQrUploadRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        className="hidden"
                        onChange={(e) => handleDonationQrUpload(e.target.files?.[0])}
                      />
                      <button
                        type="button"
                        disabled={donationQrUploading}
                        onClick={() => donationQrUploadRef.current?.click()}
                        className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs text-white font-medium cursor-pointer"
                      >
                        {donationQrUploading ? 'Uploading...' : 'Upload QR Image'}
                      </button>
                      {station.donation_qr_image && (
                        <button
                          type="button"
                          onClick={handleRemoveDonationQr}
                          className="px-3 py-1.5 rounded-lg bg-red-500/10 hover:bg-red-500/20 text-xs text-red-300 cursor-pointer"
                        >
                          Remove Uploaded QR
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-zinc-400 mb-1">
                    Donation Link / UPI URL (auto-generates a QR code if no QR image uploaded)
                  </label>
                  <input
                    type="text"
                    value={station.donation_link || ''}
                    onChange={(e) =>
                      setStation((s) => ({ ...s, donation_link: e.target.value }))
                    }
                    placeholder="https://buymeacoffee.com/yourstation or upi://pay?pa=..."
                    className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Donation Heading</label>
                    <input
                      type="text"
                      value={station.donation_title || ''}
                      onChange={(e) =>
                        setStation((s) => ({ ...s, donation_title: e.target.value }))
                      }
                      placeholder="Support Our Station"
                      className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-zinc-400 mb-1">Donation Message</label>
                    <input
                      type="text"
                      value={station.donation_description || ''}
                      onChange={(e) =>
                        setStation((s) => ({ ...s, donation_description: e.target.value }))
                      }
                      placeholder="Help keep our radio 24/7 & ad-free!"
                      className="w-full px-3.5 py-2 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white"
                    />
                  </div>
                </div>
              </div>

              <div>
                <button
                  type="submit"
                  disabled={stationSaving}
                  className="px-5 py-2.5 rounded-xl bg-amber-500 hover:bg-amber-400 text-zinc-950 font-semibold text-sm cursor-pointer disabled:opacity-50"
                >
                  {stationSaving ? 'Saving...' : 'Save Branding & Settings'}
                </button>
              </div>
            </form>

            <div className="space-y-6">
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

              {/* 1-Click Station Backup */}
              <div className="rounded-2xl bg-zinc-900/70 border border-zinc-800 p-6 space-y-4">
                <div className="space-y-1.5">
                  <h2 className="text-lg font-bold text-white flex items-center gap-2">
                    <Download className="w-5 h-5 text-amber-400 shrink-0" />
                    1-Click Station Backup
                  </h2>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    Download a portable ZIP archive with a consistent snapshot of your station database, playlists, schedules, and custom branding assets.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2 text-[11px] text-zinc-300">
                  <span className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800 font-mono-tech">
                    radio.db
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800 font-mono-tech">
                    station_export.json
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800 font-mono-tech">
                    branding/*
                  </span>
                </div>

                <div>
                  <a
                    href="/api/admin/backup"
                    download
                    className="inline-flex items-center justify-center gap-2 w-full sm:w-auto px-5 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 border border-zinc-700 text-white font-semibold text-sm transition cursor-pointer"
                  >
                    <Download className="w-4 h-4 text-amber-400" />
                    Download Station Backup (.zip)
                  </a>
                </div>
              </div>
            </div>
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

      {showVoiceRecorder && (
        <VoiceRecorderModal
          onClose={() => setShowVoiceRecorder(false)}
          onSaved={(savedTrack, airNext) => {
            setShowVoiceRecorder(false);
            setLibraryNotice(
              airNext
                ? `Voice announcement "${savedTrack?.title || 'Recording'}" saved and queued next on air!`
                : `Voice announcement "${savedTrack?.title || 'Recording'}" saved to Jingles library.`
            );
            loadAdminData();
            setTimeout(() => setLibraryNotice(''), 4000);
          }}
        />
      )}
    </div>
  );
}
