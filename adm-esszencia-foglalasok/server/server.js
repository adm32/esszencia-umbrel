'use strict';
/* ==========================================================================
   Esszencia Foglalások – booking server (no dependencies)

   Two listeners:
   • PUBLIC_PORT (published on the Umbrel as 4753) – only what the website
     needs: free times + creating a booking request. Nothing private.
   • ADMIN_PORT – the admin app (behind Umbrel's login via app_proxy):
     requests, confirm / decline / cancel, closures, settings.
   • REMOTE_PORT (published as 4754) – the same admin app for use through a
     Cloudflare Tunnel hostname, protected by its own password instead of the
     Umbrel login (which only works on the Umbrel's own address). The password
     can only be set from the Umbrel-protected address.
   Data lives in DATA_DIR as JSON (db.json, settings.json).
   All dates/times are Budapest wall-clock strings ("2026-11-03", "09:30").
   ========================================================================== */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const mail = require('./lib/mail');
const tpl = require('./lib/templates');
const servicesList = require('./lib/services');
const { attempt, clientIp, fromInternet, weakPassword } = require('./lib/tries');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ADMIN_PORT = +process.env.ADMIN_PORT || 8080;
const PUBLIC_PORT = +process.env.PUBLIC_PORT || 3001;
const REMOTE_PORT = +process.env.REMOTE_PORT || 0;
const TZ = 'Europe/Budapest';
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const ADMIN_DIR = path.join(__dirname, 'admin');
const LANGS = ['hu', 'en', 'de', 'sv'];

/* ---------------------------------------------------------------- storage */
const DEFAULT_SETTINGS = {
  // JS weekday: 0 = vasárnap … 6 = szombat. null = zárva.
  hours: { 0: null, 1: ['09:00', '18:00'], 2: ['09:00', '18:00'], 3: ['09:00', '18:00'], 4: ['09:00', '18:00'], 5: ['09:00', '18:00'], 6: ['08:00', '12:00'] },
  stepMinutes: 30,       // a kezdési időpontok lépésköze
  bufferMinutes: 0,      // szünet két vendég között
  minNoticeHours: 3,     // ennyi órával előre lehet legkorábban foglalni
  horizonDays: 60,       // legfeljebb ennyi nappal előre
  offerPerHalfDay: 3,    // adatvédelem: naponta legfeljebb ennyi időpontot mutat délelőtt és délután
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true, user: 'marianna.kosmetik@gmail.com', pass: '', fromName: 'Esszencia Szépségműhely' },
  notifyEmail: 'marianna.kosmetik@gmail.com',
  adminUrl: 'http://100.82.237.74:4752',
  siteUrl: 'https://esszenciakozmetika.hu'
};

fs.mkdirSync(DATA_DIR, { recursive: true });
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return def; } };
function writeJson(f, obj) {
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, f);
}
function merge(base, over) {
  const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
  for (const k of Object.keys(over || {})) {
    const v = over[k];
    out[k] = (v && typeof v === 'object' && !Array.isArray(v) && base && typeof base[k] === 'object' && base[k] && !Array.isArray(base[k])) ? merge(base[k], v) : v;
  }
  return out;
}

let db = readJson(DB_FILE, { bookings: [], blocks: [] });
db.bookings = db.bookings || [];
db.blocks = db.blocks || [];
let settings = merge(DEFAULT_SETTINGS, readJson(SETTINGS_FILE, {}));
const saveDb = () => writeJson(DB_FILE, db);
const saveSettings = () => writeJson(SETTINGS_FILE, settings);
if (!settings.secret) { settings.secret = crypto.randomBytes(24).toString('hex'); saveSettings(); }

/* ----------------------------------------------------------------- prices
   Every booking carries its price in Ft (b.price) for the revenue statistics.
   It is taken from the website's price list when the booking is made (or, for
   older bookings, the first time the statistics are opened) and can be
   overwritten by hand. b.priceAuto = true marks a price taken from the list;
   b.price = null means "no price" (e.g. a custom treatment nobody priced yet). */
let svcData = servicesList.loadSync(DATA_DIR);
const listPrice = (b) => servicesList.priceFor(svcData, b.service && b.service.hu, b.service && b.service.category, b.minutes);
function parsePrice(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Math.round(+String(v).replace(/[\s\u00a0\u202f.]/g, '').replace(/ft$/i, '').replace(',', '.'));
  return isFinite(n) && n >= 0 && n <= 10000000 ? n : NaN;
}
function autoPrice(b) {
  const p = listPrice(b);
  if (p != null) { b.price = p; b.priceAuto = true; } else { delete b.price; delete b.priceAuto; }
}
/** Gives a price to bookings that have never had one (bookings from before this feature). */
function fillPrices() {
  let changed = false;
  for (const b of db.bookings) {
    if (b.price !== undefined) continue;
    const p = listPrice(b);
    if (p != null) { b.price = p; b.priceAuto = true; changed = true; }
  }
  if (changed) saveDb();
}
function refreshServices() {
  return servicesList.load({ dataDir: DATA_DIR, siteUrl: settings.siteUrl })
    .then((r) => { if (r.data.categories.length) { svcData = r.data; fillPrices(); } })
    .catch(() => {});
}
fillPrices();
setTimeout(refreshServices, 3000).unref();

/* ------------------------------------------------------------------- time */
const toMin = (t) => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
const fromMin = (n) => String(Math.floor(n / 60)).padStart(2, '0') + ':' + String(n % 60).padStart(2, '0');
const dayNum = (date) => { const [y, m, d] = date.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
const weekday = (date) => (dayNum(date) + 4) % 7; // 1970-01-01 was a Thursday
const addDays = (date, n) => new Date((dayNum(date) + n) * 86400000).toISOString().slice(0, 10);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(dayNum(s)) && addDays(s, 0) === s;
const isTime = (s) => typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
function now() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  const date = p.year + '-' + p.month + '-' + p.day;
  const min = (+p.hour % 24) * 60 + +p.minute;
  return { date, min, abs: dayNum(date) * 1440 + min };
}

/* ------------------------------------------------------------ availability */
const ACTIVE = { pending: 1, confirmed: 1 };

function busy(date, excludeId) {
  const buf = settings.bufferMinutes || 0;
  const out = [];
  for (const b of db.bookings) {
    if (b.date === date && ACTIVE[b.status] && b.id !== excludeId) out.push([toMin(b.time) - buf, toMin(b.time) + b.minutes + buf]);
  }
  for (const k of db.blocks) {
    if (date >= k.date && date <= (k.dateTo || k.date)) out.push(k.allDay ? [0, 1440] : [toMin(k.from), toMin(k.to)]);
  }
  return out;
}

