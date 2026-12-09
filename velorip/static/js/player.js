'use strict';

import { refreshUsage } from './api.js';
import {
  PRESETS,
  actions,
  el,
  formatDuration,
  formatQuality,
  state,
  toTrackedThumbUrl,
} from './state.js';
import { notify } from './ui.js';

const VOLUME_KEY = 'velorip-player-volume';
const MUTED_KEY = 'velorip-player-muted';

const playerState = {
  open: false,
  mode: 'theater', // 'theater' | 'mini'
  isFullscreen: false,
  audioOnly: false,
  loop: false,
  autoPlayNext: true,
  playbackRate: 1,
  volume: Number(localStorage.getItem(VOLUME_KEY) ?? 0.9),
  muted: localStorage.getItem(MUTED_KEY) === '1',
  userPaused: false,
  loading: false,
  error: '',
  currentItem: null, // { kind: 'online'|'offline', videoId, url, title, channel, thumbnail, duration, ... }
  queue: [],
  queueIndex: -1,
  streamData: null, // from /api/preview/.../info
  selectedQuality: null,
  abortController: null,
  idleTimer: null,
  isSeeking: false,
  syncTimer: null,
};

let dom = null;
let vidEl = null;
let audEl = null;

function activeMedia() {
  if (!playerState.open) return null;
  if (playerState.audioOnly && audEl && audEl.src) return audEl;
  if (playerState.currentItem?.kind === 'offline' && playerState.currentItem.format !== 'mp4') {
    return audEl;
  }
  return vidEl;
}

function secondaryAudio() {
  if (playerState.audioOnly) return null;
  if (audEl && audEl.dataset.synced === '1') return audEl;
  return null;
}

