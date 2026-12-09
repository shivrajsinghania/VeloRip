'use strict';

import { readJsonResponse, refreshUsage, saveSettingsServer } from './api.js';
import {
  PRESETS,
  actions,
  el,
  formatBytes,
  formatDuration,
  formatExactSize,
  formatViews,
  persistSettingsLocal,
  saveSearchQuery,
  state,
} from './state.js';
import { createThumb, notify, openThumbnailPreview, openWatchPreview } from './ui.js';

let activeHoverPreview = null;
let suggestTimer = null;
let suggestRequestSeq = 0;

const suggestCache = new Map();
const searchCache = new Map();
const SEARCH_CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;

export function looksLikeUrlInput(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/[\r\n]/.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(trimmed)) {
    return true;
  }
  return false;
}

export function stopHoverPreview(onlyThumbWrap = null) {
  if (!activeHoverPreview) return;
  if (onlyThumbWrap && activeHoverPreview.thumbWrap !== onlyThumbWrap) return;

  const current = activeHoverPreview;
  activeHoverPreview = null;
  if (current.timer) clearTimeout(current.timer);
  if (current.abortController) current.abortController.abort();
  const hadStream = Boolean(current.videoEl);
  if (current.videoEl) {
    try {
      current.videoEl.pause();
      current.videoEl.removeAttribute('src');
      current.videoEl.load();
    } catch {}
    current.videoEl.remove();
  }
  if (current.badgeEl) current.badgeEl.remove();
  if (hadStream) refreshUsage();
}

export function startHoverPreview(video, thumbWrap) {
  if (!state.settings.autoPreviewOnHover) return;
  if (!video || !video.videoId || !thumbWrap) return;
  if (activeHoverPreview && activeHoverPreview.thumbWrap === thumbWrap) return;

  stopHoverPreview();

  const source = 'youtube';
  const prefQ = state.settings.previewQuality || '240p';

  const ctx = {
    videoId: video.videoId,
    thumbWrap,
    timer: null,
    abortController: null,
    videoEl: null,
    badgeEl: null,
  };
  activeHoverPreview = ctx;

  ctx.timer = setTimeout(async () => {
    if (activeHoverPreview !== ctx || !thumbWrap.isConnected) return;

    const badge = el('span', { className: 'thumb-preview-badge mono' }, [
      el('span', { className: 'mini-spinner', 'aria-hidden': 'true' }),
      el('span', { text: prefQ }),
    ]);
    ctx.badgeEl = badge;
    thumbWrap.appendChild(badge);

    const controller = new AbortController();
    ctx.abortController = controller;

    try {
      const res = await fetch(
        `/api/preview/${encodeURIComponent(source)}/${encodeURIComponent(video.videoId)}/info?mode=hover&q=${encodeURIComponent(prefQ)}`,
        { signal: controller.signal }
      );
      const data = await readJsonResponse(res);
      if (activeHoverPreview !== ctx || !thumbWrap.isConnected) return;
      if (!res.ok || !data.streamUrl) {
        stopHoverPreview(thumbWrap);
        return;
      }

      const vid = el('video', {
        className: 'thumb-preview-video',
        preload: 'metadata',
      });
      vid.muted = true;
      vid.defaultMuted = true;
      vid.playsInline = true;
      vid.loop = true;
      vid.autoplay = true;
      ctx.videoEl = vid;

      const markReady = () => {
        if (activeHoverPreview !== ctx) return;
        vid.classList.add('ready');
        badge.textContent = data.quality || prefQ;
      };

      vid.addEventListener('playing', markReady, { once: true });
      vid.addEventListener('canplay', () => {
        if (activeHoverPreview !== ctx) return;
        vid.play().catch(() => {});
      });
      vid.addEventListener('error', () => {
        stopHoverPreview(thumbWrap);
      });

      vid.src = data.streamUrl;
      thumbWrap.appendChild(vid);
      vid.play().catch(() => {});
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      stopHoverPreview(thumbWrap);
    }
  }, 350);
}

