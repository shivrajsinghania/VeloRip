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
      onClick: () => openWatchPreview(video),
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

function wireSyncedAudio(vid, aud) {
  let syncing = false;
  vid.addEventListener('play', () => {
    if (Math.abs(aud.currentTime - vid.currentTime) > 0.25) {
      aud.currentTime = vid.currentTime;
    }
    aud.play().catch(() => {});
  });
  vid.addEventListener('pause', () => aud.pause());
  vid.addEventListener('seeking', () => {
    syncing = true;
    aud.currentTime = vid.currentTime;
    setTimeout(() => { syncing = false; }, 120);
  });
  vid.addEventListener('ratechange', () => {
    aud.playbackRate = vid.playbackRate;
  });
  vid.addEventListener('volumechange', () => {
    aud.muted = vid.muted;
    aud.volume = vid.volume;
  });
  vid.addEventListener('waiting', () => aud.pause());
  vid.addEventListener('playing', () => {
    if (Math.abs(aud.currentTime - vid.currentTime) > 0.25) {
      aud.currentTime = vid.currentTime;
    }
    if (!vid.paused) aud.play().catch(() => {});
  });
  vid.addEventListener('timeupdate', () => {
    if (syncing || vid.paused) return;
    if (Math.abs(aud.currentTime - vid.currentTime) > 0.35) {
      aud.currentTime = vid.currentTime;
    }
  });
  vid.addEventListener('ended', () => aud.pause());
}

export async function openWatchPreview(video) {
  if (state.watchPreviewController) {
    state.watchPreviewController.abort();
  }
  const controller = new AbortController();
  state.watchPreviewController = controller;

  const source = 'youtube';
  const prefQ = state.settings.previewQuality || '240p';

  const modal = document.getElementById('preview-modal');
  const titleEl = document.getElementById('preview-title');
  const metaEl = document.getElementById('preview-meta');
  const actionsEl = document.getElementById('preview-actions');
  const bodyEl = document.getElementById('preview-body');

  titleEl.textContent = video.title || 'Video Preview';
  metaEl.textContent = `${video.channel || source} · Loading ${prefQ} stream with audio...`;
  actionsEl.textContent = '';
  bodyEl.textContent = '';

  const fullscreenBtn = el('button', {
    type: 'button',
    className: 'btn-outline btn-sm hidden',
    text: 'Fullscreen',
  });

  actionsEl.appendChild(fullscreenBtn);
  actionsEl.appendChild(
    el('button', {
      type: 'button',
      className: 'btn-outline btn-sm',
      text: 'Inspect Formats',
      onClick: () => {
        closePreviewModal();
        actions.runInspect(video.url, false);
      },
    })
  );
  actionsEl.appendChild(
    el('button', { type: 'button', className: 'btn-outline btn-sm', text: 'Close', onClick: closePreviewModal })
  );

  bodyEl.appendChild(
    el('div', { className: 'loading-bar', style: 'padding: 28px 12px;' }, [
      el('span', { className: 'spinner', 'aria-hidden': 'true' }),
      el('span', { className: 'muted-note', text: `Loading ${prefQ} video + audio stream...` }),
    ])
  );
  modal.classList.remove('hidden');

  try {
    const res = await fetch(
      `/api/preview/${encodeURIComponent(source)}/${encodeURIComponent(video.videoId)}/info?mode=watch&q=${encodeURIComponent(prefQ)}`,
      { signal: controller.signal }
    );
    const data = await res.json();
    if (state.watchPreviewController !== controller) return;
    if (!res.ok || !data.streamUrl) {
      throw new Error(data.error || 'Preview stream is unavailable for this video.');
    }

    bodyEl.textContent = '';
    const vid = el('video', {
      src: data.streamUrl,
      controls: 'true',
      autoplay: 'true',
      playsinline: 'true',
      preload: 'metadata',
      poster: toTrackedThumbUrl(video.thumbnail) || undefined,
      className: 'preview-media',
    });
    vid.muted = false;

    fullscreenBtn.classList.remove('hidden');
    fullscreenBtn.onclick = () => requestElementFullscreen(vid);

    let aud = null;
    if (!data.hasMuxedAudio && data.audioUrl) {
      aud = el('audio', {
        src: data.audioUrl,
        preload: 'metadata',
      });
      aud.style.display = 'none';
      wireSyncedAudio(vid, aud);
      bodyEl.appendChild(aud);
    }

    const audioLabel = data.hasAudio
      ? (data.hasMuxedAudio ? 'Video + Audio' : 'Video + Synced Audio')
      : 'Video Only';
    const spec = el('div', {
      className: 'preview-spec-grid mono',
      text: `Quality: ${data.quality} · ${audioLabel} · Source: ${source}`,
    });
    metaEl.textContent = `${video.channel || source} · ${data.quality} · ${audioLabel}`;

    vid.addEventListener('loadedmetadata', () => {
      const dims = vid.videoWidth && vid.videoHeight ? `${vid.videoWidth}×${vid.videoHeight}` : data.quality;
      const dur = Number.isFinite(vid.duration) ? formatDuration(vid.duration) : formatDuration(video.duration);
      spec.textContent = `Resolution: ${dims} · Duration: ${dur} · ${audioLabel}`;
      refreshUsage();
    });
    vid.addEventListener('error', () => {
      spec.textContent = 'Could not play preview stream in browser.';
    });

    bodyEl.appendChild(vid);
    bodyEl.appendChild(spec);
    vid.play().catch(() => {});
    if (aud) aud.play().catch(() => {});
    refreshUsage();
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    bodyEl.textContent = '';
    bodyEl.appendChild(
      el('div', { className: 'alert-error', text: err.message || 'Unable to load video preview.' })
    );
  } finally {
    if (state.watchPreviewController === controller) {
      state.watchPreviewController = null;
    }
  }
}

