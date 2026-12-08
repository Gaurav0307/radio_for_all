export const DAY_NAMES_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const DAY_NAMES_FULL = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

export function formatDurationMs(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatClockTime(ms) {
  if (!ms) return '--:--';
  return new Date(ms).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatShortDateTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getTodayDateInputValue() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function getNowTimeInputValue() {
  const d = new Date();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function describeSchedule(sched) {
  const type = sched.schedule_type || sched.scheduleType;
  const start = sched.start_time || sched.startTime;
  const end = sched.end_time || sched.endTime;
  const timeRange = end ? `${start} – ${end}` : `From ${start} (until finished)`;

  if (type === 'date') {
    const date = sched.specific_date || sched.specificDate;
    return `${date} • ${timeRange}`;
  }
  if (type === 'daily') {
    return `Every day • ${timeRange}`;
  }
  if (type === 'weekly') {
    const days = sched.days_of_week || sched.daysOfWeek || [];
    const labels = [...days].sort((a, b) => a - b).map((d) => DAY_NAMES_SHORT[d]);
    return `${labels.join(', ') || 'No days'} • ${timeRange}`;
  }
  return timeRange;
}

export function probeAudioDurationSeconds(file) {
  return new Promise((resolve) => {
    try {
      const url = URL.createObjectURL(file);
      const audio = document.createElement('audio');
      audio.preload = 'metadata';
      const cleanup = (val) => {
        URL.revokeObjectURL(url);
        resolve(val);
      };
      audio.onloadedmetadata = () => {
        const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
        cleanup(dur);
      };
      audio.onerror = () => cleanup(0);
      setTimeout(() => cleanup(0), 4000);
      audio.src = url;
    } catch {
      resolve(0);
    }
  });
}

export async function probeAudioInfo(file) {
  const durationSec = await probeAudioDurationSeconds(file);
  let loudnessGain = 1;

  if (file && file.size > 0 && file.size <= 50 * 1024 * 1024) {
    let ctx = null;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        ctx = new AudioCtx();
        const arrayBuf = await file.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrayBuf);
        const channels = decoded.numberOfChannels;
        const len = decoded.length;
        if (channels > 0 && len > 0) {
          const step = Math.max(1, Math.floor(len / 120000));
          let sumSq = 0;
          let count = 0;
          let peak = 0;
          for (let c = 0; c < channels; c++) {
            const data = decoded.getChannelData(c);
            for (let i = 0; i < len; i += step) {
              const s = data[i];
              const abs = s < 0 ? -s : s;
              if (abs > peak) peak = abs;
              sumSq += s * s;
              count++;
            }
          }
          const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
          if (rms > 0.002) {
            const rawGain = 0.16 / rms;
            const peakCap = peak > 0 ? 0.89 / peak : 2.2;
            const clamped = Math.max(0.32, Math.min(2.2, Math.min(rawGain, peakCap)));
            loudnessGain = Math.round(clamped * 1000) / 1000;
          }
        }
      }
    } catch {
      loudnessGain = 1;
    } finally {
      if (ctx) ctx.close().catch(() => {});
    }
  }

  return { durationSec, loudnessGain };
}