/* Fuzzy Matching & Autocomplete */
function fuzzyScore(query, candidate) {
  const q = query.trim().toLowerCase();
  const c = candidate.trim().toLowerCase();
  if (!q || !c) return 0;
  if (c === q) return 1000;
  if (c.startsWith(q)) return 900 - (c.length - q.length) * 0.1;

  const idx = c.indexOf(q);
  if (idx !== -1) {
    const wordStart = idx === 0 || /\s/.test(c[idx - 1]);
    return (wordStart ? 760 : 620) - idx * 0.5;
  }

  const qWords = q.split(/\s+/).filter(Boolean);
  const cWords = c.split(/\s+/).filter(Boolean);
  let wordHits = 0;
  for (const qw of qWords) {
    if (cWords.some((cw) => cw.includes(qw) || (qw.length >= 3 && cw.startsWith(qw.slice(0, 2))))) {
      wordHits++;
    }
  }

  let qi = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  let gaps = 0;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) {
      qi++;
      consecutive++;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      if (qi > 0) gaps++;
      consecutive = 0;
    }
  }
  if (qi === q.length) {
    return Math.max(120, 460 + maxConsecutive * 18 - gaps * 2 + wordHits * 40);
  }

  if (q.length >= 4) {
    for (const cw of cWords) {
      if (Math.abs(cw.length - q.length) <= 2 && cw.length >= 3) {
        let mismatches = 0;
        const minLen = Math.min(cw.length, q.length);
        for (let k = 0; k < minLen; k++) {
          if (cw[k] !== q[k]) mismatches++;
        }
        mismatches += Math.abs(cw.length - q.length);
        if (mismatches <= 2) return 320 - mismatches * 60 + wordHits * 30;
      }
    }
  }

  if (wordHits > 0 && wordHits === qWords.length) {
    return 350 + wordHits * 30;
  }
  return 0;
}

function getLocalFuzzySuggestions(query) {
  const pool = new Map();
  for (const q of state.searchHistory) {
    const key = q.toLowerCase();
    if (!pool.has(key)) pool.set(key, { text: q, source: 'Recent' });
  }
  if (state.searchResult && Array.isArray(state.searchResult.items)) {
    for (const item of state.searchResult.items) {
      if (item.title && !pool.has(item.title.toLowerCase())) {
        pool.set(item.title.toLowerCase(), { text: item.title, source: 'Fuzzy' });
      }
    }
  }
  for (const h of state.history) {
    if (h.title && !pool.has(h.title.toLowerCase())) {
      pool.set(h.title.toLowerCase(), { text: h.title, source: 'Library' });
    }
  }

  const scored = [];
  for (const entry of pool.values()) {
    const s = fuzzyScore(query, entry.text);
    if (s > 0) scored.push({ ...entry, score: s });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 6);
}

function buildHighlightedSuggestText(text, query) {
  const wrap = el('span', { className: 'suggest-text' });
  const q = query.trim().toLowerCase();
  const lower = text.toLowerCase();
  const idx = q ? lower.indexOf(q) : -1;
  if (idx !== -1) {
    if (idx > 0) wrap.appendChild(document.createTextNode(text.slice(0, idx)));
    wrap.appendChild(el('span', { className: 'suggest-match', text: text.slice(idx, idx + q.length) }));
    if (idx + q.length < text.length) wrap.appendChild(document.createTextNode(text.slice(idx + q.length)));
    return wrap;
  }

  const qChars = new Set(q.replace(/\s+/g, '').split(''));
  let buf = '';
  for (const ch of text) {
    if (qChars.has(ch.toLowerCase())) {
      if (buf) { wrap.appendChild(document.createTextNode(buf)); buf = ''; }
      wrap.appendChild(el('span', { className: 'suggest-match', text: ch }));
    } else {
      buf += ch;
    }
  }
  if (buf) wrap.appendChild(document.createTextNode(buf));
  return wrap;
}

export function cancelPendingSuggestions() {
  suggestRequestSeq++;
  if (suggestTimer) {
    clearTimeout(suggestTimer);
    suggestTimer = null;
  }
  if (state.suggestController) {
    state.suggestController.abort();
    state.suggestController = null;
  }
}

export function hideSuggestDropdown() {
  cancelPendingSuggestions();
  const menu = document.getElementById('suggest-dropdown');
  if (menu) {
    menu.classList.add('hidden');
    menu.textContent = '';
  }
  state.suggestions = [];
  state.suggestIndex = -1;
}

function selectSuggestion(text) {
  hideSuggestDropdown();
  const searchInput = document.getElementById('search-query-input');
  const singleInput = document.getElementById('single-url-input');
  if (searchInput) searchInput.value = text;
  if (state.inputMode === 'single' && singleInput) {
    singleInput.value = text;
    document.getElementById('mode-search-btn').click();
  }
  runSearch(text);
}

function renderSuggestDropdown(query, items) {
  const menu = document.getElementById('suggest-dropdown');
  if (!menu) return;
  menu.textContent = '';
  state.suggestions = items;
  state.suggestIndex = -1;

  if (!items || items.length === 0) {
    menu.classList.add('hidden');
    return;
  }

  items.forEach((item, idx) => {
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'suggest-item',
        role: 'option',
        onMousedown: (e) => {
          e.preventDefault();
          selectSuggestion(item.text);
        },
        onMouseenter: () => {
          state.suggestIndex = idx;
          menu.querySelectorAll('.suggest-item').forEach((n, i) => n.classList.toggle('active', i === idx));
        },
      },
      [
        buildHighlightedSuggestText(item.text, query),
        el('span', { className: 'suggest-tag mono', text: item.source }),
      ]
    );
    menu.appendChild(btn);
  });

  menu.classList.remove('hidden');
}

