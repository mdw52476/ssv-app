import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { MAKE_LOGOS } from './logos.js';
import { MODELS } from './models.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: true, autoRefreshToken: true } });

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const HOURS_ON_LIST = 10;

const SERVICES = ['C', '2C', '3C', 'WS', 'H', 'HC', 'H2C', 'H3C', '1H', '1HC', '1H2C', '1H3C'];
const STATUS_LABEL = {
  found: 'Pending', approved: 'Approved', done: 'Done', waiting_inspection: 'Waiting on Inspection',
  wholesale: 'Wholesale', declined: 'Declined', other: 'Other', voided: 'Voided',
};
const MAKES = ['Acura','Audi','BMW','Buick','Cadillac','Chevy','Chrysler','Dodge','Ford','GMC','Honda','Hyundai','Infiniti','Jeep','Kia','Lexus','Lincoln','Mazda','Mercedes','Mitsubishi','Nissan','Ram','Subaru','Tesla','Toyota','Volkswagen','Volvo'];
const COLORS = ['Black','White','Silver','Gray','Red','Blue','Green','Tan','Brown','Gold','Orange','Maroon','Navy'];

// ---------- local storage (wrapped: storage can throw in private mode) ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn('storage', e); } },
};

let dealers = store.get('dealers', []);
let dealerId = store.get('dealer', null);
let recent = store.get('recent', []);        // app-entered rows (lot list + today)
// changes waiting to upload: {id, op: 'insert' | 'update', data}. Older builds stored bare rows.
let outbox = store.get('outbox', []).map((o) => (o.op ? o : { id: o.id, op: 'insert', data: o }));
const index = {};                            // dealerId -> history rows for search

// ---------- pricing (mirrors public.service_lines in the database) ----------
function lines(code, wsPrice) {
  let c = (code || '').toUpperCase();
  if (c === 'WS') return [{ item: 'New Windshield', qty: 1, amount: Number(wsPrice) || 0 }];
  let hl = 0, ch = 0;
  if (c.startsWith('1H')) { hl = 1; c = c.slice(2); } else if (c.startsWith('H')) { hl = 2; c = c.slice(1); }
  if (c === 'C') ch = 1; else if (/^[23]C$/.test(c)) ch = +c[0]; else if (c) return [];
  const out = [];
  if (hl) out.push({ item: 'Headlamp Restoration', qty: hl, amount: hl === 2 ? 125 : 75 });
  if (ch) out.push({ item: '69 Windshield Repair Service', qty: ch, amount: [0, 69, 89, 99][ch] });
  return out;
}
const price = (v) => lines(v.service_code, v.ws_price).reduce((s, l) => s + l.amount, 0);

// Kinds of work a code covers (mirrors public.service_parts). A vehicle may be billed twice only
// for different kinds of work: H then C is fine, C then 2C is a repeat.
function parts(code) {
  let c = (code || '').toUpperCase();
  if (!c) return [];
  if (c === 'WS') return ['WS'];
  const p = [];
  if (/^1?H/.test(c)) { p.push('H'); c = c.replace(/^1?H/, ''); }
  if (/^[123]?C$/.test(c)) { p.push('C'); c = ''; }
  if (c) p.push(c);
  return p;
}
const overlaps = (a, b) => parts(a).some((x) => parts(b).includes(x));
const PART_NAME = { H: 'headlamps', C: 'chip repair', WS: 'windshield' };
const money = (n) => '$' + n.toFixed(2).replace(/\.00$/, '');

// ---------- helpers ----------
const today = () => new Date().toLocaleDateString('en-CA');
const localDate = (ts) => (ts ? new Date(ts).toLocaleDateString('en-CA') : null);
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const dealer = (id) => dealers.find((d) => d.id === id);
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2200);
}
function fmtDate(v) {
  const d = v.work_date || localDate(v.found_at);
  if (!d) return '';
  const [y, m, dd] = d.split('-'); return `${+m}/${+dd}/${y.slice(2)}`;
}
const vehTitle = (v) => [v.year, v.make, v.model].filter(Boolean).join(' ') || '(no description)';

// ---------- sync ----------
function setSync() {
  const el = $('#sync');
  el.className = 'sync' + (!navigator.onLine ? ' offline' : outbox.length ? ' pending' : '');
  el.title = !navigator.onLine ? 'Offline – changes saved on phone' : outbox.length ? `${outbox.length} change(s) waiting to sync` : 'All synced';
}
let flushing = false;
async function flush() {
  if (flushing || !navigator.onLine || !outbox.length) { setSync(); return; }
  flushing = true;
  try {
    while (outbox.length) {
      const { id, op, data } = outbox[0];
      const { error } = op === 'insert'
        ? await sb.from('vehicles').upsert(data, { onConflict: 'id' })
        : await sb.from('vehicles').update(data).eq('id', id);
      if (error) { console.warn('sync failed', error); break; }
      outbox.shift(); store.set('outbox', outbox);
    }
  } finally { flushing = false; setSync(); }
}
window.addEventListener('online', () => { flush(); refresh(); });
window.addEventListener('offline', setSync);
setInterval(flush, 30000);

// Coming back to the app (switching from another app, unlocking the phone): pull fresh data
// so search and lists include anything entered on another device.
let lastRefresh = 0;
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !started || Date.now() - lastRefresh < 60e3) return;
  lastRefresh = Date.now();
  await flush(); await refresh(true);
});

const COLS = 'id,dealer_id,stock,vin,year,make,model,color,service_code,ws_price,ws_part,status,status_note,approved_by,notes,found_at,approved_at,done_at,work_date,invoice_id,legacy_invoice_no,source';

// Fields the app may change on an existing vehicle. Only the ones that actually changed are sent,
// so a stale copy on the phone can't overwrite newer data (dates, invoice links) set elsewhere.
const EDITABLE = ['dealer_id', 'stock', 'vin', 'year', 'make', 'model', 'color', 'service_code', 'ws_price', 'ws_part',
  'status', 'status_note', 'approved_by', 'notes', 'found_at', 'approved_at', 'done_at', 'work_date'];

