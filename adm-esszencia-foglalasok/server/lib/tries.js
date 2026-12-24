'use strict';
/* Limit on wrong passwords, and who is really asking.
   - A try is reserved before the password is checked, so guesses sent at the same moment count too.
   - Every address has its own limit, and all unknown devices share one. Devices that logged in before
     have their own, so a stranger who keeps guessing can't lock the owner out. */
const net = require('net');
const os = require('os');

const ADDR_TRIES = 8, ADDR_WINDOW = 15 * 60000;   // one address or known device
const POOL_TRIES = 40, POOL_WINDOW = 60 * 60000;  // all unknown devices together

const tries = new Map();
const recent = (key, ms, t) => (tries.get(key) || []).filter((x) => t - x < ms).length;

/** Reserves a try: returns a function that gives it back (after a good password), or null when over the limit. */
function take(key, pool) {
  const t = Date.now();
  for (const [k, v] of tries) {
    const keep = v.filter((x) => t - x < POOL_WINDOW);
    if (keep.length) tries.set(k, keep); else tries.delete(k);
  }
  if (recent(key, ADDR_WINDOW, t) >= ADDR_TRIES || (pool && recent(pool, POOL_WINDOW, t) >= POOL_TRIES)) return null;
  const keys = pool ? [key, pool] : [key];
  for (const k of keys) tries.set(k, (tries.get(k) || []).concat(t));
  return () => { for (const k of keys) { const a = tries.get(k); if (a) a.pop(); } };
}

/* The container itself and its neighbours (Umbrel's proxy, the website, Tükör, the tunnel). Only these may
   say in a header who the visitor is; a device on the Wi-Fi may not. 172.16/12 is Docker's default range. */
function ownNetwork(ip) {
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (!net.isIPv4(ip)) return false;
  const list = new net.BlockList();
  list.addSubnet('172.16.0.0', 12);
  for (const a of Object.values(os.networkInterfaces()).flat()) {
    if (a.family === 'IPv4' && a.cidr) list.addSubnet(a.address, +a.cidr.split('/')[1]);
  }
  return list.check(ip);
}

function clientIp(req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (!ownNetwork(peer)) return peer;
  const cf = String(req.headers['cf-connecting-ip'] || '').trim(); // Cloudflare always overwrites this one
  if (cf) return cf;
  // the last address is what our own proxy saw, the ones before it can be made up
  const all = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return all.pop() || peer;
}

/** The visitor came through Cloudflare. Nobody outside can leave these headers out. */
const fromInternet = (req) => !!(req.headers['cf-connecting-ip'] || req.headers['cf-ray']);

/** One IPv6 customer has a whole /64 network, so that counts as one address. */
function addrKey(ip) {
  if (!net.isIPv6(ip) || /^::ffff:/i.test(ip)) return ip;
  const [a, b] = ip.toLowerCase().split('%')[0].split('::');
  const head = a ? a.split(':') : [], tail = b ? b.split(':') : [];
  const full = b === undefined ? head : head.concat(Array(Math.max(0, 8 - head.length - tail.length)).fill('0'), tail);
  return full.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':') + '::/64';
}

function attempt(req, device) {
  if (device) return take('dev:' + device);
  const pool = fromInternet(req) ? '*net' : '*home';
  return take(pool + ':' + addrKey(clientIp(req)), pool);
}

/** The ones that are tried first by whoever wants to get in. */
function weakPassword(pw) {
  const p = String(pw).toLowerCase().trim();
  if (new Set(p).size < 5) return true;
  let rest = p;
  for (const w of ['esszencia', 'szepseg', 'szépség', 'marianna', 'marian', 'kozmetika', 'jelszo', 'jelszó', 'password', 'qwertz', 'qwerty', 'asdfgh', 'admin', 'umbrel',
    '123456789', '12345678', '1234567', '123456', '12345', '1234', 'abc', '2024', '2025', '2026', '2027']) rest = rest.split(w).join('');
  return rest.replace(/^[0-9 .,!?_-]+|[0-9 .,!?_-]+$/g, '').length < 4 && rest.length < 6;
}

module.exports = { attempt, take, clientIp, fromInternet, addrKey, weakPassword, _tries: tries };
