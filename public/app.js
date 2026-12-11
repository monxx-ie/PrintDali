/* PrintDali — front end.
 * Talks to server.js: orders are saved on the laptop running the server, so
 * phones (students) and the laptop (print shop) share the same orders live.
 * Payment: real GCash checkout through PayMongo when the server has a
 * PAYMONGO_SECRET_KEY (test mode = no real money), otherwise a demo screen.
 */

// ---------- State ----------
let CONFIG = null;          // prices, shops, papers (from the server)
let orders = [];            // all orders (kept live by the server)
const lastStatus = {};      // to detect when an order becomes "ready"

// This phone's own orders (so each phone only sees its own in "My orders")
const myKey = () => `printdali.myOrders.${CONFIG.session}`;
function myCodes() {
  try { return JSON.parse(localStorage.getItem(myKey())) || []; } catch { return []; }
}
function addMyCode(code) {
  const list = myCodes(); list.push(code);
  try { localStorage.setItem(myKey(), JSON.stringify(list)); } catch {}
}

// Signed-in student (name + student ID), remembered on this device
const STUDENT_KEY = 'printdali.student.v1';
function getStudent() {
  try { return JSON.parse(localStorage.getItem(STUDENT_KEY)); } catch { return null; }
}
function setStudent(st) {
  try {
    if (st) localStorage.setItem(STUDENT_KEY, JSON.stringify(st));
    else localStorage.removeItem(STUDENT_KEY);
  } catch {}
}
// Small hash of the student ID (same as the server), so a phone can spot its own
// orders in the public queue without anyone seeing student IDs.
function fnv(str) {
  let h = 0x811c9dc5;
  for (const ch of str) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
// An order is "mine" if this device placed it or it belongs to my student ID
function isMine(o) {
  const st = getStudent();
  if (myCodes().includes(o.code)) return true;
  if (!st) return false;
  if (o.ownerKey) return o.ownerKey === fnv(st.id.trim().toLowerCase());
  return Boolean(o.studentId && o.studentId.toLowerCase() === st.id.toLowerCase());
}

// File name etc. of orders placed on this phone (the public queue doesn't include them)
const DETAILS_KEY = 'printdali.orderDetails.v1';
function localDetails(code) {
  try { return (JSON.parse(localStorage.getItem(DETAILS_KEY)) || {})[code] || {}; } catch { return {}; }
}
function saveDetails(o) {
  try {
    const all = JSON.parse(localStorage.getItem(DETAILS_KEY)) || {};
    all[o.code] = { fileName: o.fileName, files: (o.files || []).map(f => ({ name: f.name, pages: f.pages })), studentName: o.studentName, studentId: o.studentId };
    localStorage.setItem(DETAILS_KEY, JSON.stringify(all));
  } catch {}
}

// Print shop sign-in (PIN). Kept only for this browser tab session.
const SHOP_KEY = 'printdali.shopToken.v1';
function getShopToken() { try { return sessionStorage.getItem(SHOP_KEY) || ''; } catch { return ''; } }
function setShopToken(t) {
  try { if (t) sessionStorage.setItem(SHOP_KEY, t); else sessionStorage.removeItem(SHOP_KEY); } catch {}
}

// ---------- Server calls ----------
async function api(method, url, body, headers = {}) {
  const token = getShopToken();
  if (token) headers = { ...headers, 'X-Shop-Token': token };
  const res = await fetch(url, { method, headers, body });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token && url !== '/api/shop/login') {   // PIN session expired (server restarted)
    setShopToken('');
    connectLive();
    if (currentView() === 'shop') route();
  }
  if (!res.ok) throw new Error(data.error || `Server error (${res.status})`);
  return data;
}
const getOrder = code => orders.find(o => o.code === code);

// How many orders are before this one in the same shop's line
// (everything being printed now + waiting orders placed earlier).
function aheadOf(o) {
  return orders.filter(x => x.shop === o.shop && x.code !== o.code &&
    (x.status === 'printing' || (x.status === 'waiting' && x.createdAt < o.createdAt))).length;
}
function lineText(o) {
  const n = aheadOf(o);
  return n === 0 ? "You're next in line!" : `${n} order${n > 1 ? 's' : ''} ahead of you`;
}
const delay = ms => new Promise(r => setTimeout(r, ms));

// ---------- Helpers ----------
const app = document.getElementById('app');
const peso = n => '₱' + n.toLocaleString('en-PH');
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtSize(bytes) {
  if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}
function fmtTime(t) {
  return new Date(t).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' });
}
const STATUS = {
  unpaid: { label: 'Not paid', title: 'Waiting for payment', note: 'Finish paying with GCash to send your order to the shop.' },
  waiting: { label: 'Waiting', title: 'Order received', note: 'The shop will start printing soon.' },
  printing: { label: 'Printing', title: 'Printing now', note: 'Almost there. We will alert you when it is ready.' },
  ready: { label: 'Ready', title: 'Ready for pickup', note: 'Show this order number at the counter.' },
  picked: { label: 'Picked up', title: 'Picked up', note: 'Thanks for using PrintDali!' },
};
const pill = s => `<span class="pill pill-${s}">${STATUS[s].label}</span>`;

