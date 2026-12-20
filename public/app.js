const GROUPS = ['BKT', 'Mexico'];
const MAX_ACCOUNTS = 50;
const MAX_HISTORY = 200;
const CONCURRENCY = 5;
const SYNC_POLL_INTERVAL_MS = 30000;
const LOCAL_KEY = 'tiktok_checker_saved_v2';

const $ = (id) => document.getElementById(id);

const STATUS_META = {
  pending: { label: 'Chờ kiểm tra', cls: 'pending' },
  checking: { label: 'Đang kiểm tra', cls: 'checking' },
  ok: { label: 'Hoạt động', cls: 'ok' },
  private: { label: 'Riêng tư', cls: 'private' },
  not_found: { label: 'Không tồn tại', cls: 'not_found' },
  banned: { label: 'Bị khóa', cls: 'banned' },
  invalid: { label: 'Không hợp lệ', cls: 'invalid' },
  error: { label: 'Lỗi kiểm tra', cls: 'error' }
};

const VALID_STATUSES = new Set(Object.keys(STATUS_META));

const SOURCE_LABEL = {
  tiktok: 'TikTok',
  tikwm: 'Nguồn phụ',
  oembed: 'oEmbed',
  jina: 'TikTok (dự phòng)',
  server: 'Máy chủ',
  network: 'Kết nối'
};

const CROWN_VIEW_THRESHOLD = 1000;
const METRIC_KEYS = ['followers', 'likes', 'todayViews'];

function crownSvg(size = 14) {
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="M3 18h18v2H3v-2zm0-2L1.5 7l5.5 4 5-7 5 7 5.5-4L21 16H3z"/></svg>`;
}

function getLocalTodayDateKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatShortDateKey(dateKey) {
  if (!dateKey || typeof dateKey !== 'string') return '';
  const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}/${m[2]}` : dateKey;
}

const state = {
  groups: { BKT: [], Mexico: [] },
  groupMeta: { BKT: { lastCheckAt: '' }, Mexico: { lastCheckAt: '' } },
  activeGroup: 'BKT',
  filter: 'all',
  search: '',
  bulkEditorOpen: true,
  running: false,
  runGroup: null,
  runProgress: { total: 0, done: 0 },
  runToken: 0,
  nextRowId: 1,
  overflowWarned: false
};

let saveTimer = null;
let persistChain = Promise.resolve();
let dataVersion = 0;
let savedVersion = 0;
let userMutatedBeforeSync = false;
let serverRevision = 0;
let storageInfo = null;
let pendingAllowDelete = false;
let pendingFlush = false;
let pendingDeletedKeys = { BKT: new Set(), Mexico: new Set() };
let pendingClearedGroups = new Set();
let pullInFlight = false;
let lastPullAt = 0;
let deferredSyncRender = false;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('vi-VN');
}

function formatDateTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  return `${hh}:${mm} ${dd}/${mo}`;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toast(message, type = '') {
  const el = document.createElement('div');
  el.className = `toast${type ? ` ${type}` : ''}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity .2s, transform .2s';
    setTimeout(() => el.remove(), 220);
  }, 3400);
}

function setSaveStatus(kind, text, title = '') {
  const box = $('saveStatus');
  const label = $('saveStatusText');
  if (!box || !label) return;
  box.classList.toggle('saving', kind === 'saving');
  box.classList.toggle('error', kind === 'error');
  box.classList.toggle('warn', kind === 'warn');
  label.textContent = text;
  if (title) box.title = title;
}

function updateStorageStatusLabel(baseText) {
  if (!storageInfo) {
    setSaveStatus('saved', baseText);
    return;
  }
  if (storageInfo.cloud) {
    const errNote = storageInfo.lastCloudError ? ` (lỗi tạm: ${storageInfo.lastCloudError})` : '';
    setSaveStatus(
      storageInfo.lastCloudError ? 'warn' : 'saved',
      `☁️ ${baseText}`,
      `${storageInfo.label} — dữ liệu & lịch sử được lưu vĩnh viễn và đồng bộ cho mọi thiết bị${errNote}`
    );
    return;
  }
  if (storageInfo.mode === 'ephemeral') {
    setSaveStatus(
      'warn',
      `${baseText} • Bộ nhớ tạm`,
      'Server Render Free sẽ xóa ổ đĩa tạm khi ngủ/deploy lại. Thêm biến môi trường GITHUB_TOKEN trên Render để tự động lưu vĩnh viễn lên GitHub Gist cho mọi thiết bị.'
    );
    return;
  }
  setSaveStatus('saved', baseText, `${storageInfo.label} — tự động đồng bộ qua máy chủ`);
}

function clientExtractKey(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  const atMatch = text.match(/tiktok\.com\/@([a-zA-Z0-9._]+)/i);
  if (atMatch) return atMatch[1].toLowerCase();
  if (/^(https?:\/\/)?(vm|vt)\.tiktok\.com\//i.test(text)) return text.toLowerCase();
  text = text.replace(/^@+/, '').split(/[/?#\s]/)[0];
  return text.toLowerCase();
}

function rowKey(row) {
  return String(row.username || clientExtractKey(row.raw) || row.raw || '').trim().toLowerCase();
}

function parseAccountLines(text, splitSpaces = false) {
  const splitter = splitSpaces ? /[\n\r,;\s]+/ : /[\n\r,;]+/;
  const parts = String(text || '')
    .split(splitter)
    .map((line) => line.trim())
    .filter(Boolean);
  const seen = new Set();
  const accounts = [];
  for (const raw of parts) {
    const key = clientExtractKey(raw) || raw.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    accounts.push(raw);
  }
  return accounts;
}

function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return null;
  const todayMaxVideoViews = numOrNull(snap.todayMaxVideoViews);
  const todayCrownCount = numOrNull(snap.todayCrownCount);
  const normalized = {
    checkedAt: String(snap.checkedAt || ''),
    followers: numOrNull(snap.followers),
    likes: numOrNull(snap.likes),
    following: numOrNull(snap.following),
    todayViews: numOrNull(snap.todayViews),
    todayVideoCount: numOrNull(snap.todayVideoCount),
    todayMaxVideoViews,
    todayCrownCount: todayCrownCount ?? 0,
    hasCrown: Boolean(
      snap.hasCrown ||
        (todayCrownCount && todayCrownCount > 0) ||
        (todayMaxVideoViews !== null && todayMaxVideoViews > CROWN_VIEW_THRESHOLD)
    ),
    todayDateKey: String(snap.todayDateKey || '')
  };
  const hasAny = METRIC_KEYS.some((k) => normalized[k] !== null);
  return hasAny ? normalized : null;
}

function snapshotFromResult(result) {
  if (!result || typeof result !== 'object') return null;
  const p = result.profile;
  if (!p && numOrNull(result.todayViews) === null) return null;
  return normalizeSnapshot({
    checkedAt: String(result.lastSuccessAt || result.checkedAt || ''),
    followers: p ? p.followers : null,
    likes: p ? p.likes : null,
    following: p ? p.following : null,
    todayViews: result.todayViews,
    todayVideoCount: result.todayVideoCount,
    todayMaxVideoViews: result.todayMaxVideoViews,
    todayCrownCount: result.todayCrownCount,
    hasCrown: result.hasCrown,
    todayDateKey: result.todayDateKey
  });
}

function dedupeAndSortHistory(list) {
  const seen = new Set();
  const clean = [];
  for (const item of list) {
    const snap = normalizeSnapshot(item);
    if (!snap) continue;
    const sig = `${snap.checkedAt}|${snap.followers}|${snap.likes}|${snap.following}|${snap.todayViews}|${snap.todayVideoCount}|${snap.hasCrown ? 1 : 0}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    clean.push(snap);
  }
  clean.sort((a, b) => {
    const ta = Date.parse(a.checkedAt || '') || 0;
    const tb = Date.parse(b.checkedAt || '') || 0;
    return ta - tb;
  });
  return clean.slice(-MAX_HISTORY);
}

function normalizeHistory(item, result) {
  const arr = Array.isArray(item?.history)
    ? item.history.map(normalizeSnapshot).filter(Boolean)
    : [];
  if (arr.length === 0 && result) {
    const seed = snapshotFromResult(result);
    if (seed) arr.push(seed);
  }
  return dedupeAndSortHistory(arr);
}

function getActiveRows() {
  return state.groups[state.activeGroup] || [];
}

function normalizeStatus(raw) {
  const s = String(raw || 'pending');
  if (s === 'checking') return 'pending';
  return VALID_STATUSES.has(s) ? s : 'pending';
}

function normalizeSavedResult(result, row) {
  if (!result || typeof result !== 'object') return null;
  const hasProfile = Boolean(result.profile && typeof result.profile === 'object');
  const todayViews = numOrNull(result.todayViews);
  const todayVideoCount = numOrNull(result.todayVideoCount);
  const todayMaxVideoViews = numOrNull(result.todayMaxVideoViews);
  const todayCrownCount = numOrNull(result.todayCrownCount) ?? 0;
  const hasCrown = Boolean(
    result.hasCrown ||
      todayCrownCount > 0 ||
      (todayMaxVideoViews !== null && todayMaxVideoViews > CROWN_VIEW_THRESHOLD)
  );
  const hasViews = todayViews !== null;
  let status = normalizeStatus(result.status || row?.status);
  if (status === 'pending' && !hasProfile && !hasViews) return null;
  if (status === 'pending' && hasProfile) {
    status = result.profile.private ? 'private' : 'ok';
  }
  const checkedAt = String(result.checkedAt || '');
  const lastSuccessAt = String(result.lastSuccessAt || row?.lastSuccessAt || (hasProfile ? checkedAt : ''));
  return {
    input: result.input || row?.raw || '',
    username: result.username || row?.username || '',
    status,
    message: result.message || '',
    profile: hasProfile ? result.profile : null,
    todayViews,
    todayVideoCount,
    todayMaxVideoViews,
    todayCrownCount,
    hasCrown,
    todayDateKey: String(result.todayDateKey || ''),
    source: result.source || '',
    limited: Boolean(result.limited),
    checkedAt,
    lastSuccessAt
  };
}