function save(row) {
  row = { ...row };
  const i = recent.findIndex((r) => r.id === row.id);
  const prev = i >= 0 ? recent[i] : null;
  if (i >= 0) recent[i] = row; else recent.unshift(row);
  store.set('recent', recent);
  if (prev && prev.dealer_id !== row.dealer_id && index[prev.dealer_id]) {
    index[prev.dealer_id] = index[prev.dealer_id].filter((r) => r.id !== row.id);
  }
  const idx = index[row.dealer_id];
  if (idx) { const j = idx.findIndex((r) => r.id === row.id); if (j >= 0) idx[j] = row; else idx.unshift(row); }
  const queued = outbox.find((o) => o.id === row.id);
  if (!prev || queued?.op === 'insert') {
    outbox = outbox.filter((o) => o.id !== row.id).concat({ id: row.id, op: 'insert', data: row });
  } else {
    const patch = {};
    EDITABLE.forEach((k) => { if ((prev[k] ?? null) !== (row[k] ?? null)) patch[k] = row[k] ?? null; });
    if (!Object.keys(patch).length) { render(); return; }
    if (queued) Object.assign(queued.data, patch);
    else outbox.push({ id: row.id, op: 'update', data: patch });
  }
  store.set('outbox', outbox);
  render(); flush();
}

// ---------- data loading ----------
async function loadDealers() {
  const { data, error } = await sb.from('dealers').select('*').order('sort');
  if (!error && data) { dealers = data; store.set('dealers', dealers); }
}
async function loadRecent() {
  const since = new Date(Date.now() - 48 * 3600e3).toISOString();
  const { data, error } = await sb.from('vehicles').select(COLS).eq('source', 'app')
    .or(`found_at.gte.${since},status.eq.found,status.eq.waiting_inspection,status.eq.approved,done_at.gte.${since}`)
    .order('found_at', { ascending: false }).limit(1000);
  if (error || !data) return;
  // Server rows win, with any not-yet-synced local changes laid on top.
  const local = new Map(recent.map((r) => [r.id, r]));
  const server = new Set(data.map((r) => r.id));
  recent = data.map((r) => {
    const q = outbox.find((o) => o.id === r.id);
    return q ? { ...r, ...q.data } : r;
  }).concat(outbox.filter((o) => o.op === 'insert' && !server.has(o.id)).map((o) => local.get(o.id) || o.data));
  store.set('recent', recent);
}
async function loadIndex(id, force = false) {
  if (!id) return;
  if (!index[id]) index[id] = store.get('idx:' + id, null);
  if (index[id] && !force && index[id]._fresh) return;
  if (!navigator.onLine) { index[id] = index[id] || []; return; }
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('vehicles')
      .select('id,dealer_id,stock,vin,year,make,model,color,service_code,status,status_note,found_at,work_date,invoice_id,legacy_invoice_no,source')
      .eq('dealer_id', id).order('found_at', { ascending: false }).range(from, from + 999);
    if (error) { console.warn(error); return; }
    rows.push(...data);
    if (data.length < 1000) break;
  }
  index[id] = rows;
  store.set('idx:' + id, rows);
  index[id]._fresh = true;
}
let invoiceNo = store.get('invoiceNo', {});   // invoice id -> QuickBooks invoice #
async function loadInvoices() {
  const { data, error } = await sb.from('invoices').select('id,doc_number');
  if (error || !data) return;
  invoiceNo = Object.fromEntries(data.map((i) => [i.id, i.doc_number]));
  store.set('invoiceNo', invoiceNo);
}
async function refresh(force = false) {
  if (!navigator.onLine) { render(); return; }
  await Promise.all([loadDealers(), loadRecent(), loadInvoices()]);
  fillDealers();
  await loadIndex(dealerId, force);
  if (bookOpen() && bookDealer !== dealerId) await loadIndex(bookDealer, force);
  render(); setSync();
}

// ---------- rendering ----------
function fillDealers() {
  const sel = $('#dealer');
  const active = dealers.filter((d) => d.active);
  if (!dealerId || !active.some((d) => d.id === dealerId)) dealerId = active[0]?.id || null;
  const opt = (d) => `<option value="${d.id}">${esc(d.name)}</option>`;
  sel.innerHTML = active.map(opt).join('');
  // Retired accounts can be looked up in the Book but never worked in, so they're only offered there.
  const retired = dealers.filter((d) => !d.active);
  if (bookOpen()) {
    if (retired.length) sel.innerHTML += `<optgroup label="Retired">${retired.map(opt).join('')}</optgroup>`;
    if (!retired.some((d) => d.id === bookDealer)) bookDealer = dealerId;
  }
  const show = bookOpen() ? bookDealer : dealerId;
  if (show) sel.value = show;
  store.set('dealer', dealerId);
}

