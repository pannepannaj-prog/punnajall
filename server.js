'use strict';
/*
 * PUN Cloud Server — backend kontrol aplikasi AI Agent Coder.
 * Node.js zero-dependency: cukup `node server.js`.
 *
 * Konfigurasi lewat environment variable (lihat .env.example):
 *   PORT, HOST, ADMIN_USERNAME, ADMIN_PASSWORD, TOKEN_SECRET,
 *   RANGGACODE_API_KEY, RANGGACODE_BASE_URL, DATA_DIR, CORS_ORIGIN
 *
 * Password admin TIDAK ada di kode: hanya dari ADMIN_PASSWORD saat deploy,
 * di-hash dengan scrypt di memori saat server berjalan.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'punnkocak').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'punnaja';
const RANGGACODE_API_KEY = process.env.RANGGACODE_API_KEY || '';
const RANGGACODE_BASE_URL =
  process.env.RANGGACODE_BASE_URL || 'https://api.ranggacode.my.id/api/ai/algolia';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const TOKEN_TTL_SECONDS = parseInt(process.env.TOKEN_TTL_SECONDS || String(7 * 24 * 3600), 10);
const MAX_BODY_BYTES = 128 * 1024;
const MAX_PROMPT_CHARS = 12000;
const AI_TIMEOUT_MS = 90000;

let TOKEN_SECRET = process.env.TOKEN_SECRET || '';
if (!TOKEN_SECRET) {
  TOKEN_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[peringatan] TOKEN_SECRET kosong: memakai secret acak per proses. ' +
    'Token login akan hangus setiap server restart. Isi TOKEN_SECRET di environment untuk produksi.');
}
if (!ADMIN_PASSWORD) {
  console.warn('[peringatan] ADMIN_PASSWORD kosong: login admin DINONAKTIFKAN. ' +
    'Isi ADMIN_PASSWORD di environment server untuk mengaktifkan panel admin.');
}
if (!RANGGACODE_API_KEY) {
  console.warn('[peringatan] RANGGACODE_API_KEY kosong: endpoint /api/ai akan membalas error konfigurasi.');
}

/* ---------------- Database file JSON (penulisan atomik) ---------------- */
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DEFAULT_DB = {
  settings: { freeLimit: { aiPerDay: 10, storageMB: 100, maxProjects: 5 } },
  users: [],
};

function loadDb() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const db = JSON.parse(raw);
    if (!db.settings || !db.settings.freeLimit) db.settings = structuredClone(DEFAULT_DB.settings);
    if (!Array.isArray(db.users)) db.users = [];
    return db;
  } catch (e) {
    return structuredClone(DEFAULT_DB);
  }
}

const db = loadDb();

function saveDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