// Tiered service fee: ₱5 up to ₱30, ₱8 for ₱31–₱100, ₱10 above ₱100
function feeFor(printing) {
  return CONFIG.feeTiers.find(t => t.upTo === null || printing <= t.upTo).fee;
}
function feeRuleText() {
  let prev = 0;
  return CONFIG.feeTiers.map(t => {
    const txt = t.upTo === null ? `${peso(t.fee)} above ${peso(prev)}` : `${peso(t.fee)} up to ${peso(t.upTo)}`;
    prev = t.upTo; return txt;
  }).join(' · ');
}
function priceFor({ pages, copies, color, paper }) {
  const perPage = CONFIG.pricePerPage[color] + (paper === 'Long' ? CONFIG.longPaperExtra : 0);
  const printing = pages * copies * perPage;
  const fee = feeFor(printing);
  return { perPage, printing, fee, total: printing + fee };
}

// Count pages of a PDF without any library (works for most normal PDFs).
async function countPdfPages(file) {
  const buf = await file.arrayBuffer();
  const text = new TextDecoder('latin1').decode(buf);
  const matches = text.match(/\/Type\s*\/Page(?!s)/g);
  return matches ? matches.length : 0;
}

// Small message. sticky = stays until the user taps OK.
function toast(msg, sticky = false) {
  const t = document.getElementById('toast');
  t.innerHTML = `<span>${esc(msg)}</span>${sticky ? '<button type="button" class="toast-ok">OK</button>' : ''}`;
  t.classList.toggle('sticky', sticky);
  t.hidden = false;
  clearTimeout(toast.timer);
  if (sticky) {
    t.querySelector('.toast-ok').onclick = () => { t.hidden = true; document.title = 'PrintDali'; };
  } else {
    toast.timer = setTimeout(() => { t.hidden = true; }, 4000);
  }
}

// "Ready for pickup" alert: stays on screen, changes the tab title,
// and shows a system notification if the browser allows it.
function readyAlert(o) {
  const msg = `Your print is ready! Pick up #${o.code} at ${o.shop}.`;
  toast(msg, true);
  document.title = '(Ready!) PrintDali';
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  if ('Notification' in window && Notification.permission === 'granted') {
    try { new Notification('PrintDali: Ready for pickup', { body: msg }); } catch {}
  }
}
function askNotificationPermission() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

// ---------- Router ----------
const currentView = () => (location.hash.replace('#', '') || 'student').split('/')[0];
function route() {
  const [view, arg] = (location.hash.replace('#', '') || 'student').split('/');
  document.querySelectorAll('.viewswitch a').forEach(a => {
    a.classList.toggle('active', a.dataset.view === (['shop', 'queue'].includes(view) ? view : 'student'));
  });
  app.classList.toggle('wide', view === 'shop' || view === 'queue');
  if (view === 'shop') return getShopToken() ? renderShop() : renderShopLogin();
  if (view === 'queue') return renderQueue();
  if (view === 'signin') return renderSignIn();
  if (view === 'new') return getStudent() ? renderNewOrder() : (location.hash = '#signin');
  if (view === 'order' && arg) return renderOrder(arg);
  return renderStudentHome();
}
window.addEventListener('hashchange', route);

// ---------- Live updates from the server ----------
function applySnapshot(snap) {
  if (snap.session !== CONFIG.session) {          // the shop pressed "Reset demo"
    CONFIG.session = snap.session;
    Object.keys(lastStatus).forEach(k => delete lastStatus[k]);
  }
  orders = snap.orders;
  const view = currentView();
  orders.forEach(o => {
    if (view !== 'shop' && isMine(o) && o.status === 'ready' && lastStatus[o.code] && lastStatus[o.code] !== 'ready') {
      readyAlert(o);
    }
    lastStatus[o.code] = o.status;
  });
  // Don't redraw while the user is filling the form, paying, or confirming a reset.
  const busy = view === 'new' || view === 'signin' || (view === 'shop' && !getShopToken()) || document.querySelector('.backdrop') || document.querySelector('#confirm .card');
  if (!busy) route();
}
let liveSource = null;
function connectLive() {
  if (liveSource) liveSource.close();
  const token = getShopToken();
  const es = liveSource = new EventSource('/api/events' + (token ? '?t=' + encodeURIComponent(token) : ''));
  es.onmessage = e => { try { applySnapshot(JSON.parse(e.data)); } catch {} };
  // EventSource reconnects by itself if the Wi-Fi drops for a moment.
}