// Undecided vehicles stay until they get a status; everything else drops off after HOURS_ON_LIST.
function onLot(v) {
  return v.dealer_id === dealerId &&
    (['found', 'waiting_inspection'].includes(v.status) || Date.now() - new Date(v.found_at).getTime() < HOURS_ON_LIST * 3600e3);
}
function vehCard(v, { showDealer = false, doneBtn = false, showDate = false } = {}) {
  const pend = outbox.some((r) => r.id === v.id);
  const entered = localDate(v.found_at);
  const sub = [showDate && entered !== today() && fmtDate({ work_date: entered }), v.color, v.stock && `Stk ${v.stock}`, v.vin && `VIN …${String(v.vin).slice(-8)}`,
    showDealer && dealer(v.dealer_id)?.code].filter(Boolean).join(' · ');
  const btn = doneBtn && (v.status === 'approved' || v.status === 'done') && !v.invoice_id
    ? `<button class="btn small done-btn ${v.status === 'done' ? 'ok' : ''}" data-done="${v.id}">${v.status === 'done' ? '✓ Done' : 'Done'}</button>` : '';
  return `<div class="veh ${pend ? 'unsynced' : ''}" data-id="${v.id}">
    <span class="code">${esc(v.service_code || '—')}</span>
    <div class="main"><div class="t">${esc(vehTitle(v))}</div><div class="s">${esc(sub)}</div></div>
    ${btn || (v.invoice_id ? '<span class="st done">Invoiced</span>' : `<span class="st ${v.status}">${STATUS_LABEL[v.status]}</span>`)}
  </div>`;
}
function renderLot() {
  const rows = recent.filter(onLot).sort((a, b) => new Date(b.found_at) - new Date(a.found_at));
  $('#lot-count').textContent = rows.length;
  $('#lot').innerHTML = rows.length ? rows.map((v) => vehCard(v, { doneBtn: true, showDate: true })).join('')
    : '<div class="empty">Nothing on the list yet.<br>Search a stock # or VIN to start.</div>';
}
function renderToday() {
  const t = today();
  // Approved work still to do, plus work done with today's work date (not when Done was tapped:
  // a back-dated job belongs to its own day).
  const rows = recent.filter((v) => (v.status === 'approved' && !v.invoice_id) ||
    (v.status === 'done' && (v.work_date || localDate(v.done_at)) === t));
  const by = {};
  rows.forEach((v) => (by[v.dealer_id] ||= []).push(v));
  let total = 0;
  const html = Object.entries(by).map(([id, vs]) => {
    const sum = vs.reduce((s, v) => s + price(v), 0); total += sum;
    return `<div class="dealer-group"><h3>${esc(dealer(id)?.name || '?')} · ${vs.length} · ${money(sum)}</h3>
      ${vs.map((v) => vehCard(v, { doneBtn: true })).join('')}</div>`;
  }).join('');
  $('#today').innerHTML = html || '<div class="empty">No approved vehicles today.</div>';
  $('#today-total').textContent = rows.length ? `${rows.length} · ${money(total)}` : '';
}
function renderSearch() {
  const q = norm($('#q').value);
  const el = $('#results');
  $('#q-clear').classList.toggle('hidden', !$('#q').value);
  if (q.length < 3) { el.innerHTML = ''; return; }
  const pool = new Map();
  (index[dealerId] || []).forEach((r) => pool.set(r.id, r));
  recent.filter((r) => r.dealer_id === dealerId).forEach((r) => pool.set(r.id, r));
  const hits = [...pool.values()].filter((r) => norm(r.stock).includes(q) || norm(r.vin).includes(q))
    .sort((a, b) => new Date(b.found_at) - new Date(a.found_at));
  const d = dealer(dealerId);
  // Same place every time: stock # left, VIN right. The likelier one is only highlighted.
  const best = hits.length ? (hits.some((r) => norm(r.stock).includes(q)) ? 'stock' : 'vin') : guessField(q);
  const btn = (f, label) => `<button class="btn small ${f === best ? 'primary' : ''}" data-prefill="${f}">Add ${esc(q)} as ${label}</button>`;
  const addButtons = `<div class="add-as">${btn('stock', 'Stk#')}${btn('vin', 'VIN')}</div>`;
  if (!hits.length) {
    const note = index[dealerId] ? '' : ' (history not loaded – go online once)';
    el.innerHTML = `<div class="banner ok">✓ No prior work on ${esc(q)} at ${esc(d?.name || '')}${note}</div>${addButtons}`;
    return;
  }
  // "Already done" is only work actually done/invoiced; other matches are summarized by their own status.
  const isDone = (r) => r.status === 'done' || !!r.invoice_id;
  const svcNames = (rs) => [...new Set(rs.flatMap((r) => parts(r.service_code)))].map((p) => PART_NAME[p] || p).join(', ');
  const doneHits = hits.filter(isDone);
  const byStatus = {};
  hits.filter((r) => !isDone(r)).forEach((r) => (byStatus[r.status] ||= []).push(r));
  const lines = [];
  if (doneHits.length) lines.push(`Already done: ${svcNames(doneHits) || 'see below'} — a different service is OK`);
  Object.entries(byStatus).forEach(([s, rs]) => {
    const names = svcNames(rs);
    lines.push(`${STATUS_LABEL[s] || s}${names ? ': ' + names : ''}`);
  });
  el.innerHTML = `<div class="banner ${doneHits.length ? 'bad' : 'warn'}">⚠ ${hits.length} match${hits.length > 1 ? 'es' : ''} at ${esc(d?.code || '')}` +
    lines.map((l) => `<br><span style="font-weight:600">${esc(l)}</span>`).join('') + `</div>` + addButtons +
    hits.slice(0, 25).map((r) => `<div class="hit" data-id="${r.id}" role="button" tabindex="0">
      <b>${esc(fmtDate(r))}</b> · <b>${esc(r.service_code || '—')}</b> · ${esc(vehTitle(r))} ${esc(r.color || '')}<br>
      <span class="muted">Stk ${esc(r.stock || '—')} · VIN ${esc(r.vin || '—')} · ${esc(r.invoice_id ? 'Invoiced' : STATUS_LABEL[r.status])}${r.legacy_invoice_no ? ' · Inv ' + esc(r.legacy_invoice_no) : ''}${r.status_note ? ' · ' + esc(r.status_note) : ''}</span>
    </div>`).join('');
}
// Is a search more likely this dealer's stock # or a VIN tail? Compare its letter/digit shape
// (e.g. "A99999A") with the shapes of this dealer's past stock numbers and VIN endings.
function guessField(q) {
  const shape = (s) => s.replace(/[A-Z]/g, 'A').replace(/[0-9]/g, '9');
  const target = shape(q);
  let stock = 0, vin = 0;
  for (const r of index[dealerId] || []) {
    if (r.stock && shape(norm(r.stock)) === target) stock++;
    if (r.vin && norm(r.vin).length >= q.length && shape(norm(r.vin).slice(-q.length)) === target) vin++;
  }
  if (!stock && !vin) return /[A-Z]/.test(q) ? 'stock' : 'vin';
  return stock >= vin ? 'stock' : 'vin';
}
// ---------- book: full history for one dealer ----------
let bookDealer = null;   // the account at the top, or a retired one picked while the Book is open
let bookLimit = 150;
const bookOpen = () => !$('#tab-book').classList.contains('hidden');
const dayOf = (v) => v.work_date || localDate(v.found_at) || '';
const BOOK_STATUS = {
  billed: ['done'], open: ['found', 'approved', 'waiting_inspection'],
  notbilled: ['wholesale', 'declined', 'other', 'voided'],
};
function renderBook() {
  if (!bookOpen()) return;
  const el = $('#book');
  if (!index[bookDealer]) { el.innerHTML = '<div class="empty">Loading…</div>'; $('#book-more').classList.add('hidden'); return; }
  const pool = new Map(index[bookDealer].map((r) => [r.id, r]));
  recent.filter((r) => r.dealer_id === bookDealer).forEach((r) => pool.set(r.id, r));
  const st = $('#book-status').value, svc = $('#book-svc').value, q = norm($('#book-q').value);
  const rows = [...pool.values()].filter((v) =>
    (st === 'all' || BOOK_STATUS[st].includes(v.status)) &&
    (svc === 'all' || parts(v.service_code).includes(svc)) &&
    (!q || norm([v.stock, v.vin, v.year, v.make, v.model, v.color].join(' ')).includes(q)))
    .sort((a, b) => dayOf(b).localeCompare(dayOf(a)) || new Date(b.found_at) - new Date(a.found_at));
  $('#book-summary').textContent = `${rows.length.toLocaleString()} vehicle${rows.length === 1 ? '' : 's'}` +
    (rows.length > bookLimit ? ` · showing newest ${bookLimit}` : '');
  let html = '', day = null;
  const shown = rows.slice(0, bookLimit);
  shown.forEach((v, i) => {
    const d = dayOf(v);
    if (d !== day) {
      day = d;
      let n = 0; for (let j = i; j < shown.length && dayOf(shown[j]) === d; j++) n++;
      html += `<div class="book-day"><span>${d ? fmtDate({ work_date: d }) : 'No date'}</span><span>${n}</span></div>`;
    }
    const inv = v.invoice_id ? invoiceNo[v.invoice_id] : v.legacy_invoice_no;
    const sub = [v.color, v.stock && `Stk ${v.stock}`, v.vin && `VIN …${String(v.vin).slice(-8)}`].filter(Boolean).join(' · ');
    html += `<div class="veh" data-id="${v.id}">
      <span class="code">${esc(v.service_code || '—')}</span>
      <div class="main"><div class="t">${esc(vehTitle(v))}</div><div class="s">${esc(sub)}</div></div>
      ${inv ? `<span class="inv">Inv ${esc(inv)}</span>` : `<span class="st ${v.status}">${STATUS_LABEL[v.status]}</span>`}
    </div>`;
  });
  el.innerHTML = html || '<div class="empty">No vehicles match.</div>';
  $('#book-more').classList.toggle('hidden', rows.length <= bookLimit);
}
async function showBook() {
  bookLimit = 150;
  renderBook();
  await loadIndex(bookDealer);
  renderBook();
}
['#book-status', '#book-svc'].forEach((s) => $(s).addEventListener('change', () => { bookLimit = 150; renderBook(); }));
$('#book-q').addEventListener('input', () => { bookLimit = 150; renderBook(); });
$('#book-more').addEventListener('click', () => { bookLimit += 300; renderBook(); });

