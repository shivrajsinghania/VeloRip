'use strict';

import {
  clearLibraryServer,
  deleteLibraryItemServer,
  readJsonResponse,
  refreshUsage,
  saveSettingsServer,
} from './api.js';
import {
  PRESETS,
  actions,
  el,
  formatBytes,
  formatDate,
  formatExactSize,
  formatQuality,
  persistSettingsLocal,
  saveHistory,
  state,
} from './state.js';
import { createThumb, notify, openMediaPreview, updateCounts } from './ui.js';

export async function triggerFileDownload(serverId, fileName, isLibrary = false) {
  if (window.pywebview?.api?.save_file_as) {
    const res = await window.pywebview.api.save_file_as(serverId, fileName || '', Boolean(isLibrary));
    if (res?.ok) {
      notify('File exported', res.path);
    } else if (res && !res.canceled && res.error) {
      notify('Save failed', res.error);
    }
    return;
  }
  const a = document.createElement('a');
  a.href = isLibrary
    ? `/api/library/${encodeURIComponent(serverId)}/file`
    : `/api/downloads/${encodeURIComponent(serverId)}/file`;
  if (fileName) a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 1000);
}

export function enqueueItems(items, goToQueue = true) {
  const now = new Date().toISOString();
  const newJobs = items.map((item, idx) => ({
    clientId: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
    serverId: null,
    source: item.source || 'youtube',
    videoId: item.videoId,
    url: item.url,
    title: item.title,
    channel: item.channel,
    thumbnail: item.thumbnail,
    duration: item.duration || 0,
    format: item.format,
    quality: item.quality,
    status: 'queued',
    progress: 0,
    speedText: 'Queued',
    etaText: '',
    totalSizeText: '',
    streamPhase: '',
    fileSizeBytes: null,
    fileName: null,
    errorMessage: null,
    createdAt: now,
  }));

  state.jobs = [...newJobs, ...state.jobs];
  updateCounts();
  scheduleQueue();
  if (goToQueue) actions.switchTab('queue');
  else if (state.tab === 'queue') renderQueue();
}

export function scheduleQueue() {
  const running = state.jobs.filter((j) =>
    ['resolving', 'downloading', 'converting'].includes(j.status)
  ).length;
  const slots = state.maxConcurrent - running;
  if (slots <= 0) return;

  const next = state.jobs.filter((j) => j.status === 'queued').slice(0, slots);
  for (const job of next) {
    startJob(job);
  }
}

async function startJob(job) {
  job.status = 'resolving';
  job.progress = 1;
  job.speedText = 'Starting';
  job.errorMessage = null;
  renderQueue();
  updateCounts();

  try {
    const res = await fetch('/api/downloads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: job.url,
        title: job.title,
        channel: job.channel,
        thumbnail: job.thumbnail,
        duration: job.duration,
        format: job.format,
        quality: job.quality,
      }),
    });
    const data = await readJsonResponse(res);
    if (!res.ok || !data.id) {
      throw new Error(data.error || 'Unable to start download.');
    }

    job.serverId = data.id;
    const es = new EventSource(`/api/downloads/${encodeURIComponent(data.id)}/events`);
    state.eventSources.set(job.clientId, es);

    es.onmessage = (event) => {
      const payload = JSON.parse(event.data);
      if (payload.status === 'ready') {
        es.close();
        state.eventSources.delete(job.clientId);
        job.status = 'saved';
        job.progress = 100;
        job.speedText = 'Saved';
        job.etaText = '';
        job.totalSizeText = payload.totalSizeText || '';
        job.fileSizeBytes = payload.fileSizeBytes;
        job.fileName = payload.fileName;
        if (!window.pywebview?.api) {
          triggerFileDownload(job.serverId, job.fileName);
        }

        state.history = [
          {
            id: job.serverId,
            source: job.source,
            videoId: job.videoId,
            url: job.url,
            title: job.title,
            channel: job.channel,
            thumbnail: job.thumbnail,
            duration: job.duration,
            format: job.format,
            quality: job.quality,
            fileSizeBytes: payload.fileSizeBytes,
            fileName: payload.fileName,
            downloadedAt: new Date().toISOString(),
            offlineReady: true,
          },
          ...state.history.filter((x) => x.id !== job.serverId),
        ];
        saveHistory();
        notify('Saved to offline library', `${job.fileName || job.title} · ${formatBytes(payload.fileSizeBytes)}`);
        updateCounts();
        renderQueue();
        if (state.tab === 'history') renderHistory();
        scheduleQueue();
        refreshUsage();
        return;
      }

      if (payload.status === 'failed' || payload.status === 'canceled') {
        es.close();
        state.eventSources.delete(job.clientId);
        job.status = payload.status;
        job.speedText = '';
        job.etaText = '';
        job.errorMessage = payload.errorMessage;
        if (payload.status === 'failed') notify('Download failed', payload.errorMessage || job.title);
        updateCounts();
        renderQueue();
        scheduleQueue();
        refreshUsage();
        return;
      }

      job.status = payload.status;
      job.progress = payload.progress;
      job.speedText = payload.speedText || '';
      job.etaText = payload.etaText || '';
      job.totalSizeText = payload.totalSizeText || job.totalSizeText || '';
      job.streamPhase = payload.streamPhase || job.streamPhase || '';
      renderQueue();
    };

    es.onerror = () => {
      es.close();
      state.eventSources.delete(job.clientId);
      if (!['saved', 'failed', 'canceled'].includes(job.status)) {
        job.status = 'failed';
        job.errorMessage = 'Connection interrupted while streaming progress.';
        updateCounts();
        renderQueue();
        scheduleQueue();
      }
    };
  } catch (err) {
    job.status = 'failed';
    job.errorMessage = err.message || 'Download failed.';
    notify('Download failed', job.errorMessage);
    updateCounts();
    renderQueue();
    scheduleQueue();
  }
}

