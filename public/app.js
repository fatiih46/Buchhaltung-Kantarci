'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const eur = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const fmt = (n) => eur.format(n || 0);
// gleiche Logik wie auf dem Server: "1.400,50" -> 1400.5, "38.500" -> 38500
function parseAmount(v) {
  const t = String(v ?? '').trim().replace(/\s|€/g, '');
  if (!t) return 0;
  if (t.includes(',')) return Number(t.replace(/\./g, '').replace(',', '.')) || 0;
  if (/^\d{1,3}(\.\d{3})+$/.test(t)) return Number(t.replace(/\./g, '')) || 0;
  return Number(t) || 0;
}
const INTERVAL_LABEL = { 1: 'monatlich', 3: 'vierteljährlich', 6: 'halbjährlich', 12: 'jährlich' };
const fmtMonth = (ym) => (ym ? `${ym.slice(5, 7)}/${ym.slice(0, 4)}` : '');
// Feld „Läuft bis“ für Fixkosten, Budgets und Einkommen
const endMonthInput = (v) => `<label>Läuft bis <span class="muted">(optional)</span>
  <input type="month" name="end_month" value="${v || ''}" placeholder="z. B. 06/2027"></label>
  <div class="hint">Leer lassen = läuft weiter. Sonst zählt der Betrag nach diesem Monat nicht mehr (z. B. Kredit bis 06/2027).</div>`;
const endInfo = (x) => (x.end_month ? (x.ended ? ` · <span class="neg">beendet ${fmtMonth(x.end_month)}</span>` : ` · bis ${fmtMonth(x.end_month)}`) : '');

const state = {
  me: null,
  meta: { categories: [], intervals: [] },
  month: new Date().toISOString().slice(0, 7),
  tab: 'overview',
  list: 'schuld',
  kosten: 'fix',
};

// ---------- API ----------
async function api(method, url, body) {
  if (window.Cloud?.enabled) {
    try { return await Cloud.api(method, url, body); }
    catch (err) {
      if (err.status === 401 && !url.includes('/login')) showAuth();
      // gemeinsamer Eintrag ohne Begründung: kurz nachfragen (ohne Begründung wird nicht gespeichert)
      if (err.needReason && method !== 'GET') {
        const reason = window.prompt('👥 Gemeinsamer Eintrag – bitte kurz begründen (Pflicht):', '');
        if (reason && reason.trim()) return api(method, url, { ...(body || {}), reason: reason.trim() });
        throw new Error('Nicht gespeichert – bei gemeinsamen Einträgen ist eine Begründung Pflicht.');
      }
      throw err;
    }
  }
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.includes('/login')) { showAuth(); throw new Error(data.error || 'Bitte anmelden.'); }
  if (!res.ok) throw new Error(data.error || 'Fehler');
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.hidden = true; }, 2200);
}
function monthLabel(m) {
  const [y, mo] = m.split('-').map(Number);
  return new Date(y, mo - 1, 1).toLocaleDateString('de-DE', { month: window.innerWidth < 380 ? 'short' : 'long', year: 'numeric' });
}
function shiftMonth(m, delta) {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
function todayInMonth(m) {
  const today = new Date();
  const cur = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
  return cur === m ? `${cur}-${String(today.getDate()).padStart(2, '0')}` : `${m}-01`;
}

// ---------- Anmeldung ----------
function showAuth() {
  $('#app').hidden = true;
  $('#auth').hidden = false;
}
$$('[data-auth-tab]').forEach((b) => b.addEventListener('click', () => {
  $$('[data-auth-tab]').forEach((x) => x.classList.toggle('active', x === b));
  $('#loginForm').hidden = b.dataset.authTab !== 'login';
  $('#registerForm').hidden = b.dataset.authTab !== 'register';
  $('#authError').textContent = '';
}));
$$('#registerForm input[name=mode]').forEach((r) => r.addEventListener('change', () => {
  const mode = $('#registerForm input[name=mode]:checked').value;
  $$('#registerForm [data-mode]').forEach((el) => { el.hidden = el.dataset.mode !== mode; });
}));
// Einladungslink: /?code=XXXX öffnet direkt die Registrierung
const urlCode = new URLSearchParams(location.search).get('code');
if (urlCode) {
  $('[data-auth-tab=register]').click();
  $('#registerForm input[value=join]').checked = true;
  $('#registerForm input[value=join]').dispatchEvent(new Event('change'));
  $('#registerForm [name=inviteCode]').value = urlCode;
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('POST', '/api/login', { email: f.get('email'), password: f.get('password') });
    e.target.reset();
    await boot();
  } catch (err) { authMessage(err); }
});
$('#registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const join = f.get('mode') === 'join';
  // vor dem Anlegen des Kontos: Hinweis zur Nutzung bestätigen
  if (!noticeOkInSession && !(await showNotice({ confirmText: 'Akzeptieren – Konto erstellen', cancel: true }))) return;
  noticeOkInSession = true;
  try {
    await api('POST', '/api/register', {
      name: f.get('name'), email: f.get('email'), password: f.get('password'),
      inviteCode: join ? f.get('inviteCode') : '', householdName: join ? '' : f.get('householdName'),
      acceptedNotice: true,
    });
    noticeJustAccepted = true;
    e.target.reset();
    history.replaceState(null, '', location.pathname);
    state.tab = 'kosten';
    state.kosten = 'einkommen';
    await boot();
    toast('Willkommen! Trag zuerst dein Einkommen und deine Fixkosten ein.');
  } catch (err) {
    // Cloud-Modus: E-Mail muss erst bestätigt werden -> zur Anmeldung wechseln
    if (err.info) { $('[data-auth-tab=login]').click(); $('#loginForm [name=email]').value = f.get('email'); }
    authMessage(err);
  }
});
// Passwort vergessen (nur im Cloud-Modus): Supabase schickt einen Link, danach neues Passwort unter ⚙ setzen
if (window.Cloud?.enabled) $('#forgotPw').hidden = false;
$('#forgotPw').addEventListener('click', async () => {
  try {
    await api('POST', '/api/forgot', { email: $('#loginForm [name=email]').value });
    authMessage({ info: true, message: 'Wir haben dir eine E-Mail geschickt. Tippe auf den Link darin und lege danach ein neues Passwort fest.' });
  } catch (err) { authMessage(err); }
});
// ---------- Updates: neue Version erkennen und anbieten ----------
// Die geladene Version steht im <meta name="app-version">, die aktuelle in version.json (auf dem Server).
const LOADED_VERSION = document.querySelector('meta[name=app-version]')?.content || '';
async function fetchVersion() {
  try {
    const res = await fetch(`version.json?t=${Date.now()}`, { cache: 'no-store' });
    return res.ok ? await res.json() : null;
  } catch { return null; } // offline – später erneut
}
// Neue Version: automatisch neu laden, sobald kein Fenster/Formular offen ist (Daten sind schon gespeichert).
// Schutz gegen Endlosschleife: pro Version höchstens einmal automatisch – danach bleibt der Hinweis zum Antippen.
let updatePending = false;
const anyDialogOpen = () => !!document.querySelector('dialog[open]');
function reloadForUpdate(auto) {
  if (auto) {
    try {
      if (sessionStorage.getItem('auto-update') === updatePending) return false;
      sessionStorage.setItem('auto-update', updatePending);
    } catch { return false; }
  }
  location.reload();
  return true;
}
async function checkForUpdate() {
  const v = await fetchVersion();
  if (!v || !v.version || v.version === LOADED_VERSION) return;
  updatePending = v.version;
  if (!anyDialogOpen() && reloadForUpdate(true)) return;
  $('#updateBar').hidden = false;
}
// der ganze Balken ist der Knopf
$('#updateBar').addEventListener('click', () => reloadForUpdate(false));
// wurde ein Formular geschlossen und es wartet ein Update: jetzt neu laden
document.addEventListener('close', () => {
  if (updatePending && !anyDialogOpen()) setTimeout(() => { if (!anyDialogOpen()) reloadForUpdate(true); }, 400);
}, true);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
setInterval(checkForUpdate, 15 * 60 * 1000);
// nach einem Update einmal zeigen, was neu ist
const newsKey = () => `version-gesehen-${state.me.user.id}`;
async function showNewsOnce({ skip = false } = {}) {
  let seen = null;
  try { seen = localStorage.getItem(newsKey()); } catch { /* privates Fenster */ }
  const remember = () => { try { localStorage.setItem(newsKey(), LOADED_VERSION); } catch { /* egal */ } };
  if (seen === LOADED_VERSION) return;
  if (skip) { remember(); return; }
  const v = await fetchVersion();
  if (!v || v.version !== LOADED_VERSION || !v.notes?.length) { remember(); return; }
  $('#newsList').innerHTML = v.notes.map((n) => `<li>${esc(n)}</li>`).join('');
  $('#newsDlg').showModal();
  $('#newsOk').onclick = () => { $('#newsDlg').close(); remember(); };
}

// ---------- Hinweis zur Nutzung ----------
let noticeJustAccepted = false;
let noticeOkInSession = false; // bei mehreren Versuchen (z. B. Tippfehler im Code) nicht jedes Mal fragen
// readOnly: nur zum Nachlesen (ohne Häkchen); sonst muss das Häkchen gesetzt werden
function showNotice({ confirmText = 'Akzeptieren', cancel = false, cancelText = 'Abbrechen', readOnly = false } = {}) {
  const d = $('#noticeDlg');
  $('#noticeOk').textContent = readOnly ? 'Schließen' : confirmText;
  $('#noticeCancel').textContent = cancelText;
  $('#noticeCancel').hidden = !cancel;
  $('.notice-accept', d).hidden = readOnly;
  $('#noticeAccept').checked = false;
  $('#noticeOk').disabled = !readOnly;
  $('#noticeAccept').onchange = () => { $('#noticeOk').disabled = !$('#noticeAccept').checked; };
  d.showModal();
  $('.notice-text', d).scrollTop = 0;
  return new Promise((resolve) => {
    const done = (ok) => { d.close(); $('#noticeOk').onclick = $('#noticeCancel').onclick = d.oncancel = null; resolve(ok); };
    $('#noticeOk').onclick = () => done(true);
    $('#noticeCancel').onclick = () => done(false);
    d.oncancel = (e) => { e.preventDefault(); if (cancel || readOnly) done(readOnly); }; // sonst nur über die Knöpfe
  });
}
const noticeKey = () => `nutzungsbedingungen-v3-${state.me.user.id}`;
function noticeSeen() {
  if (state.me.noticeAccepted) return true;
  try { return localStorage.getItem(noticeKey()) === '1'; } catch { return false; }
}
async function rememberNotice() {
  try { localStorage.setItem(noticeKey(), '1'); } catch { /* privates Fenster */ }
  if (window.Cloud?.enabled) await api('POST', '/api/notice').catch(() => {});
}
$('#showNotice').addEventListener('click', () => showNotice({ readOnly: true }));

function authMessage(err) {
  $('#authError').textContent = err.message;
  $('#authError').classList.toggle('info', !!err.info);
}

// ---------- Navigation ----------
$$('[data-tab]').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));
const SECTION_TITLE = { kosten: '💶 Einnahmen & Kosten', stats: '📊 Auswertung', schuld: '📉 Schulden & Forderungen',
  vermoegen: '🥇 Vermögen & Gold', zekat: '🕌 Zekât', geburtstag: '🎂 Geburtstage & Geschenke', household: '🏠 Haushalt', account: '⚙ Mein Konto', archiv: '🧾 Belege-Archiv' };
// Schulden, Forderungen, Vermögen, Zekât und Geburtstage teilen sich eine Ansicht
const LIST_TABS = ['schuld', 'forderung', 'vermoegen', 'zekat', 'geburtstag'];
function switchTab(tab) {
  if (tab === 'forderung') tab = 'schuld'; // Schulden & Forderungen sind ein Reiter
  state.tab = tab;
  if (LIST_TABS.includes(tab)) state.list = tab;
  const view = LIST_TABS.includes(tab) ? 'lists' : tab;
  $$('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  $$('[data-view]').forEach((s) => { s.hidden = s.dataset.view !== view; });
  // keine Reiter mehr: auf der Startseite Kacheln, in einem Bereich oben „← Start“
  $('#backbar').hidden = tab === 'overview';
  $('#sectionTitle').textContent = SECTION_TITLE[tab] || '';
  render();
  window.scrollTo(0, 0);
}
$('#prevMonth').addEventListener('click', () => { state.month = shiftMonth(state.month, -1); render(); });
$('#nextMonth').addEventListener('click', () => { state.month = shiftMonth(state.month, 1); render(); });

async function boot() {
  try {
    const [me, meta] = await Promise.all([api('GET', '/api/me'), api('GET', '/api/meta')]);
    state.me = me; state.meta = meta;
  } catch (err) {
    showAuth();
    if (err.status && err.status !== 401) authMessage(err);
    return;
  } finally { $('#loading').hidden = true; }
  $('#auth').hidden = true;
  $('#app').hidden = false;
  $('#hhName').textContent = state.me.household.name;
  $('#hello').textContent = `Hallo ${state.me.user.name}`;
  setupViewSwitch();
  setupBell();
  // bestehende Konten: Hinweis einmal anzeigen; danach (oder sonst) einmal „Neu in dieser Version“
  if (noticeJustAccepted) { noticeJustAccepted = false; rememberNotice(); showNewsOnce({ skip: true }); }
  else if (!noticeSeen()) {
    showNotice({ cancel: true, cancelText: 'Ablehnen und abmelden' }).then(async (ok) => {
      if (!ok) { $('#logout').click(); return; }
      await rememberNotice();
      showNewsOnce();
    });
  }
  else showNewsOnce();
  checkForUpdate();
  if (window.Cloud?.recovery) {
    setOldPasswordNeeded(false);
    history.replaceState(null, '', location.pathname);
    state.tab = 'account';
    toast('Bitte lege jetzt ein neues Passwort fest.');
  }
  switchTab(state.tab);
}

async function render() {
  $('#monthLabel').textContent = monthLabel(state.month);
  try {
    if (state.tab === 'overview') await renderOverview();
    if (state.tab === 'kosten') await renderKosten();
    if (state.tab === 'stats') await renderStats();
    if (LIST_TABS.includes(state.tab)) await renderLists();
    if (state.tab === 'household') await renderHousehold();
    if (state.tab === 'archiv') await renderArchive();
    if (state.tab === 'account') renderAccount();
  } catch (err) { toast(err.message); }
}

// ---------- 🔔 Neuigkeiten & Verlauf: wer hat wann was gemacht ----------
let bellTimer = null;
function setupBell() {
  const on = !!window.Cloud?.enabled && typeof Cloud.activity === 'function';
  $('#bellBtn').hidden = !on;
  clearInterval(bellTimer);
  if (!on) return;
  lastBellId = null;
  refreshBell(true);
  bellTimer = setInterval(() => { if (document.visibilityState === 'visible' && !$('#app').hidden) refreshBell(); }, 120000);
}
let lastBellId = null; // zuletzt als Hinweis gezeigte Nachricht (beim Anmelden zurückgesetzt)
async function refreshBell(first = false) {
  let res;
  try { res = await Cloud.activity(); } catch { return; } // Verlauf noch nicht eingerichtet
  const n = res.unseen;
  $('#bellCount').hidden = !n;
  $('#bellCount').textContent = n > 9 ? '9+' : String(n);
  try { if (n) navigator.setAppBadge?.(n); else navigator.clearAppBadge?.(); } catch { /* nicht unterstützt */ }
  // neue Nachricht von den anderen: kurz anzeigen
  const latest = n ? res.list.find((a) => !a.mine) : null;
  if (latest && latest.id !== lastBellId) {
    toast(first && n > 1 ? `🔔 ${n} Neuigkeiten – oben auf die Glocke tippen` : `🔔 ${latest.who} ${latest.text}`);
    // die anderen haben etwas geändert: gemeinsamen Stand holen und neu anzeigen
    if (!first) { try { await Cloud.refreshShared(); render(); } catch { /* später erneut */ } }
  }
  lastBellId = latest ? latest.id : lastBellId;
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !$('#app').hidden && !$('#bellBtn').hidden) refreshBell(); });
const fmtWhen = (iso) => {
  const d = new Date(iso);
  const today = new Date(); const y = new Date(); y.setDate(y.getDate() - 1);
  const day = d.toDateString() === today.toDateString() ? 'heute' : d.toDateString() === y.toDateString() ? 'gestern' : d.toLocaleDateString('de-DE');
  return `${day}, ${d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} Uhr`;
};
async function openActivityDialog({ item = '', title = '🔔 Neuigkeiten & Verlauf' } = {}) {
  openDialog({
    title,
    html: `<p class="muted small" style="margin:0">${item ? 'Alles, was an diesem Eintrag gemacht wurde – mit Name und Uhrzeit.' : 'Was im Haushalt gemacht wurde – alle gemeinsamen Einträge und Budgets, mit Name, Uhrzeit und Begründung. Wird dauerhaft gespeichert und kann nicht geändert werden.'}</p>
      <ul class="activity" data-activity><li class="muted">Lade …</li></ul>`,
    onSave: async () => ({ toast: '' }),
  });
  $('#dlgForm button[type=submit]').hidden = true;
  $('#dlgCancel').textContent = 'Schließen';
  try {
    const res = await Cloud.activity(item ? { item } : {});
    const box = $('#dlgBody [data-activity]');
    if (!box) return;
    box.innerHTML = res.list.length ? res.list.map((a) => `<li class="${a.mine ? 'mine' : ''}">
        <div><strong>${a.mine ? 'Du' : esc(a.who)}</strong> ${esc(a.mine ? a.text.replace(/^hat /, 'hast ') : a.text)}</div>
        <div class="muted small">${fmtWhen(a.at)}</div></li>`).join('')
      : '<li class="muted">Noch nichts passiert.</li>';
    if (!item) {
      await Cloud.markActivitySeen();
      $('#bellCount').hidden = true;
      try { navigator.clearAppBadge?.(); } catch { /* nicht unterstützt */ }
    }
  } catch (err) {
    const box = $('#dlgBody [data-activity]');
    if (box) box.innerHTML = `<li class="error">${esc(err.message)}</li>`;
  }
}
$('#bellBtn').addEventListener('click', () => openActivityDialog());
// ⓘ an gemeinsamen Einträgen: Verlauf nur für diesen Eintrag
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-info]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  openActivityDialog({ item: b.dataset.info, title: `ⓘ Verlauf: ${b.dataset.infoName || ''}` });
}, true);
// ---------- 👥 Gemeinsam: Schalter in jedem Formular, Markierung + ⓘ in jeder Liste ----------
// Gemeinsame Einträge haben Nummern ab 1.000.000 (Cloud.SHARED_OFFSET) – die App ruft dieselben Adressen auf.
const SHARED_OFF = 1000000;
const canShare = () => !!window.Cloud?.enabled && !state.viewing && (state.me.members || []).length > 1;
const infoKey = (type, item) => `${type}:${item.id - SHARED_OFF}`;
// Markierung in der Liste: „👥 gemeinsam“ (zählt bei mir) oder „👥 zählt bei Jansu“, dazu ⓘ für den Verlauf
function shareBadge(item, type, name) {
  if (!item || !item.shared) return '';
  return ` <span class="pill shared-pill">👥 ${item.foreign ? `zählt bei ${esc(item.owner)}` : 'gemeinsam'}</span>`
    + ` <button type="button" class="info-btn" data-info="${infoKey(type, item)}" data-info-name="${esc(name)}" aria-label="Verlauf anzeigen">ⓘ</button>`;
}
// Schalter + Begründung im Formular (Begründung ist bei gemeinsamen Einträgen Pflicht)
function shareField(item, type, name = '') {
  const sh = !!item?.shared;
  if (!canShare() && !sh) return '';
  const toggle = canShare() && !item?.foreign ? `<input type="hidden" name="shared_field" value="1">
      <label class="check"><input type="checkbox" name="shared" data-was-shared="${sh ? 1 : 0}" ${sh ? 'checked' : ''}> <span>👥 <strong>Gemeinsam</strong> – alle im Haushalt sehen es und dürfen ändern</span></label>` : '';
  return `<div class="share-toggle" data-share-box>
      ${toggle}
      ${sh ? `<div class="hint">👥 Gemeinsamer Eintrag · zählt bei <strong>${esc(item.owner)}</strong>${item.foreign ? ` (nur ${esc(item.owner)} kann ihn wieder privat machen)` : ''}
        · <button type="button" class="linkish" data-info="${infoKey(type, item)}" data-info-name="${esc(name)}">ⓘ Verlauf ansehen</button></div>`
        : '<div class="hint" data-share-hint hidden>Zählt bei dir. Jede Änderung wird mit Name, Uhrzeit und Begründung im Verlauf (ⓘ) festgehalten.</div>'}
      ${reasonInput(sh)}
    </div>`;
}
const reasonInput = (on) => `<label data-reason ${on ? '' : 'hidden'}>✍️ Begründung <span class="muted">(Pflicht bei gemeinsamen Einträgen)</span>
      <input name="reason" maxlength="200" ${on ? 'required' : ''} placeholder="z. B. Rate geändert, Betrag korrigiert"></label>`;
// Teil-Einträge (Zahlung, Bewegung …) an einem gemeinsamen Eintrag: nur das Begründungsfeld
const reasonField = (parent) => (parent?.shared ? `<div class="share-toggle">👥 <span class="muted small">Gemeinsamer Eintrag – wird mit deinem Namen im Verlauf festgehalten.</span>${reasonInput(true)}</div>` : '');
document.addEventListener('change', (e) => {
  if (e.target.name !== 'shared') return;
  const box = e.target.closest('[data-share-box]');
  const on = e.target.checked || e.target.dataset.wasShared === '1';
  const r = $('[data-reason]', box);
  r.hidden = !on;
  $('input', r).required = on;
  const hint = $('[data-share-hint]', box);
  if (hint) hint.hidden = !e.target.checked;
});
// Schulden (früher eigene Sonderwege – jetzt wie alle anderen Bereiche)
const debtBase = () => '/api';
// passende Meldung nach dem Speichern (gemeinsam gemacht / wieder privat / gemeinsam geändert)
function shareToast(item, d) {
  const was = !!item?.shared, now = d.shared === 'on' || (was && !d.shared_field);
  if (!was && now) return { toast: '👥 Jetzt gemeinsam – alle im Haushalt sehen es und dürfen ändern' };
  if (was && !now) return { toast: '🔒 Wieder privat – nur noch bei dir' };
  if (was) return { toast: '👥 Gespeichert – steht mit Begründung im Verlauf' };
  return undefined;
}
const debtKey = (d) => String(d.id);
const attType = (d, type) => type;

// ---------- „−“: Eintrag löschen, immer mit Rückfrage ----------
const delBtn = (url, name, extra = '') =>
  `<button type="button" class="del-btn" data-del="${url}" data-del-name="${esc(name)}" data-del-extra="${esc(extra)}" aria-label="${esc(name)} löschen" title="Löschen">−</button>`;
// in der Capture-Phase, damit nicht zusätzlich der Bearbeiten-Dialog der Zeile aufgeht
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-del]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  const extra = b.dataset.delExtra ? `\n\n${b.dataset.delExtra}` : '';
  if (!confirm(`„${b.dataset.delName}“ wirklich löschen?${extra}`)) return;
  try {
    await api('DELETE', b.dataset.del);
    toast('Gelöscht');
    render();
  } catch (err) { toast(err.message); }
}, true);

