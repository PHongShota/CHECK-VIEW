const GROUPS = ['BKT', 'Mexico'];
const MAX_ACCOUNTS = 50;
const CONCURRENCY = 5;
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

const state = {
  groups: { BKT: [], Mexico: [] },
  activeGroup: 'BKT',
  filter: 'all',
  search: '',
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

function shortenNumber(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace('.', ',')}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace('.', ',')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace('.', ',')}K`;
  return n.toLocaleString('vi-VN');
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
  }, 3200);
}

function setSaveStatus(kind, text) {
  const box = $('saveStatus');
  const label = $('saveStatusText');
  if (!box || !label) return;
  box.classList.toggle('saving', kind === 'saving');
  box.classList.toggle('error', kind === 'error');
  label.textContent = text;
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

function parseAccountLines(text) {
  const parts = String(text || '')
    .split(/[\n\r,;]+/)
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
  return {
    checkedAt: String(snap.checkedAt || ''),
    followers: numOrNull(snap.followers),
    likes: numOrNull(snap.likes),
    videos: numOrNull(snap.videos),
    following: numOrNull(snap.following),
    recentViews5: numOrNull(snap.recentViews5)
  };
}

function snapshotFromResult(result) {
  if (!result || !result.profile) return null;
  const p = result.profile;
  return {
    checkedAt: String(result.checkedAt || ''),
    followers: numOrNull(p.followers),
    likes: numOrNull(p.likes),
    videos: numOrNull(p.videos),
    following: numOrNull(p.following),
    recentViews5: numOrNull(result.recentViews5)
  };
}

function normalizeHistory(item, result) {
  const arr = Array.isArray(item?.history)
    ? item.history.map(normalizeSnapshot).filter(Boolean)
    : [];
  if (arr.length === 0 && result?.profile) {
    const seed = snapshotFromResult(result);
    if (seed) arr.push(seed);
  }
  return arr.slice(-100);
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
  const status = normalizeStatus(result.status || row?.status);
  if (status === 'pending') return null;
  return {
    input: result.input || row?.raw || '',
    username: result.username || row?.username || '',
    status,
    message: result.message || '',
    profile: result.profile || null,
    recentViews5: result.recentViews5 ?? null,
    source: result.source || '',
    limited: Boolean(result.limited),
    checkedAt: result.checkedAt || ''
  };
}

function hydrateGroups(rawGroups) {
  for (const group of GROUPS) {
    const list = Array.isArray(rawGroups?.[group]) ? rawGroups[group] : [];
    const seen = new Set();
    const rows = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const raw = String(item.raw || item.input || '').trim();
      if (!raw) continue;
      const key = String(item.username || clientExtractKey(raw) || raw).trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const status = normalizeStatus(item.status);
      const result = normalizeSavedResult(item.result, { raw, username: item.username, status });
      rows.push({
        id: state.nextRowId++,
        raw,
        username: String(item.username || result?.username || clientExtractKey(raw) || ''),
        status: result ? result.status : (status === 'pending' ? 'pending' : status),
        result,
        note: String(item.note || ''),
        links: String(item.links || ''),
        history: normalizeHistory(item, result)
      });
      if (rows.length >= MAX_ACCOUNTS) break;
    }
    state.groups[group] = rows;
  }
}

function serializeRow(row) {
  const status = normalizeStatus(row.status);
  return {
    raw: row.raw,
    username: row.username || row.result?.username || clientExtractKey(row.raw),
    status,
    result: status === 'pending' ? null : row.result || null,
    note: row.note || '',
    links: row.links || '',
    history: Array.isArray(row.history) ? row.history.slice(-100) : []
  };
}

function serializeGroups() {
  const groups = {};
  for (const group of GROUPS) {
    groups[group] = (state.groups[group] || []).map(serializeRow);
  }
  return groups;
}

function saveLocal() {
  try {
    localStorage.setItem(
      LOCAL_KEY,
      JSON.stringify({
        groups: serializeGroups(),
        activeGroup: state.activeGroup,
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

function queuePersist(delay = 450) {
  dataVersion += 1;
  setSaveStatus('saving', 'Đang lưu...');
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void persistNow();
  }, delay);
}

function persistNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  saveLocal();
  const version = dataVersion;
  const snapshot = serializeGroups();
  persistChain = persistChain
    .catch(() => {})
    .then(async () => {
      try {
        const res = await fetch('/api/channels', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groups: snapshot })
        });
        if (!res.ok) throw new Error('save failed');
        if (version > savedVersion) savedVersion = version;
        if (savedVersion >= dataVersion) {
          setSaveStatus('saved', `Đã lưu lúc ${new Date().toLocaleTimeString('vi-VN')}`);
        }
      } catch {
        setSaveStatus('error', 'Đã lưu trên trình duyệt (chưa đồng bộ máy chủ)');
      }
    });
  return persistChain;
}

function flushBeacon() {
  if (dataVersion <= savedVersion) return;
  saveLocal();
  try {
    const blob = new Blob([JSON.stringify({ groups: serializeGroups() })], { type: 'application/json' });
    navigator.sendBeacon('/api/channels', blob);
  } catch {
    return;
  }
}

function updateInputCounter() {
  const rawText = $('accountsInput').value;
  const accounts = parseAccountLines(rawText);
  const counter = $('inputCounter');
  const over = accounts.length > MAX_ACCOUNTS;
  counter.textContent = over
    ? `${accounts.length} / ${MAX_ACCOUNTS} kênh (vượt giới hạn)`
    : `${accounts.length} / ${MAX_ACCOUNTS} kênh`;
  counter.classList.toggle('full', accounts.length >= MAX_ACCOUNTS);
  if (over && !state.overflowWarned) {
    state.overflowWarned = true;
    toast(`Tối đa ${MAX_ACCOUNTS} kênh mỗi mục — chỉ ${MAX_ACCOUNTS} kênh đầu tiên được lưu`, 'warn');
  }
  if (!over) state.overflowWarned = false;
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
      result: null,
      note: '',
      links: '',
      history: []
    };
  });
  state.groups[state.activeGroup] = rows;
  updateInputCounter();
}

function computeCounts(rows = getActiveRows()) {
  const counts = { total: rows.length, ok: 0, private: 0, issue: 0, pending: 0, completed: 0 };
  for (const row of rows) {
    const s = row.status || 'pending';
    if (s === 'ok') counts.ok += 1;
    else if (s === 'private') counts.private += 1;
    else if (s === 'not_found' || s === 'banned' || s === 'invalid' || s === 'error') counts.issue += 1;
    else counts.pending += 1;
    if (s !== 'pending' && s !== 'checking') counts.completed += 1;
  }
  return counts;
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
  const hasCompleted = c.completed > 0;
  $('btnExportCsv').disabled = !hasCompleted;
  $('btnExportJson').disabled = !hasCompleted;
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
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  const profile = row.result?.profile;
  const haystack = [
    row.raw,
    row.username,
    profile?.username,
    profile?.nickname,
    row.result?.message,
    row.result?.source
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

function statusBadgeHtml(row) {
  const s = row.status || 'pending';
  const meta = STATUS_META[s] || STATUS_META.pending;
  const titleParts = [];
  if (row.result?.message) titleParts.push(row.result.message);
  if (row.result?.source) titleParts.push(`Nguồn: ${SOURCE_LABEL[row.result.source] || row.result.source}`);
  if (row.result?.checkedAt) titleParts.push(formatTime(row.result.checkedAt));
  const title = titleParts.join(' • ');
  return `<span class="status-badge ${meta.cls}"${title ? ` title="${escapeHtml(title)}"` : ''}>${escapeHtml(meta.label)}</span>`;
}

function channelCellHtml(row) {
  const profile = row.result?.profile;
  const username = profile?.username || row.username || clientExtractKey(row.raw) || '';
  const displayUser = username || row.raw || '(trống)';
  const nickname = profile?.nickname || '';
  const initial = (displayUser.replace(/^@/, '')[0] || '?').toUpperCase();
  const avatar = profile?.avatar
    ? `<img src="${escapeHtml(profile.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
    : '';
  const verified = profile?.verified ? '<span class="verified-badge" title="Đã xác minh">✔</span>' : '';
  const handle = username
    ? `<a class="channel-handle" href="https://www.tiktok.com/@${encodeURIComponent(username)}" target="_blank" rel="noopener noreferrer">@${escapeHtml(username)}</a>`
    : `<span class="channel-handle">${escapeHtml(row.raw)}</span>`;
  const nameLine = nickname && nickname.toLowerCase() !== username.toLowerCase()
    ? `<div class="channel-name">${escapeHtml(nickname)}${verified}</div>`
    : `<div class="channel-name">@${escapeHtml(displayUser.replace(/^@/, ''))}${verified}</div>`;
  return `
    <div class="channel-cell">
      <div class="avatar${profile?.verified ? ' verified' : ''}">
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

function getMetricValue(row, key) {
  let value = null;
  if (key === 'recentViews5') value = numOrNull(row.result?.recentViews5);
  else if (row.result?.profile) value = numOrNull(row.result.profile[key]);
  if (value !== null) return value;
  const history = Array.isArray(row.history) ? row.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    const hv = numOrNull(history[i][key]);
    if (hv !== null) return hv;
  }
  return null;
}

function getMetricDelta(row, key) {
  const history = Array.isArray(row.history) ? row.history : [];
  let currIdx = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    if (numOrNull(history[i][key]) !== null) {
      currIdx = i;
      break;
    }
  }
  if (currIdx <= 0) return null;
  const curr = numOrNull(history[currIdx][key]);
  for (let i = currIdx - 1; i >= 0; i--) {
    const prev = numOrNull(history[i][key]);
    if (prev !== null) return curr - prev;
  }
  return null;
}

function metricCellHtml(row, key, label) {
  const rawVal = getMetricValue(row, key);
  if (rawVal === null || rawVal === undefined) {
    return '<td class="num metric-cell"><span class="num-val dim">—</span></td>';
  }
  const value = Number(rawVal) || 0;
  const delta = getMetricDelta(row, key);
  let deltaHtml = '';
  let title = `${label}: ${formatNumber(value)}`;
  if (delta !== null) {
    const cls = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
    const sign = delta > 0 ? '+' : delta < 0 ? '-' : '';
    const abs = Math.abs(delta);
    deltaHtml = `<span class="metric-delta ${cls}" title="So với lần kiểm tra trước">${sign}${formatNumber(abs)}</span>`;
    title += ` (lần trước: ${formatNumber(value - delta)})`;
  }
  return `
    <td class="num metric-cell" title="${escapeHtml(title)}">
      <div class="metric-stack">
        <span class="num-val${key === 'recentViews5' ? ' views-val' : ''}">${formatNumber(value)}</span>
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
  const openLink = username
    ? `<a class="icon-btn" href="https://www.tiktok.com/@${encodeURIComponent(username)}" target="_blank" rel="noopener noreferrer" title="Mở kênh TikTok">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>
      </a>`
    : '';
  return `
    <td class="col-action">
      <div class="row-actions">
        ${openLink}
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
      empty.querySelector('p').innerHTML = 'Dán danh sách kênh TikTok ở ô phía trên rồi bấm <strong>Kiểm tra tất cả</strong>. Danh sách và kết quả sẽ được tự động ghi nhớ.';
    }
    return;
  }
  empty.classList.add('hidden');
  tbody.innerHTML = visible
    .map((row, i) => {
      return `
        <tr data-row-id="${row.id}">
          <td class="col-index">${i + 1}</td>
          <td>${channelCellHtml(row)}</td>
          <td>${statusBadgeHtml(row)}</td>
          ${metricCellHtml(row, 'followers', 'Followers')}
          ${metricCellHtml(row, 'likes', 'Likes')}
          ${metricCellHtml(row, 'videos', 'Video')}
          ${metricCellHtml(row, 'following', 'Following')}
          ${metricCellHtml(row, 'recentViews5', 'Tổng view 5 video gần nhất')}
          ${noteInputCellHtml(row)}
          ${linksInputCellHtml(row)}
          ${actionCellHtml(row)}
        </tr>
      `;
    })
    .join('');
}

function renderAll() {
  renderGroupTabs();
  renderStats();
  renderProgress();
  updateServicePill();
  renderTable();
}

async function fetchCheck(raw, force = true) {
  try {
    const res = await fetch(`/api/check?username=${encodeURIComponent(raw)}&force=${force ? '1' : '0'}`);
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
  const prevViews5 = prevResult?.recentViews5;
  const nextResult = { ...(data || {}) };
  if (!nextResult.profile && prevProfile) {
    nextResult.profile = prevProfile;
    if (nextResult.recentViews5 === null || nextResult.recentViews5 === undefined) {
      nextResult.recentViews5 = prevViews5 ?? null;
    }
  } else if (nextResult.profile && prevProfile) {
    nextResult.profile = { ...nextResult.profile };
    for (const key of ['followers', 'following', 'likes', 'videos', 'avatar', 'signature', 'verified', 'private']) {
      if (nextResult.profile[key] === null || nextResult.profile[key] === undefined) {
        nextResult.profile[key] = prevProfile[key];
      }
    }
    if (nextResult.recentViews5 === null || nextResult.recentViews5 === undefined) {
      nextResult.recentViews5 = prevViews5 ?? null;
    }
  }
  row.result = nextResult;
  row.status = normalizeStatus(data?.status || 'error');
  if (row.status === 'pending') row.status = 'error';
  if (data?.username) row.username = data.username;
  if (data?.profile?.username) row.username = data.profile.username;

  const snapshot = snapshotFromResult(data);
  const hasMetric = snapshot && ['followers', 'likes', 'videos', 'following', 'recentViews5'].some((k) => snapshot[k] !== null);
  if (hasMetric) {
    row.history = Array.isArray(row.history) ? row.history : [];
    row.history.push(snapshot);
    if (row.history.length > 100) row.history = row.history.slice(-100);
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
      row.status = 'checking';
      renderAll();
      const data = await fetchCheck(row.raw, true);
      if (token !== state.runToken) return;
      applyResult(row, data);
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
    if (token === state.runToken) {
      state.running = false;
      state.runGroup = null;
      $('btnStart').disabled = false;
      setGroupSwitchDisabled(false);
      renderAll();
      await persistNow();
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
  queuePersist(200);
  runRows(state.activeGroup, getActiveRows());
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
  state.groups[state.activeGroup] = rows.filter((r) => r.id !== rowId);
  syncTextareaFromRows();
  queuePersist(150);
  renderAll();
  toast(`Đã xóa kênh ${row.username ? `@${row.username}` : row.raw} khỏi mục ${state.activeGroup}`);
}

function switchGroup(group) {
  if (!GROUPS.includes(group) || group === state.activeGroup) return;
  if (state.running) {
    toast(`Đang kiểm tra mục ${state.runGroup || state.activeGroup}, vui lòng chờ xong rồi chuyển mục`, 'warn');
    return;
  }
  syncRowsFromTextarea();
  state.activeGroup = group;
  state.filter = 'all';
  state.search = '';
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

function exportCsv() {
  const rows = getActiveRows().filter((r) => r.status !== 'pending' && r.status !== 'checking');
  if (rows.length === 0) {
    toast('Chưa có kết quả để xuất', 'warn');
    return;
  }
  const header = [
    'STT', 'Nhóm', 'Username', 'Nickname', 'Trạng thái', 'Followers', 'Likes', 'Video', 'Following',
    'Tổng view 5 video gần nhất', 'Xác minh', 'Riêng tư', 'Note ghi chú', 'Link kênh cần note', 'Thông báo', 'Nguồn', 'Link hồ sơ', 'Thời gian kiểm tra'
  ];
  const lines = rows.map((row, i) => {
    const p = row.result?.profile;
    const statusLabel = (STATUS_META[row.status] || STATUS_META.error).label;
    const username = p?.username || row.username || clientExtractKey(row.raw);
    return [
      i + 1,
      state.activeGroup,
      username,
      p?.nickname || '',
      statusLabel,
      p ? p.followers : '',
      p ? p.likes : '',
      p ? p.videos : '',
      p ? p.following : '',
      row.result?.recentViews5 ?? '',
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
  const rows = getActiveRows().filter((r) => r.status !== 'pending' && r.status !== 'checking');
  if (rows.length === 0) {
    toast('Chưa có kết quả để xuất', 'warn');
    return;
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    group: state.activeGroup,
    total: rows.length,
    results: rows.map((row) => ({
      input: row.raw,
      status: row.status,
      statusLabel: (STATUS_META[row.status] || STATUS_META.error).label,
      message: row.result?.message || '',
      source: row.result?.source || '',
      checkedAt: row.result?.checkedAt || '',
      recentViews5: row.result?.recentViews5 ?? null,
      note: row.note || '',
      links: row.links || '',
      history: Array.isArray(row.history) ? row.history : [],
      profile: row.result?.profile || null
    }))
  };
  downloadFile(JSON.stringify(payload, null, 2), `tiktok-check-${state.activeGroup.toLowerCase()}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`, 'application/json;charset=utf-8');
  toast(`Đã xuất JSON ${rows.length} kênh của mục ${state.activeGroup}`);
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
  $('accountsInput').value = '';
  state.filter = 'all';
  state.search = '';
  $('searchInput').value = '';
  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.filter === 'all');
  });
  $('progressBox').classList.add('hidden');
  updateInputCounter();
  queuePersist(100);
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
  queuePersist(200);
  renderAll();
  toast(`Đã nạp danh sách ví dụ vào mục ${state.activeGroup} — bấm Kiểm tra tất cả để thử`);
}

function bindEvents() {
  $('accountsInput').addEventListener('input', () => {
    syncRowsFromTextarea();
    queuePersist();
    renderAll();
  });

  $('btnStart').addEventListener('click', startCheck);
  $('btnRetryFailed').addEventListener('click', retryFailed);
  $('btnExample').addEventListener('click', loadExample);
  $('btnClear').addEventListener('click', clearActiveGroup);
  $('btnExportCsv').addEventListener('click', exportCsv);
  $('btnExportJson').addEventListener('click', exportJson);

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
    if (target.classList.contains('row-note-input')) row.note = target.value;
    else row.links = target.value;
    queuePersist(600);
  });

  $('accountsInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startCheck();
    }
  });

  window.addEventListener('beforeunload', flushBeacon);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && dataVersion > savedVersion) {
      flushBeacon();
    }
  });
}

async function loadSavedData() {
  let serverData = null;
  try {
    const res = await fetch('/api/channels');
    if (res.ok) serverData = await res.json();
  } catch {
    serverData = null;
  }
  const localData = loadLocal();
  const countFrom = (groups) => GROUPS.reduce((sum, g) => sum + (Array.isArray(groups?.[g]) ? groups[g].length : 0), 0);
  const serverCount = countFrom(serverData?.groups);
  const localCount = countFrom(localData?.groups);
  if (serverCount > 0) {
    hydrateGroups(serverData.groups);
    if (localData?.activeGroup && GROUPS.includes(localData.activeGroup)) {
      state.activeGroup = localData.activeGroup;
    }
    dataVersion = 0;
    savedVersion = 0;
    setSaveStatus('saved', `Đã tải dữ liệu đã lưu (${serverCount} kênh)`);
  } else if (localCount > 0) {
    hydrateGroups(localData.groups);
    if (localData?.activeGroup && GROUPS.includes(localData.activeGroup)) {
      state.activeGroup = localData.activeGroup;
    }
    setSaveStatus('saved', `Đã khôi phục từ trình duyệt (${localCount} kênh)`);
    queuePersist(0);
  } else {
    hydrateGroups({});
    setSaveStatus('saved', 'Danh sách sẽ tự động được ghi nhớ');
  }
  syncTextareaFromRows();
  renderAll();
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) throw new Error('bad');
    const data = await res.json();
    if (data?.maxAccounts) $('inputCounter').title = `Tối đa ${data.maxAccounts} kênh mỗi mục`;
  } catch {
    $('serviceText').textContent = 'Mất kết nối máy chủ';
  }
}

bindEvents();
renderAll();
loadSavedData();
checkHealth();
