const MAX_ACCOUNTS = 50;
const CONCURRENCY = 5;
const STORAGE_KEY = 'tiktok_checker_input_v1';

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

const SOURCE_LABEL = {
  tiktok: 'TikTok',
  tikwm: 'Nguồn phụ',
  oembed: 'oEmbed'
};

const state = {
  rows: [],
  filter: 'all',
  search: '',
  running: false,
  runToken: 0,
  nextRowId: 1
};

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

function clientExtractKey(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  const atMatch = text.match(/tiktok\.com\/@([a-zA-Z0-9._]+)/i);
  if (atMatch) return atMatch[1].toLowerCase();
  text = text.replace(/^@+/, '').split(/[/?#\s]/)[0];
  return text.toLowerCase();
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

function updateInputCounter() {
  const accounts = parseAccountLines($('accountsInput').value);
  const counter = $('inputCounter');
  counter.textContent = `${accounts.length} / ${MAX_ACCOUNTS} kênh`;
  counter.classList.toggle('full', accounts.length >= MAX_ACCOUNTS);
}

function saveInput() {
  try {
    localStorage.setItem(STORAGE_KEY, $('accountsInput').value);
  } catch {
    return;
  }
}

function restoreInput() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) $('accountsInput').value = saved;
  } catch {
    return;
  }
}

function getStatus(row) {
  return row.status || 'pending';
}

function computeCounts() {
  const counts = { total: state.rows.length, ok: 0, private: 0, issue: 0, pending: 0, completed: 0 };
  for (const row of state.rows) {
    const s = getStatus(row);
    if (s === 'ok') counts.ok += 1;
    else if (s === 'private') counts.private += 1;
    else if (s === 'not_found' || s === 'banned' || s === 'invalid' || s === 'error') counts.issue += 1;
    else counts.pending += 1;
    if (s !== 'pending' && s !== 'checking') counts.completed += 1;
  }
  return counts;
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
  const hasIssue = state.rows.some((r) => ['error', 'not_found', 'banned', 'invalid'].includes(getStatus(r)));
  $('btnRetryFailed').disabled = state.running || !hasIssue;
}

function renderProgress() {
  const box = $('progressBox');
  if (!state.running && state.rows.length === 0) {
    box.classList.add('hidden');
    return;
  }
  if (!state.running) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const c = computeCounts();
  const pct = c.total ? Math.round((c.completed / c.total) * 100) : 0;
  $('progressBar').style.width = `${pct}%`;
  $('progressCount').textContent = `${c.completed} / ${c.total}`;
  $('progressLabel').textContent =
    c.completed >= c.total ? 'Đã kiểm tra xong toàn bộ danh sách' : `Đang kiểm tra... (${pct}%)`;
}

function updateServicePill() {
  const pill = $('servicePill');
  const text = $('serviceText');
  pill.classList.toggle('busy', state.running);
  pill.classList.toggle('done', !state.running && computeCounts().completed > 0);
  text.textContent = state.running ? 'Đang kiểm tra' : 'Sẵn sàng';
}