// ---------- Übersicht ----------
async function renderOverview() {
  const s = await api('GET', `/api/summary?month=${state.month}`);
  const avail = $('#available');
  avail.textContent = fmt(s.available);
  avail.className = 'hero-amount ' + (s.available < 0 ? 'neg' : '');
  $('#plannedHint').textContent = s.budgetLeft > 0
    ? `${fmt(s.budgetLeft)} Budget sind noch reserviert – was davon übrig bleibt, kommt dazu.`
    : `Geplant (nur Fixkosten & Budgets): ${fmt(s.plannedAvailable)}`;
  $('#calc').innerHTML = `
    <dt>Einkommen</dt><dd>${fmt(s.income)}</dd>
    <dt>− Fixkosten</dt><dd>${fmt(s.fixedTotal)}</dd>
    <dt>− Variable Ausgaben</dt><dd>${fmt(s.spent)}</dd>
    ${s.budgetLeft > 0 ? `<dt>− Noch offenes Budget</dt><dd>${fmt(s.budgetLeft)}</dd>` : ''}
    ${s.refunds > 0 ? `<dt>+ Einnahmen / Erstattungen</dt><dd>${fmt(s.refunds)}</dd>` : ''}
    <dt class="total">= Verfügbar</dt><dd class="total ${s.available < 0 ? 'neg' : 'pos'}">${fmt(s.available)}</dd>`;

  $('#dueNote').hidden = !s.dueThisMonth.length;
  $('#dueNote').innerHTML = s.dueThisMonth.length ? `📅 Diesen Monat fällig: ${s.dueThisMonth
    .map((d) => `<strong>${esc(d.name)}</strong> ${fmt(d.amount)}`).join(', ')} – ist bei den Fixkosten schon abgezogen.` : '';
  renderGlance(s);
  renderTiles(s);
  renderFixVar(s);
  const max = Math.max(1, ...s.categories.map((c) => c.fixed + Math.max(c.budget, c.spent)));
  $('#catEmpty').hidden = s.categories.length > 0;
  $('#catList').innerHTML = s.categories.filter((c) => c.total > 0).map((c) => {
    const parts = [];
    if (c.fixed) parts.push(`Fix ${fmt(c.fixed)}`);
    if (c.budget) {
      parts.push(`${fmt(c.spent)} von ${fmt(c.budget)} Budget`);
      if (c.spent > c.budget) parts.push(`<span class="neg">⚠ ${fmt(c.spent - c.budget)} drüber</span>`);
      else parts.push(`<span class="pos">noch ${fmt(c.budget - c.spent)}</span>`);
    } else if (c.spent) parts.push(`ausgegeben ${fmt(c.spent)}${c.count ? ` (${c.count}×)` : ''}`);
    const w = (v) => (v / max) * 100;
    const within = Math.min(c.spent, c.budget);
    const over = c.budget ? Math.max(0, c.spent - c.budget) : 0;
    const rest = Math.max(0, c.budget - c.spent);
    return `<div class="cat-row">
      <div class="top"><span>${esc(c.name)}</span><strong class="num">${fmt(c.total)}</strong></div>
      <div class="bar">
        ${c.fixed ? `<i style="width:${w(c.fixed)}%"></i>` : ''}
        ${c.budget ? `<i class="extra" style="width:${w(within)}%"></i><i class="rest" style="width:${w(rest)}%"></i>` : `<i class="extra" style="width:${w(c.spent)}%"></i>`}
        ${over ? `<i class="over" style="width:${w(over)}%"></i>` : ''}
      </div>
      <div class="sub">${parts.join(' · ')}</div>
    </div>`;
  }).join('');
}
// ---------- Startseite oben: Einkommen / Fix / Variabel, was noch ansteht, was schon bezahlt ist ----------
function renderGlance(s) {
  const fix = s.fixedTotal, vari = s.spent, inc = s.income + s.refunds;
  $('#glanceStats').innerHTML = `
    <button type="button" class="glance-stat" data-tile="kosten"><small>💼 Einkommen</small><strong class="num">${fmt(inc)}</strong></button>
    <button type="button" class="glance-stat" data-tile="kosten"><small>🔁 Fixkosten</small><strong class="num">${fmt(fix)}</strong></button>
    <button type="button" class="glance-stat" data-tile="kosten"><small>🛒 Variabel</small><strong class="num">${fmt(vari)}</strong></button>`;
  // Balken: wie teilt sich das Geld auf (Fix · Variabel · übrig)
  const rest = Math.max(0, s.available);
  const base = Math.max(1, fix + vari + rest);
  const pct = (v) => `${Math.max(0, (v / base) * 100).toFixed(1)}%`;
  $('#splitBar').innerHTML = `<i class="fix" style="width:${pct(fix)}"></i><i class="var" style="width:${pct(vari)}"></i><i class="rest" style="width:${pct(rest)}"></i>`;
  $('#splitLegend').innerHTML = `<span><b class="dot fix"></b>Fix</span><span><b class="dot var"></b>Variabel</span><span><b class="dot rest"></b>${s.available < 0 ? `<span class="neg">${fmt(s.available)} drüber</span>` : 'übrig'}</span>`;
  $('#paidMonth').textContent = monthLabel(state.month);

  Promise.all([
    api('GET', `/api/fixed?month=${state.month}`).catch(() => []),
    api('GET', '/api/debts').catch(() => []),
    api('GET', '/api/birthdays').catch(() => []),
    api('GET', '/api/zakat').catch(() => ({ years: [] })),
  ]).then(([fixed, debts, birthdays, zakat]) => {
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const h = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 62);
    const horizon = `${h.getFullYear()}-${String(h.getMonth() + 1).padStart(2, '0')}-${String(h.getDate()).padStart(2, '0')}`;
    const curYm = today.slice(0, 7);
    const pending = [];
    // Fixkosten, die nur alle paar Monate fällig sind (Versicherung, Kfz-Steuer …)
    for (const f of fixed) {
      if (f.foreign || f.ended || !f.nextDue || f.nextDue > horizon) continue;
      pending.push({ icon: '📅', text: f.name, amount: f.amount * (f.share / 100), when: f.nextDue, tile: 'kosten' });
    }
    // Raten, die diesen Monat noch nicht eingetragen sind; fällige Schulden
    for (const d of debts) {
      if (d.foreign || d.done) continue;
      const isDebt = d.direction === 'schuld';
      if (d.monthly_rate > 0 && !d.auto_pay) {
        const done = d.payments.some((p) => p.type !== 'erhoehung' && String(p.date).startsWith(curYm));
        if (!done) pending.push({ icon: isDebt ? '💳' : '📥', text: isDebt ? `Rate ${d.person}` : `${d.person} zahlt zurück`, amount: Math.min(d.monthly_rate, d.remaining), when: `${curYm}-31`, label: 'diesen Monat', incoming: !isDebt, tile: 'schuld' });
      } else if (d.due_date && d.due_date <= horizon && d.remaining > 0) {
        pending.push({ icon: isDebt ? '⏰' : '📥', text: isDebt ? `${d.person} zurückzahlen` : `${d.person} schuldet dir`, amount: d.remaining, when: d.due_date, incoming: !isDebt, tile: 'schuld' });
      }
    }
    // Geschenke, die noch (ganz oder teilweise) bezahlt werden müssen
    for (const b of birthdays) {
      const g = b.gift;
      if (b.foreign || !g || b.daysUntil > 62 || !(g.open > 0)) continue;
      if (!g.paid && (g.status === 'gekauft' || g.status === 'verschenkt')) continue; // schon als Ganzes bezahlt
      pending.push({ icon: '🎁', text: `Geschenk ${b.name}${g.idea ? ` (${g.idea})` : ''}`, amount: g.open, when: b.nextDate, tile: 'geburtstag' });
    }
    if (s.zakatOpen > 0) pending.push({ icon: '🕌', text: 'Zekât noch zu geben', amount: s.zakatOpen, when: '9999', label: 'offen', tile: 'zekat' });
    pending.sort((a, b) => a.when.localeCompare(b.when));
    const out = pending.filter((p) => !p.incoming).reduce((t, p) => t + p.amount, 0);
    const shown = pending.slice(0, 6);
    $('#pendingList').innerHTML = shown.length ? shown.map((p) => `
      <li data-tile="${p.tile}"><span class="gl-icon">${p.icon}</span>
        <span class="gl-text">${esc(p.text)}<small>${p.label || (p.when === today ? 'heute' : fmtDate(p.when))}</small></span>
        <strong class="num ${p.incoming ? 'pos' : ''}">${p.incoming ? '+' : ''}${fmt(p.amount)}</strong></li>`).join('')
      + (pending.length > shown.length ? `<li class="muted small">+ ${pending.length - shown.length} weitere</li>` : '')
      + (out ? `<li class="gl-total"><span>Zusammen</span><strong class="num neg">${fmt(out)}</strong></li>` : '')
      : '<li class="muted small">Nichts Besonderes – alles erledigt 🎉</li>';

    // schon bezahlt im gewählten Monat
    const inMonth = (p) => String(p.date).startsWith(state.month);
    const giftPaid = birthdays.filter((b) => !b.foreign)
      .reduce((t, b) => t + (b.gifts || []).reduce((x, g) => x + (g.payments || []).filter(inMonth).reduce((y, p) => y + p.amount, 0), 0), 0);
    const zakatPaid = (zakat.years || []).filter((y) => !y.foreign)
      .reduce((t, y) => t + y.payments.filter(inMonth).reduce((x, p) => x + p.amount, 0), 0);
    const paid = [
      { icon: '🔁', text: 'Fixkosten', sub: 'jeden Monat automatisch', amount: fix, tile: 'kosten' },
      { icon: '🛒', text: 'Variable Ausgaben', sub: 'Einkaufen, Tanken & Co.', amount: vari, tile: 'kosten' },
      { icon: '🎁', text: 'Geschenke angezahlt', amount: giftPaid, tile: 'geburtstag' },
      { icon: '🕌', text: 'Zekât gegeben', amount: zakatPaid, tile: 'zekat' },
    ].filter((p) => p.amount > 0);
    $('#paidList').innerHTML = paid.length ? paid.map((p) => `
      <li data-tile="${p.tile}"><span class="gl-icon">${p.icon}</span>
        <span class="gl-text">${p.text}${p.sub ? `<small>${p.sub}</small>` : ''}</span>
        <strong class="num">${fmt(p.amount)}</strong></li>`).join('')
      : '<li class="muted small">Noch nichts eingetragen.</li>';
  });
}
// ---------- Startseite: Kacheln („Sprechblasen“) – alles auf einen Blick, antippen öffnet den Bereich ----------
const TILES = [
  { key: 'kosten', icon: '💶', title: 'Einnahmen & Kosten', tone: 'green' },
  { key: 'kasse', icon: '🧺', title: 'Gemeinsame Budgets', tone: 'teal', cloud: true },
  { key: 'schuld', icon: '📉', title: 'Schulden & Forderungen', tone: 'red' },
  { key: 'geburtstag', icon: '🎂', title: 'Geburtstage & Geschenke', tone: 'pink' },
  { key: 'vermoegen', icon: '🥇', title: 'Vermögen & Gold', tone: 'gold' },
  { key: 'zekat', icon: '🕌', title: 'Zekât', tone: 'purple' },
  { key: 'stats', icon: '📊', title: 'Auswertung', tone: 'blue' },
  { key: 'household', icon: '🏠', title: 'Haushalt', tone: 'orange' },
  { key: 'archiv', icon: '🧾', title: 'Belege-Archiv (Laden & Steuer)', tone: 'slate', cloud: true },
];
function renderTiles(s) {
  const cloud = !!window.Cloud?.enabled;
  const v = {
    kosten: [`${fmt(s.fixedTotal + s.spent)}`, `Fix ${fmt(s.fixedTotal)} · Variabel ${fmt(s.spent)}`],
    kasse: ['…', ''],
    schuld: s.debtsOpen > 0 || s.receivablesOpen > 0
      ? [`${fmt(s.debtsOpen)} offen`, s.receivablesOpen > 0 ? `bekomme ${fmt(s.receivablesOpen)} zurück` : 'nichts zu bekommen']
      : ['Nichts offen 🎉', 'Tippen zum Eintragen'],
    geburtstag: s.upcomingBirthdays.length
      ? [esc(s.upcomingBirthdays[0].name), `${inDays(s.upcomingBirthdays[0].daysUntil)}${s.upcomingBirthdays.length > 1 ? ` · +${s.upcomingBirthdays.length - 1} weitere` : ''}`]
      : ['Keiner bald', 'nächste 30 Tage'],
    vermoegen: s.assetsTotal > 0 ? [fmt(s.assetsTotal), 'nur zur Übersicht'] : ['–', 'Konten, Gold & Co.'],
    zekat: s.zakatOpen > 0 ? [`noch ${fmt(s.zakatOpen)}`, 'zu geben'] : ['alles gegeben ✓', 'Zahlungen & Nachweis'],
    stats: [fmt(s.spent), 'diesen Monat ausgegeben'],
    household: cloud ? ['…', ''] : ['', 'gemeinsamer Überblick'],
    archiv: ['…', ''],
  };
  $('#tiles').innerHTML = TILES.filter((t) => !t.cloud || cloud).map((t) => `
    <button type="button" class="tile tone-${t.tone}" data-tile="${t.key}">
      <span class="tile-icon" aria-hidden="true">${t.icon}</span>
      <span class="tile-title">${t.title}</span>
      <span class="tile-value" data-tile-value>${v[t.key][0]}</span>
      <span class="tile-sub" data-tile-sub>${v[t.key][1]}</span>
    </button>`).join('');
  const fill = (key, value, sub) => {
    const el = $(`#tiles [data-tile="${key}"]`);
    if (!el) return;
    $('[data-tile-value]', el).innerHTML = value;
    $('[data-tile-sub]', el).innerHTML = sub;
  };
  // was die Monatsrechnung nicht mitliefert, kommt nach
  if (cloud) {
    api('GET', `/api/pots?month=${state.month}`).then((k) => {
      const active = k.pots.filter((p) => p.active);
      fill('kasse', active.length ? `noch ${fmt(k.totals.available)}` : 'Noch keins',
        active.length ? `von ${fmt(k.totals.amount + k.totals.carryIn)} · ${active.length} Budget${active.length === 1 ? '' : 's'}` : 'z. B. Tanken, Einkaufen');
    }).catch(() => fill('kasse', '–', ''));
    if (Cloud.archive && Cloud.archive.accepted()) {
      Cloud.archive.list().then((l) => {
        const m = l.filter((r) => r.doc_date.startsWith(state.month));
        fill('archiv', `${l.filter((r) => !r.storno).length} Beleg${l.length === 1 ? '' : 'e'}`, m.length ? `${monthLabel(state.month)}: ${fmt(archiveSum(m))}` : 'gesperrt & mit Fingerabdruck');
      }).catch(() => fill('archiv', '–', 'Datenbank noch nicht eingerichtet'));
    } else fill('archiv', 'Bons digital', 'aufbewahren · PDF für die Steuer');
    api('GET', `/api/household?month=${state.month}`).then((h) => {
      fill('household', h.members.length > 1 ? `${fmt(h.total.available)}` : 'Nur du', h.members.length > 1 ? `zusammen verfügbar · ${h.members.map((m) => esc(m.name)).join(', ')}` : 'Partner/in einladen');
    }).catch(() => fill('household', '–', ''));
  }
}
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-tile]');
  if (!t) return;
  if (t.dataset.tile === 'kasse') {
    state.kosten = 'fix';
    switchTab('kosten');
    setTimeout(() => $('#kasseBox')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 350);
    return;
  }
  switchTab(t.dataset.tile);
});
// Tabelle: pro Kategorie Fixkosten und variable Kosten (ausgegeben, bei Budget „von …“)
function renderFixVar(s) {
  const rows = s.categories.filter((c) => c.fixed || c.spent || c.budget)
    .sort((a, b) => (b.fixed + b.spent) - (a.fixed + a.spent));
  const fixSum = rows.reduce((t, c) => t + c.fixed, 0);
  const varSum = rows.reduce((t, c) => t + c.spent, 0);
  const cell = (v) => (v ? fmt(v) : '<span class="muted">–</span>');
  $('#fixVarTable').innerHTML = rows.length ? `
    <thead><tr><th>Kategorie</th><th class="r">Fix</th><th class="r">Variabel</th><th class="r">Gesamt</th></tr></thead>
    <tbody>${rows.map((c) => `<tr><td>${esc(c.name)}</td><td class="num r">${cell(c.fixed)}</td>
      <td class="num r">${cell(c.spent)}${c.budget ? `<div class="muted small">von ${fmt(c.budget)}</div>` : ''}</td>
      <td class="num r"><strong>${fmt(c.fixed + c.spent)}</strong></td></tr>`).join('')}</tbody>
    <tfoot><tr><td>Summe</td><td class="num r">${fmt(fixSum)}</td><td class="num r">${fmt(varSum)}</td><td class="num r">${fmt(fixSum + varSum)}</td></tr></tfoot>`
    : '<tbody><tr><td class="muted small">Noch keine Kosten in diesem Monat.</td></tr></tbody>';
}
$$('[data-quick]').forEach((b) => b.addEventListener('click', () => openEntryDialog({ kind: b.dataset.quick })));

// ---------- Kosten: Umschalter Einkommen | Fixkosten | Variabel ----------
$$('[data-kosten]').forEach((b) => b.addEventListener('click', () => { state.kosten = b.dataset.kosten; renderKosten(); }));
async function renderKosten() {
  $$('[data-kosten]').forEach((b) => b.classList.toggle('active', b.dataset.kosten === state.kosten));
  $$('[data-kostenview]').forEach((v) => { v.hidden = v.dataset.kostenview !== state.kosten; });
  // gemeinsame Budgets gibt es nur mit der Cloud (sie gehören dem Haushalt)
  const shared = state.kosten === 'fix' && !!window.Cloud?.enabled;
  $('#kasseBox').hidden = !shared;
  if (state.kosten === 'variabel') return renderEntries();
  return Promise.all([renderPlan(), shared ? renderKasse() : null]);
}
async function renderPlan() {
  const [incomes, fixed] = await Promise.all([api('GET', `/api/incomes?month=${state.month}`), api('GET', `/api/fixed?month=${state.month}`)]);

  $('#incomeList').innerHTML = incomes.length ? incomes.map((i) => `
    <li data-id="${i.id}" class="${i.shared ? 'shared' : ''}">
      <div class="main"><div class="title">${esc(i.name)}${shareBadge(i, 'incomes', i.name)}</div><div class="meta">${INTERVAL_LABEL[i.interval]}${endInfo(i)}</div></div>
      <div class="right num ${i.ended ? 'muted' : ''}">${fmt(i.amount)}${i.interval > 1 ? `<div class="meta">${fmt(i.amount / i.interval)} / Monat</div>` : ''}</div>
      ${delBtn(`/api/incomes/${i.id}`, i.name)}
    </li>`).join('') : '<li class="muted small">Noch kein Einkommen eingetragen.</li>';
  $('#incomeTotal').textContent = fmt(incomes.filter((i) => !i.ended && !i.foreign).reduce((s, i) => s + i.amount / i.interval, 0));
  $$('#incomeList li[data-id]').forEach((li) => li.addEventListener('click', () =>
    openIncomeDialog(incomes.find((i) => i.id === Number(li.dataset.id)))));

  const groups = {};
  for (const f of fixed) (groups[f.category] ||= []).push(f);
  const monthly = (f) => f.thisMonth;
  const rightSide = (f) => f.ended ? `<span class="muted">0,00 €</span><div class="meta">beendet</div>` : f.dueMode
    ? (f.dueNow ? `${fmt(f.thisMonth)}<div class="meta">diesen Monat fällig</div>` : `<span class="muted">0,00 €</span><div class="meta">diesen Monat</div>`)
    : `${fmt(f.thisMonth)}<div class="meta">/ Monat</div>`;
  $('#fixedList').innerHTML = fixed.length ? Object.entries(groups).map(([cat, items]) => `
    <div class="group-title">${esc(cat)}</div>
    <ul class="list">${items.map((f) => `
      <li data-id="${f.id}" class="${f.shared ? 'shared' : ''}">
        <div class="main">
          <div class="title">${esc(f.name)} ${f.kind === 'budget' ? '<span class="pill budget">Budget</span>' : ''}${shareBadge(f, 'fixed', f.name)}</div>
          <div class="meta">${fmt(f.amount)} ${INTERVAL_LABEL[f.interval]}${f.share < 100 ? ` · dein Anteil ${f.share.toLocaleString('de-DE')} %` : ''}${endInfo(f)}</div>
          ${f.dueMode && f.nextDue ? `<div class="meta">📅 nächste Fälligkeit ${fmtDate(f.nextDue)}</div>` : ''}
          ${!f.dueMode && f.interval > 1 && f.kind !== 'budget' ? '<div class="meta">auf die Monate verteilt</div>' : ''}
        </div>
        <div class="right num">${rightSide(f)}</div>
        ${delBtn(`/api/fixed/${f.id}`, f.name)}
      </li>`).join('')}
    </ul>`).join('') : '<p class="muted small empty">Noch keine Fixkosten eingetragen.</p>';
  // gemeinsame Einträge, die bei jemand anderem zählen („zählt bei …“), gehören nicht in deine Summe
  const fixSum = fixed.filter((f) => f.kind !== 'budget' && !f.foreign).reduce((s, f) => s + monthly(f), 0);
  const budSum = fixed.filter((f) => f.kind === 'budget' && !f.foreign).reduce((s, f) => s + monthly(f), 0);
  $('#fixedTotal').innerHTML = budSum
    ? `${fmt(fixSum + budSum)}<div class="meta" style="font-weight:400">${fmt(fixSum)} fix + ${fmt(budSum)} Budgets</div>`
    : fmt(fixSum);
  $$('#fixedList li[data-id]').forEach((li) => li.addEventListener('click', () =>
    openFixedDialog(fixed.find((f) => f.id === Number(li.dataset.id)))));
}
$('#addIncome').addEventListener('click', () => openIncomeDialog());
$('#addFixed').addEventListener('click', () => openFixedDialog());

// ---------- Gemeinsame Kasse ----------
const POT_ICONS = ['⛽', '🚗', '🛒', '🎉', '🍽️', '🏠', '👶', '💊', '🎁', '✈️', '🐾', '💰'];
const POT_TEMPLATES = [
  { name: 'Tanken', icon: '⛽', amount: 200, categories: ['Auto & Verschleiß'] },
  { name: 'Einkaufen', icon: '🛒', amount: 150, categories: ['Einkaufen & Lebensmittel', 'Drogerie & Haushalt'] },
  { name: 'Lifestyle', icon: '🎉', amount: 50, categories: ['Freizeit', 'Essen gehen & Lieferdienste'] },
];
let potCache = [];
async function renderKasse() {
  const k = await api('GET', `/api/pots?month=${state.month}`);
  potCache = k.pots;
  const active = k.pots.filter((p) => p.active);
  $('#potEmpty').hidden = k.pots.length > 0;
  $('#kasseTotals').innerHTML = active.length ? `
    <div><small>Noch übrig</small><strong class="${k.totals.available < 0 ? 'neg' : 'pos'}">${fmt(k.totals.available)}</strong></div>
    <div><small>Ausgegeben</small><strong>${fmt(k.totals.spent)}</strong></div>
    <div><small>Budget / Monat</small><strong>${fmt(k.totals.amount)}</strong></div>
    ${k.totals.carryIn ? `<div><small>Übertrag Vormonat</small><strong class="${k.totals.carryIn < 0 ? 'neg' : ''}">${fmt(k.totals.carryIn)}</strong></div>` : ''}` : '';
  $('#potList').innerHTML = k.pots.map((p) => {
    if (!p.active) return `<div class="card pot"><div class="pot-head" data-pot-edit="${p.id}"><span class="pot-icon">${esc(p.icon)}</span>
      <div class="grow"><div class="title">${esc(p.name)}</div><div class="meta">startet erst später</div></div></div></div>`;
    const total = Math.max(0, p.carryIn + p.amount);
    const pct = total > 0 ? Math.min(100, (p.spent / total) * 100) : 100;
    return `<div class="card pot">
      <div class="pot-head" data-pot-edit="${p.id}" title="Antippen zum Ändern">
        <span class="pot-icon">${esc(p.icon)}</span>
        <div class="grow"><div class="title">${esc(p.name)} <span class="muted small">✎${p.createdBy ? ` · von ${esc(p.createdBy)}` : ''}</span></div>
          <div class="meta">${fmt(p.amount)} / Monat${p.carryIn ? ` · Übertrag ${p.carryIn > 0 ? '+' : ''}${fmt(p.carryIn)}` : ''}${p.corrections ? ` · Korrektur ${p.corrections > 0 ? '+' : ''}${fmt(p.corrections)}` : ''} · ausgegeben ${fmt(p.spent)}${p.carryover ? '' : ' · ohne Übertrag'}</div></div>
        <div class="right"><div class="pot-avail num ${p.available < 0 ? 'neg' : 'pos'}">${p.available < 0 ? fmt(-p.available) : fmt(p.available)}</div><div class="meta">${p.available < 0 ? 'überschritten' : 'noch übrig'}</div></div>
      </div>
      <div class="progress ${p.available < 0 ? 'over' : ''}"><i style="width:${pct}%"></i></div>
      ${p.carryIn < 0 ? `<p class="pot-warn">⚠️ Aus dem Vormonat wurden <strong>${fmt(-p.carryIn)}</strong> Überschreitung übernommen.</p>` : ''}
      ${p.available < 0 ? `<p class="pot-warn">⚠️ ${fmt(-p.available)} überschritten – wird${p.carryover ? ' in den nächsten Monat übertragen' : ' festgehalten'}. Achtet mehr darauf oder passt das Budget an (oben antippen).</p>` : ''}
      ${p.entries.length || p.carryIn ? `<ul class="list compact pot-entries">${p.carryIn ? `<li class="carry">
        <div class="main"><div class="title">↪️ Übertrag aus ${monthLabel(shiftMonth(state.month, -1))}</div>
          <div class="meta">${p.carryIn > 0 ? 'Rest aus dem Vormonat – automatisch übernommen' : 'Überschreitung aus dem Vormonat – automatisch übernommen'}</div></div>
        <div class="right num ${p.carryIn < 0 ? 'neg' : 'pos'}">${p.carryIn > 0 ? '+' : '−'}${fmt(Math.abs(p.carryIn))}</div>
      </li>` : ''}${p.entries.map((e) => e.kind === 'korrektur' ? `<li class="korrektur">
        <div class="main"><div class="title">✏️ Korrektur: ${esc(e.note)}</div>
          <div class="meta">${fmtDate(e.date)} · ${esc(e.who)}</div></div>
        <div class="right num ${e.amount < 0 ? 'neg' : 'pos'}">${e.amount > 0 ? '+' : '−'}${fmt(Math.abs(e.amount))}</div>
        ${delBtn(`/api/pot-entries/${e.id}`, `Korrektur ${fmt(e.amount)}`)}
      </li>` : `<li>
        <div class="main"><div class="title">${esc(e.shop || e.note || 'Ausgabe')}${e.url ? ` <a class="clip" href="${esc(e.url)}" target="_blank" rel="noopener">📎</a>` : ''}</div>
          <div class="meta">${fmtDate(e.date)} · ${esc(e.who)}${e.note && e.shop ? ' · ' + esc(e.note) : ''}</div></div>
        <div class="right num neg">−${fmt(e.amount)}</div>
        ${delBtn(`/api/pot-entries/${e.id}`, `${e.shop || 'Ausgabe'} ${fmt(e.amount)}`, `Der Betrag geht zurück in „${p.name}“.`)}
      </li>`).join('')}</ul>` : '<p class="muted small" style="margin:.5rem 0">Noch keine Ausgaben in diesem Monat.</p>'}
      <div class="pot-actions">
        <button type="button" class="btn small" data-pot-spend="${p.id}">＋ Ausgabe / 📷 Kassenbon</button>
        <button type="button" class="btn small ghost" data-pot-fix="${p.id}">✏️ Korrigieren</button>
      </div>
    </div>`;
  }).join('');
}
$('#potList').addEventListener('click', (e) => {
  const edit = e.target.closest('[data-pot-edit]');
  const spend = e.target.closest('[data-pot-spend]');
  if (edit) openPotDialog(potCache.find((p) => p.id === edit.dataset.potEdit));
  if (spend) openEntryDialog({ kind: 'mehr', potId: spend.dataset.potSpend });
  const fix = e.target.closest('[data-pot-fix]');
  if (fix) openPotCorrection(potCache.find((p) => p.id === fix.dataset.potFix));
});
// Stand von Hand korrigieren – immer mit Grund, damit beide nachvollziehen können, was passiert ist
function openPotCorrection(pot) {
  openDialog({
    title: `${pot.icon} ${pot.name} korrigieren`,
    html: `
      <p class="muted small" style="margin:0">Aktuell ${pot.available < 0 ? 'überschritten' : 'übrig'}: <strong>${fmt(Math.abs(pot.available))}</strong></p>
      <fieldset><legend>Was soll passieren?</legend>
        <label class="radio"><input type="radio" name="direction" value="plus" checked> ＋ Geld hinzufügen <span class="muted small">(z. B. vergessene Einzahlung)</span></label>
        <label class="radio"><input type="radio" name="direction" value="minus"> − Geld abziehen <span class="muted small">(z. B. Bargeld nicht eingetragen)</span></label>
      </fieldset>
      <div class="row2">${amountInput(null)}<label>Datum <input type="date" name="date" required value="${todayInMonth(state.month)}"></label></div>
      <label>Grund <span class="muted">(Pflicht – für euch beide sichtbar)</span>
        <input name="note" required maxlength="200" placeholder="z. B. Bargeld beim Bäcker nicht eingetragen"></label>`,
    onSave: (d) => Cloud.addPotEntry({ ...d, kind: 'korrektur', pot_id: pot.id }),
  });
}
$('#potAdd').addEventListener('click', () => openPotDialog());
$('#potTemplate').addEventListener('click', async () => {
  try {
    for (const t of POT_TEMPLATES) await api('POST', '/api/pots', { ...t, carryover: true, month: state.month });
    toast('Budgets angelegt – zum Ändern antippen');
    render();
  } catch (err) { toast(err.message); }
});
// Beispiel-Stichwörter passend zum Namen (nur als Platzhalter)
function potKeywordHint(name) {
  const cat = window.HaushaltReceipt?.classifyText(name || '');
  const EX = {
    'Einkaufen & Lebensmittel': 'z. B. Brot, Milch, Mayonnaise, Ketchup, Obst',
    'Sparen & Rücklagen': 'z. B. Aktien, ETF, Depot, Gold, Krypto',
    'Auto & Verschleiß': 'z. B. Werkstatt, Reifen, TÜV, Ölwechsel',
    'Freizeit': 'z. B. Kino, Bowling, Schwimmbad',
    'Essen gehen & Lieferdienste': 'z. B. Restaurant, Döner, Pizza',
    'Kinder': 'z. B. Windeln, Kita, Spielzeug',
  };
  return EX[cat] || 'z. B. Wörter, die du bei Ausgaben für diesen Topf schreibst';
}
function openPotDialog(pot) {
  const icon = pot?.icon || '💰';
  const cats = pot?.categories || [];
  openDialog({
    title: pot ? `${pot.icon} ${pot.name} bearbeiten` : 'Neues gemeinsames Budget',
    html: `
      <div class="row2">
        <label>Name <input name="name" required maxlength="40" value="${esc(pot?.name)}" placeholder="z. B. Tanken"></label>
        <label>Symbol <select name="icon">${POT_ICONS.map((i) => `<option ${i === icon ? 'selected' : ''}>${i}</option>`).join('')}</select></label>
      </div>
      ${amountInput(pot?.amount, 'Betrag pro Monat (€)')}
      <label class="check"><input type="checkbox" name="carryover" ${!pot || pot.carryover ? 'checked' : ''}> Was übrig bleibt, in den nächsten Monat übertragen</label>
      <label>Stichwörter <span class="muted">(was gehört hierher? mit Komma getrennt – die App lernt automatisch dazu)</span>
        <textarea name="keywords" rows="2" maxlength="3000" placeholder="${esc(potKeywordHint(pot?.name))}">${esc((pot?.keywords || []).join(', '))}</textarea></label>
      <fieldset class="cat-pick"><legend>Kassenbons hierher zuordnen, wenn die Kategorie ist:</legend>
        ${state.meta.categories.map((c) => `<label class="check"><input type="checkbox" name="categories" value="${esc(c)}" ${cats.includes(c) ? 'checked' : ''}> ${esc(c)}</label>`).join('')}
      </fieldset>
      <div class="hint">${pot ? `Änderungen am Betrag gelten ab ${monthLabel(state.month)} – frühere Monate bleiben, wie sie waren.` : `Startet im ${monthLabel(state.month)}.`}</div>
      ${pot && pot.createdBy ? `<p class="muted small" style="margin:0">Angelegt von <strong>${esc(pot.createdBy)}</strong>${pot.createdAt ? ` am ${new Date(pot.createdAt).toLocaleDateString('de-DE')}` : ''}</p>` : ''}
      ${pot ? `<label>Grund der Änderung <span class="muted">(optional, wird im Verlauf gespeichert)</span>
        <input name="reason" maxlength="200" placeholder="z. B. Spritpreise gestiegen"></label>
        <div class="subhead">Verlauf</div>
        <ul class="history">${[...(pot.plan || [])].sort((a, b) => b.from.localeCompare(a.from)).map((st) => `<li>
          <span>ab ${fmtMonth(st.from)}${st.note ? ` · ${esc(st.note)}` : ''}${st.carryover ? '' : ' · ohne Übertrag'}</span><span class="num">${fmt(st.amount)}</span></li>`).join('')}</ul>` : ''}`,
    onOpen: (body) => {
      if (pot) return;
      // neuer Topf: aus dem Namen die passende Kategorie vorschlagen (z. B. „Auto“ -> Auto & Verschleiß)
      let catsTouched = false;
      $('.cat-pick', body).addEventListener('change', () => { catsTouched = true; });
      $('[name=name]', body).addEventListener('input', (e) => {
        $('[name=keywords]', body).placeholder = potKeywordHint(e.target.value);
        if (catsTouched) return;
        const cat = window.HaushaltReceipt?.classifyText(e.target.value);
        $$('[name=categories]', body).forEach((cb) => { cb.checked = cb.value === cat; });
      });
    },
    onSave: (d) => {
      d.categories = $$('#dlgBody [name=categories]:checked').map((x) => x.value).join('|');
      d.month = state.month;
      return pot ? api('PUT', `/api/pots/${pot.id}`, d) : api('POST', '/api/pots', d);
    },
    onDelete: pot && (() => api('DELETE', `/api/pots/${pot.id}`)),
  });
}