export async function cancelJob(job) {
  const es = state.eventSources.get(job.clientId);
  if (es) {
    es.close();
    state.eventSources.delete(job.clientId);
  }
  job.status = 'canceled';
  job.speedText = '';
  job.etaText = '';
  if (job.serverId) {
    try {
      await fetch(`/api/downloads/${encodeURIComponent(job.serverId)}`, { method: 'DELETE' });
    } catch {}
  }
  updateCounts();
  renderQueue();
  scheduleQueue();
}

export function renderQueue() {
  const root = document.getElementById('queue-root');
  if (!root) return;
  root.textContent = '';

  if (state.jobs.length === 0) {
    root.appendChild(
      el('div', { className: 'panel empty-state' }, [
        el('h2', { className: 'panel-title', text: 'No active transfers' }),
        el('p', { className: 'panel-desc', text: 'Search or inspect a YouTube video to queue transfers.' }),
        el('button', { type: 'button', className: 'btn-primary', text: 'Go to Downloader', onClick: () => actions.switchTab('downloader') }),
      ])
    );
    return;
  }

  let active = 0, queued = 0, saved = 0, failed = 0, sum = 0, counted = 0;
  for (const j of state.jobs) {
    if (['resolving', 'downloading', 'converting'].includes(j.status)) { active++; sum += j.progress; counted++; }
    else if (j.status === 'queued') { queued++; counted++; }
    else if (j.status === 'saved') { saved++; sum += 100; counted++; }
    else if (j.status === 'failed') { failed++; }
  }
  const overall = counted > 0 ? Math.round(sum / counted) : 0;

  const concSelect = el('select', {
    className: 'select-input mono',
    onChange: (e) => {
      state.maxConcurrent = Number(e.target.value);
      state.settings.maxConcurrent = state.maxConcurrent;
      persistSettingsLocal();
      saveSettingsServer({ maxConcurrent: state.maxConcurrent });
      scheduleQueue();
    },
  });
  for (const n of [1, 2, 3, 4]) {
    concSelect.appendChild(el('option', { value: n, text: `${n} concurrent`, selected: n === state.maxConcurrent }));
  }

  const summaryChildren = [
    el('div', { className: 'panel-header compact-header', style: state.jobs.length > 1 ? '' : 'margin-bottom: 0;' }, [
      el('div', {}, [
        el('h2', { className: 'panel-title', text: 'Transfers' }),
        el('div', {
          className: 'muted-note mono',
          text: `${active} active · ${queued} queued · ${saved} saved${failed ? ` · ${failed} failed` : ''}`,
        }),
      ]),
      el('div', { className: 'toolbar-group' }, [
        concSelect,
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Clear Finished',
          onClick: () => {
            state.jobs = state.jobs.filter((j) => ['queued', 'resolving', 'downloading', 'converting'].includes(j.status));
            updateCounts();
            renderQueue();
          },
        }),
        active + queued > 0
          ? el('button', {
              type: 'button',
              className: 'btn-danger btn-sm',
              text: 'Cancel All',
              onClick: () => {
                state.jobs
                  .filter((j) => ['queued', 'resolving', 'downloading', 'converting'].includes(j.status))
                  .forEach((j) => cancelJob(j));
              },
            })
          : null,
      ]),
    ]),
  ];

  if (state.jobs.length > 1) {
    summaryChildren.push(
      el('div', { className: 'status-row', style: 'margin-bottom: 6px;' }, [
        el('span', { className: 'muted-note', text: active + queued > 0 ? 'Batch progress' : 'Batch complete' }),
        el('span', { className: 'mono', text: `${overall}%` }),
      ]),
      el('div', { className: 'progress-track' }, [
        el('div', {
          className: `progress-fill ${active + queued === 0 && saved > 0 ? 'saved' : ''}`,
          style: `transform: scaleX(${overall / 100})`,
        }),
      ])
    );
  }

  root.appendChild(el('div', { className: 'panel' }, summaryChildren));

  const listPanel = el('div', { className: 'panel-flush' });
  const stageLabels = {
    queued: 'Queued',
    resolving: 'Initializing',
    downloading: 'Downloading',
    converting: 'Muxing',
    saved: 'Saved',
    failed: 'Failed',
    canceled: 'Canceled',
  };

  for (const job of state.jobs) {
    const running = ['resolving', 'downloading', 'converting'].includes(job.status);
    const actionsEl = el('div', { className: 'row-actions' });

    if (job.status === 'saved' && job.serverId) {
      actionsEl.appendChild(
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Play Offline',
          onClick: () => openMediaPreview(job, false),
        })
      );
      actionsEl.appendChild(
        el('button', {
          type: 'button',
          className: 'btn-primary btn-sm',
          text: 'Save File',
          onClick: () => triggerFileDownload(job.serverId, job.fileName, false),
        })
      );
    }
    if (job.status === 'failed' || job.status === 'canceled') {
      actionsEl.appendChild(
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Retry',
          onClick: () => {
            job.status = 'queued';
            job.progress = 0;
            job.totalSizeText = '';
            job.streamPhase = '';
            job.errorMessage = null;
            renderQueue();
            scheduleQueue();
          },
        })
      );
    }
    if (running || job.status === 'queued') {
      actionsEl.appendChild(
        el('button', {
          type: 'button',
          className: 'btn-danger btn-sm',
          text: 'Cancel',
          onClick: () => cancelJob(job),
        })
      );
    } else {
      actionsEl.appendChild(
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Remove',
          onClick: () => {
            state.jobs = state.jobs.filter((x) => x.clientId !== job.clientId);
            updateCounts();
            renderQueue();
          },
        })
      );
    }

    const stageLabel = job.streamPhase && running ? `${stageLabels[job.status]} · ${job.streamPhase}` : (stageLabels[job.status] || job.status);
    const sizeVal = job.status === 'saved' && job.fileSizeBytes
      ? formatExactSize(job.fileSizeBytes)
      : (job.totalSizeText || '—');
    const speedVal = running ? (job.speedText || '—') : (job.status === 'saved' ? 'Complete' : '—');
    const etaVal = running ? (job.etaText || '—') : '—';
    const pctVal = `${Math.round(job.progress)}%`;

    const metricsGrid = el('div', { className: 'transfer-metrics' }, [
      el('div', { className: 'metric-cell' }, [
        el('span', { className: 'metric-k', text: 'Stage' }),
        el('span', { className: `stage-pill ${job.status}`, text: stageLabel }),
      ]),
      el('div', { className: 'metric-cell' }, [
        el('span', { className: 'metric-k', text: job.status === 'saved' ? 'Exact Size' : 'Stream Size' }),
        el('span', { className: 'metric-v mono', text: sizeVal }),
      ]),
      el('div', { className: 'metric-cell' }, [
        el('span', { className: 'metric-k', text: 'Speed' }),
        el('span', { className: 'metric-v mono', text: speedVal }),
      ]),
      el('div', { className: 'metric-cell' }, [
        el('span', { className: 'metric-k', text: 'ETA' }),
        el('span', { className: 'metric-v mono', text: etaVal }),
      ]),
      el('div', { className: 'metric-cell' }, [
        el('span', { className: 'metric-k', text: 'Progress' }),
        el('span', { className: 'metric-v mono', text: pctVal }),
      ]),
    ]);

    const jobEl = el('div', { className: 'queue-job' }, [
      el('div', { className: 'queue-job-top' }, [
        el('div', { className: 'row-left' }, [
          createThumb(job.thumbnail, job.title, job.duration, 'thumb-sm', job.status === 'saved' ? () => openMediaPreview(job, false) : null),
          el('div', { className: 'row-text' }, [
            el('div', { className: 'row-title', text: job.title }),
            el('div', {
              className: 'muted-note mono',
              text: `${job.channel} · ${formatQuality(job.format, job.quality)}`,
            }),
          ]),
        ]),
        actionsEl,
      ]),
      el('div', { className: 'progress-track' }, [
        el('div', {
          className: `progress-fill ${job.status}`,
          style: `transform: scaleX(${Math.max(0, Math.min(100, job.progress)) / 100})`,
        }),
      ]),
      metricsGrid,
      job.errorMessage ? el('div', { className: 'status-text failed', style: 'font-size: 12px;', text: job.errorMessage }) : null,
    ]);
    listPanel.appendChild(jobEl);
  }
  root.appendChild(listPanel);
}