function render() {
  const d = dealer(dealerId);
  $('#add-for').textContent = d?.name || 'pick an account at the top';
  $('#add > summary').textContent = `+ Add vehicle to ${d?.code || '…'}`;
  renderLot(); renderToday(); renderSearch(); renderBook(); setSync();
}

// ---------- service pickers ----------
function svcPicker(el, onPick) {
  el.innerHTML = '<div class="tap-h">Service <b></b></div>' +
    SERVICES.map((s) => `<button type="button" data-svc="${s}">${s}</button>`).join('');
  const mark = (val) => {
    $$('button', el).forEach((x) => x.classList.toggle('on', x.dataset.svc === val));
    $('.tap-h b', el).textContent = val || '';
  };
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-svc]'); if (!b) return;
    mark(b.dataset.svc);
    onPick(b.dataset.svc);
  });
  return mark;
}
let addSvc = null;
const setAddSvc = svcPicker($('#svc-add'), (s) => {
  addSvc = s; $('#add-form .ws-fields').classList.toggle('hidden', s !== 'WS');
});

// ---------- tap entry: make logos, model buttons and color dots instead of typing ----------
// The text inputs stay the source of truth; tapping fills them in. In tap mode an input only shows
// when the value isn't one of the tiles ("Other").
const COLOR_DOTS = [['White', '#ffffff'], ['Black', '#111111'], ['Gray', '#808080'], ['Red', '#d11a2a'], ['Silver', '#c7ccd1'],
  ['Blue', '#1f6feb'], ['Navy', '#14284f'], ['Slate', '#4d5d6c'], ['Tan', '#cdb38b'], ['Green', '#23793a'], ['Orange', '#f47b20'],
  ['Brown', '#6b4226'], ['Sky', '#7ec8f2'], ['Burgundy', '#6d1a2d'], ['Yellow', '#f7d117'], ['Purple', '#6a2fa0'], ['Gold', '#c9a227']];