export function openMediaPreview(item, isOfflineLibrary = false) {
  const modal = document.getElementById('preview-modal');
  const titleEl = document.getElementById('preview-title');
  const metaEl = document.getElementById('preview-meta');
  const actionsEl = document.getElementById('preview-actions');
  const bodyEl = document.getElementById('preview-body');

  const id = isOfflineLibrary ? item.id : item.serverId;
  const basePath = isOfflineLibrary
    ? `/api/library/${encodeURIComponent(id)}/file`
    : `/api/downloads/${encodeURIComponent(id)}/file`;

  titleEl.textContent = item.fileName || item.title;
  metaEl.textContent = `${formatQuality(item.format, item.quality)} · Exact Size: ${formatExactSize(item.fileSizeBytes)} · Offline Local File`;
  actionsEl.textContent = '';
  bodyEl.textContent = '';

  const inlineUrl = `${basePath}?inline=1`;
  const spec = el('div', {
    className: 'preview-spec-grid mono',
    text: `Exact File Size: ${formatExactSize(item.fileSizeBytes)} · Zero internet used`,
  });

  if (item.format === 'mp4') {
    const vid = el('video', {
      src: inlineUrl,
      controls: 'true',
      autoplay: 'true',
      playsinline: 'true',
      preload: 'metadata',
      className: 'preview-media',
    });
    actionsEl.appendChild(
      el('button', {
        type: 'button',
        className: 'btn-outline btn-sm',
        text: 'Fullscreen',
        onClick: () => requestElementFullscreen(vid),
      })
    );
    vid.addEventListener('loadedmetadata', () => {
      const dims = vid.videoWidth && vid.videoHeight ? `${vid.videoWidth}×${vid.videoHeight}` : 'Video';
      const dur = Number.isFinite(vid.duration) ? formatDuration(vid.duration) : formatDuration(item.duration);
      spec.textContent = `Resolution: ${dims} · Duration: ${dur} · Exact Size: ${formatExactSize(item.fileSizeBytes)} · Offline`;
    });
    bodyEl.appendChild(vid);
  } else {
    if (item.thumbnail) {
      const art = el('img', {
        src: toTrackedThumbUrl(item.thumbnail),
        alt: item.title,
        className: 'preview-media',
        style: 'max-height: 220px;',
        referrerpolicy: 'no-referrer',
      });
      bodyEl.appendChild(art);
    }
    const aud = el('audio', {
      src: inlineUrl,
      controls: 'true',
      autoplay: 'true',
      preload: 'metadata',
      className: 'preview-audio',
    });
    aud.addEventListener('loadedmetadata', () => {
      const dur = Number.isFinite(aud.duration) ? formatDuration(aud.duration) : formatDuration(item.duration);
      spec.textContent = `Audio Duration: ${dur} · Exact Size: ${formatExactSize(item.fileSizeBytes)} · Offline`;
    });
    bodyEl.appendChild(aud);
  }

  actionsEl.appendChild(
    el('button', {
      type: 'button',
      className: 'btn-primary btn-sm',
      text: 'Save File',
      onClick: () => {
        const a = document.createElement('a');
        a.href = basePath;
        if (item.fileName) a.download = item.fileName;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        setTimeout(() => a.remove(), 1000);
      },
    })
  );
  actionsEl.appendChild(
    el('button', { type: 'button', className: 'btn-outline btn-sm', text: 'Close', onClick: closePreviewModal })
  );

  bodyEl.appendChild(spec);
  modal.classList.remove('hidden');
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
