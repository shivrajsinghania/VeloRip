'use strict';

import {
  readJsonResponse,
  refreshUsage,
  saveSettingsServer,
  syncLibraryFromServer,
  updateUsageButtonUI,
} from './api.js';
import {
  enqueueItems,
  renderHistory,
  renderQueue,
  renderSettings,
} from './downloads.js';
import {
  clearLiveSearchTimer,
  handleSuggestKeydown,
  hideSuggestDropdown,
  looksLikeUrlInput,
  renderInspectResult,
  requestSuggestions,
  runInspect,
  runSearch,
  scheduleLiveSearch,
  stopHoverPreview,
} from './search.js';
import {
  PRESETS,
  actions,
  el,
  hydrateClientDb,
  persistSettingsLocal,
  state,
} from './state.js';
import {
  closePreviewModal,
  closeUsageModal,
  notify,
  openUsageModal,
  updateCounts,
} from './ui.js';

export function switchTab(tab) {
  stopHoverPreview();
  hideSuggestDropdown();
  state.tab = tab;
  const titles = {
    downloader: ['Downloader', 'YouTube & Dailymotion search, preview & offline library'],
    queue: ['Transfers', 'Active queue and completed local files'],
    history: ['History & Offline', 'Saved media playable offline without internet'],
    settings: ['Settings', 'Preview quality, data saver & search defaults'],
  };
  document.getElementById('section-title').textContent = titles[tab][0];
  document.getElementById('section-subtitle').textContent = titles[tab][1];

  for (const id of ['downloader', 'queue', 'history', 'settings']) {
    document.getElementById(`view-${id}`).classList.toggle('hidden', id !== tab);
  }
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
  });

  if (tab === 'queue') renderQueue();
  if (tab === 'history') renderHistory();
  if (tab === 'settings') renderSettings();
}

actions.switchTab = switchTab;
actions.runInspect = runInspect;
actions.runSearch = runSearch;
actions.enqueueItems = enqueueItems;
actions.renderInspectResult = renderInspectResult;
actions.renderQueue = renderQueue;
actions.renderHistory = renderHistory;
actions.renderSettings = renderSettings;
actions.refreshUsage = refreshUsage;

function updateBatchCounter() {
  const val = document.getElementById('batch-url-input').value;
  const tokens = val
    .split(/[\r\n\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const uniqueCount = new Set(tokens).size;
  const label = document.getElementById('batch-count-label');
  if (label) {
    label.textContent = `${uniqueCount} link${uniqueCount === 1 ? '' : 's'} detected · YouTube & Dailymotion supported`;
  }
}

function syncEnginePills() {
  const active = state.settings.searchEngine === 'dailymotion' ? 'dailymotion' : 'youtube';
  document.querySelectorAll('[data-engine]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-engine') === active);
  });
  const searchInput = document.getElementById('search-query-input');
  if (searchInput) {
    searchInput.placeholder = active === 'dailymotion'
      ? 'Search Dailymotion videos (episodes, shows, clips)...'
      : 'Search YouTube videos, music, channels...';
  }
}