// ---------- Student: home ----------
function renderStudentHome() {
  const st = getStudent();
  const list = orders.filter(isMine).reverse();
  app.innerHTML = `
    ${st ? `
    <div class="whoami">
      <p>Hi, <strong>${esc(st.name)}</strong> <span class="muted small">· ${esc(st.id)}</span></p>
      <button type="button" class="linkbtn" id="signout">Sign out</button>
    </div>` : ''}
    <section class="hero">
      <p class="eyebrow" style="color:var(--yellow)">PrintDali</p>
      <h1>Print ahead. Skip the pila.</h1>
      <p>Upload your file, pay online, and pick it up when it's ready.</p>
      <a class="btn btn-primary" href="${st ? '#new' : '#signin'}">${st ? 'New print order' : 'Sign in to order'}</a>
      <a class="linkback" href="#queue" style="color:var(--cream);text-align:center">View the print queue</a>
    </section>
    <section class="card">
      <h2 style="font-size:20px">My orders</h2>
      ${list.length ? list.map(o => `
        <a class="order-row" href="#order/${o.code}">
          <div class="meta">
            <p class="code">#${o.code}</p>
            <p class="small muted">${esc(o.fileName || localDetails(o.code).fileName || 'Print order')} · ${peso(o.total)}</p>
            ${o.status === 'waiting' ? `<p class="small" style="font-weight:700">${lineText(o)}</p>` : ''}
          </div>
          ${pill(o.status)}
        </a>`).join('') : `<p class="empty">No orders yet. Tap "${st ? 'New print order' : 'Sign in to order'}" to start.</p>`}
    </section>`;
  const so = document.getElementById('signout');
  if (so) so.onclick = () => { setStudent(null); renderStudentHome(); toast('Signed out.'); };
}

// ---------- Student: sign in ----------
function renderSignIn() {
  const st = getStudent() || { name: '', id: '' };
  app.innerHTML = `
    <a class="linkback" href="#student">← Back</a>
    <h1 style="font-size:26px">Sign in</h1>
    <form class="card" id="signinform" novalidate>
      <p class="muted small">So the print shop knows whose order it is.</p>
      <div class="field">
        <label for="st-name">Full name</label>
        <input class="input" id="st-name" autocomplete="name" maxlength="60" value="${esc(st.name)}" placeholder="e.g. Juan Dela Cruz" required>
      </div>
      <div class="field">
        <label for="st-id">Student ID</label>
        <input class="input" id="st-id" maxlength="20" value="${esc(st.id)}" placeholder="e.g. 2023-1234" required>
      </div>
      <p class="small" id="st-error" role="alert" style="color:var(--orange);font-weight:600" hidden></p>
      <button class="btn btn-primary btn-block" type="submit">Continue</button>
    </form>`;
  document.getElementById('signinform').onsubmit = e => {
    e.preventDefault();
    const name = document.getElementById('st-name').value.trim();
    const id = document.getElementById('st-id').value.trim();
    const err = document.getElementById('st-error');
    if (name.length < 2) { err.textContent = 'Please enter your full name.'; err.hidden = false; return; }
    if (!/^[A-Za-z0-9-]{4,20}$/.test(id)) { err.textContent = 'Please enter a valid student ID (letters, numbers and dashes only).'; err.hidden = false; return; }
    setStudent({ name, id });
    location.hash = '#new';
  };
  document.getElementById('st-name').focus();
}