const MAKE_ALIAS = { chevrolet: 'chevy', volkswagen: 'vw', 'mercedes-benz': 'mercedes', mercedez: 'mercedes', mb: 'mercedes', lr: 'land rover' };
const COLOR_ALIAS = { grey: 'gray' };
const MAKES_SHOWN = 14;   // most-used makes; the rest are behind "More"
let entry = store.get('entry', 'tap');

function tapPicker(box, input) {
  const other = { make: false, model: false, color: false };
  let more = false;
  const key = (s, alias) => { const k = String(s || '').trim().toLowerCase(); return alias[k] || k; };
  const modelsFor = () => MODELS[MAKE_LOGOS.find(([n]) => n.toLowerCase() === key(input.make.value, MAKE_ALIAS))?.[0]] || null;
  const inList = (models, val) => (models || []).some((m) => norm(m) === norm(val));   // F-150 = F150
  const otherTile = (k) => `<button type="button" data-act="other-${k}" class="${other[k] ? 'on' : ''}"><span class="glyph">✎</span><span>Other</span></button>`;
  const logo = ([, color, vb, d]) => `<svg class="logo" viewBox="${vb}" fill="#${color}" aria-hidden="true"><path d="${d}"/></svg>`;
  const tile = (kind, name, art, on) => `<button type="button" data-${kind}="${esc(name)}" class="${on ? 'on' : ''}" aria-pressed="${on}">${art}<span>${esc(name)}</span></button>`;
  function sync() {
    const tap = entry === 'tap';
    box.classList.toggle('hidden', !tap);
    const make = key(input.make.value, MAKE_ALIAS), color = key(input.color.value, COLOR_ALIAS);
    const makeAt = MAKE_LOGOS.findIndex(([n]) => n.toLowerCase() === make);
    const colorKnown = COLOR_DOTS.some(([n]) => n.toLowerCase() === color);
    if (makeAt >= 0) other.make = false; else if (make) other.make = true;
    if (colorKnown) other.color = false; else if (color) other.color = true;
    const models = modelsFor(), model = input.model.value.trim();
    if (inList(models, model)) other.model = false; else if (model) other.model = true;
    input.make.classList.toggle('hidden', tap && !other.make);
    input.model.classList.toggle('hidden', tap && !other.model && !(other.make && !models));
    input.color.classList.toggle('hidden', tap && !other.color);
    if (!tap) return;
    const makes = MAKE_LOGOS.filter((m, i) => more || i < MAKES_SHOWN || i === makeAt);
    box.innerHTML = `<div><div class="tap-h">Make <b>${esc(input.make.value)}</b></div><div class="tap-grid">
        ${makes.map((m) => tile('make', m[0], logo(m), m[0].toLowerCase() === make)).join('')}
        ${more ? '' : tile('act', 'More', '<span class="glyph">⋯</span>', false)}
        ${more ? otherTile('make') : ''}
      </div></div>
      <div><div class="tap-h">Model <b>${esc(model)}</b></div>${models
        ? `<div class="tap-grid models">${models.map((m) => tile('model', m, '', norm(m) === norm(model))).join('')}${otherTile('model')}</div>`
        : other.make ? '<div class="muted tap-hint">Type the model above</div>' : '<div class="muted tap-hint">Pick a make to see its models</div>'}</div>
      <div><div class="tap-h">Color <b>${esc(input.color.value)}</b></div><div class="tap-grid colors">
        ${COLOR_DOTS.map(([n, c]) => tile('color', n, `<span class="dot" style="background:${c}"></span>`, n.toLowerCase() === color)).join('')}
        ${otherTile('color')}
      </div></div>`;
  }
  box.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    const { make, model, color, act } = b.dataset;
    const before = modelsFor();
    if (act === 'More') { more = true; return sync(); }
    if (act) {
      const k = act.slice(6);
      input[k].value = ''; other[k] = true;
      if (k === 'make') dropModel(before);
      sync(); input[k].focus(); return;
    }
    const k = make ? 'make' : model ? 'model' : 'color', val = make || model || color;
    input[k].value = b.classList.contains('on') ? '' : val;   // tapping the picked one clears it
    if (make) { more = false; dropModel(before); }
    other[k] = false;
    sync();
  });
  // A model picked for the old make goes when the make changes; one typed by hand stays.
  function dropModel(before) {
    if (inList(before, input.model.value) && !inList(modelsFor(), input.model.value)) input.model.value = '';
    if (!input.model.value) other.model = false;
  }
  const reset = () => { other.make = other.model = other.color = more = false; sync(); };
  return { sync: reset };
}
const addInputs = $('#add-form').elements;
const tapAdd = tapPicker($('#tap-add'), { make: addInputs.make, model: addInputs.model, color: addInputs.color });
const tapEdit = tapPicker($('#tap-edit'), { make: $('#edit-make'), model: $('#edit-model'), color: $('#edit-color') });
$('#add-form').addEventListener('reset', () => setTimeout(tapAdd.sync));   // after the fields clear
function applyEntry() {
  $$('#entry-pick button').forEach((b) => b.classList.toggle('on', b.dataset.entry === entry));
  tapAdd.sync(); tapEdit.sync();
}
$('#entry-pick').addEventListener('click', (e) => {
  const b = e.target.closest('[data-entry]'); if (!b) return;
  entry = b.dataset.entry; store.set('entry', entry); applyEntry();
});
applyEntry();

