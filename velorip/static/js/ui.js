'use strict';

import { refreshUsage, resetUsageServer } from './api.js';
import {
  actions,
  el,
  formatBytes,
  formatDuration,
  formatExactSize,
  formatQuality,
  state,
  toTrackedThumbUrl,
} from './state.js';

export function notify(title, desc = '') {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const toast = el('div', { className: 'toast' }, [
    el('div', { className: 'toast-title', text: title }),
    desc ? el('div', { className: 'toast-desc', text: desc }) : null,
  ]);
  root.appendChild(toast);
  setTimeout(() => toast.remove(), 4000);
}

export function updateCounts() {
  const activeCount = state.jobs.filter((j) =>
    ['queued', 'resolving', 'downloading', 'converting'].includes(j.status)
  ).length;
  const qEl = document.getElementById('nav-queue-count');
  const hEl = document.getElementById('nav-history-count');
  if (qEl) qEl.textContent = activeCount > 0 ? String(activeCount) : state.jobs.length > 0 ? String(state.jobs.length) : '';
  if (hEl) hEl.textContent = state.history.length > 0 ? String(state.history.length) : '';
}

let _thumbObserver = null;
function getThumbObserver() {
  if (_thumbObserver || typeof IntersectionObserver === 'undefined') return _thumbObserver;
  _thumbObserver = new IntersectionObserver(
    (entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const img = entry.target;
        const lazySrc = img.dataset && img.dataset.src;
        if (lazySrc) {
          img.src = lazySrc;
          delete img.dataset.src;
          img.classList.remove('thumb-lazy');
        }
        observer.unobserve(img);
      }
    },
    { rootMargin: '80px 0px' }
  );
  return _thumbObserver;
}

export function createThumb(src, alt, duration, sizeClass, onClick = null, titleText = '') {
  const thumbMode = state.settings?.thumbnailMode || 'compact';
  const trackedSrc = toTrackedThumbUrl(src);

  const wrap = el('div', {
    className: `thumb-wrap ${sizeClass} ${onClick ? 'thumb-clickable' : ''}`,
    title: titleText || (onClick ? 'Click to preview' : ''),
  });

  const mountLazyImg = (targetUrl, eager = false) => {
    const img = el('img', { alt, referrerpolicy: 'no-referrer', loading: 'lazy' });
    img.addEventListener('error', () => img.remove());
    const observer = !eager ? getThumbObserver() : null;
    if (observer) {
      img.classList.add('thumb-lazy');
      img.dataset.src = targetUrl;
      wrap.prepend(img);
      observer.observe(img);
    } else {
      img.src = targetUrl;
      wrap.prepend(img);
    }
  };

  if (trackedSrc && thumbMode === 'off') {
    const placeholder = el('div', {
      className: 'thumb-placeholder mono',
      title: 'Data Saver: Click to load thumbnail',
      text: 'IMG',
    });
    wrap.appendChild(placeholder);
    wrap.addEventListener('click', (e) => {
      if (placeholder.isConnected) {
        e.stopPropagation();
        placeholder.remove();
        mountLazyImg(trackedSrc, true);
      } else if (onClick) {
        onClick(e);
      }
    });
  } else {
    if (trackedSrc) {
      mountLazyImg(trackedSrc, false);
    }
    if (onClick) {
      wrap.addEventListener('click', onClick);
    }
  }

  if (duration && duration > 0) {
    wrap.appendChild(el('span', { className: 'thumb-dur mono', text: formatDuration(duration) }));
  }
  return wrap;
}

export function requestElementFullscreen(target) {
  if (!target) return;
  try {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else if (target.requestFullscreen) {
      target.requestFullscreen().catch(() => {});
    }
  } catch {}
}

export function closePreviewModal() {
  if (state.watchPreviewController) {
    state.watchPreviewController.abort();
    state.watchPreviewController = null;
  }
  if (document.fullscreenElement) {
    try { document.exitFullscreen().catch(() => {}); } catch {}
  }
  const modal = document.getElementById('preview-modal');
  const body = document.getElementById('preview-body');
  body.querySelectorAll('video, audio').forEach((media) => {
    try {
      media.pause();
      media.removeAttribute('src');
      media.load();
    } catch {}
  });
  body.textContent = '';
  document.getElementById('preview-actions').textContent = '';
  modal.classList.add('hidden');
  refreshUsage();
}