function rowMatchesFilter(row) {
  const s = getStatus(row);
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
  const s = getStatus(row);
  const meta = STATUS_META[s] || STATUS_META.pending;
  return `<span class="status-badge ${meta.cls}">${escapeHtml(meta.label)}</span>`;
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

function statsCellHtml(row, key) {
  const profile = row.result?.profile;
  const s = getStatus(row);
  if (!profile || (s !== 'ok' && s !== 'private')) {
    return '<td class="num"><span class="num-val dim">—</span></td>';
  }
  const rawVal = profile[key];
  if (rawVal === null || rawVal === undefined) {
    return '<td class="num"><span class="num-val dim">—</span></td>';
  }
  const value = Number(rawVal) || 0;
  const title = formatNumber(value);
  return `<td class="num" title="${title}"><span class="num-val">${shortenNumber(value)}</span></td>`;
}

function noteCellHtml(row) {
  const result = row.result;
  if (!result) {
    return '<td class="note-cell"><span class="note-sub">Chưa kiểm tra</span></td>';
  }
  const source = SOURCE_LABEL[result.source] || result.source || '';
  const time = formatTime(result.checkedAt);
  const subParts = [];
  if (source) subParts.push(`Nguồn: ${escapeHtml(source)}`);
  if (time) subParts.push(time);
  const msg = result.message || (getStatus(row) === 'ok' ? 'Kênh hoạt động bình thường' : '');
  return `
    <td class="note-cell">
      <span>${escapeHtml(msg)}</span>
      ${subParts.length ? `<span class="note-sub">${subParts.join(' • ')}</span>` : ''}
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
      </div>
    </td>
  `;
}

function renderTable() {
  const tbody = $('resultsBody');
  const empty = $('emptyState');
  const visible = state.rows.filter(rowMatchesFilter);
  if (visible.length === 0) {
    tbody.innerHTML = '';
    empty.classList.remove('hidden');
    if (state.rows.length > 0) {
      empty.querySelector('h3').textContent = 'Không có kênh nào khớp bộ lọc';
      empty.querySelector('p').textContent = 'Thử đổi bộ lọc hoặc xóa ô tìm kiếm để xem các kênh khác.';
    } else {
      empty.querySelector('h3').textContent = 'Chưa có kết quả kiểm tra';
      empty.querySelector('p').innerHTML = 'Dán danh sách kênh TikTok ở ô phía trên rồi bấm <strong>Kiểm tra tất cả</strong>. Kết quả sẽ hiện dần theo từng kênh.';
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
          ${statsCellHtml(row, 'followers')}
          ${statsCellHtml(row, 'likes')}
          ${statsCellHtml(row, 'videos')}
          ${statsCellHtml(row, 'following')}
          ${noteCellHtml(row)}
          ${actionCellHtml(row)}
        </tr>
      `;
    })
    .join('');
}

function renderAll() {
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
  row.result = data;
  row.status = data?.status || 'error';
  if (data?.username) row.username = data.username;
  if (data?.profile?.username) row.username = data.profile.username;
}

async function runRows(targets) {
  if (state.running) return;
  const list = targets.filter(Boolean);
  if (list.length === 0) {
    toast('Không có kênh nào để kiểm tra', 'warn');
    return;
  }
  state.running = true;
  const token = ++state.runToken;
  for (const row of list) {
    row.status = 'pending';
    row.result = null;
  }
  renderAll();
  $('btnStart').disabled = true;
  $('btnRetryFailed').disabled = true;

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
      renderAll();
      await sleep(90);
    }
  };

  try {
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, () => worker());
    await Promise.all(workers);
  } finally {
    if (token === state.runToken) {
      state.running = false;
      $('btnStart').disabled = false;
      renderAll();
      const counts = computeCounts();
      toast(`Đã kiểm tra xong ${counts.total} kênh: ${counts.ok} hoạt động, ${counts.private} riêng tư, ${counts.issue} lỗi/không tồn tại`);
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
  const truncated = accounts.slice(0, MAX_ACCOUNTS);
  if (accounts.length > MAX_ACCOUNTS) {
    toast(`Tối đa ${MAX_ACCOUNTS} kênh mỗi lượt — đã lấy ${MAX_ACCOUNTS} kênh đầu tiên`, 'warn');
  }
  state.rows = truncated.map((raw) => ({
    id: state.nextRowId++,
    raw,
    username: clientExtractKey(raw),
    status: 'pending',
    result: null
  }));
  state.filter = 'all';
  state.search = '';
  $('searchInput').value = '';
  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.filter === 'all');
  });
  saveInput();
  runRows(state.rows);
}

function retryFailed() {
  const targets = state.rows.filter((row) =>
    ['error', 'not_found', 'banned', 'invalid'].includes(getStatus(row))
  );
  if (targets.length === 0) {
    toast('Không có kênh lỗi nào để kiểm tra lại', 'warn');
    return;
  }
  runRows(targets);
}

async function recheckRow(rowId) {
  if (state.running) {
    toast('Đang có lượt kiểm tra chạy, vui lòng chờ xong', 'warn');
    return;
  }
  const row = state.rows.find((r) => r.id === rowId);
  if (!row) return;
  runRows([row]);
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
  const rows = state.rows.filter((r) => getStatus(r) !== 'pending' && getStatus(r) !== 'checking');
  if (rows.length === 0) {
    toast('Chưa có kết quả để xuất', 'warn');
    return;
  }
  const header = [
    'STT', 'Username', 'Nickname', 'Trạng thái', 'Followers', 'Likes', 'Video', 'Following',
    'Xác minh', 'Riêng tư', 'Ghi chú', 'Nguồn', 'Link', 'Thời gian kiểm tra'
  ];
  const lines = rows.map((row, i) => {
    const p = row.result?.profile;
    const statusLabel = (STATUS_META[getStatus(row)] || STATUS_META.error).label;
    const username = p?.username || row.username || clientExtractKey(row.raw);
    return [
      i + 1,
      username,
      p?.nickname || '',
      statusLabel,
      p ? p.followers : '',
      p ? p.likes : '',
      p ? p.videos : '',
      p ? p.following : '',
      p?.verified ? 'Có' : 'Không',
      p?.private ? 'Có' : 'Không',
      row.result?.message || '',
      SOURCE_LABEL[row.result?.source] || row.result?.source || '',
      username ? `https://www.tiktok.com/@${username}` : '',
      row.result?.checkedAt || ''
    ].map(csvEscape).join(',');
  });
  const csv = `\uFEFF${header.join(',')}\n${lines.join('\n')}`;
  downloadFile(csv, `tiktok-check-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`, 'text/csv;charset=utf-8');
  toast(`Đã xuất CSV ${rows.length} kênh`);
}