// ---------- Student: new order ----------
function renderNewOrder() {
  const P = CONFIG.pricePerPage;
  const MAX_FILES = 10, MAX_BYTES = 25 * 1024 * 1024;
  // files: [{ file, pages, counted }]; form.pages is the total of all files
  const form = { files: [], pages: 0, copies: 1, color: 'bw', paper: CONFIG.papers[0], shop: CONFIG.shops[0] };

  app.innerHTML = `
    <a class="linkback" href="#student">← Back</a>
    <h1 style="font-size:26px">New print order</h1>

    <section class="card">
      <div class="field">
        <span class="label">1. Your files</span>
        <label class="dropzone" id="drop" for="file">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#D14A22" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v4h16v-4"/></svg>
          <strong id="droplabel">Tap to choose files</strong>
          <span class="small muted">PDF or Word (.docx) · up to ${MAX_FILES} files, 25 MB total</span>
        </label>
        <input id="file" type="file" accept=".pdf,.doc,.docx,application/pdf" multiple hidden>
        <div id="filelist" class="filelist"></div>
      </div>
    </section>

    <section class="card">
      <span class="label" style="font-weight:600;font-size:14px">2. Print options</span>
      <div class="field">
        <span class="label" id="colorlbl">Color</span>
        <div class="segmented" role="radiogroup" aria-labelledby="colorlbl">
          <input type="radio" name="color" id="c-bw" value="bw" checked><label for="c-bw">B&amp;W · ${peso(P.bw)}/page</label>
          <input type="radio" name="color" id="c-color" value="color"><label for="c-color">Color · ${peso(P.color)}/page</label>
        </div>
      </div>
      <div class="field">
        <span class="label" id="paperlbl">Paper size</span>
        <div class="segmented" role="radiogroup" aria-labelledby="paperlbl">
          ${CONFIG.papers.map((p, i) => `<input type="radio" name="paper" id="p-${esc(p)}" value="${esc(p)}" ${i === 0 ? 'checked' : ''}><label for="p-${esc(p)}">${esc(p)}</label>`).join('')}
        </div>
      </div>
      <div class="field">
        <span class="label" id="copieslbl">Copies</span>
        <div class="stepper" aria-labelledby="copieslbl">
          <button type="button" id="minus" aria-label="Fewer copies">−</button>
          <output id="copies">1</output>
          <button type="button" id="plus" aria-label="More copies">+</button>
        </div>
      </div>
      <div class="field">
        <label for="shop">Pick-up shop</label>
        <select class="input" id="shop">${CONFIG.shops.map(s => `<option>${esc(s)}</option>`).join('')}</select>
      </div>
    </section>

    <section class="card">
      <span class="label" style="font-weight:600;font-size:14px">3. Pay</span>
      <div class="summary" id="summary"></div>
      <button class="btn btn-primary btn-block" id="pay" disabled>Choose a file first</button>
    </section>`;

  const $ = id => document.getElementById(id);
  const fileInput = $('file'), drop = $('drop');

  function refresh() {
    form.pages = form.files.reduce((sum, f) => sum + f.pages, 0);
    const p = priceFor({ ...form, pages: Math.max(form.pages, 1) });
    $('summary').innerHTML = `
      ${form.files.length > 1 ? `<div class="line small muted"><span>${form.files.length} files</span><span>${form.pages} pages total</span></div>` : ''}
      <div class="line"><span>${form.pages} page${form.pages > 1 ? 's' : ''} × ${form.copies} cop${form.copies > 1 ? 'ies' : 'y'} × ${peso(p.perPage)}</span><span>${peso(p.printing)}</span></div>
      <div class="line"><span>PrintDali service fee</span><span>${peso(p.fee)}</span></div>
      <p class="small muted">Fee: ${feeRuleText()}</p>
      <div class="line total"><span>Total</span><span>${peso(p.total)}</span></div>`;
    const pay = $('pay');
    const has = form.files.length > 0;
    pay.disabled = !has;
    pay.textContent = has ? `Pay ${peso(p.total)} with GCash` : 'Choose a file first';
    $('droplabel').textContent = has ? 'Add more files' : 'Tap to choose files';
  }

  function renderFiles() {
    $('filelist').innerHTML = form.files.map((f, i) => `
      <div class="filechip">
        <svg width="28" height="32" viewBox="0 0 40 46" aria-hidden="true"><path d="M4 4h22l10 10v28H4z" fill="#F5C842"/><path d="M26 4v10h10" fill="#E0B232"/></svg>
        <div class="meta">
          <p>${esc(f.file.name)}</p>
          <p class="small muted">${fmtSize(f.file.size)} · ${f.counted ? 'pages counted' : 'enter pages'}</p>
        </div>
        <label class="pagesbox"><span class="small">Pages</span>
          <input class="input" type="number" min="1" max="500" inputmode="numeric" value="${f.pages}" data-i="${i}" aria-label="Pages in ${esc(f.file.name)}">
        </label>
        <button type="button" class="iconbtn" data-remove="${i}" aria-label="Remove ${esc(f.file.name)}">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>`).join('');
    $('filelist').querySelectorAll('input[data-i]').forEach(inp => {
      inp.oninput = () => { form.files[+inp.dataset.i].pages = Math.max(1, Math.min(500, parseInt(inp.value, 10) || 1)); refresh(); };
    });
    $('filelist').querySelectorAll('[data-remove]').forEach(btn => {
      btn.onclick = () => { form.files.splice(+btn.dataset.remove, 1); renderFiles(); refresh(); };
    });
  }

  async function addFiles(fileList) {
    const incoming = Array.from(fileList || []);
    for (const file of incoming) {
      if (!/\.(pdf|docx?)$/i.test(file.name)) { toast(`${file.name}: only PDF or Word files.`); continue; }
      if (form.files.length >= MAX_FILES) { toast(`Up to ${MAX_FILES} files per order.`); break; }
      const total = form.files.reduce((sum, f) => sum + f.file.size, 0) + file.size;
      if (total > MAX_BYTES) { toast('Files are too big together (max 25 MB per order).'); continue; }
      let pages = 1, counted = false;
      if (/\.pdf$/i.test(file.name)) {
        const n = await countPdfPages(file);
        if (n > 0) { pages = n; counted = true; }
      }
      form.files.push({ file, pages, counted });
    }
    renderFiles();
    refresh();
  }

  fileInput.onchange = () => { addFiles(fileInput.files); fileInput.value = ''; };
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('drag'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('drag'); addFiles(e.dataTransfer.files); });

  document.querySelectorAll('input[name=color]').forEach(r => r.onchange = () => { form.color = r.value; refresh(); });
  document.querySelectorAll('input[name=paper]').forEach(r => r.onchange = () => { form.paper = r.value; refresh(); });
  $('minus').onclick = () => { form.copies = Math.max(1, form.copies - 1); $('copies').textContent = form.copies; refresh(); };
  $('plus').onclick = () => { form.copies = Math.min(50, form.copies + 1); $('copies').textContent = form.copies; refresh(); };
  $('shop').onchange = e => { form.shop = e.target.value; };
  $('pay').onclick = () => {
    askNotificationPermission();
    if (CONFIG.paymongo) payWithPaymongo(form, $('pay'));
    else openGcash(form);
  };

  refresh();
}

