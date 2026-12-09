'use strict';

export const PRESETS = [
  { id: 'mp4-2160p', format: 'mp4', quality: '2160p', label: 'MP4 · 2160p 4K UHD', category: 'video' },
  { id: 'mp4-1440p', format: 'mp4', quality: '1440p', label: 'MP4 · 1440p 2K QHD', category: 'video' },
  { id: 'mp4-1080p', format: 'mp4', quality: '1080p', label: 'MP4 · 1080p Full HD', category: 'video' },
  { id: 'mp4-720p', format: 'mp4', quality: '720p', label: 'MP4 · 720p HD', category: 'video' },
  { id: 'mp4-480p', format: 'mp4', quality: '480p', label: 'MP4 · 480p SD', category: 'video' },
  { id: 'mp4-360p', format: 'mp4', quality: '360p', label: 'MP4 · 360p Compact', category: 'video' },
  { id: 'mp4-240p', format: 'mp4', quality: '240p', label: 'MP4 · 240p Data Saver', category: 'video' },
  { id: 'mp3-320k', format: 'mp3', quality: '320k', label: 'MP3 · 320 kbps', category: 'audio' },
  { id: 'mp3-192k', format: 'mp3', quality: '192k', label: 'MP3 · 192 kbps', category: 'audio' },
  { id: 'mp3-128k', format: 'mp3', quality: '128k', label: 'MP3 · 128 kbps', category: 'audio' },
  { id: 'm4a-192k', format: 'm4a', quality: '192k', label: 'M4A · 192 kbps AAC', category: 'audio' },
];

export const HISTORY_KEY = 'velorip-history-v1';
export const SEARCH_HISTORY_KEY = 'velorip-search-history-v1';
export const THEME_KEY = 'velorip-theme';
export const PRESET_KEY = 'velorip-default-preset-id';
export const CONCURRENCY_KEY = 'velorip-concurrency';
export const SETTINGS_KEY = 'velorip-settings-v1';
export const USAGE_BACKUP_KEY = 'velorip-usage-backup-v1';

const IDB_NAME = 'velorip-client-db';
const IDB_VERSION = 1;
const IDB_STORE = 'kv';

export const DEFAULT_SETTINGS = {
  previewQuality: '240p',
  autoPreviewOnHover: false,
  thumbnailMode: 'compact',
  searchPageSize: 6,
  defaultPresetId: localStorage.getItem(PRESET_KEY) || 'mp4-1080p',
  maxConcurrent: Number(localStorage.getItem(CONCURRENCY_KEY)) || 3,
  theme: localStorage.getItem(THEME_KEY) || 'dark',
};