// ---------- Variable Ausgaben ----------
async function renderEntries() {
  const entries = await api('GET', `/api/entries?month=${state.month}`);
  const out = entries.filter((e) => e.kind === 'mehr' && !e.foreign).reduce((s, e) => s + e.amount, 0);
  const inc = entries.filter((e) => e.kind === 'weniger' && !e.foreign).reduce((s, e) => s + e.amount, 0);
  $('#entrySummary').innerHTML = entries.length ? `<div class="summary-row">
      <div><small>Ausgegeben</small><strong class="neg">${fmt(out)}</strong></div>
      ${inc ? `<div><small>Einnahmen / Erstattungen</small><strong class="pos">${fmt(inc)}</strong></div>` : ''}
      <div><small>Anzahl</small><strong>${entries.length}</strong></div>
    </div>` : '';
  $('#entryEmpty').hidden = entries.length > 0;
  $('#entryList').innerHTML = entries.map((e) => `
    <li data-id="${e.id}" class="${e.shared ? 'shared' : ''}">
      <div class="main">
        <div class="title">${e.shop ? `<span class="shop-tag">${esc(e.shop)}</span>${e.note ? ' · ' : ''}` : ''}${esc(e.note || (e.shop ? '' : e.category))}${shareBadge(e, 'entries', e.shop || e.note || e.category)}</div>
        <div class="meta">${new Date(e.date + 'T00:00').toLocaleDateString('de-DE')} · ${esc(e.category)}${e.files ? ` · <span class="clip">📎 ${e.files}</span>` : ''}</div>
      </div>
      <div class="right">
        <div class="num ${e.kind === 'mehr' ? 'neg' : 'pos'}">${e.kind === 'mehr' ? '−' : '+'}${fmt(e.amount)}</div>
        ${e.kind === 'weniger' ? '<span class="pill weniger">Einnahme</span>' : ''}
      </div>
      ${delBtn(`/api/entries/${e.id}`, `${e.shop || e.note || e.category} ${fmt(e.amount)}`, e.files ? 'Die angehängten Belege werden auch gelöscht.' : '')}
    </li>`).join('');
  $$('#entryList li[data-id]').forEach((li) => li.addEventListener('click', () =>
    openEntryDialog(entries.find((e) => e.id === Number(li.dataset.id)))));
}
$('#addEntry').addEventListener('click', () => openEntryDialog({ kind: 'mehr' }));

// ---------- Ausgaben: Auswertung ----------
const shortMonth = (m) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleDateString('de-DE', { month: 'short' }); };
async function renderStats() {
  const st = await api('GET', `/api/stats?month=${state.month}`);
  renderBudgetCheck(st.budgetHistory);
  const s = st.summary;
  const delta = st.avgSpent != null ? s.spent - st.avgSpent : null;
  $('#statsKpis').innerHTML = `
    <div><small>Variable Ausgaben</small><strong class="num">${fmt(s.spent)}</strong>
      <span class="delta">${delta == null ? 'noch kein Vergleich' : `${delta > 0 ? '▲' : '▼'} ${fmt(Math.abs(delta))} ggü. Ø ${fmt(st.avgSpent)}`}</span></div>
    <div><small>Käufe</small><strong class="num">${st.count}</strong><span class="delta">Ø ${fmt(st.avgPurchase)} pro Kauf</span></div>
    <div><small>Sparquote</small><strong class="num ${st.savingsRate < 0 ? 'neg' : ''}">${st.savingsRate == null ? '–' : st.savingsRate + ' %'}</strong>
      <span class="delta">${fmt(s.available)} übrig</span></div>`;

  const ICON = { warn: '⚠️', idea: '💡', good: '✅' };
  $('#potential').textContent = st.potential > 0 ? `bis ${fmt(st.potential)}/Monat` : '';
  $('#tips').innerHTML = st.tips.length ? st.tips.map((t) => `
    <li><span class="ico" aria-hidden="true">${ICON[t.type]}</span><div><b>${esc(t.title)}</b><span class="t">${esc(t.text)}</span></div></li>`).join('')
    : '<li><span class="ico">ℹ️</span><div><b>Noch zu wenig Daten</b><span class="t">Trag ein paar Ausgaben mit Händler ein – dann zeigt dir die App, wo du sparen kannst.</span></div></li>';

  const maxShop = Math.max(1, ...st.byShop.map((x) => x.total));
  $('#shopBars').innerHTML = st.byShop.length ? st.byShop.map((x) => `
    <div class="hbar" title="${esc(x.name)}: ${fmt(x.total)} bei ${x.count} Käufen">
      <div class="top"><span>${esc(x.name)}</span><strong class="num">${fmt(x.total)}</strong></div>
      <div class="track"><i style="width:${(x.total / maxShop) * 100}%"></i></div>
      <div class="sub">${x.count} Kauf${x.count === 1 ? '' : 'e'} · ${Math.round((x.total / s.spent) * 100)} % deiner Ausgaben</div>
    </div>`).join('') : '<p class="muted small empty">Keine Ausgaben in diesem Monat.</p>';

  const cats = s.categories.filter((c) => c.budget > 0 || c.spent > 0);
  $('#budgetBars').innerHTML = cats.length ? cats.map((c) => {
    const scale = Math.max(c.budget, c.spent, 1);
    const within = Math.min(c.spent, c.budget || c.spent);
    const over = c.budget ? Math.max(0, c.spent - c.budget) : 0;
    const status = !c.budget ? 'kein Budget festgelegt'
      : over ? `⚠ ${fmt(over)} über Budget` : `noch ${fmt(c.budget - c.spent)} übrig`;
    return `<div class="hbar" title="${esc(c.name)}: ${fmt(c.spent)} ausgegeben${c.budget ? ` von ${fmt(c.budget)}` : ''}">
      <div class="top"><span>${esc(c.name)}</span><strong class="num">${fmt(c.spent)}${c.budget ? ` <span class="muted" style="font-weight:400">/ ${fmt(c.budget)}</span>` : ''}</strong></div>
      <div class="track">
        <i class="${over ? 'under' : ''}" style="width:${(within / scale) * 100}%"></i>
        ${over ? `<i class="over" style="width:${(over / scale) * 100}%"></i>` : ''}
        ${c.budget && over ? `<span class="limit" style="left:${(c.budget / scale) * 100}%"></span>` : ''}
      </div>
      <div class="sub ${over ? 'neg' : ''}">${status}</div>
    </div>`;
  }).join('') : '<p class="muted small empty">Keine Daten in diesem Monat.</p>';

  const maxT = Math.max(1, ...st.trend.map((t) => t.spent));
  $('#trend').setAttribute('aria-label', 'Variable Ausgaben: ' + st.trend.map((t) => `${shortMonth(t.month)} ${fmt(t.spent)}`).join(', '));
  $('#trend').innerHTML = st.trend.map((t) => `
    <div class="col ${t.month === state.month ? 'cur' : ''}" title="${monthLabel(t.month)}: ${fmt(t.spent)}">
      <span class="v">${t.spent ? Math.round(t.spent).toLocaleString('de-DE') + ' €' : ''}</span>
      <i style="height:${(t.spent / maxT) * 100}%"></i>
      <span class="m">${shortMonth(t.month)}</span>
    </div>`).join('');
  $('#trendTable').innerHTML = `<thead><tr><th>Monat</th><th>Variabel</th><th>Fix</th><th>Übrig</th></tr></thead><tbody>${
    st.trend.slice().reverse().map((t) => `<tr><td>${monthLabel(t.month)}</td><td class="num">${fmt(t.spent)}</td>
      <td class="num">${fmt(t.fixedTotal)}</td><td class="num ${t.available < 0 ? 'neg' : ''}">${fmt(t.available)}</td></tr>`).join('')}</tbody>`;

  $('#topList').innerHTML = st.top.length ? st.top.map((e) => `
    <li><div class="main"><div class="title">${esc(e.shop || e.category)}${e.note ? ` <span class="muted">· ${esc(e.note)}</span>` : ''}</div>
      <div class="meta">${new Date(e.date + 'T00:00').toLocaleDateString('de-DE')} · ${esc(e.category)}</div></div>
      <div class="right num">${fmt(e.amount)}</div></li>`).join('') : '<li class="muted small">Keine Ausgaben.</li>';
}

// ---------- Reichen eure Budgets? (eigene Budgets + gemeinsame Budgets) ----------
let budgetCheckRows = [];
async function renderBudgetCheck(own) {
  let shared = [];
  if (window.Cloud?.enabled) {
    try { shared = (await api('GET', `/api/pots?month=${state.month}`)).pots.map((p) => p.history); } catch { /* ohne gemeinsame Budgets */ }
  }
  budgetCheckRows = [...shared, ...(own || [])].filter((r) => r.activeCount > 0);
  const LEVEL = { warn: 'neg', info: '', low: 'muted', ok: 'pos' };
  $('#budgetCheck').innerHTML = budgetCheckRows.length ? budgetCheckRows.map((r, i) => `
    <li data-budget-row="${i}">
      <div class="grow">
        <div class="title">${r.shared ? '' : '👤 '}${esc(r.name)}${r.shared ? ' <span class="muted small">gemeinsam</span>' : ''}</div>
        <div class="month-boxes">${r.months.map((m) => `<span class="mb ${!m.budget ? 'none' : m.spent > m.budget ? 'over' : 'okay'}" title="${monthLabel(m.month)}: ${fmt(m.spent)} von ${fmt(m.budget)}"></span>`).join('')}</div>
        <div class="meta ${LEVEL[r.level]}">${esc(r.advice)}</div>
      </div>
      <div class="right small">Ø ausgegeben<div class="num"><strong>${fmt(r.avgSpent)}</strong></div><div class="muted">von ${fmt(r.avgBudget)}</div></div>
    </li>`).join('') : '<li class="muted small">Noch keine Budgets mit Ausgaben – lege unter „Kosten → Fixkosten“ ein Budget an.</li>';
}
$('#budgetCheck').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-budget-row]');
  if (!row) return;
  const r = budgetCheckRows[Number(row.dataset.budgetRow)];
  if (r.potId) {
    const pots = (await api('GET', `/api/pots?month=${state.month}`)).pots;
    const pot = pots.find((p) => p.id === r.potId);
    if (pot) openPotDialog(pot);
  } else if (r.fixedId) {
    const f = (await api('GET', `/api/fixed?month=${state.month}`)).find((x) => x.id === r.fixedId);
    if (f) openFixedDialog(f);
  } else { state.kosten = 'fix'; switchTab('kosten'); }
});

// ---------- Haushalt ----------
async function renderHousehold() {
  const h = await api('GET', `/api/household?month=${state.month}`);
  const block = (name, m, cls = '') => `<div class="hh-member ${cls}">
    <div class="hh-head"><strong>${name}</strong>
      <strong class="num ${m.available < 0 ? 'neg' : 'pos'}">${fmt(m.available)}</strong></div>
    <dl class="calc small">
      <dt>Einkommen</dt><dd>${fmt(m.income)}</dd>
      <dt>Fixkosten</dt><dd>${fmt(m.fixedTotal)}</dd>
      <dt>Variable Ausgaben</dt><dd>${fmt(m.spent)}${m.budgetTotal ? ` <span class="muted">/ ${fmt(m.budgetTotal)} Budget</span>` : ''}</dd>
      ${m.refunds ? `<dt>Einnahmen / Erstattungen</dt><dd>${fmt(m.refunds)}</dd>` : ''}
    </dl>
  </div>`;
  $('#hhTable').innerHTML =
    h.members.map((m) => block(esc(m.name) + (m.isMe ? ' (ich)' : ''), m)).join('') +
    (h.members.length > 1 ? block('Gemeinsam', h.total, 'sum') : '');
  $('#inviteCode').textContent = state.me.household.inviteCode;
}
$('#copyInvite').addEventListener('click', async () => {
  const link = `${location.origin}${location.pathname}?code=${state.me.household.inviteCode}`;
  try { await navigator.clipboard.writeText(link); toast('Einladungslink kopiert'); }
  catch { toast(`Code: ${state.me.household.inviteCode}`); }
});

// ---------- Konto ----------
// ---------- Gegenseitig ansehen ----------
function setupViewSwitch() {
  const others = (state.me.members || []).filter((m) => m.id !== state.me.user.id && m.shareAll);
  const sel = $('#viewAs');
  sel.hidden = !window.Cloud?.enabled || !others.length;
  $('#hello').hidden = !sel.hidden;
  sel.innerHTML = `<option value="">👤 ${esc(state.me.user.name)} (meine Daten)</option>` +
    others.map((m) => `<option value="${m.id}">${m.shareEdit ? '✏️' : '👀'} ${esc(m.name)}</option>`).join('');
  sel.value = state.viewing?.id || '';
}
async function switchView(id) {
  const m = (state.me.members || []).find((x) => x.id === id);
  let res;
  try { res = await Cloud.setView(m ? m.id : null, m ? m.name : null); } catch (err) { toast(err.message); $('#viewAs').value = ''; return; }
  state.viewing = m ? { ...m, canEdit: !!res?.canEdit } : null;
  $('#viewAs').value = m ? m.id : '';
  applyViewMode();
  render();
}
// Ansehen = alles gesperrt; mit Erlaubnis zum Ändern = normal bedienbar, nur mit Hinweis oben
function applyViewMode() {
  const v = state.viewing;
  document.body.classList.toggle('readonly', !!v && !v.canEdit);
  document.body.classList.toggle('editing-other', !!v?.canEdit);
  $('#viewBanner').hidden = !v;
  $('#viewName').textContent = v ? v.name : '';
  $('#viewLead').textContent = v?.canEdit ? '✏️ Du bearbeitest die Einträge von ' : '👀 Einträge von ';
  $('#viewMode').textContent = v?.canEdit ? 'Änderungen werden dort gespeichert' : 'nur ansehen';
}
window.addEventListener('haushalt:viewlocked', () => {
  if (!state.viewing) return;
  state.viewing.canEdit = false;
  applyViewMode();
  render();
});
$('#viewAs').addEventListener('change', (e) => switchView(e.target.value));
$('#viewBack').addEventListener('click', () => switchView(''));
const SHARE_TOAST = {
  none: 'Freigabe ausgeschaltet – deine Einträge sind wieder privat',
  view: 'Freigegeben zum Ansehen – die anderen im Haushalt können deine Einträge sehen, aber nicht ändern',
  edit: 'Freigegeben zum Ansehen und Ändern – die anderen im Haushalt dürfen deine Einträge jetzt auch bearbeiten',
};
const myShareLevel = () => {
  const me = (state.me.members || []).find((m) => m.id === state.me.user.id);
  return me?.shareEdit ? 'edit' : me?.shareAll ? 'view' : 'none';
};
$$('[name=shareLevel]').forEach((r) => r.addEventListener('change', async (e) => {
  const level = e.target.value;
  if (level === 'edit' && !confirm('Wirklich erlauben, dass die anderen in eurem Haushalt deine Einträge ändern und löschen dürfen?\n\nDu kannst das jederzeit wieder ausschalten.')) {
    $(`[name=shareLevel][value=${myShareLevel()}]`).checked = true;
    return;
  }
  try {
    await api('POST', '/api/share', { level });
    const me = state.me.members.find((m) => m.id === state.me.user.id);
    if (me) { me.shareAll = level !== 'none'; me.shareEdit = level === 'edit'; }
    toast(SHARE_TOAST[level]);
  } catch (err) { $(`[name=shareLevel][value=${myShareLevel()}]`).checked = true; toast(err.message); }
}));

function renderAccount() {
  $('#shareCard').hidden = !window.Cloud?.enabled || (state.me.members || []).length < 2;
  $(`[name=shareLevel][value=${myShareLevel()}]`).checked = true;
  $('#accountInfo').textContent = `${state.me.user.name} · ${state.me.user.email} · Haushalt „${state.me.household.name}“ (${state.me.members.map((m) => m.name).join(', ')})`;
  $('#adminCard').hidden = !state.me.isAdmin;
  if (state.me.isAdmin) renderAdmin();
}
// ---------- Nutzer-Übersicht (nur Besitzer, ohne Inhalte) ----------
const DAY = 86400000;
function agoText(iso) {
  if (!iso) return 'noch nie';
  const days = Math.floor((Date.now() - new Date(iso)) / DAY);
  if (days <= 0) return 'heute';
  if (days === 1) return 'gestern';
  if (days < 30) return `vor ${days} Tagen`;
  return new Date(iso).toLocaleDateString('de-DE');
}
async function renderAdmin() {
  let rows;
  try { rows = adminRows = await api('GET', '/api/admin/users'); } catch (err) { $('#adminList').innerHTML = `<li class="muted small">${esc(err.message)}</li>`; return; }
  const lastActive = (r) => [r.last_seen_at, r.last_saved_at, r.last_sign_in_at].filter(Boolean).sort().pop() || null;
  const activeWithin = (days) => rows.filter((r) => { const t = lastActive(r); return t && Date.now() - new Date(t) <= days * DAY; }).length;
  const households = new Set(rows.map((r) => r.household).filter(Boolean)).size;
  $('#adminStats').innerHTML = `
    <div><small>Konten</small><strong>${rows.length}</strong></div>
    <div><small>Aktiv (7 Tage)</small><strong class="pos">${activeWithin(7)}</strong></div>
    <div><small>Aktiv (30 Tage)</small><strong>${activeWithin(30)}</strong></div>
    <div><small>Haushalte</small><strong>${households}</strong></div>`;
  $('#adminList').innerHTML = rows.length ? rows.map((r) => {
    const t = lastActive(r);
    const fresh = t && Date.now() - new Date(t) <= 7 * DAY;
    return `<li class="admin-row ${r.banned ? 'banned' : ''}">
      <span class="dot ${fresh && !r.banned ? 'on' : ''}" aria-hidden="true"></span>
      <div class="grow">
        <div class="title">${esc(r.name || '(noch nicht eingerichtet)')}${r.is_me ? ' <span class="pill">du</span>' : ''}${r.banned ? ' <span class="pill banned-pill">gesperrt</span>' : ''}</div>
        <div class="meta">${esc(r.email)}${r.confirmed ? '' : ' · <span class="neg">E-Mail nicht bestätigt</span>'}</div>
        <div class="meta">${r.household ? `🏠 ${esc(r.household)}${r.household_members > 1 ? ` (${r.household_members} Personen)` : ''} · ` : ''}registriert ${new Date(r.registered_at).toLocaleDateString('de-DE')}</div>
        ${r.is_me ? '' : `<button type="button" class="manage-btn" data-manage aria-expanded="false">⋯ Verwalten</button>
        <div class="admin-actions" hidden>
          <button type="button" class="btn small" data-ban="${r.user_id}" data-banned="${r.banned ? '1' : ''}">${r.banned ? '✅ Entsperren' : '🚫 Sperren'}</button>
          <button type="button" class="btn small danger-text" data-kick="${r.user_id}">🗑️ Löschen</button>
        </div>`}
      </div>
      <div class="right small">zuletzt aktiv<div class="${fresh ? 'pos' : 'muted'}"><strong>${agoText(t)}</strong></div></div>
    </li>`;
  }).join('') : '<li class="muted small">Noch niemand registriert.</li>';
}
$('#adminReload').addEventListener('click', renderAdmin);
// Sperren / Entsperren / endgültig Löschen (immer mit Rückfrage)
let adminRows = [];
$('#adminList').addEventListener('click', async (e) => {
  // Knöpfe erst nach „Verwalten“ zeigen, damit man nicht aus Versehen draufkommt
  const manage = e.target.closest('[data-manage]');
  if (manage) {
    const box = manage.nextElementSibling;
    box.hidden = !box.hidden;
    manage.setAttribute('aria-expanded', String(!box.hidden));
    manage.textContent = box.hidden ? '⋯ Verwalten' : '✕ Schließen';
    return;
  }
  const ban = e.target.closest('[data-ban]');
  const kick = e.target.closest('[data-kick]');
  if (!ban && !kick) return;
  const r = adminRows.find((x) => x.user_id === (ban || kick).dataset[ban ? 'ban' : 'kick']);
  if (!r) return;
  const who = r.name || r.email;
  try {
    if (ban) {
      const banned = !ban.dataset.banned;
      const q = banned
        ? `${who} sperren?\n\n${who} kann sich dann nicht mehr anmelden (spätestens nach einer Stunde auch auf bereits angemeldeten Geräten). Die Daten bleiben erhalten – du kannst jederzeit wieder entsperren.`
        : `${who} wieder entsperren?`;
      if (!confirm(q)) return;
      await api('POST', `/api/admin/users/${r.user_id}/ban`, { banned });
      toast(banned ? `${who} ist gesperrt` : `${who} ist wieder freigeschaltet`);
    } else {
      const typed = prompt(`${who} ENDGÜLTIG löschen?\n\nKonto und alle Daten von ${who} werden gelöscht. Das kann nicht rückgängig gemacht werden.\n\nZum Bestätigen bitte den Namen eintippen: ${who}`);
      if (typed == null) return;
      if (typed.trim().toLowerCase() !== who.trim().toLowerCase()) { toast('Name stimmt nicht – nichts gelöscht.'); return; }
      await api('DELETE', `/api/admin/users/${r.user_id}`);
      toast(`${who} wurde gelöscht`);
    }
    renderAdmin();
  } catch (err) { toast(err.message); }
});
function setOldPasswordNeeded(needed) {
  $('#oldPwLabel').hidden = !needed;
  $('#pwForm [name=oldPassword]').required = needed;
}
$('#pwForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  try {
    await api('POST', '/api/password', { oldPassword: f.get('oldPassword'), newPassword: f.get('newPassword') });
    e.target.reset(); toast('Passwort geändert');
    setOldPasswordNeeded(true);
  } catch (err) { toast(err.message); }
});
// ---------- „＋“ unten rechts: Schnell eintragen ----------
const QUICK = {
  scan: () => $('#scanInput').click(),
  scanpick: () => $('#scanPick').click(),
  voice: () => openVoiceDialog(),
  ausgabe: () => openEntryDialog({ kind: 'mehr' }),
  einnahme: () => openEntryDialog({ kind: 'weniger' }),
  fix: () => openFixedDialog(),
  einkommen: () => openIncomeDialog(),
  zahlung: async () => {
    const open = (await api('GET', '/api/debts')).filter((d) => !d.done);
    if (!open.length) { toast('Noch keine offenen Schulden oder Forderungen – erst über ＋ „Schuld“ oder „Bekomme ich zurück“ anlegen.'); return; }
    openPaymentDialog(open[0], open);
  },
  schuld: () => openDebtDialog({ direction: 'schuld' }),
  forderung: () => openDebtDialog({ direction: 'forderung' }),
  vermoegen: () => openAssetDialog(),
  geburtstag: () => openBirthdayDialog(),
};
$('#fab').addEventListener('click', () => $('#quickDlg').showModal());
['#scanInput', '#scanPick'].forEach((sel) => $(sel).addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  openEntryDialog({ kind: 'mehr' });
  scanInto($('#dlgBody'), file);
}));
$('#quickClose').addEventListener('click', () => $('#quickDlg').close());
$('#quickDlg').addEventListener('click', (e) => {
  if (e.target === $('#quickDlg')) { $('#quickDlg').close(); return; } // Tipp neben das Menü schließt es
  const b = e.target.closest('[data-qa]');
  if (!b) return;
  $('#quickDlg').close();
  QUICK[b.dataset.qa]();
});