// ---------- Send the order + file to the server ----------
function sendOrder(form) {
  const st = getStudent() || {};
  const info = {
    files: form.files.map(f => ({ name: f.file.name, size: f.file.size, pages: f.pages })),
    copies: form.copies, color: form.color,
    paper: form.paper, shop: form.shop, studentName: st.name, studentId: st.id,
  };
  // All files go in one upload, one after another; the server splits them by size.
  return api('POST', '/api/orders', new Blob(form.files.map(f => f.file)), {
    'Content-Type': 'application/octet-stream',
    'X-Order-Info': encodeURIComponent(JSON.stringify(info)),
  });
}

// ---------- Real GCash checkout (PayMongo) ----------
async function payWithPaymongo(form, button) {
  button.disabled = true;
  button.textContent = 'Opening GCash…';
  try {
    const { order, checkoutUrl } = await sendOrder(form);
    addMyCode(order.code);
    saveDetails(order);
    lastStatus[order.code] = order.status;
    location.href = checkoutUrl;   // PayMongo's GCash page; it sends the student back here after
  } catch (err) {
    toast(err.message);
    button.disabled = false;
    button.textContent = `Pay ${peso(priceFor(form).total)} with GCash`;
  }
}

// When the student comes back from PayMongo (?paid=A-001 or ?cancelled=A-001)
async function handlePaymentReturn() {
  const params = new URLSearchParams(location.search);
  const paid = params.get('paid'), cancelled = params.get('cancelled');
  if (!paid && !cancelled) return;
  history.replaceState(null, '', location.pathname + location.hash);   // clean the address bar
  if (paid && /^A-\d+$/.test(paid)) {
    try {
      const o = await verifyPayment(paid);
      if (o.status === 'unpaid') toast("We couldn't confirm your payment yet. Tap \"Check payment\" in a moment.");
      else toast(`Paid ${peso(o.total)} via GCash. Order #${o.code} sent to the shop!`);
    } catch (err) { toast(err.message); }
  }
  if (cancelled && /^A-\d+$/.test(cancelled)) {
    try { await api('DELETE', `/api/orders/${cancelled}`); } catch {}
    orders = orders.filter(o => o.code !== cancelled);
    toast('Payment cancelled. Your order was not sent.');
  }
}
async function verifyPayment(code) {
  const o = await api('POST', `/api/orders/${code}/verify`);
  const local = getOrder(code);
  if (local) Object.assign(local, o); else orders.push(o);
  lastStatus[code] = o.status;
  return o;
}

// ---------- Demo GCash payment (used when PayMongo is not set up) ----------
function openGcash(form) {
  const p = priceFor(form);
  const root = document.getElementById('modal-root');
  root.innerHTML = `
    <div class="backdrop" role="dialog" aria-modal="true" aria-labelledby="gc-title">
      <div class="gcash">
        <div class="bar"><span id="gc-title">GCash</span><small>DEMO · no real payment</small></div>
        <div class="body" id="gc-body">
          <p class="muted small">Pay to</p>
          <p style="font-weight:700">PrintDali · ${esc(form.shop)}</p>
          <p class="amount">${peso(p.total)}</p>
          <button class="btn btn-pay btn-block" id="gc-pay">Pay ${peso(p.total)}</button>
          <button class="btn btn-ghost btn-block" id="gc-cancel">Cancel</button>
        </div>
      </div>
    </div>`;
  const close = () => { root.innerHTML = ''; };
  document.getElementById('gc-cancel').onclick = close;
  document.getElementById('gc-pay').focus();
  document.getElementById('gc-pay').onclick = async () => {
    const body = document.getElementById('gc-body');
    body.innerHTML = `<div class="spinner" aria-hidden="true"></div><p>Processing payment and sending your file…</p>`;
    try {
      const [{ order }] = await Promise.all([sendOrder(form), delay(1000)]);
      addMyCode(order.code);
      saveDetails(order);
      lastStatus[order.code] = order.status;
      if (!getOrder(order.code)) orders.push(order);
      close();
      location.hash = '#order/' + order.code;
      toast(`Paid ${peso(order.total)}. Order #${order.code} sent to the shop!`);
    } catch (err) {
      body.innerHTML = `<p style="font-weight:700">Couldn't send your order</p><p class="small muted">${esc(err.message)}</p><button class="btn btn-ghost btn-block" id="gc-close">Close</button>`;
      document.getElementById('gc-close').onclick = close;
    }
  };
}