/** Start times a client may book on `date` for a treatment of `minutes`. */
function freeStarts(date, minutes, opts) {
  opts = opts || {};
  const h = settings.hours[weekday(date)];
  if (!h) return [];
  const t = now();
  if (!opts.admin) {
    if (date < t.date || date > addDays(t.date, settings.horizonDays)) return [];
  }
  const open = toMin(h[0]);
  const close = toMin(h[1]);
  const earliest = opts.admin ? -Infinity : t.abs + settings.minNoticeHours * 60;
  const b = busy(date, opts.excludeId);
  const step = settings.stepMinutes || 30;
  const res = [];
  // The closing time is the last possible START: a treatment may run past closing.
  for (let s = open; s <= close; s += step) {
    if (dayNum(date) * 1440 + s < earliest) continue;
    const e = s + minutes;
    if (b.some(([a, z]) => s < z && e > a)) continue;
    res.push(fromMin(s));
  }
  return res;
}

function overlaps(date, time, minutes, excludeId) {
  const s = toMin(time);
  const e = s + minutes;
  return busy(date, excludeId).some(([a, z]) => s < z && e > a);
}

/* ------------------------------------------------------- privacy: offers
   Visitors never see the real list of free times. For each day the server
   offers at most `offerPerHalfDay` times in the morning and in the afternoon,
   picked from the free ones in a secret order. A time that is not shown may be
   booked – or simply not offered – so the calendar does not reveal when the
   salon is busy. Fully booked days look like closed days.
   The secret order
   • is different for every treatment length, so comparing what a short and a
     long treatment are offered tells nothing about where bookings are, and
   • reshuffles every few hours, so offered times come and go all the time and
     a time disappearing is no sign that someone booked it.
   A booking is accepted for a time offered in the current or the previous
   window, so nobody is caught out by a reshuffle while filling in the form. */
const OFFER_WINDOW_MIN = 240;
const offerWindow = () => Math.floor(now().abs / OFFER_WINDOW_MIN);
function offered(date, minutes, win) {
  const free = freeStarts(date, minutes);
  const k = Math.max(1, settings.offerPerHalfDay || 3);
  if (!free.length) return [];
  const key = settings.secret + '|' + (win == null ? offerWindow() : win) + '|' + date + '|' + minutes;
  const rank = (t) => crypto.createHmac('sha256', key).update(t).digest().readUInt32BE(0);
  const pick = (arr) => arr.slice().sort((a, b) => rank(a) - rank(b)).slice(0, k);
  const am = free.filter((t) => toMin(t) < 720);
  const pm = free.filter((t) => toMin(t) >= 720);
  return pick(am).concat(pick(pm)).sort();
}

/* ------------------------------------------------------------- validation */
const str = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
const oneLine = (v, max) => str(v, max).replace(/\s+/g, ' ');
const isEmail = (s) => /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(s) && s.length <= 120;
const isPhone = (s) => /^[0-9+()\/.\-\s]{6,30}$/.test(s) && (s.match(/\d/g) || []).length >= 6;
const clampMinutes = (n) => { n = Math.round(+n || 60); return Math.min(240, Math.max(15, n)); };
// Public requests can only use real treatment lengths (stops fine-grained probing of the calendar).
const PUBLIC_MINUTES = [30, 45, 60, 75, 90, 120, 180];
const snapMinutes = (n) => { n = clampMinutes(n); for (const m of PUBLIC_MINUTES) if (n <= m) return m; return 180; };

/* -------------------------------------------------------------- rate limit */
const hits = new Map();
function limited(ip, max, windowMs, checkOnly) {
  const t = Date.now();
  const arr = (hits.get(ip) || []).filter((x) => t - x < windowMs);
  hits.set(ip, arr);
  if (arr.length >= max) return true;
  if (!checkOnly) arr.push(t);
  return false;
}
setInterval(() => { const t = Date.now(); for (const [k, v] of hits) if (!v.some((x) => t - x < 3600000)) hits.delete(k); }, 600000).unref();

/* ------------------------------------------------------------------ e-mail */
function smtpConfigured() { return !!(settings.smtp && settings.smtp.host && settings.smtp.user && settings.smtp.pass); }

async function sendCustomer(b, kind, message) {
  const m = tpl.customerEmail(kind, b, { message, siteUrl: settings.siteUrl });
  const rec = { kind, at: new Date().toISOString(), ok: false, error: '' };
  try {
    await mail.send(settings.smtp, { from: settings.smtp.user, fromName: settings.smtp.fromName, to: b.email, replyTo: settings.notifyEmail || settings.smtp.user, ...m });
    rec.ok = true;
  } catch (e) {
    rec.error = mail.explain(e);
    console.error('[mail] ' + kind + ' → ' + b.email + ' failed:', e.message);
  }
  b.mail = rec;
  return rec;
}

async function notifyAdmin(b) {
  if (!smtpConfigured() || !settings.notifyEmail) return;
  try {
    const m = tpl.adminNotification(b, settings.adminUrl);
    await mail.send(settings.smtp, { from: settings.smtp.user, fromName: 'Esszencia · Foglalás', to: settings.notifyEmail, replyTo: b.email, ...m });
  } catch (e) {
    console.error('[mail] notification failed:', e.message);
  }
}