function buildRowFromRawItem(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = String(item.raw || item.input || '').trim();
  if (!raw) return null;
  let status = normalizeStatus(item.status);
  const result = normalizeSavedResult(item.result, {
    raw,
    username: item.username,
    status,
    lastSuccessAt: item.lastSuccessAt
  });
  if (status === 'pending' && result && result.status && result.status !== 'pending') {
    status = result.status;
  }
  const history = normalizeHistory(item, result);
  const lastSuccessAt = String(
    item.lastSuccessAt || result?.lastSuccessAt || (history.length > 0 ? history[history.length - 1].checkedAt : '')
  );
  return {
    id: state.nextRowId++,
    raw,
    username: String(item.username || result?.username || clientExtractKey(raw) || ''),
    status,
    checking: false,
    result,
    lastSuccessAt,
    note: String(item.note || ''),
    noteUpdatedAt: String(item.noteUpdatedAt || ''),
    links: String(item.links || ''),
    linksUpdatedAt: String(item.linksUpdatedAt || ''),
    history
  };
}

function hydrateGroups(rawGroups, rawGroupMeta = null) {
  for (const group of GROUPS) {
    const list = Array.isArray(rawGroups?.[group]) ? rawGroups[group] : [];
    const seen = new Set();
    const rows = [];
    for (const item of list) {
      const row = buildRowFromRawItem(item);
      if (!row) continue;
      const key = rowKey(row);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
      if (rows.length >= MAX_ACCOUNTS) break;
    }
    state.groups[group] = rows;
    const explicitLast = rawGroupMeta?.[group]?.lastCheckAt || '';
    state.groupMeta[group] = {
      lastCheckAt: explicitLast || computeGroupLastCheckAt(rows)
    };
  }
}

function computeGroupLastCheckAt(rows) {
  let latestMs = 0;
  let latestIso = '';
  for (const row of rows || []) {
    const candidates = [
      row.result?.checkedAt,
      row.lastSuccessAt,
      row.history?.length ? row.history[row.history.length - 1].checkedAt : ''
    ];
    for (const iso of candidates) {
      const ms = Date.parse(iso || '');
      if (Number.isFinite(ms) && ms > latestMs) {
        latestMs = ms;
        latestIso = iso;
      }
    }
  }
  return latestIso;
}

function serializeRow(row) {
  let status = normalizeStatus(row.status);
  const result = row.result && typeof row.result === 'object' ? row.result : null;
  if (status === 'pending' && result?.profile) {
    status = result.profile.private ? 'private' : 'ok';
  }
  return {
    raw: row.raw,
    username: row.username || result?.username || clientExtractKey(row.raw),
    status,
    result,
    lastSuccessAt: row.lastSuccessAt || result?.lastSuccessAt || '',
    note: row.note || '',
    noteUpdatedAt: row.noteUpdatedAt || '',
    links: row.links || '',
    linksUpdatedAt: row.linksUpdatedAt || '',
    history: Array.isArray(row.history) ? row.history.slice(-MAX_HISTORY) : []
  };
}

function serializeGroups() {
  const groups = {};
  for (const group of GROUPS) {
    groups[group] = (state.groups[group] || []).map(serializeRow);
  }
  return groups;
}

function serializeGroupMeta() {
  const meta = {};
  for (const group of GROUPS) {
    meta[group] = {
      lastCheckAt: state.groupMeta[group]?.lastCheckAt || computeGroupLastCheckAt(state.groups[group])
    };
  }
  return meta;
}

function saveLocal() {
  try {
    localStorage.setItem(
      LOCAL_KEY,
      JSON.stringify({
        groups: serializeGroups(),
        groupMeta: serializeGroupMeta(),
        activeGroup: state.activeGroup,
        serverRevision,
        savedAt: new Date().toISOString()
      })
    );
  } catch {
    return;
  }
}

function loadLocal() {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function isUserEditingText() {
  const active = document.activeElement;
  if (!active) return false;
  if (active.id === 'accountsInput' || active.id === 'quickAddInput' || active.id === 'searchInput') return true;
  if (active.classList?.contains('row-note-input') || active.classList?.contains('row-links-input')) return true;
  return false;
}

function applyCanonicalServerState(serverData, { preferServerList = false, allowRender = true } = {}) {
  if (!serverData?.groups) return false;
  const countFrom = (groups) => GROUPS.reduce((sum, g) => sum + (Array.isArray(groups?.[g]) ? groups[g].length : 0), 0);
  if (typeof serverData.revision === 'number' && serverData.revision > serverRevision) {
    serverRevision = serverData.revision;
  }
  if (serverData.storage) {
    storageInfo = serverData.storage;
  }

  let changed = false;
  for (const group of GROUPS) {
    const serverList = Array.isArray(serverData.groups[group]) ? serverData.groups[group] : [];
    const localRows = state.groups[group] || [];
    if (preferServerList) {
      const existingByKey = new Map(localRows.map((r) => [rowKey(r), r]));
      const nextRows = [];
      for (const rawItem of serverList) {
        const built = buildRowFromRawItem(rawItem);
        if (!built) continue;
        const prev = existingByKey.get(rowKey(built));
        if (prev) {
          built.id = prev.id;
          built.checking = Boolean(prev.checking);
        }
        nextRows.push(built);
      }
      if (JSON.stringify(localRows.map(serializeRow)) !== JSON.stringify(nextRows.map(serializeRow))) {
        changed = true;
      }
      state.groups[group] = nextRows;
    } else {
      const { rows, changedLocal } = mergeGroupRows(localRows, serverList);
      state.groups[group] = rows;
      if (changedLocal) changed = true;
    }
    const serverLast = serverData.groupMeta?.[group]?.lastCheckAt || '';
    const localLast = state.groupMeta[group]?.lastCheckAt || computeGroupLastCheckAt(state.groups[group]);
    state.groupMeta[group] = {
      lastCheckAt: (Date.parse(serverLast) || 0) > (Date.parse(localLast) || 0) ? serverLast : localLast
    };
  }

  if (changed) {
    saveLocal();
    if (allowRender) {
      if (isUserEditingText()) {
        deferredSyncRender = true;
        renderGroupTabs();
        renderMetricSummary();
        renderStats();
      } else {
        if (!state.bulkEditorOpen) {
          state.bulkEditorOpen = getActiveRows().length === 0;
        }
        syncTextareaFromRows();
        renderAll();
      }
    }
  }
  return changed || countFrom(serverData.groups) > 0;
}

function queuePersist(delay = 450, opts = {}) {
  userMutatedBeforeSync = true;
  if (opts.allowDelete) pendingAllowDelete = true;
  if (opts.flush) pendingFlush = true;
  if (opts.deletedKey && opts.group && pendingDeletedKeys[opts.group]) {
    pendingDeletedKeys[opts.group].add(String(opts.deletedKey).toLowerCase());
  }
  if (opts.clearedGroup) {
    pendingClearedGroups.add(opts.clearedGroup);
  }
  dataVersion += 1;
  saveLocal();
  setSaveStatus('saving', 'Đang lưu & đồng bộ...');
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void persistNow();
  }, delay);
}

function consumePendingSyncFlags(opts = {}) {
  const allowDelete = Boolean(opts.allowDelete || pendingAllowDelete);
  const flush = Boolean(opts.flush || pendingFlush);
  const deletedKeys = {
    BKT: Array.from(pendingDeletedKeys.BKT),
    Mexico: Array.from(pendingDeletedKeys.Mexico)
  };
  const clearedGroups = Array.from(pendingClearedGroups);
  pendingAllowDelete = false;
  pendingFlush = false;
  pendingDeletedKeys = { BKT: new Set(), Mexico: new Set() };
  pendingClearedGroups = new Set();
  return { allowDelete, flush, deletedKeys, clearedGroups };
}

function persistNow(opts = {}) {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  saveLocal();
  const version = dataVersion;
  const snapshot = serializeGroups();
  const groupMeta = serializeGroupMeta();
  const flags = consumePendingSyncFlags(opts);
  const baseRevision = serverRevision;
  persistChain = persistChain
    .catch(() => {})
    .then(async () => {
      try {
        const res = await fetch('/api/channels', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            groups: snapshot,
            groupMeta,
            baseRevision,
            allowDelete: flags.allowDelete,
            deletedKeys: flags.deletedKeys,
            clearedGroups: flags.clearedGroups,
            flush: flags.flush
          })
        });
        if (!res.ok) throw new Error('save failed');
        const saved = await res.json().catch(() => null);
        if (saved?.storage) storageInfo = saved.storage;
        const hadRemoteMerge = typeof saved?.revision === 'number' && saved.revision > baseRevision + 1;
        if (typeof saved?.revision === 'number') serverRevision = saved.revision;
        if (version > savedVersion) savedVersion = version;
        if (hadRemoteMerge && saved?.groups && savedVersion >= dataVersion && !state.running) {
          applyCanonicalServerState(saved, { preferServerList: true, allowRender: true });
        } else {
          saveLocal();
        }
        if (savedVersion >= dataVersion) {
          updateStorageStatusLabel(`Đã đồng bộ lúc ${new Date().toLocaleTimeString('vi-VN')}`);
        }
      } catch {
        setSaveStatus('error', 'Đã lưu trên trình duyệt (chưa đồng bộ máy chủ)');
      }
    });
  return persistChain;
}

function flushBeacon() {
  saveLocal();
  if (dataVersion <= savedVersion) return;
  try {
    const flags = consumePendingSyncFlags({ flush: true });
    const blob = new Blob(
      [
        JSON.stringify({
          groups: serializeGroups(),
          groupMeta: serializeGroupMeta(),
          baseRevision: serverRevision,
          allowDelete: flags.allowDelete,
          deletedKeys: flags.deletedKeys,
          clearedGroups: flags.clearedGroups,
          flush: true
        })
      ],
      { type: 'application/json' }
    );
    navigator.sendBeacon('/api/channels', blob);
  } catch {
    return;
  }
}

function rowTimestamp(row) {
  return Math.max(
    Date.parse(row?.result?.checkedAt || '') || 0,
    Date.parse(row?.lastSuccessAt || '') || 0,
    row?.history?.length ? Date.parse(row.history[row.history.length - 1].checkedAt || '') || 0 : 0
  );
}