export function openThumbnailPreview(video) {
  const modal = document.getElementById('preview-modal');
  const titleEl = document.getElementById('preview-title');
  const metaEl = document.getElementById('preview-meta');
  const actionsEl = document.getElementById('preview-actions');
  const bodyEl = document.getElementById('preview-body');

  titleEl.textContent = video.title;
  const maxLabel = video.maxHeight ? `Max ${video.maxHeight}p` : 'Thumbnail';
  metaEl.textContent = `${video.channel} · ${formatDuration(video.duration)} · ${maxLabel}`;
  actionsEl.textContent = '';
  bodyEl.textContent = '';

  const trackedOrig = toTrackedThumbUrl(video.thumbnailOriginal || video.thumbnail);
  const trackedFallback = toTrackedThumbUrl(video.thumbnail);
  const img = el('img', {
    src: trackedOrig,
    alt: video.title,
    className: 'preview-media',
    referrerpolicy: 'no-referrer',
  });
  const spec = el('div', { className: 'preview-spec-grid mono' });
  img.addEventListener('load', () => {
    if (img.naturalWidth && img.naturalHeight) {
      spec.textContent = `Thumbnail: ${img.naturalWidth}×${img.naturalHeight}px · ID: ${video.videoId}`;
    }
    refreshUsage();
  });
  img.addEventListener('error', () => {
    if (trackedFallback && img.src !== trackedFallback) {
      img.src = trackedFallback;
    }
  });

  actionsEl.appendChild(
    el('button', {
      type: 'button',
      className: 'btn-primary btn-sm',
      text: 'Watch Preview',
      onClick: () => {
        closePreviewModal();
        openWatchPreview(video);
      },
    })
  );
  actionsEl.appendChild(
    el('button', {
      type: 'button',
      className: 'btn-outline btn-sm',
      text: 'Fullscreen',
      onClick: () => requestElementFullscreen(img),
    })
  );
  actionsEl.appendChild(
    el('button', { type: 'button', className: 'btn-outline btn-sm', text: 'Close', onClick: closePreviewModal })
  );
  bodyEl.appendChild(img);
  bodyEl.appendChild(spec);
  modal.classList.remove('hidden');
}

export function openWatchPreview(video, opts = {}) {
  if (actions.openPlayerOnline) {
    actions.openPlayerOnline(video, opts);
  }
}

export function openMediaPreview(item, isOfflineLibrary = false, opts = {}) {
  if (actions.openPlayerOffline) {
    actions.openPlayerOffline(item, isOfflineLibrary, opts);
  }
}

/* Data Usage Modal */
export function closeUsageModal() {
  state.confirmResetUsage = false;
  document.getElementById('usage-modal').classList.add('hidden');
}