// ---------- Student: order status ----------
function renderOrder(code) {
  const live = getOrder(code);
  const o = live && { ...localDetails(code), ...live };
  if (!o) {
    app.innerHTML = `<a class="linkback" href="#student">← Back</a><p class="empty">Order not found.</p>`;
    return;
  }
  const steps = ['waiting', 'printing', 'ready', 'picked'];
  const idx = steps.indexOf(o.status);
  const s = STATUS[o.status];
  app.innerHTML = `
    <a class="linkback" href="#student">← My orders</a>
    <section class="status-hero ${o.status}">
      ${o.status === 'ready' ? `<svg width="72" height="72" viewBox="0 0 24 24" fill="none" stroke="#1B2433" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M8 12.5l2.5 2.5L16 9.5"/></svg>` : ''}
      <h2>${s.title}</h2>
      <p class="bigcode">#${o.code}</p>
      <p>${s.note}</p>
      <p class="small"><strong>${esc(o.shop)}</strong></p>
    </section>
    ${o.status === 'waiting' ? `
    <section class="queue" aria-live="polite">
      <p class="small muted">Your place in line</p>
      <p class="queue-num">#${aheadOf(o) + 1}</p>
      <p style="font-weight:700">${lineText(o)}</p>
      <p class="small muted">This updates live. You'll get an alert when it's ready.</p>
      <a class="linkback" href="#queue">See the full queue</a>
    </section>` : ''}
    ${o.status === 'unpaid' ? `
    <section class="card">
      <p class="small">If you already paid, tap <strong>Check payment</strong>. Unpaid orders are removed after 1 hour.</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-dark btn-small" id="checkpay">Check payment</button>
        <button class="btn btn-ghost btn-small" id="cancelorder">Cancel order</button>
      </div>
    </section>` : ''}
    <section class="card">
      <ol class="steps">
        ${steps.map((st, i) => `
          <li class="${i < idx ? 'done' : i === idx ? 'current' : ''}">
            <span class="dot" aria-hidden="true">${i < idx ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#F5C842" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7"/></svg>' : ''}</span>
            ${STATUS[st].title}${i === idx ? ' (now)' : ''}
          </li>`).join('')}
      </ol>
    </section>
    <section class="card">
      <h3 style="font-size:17px">Order details</h3>
      <div class="summary small">
        ${o.files && o.files.length ? o.files.map((f, i) => `<div class="line"><span>${i === 0 ? (o.files.length > 1 ? `Files (${o.files.length})` : 'File') : ''}</span><span style="text-align:right;overflow-wrap:anywhere">${esc(f.name)} · ${f.pages} pg</span></div>`).join('')
          : `<div class="line"><span>File</span><span style="text-align:right;overflow-wrap:anywhere">${esc(o.fileName || '—')}</span></div>`}
        <div class="line"><span>Print</span><span>${o.pages} pg × ${o.copies} · ${o.color === 'bw' ? 'B&amp;W' : 'Color'} · ${esc(o.paper)}</span></div>
        <div class="line"><span>Name</span><span>${esc(o.studentName || (getStudent() || {}).name || '')}</span></div>
        <div class="line"><span>Ordered</span><span>${fmtTime(o.createdAt)}</span></div>
        <div class="line"><span>Printing</span><span>${peso(o.printing)}</span></div>
        <div class="line"><span>PrintDali fee</span><span>${peso(o.fee)}</span></div>
        <div class="line total"><span>${o.status === 'unpaid' ? 'To pay (GCash)' : o.payment === 'gcash' ? 'Paid (GCash)' : 'Paid (GCash demo)'}</span><span>${peso(o.total)}</span></div>
      </div>
    </section>`;
  const check = document.getElementById('checkpay');
  if (check) check.onclick = async () => {
    check.disabled = true;
    try {
      const v = await verifyPayment(o.code);
      if (v.status === 'unpaid') toast('Payment not received yet.');
      else toast(`Payment confirmed! Order #${v.code} sent to the shop.`);
      renderOrder(o.code);
    } catch (err) { toast(err.message); check.disabled = false; }
  };
  const cancel = document.getElementById('cancelorder');
  if (cancel) cancel.onclick = async () => {
    try {
      await api('DELETE', `/api/orders/${o.code}`);
      orders = orders.filter(x => x.code !== o.code);
      location.hash = '#student';
      toast('Order cancelled.');
    } catch (err) { toast(err.message); }
  };
}