export function handleSuggestKeydown(e) {
  const menu = document.getElementById('suggest-dropdown');
  if (!menu || menu.classList.contains('hidden') || state.suggestions.length === 0) return;

  if (e.key === 'ArrowDown') {
    e.preventDefault();
    state.suggestIndex = (state.suggestIndex + 1) % state.suggestions.length;
    menu.querySelectorAll('.suggest-item').forEach((n, i) => n.classList.toggle('active', i === state.suggestIndex));
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    state.suggestIndex = state.suggestIndex <= 0 ? state.suggestions.length - 1 : state.suggestIndex - 1;
    menu.querySelectorAll('.suggest-item').forEach((n, i) => n.classList.toggle('active', i === state.suggestIndex));
  } else if (e.key === 'Escape') {
    e.preventDefault();
    hideSuggestDropdown();
  } else if (e.key === 'Enter') {
    if (state.suggestIndex >= 0 && state.suggestions[state.suggestIndex]) {
      e.preventDefault();
      selectSuggestion(state.suggestions[state.suggestIndex].text);
    } else {
      hideSuggestDropdown();
    }
  }
}

function mergeSuggestions(query, remoteList) {
  const merged = [];
  const seen = new Set();

  for (const local of getLocalFuzzySuggestions(query)) {
    const k = local.text.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      merged.push(local);
    }
  }
  for (const s of remoteList) {
    const k = String(s).toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      merged.push({ text: String(s), source: 'YouTube' });
    }
  }

  merged.sort((a, b) => {
    const sa = fuzzyScore(query, a.text) + (a.source === 'YouTube' ? 50 : 0);
    const sb = fuzzyScore(query, b.text) + (b.source === 'YouTube' ? 50 : 0);
    return sb - sa;
  });
  return merged.slice(0, 10);
}

export function requestSuggestions(rawQuery) {
  if (suggestTimer) clearTimeout(suggestTimer);
  const seq = ++suggestRequestSeq;
  const query = rawQuery.trim();
  if (!query || query.length < 2 || looksLikeUrlInput(query)) {
    if (state.suggestController) state.suggestController.abort();
    hideSuggestDropdown();
    return;
  }

  const localImmediate = getLocalFuzzySuggestions(query);
  if (localImmediate.length > 0) {
    renderSuggestDropdown(query, localImmediate);
  }

  // Only hit remote suggest API for 3+ chars; 2 chars stays 0-byte local fuzzy.
  if (query.length < 3) {
    if (state.suggestController) state.suggestController.abort();
    if (localImmediate.length === 0) hideSuggestDropdown();
    return;
  }

  const cacheKey = query.toLowerCase();
  if (suggestCache.has(cacheKey)) {
    if (seq === suggestRequestSeq) {
      renderSuggestDropdown(query, mergeSuggestions(query, suggestCache.get(cacheKey)));
    }
    return;
  }

  suggestTimer = setTimeout(async () => {
    if (seq !== suggestRequestSeq) return;
    if (state.suggestController) state.suggestController.abort();
    const controller = new AbortController();
    state.suggestController = controller;

    try {
      const res = await fetch(
        `/api/suggest?q=${encodeURIComponent(query)}`,
        { signal: controller.signal }
      );
      const data = await readJsonResponse(res);
      if (state.suggestController !== controller || seq !== suggestRequestSeq) return;

      const remoteList = Array.isArray(data.suggestions) ? data.suggestions : [];
      if (suggestCache.size >= 80) {
        const firstKey = suggestCache.keys().next().value;
        suggestCache.delete(firstKey);
      }
      suggestCache.set(cacheKey, remoteList);

      renderSuggestDropdown(query, mergeSuggestions(query, remoteList));
      refreshUsage();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    } finally {
      if (state.suggestController === controller) {
        state.suggestController = null;
      }
    }
  }, 300);
}