// CSV-Export: im Cloud-Modus direkt im Browser erzeugen
$('#exportCsv').addEventListener('click', async (e) => {
  if (!window.Cloud?.enabled) return;
  e.preventDefault();
  try {
    const blob = new Blob([await Cloud.exportCsv()], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'haushaltsbuch.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  } catch (err) { toast(err.message); }
});
// Daten wurden auf einem anderen Gerät geändert -> neu anzeigen
window.addEventListener('haushalt:sync', () => { if (!$('#app').hidden) render(); });
$('#logout').addEventListener('click', async () => {
  await api('POST', '/api/logout').catch(() => {});
  state.tab = 'overview';
  state.viewing = null;
  document.body.classList.remove('readonly', 'editing-other');
  $('#viewBanner').hidden = true;
  showAuth();
});

// ---------- Dialoge ----------
const dlg = $('#dlg');
let dlgHandlers = null;
function openDialog({ title, html, onSave, onDelete, onOpen, saveText = 'Speichern' }) {
  $('#dlgTitle').textContent = title;
  $('#dlgForm button[type=submit]').textContent = saveText;
  $('#dlgForm button[type=submit]').hidden = false;
  // frisches Element, damit keine Event-Listener vom vorherigen Dialog übrig bleiben
  const fresh = $('#dlgBody').cloneNode(false);
  $('#dlgBody').replaceWith(fresh);
  fresh.innerHTML = html;
  pendingFiles = [];
  setupFilePicker(fresh);
  mountAttachments(fresh);
  if (onOpen) onOpen($('#dlgBody'));
  $('#dlgError').textContent = '';
  $('#dlgDelete').hidden = !onDelete;
  // Einträge des Partners: nur ansehen
  const ro = !!state.viewing && !state.viewing.canEdit;
  if (ro) $('#dlgForm button[type=submit]').hidden = true;
  $('#dlgCancel').textContent = ro ? 'Schließen' : 'Abbrechen';
  if (ro) {
    $('#dlgDelete').hidden = true;
    $('#dlgTitle').textContent = `${title} (nur ansehen)`;
    $$('#dlgBody input, #dlgBody select, #dlgBody textarea, #dlgBody button').forEach((el) => { el.disabled = true; });
  }
  dlgHandlers = { onSave, onDelete };
  dlg.showModal();
  const first = $('#dlgBody input, #dlgBody select');
  if (first && window.matchMedia('(pointer: fine)').matches) first.focus();
}
$('#dlgCancel').addEventListener('click', () => dlg.close());
dlg.addEventListener('close', () => { if (attChanged) { attChanged = false; render(); } });
$('#dlgForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const data = Object.fromEntries(new FormData(e.target));
    // Zustand des 👥-Schalters vor dem Speichern merken (für die Meldung)
    const box = $('#dlgBody [data-share-box]');
    const cb = box && $('[name=shared]', box);
    const was = cb ? cb.dataset.wasShared === '1' : !!(box && $('[data-reason]:not([hidden])', box));
    const res = await dlgHandlers.onSave(data);
    dlg.close(); render();
    const now = cb ? cb.checked : was;
    const shareMsg = !box ? null : !was && now ? '👥 Jetzt gemeinsam – alle im Haushalt sehen es und dürfen ändern'
      : was && !now ? '🔒 Wieder privat – nur noch bei dir' : was ? '👥 Gespeichert – steht mit Begründung im Verlauf' : null;
    toast(res?.toast || shareMsg || 'Gespeichert ✓');
  } catch (err) { $('#dlgError').textContent = err.message; }
});
$('#dlgDelete').addEventListener('click', async () => {
  if (!confirm('Wirklich löschen?')) return;
  try { await dlgHandlers.onDelete(); dlg.close(); render(); }
  catch (err) { $('#dlgError').textContent = err.message; }
});

const intervalSelect = (v = 1) => `<label>Wie oft?
  <select name="interval">${state.meta.intervals.map((i) => `<option value="${i}" ${i === v ? 'selected' : ''}>${INTERVAL_LABEL[i]}</option>`).join('')}</select></label>`;