// ---------- Print shop dashboard ----------
let shopFilter = 'All shops';
function renderShop() {
  const paidOrders = orders.filter(o => o.status !== 'unpaid');   // unpaid orders never reach the shop
  const list = shopFilter === 'All shops' ? paidOrders : paidOrders.filter(o => o.shop === shopFilter);
  const today = new Date().toDateString();
  const todays = list.filter(o => new Date(o.createdAt).toDateString() === today);
  const col = st => list.filter(o => o.status === st).sort((a, b) => a.createdAt - b.createdAt);

  const ticket = o => `
    <article class="ticket">
      <div class="top"><span class="code">#${o.code}</span><span class="small muted">${fmtTime(o.createdAt)}</span></div>
      <p class="student">${esc(o.studentName || 'Student')} <span class="muted small">· ${esc(o.studentId || '')}</span></p>
      ${o.files && o.files.length > 1
        ? `<ul class="ticketfiles">${o.files.map(f => `<li><a href="${f.url}?t=${encodeURIComponent(getShopToken())}" target="_blank" rel="noopener">${esc(f.name)}</a> <span class="muted small">${f.pages} pg</span></li>`).join('')}</ul>`
        : `<p class="file">${esc(o.fileName)}</p>`}
      <p class="small muted">${o.pages} pg × ${o.copies} · ${o.color === 'bw' ? 'B&amp;W' : 'Color'} · ${esc(o.paper)}</p>
      <p class="small">Paid <strong>${peso(o.total)}</strong> ${o.payment === 'gcash' ? 'via GCash' : '(demo)'}${shopFilter === 'All shops' ? ` · ${esc(o.shop)}` : ''}</p>
      <div class="actions">
        ${!o.files || o.files.length <= 1 ? `<a class="btn btn-ghost btn-small" href="${o.fileUrl}?t=${encodeURIComponent(getShopToken())}" target="_blank" rel="noopener">Open file</a>` : ''}
        ${o.status === 'waiting' ? `<button class="btn btn-dark btn-small" data-act="printing" data-code="${o.code}">Start printing</button>` : ''}
        ${o.status === 'printing' ? `<button class="btn btn-primary btn-small" data-act="ready" data-code="${o.code}">Mark as ready</button>` : ''}
        ${o.status === 'ready' ? `<button class="btn btn-dark btn-small" data-act="picked" data-code="${o.code}">Picked up</button>` : ''}
      </div>
    </article>`;

  const column = (st, title) => {
    const items = col(st);
    return `<section class="column" aria-label="${title}">
      <h2>${title} <span class="count">${items.length}</span></h2>
      ${items.length ? items.map(ticket).join('') : `<p class="empty">Nothing here.</p>`}
    </section>`;
  };

  app.innerHTML = `
    <div class="shop-head">
      <div>
        <p class="eyebrow">Print shop</p>
        <h1 style="font-size:28px">Order queue</h1>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <label for="shopfilter" class="small" style="font-weight:600">Showing</label>
        <select class="input" id="shopfilter" style="width:auto">
          ${['All shops', ...CONFIG.shops].map(s => `<option ${s === shopFilter ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>
        <button class="btn btn-ghost btn-small" id="reset">Reset demo</button>
        <button class="btn btn-dark btn-small" id="lock">Lock</button>
      </div>
    </div>
    <div class="stats">
      <div class="stat"><p class="small muted">Orders today</p><p class="num">${todays.length}</p></div>
      <div class="stat"><p class="small muted">Waiting</p><p class="num">${col('waiting').length}</p></div>
      <div class="stat"><p class="small muted">Ready for pickup</p><p class="num">${col('ready').length}</p></div>
      <div class="stat"><p class="small muted">Printing sales today</p><p class="num">${peso(todays.reduce((s, o) => s + o.printing, 0))}</p></div>
    </div>
    <div class="columns">
      ${column('waiting', 'Waiting')}
      ${column('printing', 'Printing')}
      ${column('ready', 'Ready for pickup')}
    </div>
    ${col('picked').length ? `<p class="small muted">${col('picked').length} order(s) already picked up.</p>` : ''}
    <div id="confirm"></div>`;

  document.getElementById('lock').onclick = () => { setShopToken(''); connectLive(); route(); toast('Print shop locked.'); };
  document.getElementById('shopfilter').onchange = e => { shopFilter = e.target.value; renderShop(); };
  app.querySelectorAll('[data-act]').forEach(b => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const updated = await api('PATCH', `/api/orders/${b.dataset.code}`, JSON.stringify({ status: b.dataset.act }), { 'Content-Type': 'application/json' });
        Object.assign(getOrder(updated.code) || {}, updated);
        if (updated.status === 'ready') toast(`#${updated.code} marked ready. The student gets an alert.`);
        renderShop();
      } catch (err) { toast(err.message); b.disabled = false; }
    };
  });
  document.getElementById('reset').onclick = () => {
    document.getElementById('confirm').innerHTML = `
      <div class="card" role="alertdialog" aria-labelledby="rc">
        <p id="rc"><strong>Delete all orders and uploaded files?</strong> This clears the demo for every device.</p>
        <div style="display:flex;gap:8px">
          <button class="btn btn-primary btn-small" id="rc-yes">Delete all</button>
          <button class="btn btn-ghost btn-small" id="rc-no">Cancel</button>
        </div>
      </div>`;
    document.getElementById('rc-no').onclick = () => { document.getElementById('confirm').innerHTML = ''; };
    document.getElementById('rc-yes').onclick = async () => {
      try {
        await api('DELETE', '/api/orders');
        document.getElementById('confirm').innerHTML = '';
        orders = [];
        renderShop();
        toast('All orders cleared.');
      } catch (err) { toast(err.message); }
    };
  };
}