function getShellRefs() {
  if (dom) return dom;
  const root = document.getElementById('velorip-player');
  if (!root) return null;

  root.innerHTML = '';

  const stage = el('div', { className: 'vp-stage', id: 'vp-stage' });
  const ambientBg = el('div', { className: 'vp-ambient-bg' });
  const posterImg = el('img', { className: 'vp-poster hidden', alt: '', referrerpolicy: 'no-referrer' });

  vidEl = el('video', {
    className: 'vp-video',
    playsinline: 'true',
    preload: 'auto',
  });
  vidEl.playsInline = true;

  audEl = el('audio', {
    className: 'vp-audio-hidden',
    preload: 'auto',
  });

  const audioArtCard = el('div', { className: 'vp-audio-card hidden' }, [
    el('img', { className: 'vp-audio-art', alt: '', referrerpolicy: 'no-referrer' }),
    el('div', { className: 'vp-eq', 'aria-hidden': 'true' }, [
      el('span'), el('span'), el('span'), el('span'), el('span'),
    ]),
    el('div', { className: 'vp-audio-badge mono', text: 'AUDIO MODE · BACKGROUND READY' }),
  ]);

  const loadingOverlay = el('div', { className: 'vp-loading hidden' }, [
    el('div', { className: 'vp-spinner' }),
    el('span', { className: 'vp-loading-text mono', text: 'Connecting stream...' }),
  ]);

  const errorOverlay = el('div', { className: 'vp-error hidden' }, [
    el('div', { className: 'vp-error-msg' }),
    el('button', {
      type: 'button',
      className: 'btn-primary btn-sm',
      text: 'Retry',
      onClick: () => reloadCurrentSource(),
    }),
  ]);

  const pulseIndicator = el('div', { className: 'vp-pulse hidden' });

  // Mini top-right floating quick buttons
  const miniTopBar = el('div', { className: 'vp-mini-top' }, [
    el('button', {
      type: 'button',
      className: 'vp-icon-btn',
      title: 'Expand to Theater',
      text: '⤢',
      onClick: (e) => { e.stopPropagation(); setPlayerMode('theater'); },
    }),
    el('button', {
      type: 'button',
      className: 'vp-icon-btn',
      title: 'Close Player',
      text: '✕',
      onClick: (e) => { e.stopPropagation(); closePlayer(); },
    }),
  ]);

  // Custom HUD
  const hud = el('div', { className: 'vp-hud' });

  const seekWrap = el('div', { className: 'vp-seek-wrap' });
  const seekTrack = el('div', { className: 'vp-seek-track' }, [
    el('div', { className: 'vp-seek-buf' }),
    el('div', { className: 'vp-seek-fill' }),
  ]);
  const seekThumb = el('div', { className: 'vp-seek-thumb' });
  const seekTip = el('div', { className: 'vp-seek-tip mono hidden', text: '0:00' });
  seekWrap.append(seekTrack, seekThumb, seekTip);

  const prevBtn = el('button', {
    type: 'button',
    className: 'vp-btn',
    title: 'Previous (Shift+P)',
    text: '⏮',
    onClick: (e) => { e.stopPropagation(); playPrev(); },
  });
  const playBtn = el('button', {
    type: 'button',
    className: 'vp-btn vp-btn-play',
    title: 'Play / Pause (Space / K)',
    text: '▶',
    onClick: (e) => { e.stopPropagation(); togglePlayPause(); },
  });
  const nextBtn = el('button', {
    type: 'button',
    className: 'vp-btn',
    title: 'Next (Shift+N)',
    text: '⏭',
    onClick: (e) => { e.stopPropagation(); playNext(); },
  });

  const muteBtn = el('button', {
    type: 'button',
    className: 'vp-btn',
    title: 'Mute / Unmute (M)',
    text: '🔊',
    onClick: (e) => { e.stopPropagation(); toggleMute(); },
  });
  const volSlider = el('input', {
    type: 'range',
    className: 'vp-vol-slider',
    min: '0',
    max: '1',
    step: '0.02',
    value: String(playerState.volume),
    'aria-label': 'Volume',
    onClick: (e) => e.stopPropagation(),
    onInput: (e) => {
      setVolume(Number(e.target.value));
    },
  });
  const volGroup = el('div', { className: 'vp-vol-group' }, [muteBtn, volSlider]);

  const timeLabel = el('span', { className: 'vp-time mono', text: '0:00 / 0:00' });

  const audioModeBtn = el('button', {
    type: 'button',
    className: 'vp-pill-btn mono',
    title: 'Toggle Audio-Only mode (saves data & keeps music playing smoothly)',
    text: 'Audio Only',
    onClick: (e) => { e.stopPropagation(); toggleAudioOnly(); },
  });

  const qualitySelect = el('select', {
    className: 'vp-select mono',
    title: 'Stream Quality',
    onClick: (e) => e.stopPropagation(),
    onChange: (e) => {
      switchStreamQuality(e.target.value);
    },
  });

  const speedSelect = el('select', {
    className: 'vp-select mono',
    title: 'Playback Speed',
    onClick: (e) => e.stopPropagation(),
    onChange: (e) => {
      setPlaybackRate(Number(e.target.value) || 1);
    },
  });
  for (const r of [0.5, 0.75, 1, 1.25, 1.5, 2]) {
    speedSelect.appendChild(el('option', { value: r, text: `${r}x`, selected: r === 1 }));
  }

  const loopBtn = el('button', {
    type: 'button',
    className: 'vp-pill-btn mono',
    title: 'Loop track',
    text: 'Loop',
    onClick: (e) => { e.stopPropagation(); toggleLoop(); },
  });

  const pipBtn = el('button', {
    type: 'button',
    className: 'vp-btn',
    title: 'Picture in Picture',
    text: '⧉',
    onClick: (e) => { e.stopPropagation(); togglePiP(); },
  });

  const minimizeBtn = el('button', {
    type: 'button',
    className: 'vp-btn',
    title: 'Minimize to Mini-Player & Keep Exploring (I)',
    text: '⌄',
    onClick: (e) => { e.stopPropagation(); setPlayerMode('mini'); },
  });

  const fullscreenBtn = el('button', {
    type: 'button',
    className: 'vp-btn',
    title: 'Fullscreen (F)',
    text: '⛶',
    onClick: (e) => { e.stopPropagation(); toggleFullscreen(); },
  });

  const controlsBar = el('div', { className: 'vp-controls' }, [
    el('div', { className: 'vp-controls-left' }, [
      prevBtn,
      playBtn,
      nextBtn,
      volGroup,
      timeLabel,
    ]),
    el('div', { className: 'vp-controls-right' }, [
      audioModeBtn,
      qualitySelect,
      speedSelect,
      loopBtn,
      pipBtn,
      minimizeBtn,
      fullscreenBtn,
    ]),
  ]);

  hud.append(seekWrap, controlsBar);

  stage.append(
    ambientBg,
    posterImg,
    vidEl,
    audEl,
    audioArtCard,
    loadingOverlay,
    errorOverlay,
    pulseIndicator,
    miniTopBar,
    hud
  );

  // Mini-player compact footer
  const miniFooter = el('div', { className: 'vp-mini-footer' }, [
    el('div', { className: 'vp-mini-progress-track' }, [
      el('div', { className: 'vp-mini-progress-fill' }),
    ]),
    el('div', { className: 'vp-mini-row' }, [
      el('div', { className: 'vp-mini-meta', onClick: () => setPlayerMode('theater') }, [
        el('div', { className: 'vp-mini-title' }),
        el('div', { className: 'vp-mini-sub mono' }),
      ]),
      el('div', { className: 'vp-mini-actions' }, [
        el('button', { type: 'button', className: 'vp-mini-btn', title: 'Previous', text: '⏮', onClick: playPrev }),
        el('button', { type: 'button', className: 'vp-mini-btn vp-mini-play', title: 'Play / Pause', text: '▶', onClick: togglePlayPause }),
        el('button', { type: 'button', className: 'vp-mini-btn', title: 'Next', text: '⏭', onClick: playNext }),
        el('button', { type: 'button', className: 'vp-mini-btn', title: 'Expand', text: '⤢', onClick: () => setPlayerMode('theater') }),
      ]),
    ]),
  ]);

  // Theater Info & Up Next Drawer below stage
  const theaterTitle = el('h2', { className: 'vp-title' });
  const theaterSub = el('div', { className: 'vp-sub mono' });
  const theaterDownloadBtn = el('button', {
    type: 'button',
    className: 'btn-primary btn-sm',
    text: 'Quick Download',
    onClick: () => quickDownloadCurrent(),
  });
  const theaterInspectBtn = el('button', {
    type: 'button',
    className: 'btn-outline btn-sm',
    text: 'All Formats',
    onClick: () => {
      const item = playerState.currentItem;
      if (!item || !item.url) return;
      setPlayerMode('mini');
      actions.switchTab('downloader');
      actions.runInspect(item.url, false);
    },
  });
  const theaterMinimizeBtn = el('button', {
    type: 'button',
    className: 'btn-outline btn-sm',
    text: 'Minimize & Explore',
    onClick: () => setPlayerMode('mini'),
  });
  const theaterCloseBtn = el('button', {
    type: 'button',
    className: 'btn-outline btn-sm',
    text: 'Close',
    onClick: () => closePlayer(),
  });

  const upNextToggle = el('label', { className: 'vp-autoplay-toggle mono' }, [
    el('input', {
      type: 'checkbox',
      checked: playerState.autoPlayNext,
      onChange: (e) => {
        playerState.autoPlayNext = Boolean(e.target.checked);
      },
    }),
    el('span', { text: 'Auto-Next' }),
  ]);

  const upNextList = el('div', { className: 'vp-upnext-list' });
  const upNextBox = el('div', { className: 'vp-upnext hidden' }, [
    el('div', { className: 'vp-upnext-head' }, [
      el('span', { className: 'vp-upnext-title mono', text: 'UP NEXT' }),
      upNextToggle,
    ]),
    upNextList,
  ]);

  const theaterBar = el('div', { className: 'vp-theater-panel' }, [
    el('div', { className: 'vp-theater-main' }, [
      el('div', { className: 'vp-theater-info' }, [theaterTitle, theaterSub]),
      el('div', { className: 'vp-theater-actions' }, [
        theaterDownloadBtn,
        theaterInspectBtn,
        theaterMinimizeBtn,
        theaterCloseBtn,
      ]),
    ]),
    upNextBox,
  ]);

  root.append(stage, miniFooter, theaterBar);

  dom = {
    root,
    stage,
    ambientBg,
    posterImg,
    audioArtCard,
    audioArtImg: audioArtCard.querySelector('.vp-audio-art'),
    loadingOverlay,
    loadingText: loadingOverlay.querySelector('.vp-loading-text'),
    errorOverlay,
    errorMsg: errorOverlay.querySelector('.vp-error-msg'),
    pulseIndicator,
    hud,
    seekWrap,
    seekBuf: seekTrack.querySelector('.vp-seek-buf'),
    seekFill: seekTrack.querySelector('.vp-seek-fill'),
    seekThumb,
    seekTip,
    prevBtn,
    playBtn,
    nextBtn,
    muteBtn,
    volSlider,
    timeLabel,
    audioModeBtn,
    qualitySelect,
    speedSelect,
    loopBtn,
    pipBtn,
    fullscreenBtn,
    miniProgressFill: miniFooter.querySelector('.vp-mini-progress-fill'),
    miniTitle: miniFooter.querySelector('.vp-mini-title'),
    miniSub: miniFooter.querySelector('.vp-mini-sub'),
    miniPlayBtn: miniFooter.querySelector('.vp-mini-play'),
    theaterTitle,
    theaterSub,
    theaterDownloadBtn,
    theaterInspectBtn,
    upNextBox,
    upNextList,
  };

  bindPlayerEvents(dom);
  return dom;
}