/* -------------------------------------------------------------- http utils */
function send(res, status, obj, headers) {
  const body = JSON.stringify(obj);
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }, headers || {}));
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0, refused = false;
    const chunks = [];
    // Too large: stop collecting so the handler can answer 413, then hang up on whatever is still coming in.
    req.on('data', (c) => {
      if (refused) return;
      size += c.length;
      if (size <= limit) return chunks.push(c);
      refused = true;
      chunks.length = 0;
      reject(Object.assign(new Error('too large'), { status: 413 }));
      setTimeout(() => req.destroy(), 1000).unref();
    });
    req.on('end', () => {
      if (refused) return;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/* Would this be one request too many? Without it somebody could fill the whole calendar. */
const OPEN_PER_GUEST = 3; // future requests with the same phone number or e-mail address
const WEB_PER_DAY = 40;   // requests from the website in 24 hours, far above a busy day
const phoneKey = (p) => String(p || '').replace(/\D/g, '').slice(-9);
function tooManyOpen(b) {
  const today = now().date, dayAgo = new Date(Date.now() - 86400000).toISOString();
  let open = 0, day = 0;
  for (const x of db.bookings) {
    if (x.source !== 'web') continue;
    if (x.createdAt > dayAgo) day++;
    if (x.date >= today && ACTIVE[x.status] && (phoneKey(x.phone) === phoneKey(b.phone) || x.email === b.email)) open++;
  }
  return open >= OPEN_PER_GUEST || day >= WEB_PER_DAY;
}

const publicBooking = (b) => ({ id: b.id, date: b.date, time: b.time, minutes: b.minutes });

/* ============================================================ PUBLIC API */
async function publicApi(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '');

  if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true });

  if (req.method === 'GET' && p === '/api/info') {
    return send(res, 200, { hours: settings.hours, stepMinutes: settings.stepMinutes, horizonDays: settings.horizonDays, today: now().date });
  }

  if (req.method === 'GET' && p === '/api/availability') {
    if (limited('av:' + clientIp(req), 120, 600000)) return send(res, 429, { error: 'rate' });
    const t = now();
    let from = url.searchParams.get('from');
    if (!isDate(from)) from = t.date;
    const days = Math.min(62, Math.max(1, parseInt(url.searchParams.get('days'), 10) || 42));
    const minutes = snapMinutes(url.searchParams.get('minutes'));
    const out = {};
    for (let i = 0; i < days; i++) {
      const d = addDays(from, i);
      const s = offered(d, minutes);
      if (s.length) out[d] = s;
    }
    return send(res, 200, { today: t.date, lastDay: addDays(t.date, settings.horizonDays), hours: settings.hours, days: out });
  }

  if (req.method === 'POST' && p === '/api/hit') {
    if (limited('hit:' + clientIp(req), 300, 3600000)) { res.writeHead(204); return res.end(); }
    let body = {};
    try { body = await readBody(req, 2048); } catch (e) { body = {}; }
    try { recordHit(req, body || {}); } catch (e) { /* never break the site for stats */ }
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (req.method === 'POST' && p === '/api/bookings') {
    const ip = clientIp(req);
    let body;
    try { body = await readBody(req, 16384); } catch (e) { return send(res, e.status || 400, { error: 'invalid' }); }

    // Spam traps: hidden field must be empty, and a human needs a few seconds to fill the form.
    if (str(body.website, 200) || (+body.elapsed > 0 && +body.elapsed < 2500)) return send(res, 200, { ok: true, id: 'x' });
    if (limited('ip:' + ip, 12, 3600000)) return send(res, 429, { error: 'rate' });
    if (limited('ok:' + ip, 5, 3600000, true) || limited('all', 40, 3600000, true)) return send(res, 429, { error: 'rate' });

    const b = {
      id: crypto.randomBytes(6).toString('hex'),
      status: 'pending',
      source: 'web',
      date: str(body.date, 10),
      time: str(body.time, 5),
      minutes: snapMinutes(body.minutes),
      service: { hu: oneLine(body.serviceHu || body.service, 160), local: oneLine(body.serviceLocal || body.serviceHu || body.service, 160), category: oneLine(body.category, 80) },
      note: str(body.note, 1000),
      name: oneLine(body.name, 80),
      phone: oneLine(body.phone, 30),
      email: oneLine(body.email, 120).toLowerCase(),
      lang: LANGS.indexOf(body.lang) >= 0 ? body.lang : 'hu',
      createdAt: new Date().toISOString()
    };
    const errors = {};
    if (!isDate(b.date)) errors.date = 1;
    if (!isTime(b.time)) errors.time = 1;
    if (b.name.length < 2) errors.name = 1;
    if (!isPhone(b.phone)) errors.phone = 1;
    if (!isEmail(b.email)) errors.email = 1;
    if (!b.service.hu && !b.note) errors.service = 1;
    if (body.consent !== true) errors.consent = 1;
    if (Object.keys(errors).length) return send(res, 400, { error: 'invalid', fields: errors });
    if (!b.service.hu) { b.service.hu = 'Egyedi kérés'; b.service.local = b.service.local || b.service.hu; }
    autoPrice(b);

    if (tooManyOpen(b)) return send(res, 429, { error: 'rate' });

    // Final check happens here, in one synchronous step – two people can never get the same time.
    const w = offerWindow();
    if (offered(b.date, b.minutes, w).indexOf(b.time) < 0 && offered(b.date, b.minutes, w - 1).indexOf(b.time) < 0) return send(res, 409, { error: 'taken' });
    db.bookings.push(b);
    saveDb();
    limited('ok:' + ip, 5, 3600000); limited('all', 40, 3600000); // count successful requests only
    send(res, 201, { ok: true, booking: publicBooking(b) });
    notifyAdmin(b);
    return;
  }

  return send(res, 404, { error: 'not found' });
}

/* ============================================================ STATISTICS
   Anonymous, cookie-free website statistics. Only daily counters are kept.
   Unique visitors are counted with a hash of (IP + browser) and a random salt
   that is thrown away every day, so nobody can be recognised or followed. */
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const TODAY_FILE = path.join(DATA_DIR, 'stats-today.json');
let stats = readJson(STATS_FILE, { days: {} });
stats.days = stats.days || {};
let todayVis = readJson(TODAY_FILE, null);
let seen = new Set(todayVis && todayVis.seen || []);
let statsDirty = false;
const EVENTS = ['book_open', 'book_service', 'book_time', 'book_sent', 'call', 'messenger', 'email', 'map', 'lang', 'gallery', 'prices'];
const BOT_UA = /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|lighthouse|pingdom|uptime|monitor|curl|wget|python|java\/|go-http|node-fetch|axios|headless/i;