export function renderHistory() {
  const root = document.getElementById('history-root');
  if (!root) return;
  root.textContent = '';

  if (state.history.length === 0) {
    root.appendChild(
      el('div', { className: 'panel empty-state' }, [
        el('h2', { className: 'panel-title', text: 'No downloads or offline media yet' }),
        el('p', { className: 'panel-desc', text: 'Completed downloads stay saved locally so you can watch and listen without internet.' }),
        el('button', { type: 'button', className: 'btn-primary', text: 'Go to Downloader', onClick: () => actions.switchTab('downloader') }),
      ])
    );
    return;
  }

  const panel = el('div', { className: 'panel-flush' });

  const search = el('input', {
    type: 'text',
    className: 'text-input',
    style: 'max-width: 260px; padding: 6px 10px; font-size: 12px;',
    placeholder: 'Filter by title or channel...',
    value: state.historySearch,
    onInput: (e) => { state.historySearch = e.target.value; renderHistory(); },
  });

  const seg = el('div', { className: 'segmented' }, [
    ...['all', 'video', 'audio', 'offline'].map((f) =>
      el('button', {
        type: 'button',
        className: `seg-btn ${state.historyFilter === f ? 'active' : ''}`,
        text: f[0].toUpperCase() + f.slice(1),
        onClick: () => { state.historyFilter = f; renderHistory(); },
      })
    ),
  ]);

  const clearControls = state.confirmClearHistory
    ? el('div', { className: 'toolbar-group' }, [
        el('button', {
          type: 'button',
          className: 'btn-primary btn-sm',
          text: 'Confirm Clear',
          onClick: async () => {
            state.history = [];
            state.confirmClearHistory = false;
            saveHistory();
            await clearLibraryServer();
            updateCounts();
            renderHistory();
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Cancel',
          onClick: () => { state.confirmClearHistory = false; renderHistory(); },
        }),
      ])
    : el('button', {
        type: 'button',
        className: 'btn-danger btn-sm',
        text: 'Clear All',
        onClick: () => { state.confirmClearHistory = true; renderHistory(); },
      });

  panel.appendChild(
    el('div', { className: 'toolbar' }, [
      el('div', { className: 'toolbar-group' }, [search, seg]),
      clearControls,
    ])
  );

  const q = state.historySearch.trim().toLowerCase();
  const filtered = state.history.filter((entry) => {
    if (state.historyFilter === 'video' && entry.format !== 'mp4') return false;
    if (state.historyFilter === 'audio' && entry.format === 'mp4') return false;
    if (state.historyFilter === 'offline' && !entry.offlineReady) return false;
    if (!q) return true;
    return (entry.title || '').toLowerCase().includes(q) || (entry.channel || '').toLowerCase().includes(q);
  });

  const list = el('div', { className: 'row-list' });
  const offlineQueue = filtered.filter((e) => e.offlineReady);
  if (filtered.length === 0) {
    list.appendChild(el('div', { className: 'empty-state muted-note', text: 'No matching entries.' }));
  } else {
    for (const entry of filtered) {
      const openOfflineFromHistory = () => {
        const idx = offlineQueue.findIndex((x) => x.id === entry.id);
        openMediaPreview(entry, true, { queue: offlineQueue, index: Math.max(0, idx) });
      };
      const rowActions = [];
      if (entry.offlineReady) {
        rowActions.push(
          el('button', {
            type: 'button',
            className: 'btn-primary btn-sm',
            text: 'Play Offline',
            title: 'Watch or listen without internet',
            onClick: openOfflineFromHistory,
          }),
          el('button', {
            type: 'button',
            className: 'btn-outline btn-sm',
            text: 'Save File',
            onClick: () => triggerFileDownload(entry.id, entry.fileName, true),
          })
        );
        if (window.pywebview?.api?.reveal_file) {
          rowActions.push(
            el('button', {
              type: 'button',
              className: 'btn-outline btn-sm',
              text: 'Folder',
              title: 'Show file in Windows Explorer',
              onClick: () => window.pywebview.api.reveal_file(entry.id, true),
            })
          );
        }
      } else {
        rowActions.push(
          el('button', {
            type: 'button',
            className: 'btn-outline btn-sm',
            text: 'Download Again',
            onClick: () => enqueueItems([entry], true),
          })
        );
      }
      rowActions.push(
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Copy URL',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(entry.url);
              notify('URL copied', entry.title);
            } catch {}
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn-outline btn-sm',
          text: 'Remove',
          onClick: async () => {
            state.history = state.history.filter((x) => x.id !== entry.id);
            saveHistory();
            await deleteLibraryItemServer(entry.id);
            updateCounts();
            renderHistory();
          },
        })
      );

      list.appendChild(
        el('div', { className: 'row-item' }, [
          el('div', { className: 'row-left' }, [
            createThumb(
              entry.thumbnail,
              entry.title,
              entry.duration,
              'thumb-sm',
              entry.offlineReady ? openOfflineFromHistory : null,
              entry.offlineReady ? 'Click to play offline' : ''
            ),
            el('div', { className: 'row-text' }, [
              el('div', { className: 'row-title' }, [
                entry.offlineReady
                  ? el('span', { className: 'stage-pill saved', style: 'margin-right: 6px; font-size: 10px;', text: 'OFFLINE' })
                  : null,
                document.createTextNode(entry.title),
              ]),
              el('div', {
                className: 'muted-note mono',
                text: `${entry.channel} · ${formatQuality(entry.format, entry.quality)} · ${formatExactSize(entry.fileSizeBytes)} · ${formatDate(entry.downloadedAt)}`,
              }),
            ]),
          ]),
          el('div', { className: 'row-actions' }, rowActions),
        ])
      );
    }
  }
  panel.appendChild(list);
  root.appendChild(panel);
}