function bindPlayerEvents(d) {
  // Stage click to play/pause, dblclick to fullscreen
  let clickTimer = null;
  d.stage.addEventListener('click', (e) => {
    if (playerState.mode === 'mini') return;
    if (e.target.closest('.vp-hud, .vp-error, .vp-mini-top')) return;
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = null;
      return;
    }
    clickTimer = setTimeout(() => {
      clickTimer = null;
      togglePlayPause();
      showPulse(playerState.userPaused ? '⏸' : '▶');
    }, 190);
  });

  d.stage.addEventListener('dblclick', (e) => {
    if (playerState.mode === 'mini') {
      setPlayerMode('theater');
      return;
    }
    if (e.target.closest('.vp-hud, .vp-error, .vp-mini-top')) return;
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = null;
    }
    toggleFullscreen();
  });

  const resetIdle = () => {
    d.stage.classList.remove('vp-idle');
    if (playerState.idleTimer) clearTimeout(playerState.idleTimer);
    const m = activeMedia();
    if (m && !m.paused) {
      playerState.idleTimer = setTimeout(() => {
        if (!playerState.isSeeking && !m.paused) {
          d.stage.classList.add('vp-idle');
        }
      }, 2400);
    }
  };
  d.stage.addEventListener('mousemove', resetIdle);
  d.stage.addEventListener('mouseenter', resetIdle);
  d.stage.addEventListener('mouseleave', () => {
    const m = activeMedia();
    if (m && !m.paused && !playerState.isSeeking) {
      d.stage.classList.add('vp-idle');
    }
  });

  // Scrub bar pointer interaction
  const scrubToClientX = (clientX, commit = false) => {
    const m = activeMedia();
    if (!m || !Number.isFinite(m.duration) || m.duration <= 0) return;
    const rect = d.seekWrap.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const targetSec = ratio * m.duration;
    d.seekFill.style.transform = `scaleX(${ratio})`;
    d.seekThumb.style.left = `${ratio * 100}%`;
    d.seekTip.textContent = formatDuration(targetSec);
    d.seekTip.style.left = `${ratio * 100}%`;
    if (commit) {
      m.currentTime = targetSec;
      const secAud = secondaryAudio();
      if (secAud) secAud.currentTime = targetSec;
    }
  };

  d.seekWrap.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    playerState.isSeeking = true;
    d.seekWrap.setPointerCapture(e.pointerId);
    scrubToClientX(e.clientX, false);
  });
  d.seekWrap.addEventListener('pointermove', (e) => {
    const m = activeMedia();
    if (m && Number.isFinite(m.duration) && m.duration > 0) {
      const rect = d.seekWrap.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      d.seekTip.textContent = formatDuration(ratio * m.duration);
      d.seekTip.style.left = `${ratio * 100}%`;
      d.seekTip.classList.remove('hidden');
    }
    if (playerState.isSeeking) {
      scrubToClientX(e.clientX, false);
    }
  });
  d.seekWrap.addEventListener('pointerup', (e) => {
    if (!playerState.isSeeking) return;
    playerState.isSeeking = false;
    scrubToClientX(e.clientX, true);
    try { d.seekWrap.releasePointerCapture(e.pointerId); } catch {}
  });
  d.seekWrap.addEventListener('pointerleave', () => {
    if (!playerState.isSeeking) d.seekTip.classList.add('hidden');
  });

  // Media element listeners
  const onTimeUpdate = (sourceEl) => {
    if (sourceEl !== activeMedia()) return;
    updateProgressUI();
  };

  const onPlayState = (sourceEl) => {
    if (sourceEl !== activeMedia()) return;
    syncPlayButtonsUI();
    updateMediaSession();
  };

  const onEnded = (sourceEl) => {
    if (sourceEl !== activeMedia()) return;
    if (playerState.loop) {
      sourceEl.currentTime = 0;
      sourceEl.play().catch(() => {});
      const sec = secondaryAudio();
      if (sec) {
        sec.currentTime = 0;
        sec.play().catch(() => {});
      }
      return;
    }
    if (playerState.autoPlayNext && playerState.queueIndex + 1 < playerState.queue.length) {
      playNext();
    } else {
      playerState.userPaused = true;
      syncPlayButtonsUI();
      updateMediaSession();
    }
  };

  [vidEl, audEl].forEach((m) => {
    m.addEventListener('timeupdate', () => onTimeUpdate(m));
    m.addEventListener('progress', () => onTimeUpdate(m));
    m.addEventListener('loadedmetadata', () => {
      if (m === activeMedia()) {
        d.posterImg.classList.add('hidden');
        updateProgressUI();
        updateMediaSession();
        refreshUsage();
      }
    });
    m.addEventListener('canplay', () => {
      if (m === activeMedia()) {
        setLoading(false);
        if (!playerState.userPaused && m.paused) {
          m.play().catch(() => {});
        }
      }
    });
    m.addEventListener('waiting', () => {
      if (m === activeMedia() && !document.hidden) setLoading(true, 'Buffering...');
    });
    m.addEventListener('playing', () => {
      if (m === activeMedia()) {
        setLoading(false);
        d.posterImg.classList.add('hidden');
        onPlayState(m);
      }
    });
    m.addEventListener('play', () => onPlayState(m));
    m.addEventListener('pause', () => {
      // Background playback guard: if browser/tab auto-paused while minimized, keep audio alive!
      if (m === activeMedia() && document.hidden && !playerState.userPaused) {
        if (m === vidEl && audEl && audEl.dataset.synced === '1') {
          // Separate audio keeps playing; don't let video pause kill it!
          return;
        }
        setTimeout(() => {
          if (document.hidden && !playerState.userPaused && m.paused) {
            m.play().catch(() => {});
          }
        }, 60);
        return;
      }
      onPlayState(m);
    });
    m.addEventListener('ended', () => onEnded(m));
    m.addEventListener('error', () => {
      if (m === activeMedia() && m.getAttribute('src')) {
        setLoading(false);
        setError('Could not stream this media. Click Retry or try another quality.');
      }
    });
  });

  // Synced video + separate audio wiring (background-safe!)
  let syncing = false;
  vidEl.addEventListener('play', () => {
    const sec = secondaryAudio();
    if (!sec) return;
    if (Math.abs(sec.currentTime - vidEl.currentTime) > 0.25) {
      sec.currentTime = vidEl.currentTime;
    }
    sec.play().catch(() => {});
  });
  vidEl.addEventListener('pause', () => {
    const sec = secondaryAudio();
    if (!sec) return;
    // CRITICAL: When minimized (document.hidden), Chromium may pause <video> for power saving.
    // Do NOT pause <audio> unless user explicitly paused!
    if (document.hidden && !playerState.userPaused) return;
    sec.pause();
  });
  vidEl.addEventListener('seeking', () => {
    const sec = secondaryAudio();
    if (!sec) return;
    syncing = true;
    sec.currentTime = vidEl.currentTime;
    setTimeout(() => { syncing = false; }, 120);
  });
  vidEl.addEventListener('ratechange', () => {
    const sec = secondaryAudio();
    if (sec) sec.playbackRate = vidEl.playbackRate;
  });
  vidEl.addEventListener('volumechange', () => {
    const sec = secondaryAudio();
    if (sec) {
      sec.muted = vidEl.muted;
      sec.volume = vidEl.volume;
    }
  });
  vidEl.addEventListener('waiting', () => {
    const sec = secondaryAudio();
    if (sec && !document.hidden) sec.pause();
  });
  vidEl.addEventListener('playing', () => {
    const sec = secondaryAudio();
    if (!sec) return;
    if (Math.abs(sec.currentTime - vidEl.currentTime) > 0.25) {
      sec.currentTime = vidEl.currentTime;
    }
    if (!vidEl.paused) sec.play().catch(() => {});
  });
  vidEl.addEventListener('timeupdate', () => {
    const sec = secondaryAudio();
    if (!sec || syncing || vidEl.paused) return;
    if (Math.abs(sec.currentTime - vidEl.currentTime) > 0.35) {
      sec.currentTime = vidEl.currentTime;
    }
  });
  vidEl.addEventListener('ended', () => {
    const sec = secondaryAudio();
    if (sec && !playerState.loop) sec.pause();
  });

  // Visibility restore re-syncs video to continuous audio!
  document.addEventListener('visibilitychange', () => {
    if (!playerState.open || playerState.userPaused) return;
    if (!document.hidden) {
      const sec = secondaryAudio();
      if (sec && !sec.paused) {
        if (Math.abs(vidEl.currentTime - sec.currentTime) > 0.3) {
          vidEl.currentTime = sec.currentTime;
        }
        if (vidEl.paused) vidEl.play().catch(() => {});
      } else {
        const m = activeMedia();
        if (m && m.paused) m.play().catch(() => {});
      }
    }
  });

  // Fullscreen sync
  document.addEventListener('fullscreenchange', () => {
    const fs = Boolean(document.fullscreenElement);
    playerState.isFullscreen = fs;
    d.stage.classList.toggle('vp-fullscreen', fs);
    d.fullscreenBtn.textContent = fs ? '🗗' : '⛶';
    if (!fs && window.pywebview?.api?.set_fullscreen) {
      window.pywebview.api.set_fullscreen(false);
    }
  });

  // Global keyboard shortcuts for player
  document.addEventListener('keydown', (e) => {
    if (!playerState.open) return;
    const tag = (e.target && e.target.tagName) || '';
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag) || e.target?.isContentEditable) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;

    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') {
      e.preventDefault();
      togglePlayPause();
      showPulse(playerState.userPaused ? '⏸' : '▶');
    } else if (k === 'f') {
      e.preventDefault();
      toggleFullscreen();
    } else if (k === 'm') {
      e.preventDefault();
      toggleMute();
    } else if (k === 'i') {
      e.preventDefault();
      setPlayerMode(playerState.mode === 'mini' ? 'theater' : 'mini');
    } else if (k === 'arrowleft') {
      e.preventDefault();
      seekBy(-5);
    } else if (k === 'arrowright') {
      e.preventDefault();
      seekBy(5);
    } else if (k === 'j') {
      e.preventDefault();
      seekBy(-10);
    } else if (k === 'l') {
      e.preventDefault();
      seekBy(10);
    } else if (k === 'arrowup') {
      e.preventDefault();
      setVolume(Math.min(1, playerState.volume + 0.1));
    } else if (k === 'arrowdown') {
      e.preventDefault();
      setVolume(Math.max(0, playerState.volume - 0.1));
    } else if (e.shiftKey && k === 'n') {
      e.preventDefault();
      playNext();
    } else if (e.shiftKey && k === 'p') {
      e.preventDefault();
      playPrev();
    }
  });
}

