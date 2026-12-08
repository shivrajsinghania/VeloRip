'use strict';

import { formatBytes, saveHistory, saveUsageBackup, state } from './state.js';

export async function readJsonResponse(res) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { error: `Unexpected server response (${res.status}).` };
  }
}

export function updateUsageButtonUI() {
  const data = state.usageSummary;
  const btn = document.getElementById('data-usage-btn');
  if (!btn || !data || !data.today) return;
  const todayBytes = data.today.total || 0;
  const allBytes = data.allTime ? (data.allTime.total || 0) : todayBytes;
  btn.textContent = `Data Today: ${todayBytes > 0 ? formatBytes(todayBytes) : '0 B'}`;
  btn.title = `Today: ${formatBytes(todayBytes)} · All-time: ${formatBytes(allBytes)} (click for breakdown)`;
}

export async function refreshUsage() {
  try {
    const res = await fetch('/api/usage');
    const data = await readJsonResponse(res);
    if (!res.ok || !data.today) return null;
    state.usageSummary = data;
    saveUsageBackup(data);
    updateUsageButtonUI();
    return data;
  } catch {
    return null;
  }
}

export async function resetUsageServer() {
  const res = await fetch('/api/usage', { method: 'DELETE' });
  const data = await readJsonResponse(res);
  if (res.ok && data.today) {
    state.usageSummary = data;
    saveUsageBackup(data);
    updateUsageButtonUI();
  }
  return data;
}

export async function saveSettingsServer(patch) {
  state.settings = { ...state.settings, ...patch };
  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const data = await readJsonResponse(res);
    if (res.ok && data.previewQuality) {
      state.settings = { ...state.settings, ...data };
    }
  } catch {}
  return state.settings;
}

export async function syncLibraryFromServer() {
  try {
    const res = await fetch('/api/library');
    const data = await readJsonResponse(res);
    if (!res.ok || !Array.isArray(data.items)) return;

    const byId = new Map();
    for (const item of data.items) {
      byId.set(item.id, item);
    }
    const merged = [...data.items];
    for (const old of state.history) {
      if (!byId.has(old.id)) {
        merged.push({ ...old, offlineReady: false });
      }
    }
    state.history = merged.slice(0, 200);
    saveHistory();
  } catch {}
}

export async function deleteLibraryItemServer(id) {
  try {
    await fetch(`/api/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch {}
}

export async function clearLibraryServer() {
  try {
    await fetch('/api/library', { method: 'DELETE' });
  } catch {}
}