function mergeSingleRow(primaryRow, secondaryRow) {
  const tPrimary = rowTimestamp(primaryRow);
  const tSecondary = rowTimestamp(secondaryRow);
  const newer = tSecondary > tPrimary ? secondaryRow : primaryRow;
  const older = newer === primaryRow ? secondaryRow : primaryRow;

  const mergedHistory = dedupeAndSortHistory([
    ...(Array.isArray(older.history) ? older.history : []),
    ...(Array.isArray(newer.history) ? newer.history : [])
  ]);

  let mergedResult = newer.result;
  if (!mergedResult && older.result) {
    mergedResult = older.result;
  } else if (mergedResult && older.result && !mergedResult.profile && older.result.profile) {
    const keepOlderToday = numOrNull(mergedResult.todayViews) === null;
    mergedResult = {
      ...mergedResult,
      profile: older.result.profile,
      todayViews: keepOlderToday ? (older.result.todayViews ?? null) : mergedResult.todayViews,
      todayVideoCount: keepOlderToday ? (older.result.todayVideoCount ?? null) : mergedResult.todayVideoCount,
      todayMaxVideoViews: keepOlderToday ? (older.result.todayMaxVideoViews ?? null) : mergedResult.todayMaxVideoViews,
      todayCrownCount: keepOlderToday ? (older.result.todayCrownCount ?? 0) : mergedResult.todayCrownCount,
      hasCrown: keepOlderToday ? Boolean(older.result.hasCrown) : Boolean(mergedResult.hasCrown),
      todayDateKey: keepOlderToday ? (older.result.todayDateKey || '') : (mergedResult.todayDateKey || '')
    };
  }

  const lastSuccessAt =
    (Date.parse(newer.lastSuccessAt || '') || 0) >= (Date.parse(older.lastSuccessAt || '') || 0)
      ? newer.lastSuccessAt || older.lastSuccessAt || ''
      : older.lastSuccessAt || newer.lastSuccessAt || '';

  const pickText = (aVal, aAt, bVal, bAt) => {
    const ta = Date.parse(aAt || '') || 0;
    const tb = Date.parse(bAt || '') || 0;
    if (tb > ta) return { val: bVal || '', at: bAt || '' };
    if (ta > tb) return { val: aVal || '', at: aAt || '' };
    return { val: aVal || bVal || '', at: aAt || bAt || '' };
  };
  const notePicked = pickText(primaryRow.note, primaryRow.noteUpdatedAt, secondaryRow.note, secondaryRow.noteUpdatedAt);
  const linksPicked = pickText(primaryRow.links, primaryRow.linksUpdatedAt, secondaryRow.links, secondaryRow.linksUpdatedAt);

  return {
    id: primaryRow.id || state.nextRowId++,
    raw: primaryRow.raw || secondaryRow.raw,
    username: newer.username || older.username || clientExtractKey(primaryRow.raw),
    status: newer.status !== 'pending' ? newer.status : older.status,
    checking: Boolean(primaryRow.checking),
    result: mergedResult,
    lastSuccessAt,
    note: notePicked.val,
    noteUpdatedAt: notePicked.at,
    links: linksPicked.val,
    linksUpdatedAt: linksPicked.at,
    history: mergedHistory
  };
}

function mergeGroupRows(localRows, serverRawList) {
  const serverRows = (Array.isArray(serverRawList) ? serverRawList : [])
    .map(buildRowFromRawItem)
    .filter(Boolean);

  if (localRows.length === 0) return { rows: serverRows.slice(0, MAX_ACCOUNTS), changedLocal: serverRows.length > 0, needsServerPush: false };
  if (serverRows.length === 0) return { rows: localRows, changedLocal: false, needsServerPush: true };

  const serverMap = new Map();
  for (const sr of serverRows) {
    const k = rowKey(sr);
    if (k && !serverMap.has(k)) serverMap.set(k, sr);
  }

  const merged = [];
  const seen = new Set();
  let changedLocal = false;
  let needsServerPush = false;

  for (const lr of localRows) {
    const k = rowKey(lr);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const sr = serverMap.get(k);
    if (sr) {
      const m = mergeSingleRow(lr, sr);
      if (rowTimestamp(sr) > rowTimestamp(lr) || m.history.length > lr.history.length || (!lr.note && sr.note) || (!lr.links && sr.links)) {
        changedLocal = true;
      }
      if (rowTimestamp(lr) > rowTimestamp(sr) || m.history.length > sr.history.length || (lr.note && !sr.note) || (lr.links && !sr.links)) {
        needsServerPush = true;
      }
      merged.push(m);
    } else {
      needsServerPush = true;
      merged.push(lr);
    }
    if (merged.length >= MAX_ACCOUNTS) break;
  }

  // Add channels that exist on server only (if user hasn't explicitly modified local list before sync)
  if (!userMutatedBeforeSync) {
    for (const sr of serverRows) {
      if (merged.length >= MAX_ACCOUNTS) break;
      const k = rowKey(sr);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      merged.push(sr);
      changedLocal = true;
    }
  }

  return { rows: merged, changedLocal, needsServerPush };
}

function updateInputCounter() {
  const rows = getActiveRows();
  const count = state.bulkEditorOpen ? parseAccountLines($('accountsInput').value).length : rows.length;
  const counter = $('inputCounter');
  const over = count > MAX_ACCOUNTS;
  counter.textContent = over
    ? `${count} / ${MAX_ACCOUNTS} kênh (vượt giới hạn)`
    : `${count} / ${MAX_ACCOUNTS} kênh`;
  counter.classList.toggle('full', count >= MAX_ACCOUNTS);
  if (over && !state.overflowWarned) {
    state.overflowWarned = true;
    toast(`Tối đa ${MAX_ACCOUNTS} kênh mỗi mục — chỉ ${MAX_ACCOUNTS} kênh đầu tiên được lưu`, 'warn');
  }
  if (!over) state.overflowWarned = false;
}

function renderInputPanelState() {
  const rows = getActiveRows();
  const hasSaved = rows.length > 0;
  const bulkEl = $('bulkEditor');
  const quickEl = $('quickAddBar');
  const toggleBtnLabel = $('btnToggleBulkLabel');
  const startLabel = $('btnStartLabel');
  const subtitle = $('inputCardSubtitle');
  const lastCheckEl = $('lastCheckBadge');

  if (!hasSaved) {
    state.bulkEditorOpen = true;
  }

  if (bulkEl) bulkEl.classList.toggle('hidden', !state.bulkEditorOpen);
  if (quickEl) quickEl.classList.toggle('hidden', !hasSaved);
  if (toggleBtnLabel) {
    toggleBtnLabel.textContent = state.bulkEditorOpen && hasSaved ? 'Ẩn ô sửa danh sách' : 'Sửa danh sách ID';
  }
  if ($('btnToggleBulk')) {
    $('btnToggleBulk').disabled = !hasSaved;
  }
  if (startLabel) {
    startLabel.textContent = hasSaved ? `Kiểm tra tất cả (${rows.length} kênh)` : 'Lưu & Kiểm tra tất cả';
  }
  if (subtitle) {
    subtitle.textContent = hasSaved
      ? `Đã lưu cố định ${rows.length} kênh — lần sau vào không cần nhập lại, chỉ cần bấm Kiểm tra tất cả để cập nhật và xem +/-.`
      : 'Chỉ cần nhập ID 1 lần — danh sách và số liệu lần check gần nhất sẽ tự động giữ nguyên cho các lần vào sau.';
  }

  const lastAt = state.groupMeta[state.activeGroup]?.lastCheckAt || computeGroupLastCheckAt(rows);
  if (lastCheckEl) {
    if (lastAt) {
      lastCheckEl.textContent = `Check gần nhất: ${formatDateTime(lastAt)}`;
      lastCheckEl.classList.add('has-time');
    } else {
      lastCheckEl.textContent = 'Chưa check lần nào';
      lastCheckEl.classList.remove('has-time');
    }
  }
  updateInputCounter();
}

function syncTextareaFromRows() {
  const rows = getActiveRows();
  $('accountsInput').value = rows.map((r) => r.raw).join('\n');
  state.overflowWarned = false;
  updateInputCounter();
}

function syncRowsFromTextarea() {
  const accounts = parseAccountLines($('accountsInput').value);
  const existing = new Map();
  for (const row of getActiveRows()) {
    existing.set(rowKey(row), row);
  }
  const limited = accounts.slice(0, MAX_ACCOUNTS);
  const rows = limited.map((raw) => {
    const key = clientExtractKey(raw) || raw.toLowerCase();
    const found = existing.get(key);
    if (found) {
      found.raw = raw;
      if (!found.username) found.username = clientExtractKey(raw);
      return found;
    }
    return {
      id: state.nextRowId++,
      raw,
      username: clientExtractKey(raw),
      status: 'pending',
      checking: false,
      result: null,
      lastSuccessAt: '',
      note: '',
      links: '',
      history: []
    };
  });
  state.groups[state.activeGroup] = rows;
  updateInputCounter();
}

function quickAddChannels() {
  if (state.running) {
    toast('Đang có lượt kiểm tra chạy, vui lòng chờ xong rồi thêm kênh', 'warn');
    return;
  }
  const input = $('quickAddInput');
  const rawText = input.value.trim();
  if (!rawText) {
    toast('Nhập username hoặc link kênh TikTok cần thêm', 'warn');
    input.focus();
    return;
  }
  const parsed = parseAccountLines(rawText, true);
  if (parsed.length === 0) {
    toast('Không đọc được ID kênh hợp lệ', 'error');
    return;
  }
  const rows = getActiveRows();
  const existingKeys = new Set(rows.map(rowKey));
  const addedRows = [];
  let duplicates = 0;
  let skippedLimit = 0;

  for (const raw of parsed) {
    const key = clientExtractKey(raw) || raw.toLowerCase();
    if (!key) continue;
    if (existingKeys.has(key)) {
      duplicates += 1;
      continue;
    }
    if (rows.length + addedRows.length >= MAX_ACCOUNTS) {
      skippedLimit += 1;
      continue;
    }
    existingKeys.add(key);
    addedRows.push({
      id: state.nextRowId++,
      raw,
      username: clientExtractKey(raw),
      status: 'pending',
      checking: false,
      result: null,
      lastSuccessAt: '',
      note: '',
      links: '',
      history: []
    });
  }

  if (addedRows.length === 0) {
    if (skippedLimit > 0) {
      toast(`Mục ${state.activeGroup} đã đạt tối đa ${MAX_ACCOUNTS} kênh`, 'warn');
    } else if (duplicates > 0) {
      toast('Kênh này đã có sẵn trong danh sách đã lưu', 'warn');
    }
    return;
  }

  state.groups[state.activeGroup] = [...rows, ...addedRows];
  input.value = '';
  syncTextareaFromRows();
  queuePersist(150);
  renderAll();

  const noteParts = [`Đã thêm và lưu ${addedRows.length} kênh mới`];
  if (duplicates > 0) noteParts.push(`bỏ qua ${duplicates} kênh trùng`);
  if (skippedLimit > 0) noteParts.push(`${skippedLimit} kênh vượt giới hạn ${MAX_ACCOUNTS}`);
  toast(noteParts.join(' • '));

  // Automatically check only the newly added channels so their stats populate immediately
  runRows(state.activeGroup, addedRows);
}