function showPulse(glyph) {
  const d = getShellRefs();
  if (!d) return;
  d.pulseIndicator.textContent = glyph;
  d.pulseIndicator.classList.remove('hidden');
  d.pulseIndicator.classList.remove('animate');
  void d.pulseIndicator.offsetWidth;
  d.pulseIndicator.classList.add('animate');
  setTimeout(() => d.pulseIndicator.classList.add('hidden'), 420);
}

function setLoading(flag, msg = 'Connecting stream...') {
  playerState.loading = flag;
  const d = getShellRefs();
  if (!d) return;
  d.loadingText.textContent = msg;
  d.loadingOverlay.classList.toggle('hidden', !flag);
}

function setError(msg) {
  playerState.error = msg || '';
  const d = getShellRefs();
  if (!d) return;
  d.errorMsg.textContent = msg || '';
  d.errorOverlay.classList.toggle('hidden', !msg);
}

function applyVolumeAndRate() {
  const effectiveVol = playerState.muted ? 0 : playerState.volume;
  [vidEl, audEl].forEach((m) => {
    if (!m) return;
    m.volume = playerState.volume;
    m.muted = playerState.muted;
    m.playbackRate = playerState.playbackRate;
  });
  const d = getShellRefs();
  if (d) {
    d.volSlider.value = String(effectiveVol);
    d.muteBtn.textContent = playerState.muted || playerState.volume === 0 ? '🔇' : playerState.volume < 0.45 ? '🔉' : '🔊';
  }
}