function exportJson() {
  const rows = state.rows.filter((r) => getStatus(r) !== 'pending' && getStatus(r) !== 'checking');
  if (rows.length === 0) {
    toast('Chưa có kết quả để xuất', 'warn');
    return;
  }
  const payload = {
    exportedAt: new Date().toISOString(),
    total: rows.length,
    results: rows.map((row) => ({
      input: row.raw,
      status: getStatus(row),
      statusLabel: (STATUS_META[getStatus(row)] || STATUS_META.error).label,
      message: row.result?.message || '',
      source: row.result?.source || '',
      checkedAt: row.result?.checkedAt || '',
      profile: row.result?.profile || null
    }))
  };
  downloadFile(JSON.stringify(payload, null, 2), `tiktok-check-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`, 'application/json;charset=utf-8');
  toast(`Đã xuất JSON ${rows.length} kênh`);
}

function clearAll() {
  if (state.running) {
    state.runToken += 1;
    state.running = false;
    $('btnStart').disabled = false;
  }
  state.rows = [];
  state.filter = 'all';
  state.search = '';
  $('accountsInput').value = '';
  $('searchInput').value = '';
  document.querySelectorAll('.filter-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.filter === 'all');
  });
  $('progressBox').classList.add('hidden');
  saveInput();
  updateInputCounter();
  renderAll();
  toast('Đã xóa danh sách và kết quả');
}

function loadExample() {
  $('accountsInput').value = [
    '@tiktok',
    'https://www.tiktok.com/@mrbeast',
    'khaby.lame',
    '@nasa',
    'https://www.tiktok.com/@natgeo',
    'this_account_should_not_exist_98765'
  ].join('\n');
  updateInputCounter();
  saveInput();
  toast('Đã nạp danh sách ví dụ — bấm Kiểm tra tất cả để thử');
}

function bindEvents() {
  $('accountsInput').addEventListener('input', () => {
    updateInputCounter();
    saveInput();
  });

  $('btnStart').addEventListener('click', startCheck);
  $('btnRetryFailed').addEventListener('click', retryFailed);
  $('btnExample').addEventListener('click', loadExample);
  $('btnClear').addEventListener('click', clearAll);
  $('btnExportCsv').addEventListener('click', exportCsv);
  $('btnExportJson').addEventListener('click', exportJson);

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
    const btn = e.target.closest('.btn-recheck');
    if (!btn) return;
    recheckRow(Number(btn.dataset.rowId));
  });

  $('accountsInput').addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      startCheck();
    }
  });
}

async function checkHealth() {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) throw new Error('bad');
    const data = await res.json();
    if (data?.maxAccounts) $('inputCounter').title = `Tối đa ${data.maxAccounts} kênh mỗi lượt`;
  } catch {
    $('serviceText').textContent = 'Mất kết nối máy chủ';
  }
}

restoreInput();
updateInputCounter();
bindEvents();
renderAll();
checkHealth();