function getRowCrownInfo(row) {
  const r = row?.result;
  if (r && numOrNull(r.todayViews) !== null) {
    const todayMaxVideoViews = numOrNull(r.todayMaxVideoViews);
    const todayCrownCount = numOrNull(r.todayCrownCount) ?? 0;
    const hasCrown = Boolean(
      r.hasCrown ||
        todayCrownCount > 0 ||
        (todayMaxVideoViews !== null && todayMaxVideoViews > CROWN_VIEW_THRESHOLD)
    );
    return {
      hasCrown,
      todayVideoCount: numOrNull(r.todayVideoCount),
      todayMaxVideoViews,
      todayCrownCount: todayCrownCount || (hasCrown ? 1 : 0),
      todayDateKey: String(r.todayDateKey || '')
    };
  }
  const history = Array.isArray(row?.history) ? row.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    if (numOrNull(history[i].todayViews) !== null) {
      const h = history[i];
      const todayMaxVideoViews = numOrNull(h.todayMaxVideoViews);
      const todayCrownCount = numOrNull(h.todayCrownCount) ?? 0;
      const hasCrown = Boolean(
        h.hasCrown ||
          todayCrownCount > 0 ||
          (todayMaxVideoViews !== null && todayMaxVideoViews > CROWN_VIEW_THRESHOLD)
      );
      return {
        hasCrown,
        todayVideoCount: numOrNull(h.todayVideoCount),
        todayMaxVideoViews,
        todayCrownCount: todayCrownCount || (hasCrown ? 1 : 0),
        todayDateKey: String(h.todayDateKey || '')
      };
    }
  }
  return {
    hasCrown: false,
    todayVideoCount: null,
    todayMaxVideoViews: null,
    todayCrownCount: 0,
    todayDateKey: ''
  };
}

function computeCounts(rows = getActiveRows()) {
  const counts = { total: rows.length, ok: 0, private: 0, issue: 0, pending: 0, completed: 0, crown: 0 };
  for (const row of rows) {
    if (getRowCrownInfo(row).hasCrown) counts.crown += 1;
    if (row.checking) {
      counts.pending += 1;
      if (row.status !== 'pending') counts.completed += 1;
      continue;
    }
    const s = row.status || 'pending';
    if (s === 'ok') counts.ok += 1;
    else if (s === 'private') counts.private += 1;
    else if (s === 'not_found' || s === 'banned' || s === 'invalid' || s === 'error') counts.issue += 1;
    else counts.pending += 1;
    if (s !== 'pending') counts.completed += 1;
  }
  return counts;
}

function getMetricValue(row, key) {
  let value = null;
  if (key === 'todayViews') value = numOrNull(row.result?.todayViews);
  else if (row.result?.profile) value = numOrNull(row.result.profile[key]);
  if (value !== null) return value;
  const history = Array.isArray(row.history) ? row.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    const hv = numOrNull(history[i][key]);
    if (hv !== null) return hv;
  }
  return null;
}

function getMetricInfo(row, key) {
  const value = getMetricValue(row, key);
  if (value === null) {
    return { value: null, delta: null, prevValue: null, prevAt: '', currAt: '', hasBaseline: false };
  }
  const history = Array.isArray(row.history) ? row.history : [];
  let currIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (numOrNull(history[i][key]) !== null) {
      currIdx = i;
      break;
    }
  }
  if (currIdx < 0) {
    return { value, delta: null, prevValue: null, prevAt: '', currAt: row.lastSuccessAt || '', hasBaseline: false };
  }
  const currVal = numOrNull(history[currIdx][key]);
  const currAt = history[currIdx].checkedAt || '';
  for (let i = currIdx - 1; i >= 0; i--) {
    const prevVal = numOrNull(history[i][key]);
    if (prevVal !== null) {
      return {
        value,
        delta: currVal - prevVal,
        prevValue: prevVal,
        prevAt: history[i].checkedAt || '',
        currAt,
        hasBaseline: true
      };
    }
  }
  return { value, delta: null, prevValue: null, prevAt: '', currAt, hasBaseline: false };
}

function renderDeltaBadgeHtml(delta, hasBaseline, title = '') {
  if (delta !== null) {
    const cls = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
    const text = delta > 0 ? `▲ +${formatNumber(delta)}` : delta < 0 ? `▼ -${formatNumber(Math.abs(delta))}` : '±0';
    return `<span class="metric-delta ${cls}"${title ? ` title="${escapeHtml(title)}"` : ''}>${text}</span>`;
  }
  if (!hasBaseline) {
    return `<span class="metric-delta baseline" title="Lần check đầu tiên — bấm kiểm tra lại để hiện tăng/giảm (+/-)">Mốc đầu</span>`;
  }
  return '';
}

function renderMetricSummary() {
  const rows = getActiveRows();
  const defs = [
    { key: 'followers', valId: 'sumFollowers', deltaId: 'deltaSumFollowers' },
    { key: 'likes', valId: 'sumLikes', deltaId: 'deltaSumLikes' },
    { key: 'todayViews', valId: 'sumTodayViews', deltaId: 'deltaSumTodayViews' }
  ];

  for (const def of defs) {
    let total = 0;
    let hasValue = false;
    let deltaSum = 0;
    let hasDelta = false;
    for (const row of rows) {
      const info = getMetricInfo(row, def.key);
      if (info.value !== null) {
        total += info.value;
        hasValue = true;
      }
      if (info.delta !== null) {
        deltaSum += info.delta;
        hasDelta = true;
      }
    }
    const valEl = $(def.valId);
    const deltaEl = $(def.deltaId);
    if (valEl) valEl.textContent = hasValue ? formatNumber(total) : '—';
    if (deltaEl) {
      if (hasDelta) {
        deltaEl.className = `metric-delta ${deltaSum > 0 ? 'up' : deltaSum < 0 ? 'down' : 'flat'}`;
        deltaEl.textContent =
          deltaSum > 0
            ? `▲ +${formatNumber(deltaSum)}`
            : deltaSum < 0
              ? `▼ -${formatNumber(Math.abs(deltaSum))}`
              : '±0';
        deltaEl.title = 'Tổng mức thay đổi (+/-) so với lần check trước của các kênh có dữ liệu';
      } else {
        deltaEl.className = 'metric-delta hidden';
        deltaEl.textContent = '';
      }
    }
  }
}

function renderGroupTabs() {
  for (const group of GROUPS) {
    const counts = computeCounts(state.groups[group] || []);
    const el = $(`groupCount${group}`);
    if (!el) continue;
    el.textContent = counts.total > 0
      ? `${counts.total} kênh đã lưu • ${counts.ok} hoạt động`
      : 'Chưa có kênh';
  }
  document.querySelectorAll('.group-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.group === state.activeGroup);
  });
  if ($('inputGroupName')) $('inputGroupName').textContent = state.activeGroup;
}

function renderStats() {
  const c = computeCounts();
  $('statTotal').textContent = c.total;
  $('statOk').textContent = c.ok;
  $('statPrivate').textContent = c.private;
  $('statIssue').textContent = c.issue;
  $('statPending').textContent = c.pending;
  $('countAll').textContent = c.total;
  $('countOk').textContent = c.ok;
  $('countPrivate').textContent = c.private;
  $('countIssue').textContent = c.issue;
  if ($('countCrown')) $('countCrown').textContent = c.crown;
  const hasAnyRows = c.total > 0;
  const hasCompleted = c.completed > 0;
  $('btnExportCsv').disabled = !hasCompleted;
  $('btnExportJson').disabled = !hasAnyRows && GROUPS.every((g) => (state.groups[g] || []).length === 0);
  const hasIssue = getActiveRows().some((r) => ['error', 'not_found', 'banned', 'invalid'].includes(r.status));
  $('btnRetryFailed').disabled = state.running || !hasIssue;
}

function renderProgress() {
  const box = $('progressBox');
  if (!state.running) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const { total, done } = state.runProgress;
  const pct = total ? Math.round((done / total) * 100) : 0;
  $('progressBar').style.width = `${pct}%`;
  $('progressCount').textContent = `${done} / ${total}`;
  $('progressLabel').textContent =
    done >= total
      ? 'Đã kiểm tra xong toàn bộ danh sách'
      : `Đang kiểm tra mục ${state.runGroup || state.activeGroup}... (${pct}%)`;
}

function updateServicePill() {
  const pill = $('servicePill');
  const text = $('serviceText');
  const c = computeCounts();
  pill.classList.toggle('busy', state.running);
  pill.classList.toggle('done', !state.running && c.completed > 0);
  text.textContent = state.running ? 'Đang kiểm tra' : 'Sẵn sàng';
}