function setVolume(val) {
  const clamped = Math.max(0, Math.min(1, val));
  playerState.volume = clamped;
  if (clamped > 0 && playerState.muted) playerState.muted = false;
  try {
    localStorage.setItem(VOLUME_KEY, String(clamped));
    localStorage.setItem(MUTED_KEY, playerState.muted ? '1' : '0');
  } catch {}
  applyVolumeAndRate();
}

function toggleMute() {
  playerState.muted = !playerState.muted;
  try { localStorage.setItem(MUTED_KEY, playerState.muted ? '1' : '0'); } catch {}
  applyVolumeAndRate();
}

function setPlaybackRate(rate) {
  playerState.playbackRate = rate;
  applyVolumeAndRate();
}

function toggleLoop() {
  playerState.loop = !playerState.loop;
  const d = getShellRefs();
  if (d) d.loopBtn.classList.toggle('active', playerState.loop);
}

function seekBy(deltaSec) {
  const m = activeMedia();
  if (!m || !Number.isFinite(m.duration)) return;
  const next = Math.max(0, Math.min(m.duration, m.currentTime + deltaSec));
  m.currentTime = next;
  const sec = secondaryAudio();
  if (sec) sec.currentTime = next;
  updateProgressUI();
}

function togglePlayPause() {
  const m = activeMedia();
  if (!m) return;
  const sec = secondaryAudio();
  if (m.paused) {
    playerState.userPaused = false;
    m.play().catch(() => {});
    if (sec) sec.play().catch(() => {});
  } else {
    playerState.userPaused = true;
    m.pause();
    if (sec) sec.pause();
  }
  syncPlayButtonsUI();
  updateMediaSession();
}

function syncPlayButtonsUI() {
  const d = getShellRefs();
  const m = activeMedia();
  if (!d) return;
  const paused = !m || m.paused;
  const glyph = paused ? '▶' : '⏸';
  d.playBtn.textContent = glyph;
  d.miniPlayBtn.textContent = glyph;
  d.audioArtCard.classList.toggle('is-playing', !paused);
}

function updateProgressUI() {
  const d = getShellRefs();
  const m = activeMedia();
  if (!d || !m) return;
  const dur = Number.isFinite(m.duration) && m.duration > 0 ? m.duration : (playerState.currentItem?.duration || 0);
  const cur = Number.isFinite(m.currentTime) ? m.currentTime : 0;
  const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;

  if (!playerState.isSeeking) {
    d.seekFill.style.transform = `scaleX(${ratio})`;
    d.seekThumb.style.left = `${ratio * 100}%`;
  }
  d.miniProgressFill.style.transform = `scaleX(${ratio})`;
  d.timeLabel.textContent = `${formatDuration(cur)} / ${formatDuration(dur)}`;

  if (dur > 0 && m.buffered && m.buffered.length > 0) {
    const bufEnd = m.buffered.end(m.buffered.length - 1);
    const bufRatio = Math.max(0, Math.min(1, bufEnd / dur));
    d.seekBuf.style.transform = `scaleX(${bufRatio})`;
  }
}