// ---------- add vehicle ----------
$('#add-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const g = (k) => String(f.get(k) || '').trim();
  if (!dealerId) return toast('Pick an account first');
  if (!g('stock') && !g('vin')) return toast('Enter a stock # or VIN');
  if (!addSvc) return toast('Pick a service');
  const stock = g('stock').toUpperCase(), vin = g('vin').toUpperCase();
  const pool = (index[dealerId] || []).concat(recent.filter((r) => r.dealer_id === dealerId));
  // Only a prior job with overlapping work counts as a repeat; a different service is fine,
  // and so is the same service more than 2 years ago (matches v_to_invoice.same_service_history).
  const cutoff = new Date(); cutoff.setFullYear(cutoff.getFullYear() - 2);
  const since = cutoff.toLocaleDateString('en-CA');
  const dup = pool.find((r) => ((stock && norm(r.stock) === norm(stock)) || (vin && norm(r.vin).slice(-8) === norm(vin).slice(-8)))
    && overlaps(r.service_code, addSvc) && !['wholesale', 'declined', 'voided'].includes(r.status)
    && !(dayOf(r) && dayOf(r) <= since));
  if (dup && !confirm(`Same service already in the book: ${fmtDate(dup)} ${dup.service_code || ''} ${vehTitle(dup)} (${STATUS_LABEL[dup.status]}). Add anyway?`)) return;
  save({
    id: crypto.randomUUID(), dealer_id: dealerId, stock: stock || null, vin: vin || null,
    year: g('year') || null, make: g('make') || null, model: g('model') || null, color: g('color') || null,
    service_code: addSvc, ws_price: addSvc === 'WS' && g('ws_price') ? Number(g('ws_price')) : null,
    ws_part: addSvc === 'WS' ? g('ws_part') || null : null, notes: g('notes') || null,
    status: 'found', found_at: new Date().toISOString(), source: 'app',
  });
  e.target.reset(); addSvc = null; setAddSvc(null);
  $('#add-form .ws-fields').classList.add('hidden');
  $('#q').value = ''; renderSearch();
  toast('Added to lot list');
});

$('#results').addEventListener('click', (e) => {
  const b = e.target.closest('[data-prefill]'); if (!b) return;
  // Fill just this field so a stock # and a VIN can be added from two separate searches.
  const f = $('#add-form');
  f.elements[b.dataset.prefill].value = norm($('#q').value);
  $('#add').open = true;
  toast(`${b.dataset.prefill === 'vin' ? 'VIN' : 'Stock #'} added to the form`);
  const other = b.dataset.prefill === 'vin' ? 'stock' : 'vin';
  if (!f.elements[other].value) { clearSearch(); }   // ready for the next lookup
  else f.elements.year.focus();
});

function clearSearch() {
  $('#q').value = '';
  renderSearch();
  $('#q').focus();
}
$('#q-clear').addEventListener('click', clearSearch);