function rowMatchesFilter(row) {
  const s = row.status || 'pending';
  const f = state.filter;
  if (f === 'ok' && s !== 'ok') return false;
  if (f === 'private' && s !== 'private') return false;
  if (f === 'issue' && !['not_found', 'banned', 'invalid', 'error'].includes(s)) return false;
  if (f === 'crown' && !getRowCrownInfo(row).hasCrown) return false;
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  const profile = row.result?.profile;
  const haystack = [
    row.raw,
    row.username,
    profile?.username,
    profile?.nickname,
    row.note,
    row.links,
    row.result?.message,
    row.result?.source
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

function statusBadgeHtml(row) {
  const displayStatus = row.checking ? 'checking' : row.status || 'pending';
  const meta = STATUS_META[displayStatus] || STATUS_META.pending;
  const titleParts = [];
  if (row.result?.message) titleParts.push(row.result.message);
  if (row.result?.source) titleParts.push(`Nguồn: ${SOURCE_LABEL[row.result.source] || row.result.source}`);
  if (row.result?.checkedAt) titleParts.push(`Kiểm tra: ${formatDateTime(row.result.checkedAt)}`);
  const title = titleParts.join(' • ');

  let subHtml = '';
  const lastOkTime = row.lastSuccessAt || row.result?.lastSuccessAt || '';
  if (row.checking && lastOkTime) {
    subHtml = `<span class="status-sub">Giữ số lúc ${escapeHtml(formatDateTime(lastOkTime))}</span>`;
  } else if (['error', 'not_found', 'banned'].includes(row.status) && row.result?.profile && lastOkTime) {
    subHtml = `<span class="status-sub warn">Giữ số cũ • ${escapeHtml(formatDateTime(lastOkTime))}</span>`;
  } else if (row.result?.checkedAt) {
    subHtml = `<span class="status-sub">${escapeHtml(formatDateTime(row.result.checkedAt))}</span>`;
  }

  return `
    <div class="status-cell-stack">
      <span class="status-badge ${meta.cls}"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(meta.label)}</span>
      ${subHtml}
    </div>
  `;
}

function buildCrownTooltip(crown) {
  if (!crown?.hasCrown) return '';
  const parts = [`Có ${crown.todayCrownCount || 1} video đăng trong ngày vượt 1.000 view`];
  if (crown.todayMaxVideoViews !== null) {
    parts.push(`cao nhất: ${formatNumber(crown.todayMaxVideoViews)} view`);
  }
  return parts.join(' • ');
}

function channelCellHtml(row) {
  const profile = row.result?.profile;
  const crown = getRowCrownInfo(row);
  const username = profile?.username || row.username || clientExtractKey(row.raw) || '';
  const displayUser = username || row.raw || '(trống)';
  const nickname = profile?.nickname || '';
  const initial = (displayUser.replace(/^@/, '')[0] || '?').toUpperCase();
  const avatar = profile?.avatar
    ? `<img src="${escapeHtml(profile.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
    : '';
  const verified = profile?.verified ? '<span class="verified-badge" title="Đã xác minh">✔</span>' : '';
  const crownTitle = buildCrownTooltip(crown);
  const crownBadge = crown.hasCrown
    ? `<span class="crown-badge" title="${escapeHtml(crownTitle)}">${crownSvg(12)}</span>`
    : '';
  const handle = username
    ? `<a class="channel-handle" href="https://www.tiktok.com/@${encodeURIComponent(username)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(username)}</a>`
    : `<span class="channel-handle">${escapeHtml(row.raw)}</span>`;
  const nameLine = nickname && nickname.toLowerCase() !== username.toLowerCase()
    ? `<div class="channel-name">${crownBadge}<span>${escapeHtml(nickname)}</span>${verified}</div>`
    : `<div class="channel-name">${crownBadge}<span>@${escapeHtml(displayUser.replace(/^@/, ''))}</span>${verified}</div>`;
  const avatarClasses = ['avatar'];
  if (profile?.verified) avatarClasses.push('verified');
  if (crown.hasCrown) avatarClasses.push('crowned');
  return `
    <div class="channel-cell">
      <div class="${avatarClasses.join(' ')}"${crownTitle ? ` title="${escapeHtml(crownTitle)}"` : ''}>
        ${avatar}
        <span>${escapeHtml(initial)}</span>
      </div>
      <div class="channel-meta">
        ${nameLine}
        ${handle}
      </div>
    </div>
  `;
}

function metricCellHtml(row, key, label) {
  const info = getMetricInfo(row, key);
  if (info.value === null) {
    return '<td class="num metric-cell"><span class="num-val dim">—</span></td>';
  }
  const isTodayViews = key === 'todayViews';
  const crown = isTodayViews ? getRowCrownInfo(row) : null;
  let title = `${label}: ${formatNumber(info.value)}`;
  if (isTodayViews && crown) {
    if (crown.todayVideoCount !== null) {
      title += ` (${crown.todayVideoCount} video)`;
    }
    if (crown.hasCrown) {
      title += ` • ${buildCrownTooltip(crown)}`;
    }
  }
  let deltaTitle = '';
  if (info.delta !== null) {
    const sign = info.delta > 0 ? '+' : info.delta < 0 ? '-' : '±';
    const prevTime = info.prevAt ? ` (${formatDateTime(info.prevAt)})` : '';
    deltaTitle = `Lần trước${prevTime}: ${formatNumber(info.prevValue)} → Hiện tại: ${formatNumber(info.value)} (${sign}${formatNumber(Math.abs(info.delta))})`;
    title += ` • ${deltaTitle}`;
  } else {
    title += ' • Mốc đầu tiên (bấm kiểm tra lại để xem +/-)';
  }
  const deltaHtml = renderDeltaBadgeHtml(info.delta, info.hasBaseline, deltaTitle);

  let valueHtml = `<span class="num-val">${formatNumber(info.value)}</span>`;
  let subHtml = '';
  if (isTodayViews) {
    const valCls = crown?.hasCrown ? 'num-val views-val crowned' : 'num-val views-val';
    const crownIconHtml = crown?.hasCrown
      ? `<span class="crown-icon" title="${escapeHtml(buildCrownTooltip(crown))}">${crownSvg(15)}</span>`
      : '';
    valueHtml = `<span class="views-row-inline">${crownIconHtml}<span class="${valCls}">${formatNumber(info.value)}</span></span>`;
    if (crown && crown.todayVideoCount !== null) {
      const localToday = getLocalTodayDateKey();
      const dateNote =
        crown.todayDateKey && crown.todayDateKey !== localToday
          ? ` (${formatShortDateKey(crown.todayDateKey)})`
          : ' hôm nay';
      if (crown.hasCrown) {
        const ratio =
          crown.todayVideoCount > 1
            ? `${crown.todayCrownCount}/${crown.todayVideoCount} video >1K${dateNote}`
            : `1 video >1K${dateNote}`;
        subHtml = `<span class="views-sub crowned">${escapeHtml(ratio)}</span>`;
      } else {
        subHtml = `<span class="views-sub">${crown.todayVideoCount} video${escapeHtml(dateNote)}</span>`;
      }
    }
  }

  return `
    <td class="num metric-cell" title="${escapeHtml(title)}">
      <div class="metric-stack">
        ${valueHtml}
        ${subHtml}
        ${deltaHtml}
      </div>
    </td>
  `;
}

function noteInputCellHtml(row) {
  return `
    <td class="note-input-cell">
      <textarea class="row-note-input" data-row-id="${row.id}" rows="2" placeholder="Ghi chú...">${escapeHtml(row.note || '')}</textarea>
    </td>
  `;
}

function linksInputCellHtml(row) {
  return `
    <td class="links-input-cell">
      <textarea class="row-links-input" data-row-id="${row.id}" rows="3" placeholder="Dán nhiều link kênh cần note...">${escapeHtml(row.links || '')}</textarea>
    </td>
  `;
}

function actionCellHtml(row) {
  const profile = row.result?.profile;
  const username = profile?.username || row.username;
  const disabled = state.running ? ' disabled' : '';
  const historyCount = Array.isArray(row.history) ? row.history.length : 0;
  const openLink = username
    ? `<a class="icon-btn" href="https://www.tiktok.com/@${encodeURIComponent(username)}" target="_blank" rel="noopener noreferrer" title="Mở kênh TikTok">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
      </a>`
    : '';
  const historyBtn = `
    <button class="icon-btn btn-history" type="button" data-row-id="${row.id}" title="Xem lịch sử biến động (${historyCount} lần check)"${historyCount === 0 ? ' disabled' : ''}>
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>
    </button>
  `;
  return `
    <td class="col-action">
      <div class="row-actions">
        ${openLink}
        ${historyBtn}
        <button class="icon-btn btn-recheck" type="button" data-row-id="${row.id}" title="Kiểm tra lại kênh này"${disabled}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"></path><polyline points="21 3 21 9 15 9"></polyline></svg>
        </button>
        <button class="icon-btn danger btn-delete-row" type="button" data-row-id="${row.id}" title="Xóa kênh khỏi mục ${state.activeGroup}"${disabled}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path></svg>
        </button>
      </div>
    </td>
  `;
}

function syncTableScrollWidth() {
  const topBar = $('tableScrollTop');
  const topInner = $('tableScrollTopInner');
  const wrap = $('tableWrap');
  const table = $('resultsTable');
  if (!topBar || !topInner || !wrap || !table) return;
  const hasVisibleRows = $('resultsBody') && $('resultsBody').children.length > 0;
  const overflows = hasVisibleRows && wrap.scrollWidth > wrap.clientWidth + 2;
  topBar.classList.toggle('hidden', !overflows);
  if (overflows) {
    topInner.style.width = `${table.scrollWidth}px`;
    if (Math.abs(topBar.scrollLeft - wrap.scrollLeft) > 1) {
      topBar.scrollLeft = wrap.scrollLeft;
    }
  }
}

function renderTable() {
  const tbody = $('resultsBody');
  const empty = $('emptyState');
  const visible = getActiveRows().filter(rowMatchesFilter);
  if (visible.length === 0) {
    tbody.innerHTML = '';
    empty.classList.remove('hidden');
    if (getActiveRows().length > 0) {
      empty.querySelector('h3').textContent = 'Không có kênh nào khớp bộ lọc';
      empty.querySelector('p').textContent = 'Thử đổi bộ lọc hoặc xóa ô tìm kiếm để xem các kênh khác.';
    } else {
      empty.querySelector('h3').textContent = `Mục ${state.activeGroup} chưa có kênh nào`;
      empty.querySelector('p').innerHTML = 'Dán danh sách kênh TikTok ở ô phía trên 1 lần duy nhất rồi bấm <strong>Lưu &amp; Kiểm tra tất cả</strong>. Các lần sau vào không cần nhập lại.';
    }
    syncTableScrollWidth();
    return;
  }
  empty.classList.add('hidden');
  tbody.innerHTML = visible
    .map((row, i) => {
      const crown = getRowCrownInfo(row);
      return `
        <tr data-row-id="${row.id}"${crown.hasCrown ? ' class="row-crown"' : ''}>
          <td class="col-index">${i + 1}</td>
          <td>${channelCellHtml(row)}</td>
          <td>${statusBadgeHtml(row)}</td>
          ${metricCellHtml(row, 'followers', 'Followers')}
          ${metricCellHtml(row, 'likes', 'Likes')}
          ${metricCellHtml(row, 'todayViews', 'Tổng view video trong ngày')}
          ${noteInputCellHtml(row)}
          ${linksInputCellHtml(row)}
          ${actionCellHtml(row)}
        </tr>
      `;
    })
    .join('');
  requestAnimationFrame(syncTableScrollWidth);
}

function renderAll() {
  renderGroupTabs();
  renderInputPanelState();
  renderMetricSummary();
  renderStats();
  renderProgress();
  updateServicePill();
  renderTable();
}

function openHistoryModal(rowId) {
  const row = getActiveRows().find((r) => r.id === rowId);
  if (!row) return;
  const history = Array.isArray(row.history) ? row.history : [];
  const profile = row.result?.profile;
  const label = profile?.nickname ? `${profile.nickname} (@${row.username || profile.username})` : `@${row.username || row.raw}`;
  $('historyModalTitle').textContent = `Lịch sử biến động — ${label}`;
  $('historyModalSub').textContent = `Tổng ${history.length} lần kiểm tra có số liệu (hiển thị mới nhất ở trên cùng)`;

  const body = $('historyModalBody');
  if (history.length === 0) {
    body.innerHTML = '<p class="muted">Chưa có lịch sử kiểm tra cho kênh này.</p>';
  } else {
    const rowsHtml = [];
    for (let i = history.length - 1; i >= 0; i--) {
      const curr = history[i];
      const cell = (key) => {
        const val = numOrNull(curr[key]);
        if (val === null) return '<td class="num"><span class="num-val dim">—</span></td>';
        let delta = null;
        for (let j = i - 1; j >= 0; j--) {
          const pv = numOrNull(history[j][key]);
          if (pv !== null) {
            delta = val - pv;
            break;
          }
        }
        const badge = delta !== null ? renderDeltaBadgeHtml(delta, true) : '';
        const crownMark =
          key === 'todayViews' && curr.hasCrown
            ? `<span class="crown-icon" title="Có video trong ngày vượt 1.000 view">${crownSvg(13)}</span>`
            : '';
        return `
          <td class="num">
            <div class="metric-stack">
              <span class="views-row-inline">${crownMark}<span class="num-val">${formatNumber(val)}</span></span>
              ${badge}
            </div>
          </td>
        `;
      };
      rowsHtml.push(`
        <tr>
          <td><strong>#${i + 1}</strong><div class="status-sub">${escapeHtml(formatDateTime(curr.checkedAt) || '—')}</div></td>
          ${cell('followers')}
          ${cell('likes')}
          ${cell('todayViews')}
        </tr>
      `);
    }
    body.innerHTML = `
      <table class="history-table">
        <thead>
          <tr>
            <th>Lần check</th>
            <th class="num">Followers</th>
            <th class="num">Likes</th>
            <th class="num">View trong ngày</th>
          </tr>
        </thead>
        <tbody>${rowsHtml.join('')}</tbody>
      </table>
    `;
  }
  $('historyModal').classList.remove('hidden');
}

function closeHistoryModal() {
  $('historyModal').classList.add('hidden');
}

async function fetchCheck(raw, force = true) {
  try {
    const tzOffset = new Date().getTimezoneOffset();
    const res = await fetch(
      `/api/check?username=${encodeURIComponent(raw)}&force=${force ? '1' : '0'}&tzOffset=${encodeURIComponent(tzOffset)}`
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        input: raw,
        username: clientExtractKey(raw),
        status: 'error',
        message: data.error || `Máy chủ trả về lỗi ${res.status}`,
        profile: null,
        source: 'server',
        checkedAt: new Date().toISOString()
      };
    }
    return data;
  } catch {
    return {
      input: raw,
      username: clientExtractKey(raw),
      status: 'error',
      message: 'Không kết nối được máy chủ kiểm tra',
      profile: null,
      source: 'network',
      checkedAt: new Date().toISOString()
    };
  }
}

function applyResult(row, data) {
  const prevResult = row.result;
  const prevProfile = prevResult?.profile;
  const prevTodayViews = prevResult?.todayViews;
  const prevTodayVideoCount = prevResult?.todayVideoCount;
  const prevTodayMaxVideoViews = prevResult?.todayMaxVideoViews;
  const prevTodayCrownCount = prevResult?.todayCrownCount ?? 0;
  const prevHasCrown = Boolean(prevResult?.hasCrown);
  const prevTodayDateKey = prevResult?.todayDateKey || '';
  const prevLastSuccessAt = row.lastSuccessAt || prevResult?.lastSuccessAt || '';

  // Seed history with previous result if somehow missing so delta is never lost
  row.history = Array.isArray(row.history) ? row.history : [];
  if (row.history.length === 0 && prevResult) {
    const seed = snapshotFromResult(prevResult);
    if (seed) row.history.push(seed);
  }

  const checkedAt = data?.checkedAt || new Date().toISOString();
  const hasNewProfile = Boolean(data?.profile);
  const nextResult = { ...(data || {}), checkedAt };

  const preservePrevTodayStats = () => {
    if (numOrNull(nextResult.todayViews) === null && numOrNull(prevTodayViews) !== null) {
      nextResult.todayViews = prevTodayViews;
      nextResult.todayVideoCount = prevTodayVideoCount ?? null;
      nextResult.todayMaxVideoViews = prevTodayMaxVideoViews ?? null;
      nextResult.todayCrownCount = prevTodayCrownCount;
      nextResult.hasCrown = prevHasCrown;
      nextResult.todayDateKey = prevTodayDateKey;
    }
  };

  if (!hasNewProfile && prevProfile) {
    // Keep all metrics from the last successful check when this check fails
    nextResult.profile = prevProfile;
    preservePrevTodayStats();
    nextResult.lastSuccessAt = prevLastSuccessAt;
  } else if (hasNewProfile && prevProfile) {
    nextResult.profile = { ...nextResult.profile };
    for (const key of ['followers', 'following', 'likes', 'videos', 'avatar', 'signature', 'verified', 'private']) {
      if (nextResult.profile[key] === null || nextResult.profile[key] === undefined) {
        nextResult.profile[key] = prevProfile[key];
      }
    }
    preservePrevTodayStats();
    nextResult.lastSuccessAt = checkedAt;
  } else if (hasNewProfile) {
    nextResult.lastSuccessAt = checkedAt;
  } else {
    nextResult.lastSuccessAt = prevLastSuccessAt;
  }

  row.result = nextResult;
  row.lastSuccessAt = nextResult.lastSuccessAt || prevLastSuccessAt;
  row.status = normalizeStatus(data?.status || 'error');
  if (row.status === 'pending') row.status = 'error';
  if (data?.username) row.username = data.username;
  if (data?.profile?.username) row.username = data.profile.username;

  // Record raw metrics returned by THIS check into history for accurate +/- delta
  const snapshot = snapshotFromResult(data);
  if (snapshot) {
    row.history.push(snapshot);
    row.history = dedupeAndSortHistory(row.history);
  }
}

function setGroupSwitchDisabled(disabled) {
  document.querySelectorAll('.group-tab').forEach((tab) => {
    tab.disabled = disabled;
    tab.style.opacity = disabled ? '0.6' : '';
    tab.style.cursor = disabled ? 'not-allowed' : '';
  });
}

async function runRows(group, targets) {
  if (state.running) return;
  const list = targets.filter(Boolean);
  if (list.length === 0) {
    toast('Không có kênh nào để kiểm tra', 'warn');
    return;
  }
  state.running = true;
  state.runGroup = group;
  state.runProgress = { total: list.length, done: 0 };
  const token = ++state.runToken;
  $('btnStart').disabled = true;
  $('btnRetryFailed').disabled = true;
  setGroupSwitchDisabled(true);
  renderAll();

  const queue = [...list];
  let cursor = 0;
  const worker = async () => {
    while (cursor < queue.length) {
      if (token !== state.runToken) return;
      const row = queue[cursor++];
      row.checking = true;
      renderAll();
      const data = await fetchCheck(row.raw, true);
      if (token !== state.runToken) return;
      row.checking = false;
      applyResult(row, data);
      state.groupMeta[group] = { lastCheckAt: new Date().toISOString() };
      state.runProgress.done += 1;
      queuePersist(250);
      renderAll();
      await sleep(80);
    }
  };

  try {
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker());
    await Promise.all(workers);
  } finally {
    for (const row of list) row.checking = false;
    if (token === state.runToken) {
      state.running = false;
      state.runGroup = null;
      state.groupMeta[group] = { lastCheckAt: new Date().toISOString() };
      $('btnStart').disabled = false;
      setGroupSwitchDisabled(false);
      // After first successful save & check, collapse bulk editor so next visits focus on saved table
      if ((state.groups[group] || []).length > 0) {
        state.bulkEditorOpen = false;
      }
      renderAll();
      await persistNow({ flush: true });
      const counts = computeCounts(state.groups[group] || []);
      toast(`Mục ${group}: đã kiểm tra ${list.length} kênh • ${counts.ok} hoạt động, ${counts.private} riêng tư, ${counts.issue} lỗi/không tồn tại`);
    }
  }
}