// Passendes gemeinsames Budget finden: zuerst der Name des Topfs im Text („Auto heile gemacht“ -> Topf „Auto“),
// dann die zugeordneten Kategorien, dann die Kategorie, die zum Topfnamen passt
const normWords = (t) => String(t || '').toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
function bestPot(pots, r, minScore = 1) {
  const text = normWords([r.text, r.shop].filter(Boolean).join(' '));
  let best = null, bestScore = 0;
  for (const p of pots) {
    let score = 0;
    const words = normWords(p.name).split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
    if (text && words.some((w) => text.includes(w))) score += 3;
    // gelernte / eingetragene Stichwörter des Topfs („mayonnaise“ -> Ladenausgabe) zählen am meisten
    const tokens = text.split(/[^a-z0-9]+/);
    if (text && (p.keywords || []).some((k) => (k.length >= 5 ? text.includes(k) : tokens.includes(k)))) score += 4;
    if (r.category && (p.categories || []).includes(r.category)) score += 2;
    if (r.category && window.HaushaltReceipt?.classifyText(p.name) === r.category) score += 1;
    if (score > bestScore) { best = p; bestScore = score; }
  }
  return bestScore >= minScore ? best : null;
}
// Text in den Feldern lesen und die Kategorie vorschlagen, solange man sie nicht selbst gewählt hat
function autoCategory(body, inputs, isTouched) {
  const sel = $('[name=category]', body);
  let timer;
  const run = () => {
    const text = inputs.map((i) => i.value).join(' ').trim();
    if (!text) return;
    const cat = window.HaushaltReceipt?.classifyText(text);
    if (cat && state.meta.categories.includes(cat) && !isTouched()) {
      sel.value = cat;
      sel.classList.add('auto-filled');
      let hint = $('[data-auto-cat]', body);
      if (!hint) { hint = document.createElement('div'); hint.className = 'hint'; hint.dataset.autoCat = ''; sel.closest('label').after(hint); }
      hint.textContent = `🤖 Erkannt: ${cat} – passt nicht? Einfach selbst auswählen.`;
    }
    const detail = { category: isTouched() ? sel.value : (cat || null), text };
    body.lastScan = { ...(body.lastScan || {}), ...detail };
    body.dispatchEvent(new CustomEvent('scanned', { detail }));
  };
  inputs.forEach((i) => i.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 350); }));
}
const categorySelect = (v) => `<label>Kategorie
  <select name="category">${state.meta.categories.map((c) => `<option ${c === v ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>`;
const amountInput = (v, label = 'Betrag (€)') =>
  `<label>${label} <input name="amount" inputmode="decimal" required value="${v != null ? String(v).replace('.', ',') : ''}" placeholder="0,00"></label>`;

function openIncomeDialog(item) {
  openDialog({
    title: item ? 'Einkommen bearbeiten' : 'Einkommen hinzufügen',
    html: `
      ${shareField(item, 'incomes', item?.name)}
      <label>Bezeichnung <input name="name" required maxlength="120" value="${esc(item?.name)}" placeholder="z. B. Gehalt netto, Kindergeld"></label>
      <div class="row2">${amountInput(item?.amount)}${intervalSelect(item?.interval)}</div>
      ${endMonthInput(item?.end_month)}`,
    onSave: (d) => (item ? api('PUT', `/api/incomes/${item.id}`, d) : api('POST', '/api/incomes', d)).then(() => shareToast(item, d)),
    onDelete: item && (() => api('DELETE', `/api/incomes/${item.id}`)),
  });
}

function openFixedDialog(item) {
  const kind = item?.kind || 'fix';
  // neue Einträge: im Fälligkeitsmonat; ältere Einträge mit 3/6/12 Monaten ohne Datum bleiben „verteilt“
  const dueMode = !item || item.due_date || item.interval === 1 ? 'faellig' : 'verteilt';
  openDialog({
    title: item ? 'Bearbeiten' : 'Fixkosten / Budget hinzufügen',
    html: `
      ${shareField(item, 'fixed', item?.name)}
      <fieldset>
        <legend>Art</legend>
        <label class="radio"><input type="radio" name="kind" value="fix" ${kind === 'fix' ? 'checked' : ''}> Fixkosten – feste Beträge (monatlich, vierteljährlich, halbjährlich, jährlich)</label>
        <label class="radio"><input type="radio" name="kind" value="budget" ${kind === 'budget' ? 'checked' : ''}> Budget – Obergrenze für variable Ausgaben</label>
      </fieldset>
      <label>Bezeichnung <input name="name" required maxlength="120" value="${esc(item?.name)}" placeholder="z. B. Hausabtrag, Einkaufen, Kfz-Versicherung"></label>
      ${categorySelect(item?.category)}
      <div class="row2">${amountInput(item?.amount)}${intervalSelect(item?.interval)}</div>
      <fieldset data-due-box hidden>
        <legend>Wann wird abgezogen?</legend>
        <label class="radio"><input type="radio" name="due_mode" value="faellig" ${dueMode === 'faellig' ? 'checked' : ''}> Im Monat der Fälligkeit – ganzer Betrag</label>
        <label data-due-date>Nächste Fälligkeit <input type="date" name="due_date" value="${esc(item?.due_date || '')}"></label>
        <div class="hint" data-due-date>Danach zieht die App den Betrag automatisch wieder ab – <span data-due-every></span>.</div>
        <label class="radio"><input type="radio" name="due_mode" value="verteilt" ${dueMode === 'verteilt' ? 'checked' : ''}> Jeden Monat einen Teil zurücklegen</label>
      </fieldset>
      <label>Mein Anteil (%) <input name="share" inputmode="decimal" value="${item?.share ?? 100}"></label>
      <div class="hint">Bei gemeinsamen Kosten (z. B. Hausabtrag halbe-halbe) den Gesamtbetrag eintragen und 50 % wählen.
        Bei einem Budget werden deine Ausgaben derselben Kategorie damit verrechnet.</div>
      ${endMonthInput(item?.end_month)}`,
    onOpen: (root) => {
      if (!item) {
        let catTouched = false;
        $('[name=category]', root).addEventListener('change', () => { catTouched = true; });
        autoCategory(root, [$('[name=name]', root)], () => catTouched);
      }
      const EVERY = { 3: 'alle 3 Monate', 6: 'alle 6 Monate', 12: 'jedes Jahr' };
      const update = () => {
        const iv = Number($('[name=interval]', root).value);
        const isFix = $('[name=kind]:checked', root).value === 'fix';
        const box = $('[data-due-box]', root);
        box.hidden = !(isFix && iv > 1);
        const faellig = $('[name=due_mode]:checked', root).value === 'faellig';
        $$('[data-due-date]', root).forEach((el) => { el.hidden = !faellig; });
        $('[name=due_date]', root).required = !box.hidden && faellig;
        $('[data-due-every]', root).textContent = EVERY[iv] || '';
      };
      root.addEventListener('change', update);
      update();
    },
    onSave: (d) => item ? api('PUT', `/api/fixed/${item.id}`, d) : api('POST', '/api/fixed', d),
    onDelete: item && (() => api('DELETE', `/api/fixed/${item.id}`)),
  });
}

// Händler-Vorschläge: bekannte Plattformen + bisher genutzte, mit passender Kategorie
const SHOP_DEFAULTS = {
  'PayPal': 'Sonstiges', 'Vinted': 'Kleidung & Shopping', 'eBay': 'Sonstiges', 'Kleinanzeigen': 'Sonstiges',
  'Amazon': 'Sonstiges', 'Zalando': 'Kleidung & Shopping', 'Temu': 'Kleidung & Shopping', 'Shein': 'Kleidung & Shopping',
  'Lidl': 'Einkaufen & Lebensmittel', 'Aldi': 'Einkaufen & Lebensmittel', 'Rewe': 'Einkaufen & Lebensmittel',
  'Edeka': 'Einkaufen & Lebensmittel', 'Kaufland': 'Einkaufen & Lebensmittel', 'Netto': 'Einkaufen & Lebensmittel',
  'Penny': 'Einkaufen & Lebensmittel', 'dm': 'Drogerie & Haushalt', 'Rossmann': 'Drogerie & Haushalt',
  'Tankstelle': 'Auto & Verschleiß', 'Werkstatt': 'Auto & Verschleiß', 'Lieferando': 'Essen gehen & Lieferdienste',
  'Restaurant': 'Essen gehen & Lieferdienste', 'Apotheke': 'Gesundheit', 'Bargeld': 'Sonstiges',
};
let shopCache = null;
async function loadShops() {
  const used = await api('GET', '/api/shops').catch(() => []);
  const map = new Map(Object.entries(SHOP_DEFAULTS).map(([k, v]) => [k.toLowerCase(), { shop: k, category: v, count: 0 }]));
  for (const u of used) map.set(u.shop.toLowerCase(), u);
  shopCache = [...map.values()].sort((a, b) => b.count - a.count || a.shop.localeCompare(b.shop, 'de'));
  $('#shopList').innerHTML = shopCache.map((x) => `<option value="${esc(x.shop)}">`).join('');
}

function openEntryDialog(item = {}) {
  const isEdit = !!item.id;
  const kind = item.kind || 'mehr';
  const withPots = !isEdit && kind === 'mehr' && !!window.Cloud?.enabled;
  loadShops();
  openDialog({
    title: isEdit ? 'Eintrag bearbeiten' : (kind === 'mehr' ? 'Neue Ausgabe' : 'Einnahme / Erstattung'),
    html: `
      ${shareField(item, 'entries', item.shop || item.note || '')}
      ${isEdit ? '' : `<div class="scan-box">
        <div class="scan-row">
          <label class="btn scan-btn">📷 Kassenbon fotografieren<input type="file" accept="image/*" capture="environment" data-scan hidden></label>
          <label class="btn scan-btn alt">🖼️ Screenshot / PDF<input type="file" accept="image/*,application/pdf" data-scan hidden></label>
        </div>
        <div class="muted small" data-scan-status>Foto, Screenshot oder PDF-Rechnung: Betrag, Geschäft, Datum und Budget werden automatisch eingetragen – du prüfst und speicherst.</div>
      </div>`}
      ${withPots ? `<label data-paid-from hidden>Bezahlt aus
        <select name="paid_from"><option value="">👤 Meinem eigenen Geld</option></select></label>` : ''}
      <fieldset data-kind-box>
        <legend>Art</legend>
        <label class="radio"><input type="radio" name="kind" value="mehr" ${kind === 'mehr' ? 'checked' : ''}> Ausgabe</label>
        <label class="radio"><input type="radio" name="kind" value="weniger" ${kind === 'weniger' ? 'checked' : ''}> Einnahme / Erstattung (z. B. Verkauf, Rücksendung)</label>
      </fieldset>
      <div class="row2">
        ${amountInput(item.amount)}
        <label>Datum <input type="date" name="date" required value="${item.date || todayInMonth(state.month)}"></label>
      </div>
      <label>Wo? (Händler / Plattform) <input name="shop" list="shopList" maxlength="60" autocomplete="off" value="${esc(item.shop)}" placeholder="z. B. PayPal, Vinted, eBay, Lidl"></label>
      ${categorySelect(item.category || 'Sonstiges')}
      <label>Notiz <input name="note" maxlength="200" value="${esc(item.note)}" placeholder="z. B. Winterjacke, Reifenwechsel"></label>
      ${isEdit ? attWidget('entry', item.id, 'Belege / Kassenbon') : filePicker('Beleg / Kassenbon (optional)')}`,
    onOpen: (body) => {
      const shop = $('[name=shop]', body);
      const sel = $('[name=category]', body);
      let touched = isEdit;
      sel.addEventListener('change', () => { touched = true; sel.classList.remove('auto-filled'); });
      shop.addEventListener('input', () => {
        if (touched || !shopCache) return;
        const hit = shopCache.find((x) => x.shop.toLowerCase() === shop.value.trim().toLowerCase());
        if (hit?.category) sel.value = hit.category;
      });
      // Kategorie aus dem Text erkennen, z. B. Notiz „Auto heile machen“ -> Auto & Verschleiß
      autoCategory(body, [$('[name=note]', body), shop], () => touched);
      // gemeinsame Kassen laden; nach dem Scannen passende Kasse anhand der Kategorie wählen
      const paid = $('[name=paid_from]', body);
      if (paid) {
        let paidTouched = !!item.potId;
        const syncPaid = () => {
          const pot = !!paid.value;
          $('[data-kind-box]', body).hidden = pot;
          $('.att-pick .att-label', body)?.replaceChildren(pot ? 'Kassenbon (für euch beide sichtbar)' : 'Beleg / Kassenbon (optional)');
        };
        paid.addEventListener('change', () => { paidTouched = true; syncPaid(); });
        api('GET', `/api/pots?month=${state.month}`).then((k) => {
          const pots = k.pots.filter((p) => p.active);
          if (!pots.length || !body.isConnected) return;
          paid.insertAdjacentHTML('beforeend', pots.map((p) => `<option value="${p.id}">${esc(p.icon)} Kasse ${esc(p.name)} (noch ${fmt(p.available)})</option>`).join(''));
          $('[data-paid-from]', body).hidden = false;
          if (item.potId) paid.value = item.potId;
          syncPaid();
          const pickPot = (r) => {
            if (paidTouched || !r) return;
            const hit = bestPot(pots, r);
            if (hit) { paid.value = hit.id; paid.classList.add('auto-filled'); syncPaid(); }
          };
          body.addEventListener('scanned', (ev) => pickPot(ev.detail));
          pickPot(body.lastScan); // falls der Scan schon fertig war
        }).catch(() => {});
      }
      $$('[data-scan]', body).forEach((inp) => inp.addEventListener('change', (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (file) scanInto(body, file);
      }));
    },
    onSave: async (d) => {
      if (isEdit) return api('PUT', `/api/entries/${item.id}`, d);
      if (d.paid_from) {
        // Ausgabe aus der gemeinsamen Kasse (Kassenbon für den Haushalt sichtbar)
        const file = pendingFiles[0] ? await shrinkImage(pendingFiles[0]) : null;
        await Cloud.addPotEntry({ pot_id: d.paid_from, date: d.date, amount: d.amount, shop: d.shop, note: d.note }, file);
        pendingFiles = [];
        Cloud.learnPotWords(d.paid_from, [d.note, d.shop].filter(Boolean).join(' ')).catch(() => {}); // nächstes Mal landet das von selbst hier
        return;
      }
      const { id } = await api('POST', '/api/entries', d);
      await uploadPending('entry', id);
    },
    onDelete: isEdit && (() => api('DELETE', `/api/entries/${item.id}`)),
  });
}

// ---------- 🎤 Sprachassistent: Satz sagen oder tippen, die App versteht und ordnet zu, du bestätigst ----------
// Alles läuft auf dem Handy (public/receipt.js → parseCommand). Gesprochen wird über das 🎤 der Tastatur
// oder – wo der Browser es kann – über den Knopf „Jetzt sprechen“.
const CAT_ICON = { 'Auto & Verschleiß': '⛽', 'Einkaufen & Lebensmittel': '🛒', 'Freizeit': '🎉', 'Essen gehen & Lieferdienste': '🍽️',
  'Haus & Wohnen': '🏠', 'Kinder': '👶', 'Gesundheit': '💊', 'Geschenke': '🎁', 'Urlaub': '✈️' };
const VOICE_EXAMPLES = ['120 € bei Tanken', 'Füge bei Sparen 200 ein', 'Gestern 45,90 bei Rewe und 20 € Döner',
  'Lege ein Budget Urlaub mit 300 € im Monat an', 'Wie viel ist noch bei Tanken?', 'Habe 30 € für Vinted-Verkauf bekommen'];
function openVoiceDialog() {
  let pots = [];
  let cmds = [];
  const cloud = !!window.Cloud?.enabled;
  const who = state.viewing?.canEdit ? ` <span class="muted small">(bei ${esc(state.viewing.name)})</span>` : '';
  const catOptions = (sel) => state.meta.categories.map((c) => `<option value="own:${esc(c)}" ${sel === `own:${c}` ? 'selected' : ''}>👤 ${esc(c)}</option>`).join('');
  const whereSelect = (i, sel) => `<label>Wohin?<select name="v${i}_where">
      ${pots.length ? `<optgroup label="Gemeinsame Budgets (wird abgezogen)">${pots.map((p) => `<option value="pot:${p.id}" ${sel === `pot:${p.id}` ? 'selected' : ''}>${esc(p.icon)} ${esc(p.name)} (noch ${fmt(p.available)})</option>`).join('')}</optgroup>` : ''}
      <optgroup label="Mein eigenes Geld – Kategorie">${catOptions(sel)}</optgroup></select></label>`;
  const amountField = (i, c, label = 'Betrag (€)') => `<label>${label}<input name="v${i}_amount" inputmode="decimal" value="${c.amount != null ? (c.amount % 1 ? c.amount.toFixed(2) : String(c.amount)).replace('.', ',') : ''}" placeholder="Wie viel?" ${c.amount == null ? 'class="missing"' : ''}></label>`;
  const potFor = (c) => (cloud ? bestPot(pots, { text: c.target, shop: c.shop, category: c.category }, 2) : null);
  async function answer(c) {
    const pot = potFor(c);
    if (pot) return `${esc(pot.icon)} <strong>${esc(pot.name)}</strong>: noch <strong>${fmt(pot.available)}</strong> übrig – ausgegeben ${fmt(pot.spent)} von ${fmt(pot.amount + (pot.carryIn || 0))}.`;
    if (c.category && c.target) {
      const list = await api('GET', `/api/entries?month=${state.month}`);
      const spent = list.filter((e) => e.kind === 'mehr' && e.category === c.category).reduce((s, e) => s + e.amount, 0);
      return `Für <strong>${esc(c.category)}</strong> ${state.viewing ? `hat ${esc(state.viewing.name)}` : 'hast du'} im ${esc(monthLabel(state.month))} <strong>${fmt(spent)}</strong> ausgegeben.`;
    }
    const s = await api('GET', `/api/summary?month=${state.month}`);
    return `Im ${esc(monthLabel(state.month))} ${state.viewing ? `bleiben ${esc(state.viewing.name)}` : 'bleiben dir'} noch <strong>${fmt(s.available)}</strong>.`;
  }
  function card(c, i) {
    if (c.done) return `<div class="voice-card done">✅ Gespeichert: ${esc(c.text)}</div>`;
    const date = `<label>Datum<input type="date" name="v${i}_date" value="${c.date || todayInMonth(state.month)}"></label>`;
    const note = `<label>Notiz<input name="v${i}_note" maxlength="200" value="${esc(c.target)}"></label>`;
    if (c.type === 'ask') return `<div class="voice-card ask" data-ask="${i}">💬 <span class="muted">Einen Moment …</span></div>`;
    if (c.type === 'createPot') {
      if (!cloud) return `<div class="voice-card">⚠️ Gemeinsame Budgets gibt es nur in der Cloud-Version.</div>`;
      return `<div class="voice-card"><div class="voice-head">🆕 Neues gemeinsames Budget</div>
        <div class="row2"><label>Name<input name="v${i}_name" maxlength="40" value="${esc(c.target)}" placeholder="z. B. Urlaub"></label>
        ${amountField(i, c, 'Pro Monat (€)')}</div></div>`;
    }
    if (c.type === 'income') {
      return `<div class="voice-card"><div class="voice-head">💶 Einnahme / Erstattung${who}</div>
        <div class="row2">${amountField(i, c)}${date}</div>
        <label>Kategorie<select name="v${i}_where">${catOptions(`own:${c.category || 'Sonstiges'}`)}</select></label>${note}</div>`;
    }
    const pot = potFor(c);
    const sel = pot ? `pot:${pot.id}` : `own:${c.category || 'Sonstiges'}`;
    const guess = pot ? `🤖 Erkannt: Budget <strong>${esc(pot.icon)} ${esc(pot.name)}</strong> – wird dort abgezogen.`
      : c.category ? `🤖 Erkannt: <strong>${esc(c.category)}</strong> (eigenes Geld).` : '🤔 Nicht sicher, wohin – bitte auswählen.';
    return `<div class="voice-card"><div class="voice-head">💸 Ausgabe${who}</div>
      <div class="hint">${guess}</div>
      <div class="row2">${amountField(i, c)}${date}</div>${whereSelect(i, sel)}${note}</div>`;
  }
  function show(body) {
    const box = $('[data-voice-result]', body);
    const save = $('#dlgForm button[type=submit]');
    const todo = cmds.filter((c) => !c.done && c.type !== 'ask');
    save.hidden = !todo.length;
    save.textContent = todo.length > 1 ? `✅ Alle ${todo.length} eintragen` : '✅ Eintragen';
    if (!cmds.length) { box.innerHTML = ''; return; }
    box.innerHTML = `<div class="voice-understood">So habe ich es verstanden – bitte kurz prüfen:</div>` + cmds.map(card).join('');
    cmds.forEach((c, i) => {
      if (c.type !== 'ask') return;
      answer(c).then((html) => { const el = $(`[data-ask="${i}"]`, body); if (el) el.innerHTML = `💬 ${html}`; })
        .catch((err) => { const el = $(`[data-ask="${i}"]`, body); if (el) el.textContent = err.message; });
    });
  }
  openDialog({
    title: '🎤 Sprachassistent',
    saveText: '✅ Eintragen',
    html: `
      <label class="voice-say">Was soll ich eintragen?
        <textarea name="say" rows="2" maxlength="500" autocomplete="off" placeholder="z. B. „120 € bei Tanken“"></textarea></label>
      <div class="voice-actions">
        <button type="button" class="btn voice-mic" data-mic hidden>🎤 Jetzt sprechen</button>
        <span class="muted small" data-voice-tip>Tipp: Tippe auf das 🎤 auf deiner Tastatur und sprich einfach los.</span>
      </div>
      <div data-voice-result class="stack"></div>
      <details class="voice-help"><summary>Was kann ich sagen?</summary>
        <ul>${VOICE_EXAMPLES.map((x) => `<li><button type="button" class="linkish" data-example>${esc(x)}</button></li>`).join('')}</ul>
        <p class="muted small">Ich verstehe Beträge, „heute/gestern/am Montag/am 5.11.“, mehrere Dinge mit „und“, neue Budgets und Fragen.
        Die Zuordnung lerne ich mit – was du bestätigst, erkenne ich beim nächsten Mal von selbst.</p></details>`,
    onOpen: (body) => {
      const ta = $('[name=say]', body);
      let timer;
      const update = () => { cmds = [...cmds.filter((c) => c.done), ...HaushaltReceipt.parseCommand(ta.value)]; show(body); };
      ta.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(update, 300); });
      $$('[data-example]', body).forEach((b) => b.addEventListener('click', () => { ta.value = b.textContent; update(); }));
      if (cloud) api('GET', `/api/pots?month=${state.month}`).then((k) => { pots = k.pots.filter((p) => p.active); if (ta.value) show(body); }).catch(() => {});
      // Spracherkennung des Browsers (am Computer/Android meist vorhanden; am iPhone das 🎤 der Tastatur nutzen)
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      const mic = $('[data-mic]', body);
      if (SR) {
        mic.hidden = false;
        let rec = null;
        mic.addEventListener('click', () => {
          if (rec) { rec.stop(); return; }
          rec = new SR();
          rec.lang = 'de-DE'; rec.interimResults = true;
          const startText = ta.value ? `${ta.value} ` : '';
          rec.onresult = (ev) => { ta.value = startText + [...ev.results].map((r) => r[0].transcript).join(''); clearTimeout(timer); timer = setTimeout(update, 300); };
          rec.onerror = () => toast('Mikrofon nicht verfügbar – nutze das 🎤 auf der Tastatur.');
          rec.onend = () => { rec = null; mic.textContent = '🎤 Jetzt sprechen'; mic.classList.remove('listening'); update(); };
          mic.textContent = '⏹ Fertig'; mic.classList.add('listening');
          rec.start();
        });
      }
      $('#dlgForm button[type=submit]').hidden = true;
    },
    onSave: async (d) => {
      let saved = 0;
      for (const [i, c] of cmds.entries()) {
        if (c.done || c.type === 'ask') continue;
        if (c.type === 'createPot' && !cloud) continue;
        const amount = d[`v${i}_amount`];
        if (!parseAmount(amount)) { show($('#dlgBody')); throw new Error(`Bitte einen Betrag angeben („${c.text}“).`); }
        if (c.type === 'createPot') {
          const name = String(d[`v${i}_name`] || '').trim();
          if (!name) throw new Error('Bitte einen Namen für das neue Budget angeben.');
          const cat = HaushaltReceipt.classifyText(name);
          await api('POST', '/api/pots', { name, icon: CAT_ICON[cat] || '💰', amount, carryover: true, month: state.month,
            categories: cat ? [cat] : [], keywords: '' });
        } else {
          const where = d[`v${i}_where`] || 'own:Sonstiges';
          const base = { date: d[`v${i}_date`], amount, shop: c.shop, note: d[`v${i}_note`] || '' };
          if (where.startsWith('pot:')) {
            const potId = where.slice(4);
            await Cloud.addPotEntry({ ...base, pot_id: potId });
            Cloud.learnPotWords(potId, [base.note, base.shop].filter(Boolean).join(' ')).catch(() => {});
          } else {
            await api('POST', '/api/entries', { ...base, kind: c.type === 'income' ? 'weniger' : 'mehr', category: where.slice(4) });
          }
        }
        c.done = true; // bei einem Fehler weiter hinten wird das hier nicht doppelt gespeichert
        saved++;
      }
      return { toast: saved > 1 ? `${saved} Einträge gespeichert ✓` : 'Eingetragen ✓' };
    },
  });
  // Tastatur gleich öffnen (am iPhone nur direkt nach dem Tippen möglich)
  $('#dlgBody [name=say]').focus();
}

// ---------- Kassenbon scannen: Texterkennung direkt auf dem Handy (Tesseract), danach bestätigen ----------
let ocrWorker = null;
let ocrProgress = null; // Rückmeldung in Prozent an das gerade offene Formular
function loadScriptOnce(src) {
  loadScriptOnce.cache ||= {};
  return (loadScriptOnce.cache[src] ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src; el.onload = resolve;
    el.onerror = () => { delete loadScriptOnce.cache[src]; reject(new Error('Texterkennung konnte nicht geladen werden.')); };
    document.head.appendChild(el);
  }));
}
// wird einmal geladen und danach wiederverwendet (Sprachdaten speichert der Browser zwischen)
async function getOcrWorker() {
  await loadScriptOnce('vendor/tesseract/tesseract.min.js');
  if (!ocrWorker) {
    const base = new URL('vendor/tesseract/', location.href).href;
    ocrWorker = Tesseract.createWorker('deu', 1, {
      workerPath: base + 'worker.min.js', corePath: base, langPath: base, gzip: true,
      logger: (m) => { if (m.status === 'recognizing text' && ocrProgress) ocrProgress(Math.round(m.progress * 100)); },
    }).then(async (w) => {
      // Kassenbons: ein Textblock, Artikel und Betrag bleiben in einer Zeile (genauer als die automatische Seitenanalyse)
      try { await w.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1', user_defined_dpi: '300' }); } catch { /* ältere Version */ }
      return w;
    }).catch((err) => { ocrWorker = null; throw err; });
  }
  return ocrWorker;
}
// Foto für die Erkennung aufbereiten: passende Größe, Graustufen, mehr Kontrast (Thermobons sind oft blass)
// – nur eine Kopie für die Texterkennung, das Original bleibt unverändert
async function ocrImage(file) {
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const long = Math.max(bmp.width, bmp.height);
    const scale = long > 2400 ? 2400 / long : long < 1400 ? 1400 / long : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(bmp, 0, 0, c.width, c.height);
    const img = g.getImageData(0, 0, c.width, c.height);
    const d = img.data;
    const hist = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) {
      const y = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000 | 0;
      d[i] = y; hist[y]++;
    }
    // Schwarz- und Weißpunkt (2 % / 98 %) suchen und dazwischen strecken
    const n = c.width * c.height;
    let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.02) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.02) { hi = v; break; } }
    const span = Math.max(1, hi - lo);
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.max(0, Math.min(255, ((d[i] - lo) * 255) / span));
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    g.putImageData(img, 0, 0);
    return c;
  } catch { return file; }
}
// andere Beträge vom Bon zum Antippen anzeigen (falls die Erkennung die falsche Zeile genommen hat)
function showAmountChoices(root, r, amountName = 'amount') {
  root.querySelector('[data-amount-choices]')?.remove();
  const list = (r && r.candidates) || [];
  if (!list.length) return;
  const input = $(`[name=${amountName}]`, root);
  const box = document.createElement('div');
  box.className = 'amount-choices';
  box.dataset.amountChoices = '';
  box.innerHTML = `<span class="muted small">Falscher Betrag? Antippen:</span>${list.map((c) =>
    `<button type="button" class="chip" data-pick-amount="${c.amount}" title="${esc(c.line)}">${fmt(c.amount)}</button>`).join('')}`;
  box.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick-amount]');
    if (!b) return;
    const prev = input.value;
    input.value = Number(b.dataset.pickAmount).toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // der vorher erkannte Betrag wird selbst zur Auswahl
    if (prev) b.dataset.pickAmount = String(parseAmount(prev)), b.textContent = fmt(parseAmount(prev));
  });
  input.closest('label').after(box);
}
// PDF-Rechnung: Text direkt aus der Datei lesen (genauer als ein Foto); eingescannte PDFs: erste Seite als Bild erkennen
let pdfjsLib = null;
async function readPdf(file) {
  if (!pdfjsLib) {
    pdfjsLib = await import(new URL('vendor/pdfjs/pdf.min.mjs', location.href).href);
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
  }
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
  let text = '';
  for (let n = 1; n <= Math.min(doc.numPages, 3); n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    // Textstücke zu Zeilen zusammensetzen (gleiche Höhe = gleiche Zeile)
    let line = '', lastY = null;
    for (const it of content.items) {
      const y = Math.round(it.transform[5]);
      if (lastY !== null && Math.abs(y - lastY) > 2) { text += line.trim() + '\n'; line = ''; }
      line += (line && !line.endsWith(' ') ? ' ' : '') + it.str;
      lastY = y;
    }
    text += line.trim() + '\n';
  }
  if (text.replace(/\s/g, '').length >= 20) return { text };
  const page = await doc.getPage(1);
  const viewport = page.getViewport({ scale: 2 });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width; canvas.height = viewport.height;
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
  return { canvas };
}
// Schwarz-Weiß-Fassung (Schwelle nach Otsu) – hilft bei blassen Thermobons und Schatten
function binarized(src) {
  const c = document.createElement('canvas');
  c.width = src.width; c.height = src.height;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(src, 0, 0);
  const img = g.getImageData(0, 0, c.width, c.height);
  const d = img.data;
  const hist = new Array(256).fill(0);
  for (let i = 0; i < d.length; i += 4) hist[d[i]]++;
  const total = c.width * c.height;
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += v * hist[v];
  let sumB = 0, wB = 0, best = 0, thr = 128;
  for (let v = 0; v < 256; v++) {
    wB += hist[v]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += v * hist[v];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thr = v; }
  }
  for (let i = 0; i < d.length; i += 4) { const v = d[i] > thr ? 255 : 0; d[i] = d[i + 1] = d[i + 2] = v; }
  g.putImageData(img, 0, 0);
  return c;
}
// Genauigkeit vor Tempo: den Bon dreimal unterschiedlich lesen und abstimmen (dauert etwas länger)
async function readReceipt(file, onProgress) {
  try {
    let image = null;
    if (file.type === 'application/pdf') {
      const pdf = await readPdf(file);
      if (pdf.text) return HaushaltReceipt.mergeReadings([HaushaltReceipt.parseReceipt(pdf.text)]);
      image = pdf.canvas;
    }
    const worker = await getOcrWorker();
    const base = image || await ocrImage(file);
    const passes = base instanceof HTMLCanvasElement
      ? [{ img: base, psm: '6' }, { img: binarized(base), psm: '6' }, { img: base, psm: '4' }]
      : [{ img: base, psm: '6' }];
    const readings = [];
    for (const [i, pass] of passes.entries()) {
      ocrProgress = (p) => onProgress && onProgress(Math.round((i * 100 + p) / passes.length));
      try { await worker.setParameters({ tessedit_pageseg_mode: pass.psm, user_defined_dpi: '300' }); } catch { /* ältere Version */ }
      const { data } = await worker.recognize(pass.img);
      readings.push(HaushaltReceipt.parseReceipt(data.text));
    }
    try { await worker.setParameters({ tessedit_pageseg_mode: '6' }); } catch { /* egal */ }
    return HaushaltReceipt.mergeReadings(readings);
  } finally { ocrProgress = null; }
}
// Betrag unsicher (Lesungen uneinig): Feld orange markieren
function markUnsure(root, r) {
  const el = $('[name=amount]', root);
  if (!el) return;
  el.classList.toggle('check-me', r.amount != null && r.sure === false);
  el.addEventListener('input', () => el.classList.remove('check-me'), { once: true });
}
async function scanInto(root, file) {
  const status = $('[data-scan-status]', root);
  // Foto gleich als Beleg anhängen
  file.url = URL.createObjectURL(file);
  pendingFiles.push(file);
  $('.att-pick', root)?.redraw?.();
  status.className = 'small scan-status busy';
  status.textContent = file.type === 'application/pdf' ? 'Rechnung wird gelesen …' : 'Kassenbon wird gründlich gelesen (3 Durchgänge, ca. 10–20 Sekunden) …';
  let r;
  try {
    r = await readReceipt(file, (p) => { if (root.isConnected) status.textContent = `Kassenbon wird gelesen … ${p} %`; });
  } catch (err) {
    if (!root.isConnected) return;
    status.className = 'small scan-status warn';
    status.textContent = `⚠️ ${err.message || 'Texterkennung hat nicht geklappt.'} Bitte selbst eintragen – das Foto ist als Beleg angehängt.`;
    return;
  }
  if (!root.isConnected) return; // Formular wurde inzwischen geschlossen
  const mark = (el) => { el.classList.add('auto-filled'); el.addEventListener('input', () => el.classList.remove('auto-filled'), { once: true }); };
  const found = [];
  if (r.amount != null) {
    const el = $('[name=amount]', root);
    el.value = r.amount.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    mark(el); found.push('Betrag');
  }
  showAmountChoices(root, r);
  markUnsure(root, r);
  if (r.shop) { const el = $('[name=shop]', root); el.value = r.shop; mark(el); found.push('Geschäft'); }
  if (r.date) { const el = $('[name=date]', root); el.value = r.date; mark(el); found.push('Datum'); }
  if (r.category && $('[name=category]', root)) { const el = $('[name=category]', root); el.value = r.category; mark(el); }
  root.lastScan = r;
  root.dispatchEvent(new CustomEvent('scanned', { detail: r }));
  if (found.length) {
    status.className = 'small scan-status ok';
    status.textContent = `✅ Erkannt: ${found.join(', ')}. Bitte prüfen (farbig markiert) und auf „Speichern“ tippen.`
      + (r.amount != null && r.sure === false ? ' ⚠️ Beim Betrag waren sich die Durchgänge nicht einig – bitte genau prüfen.' : '');
  } else {
    status.className = 'small scan-status warn';
    status.textContent = '⚠️ Auf dem Foto konnte nichts sicher erkannt werden. Bitte selbst eintragen – das Foto ist als Beleg angehängt.';
  }
  if (r.amount == null) $('[name=amount]', root).focus();
}

// ---------- Schulden, Forderungen, Geburtstage ----------
const fmtDate = (iso) => iso ? new Date(iso + 'T00:00').toLocaleDateString('de-DE') : '';
const todayIso = () => todayInMonth(new Date().toISOString().slice(0, 7));
const GIFT_STATUS = { offen: 'noch offen', idee: 'Idee', gekauft: 'gekauft', verschenkt: 'verschenkt' };
const inDays = (n) => n === 0 ? 'heute' : n === 1 ? 'morgen' : `in ${n} Tagen`;

$('#listAdd').addEventListener('click', () => {
  if (state.list === 'geburtstag') openBirthdayDialog();
  else if (state.list === 'zekat') openZakatYearDialog();
  else if (state.list === 'vermoegen') openAssetDialog();
  else openDebtDialog({ direction: state.list });
});

const LIST_TEXT = {
  schuld: { title: 'Schulden & Forderungen', add: 'Schuld', hint: 'Oben, was du noch zurückzahlen musst – unten, was du noch zurückbekommst. Mit „± Eintragen“ erfasst du Teilzahlungen; der offene Betrag rechnet sich selbst.', empty: '' },
  forderung: { title: 'Bekomme ich zurück', add: 'Forderung', hint: 'Geld, das du verliehen hast oder das dir noch jemand schuldet. Mit „± Eintragen“ erfasst du Teil-Rückzahlungen oder wenn du noch mehr verliehen hast.', empty: 'Niemand schuldet dir etwas.' },
  vermoegen: { title: 'Mein Vermögen', add: 'Posten', hint: 'Nur zur Übersicht: Konten, Bargeld, Gold, Aktien & Co. Nichts davon wird von deinem verfügbaren Geld oder deinen Schulden abgezogen. Gold und Silber in Gramm – mit dem aktuellen Grammpreis rechnet die App den Wert aus.', empty: 'Noch nichts eingetragen. Tippe auf „＋ Neu“, z. B. für dein Tagesgeld oder deinen Goldschmuck.' },
  zekat: { title: 'Zekât', add: 'Jahr', hint: 'Pro Jahr: wie viel Zekât du geben musst, was du schon gegeben hast und was noch offen ist. Alle Zahlungen mit Belegen bleiben als Dokumentation über die Jahre erhalten.', empty: 'Noch kein Zekât-Jahr angelegt. Tippe auf „＋ Neu“.' },
  geburtstag: { title: 'Geburtstage & Geschenke', add: 'Geburtstag', hint: 'Sortiert nach dem nächsten Geburtstag. Tippe auf eine Person, um das Geschenk für dieses Jahr zu planen.', empty: 'Noch keine Geburtstage eingetragen.' },
};

async function renderLists() {
  const t = LIST_TEXT[state.list];
  $('#listAdd').hidden = false;
  $('#listTitle').textContent = t.title;
  $('#listHint').textContent = t.hint;
  $('#listEmpty').textContent = t.empty;
  if (state.list === 'geburtstag') return renderBirthdays();
  if (state.list === 'zekat') return renderZakat();
  if (state.list === 'vermoegen') return renderAssets();

  const all = await api('GET', '/api/debts');
  // erledigte (ganz bezahlte) ausblenden – nur auf Wunsch unten anzeigen
  const doneList = all.filter((d) => d.done);
  const byDir = (dir) => all.filter((d) => d.direction === dir && (!d.done || state.showDoneDebts));
  const schulden = byDir('schuld'), forderungen = byDir('forderung');
  const openOf = (list) => list.filter((d) => !d.foreign).reduce((s, d) => s + Math.max(0, d.remaining), 0);
  const owe = openOf(schulden), get = openOf(forderungen);
  $('#listAdd').hidden = true; // eigene ＋-Knöpfe pro Abschnitt
  $('#listSummary').innerHTML = all.length ? `<div class="summary-row">
      <div><small>Ich schulde noch</small><strong class="neg">${fmt(owe)}</strong></div>
      <div><small>Bekomme ich noch</small><strong class="pos">${fmt(get)}</strong></div>
    </div>` : '';
  $('#listEmpty').hidden = true;
  const row = (d) => {
    const isDebt = d.direction === 'schuld';
    const meta = [
      d.auto_pay && d.monthly_rate > 0 && !d.done ? `🔁 ${fmt(d.monthly_rate)} jeden Monat automatisch${d.autoEnd ? ` bis ${fmtMonth(d.autoEnd)}` : ''}${d.autoMonths ? ` · schon ${d.autoMonths}× (${fmt(d.autoPaid)})` : ' · startet ' + fmtDate(d.start_date)}` : '',
      !d.auto_pay && d.monthly_rate > 0 && !d.done ? `Rate ${fmt(d.monthly_rate)}/Monat${d.monthsLeft ? ` · noch ca. ${d.monthsLeft} Monat${d.monthsLeft === 1 ? '' : 'e'}` : ''}` : '',
      d.due_date && !d.done ? `fällig ${fmtDate(d.due_date)}` : '',
      d.in_budget && !d.done ? 'zählt bei Fixkosten' : '',
    ].filter(Boolean).join(' · ');
    return `<li data-id="${d.id}" class="${d.shared ? 'shared' : ''}">
      <div class="grow">
        <div class="title">${esc(d.person)}${d.title ? ` <span class="muted">– ${esc(d.title)}</span>` : ''}${shareBadge(d, 'debts', d.person)}</div>
        <div class="meta">${d.done ? 'erledigt ✓' : `noch <strong class="num ${isDebt ? 'neg' : 'pos'}">${fmt(d.remaining)}</strong> ${isDebt ? 'zu zahlen' : 'zu bekommen'}`}</div>
        ${meta ? `<div class="meta">${meta}</div>` : ''}
        ${d.filesTotal ? `<div class="meta clip">📎 ${d.filesTotal} Beleg${d.filesTotal === 1 ? '' : 'e'}</div>` : ''}
      </div>
      <div class="row-actions">
        ${d.done ? '<span class="pill done">erledigt ✓</span>' : ''}
        <button type="button" class="btn small" data-pay="${d.id}">± Eintragen</button>
      </div>
      ${delBtn(`/api/debts/${d.id}`, d.person + (d.title ? ' – ' + d.title : ''), d.shared ? 'Gemeinsamer Eintrag – er wird für alle im Haushalt gelöscht, mit allen Teilzahlungen und Belegen.' : 'Alle Teilzahlungen und Belege dazu werden auch gelöscht.')}
    </li>`;
  };
  const section = (dir, list, title, open, empty) => `
    <li class="list-section"><div class="grow"><div class="section-title">${title}</div>
      <div class="meta">${list.length ? `noch offen <strong class="num ${dir === 'schuld' ? 'neg' : 'pos'}">${fmt(open)}</strong>` : empty}</div></div>
      <button type="button" class="btn small" data-new-debt="${dir}">＋ ${dir === 'schuld' ? 'Schuld' : 'Forderung'}</button></li>
    ${list.map(row).join('')}`;
  $('#listBody').innerHTML = section('schuld', schulden, '📉 Ich schulde', owe, 'Keine offenen Schulden. 🎉')
    + section('forderung', forderungen, '📈 Bekomme ich zurück', get, 'Niemand schuldet dir etwas.')
    + (doneList.length ? `<li class="list-section"><button type="button" class="linkish" data-toggle-done>${state.showDoneDebts
      ? '✓ Erledigte wieder ausblenden' : `✓ ${doneList.length} erledigte anzeigen`}</button></li>` : '');
  $('#listBody [data-toggle-done]')?.addEventListener('click', () => { state.showDoneDebts = !state.showDoneDebts; renderLists(); });
  $$('#listBody [data-new-debt]').forEach((b) => b.addEventListener('click', () => openDebtDialog({ direction: b.dataset.newDebt })));
  $$('#listBody li[data-id]').forEach((li) => li.addEventListener('click', (e) => {
    const d = all.find((x) => x.id === Number(li.dataset.id));
    if (e.target.closest('[data-pay]')) openPaymentDialog(d); else openDebtDialog(d);
  }));
}

function openDebtDialog(item) {
  const isEdit = !!item.id;
  const isDebt = item.direction !== 'forderung';
  const v = (k) => item[k] ?? '';
  const base = debtBase(item);
  openDialog({
    title: isEdit ? (isDebt ? 'Schuld bearbeiten' : 'Forderung bearbeiten') : (isDebt ? 'Neue Schuld' : 'Neue Forderung'),
    html: `
      <input type="hidden" name="direction" value="${isDebt ? 'schuld' : 'forderung'}">
      ${shareField(item, 'debts', item.person)}
      <label>${isDebt ? 'Bei wem? (Bank, Person …)' : 'Wer schuldet dir Geld?'}
        <input name="person" required maxlength="120" value="${esc(v('person'))}" placeholder="${isDebt ? 'z. B. Sparkasse, Bruder' : 'z. B. Mehmet'}"></label>
      <label>Wofür? <input name="title" maxlength="120" value="${esc(v('title'))}" placeholder="${isDebt ? 'z. B. Autokredit, Handy-Raten' : 'z. B. für Umzug geliehen'}"></label>
      <div class="row2">
        ${amountInput(item.amount, isEdit ? 'Ursprünglicher Betrag (€)' : 'Betrag (€)')}
        <label>Rate / Monat (€) <input name="monthly_rate" inputmode="decimal" value="${item.monthly_rate ? String(item.monthly_rate).replace('.', ',') : ''}" placeholder="optional"></label>
      </div>
      <div class="row2">
        <label>Seit / ab wann <input type="date" name="start_date" value="${esc(v('start_date'))}"></label>
        <label>${isDebt ? 'Zurückzahlen bis' : 'Zurück bis'} <input type="date" name="due_date" value="${esc(v('due_date'))}"></label>
      </div>
      <button type="button" class="btn small" data-calc-rate>🧮 Rate ausrechnen (Betrag bis zum Datum verteilen)</button>
      <label class="check" data-private-only><input type="checkbox" name="auto_pay" ${item.auto_pay ? 'checked' : ''}> 🔁 Rate jeden Monat automatisch abziehen</label>
      <div class="hint" data-private-only>${isDebt
        ? 'Ab „Seit / ab wann“ wird die Rate jeden Monat von der Schuld abgezogen und zählt bei deinen Fixkosten – bis „Zurückzahlen bis“ oder bis alles bezahlt ist. Sonderzahlungen trägst du mit „± Eintragen“ ein.'
        : 'Ab „Seit / ab wann“ wird die Rate jeden Monat als zurückbekommen gezählt (als Einnahme) – bis „Zurück bis“ oder bis alles zurück ist.'}</div>
      <div class="hint" data-shared-only hidden>👥 Bei gemeinsamen Einträgen wird nichts automatisch abgezogen – wer bezahlt, trägt es mit „± Eintragen“ ein (auf Wunsch auch in seinem eigenen Monat).</div>
      ${isDebt ? `<label class="check" data-in-budget><input type="checkbox" name="in_budget" ${item.in_budget ? 'checked' : ''}> Monatliche Rate bei Fixkosten mitrechnen (ohne automatisch abzuziehen)</label>
      <div class="hint" data-in-budget>Nur anhaken, wenn du die Rate nicht schon unter „Kosten → Fixkosten“ eingetragen hast.</div>` : ''}
      <label>Notiz <input name="note" maxlength="300" value="${esc(v('note'))}"></label>
      ${!isEdit ? `<label class="check"><input type="checkbox" name="book">
        ${isDebt ? 'Ich habe das Geld bekommen – als Einnahme buchen' : 'Das Geld ist von mir weggegangen – als Ausgabe buchen'}</label>
        <div class="hint">${isDebt ? 'Z. B. Bargeld vom Bruder. Nicht anhaken bei Krediten, die direkt an den Händler gingen (Auto, Handy).' : 'Dann siehst du in deiner Monatsrechnung, dass das Geld gerade fehlt – kommt es zurück, wird es wieder gutgeschrieben.'}</div>` : ''}
      ${isEdit ? attWidget(attType(item, 'debt'), item.id, isDebt ? 'Belege zur Schuld (z. B. Vertrag)' : 'Belege (z. B. Schuldschein)') : filePicker('Belege (optional, z. B. Vertrag)')}
      ${isEdit && item.payments.length ? `<div class="subhead">Verlauf · jetzt offen ${fmt(item.remaining)}</div>
        <ul class="history">
          <li><span>${item.start_date ? fmtDate(item.start_date) + ' · ' : ''}Anfangsbetrag</span><span class="num">${fmt(item.amount)}</span></li>
          ${item.payments.slice().reverse().map((p) => `<li>
          <span>${fmtDate(p.date)} · ${p.type === 'erhoehung' ? (isDebt ? 'mehr geliehen' : 'mehr verliehen') : (isDebt ? 'zurückgezahlt' : 'zurückbekommen')}${p.note ? ' · ' + esc(p.note) : ''}${p.entry_id ? ' · <span class="muted">gebucht</span>' : ''}</span>
          <span class="num ${p.type === 'erhoehung' ? '' : 'pos'}">${p.type === 'erhoehung' ? '+' : '−'}${fmt(p.amount)} <button type="button" class="x-btn" data-del-payment="${p.id}" aria-label="Eintrag löschen">×</button></span>
          ${attWidget(attType(item, 'debt_payment'), p.id, '', true)}
        </li>`).join('')}</ul>` : ''}`,
    onOpen: (body) => {
      // „automatisch abziehen“ ersetzt „bei Fixkosten mitrechnen“
      const syncAuto = () => {
        const shared = $('[name=shared]', body)?.checked ?? !!item.shared;
        const auto = $('[name=auto_pay]', body).checked && !shared;
        $$('[data-private-only]', body).forEach((el) => { el.hidden = shared; });
        $$('[data-shared-only]', body).forEach((el) => { el.hidden = !shared; });
        $$('[data-in-budget]', body).forEach((el) => { el.hidden = auto || shared; });
      };
      $('[name=auto_pay]', body).addEventListener('change', syncAuto);
      $('[name=shared]', body)?.addEventListener('change', syncAuto);
      syncAuto();
      body.addEventListener('click', async (e) => {
        if (e.target.closest('[data-calc-rate]')) {
          const due = $('[name=due_date]', body).value;
          if (!due) { toast('Bitte zuerst „bis“-Datum eintragen.'); return; }
          const from = $('[name=start_date]', body).value || todayIso();
          const months = (Number(due.slice(0, 4)) * 12 + Number(due.slice(5, 7))) - (Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7))) + 1;
          const base = isEdit ? Math.max(0, item.total - item.paid) : parseAmount($('[name=amount]', body).value);
          if (!base || months < 1) { toast('Bitte Betrag und gültige Daten eintragen.'); return; }
          const rate = Math.ceil((base / months) * 100) / 100;
          $('[name=monthly_rate]', body).value = rate.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
          toast(`${fmt(base)} in ${months} Monat${months === 1 ? '' : 'en'} = ${fmt(rate)} pro Monat`);
          return;
        }
        const btn = e.target.closest('[data-del-payment]');
        if (!btn || !confirm('Diesen Eintrag löschen?')) return;
        await api('DELETE', `${base}/payments/${btn.dataset.delPayment}`);
        btn.closest('li').remove();
        render();
      });
    },
    onSave: async (d) => {
      if (isEdit) return api('PUT', `${base}/debts/${item.id}`, d).then(() => shareToast(item, d));
      const { id } = await api('POST', `${base}/debts`, d);
      await uploadPending('debt', id);
      return shareToast(item, d);
    },
    onDelete: isEdit && (() => api('DELETE', `${base}/debts/${item.id}`)),
  });
}

// choices: Liste offener Schulden/Forderungen – dann kann man oben auswählen, wofür die Zahlung ist
function openPaymentDialog(debt, choices = null) {
  const isDebt = debt.direction === 'schuld';
  const suggest = debt.monthly_rate > 0 && debt.remaining > 0 && !debt.auto_pay ? Math.min(debt.monthly_rate, debt.remaining) : null;
  const L = isDebt
    ? { zahlung: 'Ich habe zurückgezahlt', zahlungHint: 'Schuld wird kleiner', erhoehung: 'Ich habe mir mehr geliehen', erhoehungHint: 'Schuld wird größer',
        bookZ: 'Als Ausgabe in diesem Monat buchen', bookE: 'Als Einnahme buchen (ich habe das Geld bekommen)' }
    : { zahlung: 'Ich habe Geld zurückbekommen', zahlungHint: 'Forderung wird kleiner', erhoehung: 'Ich habe weiteres Geld verliehen', erhoehungHint: 'Forderung wird größer',
        bookZ: 'Als Einnahme in diesem Monat buchen', bookE: 'Als Ausgabe buchen (das Geld ist weg)' };
  openDialog({
    title: choices ? 'Zahlung eintragen' : `${debt.person}${debt.title ? ' – ' + debt.title : ''}`,
    html: `
      ${reasonField(debt)}
      ${choices ? `<label>Wofür? <select name="debt_pick">${['schuld', 'forderung'].map((dir) => {
        const list = choices.filter((c) => c.direction === dir);
        return list.length ? `<optgroup label="${dir === 'schuld' ? 'Schulden' : 'Bekomme ich zurück'}">${list.map((c) => `<option value="${debtKey(c)}" ${debtKey(c) === debtKey(debt) ? 'selected' : ''}>${c.shared ? '👥 ' : ''}${esc(c.person)}${c.title ? ' – ' + esc(c.title) : ''} (offen ${fmt(c.remaining)})</option>`).join('')}</optgroup>` : '';
      }).join('')}</select></label>` : ''}
      <p class="muted small" style="margin:0">Aktuell offen: <strong>${fmt(debt.remaining)}</strong>${debt.shared ? ' · 👥 gemeinsam – gilt für alle im Haushalt, dein Name wird dazugeschrieben' : ''}</p>
      <fieldset>
        <legend>Was ist passiert?</legend>
        <label class="radio"><input type="radio" name="type" value="zahlung" checked> ${L.zahlung} <span class="muted small">(${L.zahlungHint})</span></label>
        <label class="radio"><input type="radio" name="type" value="erhoehung"> ${L.erhoehung} <span class="muted small">(${L.erhoehungHint})</span></label>
      </fieldset>
      <div class="row2">
        ${amountInput(suggest)}
        <label>Datum <input type="date" name="date" required value="${todayIso()}"></label>
      </div>
      <label>Notiz <input name="note" maxlength="200" placeholder="optional, z. B. bar gegeben"></label>
      <label class="check"><input type="checkbox" name="book" ${isDebt && debt.in_budget ? '' : 'checked'}> <span id="bookLabel">${L.bookZ}</span></label>
      <div class="hint" id="bookHint">${isDebt ? (debt.in_budget ? 'Die Rate zählt schon bei den Fixkosten – nur für Sonderzahlungen anhaken.' : 'Nicht anhaken, wenn diese Rate schon in deinen Fixkosten steckt.') : ''}</div>
      <div class="hint" id="newTotal"></div>
      ${filePicker('Beleg / Quittung (optional)')}`,
    onOpen: (body) => {
      // andere Schuld/Forderung gewählt: Formular für diese neu öffnen (Betrag und Datum bleiben)
      $('[name=debt_pick]', body)?.addEventListener('change', (e) => {
        const next = choices.find((c) => debtKey(c) === e.target.value);
        const keep = { amount: $('[name=amount]', body).value, date: $('[name=date]', body).value };
        dlg.close();
        openPaymentDialog(next, choices);
        if (keep.amount) $('#dlgBody [name=amount]').value = keep.amount;
        $('#dlgBody [name=date]').value = keep.date;
        $('#dlgBody [name=amount]').dispatchEvent(new Event('input', { bubbles: true }));
      });
      const update = () => {
        const type = $('[name=type]:checked', body).value;
        const amt = parseAmount($('[name=amount]', body).value);
        $('#bookLabel', body).textContent = type === 'erhoehung' ? L.bookE : L.bookZ;
        $('#bookHint', body).hidden = type === 'erhoehung';
        const after = type === 'erhoehung' ? debt.remaining + amt : debt.remaining - amt;
        $('#newTotal', body).innerHTML = amt ? `Danach offen: <strong>${fmt(Math.max(0, after))}</strong>${after < 0 ? ` (${fmt(-after)} zu viel)` : ''}` : '';
      };
      body.addEventListener('change', update);
      body.addEventListener('input', update);
      update();
    },
    onSave: async (d) => {
      const { id } = await api('POST', `${debtBase(debt)}/debts/${debt.id}/payments`, d);
      await uploadPending(attType(debt, 'debt_payment'), id);
      if (debt.shared) return { toast: '👥 Eingetragen – die anderen sehen es jetzt' };
    },
  });
}

async function renderBirthdays() {
  const list = await api('GET', '/api/birthdays');
  const thisYear = list.filter((b) => b.gift);
  const budget = thisYear.filter((b) => !b.foreign).reduce((s, b) => s + (b.gift.price || b.gift.budget || 0), 0);
  const stillOpen = thisYear.filter((b) => !b.foreign && b.gift.paid > 0).reduce((s, b) => s + b.gift.open, 0);
  const soon = list.filter((b) => b.daysUntil <= 30).length;
  $('#listSummary').innerHTML = list.length ? `<div class="summary-row">
      <div><small>Nächste 30 Tage</small><strong>${soon} Geburtstag${soon === 1 ? '' : 'e'}</strong></div>
      <div><small>Geplante Geschenke</small><strong>${fmt(budget)}</strong></div>
      ${stillOpen ? `<div><small>Noch zu bezahlen</small><strong class="neg">${fmt(stillOpen)}</strong></div>` : ''}
    </div>` : '';
  $('#listEmpty').hidden = list.length > 0;
  $('#listBody').innerHTML = list.map((b) => {
    const d = new Date(b.nextDate + 'T00:00');
    const g = b.gift;
    const giftText = g && g.idea ? esc(g.idea) : g && g.cost ? 'Geschenk' : 'Noch kein Geschenk geplant';
    const money = g ? (g.price ? fmt(g.price) : g.budget ? `Budget ${fmt(g.budget)}` : '') : '';
    const paidLine = g && g.paid > 0 ? `<div class="meta">💶 bezahlt <strong class="num">${fmt(g.paid)}</strong>${g.cost ? ` von ${fmt(g.cost)} · offen <strong class="num ${g.open > 0 ? 'neg' : 'pos'}">${fmt(g.open)}</strong>` : ''}</div>
        ${g.cost ? `<div class="progress"><i style="width:${Math.min(100, (g.paid / g.cost) * 100)}%"></i></div>` : ''}` : '';
    return `<li data-id="${b.id}" class="${b.shared ? 'shared' : ''}">
      <div class="date-badge ${b.daysUntil <= 14 ? 'soon' : ''}"><b>${d.getDate()}</b><small>${d.toLocaleDateString('de-DE', { month: 'short' })}</small></div>
      <div class="grow">
        <div class="title">${esc(b.name)} <span class="pill ${g?.status || 'offen'}">${GIFT_STATUS[g?.status || 'offen']}</span>${shareBadge(b, 'birthdays', b.name)}</div>
        <div class="meta">${b.turns ? `wird ${b.turns} · ` : ''}${inDays(b.daysUntil)}</div>
        <div class="meta">🎁 ${giftText}${money ? ' · ' + money : ''}</div>
        ${paidLine}
        <button type="button" class="btn small gift-pay-btn" data-gift-pay="${b.id}">＋ Zahlung${g && g.paid > 0 ? '' : ' / Anzahlung'}</button>
      </div>
      ${delBtn(`/api/birthdays/${b.id}`, b.name, 'Die geplanten Geschenke werden auch gelöscht.')}
    </li>`;
  }).join('');
  $$('#listBody li[data-id]').forEach((li) => li.addEventListener('click', (e) => {
    const b = list.find((x) => x.id === Number(li.dataset.id));
    if (e.target.closest('[data-gift-pay]')) openGiftPaymentDialog(b); else openBirthdayDialog(b);
  }));
}

// Teilzahlung für ein Geschenk: z. B. kostet 1.500 €, heute 200 € angezahlt
function openGiftPaymentDialog(b) {
  const g = b.gift || { year: b.nextYear, cost: 0, paid: 0, open: 0, price: 0, budget: 0, idea: '', status: 'offen' };
  openDialog({
    title: `🎁 Zahlung für ${b.name}`,
    html: `
      ${reasonField(b)}
      <p class="muted small" style="margin:0">${g.idea ? `${esc(g.idea)} · ` : ''}${g.cost ? `kostet ${fmt(g.cost)} · schon bezahlt ${fmt(g.paid)} · offen <strong>${fmt(g.open)}</strong>` : `schon bezahlt ${fmt(g.paid)}`}</p>
      ${g.price ? '' : `<label>Was kostet das Geschenk insgesamt? (€) <input name="price" inputmode="decimal" value="${g.budget ? String(g.budget).replace('.', ',') : ''}" placeholder="z. B. 1.500"></label>`}
      <div class="row2">
        ${amountInput(null, 'Jetzt bezahlt (€)')}
        <label>Datum <input type="date" name="date" required value="${todayIso()}"></label>
      </div>
      <label>Notiz <input name="note" maxlength="200" placeholder="optional, z. B. Anzahlung, 2. Rate"></label>
      <label class="check"><input type="checkbox" name="book" checked> Als Ausgabe (Geschenke) in diesem Monat buchen</label>
      <div class="hint" data-gift-after></div>`,
    onOpen: (body) => {
      const upd = () => {
        const cost = g.price || parseAmount($('[name=price]', body)?.value) || g.cost;
        const amt = parseAmount($('[name=amount]', body).value);
        $('[data-gift-after]', body).innerHTML = amt && cost ? `Danach offen: <strong>${fmt(Math.max(0, cost - g.paid - amt))}</strong>` : '';
      };
      body.addEventListener('input', upd);
      upd();
    },
    onSave: async (d) => {
      // Gesamtpreis gleich mit speichern, falls er noch fehlte
      if (!g.price && parseAmount(d.price)) {
        await api('PUT', `/api/birthdays/${b.id}/gift`, { year: g.year, idea: g.idea, budget: g.budget || '', price: d.price, status: g.status, reason: d.reason });
      }
      await api('POST', `/api/birthdays/${b.id}/gift/payments`, { year: g.year, amount: d.amount, date: d.date, note: d.note, book: d.book, reason: d.reason });
      return { toast: `🎁 ${fmt(parseAmount(d.amount))} eingetragen` };
    },
  });
}

function openBirthdayDialog(item) {
  const isEdit = !!item;
  const g = item?.gift || {};
  const giftYear = item?.nextYear ?? new Date().getFullYear();
  const monthOpts = Array.from({ length: 12 }, (_, i) =>
    `<option value="${i + 1}" ${item?.month === i + 1 ? 'selected' : ''}>${new Date(2000, i, 1).toLocaleDateString('de-DE', { month: 'long' })}</option>`).join('');
  const past = (item?.gifts || []).filter((x) => x.year !== giftYear);
  openDialog({
    title: isEdit ? item.name : 'Geburtstag hinzufügen',
    html: `
      ${shareField(item, 'birthdays', item?.name)}
      <label>Name <input name="name" required maxlength="120" value="${esc(item?.name)}" placeholder="z. B. Mama, Emre"></label>
      <div class="row3">
        <label>Tag <input name="day" inputmode="numeric" required value="${item?.day ?? ''}" placeholder="TT"></label>
        <label>Monat <select name="month" required>${monthOpts}</select></label>
        <label>Geburtsjahr <input name="year" inputmode="numeric" value="${item?.year ?? ''}" placeholder="optional"></label>
      </div>
      <div class="subhead">Geschenk ${isEdit ? giftYear : '(nächster Geburtstag)'}</div>
      <label>Geschenkidee <input name="idea" maxlength="200" value="${esc(g.idea)}" placeholder="z. B. Parfum, Gutschein"></label>
      <div class="row2">
        <label>Budget (€) <input name="budget" inputmode="decimal" value="${g.budget ? String(g.budget).replace('.', ',') : ''}"></label>
        <label>Kostet insgesamt (€) <input name="price" inputmode="decimal" value="${g.price ? String(g.price).replace('.', ',') : ''}"></label>
      </div>
      <label>Status <select name="status">${Object.entries(GIFT_STATUS).map(([k, l]) =>
        `<option value="${k}" ${(g.status || 'offen') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      ${g.entry_id ? '<div class="hint">✓ Bereits als Ausgabe gebucht – Preisänderungen werden übernommen.</div>'
        : g.paid > 0 ? '' : '<label class="check"><input type="checkbox" name="book" checked> Wenn gekauft: Preis als Ausgabe (Geschenke) buchen</label>'}
      ${isEdit ? `<div class="subhead">Bezahlt ${g.paid ? `${fmt(g.paid)}${g.cost ? ` von ${fmt(g.cost)} · offen ${fmt(g.open)}` : ''}` : '– noch nichts'}</div>
        ${(g.payments || []).length ? `<ul class="history">${g.payments.map((p) => `<li><span>${fmtDate(p.date)}${p.note ? ' · ' + esc(p.note) : ''}${p.entry_id ? ' · <span class="muted">gebucht</span>' : ''}</span>
          <span class="num">${fmt(p.amount)} <button type="button" class="x-btn" data-del-gift-payment="${p.id}" aria-label="Zahlung löschen">×</button></span></li>`).join('')}</ul>` : ''}
        <button type="button" class="btn small" data-add-gift-payment>＋ Zahlung eintragen</button>` : ''}
      <label>Notiz <input name="note" maxlength="300" value="${esc(item?.note)}" placeholder="z. B. Kleidergröße, Hobbys"></label>
      ${past.length ? `<div class="subhead">Frühere Geschenke</div><ul class="history">${past.map((x) =>
        `<li><span>${x.year}: ${esc(x.idea || '–')}</span><span class="num">${x.price ? fmt(x.price) : ''}</span></li>`).join('')}</ul>` : ''}`,
    onOpen: (body) => {
      body.addEventListener('click', async (e) => {
        if (e.target.closest('[data-add-gift-payment]')) { dlg.close(); openGiftPaymentDialog(item); return; }
        const del = e.target.closest('[data-del-gift-payment]');
        if (!del || !confirm('Diese Zahlung löschen?')) return;
        try {
          await api('DELETE', `/api/gift-payments/${del.dataset.delGiftPayment}`, { reason: $('[name=reason]', body)?.value || undefined });
          del.closest('li').remove();
          render();
        } catch (err) { toast(err.message); }
      });
    },
    onSave: async (d) => {
      let id = item?.id;
      if (isEdit) await api('PUT', `/api/birthdays/${id}`, d);
      else id = (await api('POST', '/api/birthdays', d)).id;
      const hasGift = d.idea || d.budget || d.price || d.status !== 'offen' || item?.gift;
      if (hasGift) {
        let year = giftYear;
        if (!isEdit) {
          // nächstes Vorkommen des Geburtstags bestimmen
          const now = new Date(); const t = new Date(now.getFullYear(), now.getMonth(), now.getDate());
          year = new Date(now.getFullYear(), Number(d.month) - 1, Number(d.day)) < t ? now.getFullYear() + 1 : now.getFullYear();
        }
        await api('PUT', `/api/birthdays/${id}/gift`, { ...d, year });
      }
    },
    onDelete: isEdit && (() => api('DELETE', `/api/birthdays/${item.id}`)),
  });
}