function updateMediaSession() {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator) || !playerState.currentItem) return;
  const item = playerState.currentItem;
  const thumbUrl = toTrackedThumbUrl(item.thumbnailOriginal || item.thumbnail);
  const absThumb = thumbUrl ? new URL(thumbUrl, window.location.origin).href : '';

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: item.title || 'VeloRip Media',
      artist: item.channel || 'VeloRip',
      album: item.kind === 'offline' ? 'VeloRip Offline Library' : 'VeloRip Stream',
      artwork: absThumb ? [{ src: absThumb, sizes: '480x360', type: 'image/jpeg' }] : [],
    });
    const m = activeMedia();
    navigator.mediaSession.playbackState = m && !m.paused ? 'playing' : 'paused';

    navigator.mediaSession.setActionHandler('play', () => {
      if (activeMedia()?.paused) togglePlayPause();
    });
    navigator.mediaSession.setActionHandler('pause', () => {
      if (activeMedia() && !activeMedia().paused) togglePlayPause();
    });
    navigator.mediaSession.setActionHandler('seekbackward', (details) => seekBy(-(details?.seekOffset || 10)));
    navigator.mediaSession.setActionHandler('seekforward', (details) => seekBy(details?.seekOffset || 10));
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      const m2 = activeMedia();
      if (m2 && details?.seekTime != null) {
        m2.currentTime = details.seekTime;
        const sec = secondaryAudio();
        if (sec) sec.currentTime = details.seekTime;
      }
    });
    navigator.mediaSession.setActionHandler('previoustrack', playerState.queueIndex > 0 ? () => playPrev() : null);
    navigator.mediaSession.setActionHandler('nexttrack', playerState.queueIndex + 1 < playerState.queue.length ? () => playNext() : null);

    if (m && Number.isFinite(m.duration) && m.duration > 0 && navigator.mediaSession.setPositionState) {
      navigator.mediaSession.setPositionState({
        duration: m.duration,
        playbackRate: m.playbackRate || 1,
        position: Math.min(m.duration, Math.max(0, m.currentTime || 0)),
      });
    }
  } catch {}
}

export function setPlayerMode(mode) {
  const d = getShellRefs();
  if (!d || !playerState.open) return;
  if (mode === 'mini' && document.fullscreenElement) {
    try { document.exitFullscreen().catch(() => {}); } catch {}
  }
  playerState.mode = mode === 'mini' ? 'mini' : 'theater';
  d.root.setAttribute('data-mode', playerState.mode);
  if (playerState.mode === 'theater') {
    d.root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

export function minimizePlayerIfTheater() {
  if (playerState.open && playerState.mode === 'theater') {
    setPlayerMode('mini');
  }
}

export async function toggleFullscreen() {
  const d = getShellRefs();
  if (!d) return;
  if (playerState.mode === 'mini') {
    setPlayerMode('theater');
  }
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
      if (window.pywebview?.api?.set_fullscreen) {
        window.pywebview.api.set_fullscreen(false);
      }
    } else {
      await d.stage.requestFullscreen();
      if (window.pywebview?.api?.set_fullscreen) {
        window.pywebview.api.set_fullscreen(true);
      }
    }
  } catch {
    if (window.pywebview?.api?.toggle_fullscreen) {
      const fs = await window.pywebview.api.toggle_fullscreen();
      playerState.isFullscreen = Boolean(fs);
      d.stage.classList.toggle('vp-fullscreen', playerState.isFullscreen);
    }
  }
}

async function togglePiP() {
  if (!vidEl || playerState.audioOnly) return;
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
    } else if (document.pictureInPictureEnabled && vidEl.requestPictureInPicture) {
      await vidEl.requestPictureInPicture();
    }
  } catch {}
}

function clearMediaSources() {
  if (playerState.abortController) {
    playerState.abortController.abort();
    playerState.abortController = null;
  }
  [vidEl, audEl].forEach((m) => {
    if (!m) return;
    try {
      m.pause();
      m.removeAttribute('src');
      m.load();
      delete m.dataset.synced;
    } catch {}
  });
}

export function closePlayer() {
  if (document.fullscreenElement) {
    try { document.exitFullscreen().catch(() => {}); } catch {}
  }
  if (window.pywebview?.api?.set_fullscreen) {
    window.pywebview.api.set_fullscreen(false);
  }
  clearMediaSources();
  playerState.open = false;
  playerState.currentItem = null;
  playerState.streamData = null;
  const d = getShellRefs();
  if (d) d.root.classList.add('hidden');
  refreshUsage();
}

function toggleAudioOnly() {
  const item = playerState.currentItem;
  if (!item) return;
  if (item.kind === 'offline' && item.format !== 'mp4') return;
  const m = activeMedia();
  const resumeAt = m && Number.isFinite(m.currentTime) ? m.currentTime : 0;
  playerState.audioOnly = !playerState.audioOnly;
  const d = getShellRefs();
  if (d) d.audioModeBtn.classList.toggle('active', playerState.audioOnly);

  if (item.kind === 'online' && playerState.streamData) {
    mountStreamData(playerState.streamData, resumeAt);
  } else if (item.kind === 'offline') {
    d.audioArtCard.classList.toggle('hidden', !playerState.audioOnly);
    vidEl.classList.toggle('hidden', playerState.audioOnly);
  }
}