export async function runSearch(rawQuery, opts = {}) {
  const append = Boolean(opts.append);
  const pageSize = Math.max(4, Number(opts.limit || state.settings.searchPageSize || 6));
  const offset = append && state.searchResult ? (state.searchResult.items?.length || 0) : 0;

  stopHoverPreview();
  hideSuggestDropdown();

  const errEl = document.getElementById('inspect-error');
  const loadingEl = document.getElementById('inspect-loading');
  const loadingTextEl = document.getElementById('inspect-loading-text');
  errEl.classList.add('hidden');
  errEl.textContent = '';

  const trimmed = rawQuery.trim();
  if (!trimmed) {
    errEl.textContent = 'Enter something to search.';
    errEl.classList.remove('hidden');
    return;
  }

  if (!append) saveSearchQuery(trimmed);

  const thumbMode = state.settings.thumbnailMode || 'compact';
  const clientCacheKey = `${thumbMode}:${offset}:${pageSize}:${trimmed.toLowerCase()}`;
  const cachedEntry = searchCache.get(clientCacheKey);
  if (cachedEntry && (Date.now() - cachedEntry.ts) < SEARCH_CLIENT_CACHE_TTL_MS) {
    const data = cachedEntry.data;
    state.inspection = null;
    if (append && state.searchResult && state.searchResult.query === data.query) {
      appendSearchRows(data);
    } else {
      state.searchResult = { ...data, items: [...(data.items || [])] };
      renderInspectResult();
    }
    return;
  }

  if (state.inspectController) state.inspectController.abort();
  if (state.searchController) state.searchController.abort();
  const controller = new AbortController();
  state.searchController = controller;

  if (!append) {
    if (loadingTextEl) loadingTextEl.textContent = `Searching YouTube for "${trimmed}"...`;
    loadingEl.classList.remove('hidden');
  }
  try {
    const res = await fetch('/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: trimmed, limit: pageSize, offset }),
      signal: controller.signal,
    });
    const data = await readJsonResponse(res);
    if (!res.ok) throw new Error(data.error || 'Could not search YouTube.');

    if (searchCache.size >= 30) {
      const firstKey = searchCache.keys().next().value;
      searchCache.delete(firstKey);
    }
    searchCache.set(clientCacheKey, { ts: Date.now(), data });

    state.inspection = null;
    if (append && state.searchResult && state.searchResult.query === data.query) {
      appendSearchRows(data);
    } else {
      state.searchResult = { ...data, items: [...(data.items || [])] };
      renderInspectResult();
    }
    refreshUsage();
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    errEl.textContent = err.message || 'Unable to search YouTube.';
    errEl.classList.remove('hidden');
  } finally {
    if (state.searchController === controller) {
      state.searchController = null;
      loadingEl.classList.add('hidden');
    }
  }
}

export async function runInspect(rawText, preferPlaylist = false) {
  stopHoverPreview();
  hideSuggestDropdown();
  const errEl = document.getElementById('inspect-error');
  const loadingEl = document.getElementById('inspect-loading');
  const loadingTextEl = document.getElementById('inspect-loading-text');
  errEl.classList.add('hidden');
  errEl.textContent = '';

  const trimmed = rawText.trim();
  if (!trimmed) {
    errEl.textContent = 'Paste a valid YouTube link.';
    errEl.classList.remove('hidden');
    return;
  }

  if (state.searchController) state.searchController.abort();
  if (state.inspectController) state.inspectController.abort();
  const controller = new AbortController();
  state.inspectController = controller;

  if (loadingTextEl) loadingTextEl.textContent = 'Querying available streams and exact sizes...';
  loadingEl.classList.remove('hidden');
  try {
    const res = await fetch('/api/inspect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: trimmed, preferPlaylist }),
      signal: controller.signal,
    });
    const data = await readJsonResponse(res);
    if (!res.ok) throw new Error(data.error || 'Could not inspect this link.');

    state.inspection = data;
    state.stagingFilter = '';
    state.stagingVisibleCount = 15;
    const defPreset = PRESETS.find((p) => p.id === state.defaultPresetId) || PRESETS[2];

    if (data.kind === 'playlist' || data.kind === 'batch' || data.items.length > 1) {
      state.stagedItems = data.items.map((video) => ({
        video,
        selected: true,
        format: defPreset.format,
        quality: defPreset.quality,
      }));
      state.bulkPresetId = defPreset.id;
    } else {
      state.stagedItems = [];
      state.singleCategory = defPreset.format === 'mp4' ? 'video' : 'audio';
    }
    renderInspectResult();
    refreshUsage();
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    errEl.textContent = err.message || 'Unable to fetch media metadata.';
    errEl.classList.remove('hidden');
  } finally {
    if (state.inspectController === controller) {
      state.inspectController = null;
      loadingEl.classList.add('hidden');
    }
  }
}