// ---------- vehicle sheet ----------
let editing = null, editSvc = null;
const setEditSvc = svcPicker($('#svc-edit'), (s) => {
  editSvc = s; $('#sheet .ws-fields').classList.toggle('hidden', s !== 'WS');
});
// Vehicles from the Book aren't in the working set; pull the full record first so edits
// compare against current data (only changed fields are sent).
let opening = false;   // a second tap while an older record loads must not open it twice
async function openSheet(id) {
  if (opening) return;
  opening = true;
  try { await showSheet(id); } finally { opening = false; }
}
async function showSheet(id) {
  let v = recent.find((r) => r.id === id);
  if (!v) {
    const fromIndex = Object.values(index).flatMap((rows) => rows || []).find((r) => r.id === id);
    if (navigator.onLine) {
      const { data } = await sb.from('vehicles').select(COLS).eq('id', id).maybeSingle();
      v = data || fromIndex;
    } else v = fromIndex;
    if (!v) return;
    recent.push(v); store.set('recent', recent);
  }
  editing = { ...v }; editSvc = v.service_code;
  $('#sheet-title').textContent = `${vehTitle(v)} ${v.color || ''}`;
  $('#sheet-sub').textContent = [v.stock && `Stk ${v.stock}`, v.vin && `VIN ${v.vin}`, STATUS_LABEL[v.status],
    v.invoice_id && 'Invoiced'].filter(Boolean).join(' · ');
  const locked = !!v.invoice_id;
  const acts = locked ? [] : [
    ['approved', 'Approve', 'ok'], ['done', 'Done', 'ok'], ['waiting_inspection', 'Waiting on Insp.', 'warn'],
    ['wholesale', 'Wholesale', 'bad'], ['declined', 'Declined', 'bad'], ['other', 'Other', 'bad'],
    ['voided', 'Voided', 'bad'], ['found', 'Back to pending', ''],
  ].filter(([s]) => s !== v.status);
  $('#sheet-actions').innerHTML = acts.map(([s, l, c]) => `<button type="button" class="btn ${c}" data-status="${s}">${l}</button>`).join('');
  setEditSvc(v.service_code);
  $('#svc-edit').classList.toggle('hidden', locked);
  $('#sheet .ws-fields').classList.toggle('hidden', v.service_code !== 'WS' || locked);
  $('#edit-ws-price').value = v.ws_price ?? ''; $('#edit-ws-part').value = v.ws_part ?? '';
  $('#edit-note').value = v.status_note ?? ''; $('#edit-approved-by').value = v.approved_by ?? '';
  // Not offered on a job that's still open: that one just needs its status moved along.
  // (Open rows from the old spreadsheet do get it, since those are never invoiced.)
  $('#enter-new').classList.toggle('hidden', v.source === 'app' && ['found', 'approved', 'waiting_inspection'].includes(v.status));
  $('#info-edit').classList.toggle('hidden', locked);
  for (const k of ['stock', 'vin', 'year', 'color', 'make', 'model', 'notes']) $('#edit-' + k).value = v[k] ?? '';
  // Open the info editor straight away when the description is incomplete.
  $('#info-edit').open = !locked && !(v.year && v.make && v.model);
  tapEdit.sync();
  $('#dealer-row').classList.toggle('hidden', locked);
  $('#edit-dealer').innerHTML = dealers.filter((d) => d.active || d.id === v.dealer_id)
    .map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('');
  $('#edit-dealer').value = v.dealer_id;
  $('#work-date-row').classList.toggle('hidden', locked || !['approved', 'done'].includes(v.status));
  $('#edit-work-date').value = v.work_date || today();
  $('#sheet-save').classList.toggle('hidden', locked);
  $('#sheet').showModal();
}
function withStatus(v, s) {
  const now = new Date().toISOString();
  const prevStatus = v.status;
  v = { ...v, status: s };
  // A work date that was already set (edited, or carried over) is kept; otherwise Done stamps today.
  if (s === 'approved') { v.approved_at = v.approved_at || now; v.done_at = null; }
  else if (s === 'done') { v.approved_at = v.approved_at || now; v.done_at = v.done_at || now; v.work_date = v.work_date || today(); }
  else {
    v.approved_at = null; v.done_at = null; v.work_date = null;
    // Back to pending starts it over today, so it sorts to the top of the lot list as a fresh entry.
    if (s === 'found' && prevStatus !== 'found') v.found_at = now;
  }
  return v;
}
// Start a new job from an existing vehicle: copies its description into the add form and leaves
// the original record alone. Service and notes belong to the old job, so they start blank.
$('#enter-new').addEventListener('click', async () => {
  if (!editing) return;
  const v = collectEdits(editing);
  $('#sheet').close();
  $('nav.bottom [data-tab="lot"]').click();
  const target = dealer(v.dealer_id);
  if (target?.active && dealerId !== target.id) {
    $('#dealer').value = target.id;
    $('#dealer').dispatchEvent(new Event('change'));
  }
  const f = $('#add-form');
  f.reset(); addSvc = null; setAddSvc(null);
  $('#add-form .ws-fields').classList.add('hidden');
  for (const k of ['stock', 'vin', 'year', 'make', 'model', 'color']) f.elements[k].value = v[k] ?? '';
  tapAdd.sync();
  $('#add').open = true;
  $('#add').scrollIntoView({ block: 'start' });
  toast(target?.active ? 'Pick a service, then Add to list' : 'Retired account: check "Adding to", then pick a service');
});
function collectEdits(v) {
  const wd = !$('#work-date-row').classList.contains('hidden') && $('#edit-work-date').value;
  const newDealer = !$('#dealer-row').classList.contains('hidden') && $('#edit-dealer').value;
  const info = {};
  if (!$('#info-edit').classList.contains('hidden')) {
    const val = (k) => $('#edit-' + k).value.trim() || null;
    Object.assign(info, { stock: val('stock')?.toUpperCase() ?? null, vin: val('vin')?.toUpperCase() ?? null,
      year: val('year'), make: val('make'), model: val('model'), color: val('color'), notes: val('notes') });
  }
  return { ...v, ...info, dealer_id: newDealer || v.dealer_id, service_code: editSvc, work_date: wd || v.work_date,
    ws_price: editSvc === 'WS' && $('#edit-ws-price').value ? Number($('#edit-ws-price').value) : null,
    ws_part: editSvc === 'WS' ? $('#edit-ws-part').value.trim() || null : null,
    status_note: $('#edit-note').value.trim() || null, approved_by: $('#edit-approved-by').value.trim() || null };
}
$('#sheet-actions').addEventListener('click', (e) => {
  const b = e.target.closest('[data-status]'); if (!b || !editing) return;
  if (b.dataset.status === 'other' && !$('#edit-note').value.trim()) { $('#edit-note').focus(); return toast('Add a reason for Other'); }
  save(withStatus(collectEdits(editing), b.dataset.status));
  $('#sheet').close(); toast(STATUS_LABEL[b.dataset.status]);
});
$('#sheet').addEventListener('close', () => {
  if ($('#sheet').returnValue === 'save' && editing) {
    const next = collectEdits(editing);
    save(next);
    toast(next.dealer_id !== editing.dealer_id ? `Moved to ${dealer(next.dealer_id)?.name || 'other account'}` : 'Saved');
  }
  editing = null; $('#sheet').returnValue = '';
});

document.addEventListener('click', (e) => {
  const d = e.target.closest('[data-done]');
  if (d) {
    e.stopPropagation();
    const v = recent.find((r) => r.id === d.dataset.done);
    if (!v) return;
    if (v.status === 'done' && !confirm(`Undo Done for ${vehTitle(v)}?`)) return;
    save(withStatus(v, v.status === 'done' ? 'approved' : 'done'));
    return;
  }
  const c = e.target.closest('.veh[data-id], .hit[data-id]');
  if (c) openSheet(c.dataset.id);
});

// ---------- present list ----------
$('#present-btn').addEventListener('click', () => {
  const rows = recent.filter((v) => onLot(v) && (v.status === 'found' || v.status === 'waiting_inspection'))
    .sort((a, b) => new Date(a.found_at) - new Date(b.found_at));
  $('#present-title').textContent = `${dealer(dealerId)?.name || ''} — ${rows.length} vehicle${rows.length === 1 ? '' : 's'}`;
  $('#present-table').innerHTML = '<tr><th>Stock</th><th>Vehicle</th><th>VIN</th><th>Svc</th></tr>' +
    rows.map((v) => `<tr><td><b>${esc(v.stock || '')}</b></td><td>${esc(vehTitle(v))}<br><span class="muted">${esc(v.color || '')}</span></td>
      <td>${esc(String(v.vin || '').slice(-8))}</td><td><b>${esc(v.service_code || '')}</b>${v.status === 'waiting_inspection' ? '<br><span class="muted">insp.</span>' : ''}</td></tr>`).join('');
  $('#present').showModal();
});

// ---------- tabs, dealer, search ----------
$$('nav.bottom [data-tab]').forEach((b) => b.addEventListener('click', () => {
  $$('nav.bottom [data-tab]').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + b.dataset.tab));
  bookDealer = dealerId;
  fillDealers();   // leaving the Book puts the top list back on the working account
  if (b.dataset.tab === 'book') showBook();
}));
$('#dealer').addEventListener('change', async (e) => {
  bookDealer = e.target.value;
  if (bookOpen()) showBook();
  if (!dealer(bookDealer)?.active) return;
  dealerId = bookDealer; store.set('dealer', dealerId);
  render(); await loadIndex(dealerId); renderSearch();
});
$('#q').addEventListener('input', renderSearch);