function visitorDay() {
  const d = now().date;
  if (!todayVis || todayVis.date !== d) { todayVis = { date: d, salt: crypto.randomBytes(16).toString('hex'), seen: [] }; seen = new Set(); statsDirty = true; }
  return todayVis;
}
function dayRec(d) { return stats.days[d] || (stats.days[d] = { views: 0, visitors: 0, dev: {}, lang: {}, ref: {}, ev: {} }); }
const bump = (o, k, n) => { o[k] = (o[k] || 0) + (n || 1); };
function refSource(host) {
  host = String(host || '').toLowerCase().replace(/^www\./, '').slice(0, 80);
  if (!host) return 'Közvetlen';
  if (/(^|\.)facebook\.com$|(^|\.)fb\.(com|me)$|messenger\.com$/.test(host)) return 'Facebook';
  if (/instagram\.com$/.test(host)) return 'Instagram';
  if (/(^|\.)google\.[a-z.]+$/.test(host)) return 'Google';
  if (/bing\.com$|duckduckgo\.com$|yahoo\.|ecosia\.org$/.test(host)) return 'Más keresők';
  if (/maps\.apple\.com$|waze\.com$/.test(host)) return 'Térkép';
  return host;
}
function recordHit(req, body) {
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOT_UA.test(ua)) return;
  const isView = body.t === 'view';
  if (!isView && !(body.t === 'event' && EVENTS.indexOf(body.e) >= 0)) return;
  const v = visitorDay();
  const rec = dayRec(v.date);
  if (isView) {
    const id = crypto.createHmac('sha256', v.salt).update(clientIp(req) + '|' + ua).digest('hex').slice(0, 16);
    if (!seen.has(id)) { seen.add(id); v.seen.push(id); rec.visitors++; }
    rec.views++;
    const w = +body.w || 0;
    bump(rec.dev, w && w < 760 ? 'mobile' : w && w < 1100 ? 'tablet' : 'desktop');
    if (LANGS.indexOf(body.lang) >= 0) bump(rec.lang, body.lang);
    const host = oneLine(body.ref, 120);
    if (!body.internal) {
      const src = refSource(host);
      bump(rec.ref, rec.ref[src] || Object.keys(rec.ref).length < 25 ? src : 'Egyéb');
    }
  } else if (body.t === 'event' && EVENTS.indexOf(body.e) >= 0) {
    bump(rec.ev, body.e);
    if (body.e === 'lang' && LANGS.indexOf(body.lang) >= 0) bump(rec.lang, body.lang);
  }
  statsDirty = true;
}
function flushStats() {
  if (!statsDirty) return;
  statsDirty = false;
  const cutoff = addDays(now().date, -400);
  for (const d of Object.keys(stats.days)) if (d < cutoff) delete stats.days[d];
  writeJson(STATS_FILE, stats);
  writeJson(TODAY_FILE, todayVis || {});
}
setInterval(flushStats, 30000).unref();

const budapestDate = (iso) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return p.year + '-' + p.month + '-' + p.day;
};
function statsReport(days) {
  const t = now().date;
  const from = addDays(t, -(days - 1));
  const prevFrom = addDays(from, -days);
  const empty = { views: 0, visitors: 0, dev: {}, lang: {}, ref: {}, ev: {} };
  const series = [];
  const sum = { views: 0, visitors: 0, dev: {}, lang: {}, ref: {}, ev: {} };
  const prev = { views: 0, visitors: 0 };
  for (let i = 0; i < days; i++) {
    const d = addDays(from, i);
    const r = stats.days[d] || empty;
    series.push({ d, visitors: r.visitors, views: r.views });
    sum.views += r.views; sum.visitors += r.visitors;
    for (const k of ['dev', 'lang', 'ref', 'ev']) for (const [a, n] of Object.entries(r[k] || {})) bump(sum[k], a, n);
    const pr = stats.days[addDays(prevFrom, i)];
    if (pr) { prev.views += pr.views; prev.visitors += pr.visitors; }
  }
  const inRange = (d, a, b) => d >= a && d <= b;
  const reqs = db.bookings.filter((b) => b.source !== 'manual' && b.createdAt && inRange(budapestDate(b.createdAt), from, t));
  const prevReqs = db.bookings.filter((b) => b.source !== 'manual' && b.createdAt && inRange(budapestDate(b.createdAt), prevFrom, addDays(from, -1)));
  const status = {};
  reqs.forEach((b) => bump(status, b.status));
  const services = {};
  const weekdays = [0, 0, 0, 0, 0, 0, 0];
  const hours = {};
  db.bookings.filter((b) => (b.status === 'confirmed' || b.status === 'pending') && b.createdAt && inRange(budapestDate(b.createdAt), from, t))
    .forEach((b) => { bump(services, (b.service && b.service.hu) || 'Kezelés'); weekdays[weekday(b.date)]++; bump(hours, b.time.slice(0, 2)); });
  const upcoming = db.bookings.filter((b) => b.status === 'confirmed' && b.date >= t && b.date <= addDays(t, 6)).length;
  return {
    today: t, from, days, series, totals: sum, prev, upcoming,
    bookings: { requests: reqs.length, prevRequests: prevReqs.length, status, services, weekdays, hours }
  };
}

/* ================================================================ REVENUE
   Összbevétel: every confirmed visit that has already happened counts – booked
   on the website or typed in by hand, including bookings from before this
   feature (their price is taken from the price list). Bookings are deleted after
   a year for privacy, so an anonymous line (day, treatment, price) of each old
   visit is kept in revenue-archive.json and still counts. */
const ARCHIVE_FILE = path.join(DATA_DIR, 'revenue-archive.json');
const archive = readJson(ARCHIVE_FILE, { items: [] });
archive.items = Array.isArray(archive.items) ? archive.items : [];

function isDone(b) {
  if (b.status !== 'confirmed') return false;
  const t = now();
  return b.date < t.date || (b.date === t.date && toMin(b.time) + b.minutes <= t.min);
}