function buildSearchRow(video, defPreset) {
  let selectedFormat = defPreset.format;
  let selectedQuality = defPreset.quality;

  const openFromSearch = () => {
    const queue = (state.searchResult && Array.isArray(state.searchResult.items)) ? state.searchResult.items : [video];
    const index = queue.findIndex((v) => v.videoId === video.videoId);
    openWatchPreview(video, { queue, index: Math.max(0, index) });
  };

  const thumbWrap = createThumb(
    video.thumbnail,
    video.title,
    video.duration,
    'thumb-md',
    openFromSearch,
    'Click to watch with audio & fullscreen'
  );

  const rowSelect = el('select', {
    className: 'select-input',
    onChange: (e) => {
      const preset = PRESETS.find((p) => p.id === e.target.value);
      if (preset) {
        selectedFormat = preset.format;
        selectedQuality = preset.quality;
      }
    },
  });
  const currentId = `${selectedFormat}-${selectedQuality}`;
  for (const p of PRESETS) {
    rowSelect.appendChild(el('option', { value: p.id, text: p.label, selected: p.id === currentId }));
  }

  const viewText = formatViews(video.viewCount);
  const metaParts = [video.channel];
  if (viewText) metaParts.push(viewText);
  if (video.duration > 0) metaParts.push(formatDuration(video.duration));

  return el(
    'div',
    {
      className: 'row-item search-item',
      onMouseenter: () => startHoverPreview(video, thumbWrap),
      onMouseleave: () => stopHoverPreview(thumbWrap),
    },
    [
      el('div', { className: 'row-left' }, [
        thumbWrap,
        el('div', { className: 'row-text' }, [
          el('div', {
            className: 'row-title search-title-link',
            title: video.title,
            onClick: () => runInspect(video.url, false),
          }, [
            el('span', {
              className: 'source-tag youtube mono',
              text: 'YT',
            }),
            document.createTextNode(video.title),
          ]),
          el('div', {
            className: 'muted-note mono',
            style: 'margin-top: 4px;',
            text: metaParts.join(' · '),
          }),
        ]),
      ]),
      el('div', { className: 'row-actions' }, [
        rowSelect,
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Watch',
          title: 'Watch and hear preview with fullscreen',
          onClick: openFromSearch,
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Inspect',
          onClick: () => runInspect(video.url, false),
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Queue',
          onClick: () => {
            actions.enqueueItems([{ ...video, format: selectedFormat, quality: selectedQuality }], false);
            notify('Added to queue', video.title);
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn-primary btn-sm',
          text: 'Download',
          onClick: () => actions.enqueueItems([{ ...video, format: selectedFormat, quality: selectedQuality }], true),
        }),
      ]),
    ]
  );
}

function appendSearchRows(pageData) {
  if (!state.searchResult) return;
  const newItems = Array.isArray(pageData.items) ? pageData.items : [];
  const existingIds = new Set((state.searchResult.items || []).map((v) => v.videoId));
  const uniqueNew = newItems.filter((v) => !existingIds.has(v.videoId));

  state.searchResult.items = [...(state.searchResult.items || []), ...uniqueNew];
  state.searchResult.hasMore = Boolean(pageData.hasMore);

  const list = document.getElementById('search-results-list');
  const countEl = document.getElementById('search-results-meta');
  const footerEl = document.getElementById('search-results-footer');
  const loadMoreBtn = document.getElementById('search-load-more-btn');
  const footerCountEl = document.getElementById('search-footer-count');

  if (!list) {
    renderInspectResult();
    return;
  }

  const defPreset = PRESETS.find((p) => p.id === state.defaultPresetId) || PRESETS[2];
  for (const video of uniqueNew) {
    list.appendChild(buildSearchRow(video, defPreset));
  }

  const total = state.searchResult.items.length;
  const thumbMode = state.settings.thumbnailMode || 'compact';
  const thumbLabel = thumbMode === 'off' ? 'Text-Only (0 B thumbs)' : thumbMode === 'compact' ? 'Compact thumbs' : 'HD thumbs';
  const hoverStatus = state.settings.autoPreviewOnHover
    ? `Hover: ${state.settings.previewQuality || '240p'}`
    : 'Hover off';

  if (countEl) {
    countEl.textContent = `${total} result${total === 1 ? '' : 's'} · ${thumbLabel} · ${hoverStatus}`;
  }
  if (footerCountEl) {
    footerCountEl.textContent = `Showing ${total} results`;
  }
  if (loadMoreBtn) {
    loadMoreBtn.disabled = false;
    loadMoreBtn.textContent = `Load ${state.settings.searchPageSize || 6} More`;
  }
  if (footerEl && !state.searchResult.hasMore) {
    footerEl.remove();
  }
}

