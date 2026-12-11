// PrintDali server — no extra packages needed, just Node.js 18 or newer.
// Run:  node server.js   (or double-click START-PrintDali.bat on Windows)
//
// Real GCash checkout (PayMongo, test mode): set the environment variable
// PAYMONGO_SECRET_KEY to your PayMongo secret key (sk_test_...).
// Without it, the app uses the built-in demo GCash screen instead.
//
// Print shop PIN: set the environment variable SHOP_PIN (default 1234).

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const PAYMONGO_KEY = (process.env.PAYMONGO_SECRET_KEY || '').trim();
const SHOP_PIN = String(process.env.SHOP_PIN || '1234').trim();
const PAYMONGO_API = process.env.PAYMONGO_API_BASE || 'https://api.paymongo.com/v1'; // override only for testing

// ---------- Settings (change to match real shop prices) ----------
const CONFIG = {
  pricePerPage: { bw: 2, color: 5 }, // pesos per printed page
  longPaperExtra: 1,                 // extra per page for long bond
  // Tiered PrintDali service fee, based on the printing cost of the order
  feeTiers: [
    { upTo: 30, fee: 5 },    // orders up to ₱30
    { upTo: 100, fee: 8 },   // ₱31–₱100
    { upTo: null, fee: 10 }, // above ₱100
  ],
  shops: ['Shop A, near gate', 'Shop B, CCS building'],
  papers: ['Short', 'A4', 'Long'],
};
const MAX_UPLOAD = 25 * 1024 * 1024; // 25 MB per order (all files together)
const MAX_FILES = 10;                // files per order
const UNPAID_TIMEOUT = 60 * 60 * 1000; // unpaid orders are removed after 1 hour

// ---------- Folders and saved data ----------
const PUBLIC = path.join(__dirname, 'public');
const DATA = path.join(__dirname, 'data');
const UPLOADS = path.join(__dirname, 'uploads');
const DB_FILE = path.join(DATA, 'orders.json');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(UPLOADS, { recursive: true });

const newSession = () => crypto.randomBytes(6).toString('hex');
let db = { session: newSession(), seq: 0, orders: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) }; } catch { /* first run */ }

function save() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  broadcast();
}