function startCheck() {
  if (state.running) {
    toast('Đang có lượt kiểm tra chạy, vui lòng chờ xong', 'warn');
    return;
  }
  if (state.bulkEditorOpen) {
    const accounts = parseAccountLines($('accountsInput').value);
    if (accounts.length === 0) {
      toast('Hãy nhập ít nhất 1 username hoặc link TikTok', 'error');
      $('accountsInput').focus();
      return;
    }
    if (accounts.length > MAX_ACCOUNTS) {
      toast(`Tối đa ${MAX_ACCOUNTS} kênh mỗi mục — chỉ kiểm tra ${MAX_ACCOUNTS} kênh đầu tiên`, 'warn');
    }
    syncRowsFromTextarea();
  }
  const rows = getActiveRows();
  if (rows.length === 0) {
    state.bulkEditorOpen = true;
    renderInputPanelState();
    toast('Hãy nhập ít nhất 1 username hoặc link TikTok', 'error');
    $('accountsInput').focus();
    return;
  }
  queuePersist(200);
  runRows(state.activeGroup, rows);
}

function retryFailed() {
  const targets = getActiveRows().filter((row) =>
    ['error', 'not_found', 'banned', 'invalid'].includes(row.status)
  );
  if (targets.length === 0) {
    toast('Không có kênh lỗi nào để kiểm tra lại trong mục này', 'warn');
    return;
  }
  runRows(state.activeGroup, targets);
}

async function recheckRow(rowId) {
  if (state.running) {
    toast('Đang có lượt kiểm tra chạy, vui lòng chờ xong', 'warn');
    return;
  }
  const row = getActiveRows().find((r) => r.id === rowId);
  if (!row) return;
  runRows(state.activeGroup, [row]);
}