function revenueReport(days) {
  const t = now().date;
  const from = addDays(t, -(days - 1));
  const prevFrom = addDays(from, -days);
  const prevTo = addDays(from, -1);
  // one list of visits: live bookings + the anonymous archive
  const visits = db.bookings.filter(isDone).map((b) => ({
    d: b.date, s: (b.service && b.service.hu) || 'Kezelés', p: b.price == null ? null : b.price,
    src: b.source === 'manual' ? 'manual' : 'web', b
  })).concat(archive.items.map((a) => ({ d: a.d, s: a.s, p: a.p, src: a.src })));

  const daily = {};
  const dailyN = {};
  const services = {};
  const sources = { web: 0, manual: 0 };
  let total = 0, count = 0, unpriced = 0, prevTotal = 0, prevCount = 0, allTotal = 0, allCount = 0, since = null;
  const missing = [];
  const monthKeys = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7) - 1 - i, 1));
    monthKeys.push(d.toISOString().slice(0, 7));
  }
  const months = {};
  monthKeys.forEach((k) => { months[k] = { m: k, v: 0, n: 0 }; });

  for (const v of visits) {
    const p = v.p || 0;
    allCount++; allTotal += p;
    if (!since || v.d < since) since = v.d;
    const mk = v.d.slice(0, 7);
    if (months[mk]) { months[mk].v += p; months[mk].n++; }
    if (v.d >= from && v.d <= t) {
      count++; total += p;
      daily[v.d] = (daily[v.d] || 0) + p;
      dailyN[v.d] = (dailyN[v.d] || 0) + 1;
      services[v.s] = (services[v.s] || 0) + p;
      sources[v.src] += p;
      if (v.p == null) {
        unpriced++;
        if (v.b && missing.length < 30) missing.push({ id: v.b.id, date: v.b.date, time: v.b.time, name: v.b.name, service: v.s });
      }
    } else if (v.d >= prevFrom && v.d <= prevTo) { prevCount++; prevTotal += p; }
  }
  const series = [];
  for (let i = 0; i < days; i++) { const d = addDays(from, i); series.push({ d, v: daily[d] || 0, n: dailyN[d] || 0 }); }

  // already confirmed visits still ahead
  let upTotal = 0, upCount = 0, upUnpriced = 0;
  for (const b of db.bookings) {
    if (b.status !== 'confirmed' || isDone(b)) continue;
    upCount++;
    if (b.price == null) upUnpriced++; else upTotal += b.price;
  }
  missing.sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  return {
    from, today: t, days, total, count, priced: count - unpriced, unpriced, prevTotal, prevCount,
    series, months: monthKeys.map((k) => months[k]), services, sources,
    upcoming: { total: upTotal, count: upCount, unpriced: upUnpriced },
    allTime: { total: allTotal, count: allCount, since },
    missing
  };
}

/* ============================================================= ADMIN API */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };

// The admin app's files are read once at start (the folder is read-only and replaced on update),
// gzipped once, and answered with an ETag so an unchanged file costs a tiny 304.
const STATIC = new Map();
for (const name of fs.readdirSync(ADMIN_DIR)) {
  const ext = path.extname(name);
  if (!MIME[ext]) continue;
  const data = fs.readFileSync(path.join(ADMIN_DIR, name));
  STATIC.set(name, {
    type: MIME[ext], data,
    gzip: /^\.(html|css|js|svg|webmanifest)$/.test(ext) ? zlib.gzipSync(data, { level: 9 }) : null,
    etag: '"' + crypto.createHash('sha1').update(data).digest('base64url').slice(0, 16) + '"'
  });
}
const STATIC_HEADERS = {
  'Cache-Control': 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'"
};

function serveStatic(req, res, p) {
  const f = STATIC.get(p === '/' ? 'index.html' : p.replace(/^\/+/, ''));
  if (!f) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
  const headers = Object.assign({ 'Content-Type': f.type, ETag: f.etag, Vary: 'Accept-Encoding' }, STATIC_HEADERS);
  if (req.headers['if-none-match'] === f.etag) { res.writeHead(304, headers); return res.end(); }
  const gz = f.gzip && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  if (gz) headers['Content-Encoding'] = 'gzip';
  const body = gz ? f.gzip : f.data;
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function settingsForClient() {
  const s = JSON.parse(JSON.stringify(settings));
  s.smtp.hasPass = !!settings.smtp.pass;
  delete s.smtp.pass;
  delete s.secret;
  s.remote = { enabled: remoteEnabled(), setAt: (settings.remote && settings.remote.setAt) || null };
  return s;
}

function state() {
  const t = now();
  const bookings = db.bookings.slice().sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time));
  const blocks = db.blocks.slice().sort((a, b) => a.date.localeCompare(b.date));
  return { today: t.date, nowMin: t.min, bookings, blocks, mailConfigured: smtpConfigured(), settings: settingsForClient() };
}