// ---------- Zekât ----------
const ZAKAT_KIND = { zekat: 'Zekât', fitre: 'Fitre', sadaka: 'Sadaka' };
let zakatCache = null;

async function renderZakat() {
  const z = await api('GET', '/api/zakat');
  zakatCache = z;
  const t = z.totals;
  const belege = z.years.reduce((s, y) => s + y.payments.reduce((n, p) => n + p.files, 0), 0);
  $('#listSummary').innerHTML = z.years.length ? `<div class="summary-row">
      <div><small>Noch zu geben</small><strong class="${t.open > 0 ? 'neg' : 'pos'}">${fmt(t.open)}</strong></div>
      <div><small>Zekât gegeben (alle Jahre)</small><strong>${fmt(t.paid)}</strong></div>
      ${t.fitre || t.sadaka ? `<div><small>Fitre / Sadaka</small><strong>${fmt(t.fitre + t.sadaka)}</strong></div>` : ''}
    </div>
    <div class="doc-row">
      <span class="muted small">📁 Dokumentation: ${z.years.length} Jahr${z.years.length === 1 ? '' : 'e'}, ${z.years.reduce((s, y) => s + y.payments.length, 0)} Zahlungen, ${belege} Beleg${belege === 1 ? '' : 'e'}</span>
      <button type="button" class="btn small" id="zakatReport">📄 Nachweis drucken / PDF</button>
    </div>` : '';
  $('#listEmpty').hidden = z.years.length > 0;
  $('#listBody').innerHTML = z.years.map((y) => {
    const pct = y.due > 0 ? Math.min(100, (y.paid / y.due) * 100) : 0;
    const extra = [y.fitre ? `Fitre ${fmt(y.fitre)}` : '', y.sadaka ? `Sadaka ${fmt(y.sadaka)}` : ''].filter(Boolean).join(' · ');
    const files = y.payments.reduce((n, p) => n + p.files, 0);
    return `<li data-id="${y.id}" class="${y.shared ? 'shared' : ''}">
      <div class="date-badge year"><b>${esc(y.label)}</b></div>
      <div class="grow">
        <div class="title">Zekât ${esc(y.label)}${shareBadge(y, 'zakat/years', 'Zekât ' + y.label)}</div>
        <div class="meta">${y.due > 0 ? `gegeben <strong class="num">${fmt(y.paid)}</strong> von ${fmt(y.due)}` : `gegeben ${fmt(y.paid)} · Betrag noch nicht festgelegt`}</div>
        <div class="meta">${y.done ? 'vollständig gegeben' : y.due > 0 ? `noch offen <strong class="num neg">${fmt(y.remaining)}</strong>` : ''}${y.due_date && !y.done ? ` · bis ${fmtDate(y.due_date)}` : ''}</div>
        ${extra || files ? `<div class="meta">${extra}${extra && files ? ' · ' : ''}${files ? `📎 ${files} Beleg${files === 1 ? '' : 'e'}` : ''}</div>` : ''}
        ${y.due > 0 ? `<div class="progress"><i style="width:${pct}%"></i></div>` : ''}
      </div>
      <div class="row-actions">
        ${y.done ? '<span class="pill done">erledigt ✓</span>' : ''}
        <button type="button" class="btn small" data-zpay="${y.id}">＋ Zahlung</button>
      </div>
    </li>`;
  }).join('');
  $$('#listBody li[data-id]').forEach((li) => li.addEventListener('click', (e) => {
    const y = z.years.find((x) => x.id === Number(li.dataset.id));
    if (e.target.closest('[data-zpay]')) openZakatPaymentDialog(y); else openZakatYearDialog(y);
  }));
  $('#zakatReport')?.addEventListener('click', () => openZakatReport(z));
}

const CALC_FIELDS = [
  ['cash', 'Bargeld & Bankkonten'], ['gold', 'Gold & Silber (Wert in €)'], ['other', 'Aktien, Fonds, sonstige Ersparnisse'],
  ['receivables', 'Forderungen (Geld, das du sicher zurückbekommst)'], ['debts', 'abzüglich fällige Schulden'],
];
function calcZakat(c) {
  const n = (k) => parseAmount(c[k]);
  const wealth = n('cash') + n('gold') + n('other') + n('receivables') - n('debts');
  const nisab = n('nisab');
  const due = nisab && wealth < nisab ? 0 : Math.max(0, Math.round(wealth * 0.025 * 100) / 100);
  return { wealth, nisab, due, below: !!nisab && wealth < nisab };
}

function openZakatYearDialog(item, { autofill = false } = {}) {
  const isEdit = !!item;
  const c = item?.calc || {};
  const num2 = (v) => v != null && v !== '' ? String(v).replace('.', ',') : '';
  openDialog({
    title: isEdit ? `Zekât ${item.label}` : 'Neues Zekât-Jahr',
    html: `
      ${shareField(item, 'zakat/years', item ? 'Zekât ' + item.label : '')}
      <div class="row2">
        <label>Jahr <input name="label" required maxlength="40" value="${esc(item?.label ?? new Date().getFullYear())}" placeholder="z. B. 2026 oder 1447"></label>
        <label>Zu geben bis <input type="date" name="due_date" value="${esc(item?.due_date ?? '')}"></label>
      </div>
      <label>Zekât für dieses Jahr (€) <input name="due" inputmode="decimal" value="${num2(item?.due || '')}" placeholder="Betrag oder Rechner nutzen"></label>
      <details class="calc-box" ${!isEdit || autofill ? 'open' : ''}>
        <summary>🧮 Zekât-Rechner (2,5 %)</summary>
        <div class="stack">
          <button type="button" class="btn small" id="calcFromAssets">📥 Werte aus „Vermögen“ übernehmen</button>
          ${CALC_FIELDS.map(([k, l]) => `<label>${l} <input name="calc_${k}" inputmode="decimal" value="${num2(c[k])}" placeholder="0"></label>`).join('')}
          <label>Nisab-Grenze (€) <input name="calc_nisab" inputmode="decimal" value="${num2(c.nisab)}" placeholder="optional, aktueller Wert von ca. 85 g Gold"></label>
          <div class="calc-result" id="calcResult"></div>
          <button type="button" class="btn small" id="calcApply">Betrag übernehmen</button>
          <div class="hint">Der Rechner ist eine Hilfe. Im Zweifel bei der Gemeinde oder beim Imam nachfragen.</div>
        </div>
      </details>
      <label>Notiz <input name="note" maxlength="300" value="${esc(item?.note ?? '')}"></label>
      ${isEdit ? `<div class="subhead">Zahlungen & Belege</div>
        ${item.payments.length ? `<ul class="history">${item.payments.map((p) => `<li>
          <span>${fmtDate(p.date)} · <b>${ZAKAT_KIND[p.kind]}</b>${p.recipient ? ' an ' + esc(p.recipient) : ''}${p.note ? ' · ' + esc(p.note) : ''}</span>
          <span class="num">${fmt(p.amount)} <button type="button" class="x-btn" data-zdel="${p.id}" aria-label="Zahlung löschen">×</button></span>
          ${attWidget('zakat_payment', p.id, '', true)}
        </li>`).join('')}</ul>` : '<p class="muted small" style="margin:0">Noch keine Zahlungen.</p>'}` : ''}`,
    onOpen: (body) => {
      const calcInputs = () => Object.fromEntries(['cash', 'gold', 'other', 'receivables', 'debts', 'nisab']
        .map((k) => [k, $(`[name=calc_${k}]`, body).value]));
      const show = () => {
        const r = calcZakat(calcInputs());
        $('#calcResult', body).innerHTML = r.wealth
          ? `Zekât-pflichtiges Vermögen: <b>${fmt(r.wealth)}</b><br>${r.below
            ? `Unter der Nisab-Grenze (${fmt(r.nisab)}) – keine Zekât-Pflicht.`
            : `2,5 % davon = <b>${fmt(r.due)}</b>`}` : 'Werte eintragen, das Ergebnis erscheint hier.';
        return r;
      };
      body.addEventListener('input', (e) => { if (e.target.name?.startsWith('calc_')) show(); });
      show();
      $('#calcApply', body).addEventListener('click', () => {
        $('[name=due]', body).value = String(show().due).replace('.', ',');
      });
      const fillFromAssets = async () => {
        const a = await api('GET', '/api/assets');
        const set = (k, v) => { $(`[name=calc_${k}]`, body).value = v ? String(v).replace('.', ',') : ''; };
        set('cash', a.zakatCalc.cash); set('gold', a.zakatCalc.gold); set('other', a.zakatCalc.other);
        if (a.nisab) set('nisab', a.nisab);
        const r = show();
        toast(a.missingPrice ? 'Übernommen – Gold-/Silberpreis fehlt noch, bitte unter „Vermögen“ eintragen.' : 'Werte aus dem Vermögen übernommen');
        return r;
      };
      $('#calcFromAssets', body).addEventListener('click', fillFromAssets);
      if (autofill) fillFromAssets().then((r) => { $('[name=due]', body).value = String(r.due).replace('.', ','); });
      body.addEventListener('click', async (e) => {
        const del = e.target.closest('[data-zdel]');
        if (del && confirm('Diese Zahlung löschen? Angehängte Belege werden mit gelöscht.')) {
          await api('DELETE', `/api/zakat/payments/${del.dataset.zdel}`);
          del.closest('li').remove(); render();
        }
      });
    },
    onSave: (d) => {
      const calc = {};
      for (const k of ['cash', 'gold', 'other', 'receivables', 'debts', 'nisab']) { calc[k] = d['calc_' + k]; delete d['calc_' + k]; }
      const payload = { ...d, calc };
      return isEdit ? api('PUT', `/api/zakat/years/${item.id}`, payload) : api('POST', '/api/zakat/years', payload);
    },
    onDelete: isEdit && (() => api('DELETE', `/api/zakat/years/${item.id}`)),
  });
}