// Pull the newest app files past the browser's cache, then reopen. Nothing is discarded if the
// download fails, and unsynced changes stay queued on the device either way.
async function updateApp() {
  if (!navigator.onLine) return toast('No signal. Try again when you\'re online');
  toast('Getting the latest version…');
  await flush();
  try {
    const get = async (u) => { const r = await fetch(u, { cache: 'reload' }); if (!r.ok) throw new Error(u); return r; };
    const html = await (await get('./')).text();
    const files = [...html.matchAll(/(?:src|href)="((?:app\.js|styles\.css)[^"]*)"/g)].map((m) => m[1]);
    await Promise.all(['index.html', 'config.js', 'logos.js', 'models.js', ...files].map(get));
  } catch (e) { console.warn('update failed', e); return toast('Couldn\'t reach the server. Try again in a minute'); }
  location.reload();
}
$('#app-ver').textContent = 'v' + (new URL(import.meta.url).searchParams.get('v') || '?');

$('#menu-btn').addEventListener('click', async () => {
  const { data } = await sb.auth.getSession();
  $('#menu-user').textContent = data.session?.user.email || '';
  $('#menu').showModal();
});
$('#menu').addEventListener('close', async () => {
  const v = $('#menu').returnValue;
  if (v === 'refresh') { toast('Refreshing…'); await flush(); await refresh(true); toast('Up to date'); }
  if (v === 'update') await updateApp();
  if (v === 'signout') { await sb.auth.signOut(); location.reload(); }
  if (v === 'import') $('#import-file').click();
});

// One-time history import: JSON produced by scripts/import_ssv_book.py, uploaded with the signed-in session.
$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const { dealers: ds, vehicles: vs } = JSON.parse(await file.text());
  const { count } = await sb.from('vehicles').select('id', { count: 'exact', head: true }).eq('source', 'import');
  if (count && !confirm(`${count} imported rows already exist. Import ${vs.length} more anyway?`)) return;
  if (!confirm(`Import ${ds.length} dealers and ${vs.length} vehicles?`)) return;
  await loadDealers();
  const missing = ds.filter((d) => !dealers.some((x) => x.code === d.code))
    .map((d) => ({ code: d.code, name: d.name, active: false, billing_emails: d.billing_emails, sort: 200 }));
  if (missing.length) { const { error } = await sb.from('dealers').insert(missing); if (error) return alert(error.message); }
  for (const d of ds) {
    const have = dealers.find((x) => x.code === d.code);
    if (have && !have.billing_emails && d.billing_emails) await sb.from('dealers').update({ billing_emails: d.billing_emails }).eq('id', have.id);
  }
  await loadDealers();
  const ids = Object.fromEntries(dealers.map((d) => [d.code, d.id]));
  const rows = vs.map(({ dealer_code, ...r }) => ({ ...r, dealer_id: ids[dealer_code], source: 'import' }));
  for (let i = 0; i < rows.length; i += 1000) {
    toast(`Importing ${i + 1}–${Math.min(i + 1000, rows.length)} of ${rows.length}…`);
    const { error } = await sb.from('vehicles').insert(rows.slice(i, i + 1000));
    if (error) return alert(`Stopped at row ${i}: ${error.message}`);
  }
  toast(`Imported ${rows.length} vehicles`);
  for (const id of Object.keys(index)) delete index[id];
  try { Object.keys(localStorage).filter((k) => k.startsWith('idx:')).forEach((k) => localStorage.removeItem(k)); } catch {}
  await refresh(true);
});

// ---------- theme: auto (follow phone) / light / dark ----------
function applyTheme(t) {
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
  const dark = t === 'dark' || (t !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.querySelector('meta[name="theme-color"]').content = dark ? '#0b1120' : '#f1f5f9';
  $$('#theme-pick button').forEach((b) => b.classList.toggle('on', b.dataset.theme === (t || 'auto')));
}
let theme = (() => { try { return localStorage.getItem('theme') || 'auto'; } catch { return 'auto'; } })();
applyTheme(theme);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(theme));
$('#theme-pick').addEventListener('click', (e) => {
  const b = e.target.closest('[data-theme]'); if (!b) return;
  theme = b.dataset.theme;
  try { if (theme === 'auto') localStorage.removeItem('theme'); else localStorage.setItem('theme', theme); } catch {}
  applyTheme(theme);
});

$('#makes').innerHTML = MAKES.map((m) => `<option value="${m}">`).join('');
$('#colors').innerHTML = COLORS.map((m) => `<option value="${m}">`).join('');

// ---------- auth ----------
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-msg').textContent = '';
  const { error } = await sb.auth.signInWithPassword({ email: $('#login-email').value, password: $('#login-pass').value });
  if (error) $('#login-msg').textContent = error.message;
});
$('#signup-btn').addEventListener('click', async () => {
  const email = $('#login-email').value, password = $('#login-pass').value;
  if (!email || password.length < 8) { $('#login-msg').textContent = 'Enter email and a password of 8+ characters'; return; }
  const { error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.href.split('#')[0] } });
  $('#login-msg').textContent = error ? error.message : 'Check your email to confirm, then sign in.';
});

let started = false;
async function start() {
  if (started) return; started = true;
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  if (dealers.length) fillDealers();
  if (dealerId) index[dealerId] = store.get('idx:' + dealerId, null);
  render();
  await flush(); await refresh();
}
sb.auth.onAuthStateChange((_ev, session) => { if (session) start(); });
const { data: { session } } = await sb.auth.getSession();
if (session || (!navigator.onLine && dealers.length)) start();
else $('#login').classList.remove('hidden');

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