function deleteRow(rowId) {
  if (state.running) {
    toast('Đang kiểm tra, vui lòng chờ xong rồi xóa kênh', 'warn');
    return;
  }
  const rows = getActiveRows();
  const row = rows.find((r) => r.id === rowId);
  if (!row) return;
  if ((row.note || row.links) && !window.confirm('Kênh này có note/link đã ghi. Xóa kênh khỏi danh sách?')) return;
  const deletedKey = rowKey(row);
  state.groups[state.activeGroup] = rows.filter((r) => r.id !== rowId);
  if (state.groups[state.activeGroup].length === 0) {
    state.bulkEditorOpen = true;
  }
  syncTextareaFromRows();
  queuePersist(150, { allowDelete: true, flush: true, deletedKey, group: state.activeGroup });
  renderAll();
  toast(`Đã xóa kênh ${row.username ? `@${row.username}` : row.raw} khỏi mục ${state.activeGroup}`);
}

function switchGroup(group) {
  if (!GROUPS.includes(group) || group === state.activeGroup) return;
  if (state.running) {
    toast(`Đang kiểm tra mục ${state.runGroup || state.activeGroup}, vui lòng chờ xong rồi chuyển mục`, 'warn');
    return;
  }
  if (state.bulkEditorOpen) {
    syncRowsFromTextarea();
  }
  state.activeGroup = group;
  state.filter = 'all';
  state.search = '';
  state.bulkEditorOpen = getActiveRows().length === 0;
  $('searchInput').value = '';
  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.filter === 'all');
  });
  state.overflowWarned = false;
  syncTextareaFromRows();
  saveLocal();
  renderAll();
}

function csvEscape(value) {
  const text = String(value ?? '');
  if (/[",\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function downloadFile(content, filename, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatDeltaPlain(delta) {
  if (delta === null || delta === undefined) return '';
  if (delta > 0) return `+${delta}`;
  if (delta < 0) return `${delta}`;
  return '0';
}

function exportCsv() {
  const rows = getActiveRows().filter((r) => r.status !== 'pending');
  if (rows.length === 0) {
    toast('Chưa có kết quả để xuất', 'warn');
    return;
  }
  const header = [
    'STT', 'Nhóm', 'Username', 'Nickname', 'Trạng thái',
    'Followers', '+/- Followers',
    'Likes', '+/- Likes',
    'Tổng view video trong ngày', '+/- View trong ngày', 'Số video trong ngày', 'Vương miện (>1K view)',
    'Xác minh', 'Riêng tư', 'Note ghi chú', 'Link kênh cần note', 'Thông báo', 'Nguồn', 'Link hồ sơ', 'Thời gian kiểm tra'
  ];
  const lines = rows.map((row, i) => {
    const p = row.result?.profile;
    const statusLabel = (STATUS_META[row.status] || STATUS_META.error).label;
    const username = p?.username || row.username || clientExtractKey(row.raw);
    const fInfo = getMetricInfo(row, 'followers');
    const lInfo = getMetricInfo(row, 'likes');
    const vwInfo = getMetricInfo(row, 'todayViews');
    const crown = getRowCrownInfo(row);
    return [
      i + 1,
      state.activeGroup,
      username,
      p?.nickname || '',
      statusLabel,
      fInfo.value ?? '', formatDeltaPlain(fInfo.delta),
      lInfo.value ?? '', formatDeltaPlain(lInfo.delta),
      vwInfo.value ?? '', formatDeltaPlain(vwInfo.delta),
      crown.todayVideoCount ?? '',
      crown.hasCrown ? 'Có 👑' : 'Không',
      p?.verified ? 'Có' : 'Không',
      p?.private ? 'Có' : 'Không',
      row.note || '',
      row.links || '',
      row.result?.message || '',
      SOURCE_LABEL[row.result?.source] || row.result?.source || '',
      username ? `https://www.tiktok.com/@${username}` : '',
      row.result?.checkedAt || ''
    ].map(csvEscape).join(',');
  });
  const csv = `\uFEFF${header.join(',')}\n${lines.join('\n')}`;
  downloadFile(csv, `tiktok-check-${state.activeGroup.toLowerCase()}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`, 'text/csv;charset=utf-8');
  toast(`Đã xuất CSV ${rows.length} kênh của mục ${state.activeGroup}`);
}

function exportJson() {
  const allGroups = serializeGroups();
  const totalAll = GROUPS.reduce((sum, g) => sum + (allGroups[g]?.length || 0), 0);
  if (totalAll === 0) {
    toast('Chưa có dữ liệu để sao lưu', 'warn');
    return;
  }
  const rows = getActiveRows().filter((r) => r.status !== 'pending');
  const payload = {
    version: 3,
    exportedAt: new Date().toISOString(),
    group: state.activeGroup,
    total: rows.length,
    groups: allGroups,
    groupMeta: serializeGroupMeta(),
    results: rows.map((row) => ({
      input: row.raw,
      status: row.status,
      statusLabel: (STATUS_META[row.status] || STATUS_META.error).label,
      message: row.result?.message || '',
      source: row.result?.source || '',
      checkedAt: row.result?.checkedAt || '',
      lastSuccessAt: row.lastSuccessAt || '',
      todayViews: getMetricValue(row, 'todayViews'),
      todayVideoCount: getRowCrownInfo(row).todayVideoCount,
      hasCrown: getRowCrownInfo(row).hasCrown,
      note: row.note || '',
      links: row.links || '',
      history: Array.isArray(row.history) ? row.history : [],
      profile: row.result?.profile || null
    }))
  };
  downloadFile(
    JSON.stringify(payload, null, 2),
    `tiktok-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`,
    'application/json;charset=utf-8'
  );
  toast(`Đã sao lưu JSON (${totalAll} kênh kèm đầy đủ số liệu & lịch sử +/-)`);
}

async function importJsonFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    let incomingGroups = null;
    if (parsed?.groups && typeof parsed.groups === 'object') {
      incomingGroups = parsed.groups;
    } else if (Array.isArray(parsed?.results)) {
      const targetGroup = GROUPS.includes(parsed.group) ? parsed.group : state.activeGroup;
      incomingGroups = { [targetGroup]: parsed.results };
    }
    if (!incomingGroups) {
      toast('File JSON không đúng định dạng sao lưu', 'error');
      return;
    }
    let totalImported = 0;
    for (const group of GROUPS) {
      if (!Array.isArray(incomingGroups[group])) continue;
      const { rows } = mergeGroupRows(state.groups[group] || [], incomingGroups[group]);
      state.groups[group] = rows;
      state.groupMeta[group] = {
        lastCheckAt: parsed.groupMeta?.[group]?.lastCheckAt || computeGroupLastCheckAt(rows)
      };
      totalImported += incomingGroups[group].length;
    }
    state.bulkEditorOpen = getActiveRows().length === 0;
    syncTextareaFromRows();
    queuePersist(100, { flush: true });
    renderAll();
    toast(`Đã khôi phục thành công dữ liệu (${totalImported} kênh) kèm số liệu & lịch sử +/-`);
  } catch {
    toast('Không đọc được file sao lưu JSON', 'error');
  }
}

function clearActiveGroup() {
  if (state.running) {
    toast('Đang kiểm tra, vui lòng chờ xong rồi xóa', 'warn');
    return;
  }
  const rows = getActiveRows();
  const hasText = parseAccountLines($('accountsInput').value).length > 0;
  if (rows.length === 0 && !hasText) {
    toast(`Mục ${state.activeGroup} đang trống`, 'warn');
    return;
  }
  const ok = window.confirm(`Xóa toàn bộ danh sách và kết quả đã lưu của mục ${state.activeGroup}?`);
  if (!ok) return;
  state.groups[state.activeGroup] = [];
  state.groupMeta[state.activeGroup] = { lastCheckAt: '' };
  state.bulkEditorOpen = true;
  $('accountsInput').value = '';
  state.filter = 'all';
  state.search = '';
  $('searchInput').value = '';
  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.filter === 'all');
  });
  $('progressBox').classList.add('hidden');
  updateInputCounter();
  queuePersist(100, { allowDelete: true, flush: true, clearedGroup: state.activeGroup });
  renderAll();
  toast(`Đã xóa toàn bộ kênh trong mục ${state.activeGroup}`);
}

function loadExample() {
  if (state.running) {
    toast('Đang kiểm tra, vui lòng chờ xong', 'warn');
    return;
  }
  const samples = [
    '@tiktok',
    'https://www.tiktok.com/@mrbeast',
    'khaby.lame',
    '@nasa',
    'https://www.tiktok.com/@natgeo',
    'zzzz_nonexistent_1234'
  ].join('\n');
  if (getActiveRows().length > 0) {
    const ok = window.confirm(`Thay thế danh sách hiện tại của mục ${state.activeGroup} bằng danh sách ví dụ?`);
    if (!ok) return;
  }
  $('accountsInput').value = samples;
  syncRowsFromTextarea();
  queuePersist(200, { allowDelete: true, flush: true });
  renderAll();
  toast(`Đã nạp danh sách ví dụ vào mục ${state.activeGroup} — bấm Kiểm tra tất cả để thử`);
}