// ---------- Live updates (Server-Sent Events) ----------
// The print shop (signed in with the PIN) sees everything.
// Everyone else only sees the queue: order numbers and status, no names or files.
const clients = new Map(); // response -> true if print shop
function fnv(str) { // small hash so a phone can recognise its own orders without seeing student IDs
  let h = 0x811c9dc5;
  for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
const ownerKey = id => fnv(String(id || '').trim().toLowerCase());
const fullOrder = ({ checkoutId, ...o }) => o; // never send the PayMongo session id
const queueOrder = o => ({
  code: o.code, shop: o.shop, status: o.status, createdAt: o.createdAt, updatedAt: o.updatedAt,
  pages: o.pages, copies: o.copies, color: o.color, paper: o.paper,
  printing: o.printing, fee: o.fee, total: o.total, payment: o.payment, ownerKey: ownerKey(o.studentId),
});
function snapshot(shop) {
  return JSON.stringify({ session: db.session, orders: db.orders.map(shop ? fullOrder : queueOrder) });
}
function broadcast() {
  const full = `data: ${snapshot(true)}\n\n`, queue = `data: ${snapshot(false)}\n\n`;
  for (const [res, shop] of clients) res.write(shop ? full : queue);
}
setInterval(() => { for (const res of clients.keys()) res.write(': ping\n\n'); }, 25000);

// ---------- Print shop PIN ----------
const shopTokens = new Set();
const pinTries = new Map(); // ip -> { count, until }
function isShop(req, url) {
  const t = req.headers['x-shop-token'] || url.searchParams.get('t');
  return Boolean(t && shopTokens.has(t));
}
function pinMatches(pin) {
  const a = crypto.createHash('sha256').update(String(pin)).digest();
  const b = crypto.createHash('sha256').update(SHOP_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

// Remove orders that were never paid
setInterval(() => {
  const cutoff = Date.now() - UNPAID_TIMEOUT;
  const stale = db.orders.filter(o => o.status === 'unpaid' && o.createdAt < cutoff);
  if (!stale.length) return;
  stale.forEach(removeFile);
  db.orders = db.orders.filter(o => !stale.includes(o));
  save();
}, 5 * 60 * 1000);

// ---------- Helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.pdf': 'application/pdf', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
};
function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('File is too big (max 25 MB).'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function serveFile(res, baseDir, relPath) {
  const full = path.normalize(path.join(baseDir, relPath));
  if (full !== baseDir && !full.startsWith(baseDir + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  });
}
function removeFile(o) {
  const urls = (o.files && o.files.length ? o.files.map(f => f.url) : [o.fileUrl]).filter(Boolean);
  for (const u of urls) {
    const name = decodeURIComponent(u.replace('/uploads/', ''));
    fs.rmSync(path.join(UPLOADS, path.basename(name)), { force: true });
  }
}
const safeName = n => String(n).replace(/[^\w.\- ]+/g, '_').slice(-120) || 'file';
const clampInt = (v, lo, hi) => Math.max(lo, Math.min(hi, parseInt(v, 10) || lo));
const cleanText = (v, max) => String(v || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);

function feeFor(printing) {
  const tier = CONFIG.feeTiers.find(t => t.upTo === null || printing <= t.upTo);
  return tier.fee;
}
function priceFor({ pages, copies, color, paper }) {
  const perPage = CONFIG.pricePerPage[color] + (paper === 'Long' ? CONFIG.longPaperExtra : 0);
  const printing = pages * copies * perPage;
  const fee = feeFor(printing);
  return { printing, fee, total: printing + fee };
}
const STATUSES = ['waiting', 'printing', 'ready', 'picked'];

function baseUrl(req) {
  const proto = (req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return `${proto}://${req.headers.host}`;
}

// ---------- PayMongo (GCash checkout) ----------
async function paymongo(method, endpoint, body) {
  const res = await fetch(PAYMONGO_API + endpoint, {
    method,
    headers: {
      Authorization: 'Basic ' + Buffer.from(PAYMONGO_KEY + ':').toString('base64'),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = data.errors && data.errors[0] && (data.errors[0].detail || data.errors[0].code);
    throw Object.assign(new Error('GCash payment error: ' + (detail || `PayMongo returned ${res.status}`)), { status: 502 });
  }
  return data;
}
async function createCheckout(order, req) {
  const base = baseUrl(req);
  const data = await paymongo('POST', '/checkout_sessions', {
    data: {
      attributes: {
        line_items: [{
          name: `PrintDali order #${order.code}`,
          description: `${order.pages} pg x ${order.copies} (${order.color === 'bw' ? 'B&W' : 'Color'}, ${order.paper}) + PrintDali fee`,
          amount: Math.round(order.total * 100), // centavos
          currency: 'PHP',
          quantity: 1,
        }],
        payment_method_types: ['gcash'],
        description: `PrintDali order #${order.code} at ${order.shop}`,
        reference_number: order.code,
        send_email_receipt: false,
        show_description: true,
        show_line_items: true,
        success_url: `${base}/?paid=${order.code}#order/${order.code}`,
        cancel_url: `${base}/?cancelled=${order.code}#student`,
      },
    },
  });
  return { id: data.data.id, url: data.data.attributes.checkout_url };
}
function isPaid(session) {
  const a = (session && session.data && session.data.attributes) || {};
  const payments = a.payments || [];
  if (payments.some(p => (p.attributes ? p.attributes.status : p.status) === 'paid')) return true;
  const pi = a.payment_intent;
  const piStatus = pi && (pi.attributes ? pi.attributes.status : pi.status);
  return piStatus === 'succeeded';
}

// ---------- Routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);

  if (p === '/api/config' && req.method === 'GET') {
    return json(res, 200, { ...CONFIG, session: db.session, paymongo: Boolean(PAYMONGO_KEY) });
  }

  const shop = isShop(req, url);

  if (p === '/api/shop/login' && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const tries = pinTries.get(ip) || { count: 0, until: 0 };
    if (tries.until > Date.now()) return json(res, 429, { error: 'Too many wrong PINs. Try again in a few minutes.' });
    let body;
    try { body = JSON.parse((await readBody(req, 1000)).toString() || '{}'); } catch { return json(res, 400, { error: 'Bad request.' }); }
    if (!pinMatches(body.pin || '')) {
      tries.count += 1;
      if (tries.count >= 5) { tries.count = 0; tries.until = Date.now() + 5 * 60 * 1000; }
      pinTries.set(ip, tries);
      return json(res, 401, { error: 'Wrong PIN.' });
    }
    pinTries.delete(ip);
    const token = crypto.randomBytes(18).toString('hex');
    shopTokens.add(token);
    return json(res, 200, { token });
  }

  if (p === '/api/orders' && req.method === 'GET') return json(res, 200, JSON.parse(snapshot(shop)));

  if (p === '/api/events' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${snapshot(shop)}\n\n`);
    clients.set(res, shop);
    req.on('close', () => clients.delete(res));
    return;
  }

  // New order: the files are sent one after another in the request body;
  // the X-Order-Info header lists each file's name, size and page count, plus the order details.
  if (p === '/api/orders' && req.method === 'POST') {
    let info;
    try { info = JSON.parse(decodeURIComponent(req.headers['x-order-info'] || '')); } catch { return json(res, 400, { error: 'Missing order details.' }); }
    // Older single-file format still works
    const list = Array.isArray(info.files) ? info.files : [{ name: info.fileName, size: null, pages: info.pages }];
    if (!list.length) return json(res, 400, { error: 'Please choose at least one file.' });
    if (list.length > MAX_FILES) return json(res, 400, { error: `You can upload up to ${MAX_FILES} files per order.` });
    const files = list.map(f => ({ name: String(f.name || '').slice(0, 200), size: f.size == null ? null : Number(f.size), pages: clampInt(f.pages, 1, 500) }));
    if (files.some(f => !/\.(pdf|docx?)$/i.test(f.name))) return json(res, 400, { error: 'Only PDF or Word files are allowed.' });
    if (files.some(f => f.size !== null && (!Number.isInteger(f.size) || f.size <= 0))) return json(res, 400, { error: 'One of the files is empty.' });
    const studentName = cleanText(info.studentName, 60);
    const studentId = cleanText(info.studentId, 20);
    if (!studentName || !studentId) return json(res, 400, { error: 'Please sign in with your name and student ID first.' });
    const totalPages = Math.min(5000, files.reduce((sum, f) => sum + f.pages, 0));
    const order = {
      fileName: files.length === 1 ? files[0].name : `${files[0].name} + ${files.length - 1} more`,
      pages: totalPages,
      copies: clampInt(info.copies, 1, 50),
      color: info.color === 'color' ? 'color' : 'bw',
      paper: CONFIG.papers.includes(info.paper) ? info.paper : CONFIG.papers[0],
      shop: CONFIG.shops.includes(info.shop) ? info.shop : CONFIG.shops[0],
      studentName, studentId,
    };
    const body = await readBody(req, MAX_UPLOAD);
    if (!body.length) return json(res, 400, { error: 'The file is empty.' });
    if (files.length === 1 && files[0].size === null) files[0].size = body.length;
    if (files.reduce((sum, f) => sum + f.size, 0) !== body.length) return json(res, 400, { error: 'The upload was incomplete. Please try again.' });
    db.seq += 1;
    const code = 'A-' + String(db.seq).padStart(3, '0');
    let offset = 0;
    const saved = files.map((f, i) => {
      const stored = `${code}-${i + 1}-${safeName(f.name)}`;
      fs.writeFileSync(path.join(UPLOADS, stored), body.subarray(offset, offset + f.size));
      offset += f.size;
      return { name: f.name, pages: f.pages, size: f.size, url: '/uploads/' + encodeURIComponent(stored) };
    });
    const now = Date.now();
    const full = {
      code, ...order, ...priceFor(order), fileSize: body.length,
      files: saved,
      fileUrl: saved[0].url,
      payment: PAYMONGO_KEY ? 'gcash' : 'gcash-demo',
      status: PAYMONGO_KEY ? 'unpaid' : 'waiting',
      createdAt: now, updatedAt: now,
    };

    let checkoutUrl = null;
    if (PAYMONGO_KEY) {
      try {
        const checkout = await createCheckout(full, req);
        full.checkoutId = checkout.id;
        checkoutUrl = checkout.url;
      } catch (err) {
        removeFile(full);
        throw err;
      }
    }
    db.orders.push(full);
    save();
    console.log(`New order #${code} by ${studentName} (${studentId}): ${saved.length} file(s), ${totalPages} pg — ₱${full.total} ${PAYMONGO_KEY ? '(awaiting GCash)' : '(demo payment)'}`);
    return json(res, 201, { order: fullOrder(full), checkoutUrl });
  }

  // Check with PayMongo whether an order was paid
  let m = p.match(/^\/api\/orders\/(A-\d+)\/verify$/);
  if (m && req.method === 'POST') {
    const o = db.orders.find(x => x.code === m[1]);
    if (!o) return json(res, 404, { error: 'Order not found.' });
    if (o.status !== 'unpaid') return json(res, 200, queueOrder(o));
    if (!PAYMONGO_KEY || !o.checkoutId) return json(res, 400, { error: 'This order has no GCash checkout.' });
    const session = await paymongo('GET', `/checkout_sessions/${encodeURIComponent(o.checkoutId)}`);
    if (isPaid(session)) {
      o.status = 'waiting'; o.paidAt = Date.now(); o.updatedAt = Date.now();
      save();
      console.log(`Order #${o.code} paid via GCash (PayMongo).`);
    }
    return json(res, 200, queueOrder(o));
  }

  m = p.match(/^\/api\/orders\/(A-\d+)$/);
  if (m && req.method === 'PATCH') {
    if (!shop) return json(res, 401, { error: 'Print shop PIN required.' });
    const o = db.orders.find(x => x.code === m[1]);
    if (!o) return json(res, 404, { error: 'Order not found.' });
    if (o.status === 'unpaid') return json(res, 400, { error: 'This order is not paid yet.' });
    let body;
    try { body = JSON.parse((await readBody(req, 10000)).toString() || '{}'); } catch { return json(res, 400, { error: 'Bad request.' }); }
    if (!STATUSES.includes(body.status)) return json(res, 400, { error: 'Unknown status.' });
    o.status = body.status; o.updatedAt = Date.now();
    save();
    console.log(`Order #${o.code} is now: ${o.status}`);
    return json(res, 200, fullOrder(o));
  }

  // Cancel an unpaid order (student backed out of GCash)
  if (m && req.method === 'DELETE') {
    const o = db.orders.find(x => x.code === m[1]);
    if (!o) return json(res, 404, { error: 'Order not found.' });
    if (o.status !== 'unpaid') return json(res, 400, { error: 'Only unpaid orders can be cancelled.' });
    removeFile(o);
    db.orders = db.orders.filter(x => x !== o);
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/orders' && req.method === 'DELETE') {
    if (!shop) return json(res, 401, { error: 'Print shop PIN required.' });
    for (const f of fs.readdirSync(UPLOADS)) fs.rmSync(path.join(UPLOADS, f), { force: true });
    db = { session: newSession(), seq: 0, orders: [] };
    save();
    console.log('Demo reset: all orders deleted.');
    return json(res, 200, { ok: true });
  }

  if (p.startsWith('/uploads/') && req.method === 'GET') {
    if (!shop) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Print shop PIN required.'); }
    return serveFile(res, UPLOADS, p.slice('/uploads/'.length));
  }

  if (req.method === 'GET') return serveFile(res, PUBLIC, p === '/' ? 'index.html' : p.slice(1));

  json(res, 404, { error: 'Not found.' });
}

http.createServer((req, res) => {
  handle(req, res).catch(err => {
    console.error(err.message);
    if (!res.headersSent) json(res, err.status || 500, { error: err.message || 'Server error.' });
    else res.end();
  });
}).listen(PORT, '0.0.0.0', () => {
  const ips = Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
  console.log('\n  PrintDali is running!\n');
  console.log(`  On this computer:        http://localhost:${PORT}`);
  ips.forEach(ip => console.log(`  On phones (same Wi-Fi):  http://${ip}:${PORT}`));
  console.log(`\n  Payments: ${PAYMONGO_KEY ? 'GCash via PayMongo (' + (PAYMONGO_KEY.startsWith('sk_test') ? 'TEST mode' : 'LIVE mode') + ')' : 'demo GCash screen (no PAYMONGO_SECRET_KEY set)'}`);
  console.log(`  Print shop view: add  #shop  to the end of the address. PIN: ${process.env.SHOP_PIN ? '(from SHOP_PIN)' : '1234 (default)'}`);
  console.log('  Keep this window open. Press Ctrl + C to stop.\n');
});