function openZakatPaymentDialog(year) {
  const recipients = [...new Set((zakatCache?.years || []).flatMap((y) => y.payments.map((p) => p.recipient)).filter(Boolean))];
  openDialog({
    title: `Zahlung – Zekât ${year.label}`,
    html: `
      ${reasonField(year)}
      ${year.due > 0 ? `<p class="muted small" style="margin:0">Noch offen: <strong>${fmt(Math.max(0, year.remaining))}</strong></p>` : ''}
      <fieldset>
        <legend>Art</legend>
        <label class="radio"><input type="radio" name="kind" value="zekat" checked> Zekât</label>
        <label class="radio"><input type="radio" name="kind" value="fitre"> Fitre</label>
        <label class="radio"><input type="radio" name="kind" value="sadaka"> Sadaka (freiwillige Spende)</label>
      </fieldset>
      <div class="row2">
        ${amountInput(year.remaining > 0 ? year.remaining : null)}
        <label>Datum <input type="date" name="date" required value="${todayIso()}"></label>
      </div>
      <label>An wen? <input name="recipient" list="recipList" maxlength="120" placeholder="z. B. Moschee, Verwandte, Hilfsorganisation"></label>
      <datalist id="recipList">${recipients.map((r) => `<option value="${esc(r)}">`).join('')}</datalist>
      <label>Notiz <input name="note" maxlength="200" placeholder="optional, z. B. bar übergeben, Überweisung"></label>
      ${filePicker('Beleg / Quittung (optional)')}
      <label class="check"><input type="checkbox" name="book" checked> Als Ausgabe in diesem Monat buchen (Spenden & Zekât)</label>
      <div class="hint" id="zAfter"></div>`,
    onOpen: (body) => {
      const update = () => {
        const kind = $('[name=kind]:checked', body).value;
        const amt = parseAmount($('[name=amount]', body).value);
        $('#zAfter', body).innerHTML = kind === 'zekat' && year.due > 0 && amt
          ? `Danach noch offen: <strong>${fmt(Math.max(0, year.remaining - amt))}</strong>`
          : kind !== 'zekat' ? 'Fitre und Sadaka werden dokumentiert, zählen aber nicht gegen die Zekât-Summe.' : '';
      };
      body.addEventListener('input', update); body.addEventListener('change', update); update();
    },
    onSave: async (d) => {
      const { id } = await api('POST', `/api/zakat/years/${year.id}/payments`, d);
      await uploadPending('zakat_payment', id);
    },
  });
}