export function renderUsageModal() {
  const data = state.usageSummary;
  const subEl = document.getElementById('usage-modal-subtitle');
  const actionsEl = document.getElementById('usage-modal-actions');
  const bodyEl = document.getElementById('usage-modal-body');
  if (!actionsEl || !bodyEl) return;

  actionsEl.textContent = '';
  bodyEl.textContent = '';

  actionsEl.appendChild(
    el('button', {
      type: 'button',
      className: 'btn-outline btn-sm',
      text: 'Refresh',
      onClick: async () => { await refreshUsage(); renderUsageModal(); },
    })
  );
  if (state.confirmResetUsage) {
    actionsEl.appendChild(
      el('button', {
        type: 'button',
        className: 'btn-danger btn-sm',
        text: 'Confirm Reset',
        onClick: async () => {
          await resetUsageServer();
          state.confirmResetUsage = false;
          renderUsageModal();
        },
      })
    );
    actionsEl.appendChild(
      el('button', {
        type: 'button',
        className: 'btn-outline btn-sm',
        text: 'Cancel',
        onClick: () => { state.confirmResetUsage = false; renderUsageModal(); },
      })
    );
  } else {
    actionsEl.appendChild(
      el('button', {
        type: 'button',
        className: 'btn-danger btn-sm',
        text: 'Reset Stats',
        onClick: () => { state.confirmResetUsage = true; renderUsageModal(); },
      })
    );
  }
  actionsEl.appendChild(
    el('button', { type: 'button', className: 'btn-outline btn-sm', text: 'Close', onClick: closeUsageModal })
  );

  if (!data || !data.today) {
    bodyEl.appendChild(el('div', { className: 'muted-note', text: 'Loading persistent usage database...' }));
    return;
  }

  subEl.textContent = `Today (${data.todayKey}) & persistent SQLite history`;
  const todayTotal = data.today.total || 0;
  const olderTotal = data.olderTotal ? (data.olderTotal.total || 0) : 0;
  const allTotal = data.allTime ? (data.allTime.total || 0) : todayTotal;

  bodyEl.appendChild(
    el('div', { className: 'usage-summary-grid' }, [
      el('div', { className: 'usage-stat-card' }, [
        el('span', { className: 'usage-stat-label', text: 'Used Today' }),
        el('span', { className: 'usage-stat-val mono', text: todayTotal > 0 ? formatBytes(todayTotal) : '0 B' }),
        el('span', {
          className: 'muted-note mono',
          text: `↓ ${formatBytes(data.today.rx || 0)} · ↑ ${formatBytes(data.today.tx || 0)}`,
        }),
      ]),
      el('div', { className: 'usage-stat-card' }, [
        el('span', { className: 'usage-stat-label', text: 'Older Days' }),
        el('span', { className: 'usage-stat-val mono', text: olderTotal > 0 ? formatBytes(olderTotal) : '0 B' }),
        el('span', {
          className: 'muted-note mono',
          text: `${(data.olderDays || []).length} previous day${(data.olderDays || []).length === 1 ? '' : 's'}`,
        }),
      ]),
      el('div', { className: 'usage-stat-card' }, [
        el('span', { className: 'usage-stat-label', text: 'All-Time Total' }),
        el('span', { className: 'usage-stat-val mono', text: allTotal > 0 ? formatBytes(allTotal) : '0 B' }),
        el('span', {
          className: 'muted-note mono',
          text: `${data.allTime ? data.allTime.count : 0} total actions`,
        }),
      ]),
    ])
  );

  const catMeta = [
    { key: 'download', label: 'Downloading (Videos & Audio)' },
    { key: 'preview', label: 'Previews (Hover & Watch)' },
    { key: 'search', label: 'Searching (Suggestions & Results)' },
    { key: 'navigation', label: 'Navigating (Link Inspect & Thumbnails)' },
  ];

  const todayRows = catMeta.map((cat) => {
    const entry = (data.today.categories && data.today.categories[cat.key]) || { total: 0, count: 0 };
    const pct = todayTotal > 0 ? Math.round((entry.total / todayTotal) * 100) : 0;
    return el('div', { className: 'usage-cat-row' }, [
      el('div', { className: 'usage-cat-top' }, [
        el('span', { text: cat.label }),
        el('span', {
          className: 'mono',
          text: `${entry.total > 0 ? formatBytes(entry.total) : '0 B'} (${pct}%) · ${entry.count}x`,
        }),
      ]),
      el('div', { className: 'usage-bar-track' }, [
        el('div', { className: `usage-bar-fill ${cat.key}`, style: `width: ${pct}%` }),
      ]),
    ]);
  });

  bodyEl.appendChild(
    el('div', { className: 'usage-section' }, [
      el('div', { className: 'usage-section-head' }, [
        el('span', { text: 'Where Data Was Used Today' }),
        el('span', { className: 'muted-note mono', text: todayTotal > 0 ? formatExactSize(todayTotal) : '0 B' }),
      ]),
      el('div', {}, todayRows),
    ])
  );

  const olderDays = data.olderDays || [];
  const olderChildren = olderDays.length === 0
    ? [el('div', { className: 'usage-day-row muted-note', text: 'No older days recorded yet. Data persists across restarts automatically.' })]
    : olderDays.map((day) => {
        const c = day.categories || {};
        const breakdown = [
          `DL ${formatBytes((c.download && c.download.total) || 0)}`,
          `Prev ${formatBytes((c.preview && c.preview.total) || 0)}`,
          `Search ${formatBytes((c.search && c.search.total) || 0)}`,
          `Nav ${formatBytes((c.navigation && c.navigation.total) || 0)}`,
        ].join(' · ');
        return el('div', { className: 'usage-day-row' }, [
          el('span', { className: 'mono', style: 'font-weight: 600;', text: day.date }),
          el('span', { className: 'muted-note mono', text: breakdown }),
          el('span', { className: 'mono', style: 'font-weight: 600;', text: formatBytes(day.total || 0) }),
        ]);
      });

  bodyEl.appendChild(
    el('div', { className: 'usage-section' }, [
      el('div', { className: 'usage-section-head' }, [
        el('span', { text: 'Older Days History' }),
        el('span', { className: 'muted-note mono', text: `All-time: ${allTotal > 0 ? formatBytes(allTotal) : '0 B'}` }),
      ]),
      el('div', {}, olderChildren),
    ])
  );
}

export async function openUsageModal() {
  state.confirmResetUsage = false;
  document.getElementById('usage-modal').classList.remove('hidden');
  renderUsageModal();
  await refreshUsage();
  renderUsageModal();
}