function renderSearchResults(root) {
  const res = state.searchResult;
  if (!res) return;

  const panel = el('div', { className: 'panel-flush' });
  const items = Array.isArray(res.items) ? res.items : [];
  const thumbMode = state.settings.thumbnailMode || 'compact';
  const thumbLabel = thumbMode === 'off' ? 'Text-Only (0 B thumbs)' : thumbMode === 'compact' ? 'Compact thumbs' : 'HD thumbs';
  const thumbBtnText = thumbMode === 'off' ? 'Thumbs: Off' : thumbMode === 'compact' ? 'Thumbs: Compact' : 'Thumbs: HD';
  const hoverStatus = state.settings.autoPreviewOnHover
    ? `Hover: ${state.settings.previewQuality || '240p'}`
    : 'Hover off';

  panel.appendChild(
    el('div', { className: 'toolbar' }, [
      el('div', {}, [
        el('h3', { className: 'panel-title', text: `YouTube Search: ${res.query}` }),
        el('div', {
          id: 'search-results-meta',
          className: 'muted-note mono',
          text: `${items.length} result${items.length === 1 ? '' : 's'} · ${thumbLabel} · ${hoverStatus}`,
        }),
      ]),
      el('div', { className: 'toolbar-group' }, [
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: thumbBtnText,
          title: 'Cycle thumbnail data saver: Compact (320p) → Off (0 B) → HD (480p)',
          onClick: async () => {
            const order = ['compact', 'off', 'normal'];
            const next = order[(order.indexOf(thumbMode) + 1) % order.length];
            state.settings.thumbnailMode = next;
            persistSettingsLocal();
            await saveSettingsServer({ thumbnailMode: next });
            renderInspectResult();
            const label = next === 'off' ? 'Off (Text-Only · 0 B)' : next === 'compact' ? 'Compact 320p (Data Saver)' : 'Standard 480p';
            notify('Thumbnail mode', label);
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Settings',
          onClick: () => actions.switchTab('settings'),
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Clear',
          onClick: () => {
            stopHoverPreview();
            state.searchResult = null;
            renderInspectResult();
          },
        }),
      ]),
    ])
  );

  if (items.length === 0) {
    panel.appendChild(
      el('div', { className: 'empty-state' }, [
        el('h3', { className: 'panel-title', text: 'No matching YouTube videos' }),
        el('p', { className: 'panel-desc', text: `No results returned for "${res.query}". Try different keywords.` }),
      ])
    );
    root.appendChild(panel);
    return;
  }

  const defPreset = PRESETS.find((p) => p.id === state.defaultPresetId) || PRESETS[2];
  const list = el('div', { id: 'search-results-list', className: 'row-list' });

  for (const video of items) {
    list.appendChild(buildSearchRow(video, defPreset));
  }
  panel.appendChild(list);

  if (res.hasMore) {
    const pageSize = Number(state.settings.searchPageSize || 6);
    const loadMoreBtn = el('button', {
      id: 'search-load-more-btn',
      type: 'button',
      className: 'btn-outline btn-sm',
      text: `Load ${pageSize} More`,
      onClick: (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = 'Loading...';
        runSearch(res.query, { append: true });
      },
    });
    panel.appendChild(
      el('div', { id: 'search-results-footer', className: 'search-footer' }, [
        el('span', { id: 'search-footer-count', className: 'muted-note mono', text: `Showing ${items.length} results` }),
        loadMoreBtn,
      ])
    );
  }

  root.appendChild(panel);
}