// Fotos vor dem Hochladen verkleinern (spart Platz), PDFs unverändert
async function shrinkImage(file) {
  if (!file.type.startsWith('image/') || file.type === 'image/heic' || file.size < 1_000_000) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale); canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    return blob ? new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
  } catch { return file; }
}
async function uploadFile(type, id, original) {
  const file = await shrinkImage(original);
  if (file.size > 8 * 1024 * 1024) throw new Error(`${original.name}: zu groß (max. 8 MB).`);
  if (window.Cloud?.enabled) return Cloud.upload(type, id, file);
  const res = await fetch(`/api/attachments?type=${type}&id=${id}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    body: file,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Upload fehlgeschlagen');
}

// ---------- Belege: Fotos & PDFs an Einträgen ----------
let pendingFiles = [];   // ausgewählte Dateien für einen Eintrag, der erst beim Speichern angelegt wird
let attChanged = false;  // Belege wurden geändert -> Listen beim Schließen neu laden

const pickButtons = (cls) => `
  <label class="btn small att-btn">📷 Foto aufnehmen<input type="file" class="${cls}" accept="image/*" capture="environment" hidden></label>
  <label class="btn small att-btn">🖼️ Galerie / PDF<input type="file" class="${cls}" accept="image/*,application/pdf" multiple hidden></label>`;

// Für neue Einträge: Dateien sammeln (mehrere Fotos nacheinander möglich), hochladen nach dem Speichern
function filePicker(label) {
  return `<div class="att-pick"><div class="att-label">${label}</div>
    <div class="att-thumbs" data-pending></div>
    <div class="att-buttons">${pickButtons('pick-input')}</div></div>`;
}
function setupFilePicker(root) {
  const box = $('.att-pick', root);
  if (!box) return;
  const draw = () => {
    $('[data-pending]', box).innerHTML = pendingFiles.map((f, i) => `
      <div class="att-thumb">${f.type.startsWith('image/') ? `<img src="${f.url}" alt="">` : `<span class="att-pdf">📄<small>${esc(f.name)}</small></span>`}
        <button type="button" class="att-del" data-pending-del="${i}" aria-label="Entfernen">×</button></div>`).join('');
  };
  box.redraw = draw;
  box.addEventListener('change', (e) => {
    if (!e.target.classList.contains('pick-input')) return;
    for (const f of e.target.files) { f.url = URL.createObjectURL(f); pendingFiles.push(f); }
    e.target.value = '';
    draw();
  });
  box.addEventListener('click', (e) => {
    const del = e.target.closest('[data-pending-del]');
    if (!del) return;
    pendingFiles.splice(Number(del.dataset.pendingDel), 1);
    draw();
  });
}
async function uploadPending(type, id) {
  const files = pendingFiles;
  pendingFiles = [];
  const failed = [];
  for (const f of files) {
    try { await uploadFile(type, id, f); } catch (err) { failed.push(err.message); }
  }
  if (failed.length) toast(`Gespeichert, aber ${failed.length} Beleg(e) nicht: ${failed[0]}`);
}

// Für bestehende Einträge: Belege anzeigen, sofort hinzufügen oder löschen
function attWidget(type, id, label = '', compact = false) {
  return `<div class="att ${compact ? 'compact' : ''}" data-att-type="${type}" data-att-id="${id}" data-att-label="${esc(label)}"></div>`;
}
function mountAttachments(root) {
  $$('.att[data-att-type]', root).forEach((el) => {
    drawAttachments(el);
    el.addEventListener('change', async (e) => {
      if (!e.target.classList.contains('att-input')) return;
      const files = [...e.target.files];
      e.target.value = '';
      const status = $('.att-status', el);
      let n = 0;
      for (const f of files) {
        status.textContent = `Lade hoch … ${++n}/${files.length}`;
        try { await uploadFile(el.dataset.attType, el.dataset.attId, f); }
        catch (err) { toast(err.message); }
      }
      attChanged = true;
      drawAttachments(el);
    });
    el.addEventListener('click', async (e) => {
      const del = e.target.closest('[data-file-del]');
      if (!del) return;
      e.preventDefault();
      if (!confirm('Diesen Beleg löschen?')) return;
      await api('DELETE', `/api/files/${del.dataset.fileDel}`);
      attChanged = true;
      drawAttachments(el);
    });
  });
}
async function drawAttachments(el) {
  const compact = el.classList.contains('compact');
  let list = [];
  try { list = await api('GET', `/api/attachments?type=${el.dataset.attType}&id=${el.dataset.attId}`); } catch { /* leer anzeigen */ }
  const label = el.dataset.attLabel;
  el.innerHTML = `${label ? `<div class="att-label">${esc(label)}${list.length ? ` (${list.length})` : ''}</div>` : ''}
    <div class="att-thumbs">${list.map((a) => `
      <a class="att-thumb" href="${esc(a.url || `/api/files/${a.id}`)}" target="_blank" rel="noopener" title="${esc(a.file_name)}">
        ${a.file_type.startsWith('image/') && a.file_type !== 'image/heic' ? `<img src="${esc(a.url || `/api/files/${a.id}`)}" alt="${esc(a.file_name)}" loading="lazy">`
          : `<span class="att-pdf">${a.file_type === 'application/pdf' ? '📄' : '🖼️'}<small>${esc(a.file_name)}</small></span>`}
        <button type="button" class="att-del" data-file-del="${a.id}" aria-label="Beleg löschen">×</button>
      </a>`).join('')}
      ${compact ? `<span class="att-buttons mini">
        <label class="att-mini" title="Foto aufnehmen">📷<input type="file" class="att-input" accept="image/*" capture="environment" hidden></label>
        <label class="att-mini" title="Aus Galerie oder PDF">＋<input type="file" class="att-input" accept="image/*,application/pdf" multiple hidden></label>
      </span>` : ''}
    </div>
    ${compact ? '' : `<div class="att-buttons">${pickButtons('att-input')}</div>`}
    <div class="att-status muted small"></div>`;
}

// ---------- 🧾 Belege-Archiv: Belege im Original, gesperrt, mit Fingerabdruck; PDF für den Steuerberater ----------
const ARCHIVE_CATS = ['Wareneinkauf', 'Büro & Material', 'Fahrzeug & Tanken', 'Miete & Nebenkosten', 'Telefon & Internet', 'Werbung',
  'Bewirtung', 'Reparatur & Wartung', 'Versicherung', 'Reisekosten', 'Sonstiges'];
const ARCHIVE_PAY = { '': '–', bar: 'bar', karte: 'Karte', ueberweisung: 'Überweisung', paypal: 'PayPal', sonstiges: 'sonstiges' };
const CAT_TO_ARCHIVE = { 'Auto & Verschleiß': 'Fahrzeug & Tanken', 'Einkaufen & Lebensmittel': 'Wareneinkauf', 'Essen gehen & Lieferdienste': 'Bewirtung',
  'Handy, Internet & Abos': 'Telefon & Internet', 'Drogerie & Haushalt': 'Büro & Material', 'Versicherungen': 'Versicherung', 'Urlaub': 'Reisekosten',
  'Nebenkosten & Energie': 'Miete & Nebenkosten', 'Haus & Wohnen': 'Reparatur & Wartung' };
const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const fmtSize = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
let archiveCache = null;
// Zeitraum zum gewählten Monat oben: Monat, Quartal, Jahr oder alles
function archiveRange() {
  const kind = $('#archiveRange')?.value || 'monat';
  const [y, m] = state.month.split('-').map(Number);
  if (kind === 'monat') return { kind, from: `${state.month}-01`, to: `${state.month}-31`, label: monthLabel(state.month) };
  if (kind === 'quartal') {
    const q = Math.floor((m - 1) / 3), a = q * 3 + 1, b = a + 2;
    return { kind, from: `${y}-${String(a).padStart(2, '0')}-01`, to: `${y}-${String(b).padStart(2, '0')}-31`, label: `${q + 1}. Quartal ${y}` };
  }
  if (kind === 'jahr') return { kind, from: `${y}-01-01`, to: `${y}-12-31`, label: `Jahr ${y}` };
  return { kind, from: '0000-01-01', to: '9999-12-31', label: 'alle Belege' };
}
const inRange = (r, range) => r.doc_date >= range.from && r.doc_date <= range.to;
const archiveSum = (list) => list.filter((r) => !r.storno).reduce((s, r) => s + (r.amount || 0), 0);

// einmal bestätigen: Datenschutz, Haftung, keine geprüfte Software
function ensureArchiveAccepted() {
  if (Cloud.archive.accepted()) return Promise.resolve(true);
  const dlg = $('#archiveDlg');
  $('#archiveAccept').checked = false;
  $('#archiveOk').disabled = true;
  return new Promise((resolve) => {
    const done = async (ok) => {
      if (ok) { try { await Cloud.archive.accept(); } catch (err) { toast(err.message); ok = false; } }
      dlg.close();
      resolve(ok);
    };
    $('#archiveOk').onclick = () => done(true);
    $('#archiveCancel').onclick = () => done(false);
    dlg.oncancel = (e) => { e.preventDefault(); done(false); };
    dlg.showModal();
  });
}
$('#archiveAccept').addEventListener('change', (e) => { $('#archiveOk').disabled = !e.target.checked; });

async function renderArchive() {
  if (!window.Cloud?.enabled) return;
  if (!(await ensureArchiveAccepted())) { switchTab('overview'); return; }
  const list = await Cloud.archive.list();
  archiveCache = list;
  const range = archiveRange();
  const shown = list.filter((r) => inRange(r, range)).sort((a, b) => b.doc_date.localeCompare(a.doc_date) || b.nr - a.nr);
  const storn = shown.filter((r) => r.storno).length;
  $('#archiveSummary').innerHTML = `
    <div><small>Belege (${esc(range.label)})</small><strong>${shown.length - storn}${storn ? ` <span class="muted small">+ ${storn} storniert</span>` : ''}</strong></div>
    <div><small>Summe</small><strong>${fmt(archiveSum(shown))}</strong></div>`;
  $('#archiveEmpty').hidden = shown.length > 0;
  $('#archivePdf').disabled = !shown.length;
  $('#archiveList').innerHTML = shown.map((r) => `
    <li data-archive-id="${r.id}" class="${r.storno ? 'storniert' : ''}">
      <div class="main">
        <div class="title">🔒 Nr. ${r.nr} · ${esc(r.supplier || 'ohne Lieferant')}${r.storno ? ' <span class="pill banned-pill">storniert</span>' : ''}${r.events.some((e) => e.kind === 'korrektur') ? ' <span class="pill">korrigiert</span>' : ''}</div>
        <div class="meta">${fmtDate(r.doc_date)}${r.category ? ` · ${esc(r.category)}` : ''}${r.payment ? ` · ${ARCHIVE_PAY[r.payment]}` : ''}${r.file_type === 'application/pdf' ? ' · 📄 PDF' : ' · 🖼️ Foto'}</div>
      </div>
      <div class="right num">${r.amount != null ? fmt(r.amount) : '–'}</div>
    </li>`).join('');
}
$('#archiveRange').addEventListener('change', () => renderArchive());
$('#archiveList').addEventListener('click', (e) => {
  const li = e.target.closest('[data-archive-id]');
  const r = li && archiveCache?.find((x) => x.id === li.dataset.archiveId);
  if (r) openArchiveDetail(r);
});
$$('[data-archive-file]').forEach((inp) => inp.addEventListener('change', (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) openArchiveAdd(file);
}));

// neuen Beleg erfassen: Original bleibt unverändert (keine Verkleinerung), Texterkennung füllt die Felder vor
function archiveFieldsHtml(r = {}) {
  return `
      <div class="row2">
        <label>Belegdatum <input type="date" name="doc_date" required value="${esc(r.doc_date || todayIso())}"></label>
        <label>Betrag (€) <input name="amount" inputmode="decimal" value="${r.amount != null ? String(r.amount).replace('.', ',') : ''}" placeholder="brutto, z. B. 45,90"></label>
      </div>
      <label>Lieferant / Geschäft <input name="supplier" maxlength="120" value="${esc(r.supplier || '')}" placeholder="z. B. Metro, Tankstelle"></label>
      <div class="row2">
        <label>Kategorie <select name="category">${ARCHIVE_CATS.map((c) => `<option ${c === (r.category || 'Sonstiges') ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
        <label>Bezahlt mit <select name="payment">${Object.entries(ARCHIVE_PAY).map(([k, l]) => `<option value="${k}" ${k === (r.payment || '') ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      </div>
      <label>Notiz <input name="note" maxlength="300" value="${esc(r.note || '')}" placeholder="optional, z. B. Ware für Regal 3"></label>`;
}
function openArchiveAdd(file) {
  const url = URL.createObjectURL(file);
  const isPdf = file.type === 'application/pdf';
  openDialog({
    title: '🧾 Beleg archivieren',
    saveText: '🔒 Archivieren',
    html: `
      <div class="archive-preview">${isPdf ? `<span class="att-pdf">📄<small>${esc(file.name)}</small></span>` : `<img src="${url}" alt="Beleg">`}</div>
      <div class="muted small">${esc(file.name || 'Foto')} · ${fmtSize(file.size)} · wird im Original gespeichert</div>
      <div class="small scan-status busy" data-archive-status>Beleg wird gründlich gelesen (ca. 10–20 Sekunden) …</div>
      ${archiveFieldsHtml()}
      <label class="check"><input type="checkbox" name="complete" required> Der Beleg ist <strong>vollständig und gut lesbar</strong> (alle Ecken, Datum, Betrag, Lieferant).</label>
      <div class="hint">🔒 Nach dem Archivieren ist der Beleg gesperrt und kann nicht mehr geändert oder gelöscht werden – nur mit Begründung korrigiert oder storniert.</div>`,
    onOpen: (body) => {
      const status = $('[data-archive-status]', body);
      if (file.size > Cloud.archive.MAX) { status.className = 'small scan-status warn'; status.textContent = '⚠️ Datei zu groß (max. 20 MB).'; return; }
      readReceipt(file, (p) => { if (body.isConnected) status.textContent = `Beleg wird gelesen … ${p} %`; }).then((r) => {
        if (!body.isConnected) return;
        const found = [];
        if (r.amount != null) { $('[name=amount]', body).value = r.amount.toLocaleString('de-DE', { minimumFractionDigits: 2 }); found.push('Betrag'); }
        if (r.shop) { $('[name=supplier]', body).value = r.shop; found.push('Lieferant'); }
        if (r.date) { $('[name=doc_date]', body).value = r.date; found.push('Datum'); }
        if (r.category && CAT_TO_ARCHIVE[r.category]) $('[name=category]', body).value = CAT_TO_ARCHIVE[r.category];
        showAmountChoices(body, r);
        markUnsure(body, r);
        status.className = 'small scan-status ' + (found.length ? 'ok' : 'warn');
        status.textContent = found.length ? `✅ Erkannt: ${found.join(', ')} – bitte prüfen.${r.amount != null && r.sure === false ? ' ⚠️ Betrag unsicher – bitte genau prüfen.' : ''}` : 'Nichts sicher erkannt – bitte selbst eintragen.';
      }).catch(() => { if (body.isConnected) { status.className = 'small scan-status warn'; status.textContent = 'Texterkennung hat nicht geklappt – bitte selbst eintragen.'; } });
    },
    onSave: async (d) => {
      const res = await Cloud.archive.add(d, file); // Original-Datei, unverändert
      URL.revokeObjectURL(url);
      return { toast: `🔒 Beleg archiviert – Fingerabdruck ${res.sha256.slice(0, 12)}…` };
    },
  });
}

// Beleg ansehen: Bild, Daten, Fingerabdruck, Verlauf; prüfen, korrigieren, stornieren
async function openArchiveDetail(r) {
  const FIELD = { doc_date: 'Belegdatum', supplier: 'Lieferant', amount: 'Betrag', category: 'Kategorie', payment: 'Bezahlt mit', note: 'Notiz' };
  const val = (k, v) => (v == null || v === '' ? '–' : k === 'amount' ? fmt(v) : k === 'doc_date' ? fmtDate(v) : k === 'payment' ? ARCHIVE_PAY[v] : esc(v));
  openDialog({
    title: `🔒 Beleg Nr. ${r.nr}`,
    html: `
      ${r.storno ? `<div class="archive-storno">🚫 Storniert am ${fmtDateTime(r.storno.at)} – Grund: ${esc(r.storno.reason)}</div>` : ''}
      <div class="archive-preview" data-archive-preview><span class="muted small">Lade Beleg …</span></div>
      <dl class="calc archive-meta">
        ${Object.keys(FIELD).map((k) => `<dt>${FIELD[k]}</dt><dd>${val(k, r[k])}</dd>`).join('')}
        <dt>Datei</dt><dd>${esc(r.file_name || '')} · ${fmtSize(r.file_size)}</dd>
        <dt>Archiviert am</dt><dd>${fmtDateTime(r.archived_at)} <span class="muted small">(Server)</span></dd>
      </dl>
      <div class="hash-box"><small>Fingerabdruck (SHA-256)</small><code>${r.sha256}</code></div>
      <div class="small" data-verify-result></div>
      ${r.events.length ? `<div class="subhead">Verlauf</div><ul class="history">${r.events.map((e) => `<li><span>${fmtDateTime(e.at)} · ${e.kind === 'storno' ? '🚫 Storno' : '✏️ Korrektur'}${e.kind === 'korrektur'
        ? `: ${Object.entries(e.changes || {}).map(([k, v]) => `${FIELD[k] || k} ${val(k, v[0])} → ${val(k, v[1])}`).join(', ')}` : ''} · Grund: ${esc(e.reason)}</span></li>`).join('')}</ul>` : ''}
      <div class="archive-actions">
        <button type="button" class="btn" data-verify>🔍 Echtheit prüfen</button>
        ${r.storno ? '' : '<button type="button" class="btn" data-correct>✏️ Korrigieren</button><button type="button" class="btn danger-soft" data-storno>🚫 Stornieren</button>'}
      </div>`,
    onSave: async () => ({ toast: '' }),
    onOpen: (body) => {
      body.addEventListener('click', async (e) => {
        if (e.target.closest('[data-verify]')) {
          const out = $('[data-verify-result]', body);
          out.textContent = 'Prüfe …';
          try {
            const v = await Cloud.archive.verify(r);
            out.className = 'small ' + (v.ok ? 'verify-ok' : 'verify-bad');
            out.textContent = v.ok ? '✅ Unverändert – die gespeicherte Datei passt genau zum Fingerabdruck vom Archivieren.' : `❌ Achtung: Die Datei passt NICHT zum Fingerabdruck (${v.sha256.slice(0, 12)}…).`;
          } catch (err) { out.className = 'small verify-bad'; out.textContent = err.message; }
        }
        if (e.target.closest('[data-correct]')) { dlg.close(); openArchiveCorrect(r); }
        if (e.target.closest('[data-storno]')) {
          const reason = window.prompt(`Beleg Nr. ${r.nr} stornieren – warum? (Pflicht)\n\nDer Beleg bleibt im Archiv und im PDF erhalten, zählt aber nicht mehr zur Summe.`, '');
          if (reason == null) return;
          try { await Cloud.archive.storno(r.id, reason); dlg.close(); toast('🚫 Storniert – steht mit Grund im Verlauf'); render(); }
          catch (err) { toast(err.message); }
        }
      });
    },
  });
  $('#dlgForm button[type=submit]').hidden = true;
  $('#dlgCancel').textContent = 'Schließen';
  try {
    const url = await Cloud.archive.fileUrl(r.file_path);
    const box = $('#dlgBody [data-archive-preview]');
    if (box) box.innerHTML = r.file_type === 'application/pdf' ? `<a class="btn small" href="${esc(url)}" target="_blank" rel="noopener">📄 PDF-Beleg öffnen</a>`
      : `<a href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="Beleg Nr. ${r.nr}"></a>`;
  } catch { /* ohne Vorschau */ }
}
function openArchiveCorrect(r) {
  openDialog({
    title: `✏️ Beleg Nr. ${r.nr} korrigieren`,
    saveText: 'Korrektur speichern',
    html: `
      <div class="hint">Das Original bleibt unverändert erhalten. Die Korrektur wird mit Datum und Begründung im Verlauf und im PDF gezeigt.</div>
      ${archiveFieldsHtml(r)}
      <label>✍️ Begründung <span class="muted">(Pflicht)</span><input name="reason" required minlength="3" maxlength="300" placeholder="z. B. Betrag falsch abgelesen"></label>`,
    onSave: async (d) => {
      await Cloud.archive.correct(r.id, d, d.reason);
      return { toast: '✏️ Korrigiert – Original bleibt erhalten' };
    },
  });
}

// ---------- PDF (auf dem Handy erzeugt – die Belege verlassen dafür nicht das Gerät) ----------
let jspdfReady = null;
function loadJsPdf() {
  jspdfReady ||= new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = 'vendor/jspdf/jspdf.umd.min.js';
    el.onload = () => resolve(window.jspdf.jsPDF);
    el.onerror = () => { jspdfReady = null; reject(new Error('PDF-Erstellung konnte nicht geladen werden.')); };
    document.head.appendChild(el);
  });
  return jspdfReady;
}
// Standard-Schrift im PDF kann keine Emojis/Pfeile – ersetzen
const pdfText = (s) => String(s ?? '').replace(/→/g, '->').replace(/[^\x20-\x7E -ÿ€„“”‚‘’–—…•]/gu, '');
const eurPdf = (n) => (n == null ? '-' : pdfText(fmt(n).replace(/ /g, ' ')));
async function blobToJpeg(blob, maxSide = 2000) {
  const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  return { data: c.toDataURL('image/jpeg', 0.88), w: c.width, h: c.height };
}
async function pdfToJpegs(blob) {
  if (!pdfjsLib) {
    pdfjsLib = await import(new URL('vendor/pdfjs/pdf.min.mjs', location.href).href);
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', location.href).href;
  }
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const out = [];
  for (let n = 1; n <= Math.min(doc.numPages, 10); n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1.6 });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    out.push({ data: c.toDataURL('image/jpeg', 0.88), w: c.width, h: c.height });
  }
  return out;
}
const PDF_FIELD = { doc_date: 'Belegdatum', supplier: 'Lieferant', amount: 'Betrag', category: 'Kategorie', payment: 'Bezahlt mit', note: 'Notiz' };
const pdfVal = (k, v) => (v == null || v === '' ? '-' : k === 'amount' ? eurPdf(v) : k === 'doc_date' ? fmtDate(v) : k === 'payment' ? ARCHIVE_PAY[v] : String(v));
async function buildArchivePdf(list, range, onProgress = () => {}) {
  const JsPDF = await loadJsPdf();
  const doc = new JsPDF({ unit: 'mm', format: 'a4' });
  const W = 210, M = 14;
  const who = `${state.me.user.name} (${state.me.user.email})`;
  const created = new Date().toLocaleString('de-DE');
  // Deckblatt + Liste
  doc.setFont('helvetica', 'bold'); doc.setFontSize(18);
  doc.text('Belegarchiv', M, 20);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  const valid = list.filter((r) => !r.storno);
  const lines = [`Zeitraum: ${range.label}`, `Erstellt am ${created} von ${who}`,
    `Belege: ${valid.length}${list.length > valid.length ? ` (zusätzlich ${list.length - valid.length} storniert)` : ''} · Summe (ohne Stornos): ${eurPdf(archiveSum(list))}`];
  lines.forEach((l, i) => doc.text(pdfText(l), M, 28 + i * 5.5));
  doc.setDrawColor(200, 120, 0); doc.setFillColor(255, 246, 224);
  const disclaimer = 'Hinweis: Erstellt mit einer privat entwickelten App (Haushaltsbuch Kantarci) - keine geprüfte GoBD-Software, keine Gewähr für Vollständigkeit, Richtigkeit oder Anerkennung durch das Finanzamt. Die Originaldateien liegen unverändert im Archiv; der SHA-256-Fingerabdruck jeder Datei steht auf der jeweiligen Belegseite. Korrekturen und Stornos sind mit Datum und Begründung vermerkt, die Originalwerte bleiben erhalten.';
  const dl = doc.splitTextToSize(disclaimer, W - 2 * M - 6);
  doc.rect(M, 46, W - 2 * M, dl.length * 4.2 + 5, 'FD');
  doc.setFontSize(8.5); doc.text(dl, M + 3, 51);
  // Tabelle
  const cols = [['Nr.', 12], ['Datum', 20], ['Lieferant', 46], ['Kategorie', 34], ['Bezahlt', 20], ['Betrag', 24], ['Status', 26]];
  let y = 46 + dl.length * 4.2 + 14;
  const head = () => {
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9);
    let x = M; cols.forEach(([t, w]) => { doc.text(t, t === 'Betrag' ? x + w - 2 : x, y, t === 'Betrag' ? { align: 'right' } : undefined); x += w; });
    doc.setDrawColor(150); doc.line(M, y + 1.5, W - M, y + 1.5); y += 6; doc.setFont('helvetica', 'normal');
  };
  head();
  const sorted = [...list].sort((a, b) => a.doc_date.localeCompare(b.doc_date) || a.nr - b.nr);
  for (const r of sorted) {
    if (y > 280) { doc.addPage(); y = 18; head(); }
    const cells = [String(r.nr), fmtDate(r.doc_date), r.supplier || '-', r.category || '-', ARCHIVE_PAY[r.payment] || '-', eurPdf(r.amount),
      r.storno ? 'storniert' : r.events.length ? 'korrigiert' : 'ok'];
    let x = M;
    cells.forEach((c, i) => {
      const w = cols[i][1];
      const t = doc.splitTextToSize(pdfText(c), w - 2)[0] || '';
      if (cols[i][0] === 'Betrag') doc.text(t, x + w - 2, y, { align: 'right' }); else doc.text(t, x, y);
      x += w;
    });
    y += 5.2;
  }
  doc.setDrawColor(150); doc.line(M, y - 2, W - M, y - 2);
  doc.setFont('helvetica', 'bold');
  doc.text('Summe (ohne Stornos)', M, y + 3); doc.text(eurPdf(archiveSum(list)), M + 156 - 2, y + 3, { align: 'right' });
  doc.setFont('helvetica', 'normal');
  // je Beleg eine Seite (PDF-Belege: je Seite eine)
  let i = 0;
  for (const r of sorted) {
    onProgress(++i, sorted.length);
    let images = [];
    let problem = '';
    try {
      const blob = await Cloud.archive.fileBlob(r.file_path);
      images = r.file_type === 'application/pdf' ? await pdfToJpegs(blob) : [await blobToJpeg(blob)];
    } catch { problem = r.file_type === 'image/heic' ? 'HEIC-Bild kann hier nicht dargestellt werden - Original liegt unverändert im Archiv.' : 'Datei konnte nicht geladen werden - Original liegt im Archiv.'; }
    (images.length ? images : [null]).forEach((img, k) => {
      doc.addPage();
      doc.setFont('helvetica', 'bold'); doc.setFontSize(12);
      doc.text(pdfText(`Beleg Nr. ${r.nr}${images.length > 1 ? ` (Seite ${k + 1}/${images.length})` : ''} - ${r.supplier || 'ohne Lieferant'} - ${fmtDate(r.doc_date)} - ${eurPdf(r.amount)}`), M, 16);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
      const info = [
        `Kategorie: ${r.category || '-'} · Bezahlt mit: ${ARCHIVE_PAY[r.payment] || '-'}${r.note ? ` · Notiz: ${r.note}` : ''}`,
        `Datei: ${r.file_name} (${fmtSize(r.file_size)}, ${r.file_type}) · archiviert am ${fmtDateTime(r.archived_at)} (Server)`,
        `SHA-256: ${r.sha256}`,
        ...r.events.map((e) => `${e.kind === 'storno' ? 'STORNO' : 'Korrektur'} am ${fmtDateTime(e.at)}: ${e.kind === 'korrektur' ? Object.entries(e.changes || {}).map(([f, v]) => `${PDF_FIELD[f] || f} ${pdfVal(f, v[0])} -> ${pdfVal(f, v[1])}`).join(', ') + ' · ' : ''}Grund: ${e.reason}`),
      ];
      let yy = 22;
      for (const l of info) { const ls = doc.splitTextToSize(pdfText(l), W - 2 * M); doc.text(ls, M, yy); yy += ls.length * 3.8; }
      if (r.storno) { doc.setTextColor(180, 0, 0); doc.setFont('helvetica', 'bold'); doc.text('STORNIERT - zählt nicht zur Summe', M, yy + 1); doc.setTextColor(0); doc.setFont('helvetica', 'normal'); yy += 5; }
      if (img) {
        const top = yy + 3, maxW = W - 2 * M, maxH = 287 - top;
        const s = Math.min(maxW / img.w, maxH / img.h);
        doc.addImage(img.data, 'JPEG', M + (maxW - img.w * s) / 2, top, img.w * s, img.h * s);
      } else { doc.text(pdfText(problem), M, yy + 6); }
    });
  }
  // Fußzeile
  const n = doc.getNumberOfPages();
  for (let p = 1; p <= n; p++) {
    doc.setPage(p); doc.setFontSize(7.5); doc.setTextColor(120);
    doc.text(pdfText(`Belegarchiv · ${range.label} · erstellt ${created} · Seite ${p}/${n} · privat entwickelte App, keine geprüfte GoBD-Software`), W / 2, 292, { align: 'center' });
    doc.setTextColor(0);
  }
  return doc;
}
$('#archivePdf').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const range = archiveRange();
  const list = (archiveCache || []).filter((r) => inRange(r, range));
  if (!list.length) { toast('Keine Belege in diesem Zeitraum.'); return; }
  btn.disabled = true;
  const label = btn.textContent;
  try {
    const doc = await buildArchivePdf(list, range, (i, n) => { btn.textContent = `PDF wird erstellt … ${i}/${n}`; });
    doc.save(`Belegarchiv_${range.label.replace(/[^\wäöüÄÖÜß]+/g, '_')}.pdf`);
    toast('📄 PDF erstellt – bitte selbst sichern (z. B. in Dateien oder per E-Mail an dich)');
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; btn.textContent = label; }
});
// Vorlage für die Verfahrensdokumentation – zum Ausfüllen und mit dem Steuerberater abstimmen
$('#archiveDoc').addEventListener('click', async () => {
  try {
    const JsPDF = await loadJsPdf();
    const doc = new JsPDF({ unit: 'mm', format: 'a4' });
    const W = 210, M = 18;
    let y = 20;
    const para = (text, { bold = false, size = 10, gap = 2.5 } = {}) => {
      doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(size);
      const ls = doc.splitTextToSize(pdfText(text), W - 2 * M);
      for (const l of ls) { if (y > 280) { doc.addPage(); y = 20; } doc.text(l, M, y); y += size * 0.45; }
      y += gap;
    };
    para('Verfahrensdokumentation zum ersetzenden Scannen von Belegen (Vorlage)', { bold: true, size: 14, gap: 4 });
    para('Wichtig: Dies ist eine unverbindliche Vorlage ohne Gewähr. Bitte mit dem Steuerberater durchgehen, anpassen und unterschreiben. Erst nach Freigabe Papierbelege vernichten.', { size: 9, gap: 5 });
    const blocks = [
      ['1. Allgemeines', `Betrieb: ______________________________   Inhaber/in: ______________________________\nAnschrift: ____________________________________________________________\nSteuerberater/in: _______________________   gültig ab: ____________\nNutzerkonto in der App: ${state.me.user.name} (${state.me.user.email})`],
      ['2. Anwendungsbereich', 'Erfasst werden eingehende Papierbelege des Betriebs (Kassenbons, Quittungen, Rechnungen). Nicht erfasst werden: ______________________ (z. B. Belege, die im Original aufbewahrt werden müssen).'],
      ['3. Verantwortlich', 'Für das Erfassen, die Kontrolle und die Vernichtung der Papierbelege ist verantwortlich: ______________________. Vertretung: ______________________.'],
      ['4. Ablauf', 'a) Belege werden zeitnah, spätestens innerhalb von ___ Tagen nach Eingang, mit der App "Haushaltsbuch Kantarci" (Bereich Belege-Archiv) fotografiert oder als Datei übernommen.\nb) Das Foto zeigt den ganzen Beleg, vollständig und gut lesbar (alle Ecken, Datum, Betrag, Aussteller). Die Datei wird im Original gespeichert (keine Verkleinerung).\nc) Belegdatum, Lieferant, Betrag, Kategorie und Zahlungsart werden erfasst und vor dem Speichern mit dem Papierbeleg verglichen; die Vollständigkeit wird bestätigt.\nd) Beim Speichern berechnet die App einen SHA-256-Fingerabdruck der Datei; der Zeitpunkt der Archivierung wird vom Server gesetzt. Jeder Beleg erhält eine laufende Nummer.\ne) Danach ist der Beleg gesperrt: Datei und Daten können nicht geändert oder gelöscht werden. Fehler werden als Korrektur mit Begründung erfasst, falsche Belege mit Begründung storniert; die Originalwerte bleiben erhalten.\nf) Nach erfolgreicher Erfassung und Sichtkontrolle wird der Papierbeleg ___________________ (z. B. nach Ablauf des Monats / nach Freigabe durch den Steuerberater) vernichtet.'],
      ['5. Technik und Speicherung', 'Die Dateien und Daten werden bei Supabase (Server in Frankfurt) gespeichert. Die Datenbank erlaubt für Archiv-Belege nur das Hinzufügen und Ansehen, nicht das Ändern oder Löschen. Die App ist privat entwickelt und keine zertifizierte Software. Zur Sicherung wird mindestens ___________ (z. B. monatlich) ein PDF mit allen Belegen des Zeitraums erzeugt und an folgendem Ort zusätzlich gespeichert: ______________________.'],
      ['6. Aufbewahrung und Zugriff', 'Die Belege werden für die gesetzliche Frist aufbewahrt (für Buchungsbelege in der Regel 8 Jahre; bitte mit dem Steuerberater prüfen). Bei einer Prüfung werden die PDF-Dateien und auf Wunsch die Originaldateien zur Verfügung gestellt.'],
      ['7. Kontrollen', 'Regelmäßig (z. B. monatlich) wird die Vollständigkeit geprüft und stichprobenartig mit "Echtheit prüfen" kontrolliert, ob die gespeicherten Dateien unverändert sind. Ergebnis und Datum werden notiert: ______________________.'],
      ['8. Datenschutz und Haftung', 'Die App bietet keinen besonderen Datenschutz (keine Ende-zu-Ende-Verschlüsselung, kein Vertrag zur Auftragsverarbeitung). Es werden keine Kundendaten oder besonders schutzwürdigen Daten gespeichert. Die Nutzung erfolgt auf eigene Gefahr; der Betreiber der App übernimmt keine Haftung.'],
      ['9. Unterschrift', '\nOrt, Datum: ______________________     Unterschrift: ______________________'],
    ];
    for (const [h, t] of blocks) { para(h, { bold: true, size: 11, gap: 1 }); t.split('\n').forEach((l) => para(l, { gap: 1.2 })); y += 2; }
    doc.save('Verfahrensdokumentation_Vorlage.pdf');
    toast('📝 Vorlage erstellt – bitte ausfüllen und mit dem Steuerberater abstimmen');
  } catch (err) { toast(err.message); }
});

// Druckbarer Nachweis über alle Jahre (im Browser „Als PDF speichern“)
function openZakatReport(z) {
  const w = window.open('', '_blank');
  if (!w) { toast('Bitte Pop-ups für diese Seite erlauben.'); return; }
  const rows = z.years.map((y) => `
    <h2>Zekât ${esc(y.label)}</h2>
    <p>Zu geben: <b>${fmt(y.due)}</b> · Gegeben: <b>${fmt(y.paid)}</b> · Offen: <b>${fmt(Math.max(0, y.remaining))}</b>
      ${y.fitre ? ` · Fitre: ${fmt(y.fitre)}` : ''}${y.sadaka ? ` · Sadaka: ${fmt(y.sadaka)}` : ''}</p>
    ${y.calc ? `<p class="small">Berechnung: ${CALC_FIELDS.filter(([k]) => y.calc[k]).map(([k, l]) => `${l} ${fmt(y.calc[k])}`).join(' · ')}${y.calc.nisab ? ` · Nisab ${fmt(y.calc.nisab)}` : ''}</p>` : ''}
    ${y.payments.length ? `<table><thead><tr><th>Datum</th><th>Art</th><th>Empfänger</th><th>Notiz</th><th>Beleg</th><th class="r">Betrag</th></tr></thead><tbody>
      ${y.payments.slice().reverse().map((p) => `<tr><td>${fmtDate(p.date)}</td><td>${ZAKAT_KIND[p.kind]}</td><td>${esc(p.recipient)}</td>
        <td>${esc(p.note)}</td><td>${p.files ? `${p.files} Beleg${p.files === 1 ? '' : 'e'}` : '–'}</td><td class="r">${fmt(p.amount)}</td></tr>`).join('')}
    </tbody></table>` : '<p class="small">Keine Zahlungen erfasst.</p>'}`).join('');
  w.document.write(`<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Zekât-Nachweis ${esc(state.me.user.name)}</title>
    <style>body{font-family:system-ui,sans-serif;color:#111;max-width:800px;margin:2rem auto;padding:0 1rem;line-height:1.4}
    h1{margin:0 0 .2rem}h2{margin:1.6rem 0 .3rem;border-bottom:2px solid #1f6f5c;padding-bottom:.2rem}
    table{width:100%;border-collapse:collapse;font-size:.9rem}th,td{text-align:left;padding:.35rem .3rem;border-bottom:1px solid #ddd}
    th{font-size:.8rem;color:#555}.r{text-align:right;white-space:nowrap}.small{font-size:.85rem;color:#444}
    .tot{background:#eef6f3;padding:.8rem 1rem;border-radius:8px;margin-top:1rem}@media print{button{display:none}}</style></head><body>
    <button onclick="print()" style="float:right;padding:.5rem 1rem">Drucken / als PDF speichern</button>
    <h1>Zekât-Nachweis</h1>
    <div class="small">${esc(state.me.user.name)} · erstellt am ${new Date().toLocaleDateString('de-DE')}</div>
    <div class="tot">Zekât gegeben (alle Jahre): <b>${fmt(z.totals.paid)}</b> von ${fmt(z.totals.due)}
      · noch offen: <b>${fmt(z.totals.open)}</b>${z.totals.fitre ? ` · Fitre: ${fmt(z.totals.fitre)}` : ''}${z.totals.sadaka ? ` · Sadaka: ${fmt(z.totals.sadaka)}` : ''}</div>
    ${rows}</body></html>`);
  w.document.close();
}

// ---------- Vermögen (nur Übersicht) ----------
const ASSET_ICON = { bargeld: '💶', konto: '🏦', gold: '🥇', silber: '🥈', aktien: '📈', krypto: '🪙', immobilie: '🏠', auto: '🚗', sonstiges: '📦' };
const PURITY = {
  gold: [[1, '24 Karat (999)'], [0.9167, '22 Karat (916)'], [0.875, '21 Karat (875)'], [0.75, '18 Karat (750)'],
    [0.585, '14 Karat (585)'], [0.375, '9 Karat (375)'], [0.333, '8 Karat (333)']],
  silber: [[1, 'Feinsilber (999)'], [0.925, 'Sterling (925)'], [0.9, '900'], [0.835, '835'], [0.8, '800']],
};
const purityLabel = (type, v) => (PURITY[type] || []).find(([p]) => Math.abs(p - v) < 0.001)?.[1].split(' (')[0] || `${Math.round(v * 1000)}`;
const fmtG = (g) => `${g.toLocaleString('de-DE', { maximumFractionDigits: 2 })} g`;
let assetCache = null;

async function renderAssets() {
  const a = await api('GET', '/api/assets');
  assetCache = a;
  const gramsOf = (t) => a.byType.find((x) => x.type === t)?.grams;
  $('#listSummary').innerHTML = `
    ${a.assets.length ? `<div class="summary-row">
      <div><small>Vermögen gesamt</small><strong>${fmt(a.totals.total)}</strong></div>
      <div><small>davon zählt für Zekât</small><strong>${fmt(a.totals.zakatable)}</strong></div>
      ${gramsOf('gold') ? `<div><small>Gold</small><strong>${fmtG(gramsOf('gold'))}</strong></div>` : ''}
    </div>` : ''}
    <div class="price-box">
      <div>🥇 Gold (24 K): <b>${a.prices.gold != null ? fmt(a.prices.gold) + '/g' : '–'}</b>
        · 🥈 Silber: <b>${a.prices.silber != null ? fmt(a.prices.silber) + '/g' : '–'}</b></div>
      ${a.nisab ? `<div class="muted small">Nisab (85 g Gold) = ${fmt(a.nisab)}${a.totals.zakatable >= a.nisab ? ' – du liegst darüber' : ' – du liegst darunter'}</div>` : ''}
      ${a.missingPrice ? '<div class="neg small">⚠ Bitte Grammpreis eintragen, damit Gold/Silber bewertet werden.</div>' : ''}
      <div class="price-actions">
        <button type="button" class="btn small" id="editPrices">Preise ändern</button>
        ${a.assets.length ? '<button type="button" class="btn small primary" id="zakatFromAssets">🧮 Zekât damit berechnen</button>' : ''}
      </div>
    </div>`;
  $('#listEmpty').hidden = a.assets.length > 0;
  const groups = a.byType.map((t) => `
    <li class="group-head"><span>${ASSET_ICON[t.type]} ${esc(t.label)}</span><span class="num">${t.grams != null ? fmtG(t.grams) + ' · ' : ''}${fmt(t.value)}</span></li>
    ${a.assets.filter((x) => x.type === t.type).map((x) => `
      <li data-id="${x.id}" class="${x.shared ? 'shared' : ''}">
        <div class="grow">
          <div class="title">${esc(x.name)}${shareBadge(x, 'assets', x.name)}</div>
          <div class="meta">${x.unit === 'g' ? `${fmtG(x.amount)} · ${purityLabel(x.type, x.purity ?? 1)}` : ''}${x.unit === 'g' ? ' · ' : ''}${x.zakat ? 'zählt für Zekât' : 'keine Zekât'}${x.files ? ` · <span class="clip">📎 ${x.files}</span>` : ''}</div>
          ${x.note ? `<div class="meta">${esc(x.note)}</div>` : ''}
        </div>
        <div class="row-actions">
          <strong class="num">${x.value == null ? '<span class="neg small">Preis fehlt</span>' : fmt(x.value)}</strong>
          <button type="button" class="btn small" data-amove="${x.id}">± Eintragen</button>
        </div>
        ${delBtn(`/api/assets/${x.id}`, x.name, 'Alle Zu- und Abgänge dazu werden auch gelöscht.')}
      </li>`).join('')}`).join('');
  $('#listBody').innerHTML = groups;
  $$('#listBody li[data-id]').forEach((li) => li.addEventListener('click', (e) => {
    const x = a.assets.find((y) => y.id === Number(li.dataset.id));
    if (e.target.closest('[data-amove]')) openAssetMoveDialog(x); else openAssetDialog(x);
  }));
  $('#editPrices').addEventListener('click', () => openPriceDialog(a.prices));
  $('#zakatFromAssets')?.addEventListener('click', async () => {
    const z = await api('GET', '/api/zakat');
    zakatCache = z;
    const year = String(new Date().getFullYear());
    openZakatYearDialog(z.years.find((y) => y.label === year), { autofill: true });
  });
}

function openPriceDialog(prices) {
  const v = (n) => n != null ? String(n).replace('.', ',') : '';
  openDialog({
    title: 'Aktuelle Grammpreise',
    html: `
      <label>Goldpreis pro Gramm, 24 Karat (€) <input name="gold" inputmode="decimal" value="${v(prices.gold)}" placeholder="z. B. 95,50"></label>
      <label>Silberpreis pro Gramm, Feinsilber (€) <input name="silver" inputmode="decimal" value="${v(prices.silber)}" placeholder="z. B. 1,05"></label>
      <div class="hint">Den aktuellen Preis findest du z. B. bei deiner Bank, einem Goldhändler oder Juwelier. Schmuck mit weniger Karat rechnet die App automatisch anteilig.</div>`,
    onSave: (d) => api('PUT', '/api/settings/prices', d),
  });
}

function openAssetDialog(item) {
  const isEdit = !!item;
  const types = assetCache?.types || {};
  let type = item?.type || 'konto';
  const qtyLabel = (t) => (types[t]?.unit === 'g'
    ? (isEdit && item.moves.length ? 'Anfangsmenge (g)' : 'Menge (Gramm)')
    : (isEdit && item.moves.length ? 'Anfangswert (€)' : 'Wert (€)'));
  const purityOptions = (t) => (PURITY[t] || []).map(([p, l]) =>
    `<option value="${p}" ${Math.abs((item?.purity ?? (t === 'gold' ? 0.9167 : 1)) - p) < 0.001 ? 'selected' : ''}>${l}</option>`).join('');
  openDialog({
    title: isEdit ? item.name : 'Vermögen hinzufügen',
    html: `
      ${shareField(item, 'assets', item?.name)}
      <label>Art <select name="type">${Object.entries(types).map(([k, t]) =>
        `<option value="${k}" ${k === type ? 'selected' : ''}>${ASSET_ICON[k]} ${t.label}</option>`).join('')}</select></label>
      <label>Bezeichnung <input name="name" required maxlength="120" value="${esc(item?.name ?? '')}" placeholder="z. B. Sparkasse Tagesgeld, Goldarmreifen"></label>
      <div class="row2">
        <label><span id="qtyLabel">${qtyLabel(type)}</span> <input name="quantity" inputmode="decimal" required value="${item ? String(item.quantity).replace('.', ',') : ''}" placeholder="0"></label>
        <label id="purityWrap" ${types[type]?.unit === 'g' ? '' : 'hidden'}>Feinheit <select name="purity">${purityOptions(type)}</select></label>
      </div>
      ${isEdit && item.moves.length ? `<div class="hint">Aktueller Stand: <b>${item.unit === 'g' ? fmtG(item.amount) : fmt(item.amount)}</b>${item.unit === 'g' && item.value != null ? ` = ${fmt(item.value)}` : ''}</div>` : ''}
      <label class="check"><input type="checkbox" name="zakat" ${(item ? item.zakat : types[type]?.zakat) ? 'checked' : ''}> Zählt für die Zekât</label>
      <div class="hint">Selbst genutztes Haus und Auto zählen normalerweise nicht. Im Zweifel bei der Gemeinde nachfragen.</div>
      <label>Notiz <input name="note" maxlength="300" value="${esc(item?.note ?? '')}" placeholder="optional, z. B. Schließfach, Depot bei …"></label>
      ${isEdit ? attWidget('asset', item.id, 'Belege (z. B. Kaufrechnung, Kontoauszug)') : filePicker('Belege (optional)')}
      ${isEdit && item.moves.length ? `<div class="subhead">Verlauf</div>
        <ul class="history">
          <li><span>Anfangsbestand</span><span class="num">${item.unit === 'g' ? fmtG(item.quantity) : fmt(item.quantity)}</span></li>
          ${item.moves.slice().reverse().map((m) => `<li>
            <span>${fmtDate(m.date)} · ${m.amount > 0 ? 'Zugang' : 'Abgang'}${m.note ? ' · ' + esc(m.note) : ''}</span>
            <span class="num ${m.amount > 0 ? 'pos' : 'neg'}">${m.amount > 0 ? '+' : '−'}${item.unit === 'g' ? fmtG(Math.abs(m.amount)) : fmt(Math.abs(m.amount))}
              <button type="button" class="x-btn" data-amdel="${m.id}" aria-label="Eintrag löschen">×</button></span>
          </li>`).join('')}
        </ul>` : ''}`,
    onOpen: (body) => {
      const sel = $('[name=type]', body);
      sel.addEventListener('change', () => {
        type = sel.value;
        $('#qtyLabel', body).textContent = qtyLabel(type);
        $('#purityWrap', body).hidden = types[type]?.unit !== 'g';
        $('[name=purity]', body).innerHTML = purityOptions(type);
        if (!isEdit) $('[name=zakat]', body).checked = !!types[type]?.zakat;
      });
      body.addEventListener('click', async (e) => {
        const del = e.target.closest('[data-amdel]');
        if (!del || !confirm('Diesen Eintrag löschen?')) return;
        await api('DELETE', `/api/asset-moves/${del.dataset.amdel}`);
        del.closest('li').remove(); attChanged = true;
      });
    },
    onSave: async (d) => {
      if (types[d.type]?.unit !== 'g') delete d.purity;
      if (isEdit) return api('PUT', `/api/assets/${item.id}`, d);
      const { id } = await api('POST', '/api/assets', d);
      await uploadPending('asset', id);
    },
    onDelete: isEdit && (() => api('DELETE', `/api/assets/${item.id}`)),
  });
}

function openAssetMoveDialog(asset) {
  const g = asset.unit === 'g';
  const show = (n) => (g ? fmtG(n) : fmt(n));
  openDialog({
    title: `${ASSET_ICON[asset.type]} ${asset.name}`,
    html: `
      ${reasonField(asset)}
      <p class="muted small" style="margin:0">Aktuell: <strong>${show(asset.amount)}</strong>${g && asset.value != null ? ` = ${fmt(asset.value)}` : ''}</p>
      <fieldset>
        <legend>Was ist passiert?</legend>
        <label class="radio"><input type="radio" name="direction" value="zugang" checked> Dazugekommen ${g ? '(z. B. gekauft, geschenkt bekommen)' : '(z. B. eingezahlt, gespart)'}</label>
        <label class="radio"><input type="radio" name="direction" value="abgang"> Weggegangen ${g ? '(z. B. verkauft, verschenkt)' : '(z. B. abgehoben, ausgegeben)'}</label>
        <label class="radio"><input type="radio" name="direction" value="stand"> Neuen Stand eintragen ${g ? '(z. B. nachgewogen)' : '(z. B. laut Kontoauszug)'}</label>
      </fieldset>
      <div class="row2">
        <label><span id="mvLabel">${g ? 'Menge (g)' : 'Betrag (€)'}</span> <input name="amount" inputmode="decimal" required placeholder="0"></label>
        <label>Datum <input type="date" name="date" required value="${todayIso()}"></label>
      </div>
      <label>Notiz <input name="note" maxlength="200" placeholder="optional, z. B. Hochzeitsgeschenk, Sparplan"></label>
      <div class="hint" id="mvAfter"></div>`,
    onOpen: (body) => {
      const update = () => {
        const dir = $('[name=direction]:checked', body).value;
        const amt = parseAmount($('[name=amount]', body).value);
        $('#mvLabel', body).textContent = dir === 'stand' ? (g ? 'Neuer Stand (g)' : 'Neuer Stand (€)') : (g ? 'Menge (g)' : 'Betrag (€)');
        const after = dir === 'stand' ? amt : dir === 'abgang' ? asset.amount - amt : asset.amount + amt;
        $('#mvAfter', body).innerHTML = amt ? `Danach: <strong>${show(Math.max(0, after))}</strong>` : '';
      };
      body.addEventListener('input', update); body.addEventListener('change', update); update();
    },
    onSave: async (d) => {
      if (d.direction === 'stand') {
        const delta = Math.round((parseAmount(d.amount) - asset.amount) * 100) / 100;
        if (!delta) return;
        d = { ...d, direction: delta > 0 ? 'zugang' : 'abgang', amount: String(Math.abs(delta)), note: d.note || 'Stand angepasst' };
      }
      await api('POST', `/api/assets/${asset.id}/moves`, d);
    },
  });
}

boot();