// ---------- Print shop: PIN screen ----------
function renderShopLogin() {
  app.innerHTML = `
    <section class="card pin-card">
      <p class="eyebrow">Print shop</p>
      <h1 style="font-size:26px">Staff only</h1>
      <form id="pinform" class="field" novalidate>
        <label for="pin">Enter the shop PIN</label>
        <input class="input pin-input" id="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="12" required>
        <p class="small" id="pin-error" role="alert" style="color:var(--orange);font-weight:600" hidden></p>
        <button class="btn btn-dark btn-block" type="submit">Unlock</button>
      </form>
      <p class="small muted">Student? You don't need a PIN to check your place in line.</p>
      <a class="btn btn-ghost btn-block" href="#queue">View the print queue</a>
    </section>`;
  const form = document.getElementById('pinform');
  form.onsubmit = async e => {
    e.preventDefault();
    const err = document.getElementById('pin-error');
    const btn = form.querySelector('button');
    btn.disabled = true; err.hidden = true;
    try {
      const { token } = await api('POST', '/api/shop/login', JSON.stringify({ pin: document.getElementById('pin').value }), { 'Content-Type': 'application/json' });
      setShopToken(token);
      const snap = await api('GET', '/api/orders');
      orders = snap.orders;
      connectLive();
      renderShop();
      toast('Print shop unlocked.');
    } catch (ex) {
      err.textContent = ex.message; err.hidden = false; btn.disabled = false;
      document.getElementById('pin').select();
    }
  };
  document.getElementById('pin').focus();
}

// ---------- Public queue board (students) ----------
function renderQueue() {
  const live = orders.filter(o => o.status !== 'unpaid' && o.status !== 'picked');
  const mineWaiting = live.filter(o => isMine(o) && o.status === 'waiting');
  const chip = o => `<li class="qchip ${isMine(o) ? 'mine' : ''}">#${o.code}${isMine(o) ? ' <span class="you">You</span>' : ''}</li>`;
  const lane = (title, list, cls) => `
    <div class="qlane ${cls}">
      <h3>${title} <span class="count">${list.length}</span></h3>
      ${list.length ? `<ol class="qlist">${list.map(chip).join('')}</ol>` : '<p class="empty">None</p>'}
    </div>`;
  const byShop = CONFIG.shops.map(shop => {
    const inShop = live.filter(o => o.shop === shop).sort((a, b) => a.createdAt - b.createdAt);
    return `
      <section class="qshop">
        <h2>${esc(shop)}</h2>
        <div class="qlanes">
          ${lane('Printing now', inShop.filter(o => o.status === 'printing'), 'printing')}
          ${lane('Waiting', inShop.filter(o => o.status === 'waiting'), 'waiting')}
          ${lane('Ready for pickup', inShop.filter(o => o.status === 'ready'), 'ready')}
        </div>
      </section>`;
  }).join('');
  app.innerHTML = `
    <div class="shop-head">
      <div>
        <p class="eyebrow">Live</p>
        <h1 style="font-size:28px">Print queue</h1>
      </div>
      <p class="small muted">Order numbers only. Names and files stay private.</p>
    </div>
    ${mineWaiting.length ? mineWaiting.map(o => `
      <a class="queue mine-banner" href="#order/${o.code}">
        <p class="small muted">Your order #${o.code}</p>
        <p class="queue-num">#${aheadOf(o) + 1}</p>
        <p style="font-weight:700">${lineText(o)}</p>
      </a>`).join('') : ''}
    ${byShop}`;
}

// ---------- Start ----------
async function start() {
  try {
    CONFIG = await api('GET', '/api/config');
    const snap = await api('GET', '/api/orders');
    orders = snap.orders;
    orders.forEach(o => { lastStatus[o.code] = o.status; });
  } catch {
    app.innerHTML = `
      <section class="card">
        <h2 style="font-size:20px">Can't reach the PrintDali server</h2>
        <p>Make sure the server is running on the laptop (double-click <strong>START-PrintDali.bat</strong>) and that you opened the address it shows.</p>
        <button class="btn btn-dark" onclick="location.reload()">Try again</button>
      </section>`;
    return;
  }
  await handlePaymentReturn();
  route();
  connectLive();
}
start();