function switchStreamQuality(nextQ) {
  if (!nextQ || nextQ === playerState.selectedQuality) return;
  const m = activeMedia();
  const resumeAt = m && Number.isFinite(m.currentTime) ? m.currentTime : 0;
  playerState.selectedQuality = nextQ;
  loadOnlineStream(playerState.currentItem, nextQ, resumeAt);
}

function reloadCurrentSource() {
  const item = playerState.currentItem;
  if (!item) return;
  if (item.kind === 'online') {
    loadOnlineStream(item, playerState.selectedQuality || state.settings.previewQuality || '240p', 0);
  } else {
    loadOfflineMedia(item, 0);
  }
}

function mountStreamData(data, resumeAt = 0) {
  const d = getShellRefs();
  if (!d) return;
  clearMediaSources();
  setError('');
  setLoading(true, 'Buffering stream...');

  const wantAudioOnly = playerState.audioOnly && Boolean(data.audioUrl);
  d.audioModeBtn.classList.toggle('active', playerState.audioOnly);
  d.audioModeBtn.classList.toggle('hidden', !data.audioUrl && playerState.currentItem?.kind === 'online');

  // Populate quality dropdown
  d.qualitySelect.textContent = '';
  const quals = Array.isArray(data.availableQualities) && data.availableQualities.length
    ? data.availableQualities
    : [data.quality || '240p'];
  for (const q of quals) {
    d.qualitySelect.appendChild(el('option', { value: q, text: q, selected: q === (playerState.selectedQuality || data.quality) }));
  }
  d.qualitySelect.classList.remove('hidden');

  if (wantAudioOnly) {
    vidEl.classList.add('hidden');
    d.audioArtCard.classList.remove('hidden');
    audEl.src = data.audioUrl;
    audEl.currentTime = resumeAt;
    applyVolumeAndRate();
    if (!playerState.userPaused) audEl.play().catch(() => {});
  } else {
    d.audioArtCard.classList.add('hidden');
    vidEl.classList.remove('hidden');
    vidEl.src = data.streamUrl;
    if (!data.hasMuxedAudio && data.audioUrl) {
      audEl.dataset.synced = '1';
      audEl.src = data.audioUrl;
      audEl.currentTime = resumeAt;
    }
    if (resumeAt > 0) {
      vidEl.addEventListener('loadedmetadata', () => {
        try { vidEl.currentTime = resumeAt; } catch {}
      }, { once: true });
    }
    applyVolumeAndRate();
    if (!playerState.userPaused) {
      vidEl.play().catch(() => {});
      if (audEl.dataset.synced === '1') audEl.play().catch(() => {});
    }
  }

  const audioDesc = wantAudioOnly
    ? 'Audio-Only Stream'
    : (data.hasMuxedAudio ? 'Video + Audio' : data.audioUrl ? 'Video + Synced Audio' : 'Video Only');
  d.theaterSub.textContent = `${playerState.currentItem?.channel || 'YouTube'} · ${data.quality} · ${audioDesc}`;
  d.miniSub.textContent = `${playerState.currentItem?.channel || 'YouTube'} · ${data.quality}`;
}

async function loadOnlineStream(item, prefQ, resumeAt = 0) {
  const d = getShellRefs();
  if (!d) return;

  // Instant 0ms offline fallback if already downloaded!
  const offlineMatch = state.history.find((h) => h.offlineReady && h.videoId === item.videoId);
  if (offlineMatch) {
    loadOfflineMedia({ ...offlineMatch, kind: 'offline', isOfflineLibrary: true }, resumeAt);
    return;
  }

  clearMediaSources();
  const controller = new AbortController();
  playerState.abortController = controller;
  setError('');
  setLoading(true, `Resolving ${prefQ} stream...`);

  try {
    const res = await fetch(
      `/api/preview/youtube/${encodeURIComponent(item.videoId)}/info?mode=watch&q=${encodeURIComponent(prefQ)}`,
      { signal: controller.signal }
    );
    const data = await res.json();
    if (playerState.abortController !== controller) return;
    if (!res.ok || !data.streamUrl) {
      throw new Error(data.error || 'Preview stream is unavailable for this video.');
    }
    playerState.streamData = data;
    playerState.selectedQuality = data.quality || prefQ;
    mountStreamData(data, resumeAt);
    refreshUsage();
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    setLoading(false);
    setError(err?.message || 'Unable to load stream.');
  } finally {
    if (playerState.abortController === controller) {
      playerState.abortController = null;
    }
  }
}

function loadOfflineMedia(item, resumeAt = 0) {
  const d = getShellRefs();
  if (!d) return;
  clearMediaSources();
  setError('');
  setLoading(false);

  const id = item.isOfflineLibrary ? item.id : (item.serverId || item.id);
  const inlineUrl = item.isOfflineLibrary
    ? `/api/library/${encodeURIComponent(id)}/file?inline=1`
    : `/api/downloads/${encodeURIComponent(id)}/file?inline=1`;

  d.qualitySelect.classList.add('hidden');
  d.audioModeBtn.classList.toggle('hidden', item.format !== 'mp4');
  d.audioModeBtn.classList.toggle('active', playerState.audioOnly);

  if (item.format === 'mp4') {
    d.audioArtCard.classList.toggle('hidden', !playerState.audioOnly);
    vidEl.classList.toggle('hidden', playerState.audioOnly);
    vidEl.src = inlineUrl;
    if (resumeAt > 0) {
      vidEl.addEventListener('loadedmetadata', () => {
        try { vidEl.currentTime = resumeAt; } catch {}
      }, { once: true });
    }
    applyVolumeAndRate();
    if (!playerState.userPaused) vidEl.play().catch(() => {});
  } else {
    vidEl.classList.add('hidden');
    d.audioArtCard.classList.remove('hidden');
    audEl.src = inlineUrl;
    if (resumeAt > 0) {
      audEl.addEventListener('loadedmetadata', () => {
        try { audEl.currentTime = resumeAt; } catch {}
      }, { once: true });
    }
    applyVolumeAndRate();
    if (!playerState.userPaused) audEl.play().catch(() => {});
  }

  const label = `${formatQuality(item.format, item.quality)} · Offline (0 B data)`;
  d.theaterSub.textContent = `${item.channel || 'Offline'} · ${label}`;
  d.miniSub.textContent = `${item.channel || 'Offline'} · Offline`;
}