export function renderSettings() {
  const root = document.getElementById('settings-root');
  if (!root) return;
  root.textContent = '';

  const previewSelect = el('select', {
    className: 'select-input',
    onChange: async (e) => {
      state.settings.previewQuality = e.target.value;
      persistSettingsLocal();
      await saveSettingsServer({ previewQuality: e.target.value });
      notify('Preview quality updated', `${e.target.value} selected for previews`);
    },
  });
  for (const [val, label] of [
    ['144p', '144p · Ultra Data Saver'],
    ['240p', '240p · Data Saver (Default)'],
    ['360p', '360p · Balanced'],
    ['480p', '480p · Higher Quality'],
  ]) {
    previewSelect.appendChild(el('option', { value: val, text: label, selected: state.settings.previewQuality === val }));
  }

  const hoverCheckbox = el('input', {
    type: 'checkbox',
    checked: Boolean(state.settings.autoPreviewOnHover),
    onChange: async (e) => {
      state.settings.autoPreviewOnHover = Boolean(e.target.checked);
      persistSettingsLocal();
      await saveSettingsServer({ autoPreviewOnHover: state.settings.autoPreviewOnHover });
      notify('Hover auto-preview', state.settings.autoPreviewOnHover ? 'Enabled' : 'Disabled (Data Saver)');
    },
  });

  const thumbModeSelect = el('select', {
    className: 'select-input',
    onChange: async (e) => {
      state.settings.thumbnailMode = e.target.value;
      persistSettingsLocal();
      await saveSettingsServer({ thumbnailMode: e.target.value });
      if (state.searchResult || state.inspection) actions.renderInspectResult();
      notify('Thumbnail mode updated', e.target.options[e.target.selectedIndex].text);
    },
  });
  for (const [val, label] of [
    ['compact', 'Compact 320p (Data Saver)'],
    ['off', 'Off · Text-Only (0 B)'],
    ['normal', 'Standard 480p'],
  ]) {
    thumbModeSelect.appendChild(
      el('option', { value: val, text: label, selected: (state.settings.thumbnailMode || 'compact') === val })
    );
  }

  const pageSizeSelect = el('select', {
    className: 'select-input mono',
    onChange: async (e) => {
      const size = Number(e.target.value) || 6;
      state.settings.searchPageSize = size;
      persistSettingsLocal();
      await saveSettingsServer({ searchPageSize: size });
      notify('Search batch size updated', `${size} results per load`);
    },
  });
  for (const [val, label] of [
    [6, '6 results (Data Saver)'],
    [10, '10 results (Balanced)'],
    [15, '15 results (More)'],
  ]) {
    pageSizeSelect.appendChild(
      el('option', { value: val, text: label, selected: Number(state.settings.searchPageSize || 6) === val })
    );
  }

  const presetSelect = el('select', {
    className: 'select-input',
    onChange: async (e) => {
      state.defaultPresetId = e.target.value;
      state.settings.defaultPresetId = e.target.value;
      const sideSelect = document.getElementById('default-preset');
      if (sideSelect) sideSelect.value = e.target.value;
      persistSettingsLocal();
      await saveSettingsServer({ defaultPresetId: e.target.value });
      notify('Default download preset updated', e.target.value);
    },
  });
  for (const p of PRESETS) {
    presetSelect.appendChild(el('option', { value: p.id, text: p.label, selected: p.id === state.defaultPresetId }));
  }

  const concSelect = el('select', {
    className: 'select-input mono',
    onChange: async (e) => {
      state.maxConcurrent = Number(e.target.value);
      state.settings.maxConcurrent = state.maxConcurrent;
      persistSettingsLocal();
      await saveSettingsServer({ maxConcurrent: state.maxConcurrent });
      scheduleQueue();
      notify('Concurrency updated', `${state.maxConcurrent} simultaneous downloads`);
    },
  });
  for (const n of [1, 2, 3, 4]) {
    concSelect.appendChild(el('option', { value: n, text: `${n} concurrent`, selected: n === state.maxConcurrent }));
  }

  const panel = el('div', { className: 'panel-flush' }, [
    el('div', { className: 'toolbar' }, [
      el('div', {}, [
        el('h2', { className: 'panel-title', text: 'Settings & Data Saver' }),
        el('div', { className: 'muted-note', text: 'Saved persistently in SQLite & browser IndexedDB.' }),
      ]),
    ]),
    el('div', { className: 'settings-grid' }, [
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Preview Video Quality' }),
          el('div', { className: 'setting-desc', text: 'Default resolution for Watch & Hover previews (240p recommended for mobile hotspot, falls back to 360p if unavailable).' }),
        ]),
        previewSelect,
      ]),
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Auto-Preview on Hover' }),
          el('div', { className: 'setting-desc', text: 'Automatically stream muted 240p/360p video when hovering over search results. Leave unchecked to save mobile data.' }),
        ]),
        el('label', { className: 'toggle-label' }, [
          hoverCheckbox,
          el('span', { text: 'Enable hover preview' }),
        ]),
      ]),
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Thumbnail Data Saver' }),
          el('div', { className: 'setting-desc', text: 'Compact 320p uses ~3x less data than Standard. Text-Only (0 B) skips thumbnails until clicked.' }),
        ]),
        thumbModeSelect,
      ]),
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Search Batch Size' }),
          el('div', { className: 'setting-desc', text: 'Number of results loaded per search or "Load More" click.' }),
        ]),
        pageSizeSelect,
      ]),
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Default Download Preset' }),
          el('div', { className: 'setting-desc', text: 'Pre-selected format and quality for quick downloads, playlists, and search results.' }),
        ]),
        presetSelect,
      ]),
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Simultaneous Downloads' }),
          el('div', { className: 'setting-desc', text: 'Maximum active downloads running at once.' }),
        ]),
        concSelect,
      ]),
    ]),
  ]);

  root.appendChild(panel);

  const liveBox = el('div', { className: 'panel-flush' }, [
    el('div', { className: 'toolbar' }, [
      el('div', {}, [
        el('h2', { className: 'panel-title', text: 'Desktop App & Live Editing' }),
        el('div', {
          className: 'muted-note',
          text: 'Edit HTML/CSS/JS/Python directly without rebuilding the EXE, or link your Git source folder.',
        }),
      ]),
    ]),
    el('div', { className: 'settings-grid', id: 'live-env-body' }, [
      el('div', { className: 'setting-row' }, [
        el('span', { className: 'muted-note', text: 'Loading app paths...' }),
      ]),
    ]),
  ]);
  root.appendChild(liveBox);

  (async () => {
    const body = document.getElementById('live-env-body');
    if (!body) return;
    let env = null;
    try {
      if (window.pywebview?.api?.get_env_info) {
        env = await window.pywebview.api.get_env_info();
      } else {
        const res = await fetch('/api/env');
        env = await readJsonResponse(res);
      }
    } catch {}
    if (!env || !body.isConnected) return;

    body.textContent = '';
    const hasDesktop = Boolean(window.pywebview?.api);

    body.appendChild(
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Editable Source & Static UI Folder' }),
          el('div', { className: 'setting-desc mono', text: env.packageDir || '—' }),
        ]),
        el('div', { className: 'toolbar-group' }, [
          hasDesktop
            ? el('button', {
                type: 'button',
                className: 'btn-outline btn-sm',
                text: 'Open Source Folder',
                onClick: () => window.pywebview.api.open_folder('package'),
              })
            : null,
          el('button', {
            type: 'button',
            className: 'btn-outline btn-sm',
            text: 'Reload UI',
            title: 'Reload HTML/CSS/JS changes immediately',
            onClick: () => window.location.reload(),
          }),
        ]),
      ])
    );

    body.appendChild(
      el('div', { className: 'setting-row' }, [
        el('div', { className: 'setting-info' }, [
          el('div', { className: 'setting-title', text: 'Offline Library Folder' }),
          el('div', { className: 'setting-desc mono', text: env.libraryDir || '—' }),
        ]),
        hasDesktop
          ? el('button', {
              type: 'button',
              className: 'btn-outline btn-sm',
              text: 'Open Library Folder',
              onClick: () => window.pywebview.api.open_folder('library'),
            })
          : null,
      ])
    );

    if (hasDesktop) {
      const pathInput = el('input', {
        type: 'text',
        className: 'text-input mono',
        style: 'min-width: 260px; font-size: 12px;',
        placeholder: 'e.g. C:\\Users\\pc\\Documents\\VeloRip',
        value: env.liveSourcePath || '',
      });

      body.appendChild(
        el('div', { className: 'setting-row' }, [
          el('div', { className: 'setting-info' }, [
            el('div', { className: 'setting-title', text: 'Live Git/Repo Source Override' }),
            el('div', {
              className: 'setting-desc',
              text: 'Point the built EXE to any local VeloRip folder so edits take effect without rebuilding.',
            }),
          ]),
          el('div', { className: 'toolbar-group' }, [
            pathInput,
            el('button', {
              type: 'button',
              className: 'btn-outline btn-sm',
              text: 'Browse',
              onClick: async () => {
                const r = await window.pywebview.api.pick_live_source_folder();
                if (r?.ok) {
                  pathInput.value = r.liveSourcePath || '';
                  notify('Live source linked', 'Click Restart App to load from this folder.');
                } else if (r && !r.canceled && r.error) {
                  notify('Invalid folder', r.error);
                }
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn-outline btn-sm',
              text: 'Apply',
              onClick: async () => {
                const r = await window.pywebview.api.set_live_source_path(pathInput.value);
                if (r?.ok) {
                  notify(
                    r.liveSourcePath ? 'Live source saved' : 'Live source cleared',
                    'Restart App to apply Python changes.'
                  );
                } else if (r?.error) {
                  notify('Invalid folder', r.error);
                }
              },
            }),
            el('button', {
              type: 'button',
              className: 'btn-primary btn-sm',
              text: 'Restart App',
              onClick: () => window.pywebview.api.restart_app(),
            }),
          ]),
        ])
      );
    }
  })();
}