async function init() {
  await hydrateClientDb();
  updateUsageButtonUI();

  if (state.settings.theme === 'light') {
    document.documentElement.classList.remove('dark');
  } else {
    document.documentElement.classList.add('dark');
  }

  const defSelect = document.getElementById('default-preset');
  for (const p of PRESETS) {
    defSelect.appendChild(el('option', { value: p.id, text: p.label, selected: p.id === state.defaultPresetId }));
  }
  defSelect.addEventListener('change', async (e) => {
    state.defaultPresetId = e.target.value;
    state.settings.defaultPresetId = e.target.value;
    persistSettingsLocal();
    await saveSettingsServer({ defaultPresetId: state.defaultPresetId });
  });

  const themeBtn = document.getElementById('theme-toggle');
  const syncThemeLabel = () => {
    const isDark = document.documentElement.classList.contains('dark');
    themeBtn.textContent = isDark ? 'Light' : 'Dark';
  };
  syncThemeLabel();
  themeBtn.addEventListener('click', async () => {
    const isDark = document.documentElement.classList.toggle('dark');
    state.settings.theme = isDark ? 'dark' : 'light';
    persistSettingsLocal();
    syncThemeLabel();
    await saveSettingsServer({ theme: state.settings.theme });
  });

  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });

  // Search engine switcher pills (YouTube | Dailymotion)
  syncEnginePills();
  document.querySelectorAll('[data-engine]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextEngine = btn.getAttribute('data-engine') === 'dailymotion' ? 'dailymotion' : 'youtube';
      if (state.settings.searchEngine === nextEngine) return;
      state.settings.searchEngine = nextEngine;
      persistSettingsLocal();
      syncEnginePills();
      saveSettingsServer({ searchEngine: nextEngine });

      const searchInput = document.getElementById('search-query-input');
      const singleInput = document.getElementById('single-url-input');
      if (state.inputMode === 'search' && searchInput.value.trim().length >= 2) {
        runSearch(searchInput.value.trim(), 12);
      } else if (state.inputMode === 'single' && singleInput.value.trim().length >= 2 && !looksLikeUrlInput(singleInput.value)) {
        requestSuggestions(singleInput.value);
      }
    });
  });

  const singleBtn = document.getElementById('mode-single-btn');
  const searchBtn = document.getElementById('mode-search-btn');
  const batchBtn = document.getElementById('mode-batch-btn');
  const singleRow = document.getElementById('single-input-row');
  const searchRow = document.getElementById('search-input-row');
  const batchRow = document.getElementById('batch-input-row');
  const singleInput = document.getElementById('single-url-input');
  const searchInput = document.getElementById('search-query-input');
  const batchInput = document.getElementById('batch-url-input');
  const inspectSubmitBtn = document.getElementById('inspect-submit-btn');
  const inputHint = document.getElementById('input-hint');

  const syncSingleSubmitLabel = () => {
    const val = singleInput.value.trim();
    inspectSubmitBtn.textContent = val && !looksLikeUrlInput(val) ? 'Search' : 'Inspect';
  };

  const setMode = (mode) => {
    state.inputMode = mode;
    singleBtn.classList.toggle('active', mode === 'single');
    searchBtn.classList.toggle('active', mode === 'search');
    batchBtn.classList.toggle('active', mode === 'batch');
    singleRow.classList.toggle('hidden', mode !== 'single');
    searchRow.classList.toggle('hidden', mode !== 'search');
    batchRow.classList.toggle('hidden', mode !== 'batch');

    if (inputHint) {
      if (mode === 'search') {
        inputHint.textContent = 'Fuzzy autocomplete + live results · YouTube & Dailymotion';
      } else if (mode === 'batch') {
        inputHint.textContent = 'Paste up to 50 YouTube or Dailymotion links (one per line)';
      } else {
        inputHint.textContent = 'URL or keywords · YouTube & Dailymotion supported';
      }
    }

    if (mode === 'batch') {
      hideSuggestDropdown();
      updateBatchCounter();
    }
    if (mode === 'single') syncSingleSubmitLabel();
  };

  singleBtn.addEventListener('click', () => {
    setMode('single');
    singleInput.focus();
  });
  searchBtn.addEventListener('click', () => {
    setMode('search');
    searchInput.focus();
  });
  batchBtn.addEventListener('click', () => {
    setMode('batch');
    batchInput.focus();
  });

  singleInput.addEventListener('input', () => {
    syncSingleSubmitLabel();
    const val = singleInput.value;
    if (val.trim().length >= 2 && !looksLikeUrlInput(val)) {
      requestSuggestions(val);
    } else {
      hideSuggestDropdown();
    }
  });
  singleInput.addEventListener('keydown', handleSuggestKeydown);
  singleInput.addEventListener('focus', () => {
    const val = singleInput.value;
    if (val.trim().length >= 2 && !looksLikeUrlInput(val)) requestSuggestions(val);
  });

  searchInput.addEventListener('input', () => {
    const val = searchInput.value;
    requestSuggestions(val);
    scheduleLiveSearch(val);
  });
  searchInput.addEventListener('keydown', handleSuggestKeydown);
  searchInput.addEventListener('focus', () => {
    if (searchInput.value.trim().length >= 2) requestSuggestions(searchInput.value);
  });

  document.addEventListener('click', (e) => {
    const formEl = document.getElementById('inspect-form');
    if (formEl && !formEl.contains(e.target)) {
      hideSuggestDropdown();
    }
  });

  singleInput.addEventListener('paste', (e) => {
    const pasted = (e.clipboardData && e.clipboardData.getData('text')) || '';
    if (pasted.trim().split(/\r?\n/).length > 1) {
      e.preventDefault();
      hideSuggestDropdown();
      setMode('batch');
      batchInput.value = pasted.trim();
      updateBatchCounter();
      batchInput.focus();
    } else {
      setTimeout(syncSingleSubmitLabel, 0);
    }
  });

  batchInput.addEventListener('input', updateBatchCounter);

  document.getElementById('paste-btn').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text.trim()) {
        if (text.trim().split(/\r?\n/).length > 1) {
          setMode('batch');
          batchInput.value = text.trim();
          updateBatchCounter();
        } else {
          singleInput.value = text.trim();
          syncSingleSubmitLabel();
        }
      }
    } catch {
      notify('Paste with Ctrl+V', 'Clipboard permission is managed by your browser.');
    }
  });

  document.getElementById('search-clear-btn').addEventListener('click', () => {
    searchInput.value = '';
    clearLiveSearchTimer();
    hideSuggestDropdown();
    stopHoverPreview();
    state.searchResult = null;
    if (!state.inspection) renderInspectResult();
    searchInput.focus();
  });

  document.getElementById('batch-clear-btn').addEventListener('click', () => {
    batchInput.value = '';
    updateBatchCounter();
  });

  document.getElementById('inspect-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.inputMode === 'batch') {
      runInspect(batchInput.value, false);
      return;
    }
    if (state.inputMode === 'search') {
      runSearch(searchInput.value, 12);
      return;
    }
    const raw = singleInput.value.trim();
    if (!raw || looksLikeUrlInput(raw)) {
      runInspect(raw, false);
    } else {
      searchInput.value = raw;
      setMode('search');
      runSearch(raw, 12);
    }
  });

  const modal = document.getElementById('preview-modal');
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closePreviewModal();
  });

  const usageBtn = document.getElementById('data-usage-btn');
  if (usageBtn) usageBtn.addEventListener('click', openUsageModal);

  const usageModal = document.getElementById('usage-modal');
  if (usageModal) {
    usageModal.addEventListener('click', (e) => {
      if (e.target === usageModal) closeUsageModal();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!modal.classList.contains('hidden')) closePreviewModal();
      else if (usageModal && !usageModal.classList.contains('hidden')) closeUsageModal();
    }
  });

  await syncLibraryFromServer();
  updateCounts();
  refreshUsage();

  setInterval(() => {
    const hasActive = state.jobs.some((j) => ['resolving', 'downloading', 'converting'].includes(j.status));
    const usageOpen = usageModal && !usageModal.classList.contains('hidden');
    if (hasActive || usageOpen) refreshUsage();
  }, 3000);

  fetch('/api/health')
    .then((r) => readJsonResponse(r))
    .then((info) => {
      const ytEl = document.getElementById('status-ytdlp');
      const ffEl = document.getElementById('status-ffmpeg');
      const badgeEl = document.getElementById('topbar-ffmpeg-badge');

      if (info.settings && typeof info.settings === 'object') {
        state.settings = { ...state.settings, ...info.settings };
        state.defaultPresetId = state.settings.defaultPresetId || state.defaultPresetId;
        state.maxConcurrent = Number(state.settings.maxConcurrent) || state.maxConcurrent;
        defSelect.value = state.defaultPresetId;
        syncEnginePills();
        persistSettingsLocal();
      }

      if (ytEl) {
        ytEl.textContent = info.ytDlpAvailable ? 'Ready' : 'Missing';
        ytEl.classList.add(info.ytDlpAvailable ? 'ok' : 'warn');
      }
      if (typeof info.ffmpegAvailable === 'boolean') {
        state.ffmpegAvailable = info.ffmpegAvailable;
        if (ffEl) {
          ffEl.textContent = info.ffmpegAvailable ? 'Ready' : 'Missing';
          ffEl.classList.add(info.ffmpegAvailable ? 'ok' : 'warn');
        }
        if (badgeEl) {
          badgeEl.textContent = info.ffmpegAvailable ? 'FFmpeg Active' : 'No FFmpeg · 360p / M4A Mode';
          badgeEl.classList.remove('hidden');
        }
        const noticeEl = document.getElementById('ffmpeg-notice');
        if (!info.ffmpegAvailable && noticeEl) {
          noticeEl.textContent =
            'FFmpeg is not installed on this PC: 360p MP4 and M4A audio work directly. For 480p–4K MP4 and MP3, run: python -m pip install imageio-ffmpeg';
          noticeEl.classList.remove('hidden');
        }
      }
    })
    .catch(() => {});
}

init();