function quickDownloadCurrent() {
  const item = playerState.currentItem;
  if (!item || !item.url) return;
  const preset = PRESETS.find((p) => p.id === state.defaultPresetId) || PRESETS[2];
  actions.enqueueItems([{ ...item, format: preset.format, quality: preset.quality }], false);
  notify('Added to Transfers', `${item.title} (${preset.label})`);
}

function renderUpNext() {
  const d = getShellRefs();
  if (!d) return;
  d.upNextList.textContent = '';

  const q = playerState.queue;
  if (!Array.isArray(q) || q.length <= 1) {
    d.upNextBox.classList.add('hidden');
    return;
  }
  d.upNextBox.classList.remove('hidden');

  q.forEach((entry, idx) => {
    const isCurrent = idx === playerState.queueIndex;
    const row = el('button', {
      type: 'button',
      className: `vp-upnext-item ${isCurrent ? 'active' : ''}`,
      onClick: () => playQueueAt(idx),
    }, [
      el('span', { className: 'vp-upnext-idx mono', text: isCurrent ? '▶' : String(idx + 1) }),
      el('div', { className: 'vp-upnext-meta' }, [
        el('div', { className: 'vp-upnext-name', text: entry.title || 'Untitled' }),
        el('div', { className: 'vp-upnext-ch mono', text: `${entry.channel || ''} ${entry.duration ? '· ' + formatDuration(entry.duration) : ''}` }),
      ]),
    ]);
    d.upNextList.appendChild(row);
  });
}

function playQueueAt(idx) {
  if (idx < 0 || idx >= playerState.queue.length) return;
  const next = playerState.queue[idx];
  playerState.queueIndex = idx;
  if (next.offlineReady || next.kind === 'offline' || next.fileName) {
    openPlayerOffline(next, next.isOfflineLibrary ?? true, { queue: playerState.queue, index: idx, keepMode: true });
  } else {
    openPlayerOnline(next, { queue: playerState.queue, index: idx, keepMode: true });
  }
}

export function playNext() {
  if (playerState.queueIndex + 1 < playerState.queue.length) {
    playQueueAt(playerState.queueIndex + 1);
  }
}

export function playPrev() {
  const m = activeMedia();
  if (m && m.currentTime > 4) {
    m.currentTime = 0;
    const sec = secondaryAudio();
    if (sec) sec.currentTime = 0;
    return;
  }
  if (playerState.queueIndex > 0) {
    playQueueAt(playerState.queueIndex - 1);
  }
}

function preparePlayerUI(item, opts = {}) {
  const d = getShellRefs();
  if (!d) return;

  playerState.open = true;
  playerState.userPaused = false;
  if (!opts.keepMode) {
    playerState.mode = 'theater';
  }
  if (Array.isArray(opts.queue) && opts.queue.length > 0) {
    playerState.queue = opts.queue;
    playerState.queueIndex = typeof opts.index === 'number'
      ? opts.index
      : opts.queue.findIndex((x) => (x.id && x.id === item.id) || (x.videoId && x.videoId === item.videoId));
  } else {
    playerState.queue = [item];
    playerState.queueIndex = 0;
  }

  d.root.classList.remove('hidden');
  d.root.setAttribute('data-mode', playerState.mode);

  const thumbUrl = toTrackedThumbUrl(item.thumbnailOriginal || item.thumbnail);
  const thumbFallback = toTrackedThumbUrl(item.thumbnail);
  if (thumbUrl) {
    d.ambientBg.style.backgroundImage = `url("${thumbUrl}")`;
    d.posterImg.src = thumbUrl;
    d.posterImg.onerror = () => {
      if (thumbFallback && d.posterImg.src !== thumbFallback) d.posterImg.src = thumbFallback;
    };
    d.posterImg.classList.remove('hidden');
    d.audioArtImg.src = thumbFallback || thumbUrl;
  } else {
    d.ambientBg.style.backgroundImage = 'none';
    d.posterImg.classList.add('hidden');
  }

  d.theaterTitle.textContent = item.title || 'Media Player';
  d.miniTitle.textContent = item.title || 'Media Player';
  d.theaterSub.textContent = item.channel || '';
  d.miniSub.textContent = item.channel || '';
  d.prevBtn.disabled = playerState.queueIndex <= 0;
  d.nextBtn.disabled = playerState.queueIndex + 1 >= playerState.queue.length;
  d.theaterDownloadBtn.classList.toggle('hidden', item.kind === 'offline');
  d.theaterInspectBtn.classList.toggle('hidden', !item.url);

  renderUpNext();
  updateMediaSession();

  if (playerState.mode === 'theater') {
    d.root.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

export function openPlayerOnline(video, opts = {}) {
  const prefQ = state.settings.previewQuality || '240p';
  const item = { ...video, kind: 'online' };
  playerState.currentItem = item;
  playerState.selectedQuality = prefQ;
  playerState.streamData = null;
  preparePlayerUI(item, opts);
  loadOnlineStream(item, prefQ, 0);
}

export function openPlayerOffline(entry, isOfflineLibrary = true, opts = {}) {
  const item = { ...entry, kind: 'offline', isOfflineLibrary };
  playerState.currentItem = item;
  playerState.streamData = null;
  preparePlayerUI(item, opts);
  loadOfflineMedia(item, 0);
}