async function adminApi(req, res, ctx) {
  ctx = ctx || {};
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (!p.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method' });
    return serveStatic(req, res, p);
  }

  // Simple CSRF guard: browsers can't add custom headers on cross-site form posts.
  if (req.method !== 'GET' && req.headers['x-esszencia'] !== '1') return send(res, 403, { error: 'forbidden' });

  let body = {};
  if (req.method === 'POST' || req.method === 'PUT') {
    try { body = await readBody(req, 65536); } catch (e) { return send(res, e.status || 400, { error: 'invalid' }); }
  }

  if (req.method === 'GET' && p === '/api/admin/state') return send(res, 200, Object.assign(state(), { remoteSession: !!ctx.remote }));

  // Remote-access password: only from the Umbrel-protected address, never through the tunnel.
  if (p === '/api/admin/remote' && req.method === 'POST') {
    if (ctx.remote || fromInternet(req)) return send(res, 403, { error: 'A távoli jelszót csak az Umbrelen keresztül lehet módosítani.' });
    if (body.disable) { settings.remote = { ver: ((settings.remote && settings.remote.ver) || 0) + 1 }; saveSettings(); }
    else if (body.logoutAll) { if (remoteEnabled()) { settings.remote.ver++; saveSettings(); } }
    else {
      const pw = String(body.password || '');
      if (pw.length < 10) return send(res, 400, { error: 'A jelszó legyen legalább 10 karakter.' });
      if (pw.length > 200) return send(res, 400, { error: 'Túl hosszú jelszó.' });
      if (weakPassword(pw)) return send(res, 400, { error: 'Ezt a jelszót könnyű kitalálni. Válassz mást, például három szót egymás után.' });
      setRemotePassword(pw);
    }
    return send(res, 200, { ok: true, settings: settingsForClient() });
  }

  if (req.method === 'GET' && p === '/api/admin/services') {
    const r = await servicesList.load({ dataDir: DATA_DIR, siteUrl: settings.siteUrl, force: url.searchParams.get('refresh') === '1' });
    return send(res, 200, { source: r.source, categories: r.data.categories });
  }

  if (req.method === 'GET' && p === '/api/admin/stats') {
    const days = Math.min(365, Math.max(7, parseInt(url.searchParams.get('days'), 10) || 30));
    refreshServices(); // in the background; prices from the last known list right away
    fillPrices();
    return send(res, 200, Object.assign(statsReport(days), { revenue: revenueReport(days) }));
  }

  if (req.method === 'GET' && p === '/api/admin/slots') {
    const date = url.searchParams.get('date');
    if (!isDate(date)) return send(res, 400, { error: 'date' });
    return send(res, 200, { times: freeStarts(date, clampMinutes(url.searchParams.get('minutes')), { admin: true, excludeId: url.searchParams.get('exclude') || undefined }) });
  }

  let m = p.match(/^\/api\/admin\/bookings\/([a-f0-9]+)\/(confirm|decline|cancel|resend)$/);
  if (m && req.method === 'POST') {
    const b = db.bookings.find((x) => x.id === m[1]);
    if (!b) return send(res, 404, { error: 'Nincs ilyen foglalás.' });
    const action = m[2];
    const message = str(body.message, 1000);
    const notify = body.sendEmail !== false && !!b.email;
    if (action === 'confirm') {
      if (b.status !== 'confirmed' && overlaps(b.date, b.time, b.minutes, b.id) && !body.force) {
        return send(res, 409, { error: 'Ez az időpont ütközik egy másik foglalással vagy zárással.' });
      }
      b.status = 'confirmed';
    } else if (action === 'decline') {
      b.status = 'declined';
    } else if (action === 'cancel') {
      b.status = 'cancelled';
    }
    if (action !== 'resend') { b.message = message; b.updatedAt = new Date().toISOString(); }
    saveDb();
    let mailRec = null;
    if (notify) {
      const kind = action === 'resend' ? ({ confirmed: 'confirm', declined: 'decline', cancelled: 'cancel' }[b.status]) : action;
      if (kind) {
        if (!smtpConfigured()) mailRec = b.mail = { kind, at: new Date().toISOString(), ok: false, error: 'Az e-mail küldés még nincs beállítva (Beállítások).' };
        else mailRec = await sendCustomer(b, kind, action === 'resend' ? b.message : message);
        saveDb();
      }
    }
    return send(res, 200, { ok: true, booking: b, mail: mailRec });
  }

  m = p.match(/^\/api\/admin\/bookings\/([a-f0-9]+)$/);
  if (m && req.method === 'DELETE') {
    const i = db.bookings.findIndex((x) => x.id === m[1]);
    if (i < 0) return send(res, 404, { error: 'Nincs ilyen foglalás.' });
    db.bookings.splice(i, 1);
    saveDb();
    return send(res, 200, { ok: true });
  }
  if (m && req.method === 'PUT') {
    // Move / edit a booking (date, time, minutes, service, note, contact).
    const b = db.bookings.find((x) => x.id === m[1]);
    if (!b) return send(res, 404, { error: 'Nincs ilyen foglalás.' });
    const date = body.date != null ? str(body.date, 10) : b.date;
    const time = body.time != null ? str(body.time, 5) : b.time;
    const minutes = body.minutes != null ? clampMinutes(body.minutes) : b.minutes;
    if (!isDate(date) || !isTime(time)) return send(res, 400, { error: 'Hibás dátum vagy idő.' });
    const newPrice = 'price' in body ? parsePrice(body.price) : undefined;
    if (Number.isNaN(newPrice)) return send(res, 400, { error: 'Hibás ár. Csak számot írj be, pl. 12500.' });
    const moved = date !== b.date || time !== b.time || minutes !== b.minutes;
    if (moved && ACTIVE[b.status] && overlaps(date, time, minutes, b.id) && !body.force) return send(res, 409, { error: 'Ez az időpont ütközik egy másik foglalással vagy zárással.' });
    Object.assign(b, { date, time, minutes, updatedAt: new Date().toISOString() });
    if (body.serviceHu != null) b.service = Object.assign({}, b.service, { hu: oneLine(body.serviceHu, 160), local: oneLine(body.serviceHu, 160) });
    if (body.note != null) b.note = str(body.note, 1000);
    if (body.name != null) b.name = oneLine(body.name, 80) || b.name;
    if (body.phone != null) b.phone = oneLine(body.phone, 30);
    if (body.email != null) b.email = oneLine(body.email, 120).toLowerCase();
    if (newPrice !== undefined) { b.price = newPrice; b.priceAuto = false; }
    else if ((body.serviceHu != null || body.minutes != null) && (b.priceAuto || b.price === undefined)) autoPrice(b);
    saveDb();
    return send(res, 200, { ok: true, booking: b });
  }

  if (p === '/api/admin/bookings' && req.method === 'POST') {
    // Manual booking (e.g. taken over the phone) – confirmed straight away.
    const b = {
      id: crypto.randomBytes(6).toString('hex'), status: 'confirmed', source: 'manual',
      date: str(body.date, 10), time: str(body.time, 5), minutes: clampMinutes(body.minutes),
      service: { hu: oneLine(body.serviceHu, 160) || 'Kezelés', local: oneLine(body.serviceHu, 160) || 'Kezelés', category: oneLine(body.category, 80) },
      note: str(body.note, 1000), name: oneLine(body.name, 80), phone: oneLine(body.phone, 30),
      email: oneLine(body.email, 120).toLowerCase(), lang: LANGS.indexOf(body.lang) >= 0 ? body.lang : 'hu',
      createdAt: new Date().toISOString()
    };
    if (!isDate(b.date) || !isTime(b.time)) return send(res, 400, { error: 'Hibás dátum vagy idő.' });
    if (b.name.length < 2) return send(res, 400, { error: 'Add meg a vendég nevét.' });
    if (b.email && !isEmail(b.email)) return send(res, 400, { error: 'Hibás e-mail cím.' });
    const price = parsePrice(body.price);
    if (Number.isNaN(price)) return send(res, 400, { error: 'Hibás ár. Csak számot írj be, pl. 12500.' });
    if (price != null) { b.price = price; b.priceAuto = false; } else autoPrice(b);
    if (overlaps(b.date, b.time, b.minutes) && !body.force) return send(res, 409, { error: 'Ez az időpont ütközik egy másik foglalással vagy zárással.' });
    db.bookings.push(b);
    saveDb();
    let mailRec = null;
    if (body.sendEmail && b.email) {
      mailRec = smtpConfigured() ? await sendCustomer(b, 'confirm', '') : (b.mail = { kind: 'confirm', at: new Date().toISOString(), ok: false, error: 'Az e-mail küldés még nincs beállítva (Beállítások).' });
      saveDb();
    }
    return send(res, 201, { ok: true, booking: b, mail: mailRec });
  }

  if (p === '/api/admin/blocks' && req.method === 'POST') {
    const k = {
      id: crypto.randomBytes(6).toString('hex'),
      date: str(body.date, 10), dateTo: str(body.dateTo || body.date, 10),
      allDay: body.allDay !== false, from: str(body.from, 5), to: str(body.to, 5),
      note: oneLine(body.note, 120), createdAt: new Date().toISOString()
    };
    if (!isDate(k.date) || !isDate(k.dateTo) || k.dateTo < k.date) return send(res, 400, { error: 'Hibás dátum.' });
    if (!k.allDay && (!isTime(k.from) || !isTime(k.to) || toMin(k.to) <= toMin(k.from))) return send(res, 400, { error: 'Hibás időtartam.' });
    if (k.allDay) { k.from = ''; k.to = ''; }
    db.blocks.push(k);
    saveDb();
    return send(res, 201, { ok: true, block: k });
  }
  m = p.match(/^\/api\/admin\/blocks\/([a-f0-9]+)$/);
  if (m && req.method === 'DELETE') {
    const i = db.blocks.findIndex((x) => x.id === m[1]);
    if (i < 0) return send(res, 404, { error: 'Nincs ilyen zárás.' });
    db.blocks.splice(i, 1);
    saveDb();
    return send(res, 200, { ok: true });
  }

  if (p === '/api/admin/settings' && req.method === 'PUT') {
    const s = body || {};
    const next = JSON.parse(JSON.stringify(settings));
    if (s.hours) {
      for (let d = 0; d < 7; d++) {
        const v = s.hours[d];
        if (v === null || v === false) next.hours[d] = null;
        else if (Array.isArray(v) && isTime(v[0]) && isTime(v[1]) && toMin(v[1]) > toMin(v[0])) next.hours[d] = [v[0], v[1]];
        else if (v !== undefined) return send(res, 400, { error: 'Hibás nyitvatartás (' + ['vasárnap', 'hétfő', 'kedd', 'szerda', 'csütörtök', 'péntek', 'szombat'][d] + ').' });
      }
    }
    const num = (v, lo, hi, def) => { v = parseInt(v, 10); return isNaN(v) ? def : Math.min(hi, Math.max(lo, v)); };
    if (s.stepMinutes != null) next.stepMinutes = [15, 30, 60].indexOf(+s.stepMinutes) >= 0 ? +s.stepMinutes : 30;
    if (s.bufferMinutes != null) next.bufferMinutes = num(s.bufferMinutes, 0, 120, 0);
    if (s.minNoticeHours != null) next.minNoticeHours = num(s.minNoticeHours, 0, 168, 3);
    if (s.horizonDays != null) next.horizonDays = num(s.horizonDays, 7, 365, 60);
    if (s.offerPerHalfDay != null) next.offerPerHalfDay = num(s.offerPerHalfDay, 1, 20, 3);
    if (s.notifyEmail != null) { const e = oneLine(s.notifyEmail, 120); if (e && !isEmail(e)) return send(res, 400, { error: 'Hibás értesítési e-mail cím.' }); next.notifyEmail = e; }
    if (s.adminUrl != null) next.adminUrl = oneLine(s.adminUrl, 200);
    if (s.siteUrl != null) next.siteUrl = oneLine(s.siteUrl, 200);
    if (s.smtp) {
      if (s.smtp.user != null) { const u = oneLine(s.smtp.user, 120); if (u && !isEmail(u)) return send(res, 400, { error: 'Hibás Gmail cím.' }); next.smtp.user = u; }
      if (s.smtp.pass) next.smtp.pass = String(s.smtp.pass).replace(/\s+/g, '').slice(0, 200); // Google shows app passwords with spaces
      if (s.smtp.clearPass) next.smtp.pass = '';
      if (s.smtp.fromName != null) next.smtp.fromName = oneLine(s.smtp.fromName, 80);
      if (s.smtp.host != null) next.smtp.host = oneLine(s.smtp.host, 120) || 'smtp.gmail.com';
      if (s.smtp.port != null) next.smtp.port = num(s.smtp.port, 1, 65535, 465);
      if (s.smtp.secure != null) next.smtp.secure = !!s.smtp.secure;
    }
    settings = next;
    saveSettings();
    return send(res, 200, { ok: true, settings: settingsForClient(), mailConfigured: smtpConfigured() });
  }

  if (p === '/api/admin/test-email' && req.method === 'POST') {
    if (!smtpConfigured()) return send(res, 400, { error: 'Előbb add meg a Gmail címet és az alkalmazásjelszót, és mentsd el.' });
    const to = oneLine(body.to, 120) || settings.notifyEmail || settings.smtp.user;
    try {
      await mail.send(settings.smtp, { from: settings.smtp.user, fromName: settings.smtp.fromName, to, ...tpl.testEmail() });
      return send(res, 200, { ok: true, to });
    } catch (e) {
      return send(res, 502, { error: mail.explain(e) });
    }
  }

  return send(res, 404, { error: 'not found' });
}