function bindEvents() {
  $('accountsInput').addEventListener('input', () => {
    syncRowsFromTextarea();
    queuePersist(450, { allowDelete: true });
    renderAll();
  });

  if ($('btnSyncNow')) {
    $('btnSyncNow').addEventListener('click', () => {
      void pullFromServer({ manual: true, forceCloud: true });
    });
  }

  $('btnStart').addEventListener('click', startCheck);
  $('btnRetryFailed').addEventListener('click', retryFailed);
  $('btnExample').addEventListener('click', loadExample);
  $('btnClear').addEventListener('click', clearActiveGroup);
  $('btnExportCsv').addEventListener('click', exportCsv);
  $('btnExportJson').addEventListener('click', exportJson);

  $('btnImportJson').addEventListener('click', () => {
    if (state.running) {
      toast('Đang kiểm tra, vui lòng chờ xong rồi khôi phục', 'warn');
      return;
    }
    $('importFileInput').value = '';
    $('importFileInput').click();
  });

  $('importFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importJsonFile(file);
  });

  $('btnToggleBulk').addEventListener('click', () => {
    if (getActiveRows().length === 0) return;
    state.bulkEditorOpen = !state.bulkEditorOpen;
    if (state.bulkEditorOpen) {
      syncTextareaFromRows();
    }
    renderInputPanelState();
    if (state.bulkEditorOpen) $('accountsInput').focus();
  });

  $('btnQuickAdd').addEventListener('click', quickAddChannels);
  $('quickAddInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      quickAddChannels();
    }
  });

  $('groupSwitch').addEventListener('click', (e) => {
    const tab = e.target.closest('.group-tab');
    if (!tab) return;
    switchGroup(tab.dataset.group);
  });

  $('filterTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.filter-tab');
    if (!tab) return;
    state.filter = tab.dataset.filter || 'all';
    document.querySelectorAll('.filter-tab').forEach((el) => {
      el.classList.toggle('active', el === tab);
    });
    renderTable();
  });

  $('searchInput').addEventListener('input', (e) => {
    state.search = e.target.value || '';
    renderTable();
  });

  $('resultsBody').addEventListener('click', (e) => {
    const historyBtn = e.target.closest('.btn-history');
    if (historyBtn) {
      openHistoryModal(Number(historyBtn.dataset.rowId));
      return;
    }
    const recheckBtn = e.target.closest('.btn-recheck');
    if (recheckBtn) {
      recheckRow(Number(recheckBtn.dataset.rowId));
      return;
    }
    const deleteBtn = e.target.closest('.btn-delete-row');
    if (deleteBtn) {
      deleteRow(Number(deleteBtn.dataset.rowId));
    }
  });

  $('resultsBody').addEventListener('input', (e) => {
    const target = e.target;
    if (!target.classList.contains('row-note-input') && !target.classList.contains('row-links-input')) return;
    const row = getActiveRows().find((r) => r.id === Number(target.dataset.rowId));
    if (!row) return;
    const nowIso = new Date().toISOString();
    if (target.classList.contains('row-note-input')) {
      row.note = target.value;
      row.noteUpdatedAt = nowIso;
    } else {
      row.links = target.value;
      row.linksUpdatedAt = nowIso;
    }
    queuePersist(600, { flush: true });
  });

  $('resultsBody').addEventListener('focusout', () => {
    if (deferredSyncRender && !isUserEditingText()) {
      deferredSyncRender = false;
      syncTextareaFromRows();
      renderAll();
    }
  });

  $('accountsInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startCheck();
    }
  });

  $('btnCloseHistory').addEventListener('click', closeHistoryModal);
  $('historyModal').addEventListener('click', (e) => {
    if (e.target === $('historyModal')) closeHistoryModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('historyModal').classList.contains('hidden')) {
      closeHistoryModal();
    }
  });

  window.addEventListener('beforeunload', flushBeacon);
  window.addEventListener('pagehide', flushBeacon);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushBeacon();
    } else if (document.visibilityState === 'visible') {
      void pullFromServer({ manual: false, forceCloud: false });
    }
  });
  window.addEventListener('focus', () => {
    if (Date.now() - lastPullAt >= 10000) {
      void pullFromServer({ manual: false, forceCloud: false });
    }
  });

  const topBar = $('tableScrollTop');
  const wrap = $('tableWrap');
  const table = $('resultsTable');
  if (topBar && wrap) {
    let syncingFrom = null;
    topBar.addEventListener('scroll', () => {
      if (syncingFrom === 'wrap') return;
      syncingFrom = 'top';
      wrap.scrollLeft = topBar.scrollLeft;
      requestAnimationFrame(() => {
        if (syncingFrom === 'top') syncingFrom = null;
      });
    });
    wrap.addEventListener('scroll', () => {
      if (syncingFrom === 'top') return;
      syncingFrom = 'wrap';
      topBar.scrollLeft = wrap.scrollLeft;
      requestAnimationFrame(() => {
        if (syncingFrom === 'wrap') syncingFrom = null;
      });
    });
    window.addEventListener('resize', syncTableScrollWidth);
    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(syncTableScrollWidth);
      ro.observe(wrap);
      if (table) ro.observe(table);
    }
  }
}

function hydrateInstantFromLocal() {
  const localData = loadLocal();
  const countFrom = (groups) => GROUPS.reduce((sum, g) => sum + (Array.isArray(groups?.[g]) ? groups[g].length : 0), 0);
  const localCount = countFrom(localData?.groups);
  if (localData?.activeGroup && GROUPS.includes(localData.activeGroup)) {
    state.activeGroup = localData.activeGroup;
  }
  if (typeof localData?.serverRevision === 'number' && localData.serverRevision > 0) {
    serverRevision = localData.serverRevision;
  }
  if (localCount > 0) {
    hydrateGroups(localData.groups, localData.groupMeta || null);
    state.bulkEditorOpen = getActiveRows().length === 0;
    setSaveStatus('saved', `Đã tải ngay ${localCount} kênh đã lưu`);
  } else {
    hydrateGroups({});
    state.bulkEditorOpen = true;
    setSaveStatus('saved', 'Đang tải dữ liệu đồng bộ...');
  }
  syncTextareaFromRows();
  renderAll();
}

async function pullFromServer({ manual = false, forceCloud = false } = {}) {
  if (pullInFlight) return;
  if (state.running) {
    if (manual) toast('Đang chạy kiểm tra, vui lòng chờ xong rồi đồng bộ', 'warn');
    return;
  }
  if (!manual && dataVersion > savedVersion) return;
  if (!manual && Date.now() - lastPullAt < 8000) return;

  pullInFlight = true;
  lastPullAt = Date.now();
  const syncBtn = $('btnSyncNow');
  if (manual && syncBtn) {
    syncBtn.disabled = true;
    syncBtn.classList.add('spinning');
  }

  try {
    const params = new URLSearchParams();
    if (forceCloud) params.set('refresh', '1');
    else if (!manual && serverRevision > 0) params.set('since', String(serverRevision));
    const qs = params.toString();
    const res = await fetch(`/api/channels${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
    if (!res.ok) throw new Error('sync failed');
    const serverData = await res.json();
    if (serverData?.storage) storageInfo = serverData.storage;
    if (serverData?.unchanged) {
      if (manual) {
        updateStorageStatusLabel(`Đã là bản mới nhất lúc ${new Date().toLocaleTimeString('vi-VN')}`);
        toast('Dữ liệu hiện tại đã là bản mới nhất');
      }
      return;
    }
    if (!serverData?.groups) return;

    const countFrom = (groups) => GROUPS.reduce((sum, g) => sum + (Array.isArray(groups?.[g]) ? groups[g].length : 0), 0);
    const serverCount = countFrom(serverData.groups);
    const localCount = countFrom(state.groups);

    if (serverCount === 0 && localCount > 0) {
      await persistNow({ flush: true });
      if (manual) toast(`Đã đồng bộ ${localCount} kênh từ thiết bị này lên máy chủ`);
      return;
    }

    const preferServerList = typeof serverData.revision === 'number' && serverData.revision > serverRevision;
    const changed = applyCanonicalServerState(serverData, { preferServerList, allowRender: true });
    const totalCount = countFrom(state.groups);
    updateStorageStatusLabel(
      totalCount > 0
        ? `Đã đồng bộ ${totalCount} kênh • ${new Date().toLocaleTimeString('vi-VN')}`
        : 'Nhập ID 1 lần — tự động đồng bộ mọi thiết bị'
    );
    if (manual) {
      toast(changed ? `Đã cập nhật dữ liệu mới nhất (${totalCount} kênh)` : `Đã đồng bộ xong (${totalCount} kênh)`);
    }
  } catch {
    if (manual) toast('Không kết nối được máy chủ để đồng bộ', 'error');
  } finally {
    pullInFlight = false;
    if (syncBtn) {
      syncBtn.disabled = false;
      syncBtn.classList.remove('spinning');
    }
  }
}

async function syncWithServerOnStartup() {
  let serverData = null;
  try {
    const res = await fetch('/api/channels', { cache: 'no-store' });
    if (res.ok) serverData = await res.json();
  } catch {
    serverData = null;
  }

  lastPullAt = Date.now();
  const countFrom = (groups) => GROUPS.reduce((sum, g) => sum + (Array.isArray(groups?.[g]) ? groups[g].length : 0), 0);
  const localCountBefore = countFrom(state.groups);

  if (!serverData?.groups) {
    if (localCountBefore > 0) {
      setSaveStatus('error', `Đang dùng ${localCountBefore} kênh lưu trên trình duyệt`);
    }
    return;
  }

  if (serverData.storage) storageInfo = serverData.storage;
  const serverRev = typeof serverData.revision === 'number' ? serverData.revision : 0;
  const serverIsNewer = serverRev > serverRevision && !userMutatedBeforeSync;
  if (serverRev > serverRevision) serverRevision = serverRev;

  let anyLocalChange = false;
  let anyServerPushNeeded = false;

  for (const group of GROUPS) {
    const serverList = Array.isArray(serverData.groups[group]) ? serverData.groups[group] : [];
    const localRows = state.groups[group] || [];
    if (serverIsNewer && serverList.length > 0 && localRows.length === 0) {
      state.groups[group] = serverList.map(buildRowFromRawItem).filter(Boolean);
      anyLocalChange = true;
    } else {
      const { rows, changedLocal, needsServerPush } = mergeGroupRows(localRows, serverList);
      state.groups[group] = rows;
      if (changedLocal) anyLocalChange = true;
      if (needsServerPush) anyServerPushNeeded = true;
    }
    const serverLast = serverData.groupMeta?.[group]?.lastCheckAt || '';
    const localLast = state.groupMeta[group]?.lastCheckAt || computeGroupLastCheckAt(state.groups[group]);
    state.groupMeta[group] = {
      lastCheckAt: (Date.parse(serverLast) || 0) > (Date.parse(localLast) || 0) ? serverLast : localLast
    };
  }

  const totalCount = countFrom(state.groups);
  if (anyLocalChange) {
    if (!userMutatedBeforeSync) {
      state.bulkEditorOpen = getActiveRows().length === 0;
    }
    saveLocal();
    syncTextareaFromRows();
    renderAll();
  }

  if (anyServerPushNeeded && totalCount > 0) {
    setSaveStatus('saving', 'Đang đồng bộ dữ liệu lên máy chủ...');
    await persistNow({ flush: true });
  } else if (totalCount > 0) {
    updateStorageStatusLabel(`Đã đồng bộ ${totalCount} kênh`);
  } else {
    updateStorageStatusLabel('Nhập ID 1 lần — tự động đồng bộ mọi thiết bị');
  }
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) throw new Error('bad');
    const data = await res.json();
    if (data?.maxAccounts) $('inputCounter').title = `Tối đa ${data.maxAccounts} kênh mỗi mục`;
    if (data?.storage) storageInfo = data.storage;
  } catch {
    $('serviceText').textContent = 'Mất kết nối máy chủ';
  }
}

bindEvents();
hydrateInstantFromLocal();
syncWithServerOnStartup();
checkHealth();
setInterval(() => {
  if (document.visibilityState === 'visible') {
    void pullFromServer({ manual: false, forceCloud: false });
  }
}, SYNC_POLL_INTERVAL_MS);