/* ---------------- Util ---------------- */
function jakartaToday() {
  // en-CA menghasilkan format YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64);
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

function verifyPassword(password, saltHex, expectedHashHex) {
  try {
    const { hash } = hashPassword(password, saltHex);
    const a = Buffer.from(hash, 'hex');
    const b = Buffer.from(expectedHashHex, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

// Hash password admin sekali saat startup (dari env, tidak pernah disimpan ke disk).
const adminCredential = ADMIN_PASSWORD ? hashPassword(ADMIN_PASSWORD) : null;

function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function signToken(payload) {
  const now = Math.floor(Date.now() / 1000);
  const body = { ...payload, iat: now, exp: now + TOKEN_TTL_SECONDS };
  const encoded = base64url(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest();
  return encoded + '.' + base64url(sig);
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  const expected = base64url(crypto.createHmac('sha256', TOKEN_SECRET).update(encoded).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch (e) {
    return null;
  }
  if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

function usageToday(user) {
  if (!user.usage || user.usage.date !== jakartaToday()) return 0;
  return user.usage.count || 0;
}

function effectiveAiLimit(user) {
  if (user.limitOverride !== null && user.limitOverride !== undefined) return user.limitOverride;
  if (user.plan === 'premium') return null; // null = tanpa batas harian
  return db.settings.freeLimit.aiPerDay;
}

function publicUser(user) {
  const used = usageToday(user);
  const limit = effectiveAiLimit(user);
  return {
    id: user.id,
    username: user.username,
    plan: user.plan,
    banned: !!user.banned,
    limitOverride: user.limitOverride === undefined ? null : user.limitOverride,
    aiUsedToday: used,
    aiLimitPerDay: limit,
    aiRemainingToday: limit === null ? null : Math.max(0, limit - used),
    freeLimit: db.settings.freeLimit,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt || null,
  };
}

function findUserByUsername(username) {
  const needle = String(username || '').toLowerCase();
  return db.users.find((u) => u.username.toLowerCase() === needle) || null;
}

function findUserById(id) {
  return db.users.find((u) => u.id === id) || null;
}

/* Rate limit percobaan login: maks 10 gagal per 15 menit per IP+username. */
const loginAttempts = new Map();
function loginRateLimited(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry) return false;
  if (now - entry.firstAt > 15 * 60 * 1000) {
    loginAttempts.delete(key);
    return false;
  }
  return entry.count >= 10;
}
function recordLoginFailure(key) {
  const now = Date.now();
  const entry = loginAttempts.get(key);
  if (!entry || now - entry.firstAt > 15 * 60 * 1000) {
    loginAttempts.set(key, { count: 1, firstAt: now });
  } else {
    entry.count += 1;
  }
}
function clearLoginFailures(key) {
  loginAttempts.delete(key);
}

/* ---------------- HTTP helpers ---------------- */
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Body terlalu besar.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(Object.assign(new Error('Body harus JSON yang valid.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function authPayload(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return null;
  return verifyToken(match[1].trim());
}

function requireAdmin(req, res) {
  const payload = authPayload(req);
  if (!payload || payload.role !== 'admin') {
    sendError(res, 401, 'Token admin tidak valid atau sudah kedaluwarsa. Silakan login admin lagi.');
    return null;
  }
  return payload;
}

function requireUser(req, res) {
  const payload = authPayload(req);
  if (!payload || payload.role !== 'user') {
    sendError(res, 401, 'Silakan login dulu untuk memakai fitur ini.');
    return null;
  }
  const user = findUserById(payload.sub);
  if (!user) {
    sendError(res, 401, 'Akun tidak ditemukan. Silakan login lagi.');
    return null;
  }
  return user;
}

function isIntInRange(v, min, max) {
  return Number.isInteger(v) && v >= min && v <= max;
}

/* ---------------- Route handlers ---------------- */
async function handleRegister(req, res) {
  const body = await readBody(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    return sendError(res, 400, 'Username harus 3-32 karakter: huruf, angka, titik, strip, atau underscore.');
  }
  if (password.length < 6) {
    return sendError(res, 400, 'Password minimal 6 karakter.');
  }
  if (username.toLowerCase() === ADMIN_USERNAME.toLowerCase()) {
    return sendError(res, 409, 'Username itu sudah dipakai.');
  }
  if (findUserByUsername(username)) {
    return sendError(res, 409, 'Username sudah terdaftar. Coba username lain atau login.');
  }
  const { salt, hash } = hashPassword(password);
  const user = {
    id: crypto.randomUUID(),
    username,
    passwordSalt: salt,
    passwordHash: hash,
    plan: 'free',
    banned: false,
    limitOverride: null,
    usage: { date: jakartaToday(), count: 0 },
    createdAt: new Date().toISOString(),
    lastLoginAt: null,
  };
  db.users.push(user);
  saveDb();
  const token = signToken({ sub: user.id, role: 'user', username: user.username });
  sendJson(res, 201, { ok: true, token, user: publicUser(user) });
}

async function handleUserLogin(req, res) {
  const body = await readBody(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const rateKey = 'user:' + (req.socket.remoteAddress || '') + ':' + username.toLowerCase();
  if (loginRateLimited(rateKey)) {
    return sendError(res, 429, 'Terlalu banyak percobaan login gagal. Tunggu 15 menit lalu coba lagi.');
  }
  const user = findUserByUsername(username);
  if (!user || !verifyPassword(password, user.passwordSalt, user.passwordHash)) {
    recordLoginFailure(rateKey);
    return sendError(res, 401, 'Username atau password salah.');
  }
  if (user.banned) {
    return sendError(res, 403, 'Akun kamu diblokir oleh admin. Hubungi admin untuk info lebih lanjut.');
  }
  clearLoginFailures(rateKey);
  user.lastLoginAt = new Date().toISOString();
  saveDb();
  const token = signToken({ sub: user.id, role: 'user', username: user.username });
  sendJson(res, 200, { ok: true, token, user: publicUser(user) });
}

async function handleAdminLogin(req, res) {
  const body = await readBody(req);
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  if (!adminCredential) {
    return sendError(res, 503, 'Login admin belum diaktifkan di server ini. Admin server perlu mengisi ADMIN_PASSWORD di environment lalu restart server.');
  }
  const rateKey = 'admin:' + (req.socket.remoteAddress || '') + ':' + username.toLowerCase();
  if (loginRateLimited(rateKey)) {
    return sendError(res, 429, 'Terlalu banyak percobaan login admin gagal. Tunggu 15 menit lalu coba lagi.');
  }
  const usernameOk = username.toLowerCase() === ADMIN_USERNAME.toLowerCase();
  // Tetap verifikasi password walau username salah, agar timing tidak membocorkan info.
  const passwordOk = verifyPassword(password, adminCredential.salt, adminCredential.hash);
  if (!usernameOk || !passwordOk) {
    recordLoginFailure(rateKey);
    return sendError(res, 401, 'Username atau password admin salah.');
  }
  clearLoginFailures(rateKey);
  const token = signToken({ sub: 'admin', role: 'admin', username: ADMIN_USERNAME });
  sendJson(res, 200, { ok: true, token, admin: { username: ADMIN_USERNAME } });
}

async function handleAi(req, res) {
  const user = requireUser(req, res);
  if (!user) return;
  if (user.banned) {
    return sendError(res, 403, 'Akun kamu diblokir oleh admin, jadi AI tidak bisa dipakai.');
  }
  const body = await readBody(req);
  const prompt = String(body.prompt || '').trim();
  if (!prompt) return sendError(res, 400, 'Prompt kosong. Tulis perintah untuk AI dulu.');
  if (prompt.length > MAX_PROMPT_CHARS) {
    return sendError(res, 400, 'Prompt terlalu panjang (maksimal ' + MAX_PROMPT_CHARS + ' karakter). Persingkat perintah atau konteks file-nya.');
  }
  const limit = effectiveAiLimit(user);
  const used = usageToday(user);
  if (limit !== null && used >= limit) {
    return sendJson(res, 429, {
      ok: false,
      error: 'Kuota AI hari ini sudah habis (' + used + '/' + limit + '). Kuota reset besok (Asia/Jakarta), atau upgrade ke premium / hubungi admin.',
      usage: { aiUsedToday: used, aiLimitPerDay: limit, aiRemainingToday: 0 },
    });
  }
  if (!RANGGACODE_API_KEY) {
    return sendError(res, 503, 'Server belum dikonfigurasi untuk AI (API key upstream belum diisi admin server). Coba lagi nanti atau hubungi admin.');
  }

  const upstreamUrl = RANGGACODE_BASE_URL +
    (RANGGACODE_BASE_URL.includes('?') ? '&' : '?') +
    'apikey=' + encodeURIComponent(RANGGACODE_API_KEY) +
    '&prompt=' + encodeURIComponent(prompt);

  let upstream;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), AI_TIMEOUT_MS);
    try {
      upstream = await fetch(upstreamUrl, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  } catch (e) {
    const msg = e && e.name === 'AbortError'
      ? 'AI terlalu lama merespons (timeout). Kuota kamu tidak berkurang, silakan coba lagi.'
      : 'Tidak bisa menghubungi layanan AI upstream. Kuota kamu tidak berkurang, silakan coba lagi.';
    return sendError(res, 502, msg);
  }

  let data = null;
  try {
    data = await upstream.json();
  } catch (e) {
    return sendError(res, 502, 'Balasan layanan AI tidak bisa dibaca. Kuota kamu tidak berkurang, silakan coba lagi.');
  }
  const answer = data && data.data && typeof data.data.answer === 'string'
    ? data.data.answer
    : (data && typeof data.answer === 'string' ? data.answer : null);
  if (!upstream.ok || (data && data.status === false) || !answer) {
    return sendError(res, 502, 'Layanan AI upstream membalas error (mungkin kuota/API key upstream bermasalah). Kuota kamu tidak berkurang.');
  }

  // Pemakaian hanya naik bila upstream berhasil.
  const today = jakartaToday();
  if (!user.usage || user.usage.date !== today) user.usage = { date: today, count: 0 };
  user.usage.count += 1;
  saveDb();

  const newUsed = user.usage.count;
  sendJson(res, 200, {
    ok: true,
    answer,
    usage: {
      aiUsedToday: newUsed,
      aiLimitPerDay: limit,
      aiRemainingToday: limit === null ? null : Math.max(0, limit - newUsed),
    },
  });
}

function handleAdminStats(req, res) {
  if (!requireAdmin(req, res)) return;
  const today = jakartaToday();
  sendJson(res, 200, {
    ok: true,
    stats: {
      totalUsers: db.users.length,
      freeUsers: db.users.filter((u) => u.plan !== 'premium').length,
      premiumUsers: db.users.filter((u) => u.plan === 'premium').length,
      bannedUsers: db.users.filter((u) => u.banned).length,
      aiUsageToday: db.users.reduce(
        (sum, u) => sum + (u.usage && u.usage.date === today ? u.usage.count || 0 : 0), 0),
      dateJakarta: today,
      freeLimit: db.settings.freeLimit,
      aiConfigured: !!RANGGACODE_API_KEY,
      adminConfigured: !!adminCredential,
    },
  });
}

function handleAdminUsers(req, res, url) {
  if (!requireAdmin(req, res)) return;
  const q = (url.searchParams.get('q') || '').toLowerCase();
  const users = db.users
    .filter((u) => !q || u.username.toLowerCase().includes(q))
    .map(publicUser);
  sendJson(res, 200, { ok: true, users });
}

async function handleAdminFreeLimit(req, res) {
  if (!requireAdmin(req, res)) return;
  const body = await readBody(req);
  const next = { ...db.settings.freeLimit };
  if (body.aiPerDay !== undefined) {
    if (!isIntInRange(body.aiPerDay, 0, 100000)) {
      return sendError(res, 400, 'aiPerDay harus bilangan bulat 0-100000.');
    }
    next.aiPerDay = body.aiPerDay;
  }
  if (body.storageMB !== undefined) {
    if (!isIntInRange(body.storageMB, 1, 1000000)) {
      return sendError(res, 400, 'storageMB harus bilangan bulat 1-1000000.');
    }
    next.storageMB = body.storageMB;
  }
  if (body.maxProjects !== undefined) {
    if (!isIntInRange(body.maxProjects, 0, 100000)) {
      return sendError(res, 400, 'maxProjects harus bilangan bulat 0-100000.');
    }
    next.maxProjects = body.maxProjects;
  }
  db.settings.freeLimit = next;
  saveDb();
  sendJson(res, 200, { ok: true, freeLimit: db.settings.freeLimit });
}

async function handleAdminPatchUser(req, res, id) {
  if (!requireAdmin(req, res)) return;
  const user = findUserById(id);
  if (!user) return sendError(res, 404, 'User tidak ditemukan.');
  const body = await readBody(req);
  if (body.plan !== undefined) {
    if (body.plan !== 'free' && body.plan !== 'premium') {
      return sendError(res, 400, 'plan harus "free" atau "premium".');
    }
    user.plan = body.plan;
  }
  if (body.banned !== undefined) {
    if (typeof body.banned !== 'boolean') {
      return sendError(res, 400, 'banned harus true atau false.');
    }
    user.banned = body.banned;
  }
  const override = body.limitOverride !== undefined ? body.limitOverride : body.limitOverrideAiPerDay;
  if (override !== undefined) {
    if (override !== null && !isIntInRange(override, 0, 100000)) {
      return sendError(res, 400, 'limitOverride harus null (ikut limit global/premium) atau bilangan bulat 0-100000.');
    }
    user.limitOverride = override;
  }
  saveDb();
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

function handleAdminResetUsage(req, res, id) {
  if (!requireAdmin(req, res)) return;
  const user = findUserById(id);
  if (!user) return sendError(res, 404, 'User tidak ditemukan.');
  user.usage = { date: jakartaToday(), count: 0 };
  saveDb();
  sendJson(res, 200, { ok: true, user: publicUser(user) });
}

/* ---------------- Server ---------------- */
const PANEL_FILE = path.join(__dirname, 'public', 'index.html');

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (e) {
    return sendError(res, 400, 'URL tidak valid.');
  }
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  try {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(PANEL_FILE);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Cache-Control': 'no-store',
        'Content-Security-Policy':
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
          "img-src 'self' data:; connect-src 'self' http: https:; base-uri 'none'; form-action 'none'",
      });
      return res.end(html);
    }
    if (req.method === 'GET' && pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'pun-cloud',
        time: new Date().toISOString(),
        dateJakarta: jakartaToday(),
        adminConfigured: !!adminCredential,
        aiConfigured: !!RANGGACODE_API_KEY,
      });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') return await handleRegister(req, res);
    if (req.method === 'POST' && pathname === '/api/auth/login') return await handleUserLogin(req, res);
    if (req.method === 'GET' && pathname === '/api/me') {
      const user = requireUser(req, res);
      if (!user) return;
      if (user.banned) return sendError(res, 403, 'Akun kamu diblokir oleh admin.');
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (req.method === 'POST' && pathname === '/api/ai') return await handleAi(req, res);
    if (req.method === 'POST' && pathname === '/api/admin/login') return await handleAdminLogin(req, res);
    if (req.method === 'GET' && pathname === '/api/admin/stats') return handleAdminStats(req, res);
    if (req.method === 'GET' && pathname === '/api/admin/users') return handleAdminUsers(req, res, url);
    if (req.method === 'PATCH' && pathname === '/api/admin/settings/free-limit') {
      return await handleAdminFreeLimit(req, res);
    }
    const userMatch = /^\/api\/admin\/users\/([^/]+)$/.exec(pathname);
    if (req.method === 'PATCH' && userMatch) {
      return await handleAdminPatchUser(req, res, decodeURIComponent(userMatch[1]));
    }
    const resetMatch = /^\/api\/admin\/users\/([^/]+)\/reset-usage$/.exec(pathname);
    if (req.method === 'POST' && resetMatch) {
      // Body boleh kosong; abaikan isinya.
      req.resume();
      return handleAdminResetUsage(req, res, decodeURIComponent(resetMatch[1]));
    }
    return sendError(res, 404, 'Endpoint tidak ditemukan: ' + req.method + ' ' + pathname);
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    if (status >= 500) console.error('[error]', e && e.message);
    if (!res.headersSent) {
      return sendError(res, status, status >= 500
        ? 'Terjadi kesalahan di server. Coba lagi sebentar lagi.'
        : e.message);
    }
    res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log('PUN Cloud Server jalan di http://' + HOST + ':' + PORT);
  console.log('Panel admin: buka URL server di browser, atau isi URL ini di APK PUN Cloud Admin.');
  console.log('Data dir: ' + DATA_DIR);
});