/* ========================================================== REMOTE LOGIN
   Password: scrypt hash in settings.remote. Session: signed cookie
   "<version>.<expiry>.<hmac>"; bumping the version logs out every device. */
const COOKIE = 'essz_remote';
const SESSION_DAYS = 60;
const remoteEnabled = () => !!(settings.remote && settings.remote.hash);
function hashPassword(pw, salt) { return crypto.scryptSync(String(pw), salt, 64).toString('hex'); }
function setRemotePassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const ver = ((settings.remote && settings.remote.ver) || 0) + 1;
  settings.remote = { hash: hashPassword(pw, salt), salt, ver, setAt: new Date().toISOString() };
  saveSettings();
}
function checkPassword(pw) {
  if (!remoteEnabled() || typeof pw !== 'string' || !pw || pw.length > 200) return false;
  const a = Buffer.from(hashPassword(pw, settings.remote.salt), 'hex');
  const b = Buffer.from(settings.remote.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const sign = (v) => crypto.createHmac('sha256', settings.secret + '|remote').update(v).digest('hex');
function makeSession() {
  const v = settings.remote.ver + '.' + (Date.now() + SESSION_DAYS * 86400000);
  return v + '.' + sign(v);
}
function cookies(req) {
  const out = {};
  String(req.headers.cookie || '').split(';').forEach((c) => { const i = c.indexOf('='); if (i > 0) out[c.slice(0, i).trim()] = c.slice(i + 1).trim(); });
  return out;
}
function validSession(req) {
  if (!remoteEnabled()) return false;
  const t = cookies(req)[COOKIE];
  if (!t) return false;
  const parts = t.split('.');
  if (parts.length !== 3) return false;
  const v = parts[0] + '.' + parts[1];
  const sig = Buffer.from(parts[2]);
  const good = Buffer.from(sign(v));
  if (sig.length !== good.length || !crypto.timingSafeEqual(sig, good)) return false;
  return +parts[0] === settings.remote.ver && +parts[1] > Date.now();
}
function isHttps(req) {
  return req.headers['x-forwarded-proto'] === 'https' || /"scheme":"https"/.test(String(req.headers['cf-visitor'] || ''));
}
function sessionCookie(req, value, maxAge) {
  // Lax (not Strict): the session must survive opening the app from the link in a notification e-mail.
  // Cross-site writes are still blocked by the X-Esszencia header check.
  return COOKIE + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + maxAge + (isHttps(req) ? '; Secure' : '');
}
/* A browser that knew the password once: it has its own limit on wrong tries, and an e-mail goes out about
   browsers without it. A new password or "log out everywhere" makes every one of them unknown again. */
const DEVICE = COOKIE + '_eszkoz';
const DEVICE_DAYS = 365;
function deviceCookie(req, id) {
  const v = 'eszkoz.' + settings.remote.ver + '.' + id + '.' + (Date.now() + DEVICE_DAYS * 86400000);
  return DEVICE + '=' + v + '.' + sign(v) + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + DEVICE_DAYS * 86400 + (isHttps(req) ? '; Secure' : '');
}
function knownDevice(req) {
  const p = String(cookies(req)[DEVICE] || '').split('.');
  if (p.length !== 5 || !remoteEnabled()) return '';
  const sig = Buffer.from(p[4]), good = Buffer.from(sign(p.slice(0, 4).join('.')));
  if (sig.length !== good.length || !crypto.timingSafeEqual(sig, good)) return '';
  return +p[1] === settings.remote.ver && +p[3] > Date.now() ? p[2] : '';
}
function newDeviceMail(country) {
  const to = settings.notifyEmail || settings.smtp.user;
  if (!smtpConfigured() || !to) return;
  mail.send(settings.smtp, { from: settings.smtp.user, fromName: 'Esszencia · Foglalás', to, ...tpl.newDevice(now(), country) })
    .catch((e) => console.error('[mail] new device:', e.message));
}

const LOGIN_FILES = { '/login': 'login.html', '/login.js': 'login.js', '/admin.css': 'admin.css', '/icon.svg': 'icon.svg', '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png', '/manifest.webmanifest': 'manifest.webmanifest' };

async function remoteApi(req, res) {
  res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';

  if (p === '/api/login-info' && req.method === 'GET') return send(res, 200, { enabled: remoteEnabled() });
  if (p === '/api/login' && req.method === 'POST') {
    if (req.headers['x-esszencia'] !== '1') return send(res, 403, { error: 'forbidden' });
    if (!remoteEnabled()) return send(res, 403, { error: 'A távoli belépés nincs bekapcsolva. Az Umbrelen, a Beállításoknál lehet bekapcsolni.' });
    let body = {};
    try { body = await readBody(req, 4096); } catch (e) { return send(res, 400, { error: 'invalid' }); }
    const device = knownDevice(req);
    const giveBack = attempt(req, device);
    if (!giveBack) return send(res, 429, { error: 'Túl sok sikertelen próbálkozás. Próbáld újra 15 perc múlva.' });
    if (!checkPassword(body.password)) {
      await new Promise((r) => setTimeout(r, 600));
      return send(res, 401, { error: 'Hibás jelszó.' });
    }
    giveBack();
    if (!device && fromInternet(req)) newDeviceMail(String(req.headers['cf-ipcountry'] || ''));
    return send(res, 200, { ok: true }, { 'Set-Cookie': [sessionCookie(req, makeSession(), SESSION_DAYS * 86400), deviceCookie(req, device || crypto.randomBytes(9).toString('hex'))] });
  }
  if (p === '/api/logout' && req.method === 'POST') {
    if (req.headers['x-esszencia'] !== '1') return send(res, 403, { error: 'forbidden' });
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }
  if (LOGIN_FILES[p] && (req.method === 'GET' || req.method === 'HEAD') && (p !== '/login' || !validSession(req))) {
    return serveStatic(req, res, '/' + LOGIN_FILES[p]);
  }
  if (!validSession(req)) {
    if (p.startsWith('/api/')) return send(res, 401, { error: 'Jelentkezz be újra.', login: true });
    res.writeHead(302, { Location: '/login', 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/login') { res.writeHead(302, { Location: '/' }); return res.end(); }
  return adminApi(req, res, { remote: true });
}

/* ------------------------------------------------------------ housekeeping */
function purge() {
  // Personal data is not kept forever: bookings older than a year are removed.
  const cutoff = addDays(now().date, -365);
  const before = db.bookings.length + db.blocks.length;
  // The revenue statistics keep an anonymous line (day, treatment, price) of every old visit.
  const old = db.bookings.filter((b) => b.date < cutoff && isDone(b));
  if (old.length) {
    fillPrices();
    old.forEach((b) => archive.items.push({ d: b.date, s: (b.service && b.service.hu) || 'Kezelés', p: b.price == null ? null : b.price, src: b.source === 'manual' ? 'manual' : 'web' }));
    writeJson(ARCHIVE_FILE, archive);
  }
  db.bookings = db.bookings.filter((b) => b.date >= cutoff);
  db.blocks = db.blocks.filter((k) => (k.dateTo || k.date) >= cutoff);
  if (db.bookings.length + db.blocks.length !== before) saveDb();
}
purge();
setInterval(purge, 12 * 3600000).unref();

/* ------------------------------------------------------------------ start */
function wrap(handler, name) {
  return (req, res) => {
    Promise.resolve(handler(req, res)).catch((e) => {
      console.error('[' + name + ']', e);
      if (!res.headersSent) send(res, 500, { error: 'Szerverhiba.' });
    });
  };
}
const publicServer = http.createServer(wrap(publicApi, 'public'));
const adminServer = http.createServer(wrap((req, res) => adminApi(req, res), 'admin'));
const remoteServer = REMOTE_PORT ? http.createServer(wrap(remoteApi, 'remote')) : null;
publicServer.requestTimeout = adminServer.requestTimeout = 30000;
if (remoteServer) { remoteServer.requestTimeout = 30000; remoteServer.listen(REMOTE_PORT, () => console.log('Remote admin (own password) on :' + REMOTE_PORT)); }
publicServer.listen(PUBLIC_PORT, () => console.log('Public booking API on :' + PUBLIC_PORT));
adminServer.listen(ADMIN_PORT, () => console.log('Admin app on :' + ADMIN_PORT));
['SIGTERM', 'SIGINT'].forEach((sig) => process.on(sig, () => { try { flushStats(); } catch (e) {} publicServer.close(); adminServer.close(); if (remoteServer) remoteServer.close(); process.exit(0); }));

module.exports = { freeStarts, offered, weekday, now, addDays };
