import http from 'node:http';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'channels.json');
const PORT = Number(process.env.PORT) || 3000;
const MAX_ACCOUNTS = 50;
const MAX_HISTORY = 200;
const SAVED_GROUPS = ['BKT', 'Mexico'];
const VALID_STATUSES = new Set(['pending', 'checking', 'ok', 'private', 'not_found', 'banned', 'invalid', 'error']);
const USERNAME_RE = /^[a-zA-Z0-9._]{1,24}$/;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const CACHE_TTL_MS = 3 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 13000;
const DEFAULT_TZ_OFFSET_MINUTES = Number.isFinite(Number(process.env.TZ_OFFSET_MINUTES))
  ? Number(process.env.TZ_OFFSET_MINUTES)
  : -420; // UTC+7 (Asia/Ho_Chi_Minh)
const CROWN_VIEW_THRESHOLD = 1000;
const GITHUB_TOKEN = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
const GIST_ID_ENV = (process.env.GIST_ID || process.env.GITHUB_GIST_ID || '').trim();
const GIST_FILENAME = 'check-view-channels.json';
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = (process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const UPSTASH_KEY = (process.env.UPSTASH_REDIS_KEY || 'check-view:channels:v1').trim();
const JSONBIN_API_KEY = (process.env.JSONBIN_API_KEY || '').trim();
const JSONBIN_BIN_ID = (process.env.JSONBIN_BIN_ID || '').trim();
const IS_RENDER = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);
const resultCache = new Map();
const inflight = new Map();
let writeQueue = Promise.resolve();
let cloudWriteQueue = Promise.resolve();
let cloudFlushTimer = null;
let resolvedGistId = GIST_ID_ENV;
let lastCloudSyncAt = null;
let lastCloudError = null;
let lastCloudReadAt = 0;
let storeLoadPromise = null;
const memoryStore = {
  loaded: false,
  revision: 0,
  updatedAt: null,
  groups: { BKT: [], Mexico: [] },
  groupMeta: { BKT: { lastCheckAt: '' }, Mexico: { lastCheckAt: '' } }
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function compactNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function normalizeTzOffset(raw) {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_TZ_OFFSET_MINUTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < -840 || n > 720) return DEFAULT_TZ_OFFSET_MINUTES;
  return Math.trunc(n);
}

function getDateKeyForOffset(ms, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const shifted = new Date(ms - tzOffsetMinutes * 60_000);
  return shifted.toISOString().slice(0, 10);
}