export function renderInspectResult() {
  stopHoverPreview();
  const root = document.getElementById('inspect-result');
  const guide = document.getElementById('downloader-guide');
  root.textContent = '';

  if (!state.inspection) {
    if (state.searchResult) {
      guide.classList.add('hidden');
      renderSearchResults(root);
      return;
    }
    guide.classList.remove('hidden');
    return;
  }
  guide.classList.add('hidden');

  if (state.inspection.kind === 'video') {
    const video = state.inspection.items[0];
    const panel = el('div', { className: 'panel-flush' });

    const heroActions = [];
    if (state.searchResult) {
      heroActions.push(
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: '← Back to Results',
          onClick: () => {
            state.inspection = null;
            renderInspectResult();
          },
        })
      );
    }
    heroActions.push(
      el('button', {
        type: 'button',
        className: 'btn-primary btn-sm',
        text: 'Watch Preview',
        onClick: () => openWatchPreview(video),
      }),
      el('button', {
        type: 'button',
        className: 'btn-outline btn-sm',
        text: 'Thumbnail',
        onClick: () => openThumbnailPreview(video),
      })
    );
    if (state.inspection.playlistUrl) {
      heroActions.push(
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Load Full Playlist',
          onClick: () => runInspect(state.inspection.playlistUrl, true),
        })
      );
    }

    const hero = el('div', { className: 'video-hero' }, [
      createThumb(video.thumbnail, video.title, video.duration, 'thumb-lg', () => openWatchPreview(video), 'Click to watch preview'),
      el('div', { className: 'row-text' }, [
        el('h3', { className: 'panel-title' }, [
          el('span', { className: 'source-tag youtube mono', text: 'YouTube' }),
          document.createTextNode(video.title),
        ]),
        el('div', { className: 'meta-line mono' }, [
          el('span', { text: video.channel }),
          video.duration > 0 ? el('span', { text: `· ${formatDuration(video.duration)}` }) : null,
          video.maxHeight > 0 ? el('span', { text: `· Source max ${video.maxHeight}p` }) : null,
        ]),
        el('div', { className: 'toolbar-group', style: 'margin-top: 12px;' }, heroActions),
      ]),
    ]);
    panel.appendChild(hero);

    const toolbar = el('div', { className: 'toolbar' }, [
      el('div', { className: 'segmented' }, [
        el('button', {
          type: 'button',
          className: `seg-btn ${state.singleCategory === 'video' ? 'active' : ''}`,
          text: 'Video (MP4)',
          onClick: () => { state.singleCategory = 'video'; renderInspectResult(); },
        }),
        el('button', {
          type: 'button',
          className: `seg-btn ${state.singleCategory === 'audio' ? 'active' : ''}`,
          text: 'Audio (MP3 / M4A)',
          onClick: () => { state.singleCategory = 'audio'; renderInspectResult(); },
        }),
      ]),
      el('span', {
        className: 'muted-note mono',
        text: video.maxHeight > 0 ? `Detected streams up to ${video.maxHeight}p` : 'Select format',
      }),
    ]);
    panel.appendChild(toolbar);

    const list = el('div', { className: 'row-list' });
    const formats = video.formats.filter((f) => f.category === state.singleCategory);
    for (const fmt of formats) {
      let detailText = fmt.resolution && fmt.resolution !== 'Audio'
        ? `${fmt.detail} · ${fmt.resolution}`
        : fmt.detail;

      if (!state.ffmpegAvailable) {
        if (fmt.format === 'mp3') {
          detailText += ' · Requires FFmpeg';
        } else if (fmt.format === 'mp4' && !['360p', '240p'].includes(fmt.quality)) {
          detailText += ' · Saves 360p without FFmpeg';
        }
      }

      const sizeText = `${fmt.isExactSize ? '' : '~'}${formatBytes(fmt.estimatedBytes)}`;
      list.appendChild(
        el('div', { className: 'row-item' }, [
          el('div', { className: 'row-text' }, [
            el('div', { className: 'row-title', text: fmt.label }),
            el('div', { className: 'muted-note mono', text: detailText }),
          ]),
          el('div', { className: 'row-actions' }, [
            el('span', {
              className: 'muted-note mono size-col',
              title: fmt.isExactSize ? `Exact stream size: ${formatExactSize(fmt.estimatedBytes)}` : 'Estimated size',
              text: sizeText,
            }),
            el('button', {
              type: 'button',
              className: 'btn-outline btn-sm',
              text: 'Queue',
              onClick: () => {
                actions.enqueueItems([{ ...video, format: fmt.format, quality: fmt.quality }], false);
                notify('Added to queue', video.title);
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn-primary btn-sm',
              text: 'Download',
              onClick: () => actions.enqueueItems([{ ...video, format: fmt.format, quality: fmt.quality }], true),
            }),
          ]),
        ])
      );
    }
    panel.appendChild(list);
    root.appendChild(panel);
    return;
  }

  // Playlist or batch staging view
  const panel = el('div', { className: 'panel-flush' });
  const selectedCount = state.stagedItems.filter((i) => i.selected).length;

  const header = el('div', { className: 'toolbar' }, [
    el('div', {}, [
      el('h3', {
        className: 'panel-title',
        text: state.inspection.playlistTitle || 'Batch Media Staging',
      }),
      el('div', {
        className: 'muted-note mono',
        text: `${state.stagedItems.length} videos · ${selectedCount} selected`,
      }),
    ]),
    el('button', {
      type: 'button',
      className: 'btn-primary',
      disabled: selectedCount === 0,
      text: `Queue Selected (${selectedCount})`,
      onClick: () => {
        const chosen = state.stagedItems
          .filter((i) => i.selected)
          .map((i) => ({ ...i.video, format: i.format, quality: i.quality }));
        actions.enqueueItems(chosen, true);
      },
    }),
  ]);
  panel.appendChild(header);

  const filterInput = el('input', {
    type: 'text',
    className: 'text-input',
    style: 'max-width: 220px; padding: 6px 10px; font-size: 12px;',
    placeholder: 'Filter tracks...',
    value: state.stagingFilter,
    onInput: (e) => {
      state.stagingFilter = e.target.value;
      renderInspectResult();
    },
  });

  const bulkSelect = el('select', {
    className: 'select-input',
    onChange: (e) => { state.bulkPresetId = e.target.value; },
  });
  for (const p of PRESETS) {
    bulkSelect.appendChild(el('option', { value: p.id, text: p.label, selected: p.id === state.bulkPresetId }));
  }

  const allSelected = state.stagedItems.length > 0 && state.stagedItems.every((i) => i.selected);
  const controls = el('div', { className: 'toolbar' }, [
    el('div', { className: 'toolbar-group' }, [
      el('button', {
        type: 'button',
        className: 'btn-outline btn-sm',
        text: allSelected ? 'Deselect All' : 'Select All',
        onClick: () => {
          const target = !allSelected;
          state.stagedItems.forEach((i) => (i.selected = target));
          renderInspectResult();
        },
      }),
      filterInput,
    ]),
    el('div', { className: 'toolbar-group' }, [
      bulkSelect,
      el('button', {
        type: 'button',
        className: 'btn-outline btn-sm',
        text: 'Apply to Selected',
        onClick: () => {
          const preset = PRESETS.find((p) => p.id === state.bulkPresetId);
          if (!preset) return;
          state.stagedItems.forEach((i) => {
            if (i.selected) {
              i.format = preset.format;
              i.quality = preset.quality;
            }
          });
          renderInspectResult();
          notify('Preset applied', preset.label);
        },
      }),
    ]),
  ]);
  panel.appendChild(controls);

  const list = el('div', { className: 'row-list' });
  const q = state.stagingFilter.trim().toLowerCase();
  const filteredEntries = [];
  state.stagedItems.forEach((item, index) => {
    if (!q || item.video.title.toLowerCase().includes(q) || item.video.channel.toLowerCase().includes(q)) {
      filteredEntries.push({ item, index });
    }
  });

  const visibleLimit = Math.max(15, state.stagingVisibleCount || 15);
  const visibleEntries = filteredEntries.slice(0, visibleLimit);

  visibleEntries.forEach(({ item, index }) => {
    const cb = el('input', {
      type: 'checkbox',
      checked: item.selected,
      onChange: () => { item.selected = !item.selected; renderInspectResult(); },
    });

    const rowSelect = el('select', {
      className: 'select-input',
      onChange: (e) => {
        const preset = PRESETS.find((p) => p.id === e.target.value);
        if (preset) {
          item.format = preset.format;
          item.quality = preset.quality;
        }
      },
    });
    const currentId = `${item.format}-${item.quality}`;
    for (const p of PRESETS) {
      rowSelect.appendChild(el('option', { value: p.id, text: p.label, selected: p.id === currentId }));
    }

    const playlistQueue = filteredEntries.map((e) => e.item.video);
    const openFromPlaylist = () => {
      const qIdx = playlistQueue.findIndex((v) => v.videoId === item.video.videoId);
      openWatchPreview(item.video, { queue: playlistQueue, index: Math.max(0, qIdx) });
    };

    list.appendChild(
      el('div', { className: 'row-item' }, [
        el('div', { className: 'row-left' }, [
          cb,
          el('span', { className: 'muted-note mono', text: String(index + 1) }),
          createThumb(item.video.thumbnail, item.video.title, item.video.duration, 'thumb-sm', openFromPlaylist),
          el('div', { className: 'row-text' }, [
            el('div', { className: 'row-title', text: item.video.title }),
            el('div', { className: 'muted-note', text: item.video.channel }),
          ]),
        ]),
        el('div', { className: 'row-actions' }, [
          rowSelect,
          el('button', {
            type: 'button',
            className: 'btn-outline btn-sm',
            text: 'Watch',
            onClick: openFromPlaylist,
          }),
          el('button', {
            type: 'button',
            className: 'btn-outline btn-sm',
            text: 'Queue',
            onClick: () => {
              actions.enqueueItems([{ ...item.video, format: item.format, quality: item.quality }], false);
              notify('Added to queue', item.video.title);
            },
          }),
        ]),
      ])
    );
  });
  panel.appendChild(list);

  if (filteredEntries.length > visibleEntries.length) {
    const remaining = filteredEntries.length - visibleEntries.length;
    panel.appendChild(
      el('div', { className: 'search-footer' }, [
        el('span', {
          className: 'muted-note mono',
          text: `Showing ${visibleEntries.length} of ${filteredEntries.length} tracks`,
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: `Show ${Math.min(15, remaining)} More`,
          onClick: () => {
            state.stagingVisibleCount = visibleLimit + 15;
            renderInspectResult();
          },
        }),
      ])
    );
  }

  root.appendChild(panel);
}