function loadJsonLS(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export const state = {
  tab: 'downloader',
  inputMode: 'single',
  settings: { ...DEFAULT_SETTINGS, ...(loadJsonLS(SETTINGS_KEY, {}) || {}) },
  defaultPresetId: localStorage.getItem(PRESET_KEY) || 'mp4-1080p',
  maxConcurrent: Number(localStorage.getItem(CONCURRENCY_KEY)) || 3,
  inspection: null,
  searchResult: null,
  singleCategory: 'video',
  stagedItems: [],
  stagingFilter: '',
  stagingVisibleCount: 15,
  bulkPresetId: localStorage.getItem(PRESET_KEY) || 'mp4-1080p',
  jobs: [],
  history: Array.isArray(loadJsonLS(HISTORY_KEY, [])) ? loadJsonLS(HISTORY_KEY, []) : [],
  searchHistory: Array.isArray(loadJsonLS(SEARCH_HISTORY_KEY, [])) ? loadJsonLS(SEARCH_HISTORY_KEY, []) : [],
  historySearch: '',
  historyFilter: 'all',
  confirmClearHistory: false,
  confirmResetUsage: false,
  eventSources: new Map(),
  inspectController: null,
  searchController: null,
  suggestController: null,
  watchPreviewController: null,
  suggestions: [],
  suggestIndex: -1,
  usageSummary: loadJsonLS(USAGE_BACKUP_KEY, null),
  ffmpegAvailable: true,
};

state.defaultPresetId = state.settings.defaultPresetId || state.defaultPresetId;
state.maxConcurrent = Number(state.settings.maxConcurrent) || state.maxConcurrent;

export const actions = {
  switchTab: () => {},
  runInspect: () => {},
  runSearch: () => {},
  enqueueItems: () => {},
  renderInspectResult: () => {},
  renderQueue: () => {},
  renderHistory: () => {},
  renderSettings: () => {},
  refreshUsage: async () => {},
  openPlayerOnline: null,
  openPlayerOffline: null,
};

let _idbPromise = null;
function openClientDb() {
  if (_idbPromise) return _idbPromise;
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  _idbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return _idbPromise;
}

export async function idbGet(key) {
  const db = await openClientDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function idbPut(key, val) {
  const db = await openClientDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(val, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function hydrateClientDb() {
  const [savedSettings, savedHistory, savedSearch, savedUsage] = await Promise.all([
    idbGet('settings'),
    idbGet('history'),
    idbGet('searchHistory'),
    idbGet('usageSummary'),
  ]);

  if (savedSettings && typeof savedSettings === 'object') {
    state.settings = { ...DEFAULT_SETTINGS, ...savedSettings };
    state.defaultPresetId = state.settings.defaultPresetId || state.defaultPresetId;
    state.maxConcurrent = Number(state.settings.maxConcurrent) || state.maxConcurrent;
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings)); } catch {}
  }
  if (Array.isArray(savedHistory) && savedHistory.length > state.history.length) {
    state.history = savedHistory;
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(savedHistory.slice(0, 200))); } catch {}
  }
  if (Array.isArray(savedSearch) && savedSearch.length > state.searchHistory.length) {
    state.searchHistory = savedSearch;
    try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(savedSearch.slice(0, 80))); } catch {}
  }
  if (savedUsage && savedUsage.today && (!state.usageSummary || (savedUsage.allTime?.total || 0) > (state.usageSummary.allTime?.total || 0))) {
    state.usageSummary = savedUsage;
  }
}

export function saveHistory() {
  const sliced = state.history.slice(0, 200);
  try { localStorage.setItem(HISTORY_KEY, JSON.stringify(sliced)); } catch {}
  idbPut('history', sliced);
}

export function saveSearchQuery(q) {
  const clean = q.trim();
  if (!clean) return;
  const lower = clean.toLowerCase();
  state.searchHistory = [
    clean,
    ...state.searchHistory.filter((item) => item.toLowerCase() !== lower),
  ].slice(0, 80);
  try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(state.searchHistory)); } catch {}
  idbPut('searchHistory', state.searchHistory);
}

export function persistSettingsLocal() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
    localStorage.setItem(PRESET_KEY, state.settings.defaultPresetId);
    localStorage.setItem(CONCURRENCY_KEY, String(state.settings.maxConcurrent));
    localStorage.setItem(THEME_KEY, state.settings.theme);
  } catch {}
  idbPut('settings', state.settings);
}

export function saveUsageBackup(summary) {
  if (!summary) return;
  try { localStorage.setItem(USAGE_BACKUP_KEY, JSON.stringify(summary)); } catch {}
  idbPut('usageSummary', summary);
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (key === 'className') node.className = val;
    else if (key === 'text') node.textContent = val;
    else if (key.startsWith('on') && typeof val === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), val);
    } else if (val !== undefined && val !== null && val !== false) {
      node.setAttribute(key, String(val));
    }
  }
  for (const child of children) {
    if (child == null) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

export function formatDuration(sec) {
  if (!sec || sec <= 0) return '--:--';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
    : `${m}:${String(r).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatExactSize(bytes) {
  if (!bytes || bytes <= 0) return '—';
  return `${formatBytes(bytes)} (${Number(bytes).toLocaleString()} B)`;
}

export function formatQuality(fmt, q) {
  return fmt === 'mp4'
    ? `MP4 · ${q}`
    : `${fmt.toUpperCase()} · ${q.replace('k', ' kbps')}`;
}

export function formatViews(views) {
  const n = Number(views);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B views`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M views`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K views`;
  return `${n} views`;
}

export function formatDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return 'Just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function toTrackedThumbUrl(src) {
  if (!src || typeof src !== 'string') return '';
  try {
    const u = new URL(src);
    const h = u.hostname.toLowerCase();
    if (
      u.protocol === 'https:' &&
      (h === 'i.ytimg.com' || h === 'i9.ytimg.com' || h === 'yt3.ggpht.com')
    ) {
      return `/api/thumb?u=${encodeURIComponent(src)}`;
    }
  } catch {}
  return src;
}