function extractVideoCreateTimeSec(video) {
  if (!video || typeof video !== 'object') return null;
  const rawTs = video.createTime ?? video.create_time ?? video.createTimestamp;
  if (rawTs !== undefined && rawTs !== null && rawTs !== '') {
    const n = Number(rawTs);
    if (Number.isFinite(n) && n > 1_000_000_000) {
      return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
    }
  }
  const rawId = video.id ?? video.video_id ?? video.aweme_id;
  if (rawId !== undefined && rawId !== null) {
    const idStr = String(rawId).trim();
    if (/^\d{15,22}$/.test(idStr)) {
      try {
        const tsSec = Number(BigInt(idStr) >> 32n);
        if (tsSec >= 1_400_000_000 && tsSec <= 2_500_000_000) return tsSec;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function computeTodayVideoStats(videos, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const nowMs = Date.now();
  const todayDateKey = getDateKeyForOffset(nowMs, tzOffsetMinutes);
  if (!Array.isArray(videos)) {
    return {
      todayViews: null,
      todayVideoCount: null,
      todayMaxVideoViews: null,
      todayCrownCount: 0,
      hasCrown: false,
      todayDateKey
    };
  }

  const parsed = [];
  for (const v of videos) {
    if (!v || typeof v !== 'object') continue;
    const tsSec = extractVideoCreateTimeSec(v);
    if (!tsSec) continue;
    const tsMs = tsSec * 1000;
    const dateKey = getDateKeyForOffset(tsMs, tzOffsetMinutes);
    const views = compactNumber(v.playCount ?? v.play_count ?? v.stats?.playCount ?? 0);
    parsed.push({ tsMs, dateKey, views });
  }

  // 1. Prefer videos posted on calendar today (todayDateKey).
  let selectedDateKey = todayDateKey;
  let matched = parsed.filter((v) => v.dateKey === todayDateKey);

  // 2. If calendar today has 0 videos yet (e.g. past midnight or >24h before today's batch is posted),
  //    fall back to the channel's most recent posting date so views & crowns don't wipe to 0!
  if (matched.length === 0) {
    const valid = parsed.filter((v) => v.tsMs <= nowMs + 10 * 60 * 1000);
    if (valid.length > 0) {
      valid.sort((a, b) => b.tsMs - a.tsMs);
      selectedDateKey = valid[0].dateKey;
      matched = valid.filter((v) => v.dateKey === selectedDateKey);
    }
  }

  let todayViews = 0;
  let todayVideoCount = 0;
  let todayMaxVideoViews = 0;
  let todayCrownCount = 0;
  for (const v of matched) {
    todayViews += v.views;
    todayVideoCount += 1;
    if (v.views > todayMaxVideoViews) todayMaxVideoViews = v.views;
    if (v.views > CROWN_VIEW_THRESHOLD) todayCrownCount += 1;
  }
  return {
    todayViews,
    todayVideoCount,
    todayMaxVideoViews,
    todayCrownCount,
    hasCrown: todayCrownCount > 0,
    todayDateKey: selectedDateKey
  };
}

function extractUsername(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  text = text.replace(/^(https?:\/\/)?(www\.|m\.)?/i, '');
  const atMatch = text.match(/tiktok\.com\/@([a-zA-Z0-9._]+)/i);
  if (atMatch) return atMatch[1].toLowerCase();
  if (/^(vm|vt)\.tiktok\.com\//i.test(text)) return { shortLink: `https://${text}` };
  text = text.replace(/^@+/, '').split(/[/?#\s]/)[0];
  if (!text) return null;
  if (!USERNAME_RE.test(text)) return null;
  return text.toLowerCase();
}

async function resolveShortLink(link) {
  try {
    const res = await fetchWithTimeout(link, { method: 'GET', redirect: 'follow', headers: browserHeaders() }, 10000);
    const finalUrl = res.url || '';
    const m = finalUrl.match(/tiktok\.com\/@([a-zA-Z0-9._]+)/i);
    if (m) return m[1].toLowerCase();
  } catch {
    return null;
  }
  return null;
}

function browserHeaders(extra = {}) {
  return {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
    'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
    'Cache-Control': 'no-cache',
    Pragma: 'no-cache',
    ...extra
  };
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function extractScriptJson(html, id) {
  const re = new RegExp(
    `<script[^>]*id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/script>`,
    'i'
  );
  const m = html.match(re);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

function normalizeProfile(user, stats, fallbackUsername) {
  if (!user) return null;
  const username = String(user.uniqueId || user.unique_id || fallbackUsername || '').replace(/^@/, '');
  if (!username) return null;
  const nickname = String(user.nickname || username);
  const avatar = String(
    user.avatarLarger ||
      user.avatar_larger ||
      user.avatarMedium ||
      user.avatar_medium ||
      user.avatarThumbUrl ||
      user.avatarThumb ||
      user.avatar_thumb ||
      user.avatar ||
      ''
  );
  const isPrivate = Boolean(user.privateAccount ?? user.private_account ?? user.secret);
  const rawVideoCount = stats?.videoCount ?? stats?.video_count;
  return {
    username,
    nickname,
    avatar,
    verified: Boolean(user.verified),
    private: isPrivate,
    signature: String(user.signature || ''),
    followers: compactNumber(stats?.followerCount ?? stats?.follower_count),
    following: compactNumber(stats?.followingCount ?? stats?.following_count),
    likes: compactNumber(stats?.heartCount ?? stats?.heart ?? stats?.heart_count),
    videos: rawVideoCount === undefined || rawVideoCount === null ? null : compactNumber(rawVideoCount)
  };
}

function parseEmbedHtml(html, fallbackUsername, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const state = extractScriptJson(html, '__FRONTITY_CONNECT_STATE__');
  if (!state) return null;
  const data = state.state?.source?.data || state.source?.data || {};
  const key = Object.keys(data).find((k) => k.startsWith('/embed/@')) || `/embed/@${fallbackUsername}`;
  const entry = data[key];
  if (!entry) return null;
  const ui = entry.userInfo || {};
  if (entry.isError || !ui.id) {
    const code = Number(entry.errorCode);
    if (entry.isError && code === 10222) {
      return { privateAccount: true, errorCode: code };
    }
    if (entry.isError && [10202, 10221, 10223].includes(code)) {
      return { notFound: true, errorCode: code };
    }
    if (Number(entry.errorStatus) === 404) return { notFound: true, errorCode: code };
    return { error: true, errorCode: code, errorStatus: entry.errorStatus };
  }
  const profile = normalizeProfile(
    {
      uniqueId: ui.uniqueId || fallbackUsername,
      nickname: ui.nickname,
      avatarThumbUrl: ui.avatarThumbUrl || ui.avatarLarger || ui.avatarMedium,
      verified: ui.verified,
      privateAccount: ui.privateAccount,
      signature: ui.signature
    },
    {
      followerCount: ui.followerCount,
      followingCount: ui.followingCount,
      heartCount: ui.heartCount,
      videoCount: ui.videoCount
    },
    fallbackUsername
  );
  if (!profile) return { error: true, errorCode: Number(ui.code) || 0 };
  const videos = Array.isArray(entry.videoList) ? entry.videoList : null;
  const todayStats = computeTodayVideoStats(videos, tzOffsetMinutes);
  return { profile, ...todayStats };
}

function interpretEmbedHtml(html, username, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const parsed = parseEmbedHtml(html, username, tzOffsetMinutes);
  if (parsed?.profile) {
    const profile = parsed.profile;
    return {
      status: profile.private ? 'private' : 'ok',
      message: profile.private ? 'Kênh để riêng tư' : 'Kênh hoạt động bình thường',
      profile,
      todayViews: parsed.todayViews,
      todayVideoCount: parsed.todayVideoCount,
      todayMaxVideoViews: parsed.todayMaxVideoViews,
      todayCrownCount: parsed.todayCrownCount,
      hasCrown: parsed.hasCrown,
      todayDateKey: parsed.todayDateKey,
      source: 'tiktok'
    };
  }
  if (parsed?.privateAccount) {
    return {
      privateAccount: true,
      status: 'private',
      message: 'Kênh để riêng tư',
      profile: null,
      source: 'tiktok'
    };
  }
  if (parsed?.notFound) {
    return { notFound: true, reason: 'TikTok báo không tìm thấy kênh' };
  }
  if (parsed?.error) {
    return { blocked: true, reason: `TikTok trả lỗi ${parsed.errorCode || ''}`.trim() };
  }
  return null;
}

async function checkViaTikTokEmbed(username, attempt = 0, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const query = attempt === 0 ? '?lang=en' : `?lang=en&_r=${Date.now()}`;
  const url = `https://www.tiktok.com/embed/@${encodeURIComponent(username)}${query}`;
  const ua = attempt >= 2 ? MOBILE_UA : UA;
  try {
    const res = await fetchWithTimeout(
      url,
      {
        headers: browserHeaders({ 'User-Agent': ua, Referer: `https://www.tiktok.com/@${username}` }),
        redirect: 'follow'
      },
      REQUEST_TIMEOUT_MS
    );
    if (res.status === 429) return { blocked: true, reason: 'TikTok giới hạn tần suất (429)' };
    const html = await res.text();
    const result = interpretEmbedHtml(html, username, tzOffsetMinutes);
    if (result) return result;
    if (res.status === 404) return { notFound: true, reason: 'TikTok trả về 404' };
    if (res.status === 400) {
      return { blocked: true, reason: 'TikTok tạm thời không trả hồ sơ (400)' };
    }
    return { blocked: true, reason: `Không đọc được hồ sơ từ TikTok (${res.status})` };
  } catch (err) {
    return { blocked: true, reason: err?.name === 'AbortError' ? 'Hết thời gian chờ TikTok' : 'Không kết nối được TikTok' };
  }
}

let jinaQueue = Promise.resolve();
let jinaLastAt = 0;

function scheduleJina(task) {
  const next = jinaQueue.then(async () => {
    const wait = Math.max(0, 300 - (Date.now() - jinaLastAt));
    if (wait > 0) await sleep(wait);
    jinaLastAt = Date.now();
    return task();
  });
  jinaQueue = next.catch(() => {});
  return next;
}

function jinaHeaders() {
  const headers = {
    ...browserHeaders({ Accept: 'text/html,application/xhtml+xml,*/*' }),
    'X-Return-Format': 'html'
  };
  if (process.env.JINA_API_KEY) {
    headers.Authorization = `Bearer ${process.env.JINA_API_KEY}`;
  }
  return headers;
}

async function checkViaJinaEmbed(username, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const target = `https://r.jina.ai/https://www.tiktok.com/embed/@${encodeURIComponent(username)}?lang=en`;
  const run = async () => {
    try {
      const res = await fetchWithTimeout(
        target,
        {
          headers: jinaHeaders(),
          redirect: 'follow'
        },
        20000
      );
      if (res.status === 429) return { blocked: true, reason: 'Nguồn dự phòng đang giới hạn tần suất (429)' };
      if (!res.ok) return { blocked: true, reason: `Nguồn dự phòng trả về mã ${res.status}` };
      const html = await res.text();
      const result = interpretEmbedHtml(html, username, tzOffsetMinutes);
      if (result?.status) return { ...result, source: 'jina' };
      if (result?.notFound) return { ...result, source: 'jina' };
      return { blocked: true, reason: 'Nguồn dự phòng không đọc được hồ sơ' };
    } catch (err) {
      return {
        blocked: true,
        reason: err?.name === 'AbortError' ? 'Nguồn dự phòng hết thời gian chờ' : 'Không kết nối được nguồn dự phòng'
      };
    }
  };
  const first = await scheduleJina(run);
  if (first?.blocked && /429/.test(first.reason || '')) {
    await sleep(900);
    return scheduleJina(run);
  }
  return first;
}

async function checkViaJinaProfile(username, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const target = `https://r.jina.ai/https://www.tiktok.com/@${encodeURIComponent(username)}?lang=en`;
  const run = async () => {
    try {
      const res = await fetchWithTimeout(
        target,
        {
          headers: jinaHeaders(),
          redirect: 'follow'
        },
        20000
      );
      if (res.status === 429) return { blocked: true, reason: 'Nguồn dự phòng đang giới hạn tần suất (429)' };
      if (!res.ok) return { blocked: true, reason: `Nguồn dự phòng trả về mã ${res.status}` };
      const html = await res.text();
      const parsed = parseProfileHtml(html, username, tzOffsetMinutes);
      if (parsed?.profile) {
        const profile = parsed.profile;
        return {
          status: profile.private ? 'private' : 'ok',
          message: profile.private ? 'Kênh để riêng tư' : 'Kênh hoạt động bình thường',
          profile,
          ...(parsed.todayStats || {}),
          source: 'jina'
        };
      }
      if ([10202, 10221, 10223].includes(parsed?.statusCode)) {
        return { notFound: true, reason: 'Kênh không tồn tại hoặc đã bị khóa' };
      }
      if (parsed?.statusCode === 10222) {
        return {
          status: 'private',
          message: 'Kênh để riêng tư',
          profile: null,
          source: 'jina'
        };
      }
      const msg = detectPageMessage(html);
      if (msg === 'not_found') return { notFound: true, reason: 'Kênh không tồn tại' };
      if (msg === 'banned') return { banned: true, reason: 'Kênh đã bị khóa / đình chỉ' };
      return { blocked: true, reason: 'Nguồn dự phòng không đọc được hồ sơ' };
    } catch (err) {
      return {
        blocked: true,
        reason: err?.name === 'AbortError' ? 'Nguồn dự phòng hết thời gian chờ' : 'Không kết nối được nguồn dự phòng'
      };
    }
  };
  const first = await scheduleJina(run);
  if (first?.blocked && /429/.test(first.reason || '')) {
    await sleep(900);
    return scheduleJina(run);
  }
  return first;
}

function parseProfileHtml(html, fallbackUsername, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const universal = extractScriptJson(html, '__UNIVERSAL_DATA_FOR_REHYDRATION__');
  if (universal) {
    const scope = universal.__DEFAULT_SCOPE__ || universal;
    const detail = scope['webapp.user-detail'] || universal['webapp.user-detail'];
    if (detail) {
      const statusCode = Number(detail.statusCode);
      const user = detail.userInfo?.user || detail.user;
      const stats = detail.userInfo?.stats || detail.stats;
      const profile = normalizeProfile(user, stats, fallbackUsername);
      if (profile) {
        if (statusCode === 10222) profile.private = true;
        return { profile, statusCode };
      }
      if (statusCode && statusCode !== 0) {
        return { profile: null, statusCode, statusMessage: detail.statusMsg || detail.message || '' };
      }
    }
  }

  const sigi = extractScriptJson(html, 'SIGI_STATE');
  if (sigi?.UserModule?.users) {
    const users = sigi.UserModule.users;
    const entry =
      users[fallbackUsername] ||
      Object.values(users).find((u) => u?.user?.uniqueId || u?.uniqueId) ||
      null;
    if (entry) {
      const user = entry.user || entry;
      const stats = entry.stats || sigi.UserModule.stats?.[user.id] || {};
      const profile = normalizeProfile(user, stats, fallbackUsername);
      if (profile) {
        const items = sigi.ItemModule && typeof sigi.ItemModule === 'object' ? Object.values(sigi.ItemModule) : null;
        const todayStats = items && items.length > 0 ? computeTodayVideoStats(items, tzOffsetMinutes) : null;
        return { profile, statusCode: 0, todayStats };
      }
    }
  }
  return null;
}

function detectPageMessage(html) {
  const lower = String(html || '').toLowerCase();
  if (
    lower.includes("couldn't find this account") ||
    lower.includes('could not find this account') ||
    lower.includes('không thể tìm thấy tài khoản') ||
    lower.includes('tài khoản này không tồn tại')
  ) {
    return 'not_found';
  }
  if (
    lower.includes('account is currently unavailable') ||
    lower.includes('this account has been banned') ||
    lower.includes('tài khoản đã bị khóa') ||
    lower.includes('tài khoản bị đình chỉ')
  ) {
    return 'banned';
  }
  return null;
}

async function checkViaTikTok(username, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const url = `https://www.tiktok.com/@${encodeURIComponent(username)}?lang=en`;
  const uas = [MOBILE_UA, 'curl/8.7.1'];
  let lastBlocked = { blocked: true, reason: 'Không đọc được dữ liệu hồ sơ từ TikTok' };
  for (const ua of uas) {
    try {
      const res = await fetchWithTimeout(
        url,
        { headers: browserHeaders({ 'User-Agent': ua, Referer: 'https://www.tiktok.com/' }), redirect: 'follow' },
        REQUEST_TIMEOUT_MS
      );
      if (res.status === 404) return { status: 'not_found', message: 'Kênh không tồn tại', source: 'tiktok' };
      if (res.status === 429) {
        lastBlocked = { blocked: true, reason: 'TikTok giới hạn tần suất (429)' };
        continue;
      }
      if (!res.ok) {
        lastBlocked = { blocked: true, reason: `TikTok trả về mã ${res.status}` };
        continue;
      }
      const html = await res.text();
      const parsed = parseProfileHtml(html, username, tzOffsetMinutes);
      if (parsed?.profile) {
        const profile = parsed.profile;
        return {
          status: profile.private ? 'private' : 'ok',
          message: profile.private ? 'Kênh để riêng tư' : 'Kênh hoạt động bình thường',
          profile,
          ...(parsed.todayStats || {}),
          source: 'tiktok'
        };
      }
      if (parsed?.statusCode && parsed.statusCode !== 0) {
        if (parsed.statusCode === 10222) {
          return { status: 'private', message: 'Kênh để riêng tư', profile: null, source: 'tiktok' };
        }
        if ([10202, 10221, 10223].includes(parsed.statusCode)) {
          return { status: 'not_found', message: 'Kênh không tồn tại hoặc đã bị khóa', source: 'tiktok' };
        }
        lastBlocked = {
          blocked: true,
          reason: `TikTok báo mã ${parsed.statusCode}${parsed.statusMessage ? `: ${parsed.statusMessage}` : ''}`
        };
        continue;
      }
      const msg = detectPageMessage(html);
      if (msg === 'not_found') return { status: 'not_found', message: 'Kênh không tồn tại', source: 'tiktok' };
      if (msg === 'banned') return { status: 'banned', message: 'Kênh đã bị khóa / đình chỉ', source: 'tiktok' };
      lastBlocked = { blocked: true, reason: 'Không đọc được dữ liệu hồ sơ từ TikTok' };
    } catch (err) {
      lastBlocked = {
        blocked: true,
        reason: err?.name === 'AbortError' ? 'Hết thời gian chờ TikTok' : 'Không kết nối được TikTok'
      };
    }
  }
  return lastBlocked;
}

async function checkViaTikwm(username, tzOffsetMinutes = DEFAULT_TZ_OFFSET_MINUTES) {
  const url = `https://tikwm.com/api/user/info?unique_id=${encodeURIComponent(username)}`;
  try {
    const res = await fetchWithTimeout(url, { headers: browserHeaders({ Accept: 'application/json' }) }, 12000);
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (!json) return null;
    if (Number(json.code) === 0 && json.data) {
      const user = json.data.user || json.data;
      const stats = json.data.stats || user.stats || {};
      const profile = normalizeProfile(user, stats, username);
      if (profile) {
        const vids = Array.isArray(json.data.videos) ? json.data.videos : null;
        const todayStats = computeTodayVideoStats(vids, tzOffsetMinutes);
        return {
          status: profile.private ? 'private' : 'ok',
          message: profile.private ? 'Kênh để riêng tư' : 'Kênh hoạt động bình thường',
          profile,
          ...todayStats,
          source: 'tikwm'
        };
      }
    }
    const msg = String(json.msg || json.message || '').toLowerCase();
    if (msg.includes('not found') || msg.includes('not exist') || msg.includes('không tồn tại')) {
      return { status: 'not_found', message: 'Kênh không tồn tại', source: 'tikwm' };
    }
    return null;
  } catch {
    return null;
  }
}

async function checkViaOEmbed(username) {
  const target = encodeURIComponent(`https://www.tiktok.com/@${username}`);
  try {
    const res = await fetchWithTimeout(
      `https://www.tiktok.com/oembed?url=${target}`,
      { headers: browserHeaders({ Accept: 'application/json' }) },
      10000
    );
    if (res.status === 404 || res.status === 400) {
      return { status: 'not_found', message: 'Kênh không tồn tại', source: 'oembed' };
    }
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (!json?.author_name) return null;
    return {
      status: 'ok',
      message: 'Kênh tồn tại (dữ liệu giới hạn)',
      profile: {
        username,
        nickname: json.author_name,
        avatar: json.thumbnail_url || '',
        verified: false,
        private: false,
        signature: '',
        followers: null,
        following: null,
        likes: null,
        videos: null
      },
      source: 'oembed',
      limited: true
    };
  } catch {
    return null;
  }
}

async function checkAccount(rawInput, { force = false, tzOffset } = {}) {
  const raw = String(rawInput ?? '').trim();
  const checkedAt = new Date().toISOString();
  const tzOffsetMinutes = normalizeTzOffset(tzOffset);
  if (!raw) {
    return { input: raw, username: '', status: 'invalid', message: 'Đầu vào trống', profile: null, checkedAt };
  }

  let extracted = extractUsername(raw);
  if (extracted && typeof extracted === 'object' && extracted.shortLink) {
    const resolved = await resolveShortLink(extracted.shortLink);
    if (!resolved) {
      return {
        input: raw,
        username: '',
        status: 'invalid',
        message: 'Không đọc được link rút gọn TikTok',
        profile: null,
        checkedAt
      };
    }
    extracted = resolved;
  }
  if (!extracted || typeof extracted !== 'string') {
    return {
      input: raw,
      username: '',
      status: 'invalid',
      message: 'Username TikTok không hợp lệ',
      profile: null,
      checkedAt
    };
  }
  const username = extracted;
  const todayDateKey = getDateKeyForOffset(Date.now(), tzOffsetMinutes);
  const cacheKey = `${username}|${tzOffsetMinutes}|${todayDateKey}`;

  const cached = resultCache.get(cacheKey);
  if (!force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { ...cached.data, input: raw, cached: true };
  }
  if (!force && inflight.has(cacheKey)) {
    const data = await inflight.get(cacheKey);
    return { ...data, input: raw, cached: true };
  }

  const task = (async () => {
    let result = await checkViaTikTokEmbed(username, 0, tzOffsetMinutes);
    if (result?.privateAccount) {
      // Embed returned 10222 (ErrBizUserSecret) -> account is private.
      // Enrich with profile stats (nickname, avatar, followers, likes) via mobile profile page.
      const profileResult = await checkViaTikTok(username, tzOffsetMinutes);
      if (profileResult?.profile) {
        result = {
          ...profileResult,
          status: 'private',
          message: 'Kênh để riêng tư',
          profile: { ...profileResult.profile, private: true }
        };
      } else {
        const jinaProfile = await checkViaJinaProfile(username, tzOffsetMinutes);
        if (jinaProfile?.profile) {
          result = {
            ...jinaProfile,
            status: 'private',
            message: 'Kênh để riêng tư',
            profile: { ...jinaProfile.profile, private: true }
          };
        }
      }
    } else if (result?.notFound) {
      await sleep(250);
      const retry = await checkViaTikTokEmbed(username, 1, tzOffsetMinutes);
      if (retry && retry.status && !retry.blocked && !retry.notFound && !retry.privateAccount) {
        result = retry;
      } else if (retry?.privateAccount) {
        const profileResult = await checkViaTikTok(username, tzOffsetMinutes);
        result = profileResult?.profile
          ? { ...profileResult, status: 'private', message: 'Kênh để riêng tư', profile: { ...profileResult.profile, private: true } }
          : retry;
      }
    } else if (result?.blocked) {
      for (let attempt = 1; attempt <= 2 && result?.blocked; attempt++) {
        await sleep(attempt * 400);
        const retry = await checkViaTikTokEmbed(username, attempt, tzOffsetMinutes);
        if (retry && retry.status && !retry.blocked && !retry.notFound && !retry.privateAccount) {
          result = retry;
        } else if (retry?.privateAccount) {
          const profileResult = await checkViaTikTok(username, tzOffsetMinutes);
          result = profileResult?.profile
            ? { ...profileResult, status: 'private', message: 'Kênh để riêng tư', profile: { ...profileResult.profile, private: true } }
            : retry;
          break;
        } else if (retry?.notFound) {
          result = retry;
          break;
        }
      }
    }
    if (!result || result.blocked || result.notFound) {
      const embedSaidNotFound = Boolean(result?.notFound);
      const primaryReason = result?.reason || 'TikTok tạm thời không trả dữ liệu, thử lại sau';
      const profileResult = await checkViaTikTok(username, tzOffsetMinutes);
      if (profileResult && !profileResult.blocked && profileResult.status) {
        result = profileResult;
      } else {
        const jina = await checkViaJinaEmbed(username, tzOffsetMinutes);
        const jinaProfile = jina?.status && !jina?.privateAccount ? null : await checkViaJinaProfile(username, tzOffsetMinutes);
        if (jina && jina.status && !jina.privateAccount) {
          result = jina;
        } else if (jinaProfile && jinaProfile.status) {
          result = jinaProfile;
        } else if (jina?.privateAccount) {
          result = jina;
        } else if (jinaProfile?.banned) {
          result = { status: 'banned', message: jinaProfile.reason || 'Kênh đã bị khóa / đình chỉ', profile: null, source: 'jina' };
        } else if (jinaProfile?.notFound || (embedSaidNotFound && jina?.notFound)) {
          result = { status: 'not_found', message: jinaProfile?.reason || 'Kênh không tồn tại hoặc đã bị khóa', profile: null, source: 'jina' };
        } else {
          const oembed = await checkViaOEmbed(username);
          if (oembed && oembed.status === 'ok') {
            result = oembed;
          } else {
            const tikwm = await checkViaTikwm(username, tzOffsetMinutes);
            if (tikwm && tikwm.status && !tikwm.blocked) {
              result = tikwm;
            } else if (embedSaidNotFound || jina?.notFound || oembed?.status === 'not_found') {
              result = { status: 'not_found', message: 'Kênh không tồn tại hoặc đã bị khóa', profile: null, source: 'tiktok' };
            } else {
              result = { status: 'error', message: primaryReason, profile: null, source: 'tiktok' };
            }
          }
        }
      }
    }
    const todayViews = result.todayViews === undefined || result.todayViews === null ? null : compactNumber(result.todayViews);
    const todayVideoCount =
      result.todayVideoCount === undefined || result.todayVideoCount === null ? null : compactNumber(result.todayVideoCount);
    const todayMaxVideoViews =
      result.todayMaxVideoViews === undefined || result.todayMaxVideoViews === null
        ? null
        : compactNumber(result.todayMaxVideoViews);
    const todayCrownCount = compactNumber(result.todayCrownCount);
    const hasCrown = Boolean(result.hasCrown || todayCrownCount > 0 || (todayMaxVideoViews !== null && todayMaxVideoViews > CROWN_VIEW_THRESHOLD));
    const data = {
      input: raw,
      username: result.profile?.username || username,
      status: result.status || 'error',
      message: result.message || '',
      profile: result.profile || null,
      todayViews,
      todayVideoCount,
      todayMaxVideoViews,
      todayCrownCount,
      hasCrown,
      todayDateKey: result.todayDateKey || todayDateKey,
      source: result.source || 'tiktok',
      limited: Boolean(result.limited),
      checkedAt: new Date().toISOString()
    };
    resultCache.set(cacheKey, { at: Date.now(), data });
    if (resultCache.size > 4000) {
      const oldestKey = resultCache.keys().next().value;
      resultCache.delete(oldestKey);
    }
    return data;
  })();

  inflight.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflight.delete(cacheKey);
  }
}

function sanitizeNullableNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function sanitizeHistorySnapshot(snap) {
  if (!snap || typeof snap !== 'object') return null;
  const todayMaxVideoViews = sanitizeNullableNumber(snap.todayMaxVideoViews);
  const todayCrownCount = sanitizeNullableNumber(snap.todayCrownCount);
  return {
    checkedAt: String(snap.checkedAt || '').slice(0, 40),
    followers: sanitizeNullableNumber(snap.followers),
    likes: sanitizeNullableNumber(snap.likes),
    following: sanitizeNullableNumber(snap.following),
    todayViews: sanitizeNullableNumber(snap.todayViews),
    todayVideoCount: sanitizeNullableNumber(snap.todayVideoCount),
    todayMaxVideoViews,
    todayCrownCount: todayCrownCount ?? 0,
    hasCrown: Boolean(snap.hasCrown || (todayCrownCount && todayCrownCount > 0) || (todayMaxVideoViews !== null && todayMaxVideoViews > CROWN_VIEW_THRESHOLD)),
    todayDateKey: String(snap.todayDateKey || '').slice(0, 16)
  };
}

function sanitizeSavedProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const username = String(profile.username || '').trim().slice(0, 64);
  if (!username) return null;
  return {
    username,
    nickname: String(profile.nickname || username).slice(0, 200),
    avatar: String(profile.avatar || '').slice(0, 1200),
    verified: Boolean(profile.verified),
    private: Boolean(profile.private),
    signature: String(profile.signature || '').slice(0, 1024),
    followers: sanitizeNullableNumber(profile.followers),
    following: sanitizeNullableNumber(profile.following),
    likes: sanitizeNullableNumber(profile.likes),
    videos: sanitizeNullableNumber(profile.videos)
  };
}

function sanitizeSavedRow(item) {
  if (!item || typeof item !== 'object') return null;
  const raw = String(item.raw || item.input || '').trim().slice(0, 500);
  if (!raw) return null;
  const note = String(item.note || '').slice(0, 2000);
  const links = String(item.links || '').slice(0, 8000);
  const noteUpdatedAt = String(item.noteUpdatedAt || '').slice(0, 40);
  const linksUpdatedAt = String(item.linksUpdatedAt || '').slice(0, 40);
  const history = Array.isArray(item.history)
    ? item.history.map(sanitizeHistorySnapshot).filter(Boolean).slice(-MAX_HISTORY)
    : [];
  let status = VALID_STATUSES.has(item.status) ? item.status : 'pending';
  if (status === 'checking') status = 'pending';
  const rawResult = item.result && typeof item.result === 'object' ? item.result : null;
  const sanitizedProfile = rawResult ? sanitizeSavedProfile(rawResult.profile) : null;
  const sanitizedTodayViews = rawResult ? sanitizeNullableNumber(rawResult.todayViews) : null;
  const sanitizedTodayVideoCount = rawResult ? sanitizeNullableNumber(rawResult.todayVideoCount) : null;
  const sanitizedTodayMaxVideoViews = rawResult ? sanitizeNullableNumber(rawResult.todayMaxVideoViews) : null;
  const sanitizedTodayCrownCount = rawResult ? sanitizeNullableNumber(rawResult.todayCrownCount) ?? 0 : 0;
  const sanitizedHasCrown = Boolean(
    rawResult &&
      (rawResult.hasCrown ||
        sanitizedTodayCrownCount > 0 ||
        (sanitizedTodayMaxVideoViews !== null && sanitizedTodayMaxVideoViews > CROWN_VIEW_THRESHOLD))
  );
  const resultStatus =
    rawResult && VALID_STATUSES.has(rawResult.status) && rawResult.status !== 'checking'
      ? rawResult.status
      : status;
  const hasUsefulResult = Boolean(
    rawResult && (sanitizedProfile || sanitizedTodayViews !== null || (resultStatus && resultStatus !== 'pending'))
  );
  const result = hasUsefulResult
    ? {
        input: String(rawResult.input || raw).slice(0, 500),
        username: String(rawResult.username || item.username || '').trim().slice(0, 64),
        status: resultStatus === 'pending' && sanitizedProfile ? (sanitizedProfile.private ? 'private' : 'ok') : resultStatus,
        message: String(rawResult.message || '').slice(0, 400),
        profile: sanitizedProfile,
        todayViews: sanitizedTodayViews,
        todayVideoCount: sanitizedTodayVideoCount,
        todayMaxVideoViews: sanitizedTodayMaxVideoViews,
        todayCrownCount: sanitizedTodayCrownCount,
        hasCrown: sanitizedHasCrown,
        todayDateKey: String(rawResult.todayDateKey || '').slice(0, 16),
        source: String(rawResult.source || '').slice(0, 30),
        limited: Boolean(rawResult.limited),
        checkedAt: String(rawResult.checkedAt || '').slice(0, 40),
        lastSuccessAt: String(rawResult.lastSuccessAt || item.lastSuccessAt || (sanitizedProfile ? rawResult.checkedAt || '' : '')).slice(0, 40)
      }
    : null;
  if (status === 'pending' && result && result.status && result.status !== 'pending') {
    status = result.status;
  }
  const lastSuccessAt = String(
    item.lastSuccessAt || result?.lastSuccessAt || (history.length > 0 ? history[history.length - 1].checkedAt : '')
  ).slice(0, 40);
  return {
    raw,
    username: String(item.username || result?.username || '').trim().slice(0, 64),
    status,
    result,
    lastSuccessAt,
    note,
    noteUpdatedAt,
    links,
    linksUpdatedAt,
    history
  };
}

function sanitizeGroupMeta(input) {
  const meta = {};
  for (const group of SAVED_GROUPS) {
    const entry = input?.[group];
    meta[group] = {
      lastCheckAt: entry && typeof entry === 'object' ? String(entry.lastCheckAt || '').slice(0, 40) : ''
    };
  }
  return meta;
}

function rowStorageKey(row) {
  if (!row) return '';
  const u = String(row.username || '').trim().toLowerCase();
  if (u) return u;
  const extracted = extractUsername(row.raw);
  if (typeof extracted === 'string' && extracted) return extracted;
  return String(row.raw || '').trim().toLowerCase();
}

function sanitizeSavedGroups(input) {
  const groups = {};
  for (const group of SAVED_GROUPS) {
    const list = Array.isArray(input?.[group]) ? input[group] : [];
    const seen = new Set();
    const rows = [];
    for (const item of list) {
      const row = sanitizeSavedRow(item);
      if (!row) continue;
      const key = rowStorageKey(row);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      rows.push(row);
      if (rows.length >= MAX_ACCOUNTS) break;
    }
    groups[group] = rows;
  }
  return groups;
}

function countTotalSavedRows(groups) {
  return SAVED_GROUPS.reduce((sum, g) => sum + (Array.isArray(groups?.[g]) ? groups[g].length : 0), 0);
}

function getStorageMode() {
  if (GITHUB_TOKEN) return 'gist';
  if (UPSTASH_URL && UPSTASH_TOKEN) return 'upstash';
  if (JSONBIN_API_KEY && JSONBIN_BIN_ID) return 'jsonbin';
  if (process.env.DATA_DIR) return 'disk';
  if (IS_RENDER) return 'ephemeral';
  return 'disk';
}

function getStorageInfo() {
  const mode = getStorageMode();
  const labels = {
    gist: 'Cloud (GitHub Gist)',
    upstash: 'Cloud (Upstash Redis)',
    jsonbin: 'Cloud (JSONBin)',
    disk: process.env.DATA_DIR ? 'Ổ đĩa bền vững' : 'Ổ đĩa cục bộ',
    ephemeral: 'Bộ nhớ tạm Render'
  };
  return {
    mode,
    persistent: mode !== 'ephemeral',
    cloud: mode === 'gist' || mode === 'upstash' || mode === 'jsonbin',
    label: labels[mode] || 'Ổ đĩa cục bộ',
    lastCloudSyncAt,
    lastCloudError
  };
}

function dedupeAndSortServerHistory(list) {
  const seen = new Set();
  const clean = [];
  for (const item of list) {
    const snap = sanitizeHistorySnapshot(item);
    if (!snap) continue;
    const sig = `${snap.checkedAt}|${snap.followers}|${snap.likes}|${snap.todayViews}|${snap.todayVideoCount}|${snap.hasCrown ? 1 : 0}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    clean.push(snap);
  }
  clean.sort((a, b) => (Date.parse(a.checkedAt || '') || 0) - (Date.parse(b.checkedAt || '') || 0));
  return clean.slice(-MAX_HISTORY);
}

function serverRowTimestamp(row) {
  return Math.max(
    Date.parse(row?.result?.checkedAt || '') || 0,
    Date.parse(row?.lastSuccessAt || '') || 0,
    row?.history?.length ? Date.parse(row.history[row.history.length - 1].checkedAt || '') || 0 : 0
  );
}

function pickMergedText(existingVal, existingAt, incomingVal, incomingAt, isFreshBase) {
  const tExist = Date.parse(existingAt || '') || 0;
  const tIn = Date.parse(incomingAt || '') || 0;
  if (tIn > tExist) return { value: incomingVal, updatedAt: incomingAt };
  if (tExist > tIn) return { value: existingVal, updatedAt: existingAt };
  if (isFreshBase) return { value: incomingVal, updatedAt: incomingAt || existingAt };
  if (incomingVal && !existingVal) return { value: incomingVal, updatedAt: incomingAt };
  return { value: existingVal || incomingVal, updatedAt: existingAt || incomingAt };
}

function mergeServerRows(existingRow, incomingRow, { isFreshBase = true } = {}) {
  const tExist = serverRowTimestamp(existingRow);
  const tIn = serverRowTimestamp(incomingRow);
  const newer = tIn >= tExist ? incomingRow : existingRow;
  const older = newer === incomingRow ? existingRow : incomingRow;

  const mergedHistory = dedupeAndSortServerHistory([
    ...(Array.isArray(older.history) ? older.history : []),
    ...(Array.isArray(newer.history) ? newer.history : [])
  ]);

  let mergedResult = newer.result;
  if (!mergedResult && older.result) {
    mergedResult = older.result;
  } else if (mergedResult && older.result && !mergedResult.profile && older.result.profile) {
    const keepOlderToday = mergedResult.todayViews === null || mergedResult.todayViews === undefined;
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

  const notePicked = pickMergedText(
    existingRow.note || '',
    existingRow.noteUpdatedAt || '',
    incomingRow.note || '',
    incomingRow.noteUpdatedAt || '',
    isFreshBase
  );
  const linksPicked = pickMergedText(
    existingRow.links || '',
    existingRow.linksUpdatedAt || '',
    incomingRow.links || '',
    incomingRow.linksUpdatedAt || '',
    isFreshBase
  );

  return {
    raw: incomingRow.raw || existingRow.raw,
    username: newer.username || older.username || '',
    status: newer.status !== 'pending' ? newer.status : older.status,
    result: mergedResult,
    lastSuccessAt,
    note: notePicked.value,
    noteUpdatedAt: notePicked.updatedAt,
    links: linksPicked.value,
    linksUpdatedAt: linksPicked.updatedAt,
    history: mergedHistory
  };
}

function mergeStates(currentState, incomingGroups, incomingMeta, options = {}) {
  const cleanIncomingGroups = sanitizeSavedGroups(incomingGroups);
  const cleanIncomingMeta = sanitizeGroupMeta(incomingMeta);
  const baseRevision = Number.isFinite(Number(options.baseRevision)) ? Number(options.baseRevision) : -1;
  const isFreshBase = baseRevision >= (currentState.revision || 0);
  const allowDelete = Boolean(options.allowDelete);
  const clearedSet = new Set(Array.isArray(options.clearedGroups) ? options.clearedGroups : []);
  const deletedByGroup = options.deletedKeys && typeof options.deletedKeys === 'object' ? options.deletedKeys : {};

  const mergedGroups = {};
  const mergedMeta = {};

  for (const group of SAVED_GROUPS) {
    const existingRows = Array.isArray(currentState.groups?.[group]) ? currentState.groups[group] : [];
    const incomingRows = Array.isArray(cleanIncomingGroups[group]) ? cleanIncomingGroups[group] : [];
    const deletedSet = new Set(
      (Array.isArray(deletedByGroup[group]) ? deletedByGroup[group] : [])
        .map((k) => String(k || '').trim().toLowerCase())
        .filter(Boolean)
    );

    if (clearedSet.has(group) && incomingRows.length === 0) {
      mergedGroups[group] = [];
      mergedMeta[group] = { lastCheckAt: '' };
      continue;
    }

    const existingMap = new Map();
    for (const er of existingRows) {
      const k = rowStorageKey(er);
      if (k && !existingMap.has(k)) existingMap.set(k, er);
    }

    const resultRows = [];
    const seen = new Set();

    for (const ir of incomingRows) {
      const k = rowStorageKey(ir);
      if (!k || seen.has(k) || deletedSet.has(k)) continue;
      seen.add(k);
      const er = existingMap.get(k);
      resultRows.push(er ? mergeServerRows(er, ir, { isFreshBase }) : ir);
      if (resultRows.length >= MAX_ACCOUNTS) break;
    }

    // Preserve server-only channels when a stale device syncs without explicit deletion
    if (!(allowDelete && isFreshBase) && !clearedSet.has(group)) {
      for (const er of existingRows) {
        if (resultRows.length >= MAX_ACCOUNTS) break;
        const k = rowStorageKey(er);
        if (!k || seen.has(k) || deletedSet.has(k)) continue;
        seen.add(k);
        resultRows.push(er);
      }
    }

    mergedGroups[group] = resultRows;
    const existLast = currentState.groupMeta?.[group]?.lastCheckAt || '';
    const inLast = cleanIncomingMeta[group]?.lastCheckAt || '';
    mergedMeta[group] = {
      lastCheckAt: (Date.parse(inLast) || 0) >= (Date.parse(existLast) || 0) ? inLast || existLast : existLast
    };
  }

  return { groups: mergedGroups, groupMeta: mergedMeta };
}

function githubApiHeaders() {
  return {
    Authorization: `Bearer ${GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'check-view-tiktok-checker',
    'Content-Type': 'application/json'
  };
}

async function resolveGistId(createIfMissing = false, initialPayload = null) {
  if (resolvedGistId) return resolvedGistId;
  if (!GITHUB_TOKEN) return '';
  try {
    const res = await fetchWithTimeout('https://api.github.com/gists?per_page=100', { headers: githubApiHeaders() }, 15000);
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) {
        const found = list.find((g) => g?.files && Object.prototype.hasOwnProperty.call(g.files, GIST_FILENAME));
        if (found?.id) {
          resolvedGistId = found.id;
          return resolvedGistId;
        }
      }
    }
  } catch (err) {
    lastCloudError = `Gist lookup: ${err?.message || err}`;
  }
  if (!createIfMissing) return '';
  const content = JSON.stringify(
    initialPayload || { revision: 0, updatedAt: new Date().toISOString(), groups: { BKT: [], Mexico: [] }, groupMeta: sanitizeGroupMeta({}) },
    null,
    2
  );
  const createRes = await fetchWithTimeout(
    'https://api.github.com/gists',
    {
      method: 'POST',
      headers: githubApiHeaders(),
      body: JSON.stringify({
        description: 'CHECK-VIEW Persistent Channel Data & History (auto-managed)',
        public: false,
        files: { [GIST_FILENAME]: { content } }
      })
    },
    15000
  );
  if (!createRes.ok) {
    throw new Error(`GitHub Gist create failed (${createRes.status})`);
  }
  const created = await createRes.json();
  if (created?.id) {
    resolvedGistId = created.id;
    console.log(`[storage] Auto-created secret GitHub Gist: ${resolvedGistId}`);
    return resolvedGistId;
  }
  return '';
}

async function readFromCloud() {
  const mode = getStorageMode();
  if (mode === 'gist') {
    const id = await resolveGistId(false);
    if (!id) return null;
    const res = await fetchWithTimeout(`https://api.github.com/gists/${encodeURIComponent(id)}`, { headers: githubApiHeaders() }, 15000);
    if (!res.ok) throw new Error(`GitHub Gist read failed (${res.status})`);
    const gist = await res.json();
    const file = gist?.files?.[GIST_FILENAME] || Object.values(gist?.files || {})[0];
    if (!file) return null;
    let raw = file.content || '';
    if (file.truncated && file.raw_url) {
      const rawRes = await fetchWithTimeout(file.raw_url, { headers: githubApiHeaders() }, 15000);
      if (rawRes.ok) raw = await rawRes.text();
    }
    if (!raw.trim()) return null;
    lastCloudReadAt = Date.now();
    lastCloudError = null;
    return JSON.parse(raw);
  }
  if (mode === 'upstash') {
    const res = await fetchWithTimeout(
      `${UPSTASH_URL}/get/${encodeURIComponent(UPSTASH_KEY)}`,
      { headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` } },
      12000
    );
    if (!res.ok) throw new Error(`Upstash read failed (${res.status})`);
    const json = await res.json();
    lastCloudReadAt = Date.now();
    lastCloudError = null;
    if (!json?.result) return null;
    return typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
  }
  if (mode === 'jsonbin') {
    const res = await fetchWithTimeout(
      `https://api.jsonbin.io/v3/b/${encodeURIComponent(JSONBIN_BIN_ID)}/latest`,
      { headers: { 'X-Master-Key': JSONBIN_API_KEY, 'X-Access-Key': JSONBIN_API_KEY } },
      12000
    );
    if (!res.ok) throw new Error(`JSONBin read failed (${res.status})`);
    const json = await res.json();
    lastCloudReadAt = Date.now();
    lastCloudError = null;
    return json?.record || null;
  }
  return null;
}

async function writeToCloud(payload) {
  const mode = getStorageMode();
  if (mode !== 'gist' && mode !== 'upstash' && mode !== 'jsonbin') return false;
  const serialized = JSON.stringify(payload);
  if (mode === 'gist') {
    const id = await resolveGistId(true, payload);
    if (!id) throw new Error('Không tạo được GitHub Gist');
    const res = await fetchWithTimeout(
      `https://api.github.com/gists/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: githubApiHeaders(),
        body: JSON.stringify({
          files: { [GIST_FILENAME]: { content: JSON.stringify(payload, null, 2) } }
        })
      },
      18000
    );
    if (!res.ok) throw new Error(`GitHub Gist write failed (${res.status})`);
    lastCloudSyncAt = new Date().toISOString();
    lastCloudError = null;
    return true;
  }
  if (mode === 'upstash') {
    const res = await fetchWithTimeout(
      `${UPSTASH_URL}/set/${encodeURIComponent(UPSTASH_KEY)}`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'text/plain; charset=utf-8' },
        body: serialized
      },
      15000
    );
    if (!res.ok) throw new Error(`Upstash write failed (${res.status})`);
    lastCloudSyncAt = new Date().toISOString();
    lastCloudError = null;
    return true;
  }
  if (mode === 'jsonbin') {
    const res = await fetchWithTimeout(
      `https://api.jsonbin.io/v3/b/${encodeURIComponent(JSONBIN_BIN_ID)}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          'X-Master-Key': JSONBIN_API_KEY,
          'X-Access-Key': JSONBIN_API_KEY
        },
        body: serialized
      },
      15000
    );
    if (!res.ok) throw new Error(`JSONBin write failed (${res.status})`);
    lastCloudSyncAt = new Date().toISOString();
    lastCloudError = null;
    return true;
  }
  return false;
}

async function readLocalDiskChannels() {
  try {
    const raw = await readFile(DATA_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function writeLocalDiskChannels(payload) {
  writeQueue = writeQueue.catch(() => {}).then(async () => {
    await mkdir(DATA_DIR, { recursive: true });
    const tmpFile = `${DATA_FILE}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpFile, JSON.stringify(payload, null, 2), 'utf8');
    await rename(tmpFile, DATA_FILE);
  });
  await writeQueue;
}

function scheduleCloudWrite(immediate = false) {
  const mode = getStorageMode();
  if (mode !== 'gist' && mode !== 'upstash' && mode !== 'jsonbin') return Promise.resolve(false);
  const runWrite = () => {
    const payload = {
      revision: memoryStore.revision,
      updatedAt: memoryStore.updatedAt,
      groups: memoryStore.groups,
      groupMeta: memoryStore.groupMeta
    };
    cloudWriteQueue = cloudWriteQueue
      .catch(() => {})
      .then(async () => {
        try {
          return await writeToCloud(payload);
        } catch (err) {
          lastCloudError = err?.message || 'Lỗi ghi Cloud';
          console.error('[cloud-write-error]', lastCloudError);
          return false;
        }
      });
    return cloudWriteQueue;
  };
  if (immediate) {
    if (cloudFlushTimer) {
      clearTimeout(cloudFlushTimer);
      cloudFlushTimer = null;
    }
    return runWrite();
  }
  if (cloudFlushTimer) clearTimeout(cloudFlushTimer);
  cloudFlushTimer = setTimeout(() => {
    cloudFlushTimer = null;
    void runWrite();
  }, 1800);
  return Promise.resolve(true);
}

async function ensureStoreLoaded(forceCloudRefresh = false) {
  if (memoryStore.loaded && !forceCloudRefresh) return memoryStore;
  if (storeLoadPromise && !forceCloudRefresh) return storeLoadPromise;

  const loader = (async () => {
    const localRaw = await readLocalDiskChannels();
    let cloudRaw = null;
    const mode = getStorageMode();
    if ((mode === 'gist' || mode === 'upstash' || mode === 'jsonbin') && (!memoryStore.loaded || Date.now() - lastCloudReadAt > 3000)) {
      try {
        cloudRaw = await readFromCloud();
      } catch (err) {
        lastCloudError = err?.message || 'Lỗi đọc Cloud';
        console.error('[cloud-read-error]', lastCloudError);
      }
    }

    const baseState = memoryStore.loaded
      ? memoryStore
      : { revision: 0, updatedAt: null, groups: { BKT: [], Mexico: [] }, groupMeta: sanitizeGroupMeta({}) };

    let nextGroups = baseState.groups;
    let nextMeta = baseState.groupMeta;
    let nextRevision = baseState.revision || 0;
    let nextUpdatedAt = baseState.updatedAt;

    if (localRaw?.groups && !memoryStore.loaded) {
      const m = mergeStates({ revision: nextRevision, groups: nextGroups, groupMeta: nextMeta }, localRaw.groups, localRaw.groupMeta || {}, { baseRevision: -1 });
      nextGroups = m.groups;
      nextMeta = m.groupMeta;
      nextRevision = Math.max(nextRevision, Number(localRaw.revision) || (countTotalSavedRows(nextGroups) > 0 ? 1 : 0));
      nextUpdatedAt = localRaw.updatedAt || nextUpdatedAt;
    }

    if (cloudRaw?.groups) {
      const cloudRev = Number(cloudRaw.revision) || (countTotalSavedRows(cloudRaw.groups) > 0 ? 1 : 0);
      const m = mergeStates({ revision: nextRevision, groups: nextGroups, groupMeta: nextMeta }, cloudRaw.groups, cloudRaw.groupMeta || {}, { baseRevision: cloudRev >= nextRevision ? nextRevision : -1 });
      nextGroups = m.groups;
      nextMeta = m.groupMeta;
      nextRevision = Math.max(nextRevision, cloudRev);
      if ((Date.parse(cloudRaw.updatedAt || '') || 0) >= (Date.parse(nextUpdatedAt || '') || 0)) {
        nextUpdatedAt = cloudRaw.updatedAt || nextUpdatedAt;
      }
    }

    memoryStore.groups = nextGroups;
    memoryStore.groupMeta = nextMeta;
    memoryStore.revision = nextRevision;
    memoryStore.updatedAt = nextUpdatedAt;
    memoryStore.loaded = true;

    // Mirror cloud data onto local disk for fast subsequent reads
    if (cloudRaw?.groups) {
      void writeLocalDiskChannels({
        revision: memoryStore.revision,
        updatedAt: memoryStore.updatedAt,
        groups: memoryStore.groups,
        groupMeta: memoryStore.groupMeta
      }).catch(() => {});
    } else if (!cloudRaw && countTotalSavedRows(memoryStore.groups) > 0 && (mode === 'gist' || mode === 'upstash' || mode === 'jsonbin')) {
      void scheduleCloudWrite(true);
    }

    return memoryStore;
  })();

  if (!forceCloudRefresh) storeLoadPromise = loader;
  try {
    return await loader;
  } finally {
    if (storeLoadPromise === loader) storeLoadPromise = null;
  }
}

async function readSavedChannels({ forceCloudRefresh = false } = {}) {
  const store = await ensureStoreLoaded(forceCloudRefresh);
  return {
    revision: store.revision,
    groups: store.groups,
    groupMeta: store.groupMeta,
    updatedAt: store.updatedAt,
    storage: getStorageInfo()
  };
}

async function writeSavedChannels(inputGroups, inputGroupMeta = {}, options = {}) {
  await ensureStoreLoaded(false);
  const merged = mergeStates(memoryStore, inputGroups, inputGroupMeta, options);
  memoryStore.groups = merged.groups;
  memoryStore.groupMeta = merged.groupMeta;
  memoryStore.revision = (memoryStore.revision || 0) + 1;
  memoryStore.updatedAt = new Date().toISOString();

  const payload = {
    revision: memoryStore.revision,
    updatedAt: memoryStore.updatedAt,
    groups: memoryStore.groups,
    groupMeta: memoryStore.groupMeta
  };

  await writeLocalDiskChannels(payload);
  if (options.flush) {
    await scheduleCloudWrite(true);
  } else {
    void scheduleCloudWrite(false);
  }

  return {
    ...payload,
    storage: getStorageInfo()
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readBody(req, limit = 200_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Payload quá lớn'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function serveStatic(req, res, pathname) {
  let relative = pathname === '/' ? '/index.html' : pathname;
  try {
    relative = decodeURIComponent(relative);
  } catch {
    res.writeHead(400);
    res.end('Bad Request');
    return;
  }
  const target = path.normalize(path.join(PUBLIC_DIR, relative));
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await readFile(target);
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/api/diag-jina' && req.method === 'GET') {
      const username = (url.searchParams.get('username') || 'noelishevaoctavus').replace(/^@+/, '').trim();
      const [directEmbed, directProfile, embed, profile] = await Promise.all([
        checkViaTikTokEmbed(username),
        checkViaTikTok(username),
        checkViaJinaEmbed(username),
        checkViaJinaProfile(username)
      ]);
      return sendJson(res, 200, { username, directEmbed, directProfile, embed, profile });
    }

    if (pathname === '/api/health' && req.method === 'GET') {
      await ensureStoreLoaded(false);
      return sendJson(res, 200, {
        ok: true,
        service: 'tiktok-channel-checker',
        maxAccounts: MAX_ACCOUNTS,
        groups: SAVED_GROUPS,
        revision: memoryStore.revision,
        storage: getStorageInfo(),
        build: '2026-12-20-v7'
      });
    }

    if (pathname === '/api/channels' && req.method === 'GET') {
      const forceCloudRefresh = url.searchParams.get('refresh') === '1';
      const sinceParam = url.searchParams.get('since');
      const saved = await readSavedChannels({ forceCloudRefresh });
      if (sinceParam !== null && sinceParam !== '' && !forceCloudRefresh) {
        const sinceRev = Number(sinceParam);
        if (Number.isFinite(sinceRev) && sinceRev >= 0 && sinceRev === saved.revision) {
          return sendJson(res, 200, {
            unchanged: true,
            revision: saved.revision,
            updatedAt: saved.updatedAt,
            storage: saved.storage
          });
        }
      }
      return sendJson(res, 200, saved);
    }

    if (pathname === '/api/history' && req.method === 'GET') {
      const saved = await readSavedChannels();
      return sendJson(res, 200, {
        exportedAt: new Date().toISOString(),
        revision: saved.revision,
        storage: saved.storage,
        groups: saved.groups
      });
    }

    if (pathname === '/api/channels' && (req.method === 'PUT' || req.method === 'POST')) {
      const rawBody = await readBody(req, 5_000_000);
      const body = rawBody ? JSON.parse(rawBody) : {};
      const saved = await writeSavedChannels(body.groups || body, body.groupMeta || {}, {
        baseRevision: body.baseRevision,
        allowDelete: Boolean(body.allowDelete),
        deletedKeys: body.deletedKeys || {},
        clearedGroups: body.clearedGroups || [],
        flush: Boolean(body.flush)
      });
      return sendJson(res, 200, { ok: true, ...saved });
    }

    if (pathname === '/api/check' && req.method === 'GET') {
      const username = url.searchParams.get('username') || '';
      const force = url.searchParams.get('force') === '1';
      const tzOffset = url.searchParams.get('tzOffset');
      if (!username.trim()) return sendJson(res, 400, { error: 'Thiếu tham số username' });
      const result = await checkAccount(username, { force, tzOffset });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/check' && req.method === 'POST') {
      const rawBody = await readBody(req);
      const body = rawBody ? JSON.parse(rawBody) : {};
      const username = body.username || body.account || '';
      if (!String(username).trim()) return sendJson(res, 400, { error: 'Thiếu username' });
      const result = await checkAccount(username, { force: Boolean(body.force), tzOffset: body.tzOffset });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/check-batch' && req.method === 'POST') {
      const rawBody = await readBody(req);
      const body = rawBody ? JSON.parse(rawBody) : {};
      const accounts = Array.isArray(body.accounts) ? body.accounts.slice(0, MAX_ACCOUNTS) : [];
      if (accounts.length === 0) return sendJson(res, 400, { error: 'Danh sách accounts trống' });
      const concurrency = Math.max(1, Math.min(10, Number(body.concurrency) || 5));
      const results = new Array(accounts.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < accounts.length) {
          const index = cursor++;
          results[index] = await checkAccount(accounts[index], { force: Boolean(body.force), tzOffset: body.tzOffset });
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, worker));
      return sendJson(res, 200, { results, checkedAt: new Date().toISOString() });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { error: 'API không tồn tại' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405);
      res.end('Method Not Allowed');
      return;
    }
    return await serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[error]', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'Lỗi máy chủ nội bộ' });
    else res.end();
  }
});

server.listen(PORT, () => {
  const storage = getStorageInfo();
  console.log(`TikTok Channel Checker đang chạy tại http://localhost:${PORT} [${storage.label}]`);
  void ensureStoreLoaded(false).catch((err) => console.error('[init-store-error]', err?.message || err));
});

async function gracefulShutdown(signal) {
  console.log(`[shutdown] Nhận tín hiệu ${signal}, đang đồng bộ dữ liệu trước khi tắt...`);
  try {
    if (cloudFlushTimer) {
      await scheduleCloudWrite(true);
    }
    await Promise.allSettled([writeQueue, cloudWriteQueue]);
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
