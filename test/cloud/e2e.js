// Ende-zu-Ende-Test des Cloud-Modus: echte App im Browser, Supabase-Ersatz auf PGlite mit supabase/setup.sql
const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const assert = require('assert/strict');
const createBackend = require('./fake-backend');

const REPO = path.join(__dirname, '../..');
const OUT = process.env.SCREENSHOTS || ''; // optional: Ordner für Bildschirmfotos
const PUB = path.join(REPO, 'public');
const initSqlJs = require('sql.js');

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.pdf': 'application/pdf', '.css': 'text/css', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json' };
function staticServer() {
  return http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(PUB, p.replace(/^\/app\//, '/'));
    if (!f.startsWith(PUB) || !fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
}

(async () => {
  const backend = await createBackend(fs.readFileSync(path.join(REPO, 'supabase/setup.sql'), 'utf8'));
  const srv = staticServer().listen(0);
  // unter einem Unterordner ausliefern (wie GitHub Pages), damit relative Pfade geprüft werden
  const base = `http://localhost:${srv.address().port}/app/`;
  const browser = await chromium.launch();
  // Versionsdatei: standardmäßig dieselbe Version ohne Neuerungen; einzelne Tests simulieren ein Update
  const LOADED_VERSION = JSON.parse(fs.readFileSync(path.join(PUB, 'version.json'), 'utf8')).version;
  let serverVersion = { version: LOADED_VERSION, notes: [] };
  const errors = [];
  async function newPage(name) {
    const ctx = await browser.newContext({ viewport: { width: 400, height: 860 }, deviceScaleFactor: 2, locale: 'de-DE' });
    await ctx.exposeFunction('__sb', backend.handle);
    await ctx.route('**/config.js', (r) => r.fulfill({ contentType: 'text/javascript', body: "window.HAUSHALT_CONFIG = { supabaseUrl: 'https://test.supabase.co', supabaseKey: 'test' };" }));
    await ctx.route('**/version.json*', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(serverVersion) }));
    await ctx.route('**/vendor/supabase.js', (r) => r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(__dirname, 'fake-supabase-client.js'), 'utf8') }));
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${name} console: ${m.text()}`); });
    page.on('request', (r) => { if (r.url().includes('/api/')) errors.push(`${name}: Server-Anfrage im Cloud-Modus: ${r.url()}`); });
    await page.goto(base);
    return page;
  }
  const api = (page, m, u, b) => page.evaluate(([m, u, b]) => api(m, u, b), [m, u, b]);
  const apiErr = (page, m, u, b) => page.evaluate(([m, u, b]) => api(m, u, b).then(() => null, (e) => e.message), [m, u, b]);
  // wie ein Mensch: zurück zur Startseite und die Kachel antippen
  const go = async (page, tab) => {
    if (await page.isVisible('#backbar')) await page.click('#backbar .back-btn');
    if (tab === 'overview') return page.waitForSelector('#tiles [data-tile]');
    await page.waitForSelector(`#tiles [data-tile=${tab}]`);
    await page.click(`#tiles [data-tile=${tab}]`);
    await page.waitForSelector('#backbar:not([hidden])');
  };
  const shot = (page, name, full = false) => (OUT ? page.screenshot({ path: path.join(OUT, name), fullPage: full }) : null);
  const userDb = async (email) => {
    const SQL = await initSqlJs();
    const u = backend.users.get(email);
    const r = await backend.pg.query('select data, version from public.user_data where user_id = $1', [u.id]);
    return { db: new SQL.Database(Buffer.from(r.rows[0].data, 'base64')), version: r.rows[0].version };
  };

  // ---------- 1. Fatih registriert sich über das Formular ----------
  const fatih = await newPage('fatih');
  await fatih.waitForSelector('#auth:not([hidden])');
  await shot(fatih, 'cloud-1-anmeldung.png');
  await fatih.click('[data-auth-tab=register]');
  await fatih.fill('#registerForm [name=name]', 'Fatih');
  await fatih.fill('#registerForm [name=email]', 'fatih@example.com');
  await fatih.fill('#registerForm [name=password]', 'geheim123');
  await fatih.fill('#registerForm [name=householdName]', 'Familie Kantarci');
  await fatih.click('#registerForm button[type=submit]');
  await fatih.waitForSelector('#noticeDlg[open]');
  assert.match(await fatih.textContent('#noticeDlg'), /eigene Gefahr[\s\S]*keine Haftung/i);
  assert.equal(await fatih.isDisabled('#noticeOk'), true, 'ohne Häkchen nicht möglich');
  await fatih.waitForTimeout(300);
  await shot(fatih, 'cloud-14-hinweis.png');
  await fatih.click('#noticeCancel');
  assert.equal(backend.users.has('fatih@example.com'), false, 'Abbrechen legt kein Konto an');
  await fatih.click('#registerForm button[type=submit]');
  await fatih.check('#noticeAccept');
  await fatih.click('#noticeOk');
  await fatih.waitForSelector('#app:not([hidden])');
  assert.ok(backend.users.get('fatih@example.com').meta.accepted_terms_v3, 'Zustimmung gespeichert');
  assert.equal(await fatih.isVisible('#noticeDlg'), false, 'nach der Registrierung nicht noch einmal');
  const me = await api(fatih, 'GET', '/api/me');
  assert.equal(me.household.name, 'Familie Kantarci');
  assert.equal(me.user.name, 'Fatih');
  assert.match(me.household.inviteCode, /^[A-Z2-9]{8}$/);

  // ---------- 2. Daten eintragen, Berechnung wie beim Server ----------
  await api(fatih, 'POST', '/api/incomes', { name: 'Gehalt', amount: '3000', interval: 1 });
  await api(fatih, 'POST', '/api/fixed', { name: 'Hausabtrag', category: 'Kredit / Abtrag', amount: '1200', interval: 1, share: '50' });
  await api(fatih, 'POST', '/api/fixed', { name: 'Urlaub', category: 'Urlaub', amount: '2400', interval: 12, share: 100 });
  await api(fatih, 'POST', '/api/fixed', { name: 'Einkaufen', category: 'Einkaufen & Lebensmittel', amount: '450', interval: 1, kind: 'budget' });
  await api(fatih, 'POST', '/api/fixed', { name: 'Auto-Verschleiß', category: 'Auto & Verschleiß', amount: '80', interval: 1, kind: 'budget' });
  for (const [d, shop, c, a] of [['2026-11-03', 'Lidl', 'Einkaufen & Lebensmittel', '87,40'], ['2026-11-08', 'vinted', 'Kleidung & Shopping', '24'],
    ['2026-11-10', 'eBay', 'Sonstiges', '39,90'], ['2026-11-12', 'PayPal', 'Sonstiges', '19,99'], ['2026-11-15', 'Rewe', 'Einkaufen & Lebensmittel', '112,30'],
    ['2026-11-18', 'Tankstelle', 'Auto & Verschleiß', '70'], ['2026-11-19', 'Vinted', 'Kleidung & Shopping', '15']])
    await api(fatih, 'POST', '/api/entries', { kind: 'mehr', date: d, shop, category: c, amount: a });
  const s = await api(fatih, 'GET', '/api/summary?month=2026-11');
  assert.equal(s.income, 3000);
  assert.equal(s.fixedTotal, 800);
  assert.equal(s.budgetTotal, 530);
  assert.equal(s.spent, 368.59);
  assert.equal(s.available, 1571.11);
  const st = await api(fatih, 'GET', '/api/stats?month=2026-11');
  assert.equal(st.byShop.find((x) => x.name === 'vinted').total, 39, 'gleicher Händler trotz anderer Schreibweise');
  assert.equal((await apiErr(fatih, 'POST', '/api/entries', { kind: 'mehr', date: 'gestern', category: 'Sonstiges', amount: 5 })), 'Datum ist ungültig.');

  // ---------- 3. Schulden mit Teilzahlung, Löschen samt Zahlungen ----------
  const { id: debtId } = await api(fatih, 'POST', '/api/debts', { direction: 'schuld', person: 'Bank', title: 'Küche', amount: '3000', monthly_rate: '150' });
  await api(fatih, 'POST', `/api/debts/${debtId}/payments`, { type: 'zahlung', date: '2026-11-01', amount: '150', book: 'on' });
  const { id: recvId } = await api(fatih, 'POST', '/api/debts', { direction: 'forderung', person: 'Ahmet', amount: '500' });
  await api(fatih, 'POST', `/api/debts/${recvId}/payments`, { type: 'zahlung', date: '2026-11-15', amount: '200' });
  let debts = await api(fatih, 'GET', '/api/debts');
  assert.equal(debts.find((d) => d.id === debtId).remaining, 2850);
  assert.equal(debts.find((d) => d.id === recvId).remaining, 300);
  const { id: tmpDebt } = await api(fatih, 'POST', '/api/debts', { direction: 'schuld', person: 'Test', amount: '10' });
  await api(fatih, 'POST', `/api/debts/${tmpDebt}/payments`, { type: 'zahlung', date: '2026-11-01', amount: '5' });
  await api(fatih, 'DELETE', `/api/debts/${tmpDebt}`);

  // ---------- 4. Geburtstag, Zekât, Vermögen ----------
  const { id: bId } = await api(fatih, 'POST', '/api/birthdays', { name: 'Mama', day: 14, month: 12, year: 1965 });
  await api(fatih, 'PUT', `/api/birthdays/${bId}/gift`, { year: 2026, idea: 'Blumen', budget: '40' });
  const { id: zy } = await api(fatih, 'POST', '/api/zakat/years', { label: '2026', due: '1200' });
  await api(fatih, 'POST', `/api/zakat/years/${zy}/payments`, { kind: 'zekat', date: '2026-03-20', amount: '500', recipient: 'Moschee' });
  await api(fatih, 'PUT', '/api/settings/prices', { gold: '125', silver: '1,40' });
  await api(fatih, 'POST', '/api/assets', { type: 'gold', name: 'Armreif', quantity: '40', purity: '0.9167', zakat: 'on' });
  await api(fatih, 'POST', '/api/assets', { type: 'konto', name: 'Tagesgeld', quantity: '8500', zakat: 'on' });
  const z = await api(fatih, 'GET', '/api/zakat');
  assert.equal(z.totals.open, 700);
  const as = await api(fatih, 'GET', '/api/assets');
  assert.equal(as.totals.total, 8500 + 4583.5);

  // ---------- 5. Beleg-Foto hochladen, anzeigen, mit Ausgabe löschen ----------
  const entries = await api(fatih, 'GET', '/api/entries?month=2026-11');
  const lidl = entries.find((e) => e.shop === 'Lidl');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  await fatih.evaluate(async ([id, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await Cloud.upload('entry', id, new File([bytes], 'kassenbon.png', { type: 'image/png' }));
    await Cloud.upload('entry', id, new File([bytes], 'kassenbon2.png', { type: 'image/png' }));
  }, [lidl.id, png]);
  const fakeErr = await fatih.evaluate((id) => Cloud.upload('entry', id, new File(['hallo'], 'x.png', { type: 'image/png' })).then(() => null, (e) => e.message), lidl.id);
  assert.equal(fakeErr, 'Dateiinhalt passt nicht zum Dateityp.');
  const atts = await api(fatih, 'GET', `/api/attachments?type=entry&id=${lidl.id}`);
  assert.equal(atts.length, 2);
  assert.ok(atts[0].url.startsWith('data:image/png'), 'Beleg hat Link');
  assert.equal((await api(fatih, 'GET', '/api/entries?month=2026-11')).find((e) => e.id === lidl.id).files, 2);
  const storedBefore = [...backend.files.values()].filter(Boolean).length;
  assert.equal(storedBefore, 2);

  // ---------- 6. Partnerin tritt mit Einladungslink bei ----------
  const frau = await newPage('frau');
  await frau.goto(`${base}?code=${me.household.inviteCode}`);
  await frau.waitForSelector('#registerForm:not([hidden])');
  assert.equal(await frau.inputValue('#registerForm [name=inviteCode]'), me.household.inviteCode);
  await frau.fill('#registerForm [name=name]', 'Partnerin');
  await frau.fill('#registerForm [name=email]', 'frau@example.com');
  await frau.fill('#registerForm [name=password]', 'geheim456');
  await frau.click('#registerForm button[type=submit]');
  await frau.check('#noticeAccept');
  await frau.click('#noticeOk');
  await frau.waitForSelector('#app:not([hidden])');
  assert.equal(new URL(frau.url()).search, '', 'Code aus der Adresse entfernt');
  assert.equal(new URL(frau.url()).pathname, '/app/', 'bleibt im Unterordner');
  await api(frau, 'POST', '/api/incomes', { name: 'Gehalt', amount: '2000', interval: 1 });
  await api(frau, 'POST', '/api/fixed', { name: 'Hausabtrag', category: 'Kredit / Abtrag', amount: '1200', interval: 1, share: '50' });
  assert.equal((await api(frau, 'GET', '/api/debts')).length, 0, 'Partnerin sieht meine Schulden nicht');
  assert.equal((await api(frau, 'GET', '/api/me')).members.length, 2);
  // Fatih: Summen werden verzögert veröffentlicht -> kurz warten
  await fatih.waitForTimeout(2000); await frau.waitForTimeout(2000);
  const hh = await api(frau, 'GET', '/api/household?month=2026-11');
  assert.deepEqual(hh.members.map((m) => [m.name, m.isMe]), [['Fatih', false], ['Partnerin', true]]);
  const fNow = (await api(fatih, 'GET', '/api/summary?month=2026-11')).available;
  assert.equal(fNow, 1571.11 - 150, 'gebuchte Rate zählt als Ausgabe');
  assert.equal(hh.members[0].available, fNow, 'Partnerin sieht meine Monatssumme');
  assert.equal(hh.members[1].available, 1400);
  assert.equal(hh.total.available, Math.round((fNow + 1400) * 100) / 100);
  assert.equal((await api(frau, 'GET', '/api/household?month=2027-06')).members[0].income, 3000, 'zukünftiger Monat');
  // Partnerin kann meinen Beleg nicht laden
  const leak = await frau.evaluate(async (paths) => {
    const sbc = window.supabase.createClient();
    return (await sbc.storage.from('belege').createSignedUrls(paths, 60)).data.map((x) => x.signedUrl);
  }, (await userDb('fatih@example.com')).db.exec('select file_path from attachments')[0].values.map((v) => v[0]));
  assert.deepEqual(leak, [null, null]);

  // ---------- 6b. Nutzer-Übersicht nur für den Besitzer, Hinweis für bestehende Konten ----------
  await frau.click('[data-tab=account]');
  await frau.waitForSelector('section[data-view=account]:not([hidden])');
  assert.equal(await frau.isVisible('#adminCard'), false, 'Partnerin sieht keine Übersicht');
  assert.match(await apiErr(frau, 'GET', '/api/admin/users'), /Nur für den Besitzer/);
  await backend.pg.query(`select public.make_admin('fatih@example.com')`);
  await fatih.reload();
  await fatih.waitForSelector('#app:not([hidden])');
  await fatih.click('[data-tab=account]');
  await fatih.waitForSelector('#adminList li .title');
  const adminText = await fatih.textContent('#adminCard');
  assert.ok(adminText.includes('Fatih') && adminText.includes('Partnerin') && adminText.includes('frau@example.com'), adminText);
  assert.ok(!/€/.test(await fatih.textContent('#adminList')), 'keine Beträge in der Übersicht');
  assert.match(await fatih.textContent('#adminStats'), /Konten\s*2/);
  assert.match(await fatih.textContent('#adminStats'), /Aktiv \(7 Tage\)\s*2/);
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-15-nutzer-uebersicht.png');
  await go(fatih, 'overview');
  // bestehendes Konto ohne Zustimmung (neue Bedingungen): einmal akzeptieren – oder ablehnen und abmelden
  const resetTerms = () => frau.evaluate(() => { const s = JSON.parse(localStorage.getItem('fake-sb-session')); s.user.user_metadata.accepted_terms_v3 = null; localStorage.setItem('fake-sb-session', JSON.stringify(s)); Object.keys(localStorage).filter((k) => k.startsWith('nutzungsbedingungen-')).forEach((k) => localStorage.setItem(k, '0')); });
  backend.users.get('frau@example.com').meta.accepted_terms_v3 = null;
  await resetTerms();
  await frau.reload();
  await frau.waitForSelector('#noticeDlg[open]');
  assert.match(await frau.textContent('#noticeCancel'), /Ablehnen und abmelden/);
  await frau.click('#noticeCancel');
  await frau.waitForSelector('#auth:not([hidden])');
  assert.equal(backend.users.get('frau@example.com').meta.accepted_terms_v3, null, 'abgelehnt -> nicht gespeichert');
  await frau.fill('#loginForm [name=email]', 'frau@example.com');
  await frau.fill('#loginForm [name=password]', 'geheim456');
  await frau.click('#loginForm button[type=submit]');
  await frau.waitForSelector('#noticeDlg[open]');
  await frau.check('#noticeAccept');
  await frau.click('#noticeOk');
  await frau.waitForFunction(() => !document.querySelector('#noticeDlg').open);
  await frau.waitForTimeout(300);
  assert.ok(backend.users.get('frau@example.com').meta.accepted_terms_v3, 'gespeichert');
  await frau.reload();
  await frau.waitForSelector('#app:not([hidden])');
  await frau.waitForTimeout(300);
  assert.equal(await frau.isVisible('#noticeDlg'), false, 'danach nicht mehr');

  // ---------- 6c. Update-Hinweis und „Neu in dieser Version“ ----------
  assert.equal(await fatih.isVisible('#updateBar'), false);
  serverVersion = { version: '2099.01.01', notes: ['Etwas Neues'] }; // auf Netlify liegt eine neuere Version
  // zurück in die App: neue Version wird automatisch geladen (einmal) – hier bleibt die geladene Seite alt,
  // also erscheint danach der Hinweis zum Antippen (Schutz gegen Endlosschleife)
  await fatih.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await fatih.waitForEvent('load');
  await fatih.waitForSelector('#updateBar:not([hidden])');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-16-update-verfuegbar.png');
  // nach dem Neuladen ist die neue Version da: einmal zeigen, was neu ist
  serverVersion = { version: LOADED_VERSION, notes: ['📷 Kassenbon scannen', '🔔 Update-Hinweis'] };
  await fatih.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('version-gesehen-')).forEach((k) => localStorage.removeItem(k)));
  await fatih.click('#updateBar');
  await fatih.waitForSelector('#newsDlg[open]');
  assert.match(await fatih.textContent('#newsList'), /Kassenbon scannen.*Update-Hinweis/s);
  assert.equal(await fatih.isVisible('#updateBar'), false, 'aktuelle Version: kein Update-Hinweis');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-17-neu-in-version.png');
  await fatih.click('#newsOk');
  await fatih.reload();
  await fatih.waitForSelector('#app:not([hidden])');
  await fatih.waitForTimeout(400);
  assert.equal(await fatih.isVisible('#newsDlg'), false, 'nur einmal');
  serverVersion = { version: LOADED_VERSION, notes: [] };

  // ---------- 6d. Gemeinsame Kasse ----------
  const realNow = new Date();
  const curYm = `${realNow.getFullYear()}-${String(realNow.getMonth() + 1).padStart(2, '0')}`;
  const nextD = new Date(realNow.getFullYear(), realNow.getMonth() + 1, 1);
  const nextYm = `${nextD.getFullYear()}-${String(nextD.getMonth() + 1).padStart(2, '0')}`;
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  await fatih.waitForSelector('#potEmpty:not([hidden])');
  await fatih.click('#potTemplate');
  await fatih.waitForFunction(() => document.querySelectorAll('#potList .pot').length === 3);
  assert.match(await fatih.textContent('#kasseTotals'), /Noch übrig\s*400,00/);
  // Partnerin sieht dieselben Kassen und scannt einen Tankbeleg -> landet automatisch in „Tanken“
  await frau.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  await frau.waitForFunction(() => document.querySelectorAll('#potList .pot').length === 3);
  const dd = `${String(realNow.getDate()).padStart(2, '0')}.${String(realNow.getMonth() + 1).padStart(2, '0')}.${realNow.getFullYear()}`;
  const tankPage = await browser.newPage({ viewport: { width: 640, height: 520 } });
  await tankPage.setContent(`<body style="margin:0;background:#fff"><pre style="font:26px/1.45 'DejaVu Sans Mono',monospace;color:#111;padding:24px;margin:0">
     ARAL Tankstelle
   Hauptstrasse 1

Super E10   34,17 l
--------------------------
SUMME EUR            61,50
Geg. EC-Karte        61,50

${dd}      17:12
</pre></body>`);
  const tankPng = await tankPage.screenshot();
  await tankPage.close();
  await frau.click('#fab');
  const [ch2] = await Promise.all([frau.waitForEvent('filechooser'), frau.click('[data-qa=scan]')]);
  await ch2.setFiles({ name: 'tanken.png', mimeType: 'image/png', buffer: tankPng });
  await frau.waitForFunction(() => /Erkannt/.test(document.querySelector('[data-scan-status]').textContent), null, { timeout: 180000 });
  await frau.waitForFunction(() => { const s = document.querySelector('#dlgBody [name=paid_from]'); return s && s.selectedOptions[0].textContent.includes('Tanken'); });
  assert.equal(await frau.inputValue('#dlgBody [name=amount]'), '61,50');
  assert.equal(await frau.isVisible('#dlgBody [data-kind-box]'), false, 'bei Kasse keine Art-Auswahl');
  await frau.waitForTimeout(250);
  await shot(frau, 'cloud-19-kasse-scan.png');
  await frau.click('#dlgForm button[type=submit]');
  await frau.waitForSelector('#dlg', { state: 'hidden' });
  await frau.waitForFunction(() => document.querySelector('#potList').textContent.includes('Aral'));
  assert.equal((await api(frau, 'GET', '/api/entries?month=' + curYm)).some((e) => e.amount === 61.5), false, 'nicht in den privaten Ausgaben');
  // Besitzer sieht den Abzug, wer es war und den Kassenbon
  await fatih.evaluate(() => render());
  await fatih.waitForFunction(() => document.querySelector('#potList').textContent.includes('Aral'));
  const k1 = await api(fatih, 'GET', `/api/pots?month=${curYm}`);
  const tank = k1.pots.find((p) => p.name === 'Tanken');
  assert.equal(tank.available, 138.5);
  assert.equal(tank.entries[0].who, 'Partnerin');
  assert.ok(tank.entries[0].url.startsWith('data:image/'), 'Kassenbon für den Haushalt sichtbar');
  assert.equal(k1.totals.available, 338.5);
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-20-kasse.png', true);
  // Reichen die Budgets? (gemeinsame Budgets erscheinen in der Auswertung)
  await fatih.evaluate((m) => { state.month = m; switchTab('stats'); }, curYm);
  await fatih.waitForFunction(() => document.querySelector('#budgetCheck').textContent.includes('Tanken'));
  assert.match(await fatih.textContent('#budgetCheck'), /gemeinsam/);
  assert.equal(await fatih.$$eval('#budgetCheck .mb', (els) => els.length >= 6), true);
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  // nächster Monat: Rest wird übertragen
  const k2 = await api(fatih, 'GET', `/api/pots?month=${nextYm}`);
  const tank2 = k2.pots.find((p) => p.name === 'Tanken');
  assert.equal(tank2.carryIn, 138.5);
  assert.equal(tank2.available, 338.5);
  // in der Ansicht des nächsten Monats steht der Übertrag als eigene Zeile mit Vermerk
  await fatih.evaluate((m) => { state.month = m; render(); }, nextYm);
  await fatih.waitForFunction(() => /Übertrag aus/.test(document.querySelector('#potList').textContent));
  assert.match(await fatih.textContent('#potList .pot-entries li.carry'), /Rest aus dem Vormonat[\s\S]*\+138,50/);
  await fatih.waitForTimeout(250);
  if (OUT) await fatih.locator('#potList .pot').first().screenshot({ path: path.join(OUT, 'cloud-25-uebertrag.png') });
  await fatih.evaluate((m) => { state.month = m; render(); }, curYm);
  await fatih.waitForFunction(() => document.querySelector('#potList').textContent.includes('Aral'));
  // Betrag ab nächstem Monat ändern: dieser Monat bleibt gleich
  const eink = k1.pots.find((p) => p.name === 'Einkaufen');
  await api(fatih, 'PUT', `/api/pots/${eink.id}`, { name: 'Einkaufen', icon: '🛒', amount: '180', carryover: 'on', categories: eink.categories.join('|'), month: nextYm });
  assert.equal((await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Einkaufen').amount, 150);
  assert.equal((await api(fatih, 'GET', `/api/pots?month=${nextYm}`)).pots.find((p) => p.name === 'Einkaufen').available, 330);
  // „−“: Ausgabe der Kasse löschen -> Betrag zurück
  fatih.once('dialog', (d) => d.accept());
  await fatih.click('#potList .pot-entries .del-btn');
  await fatih.waitForFunction(() => !document.querySelector('#potList').textContent.includes('Aral'));
  assert.equal((await api(fatih, 'GET', `/api/pots?month=${curYm}`)).totals.available, 400);
  await fatih.evaluate(() => { state.month = '2026-11'; switchTab('overview'); });
  await frau.evaluate(() => { state.month = '2026-11'; switchTab('overview'); });

  // ---------- 6d2. PDF-Rechnung auswählen: Text wird aus der PDF gelesen, Budget „Tanken“ gewählt ----------
  const pdfPage = await browser.newPage();
  await pdfPage.setContent(`<body style="font-family:sans-serif;padding:40px">
    <h2>Shell Deutschland GmbH</h2><p>Rechnung Nr. 4711<br>Rechnungsdatum: ${dd}</p>
    <table><tr><td>Super E10 38,20 l</td><td>72,40 €</td></tr></table>
    <p>Rechnungsbetrag inkl. MwSt. 72,40 €</p><p>enthaltene MwSt. 19 % 11,56 €</p></body>`);
  const invoicePdf = await pdfPage.pdf({ format: 'A4' });
  await pdfPage.close();
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  await fatih.click('#fab');
  const [ch3] = await Promise.all([fatih.waitForEvent('filechooser'), fatih.click('[data-qa=scanpick]')]);
  assert.equal(await ch3.element().evaluate((el) => el.hasAttribute('capture')), false, 'Auswahl statt Kamera (Screenshots, PDFs)');
  await ch3.setFiles({ name: 'rechnung.pdf', mimeType: 'application/pdf', buffer: invoicePdf });
  await fatih.waitForFunction(() => /Erkannt|nichts sicher|nicht geklappt|nicht geladen/.test(document.querySelector('[data-scan-status]').textContent), null, { timeout: 60000 });
  assert.match(await fatih.textContent('[data-scan-status]'), /Erkannt: Betrag, Geschäft, Datum/);
  assert.equal(await fatih.inputValue('#dlgBody [name=amount]'), '72,40');
  assert.equal(await fatih.inputValue('#dlgBody [name=shop]'), 'Shell');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=paid_from]').selectedOptions[0].textContent.includes('Tanken'));
  assert.equal((await fatih.$$('#dlgBody [data-pending] .att-thumb')).length, 1, 'PDF als Beleg angehängt');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-26-pdf-rechnung.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#potList').textContent.includes('Shell'));
  const tankPdf = (await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Tanken');
  const shellEntry = tankPdf.entries.find((e) => e.shop === 'Shell');
  assert.equal(shellEntry.amount, 72.4);
  assert.equal(shellEntry.fileType, 'application/pdf');
  fatih.once('dialog', (d) => d.accept());
  await fatih.click(`#potList .del-btn[data-del="/api/pot-entries/${shellEntry.id}"]`);
  await fatih.waitForFunction(() => !document.querySelector('#potList').textContent.includes('Shell'));

  // ---------- 6d3. Sprachassistent: „Am 2. … 72 € bei Tanken und 12,50 Döner“, Frage, neues Budget ----------
  const mm = curYm.slice(5, 7);
  const openVoice = async () => {
    await fatih.click('#fab');
    await fatih.click('[data-qa=voice]');
    await fatih.waitForSelector('#dlg[open] [name=say]');
  };
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'variabel'; switchTab('kosten'); }, curYm);
  await openVoice();
  assert.equal(await fatih.evaluate(() => document.activeElement?.name), 'say', 'Tastatur gleich offen');
  assert.equal(await fatih.isVisible('#dlgForm button[type=submit]'), false, 'erst nach dem Sprechen');
  await fatih.fill('#dlgBody [name=say]', `Bitte am 2.${mm}. 72 € bei Tanken und 12,50 Döner`);
  await fatih.waitForFunction(() => document.querySelectorAll('#dlgBody .voice-card').length === 2);
  const tankVoice = (await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Tanken');
  await fatih.waitForFunction((id) => document.querySelector('#dlgBody [name=v0_where]').value === `pot:${id}`, tankVoice.id);
  assert.equal(await fatih.inputValue('#dlgBody [name=v0_amount]'), '72');
  assert.equal(await fatih.inputValue('#dlgBody [name=v0_date]'), `${curYm}-02`);
  // Döner: in ein Budget, dem „Essen gehen“ zugeordnet ist – sonst eigenes Geld mit dieser Kategorie
  const essenPot = (await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.active && p.categories.includes('Essen gehen & Lieferdienste'));
  assert.equal(await fatih.inputValue('#dlgBody [name=v1_where]'), essenPot ? `pot:${essenPot.id}` : 'own:Essen gehen & Lieferdienste');
  await fatih.selectOption('#dlgBody [name=v1_where]', 'own:Essen gehen & Lieferdienste'); // selbst umstellen geht
  assert.equal(await fatih.inputValue('#dlgBody [name=v1_amount]'), '12,50');
  assert.equal(await fatih.inputValue('#dlgBody [name=v1_date]'), `${curYm}-02`, 'Datum gilt für beide');
  assert.match(await fatih.textContent('#dlgForm button[type=submit]'), /Alle 2 eintragen/);
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-29-sprachassistent.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('2 Einträge gespeichert'));
  const tankAfter = (await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Tanken');
  const voicePot = tankAfter.entries.find((e) => e.amount === 72 && e.note === 'Tanken');
  assert.ok(voicePot, 'vom Budget Tanken abgezogen');
  const doener = (await api(fatih, 'GET', `/api/entries?month=${curYm}`)).find((e) => e.note === 'Döner');
  assert.deepEqual([doener.amount, doener.category, doener.date, doener.kind], [12.5, 'Essen gehen & Lieferdienste', `${curYm}-02`, 'mehr']);
  // Frage
  await openVoice();
  await fatih.fill('#dlgBody [name=say]', 'Wie viel ist noch bei Tanken?');
  await fatih.waitForFunction(() => /noch .*übrig/.test(document.querySelector('#dlgBody .voice-card.ask')?.textContent || ''));
  assert.match(await fatih.textContent('#dlgBody .voice-card.ask'), new RegExp(`Tanken.*noch\\s${tankAfter.available.toFixed(2).replace('.', ',')}`));
  assert.equal(await fatih.isVisible('#dlgForm button[type=submit]'), false, 'Frage: nichts zu speichern');
  // ohne Betrag: nachfragen
  await fatih.fill('#dlgBody [name=say]', 'Tanken');
  await fatih.waitForSelector('#dlgBody [name=v0_amount].missing');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForFunction(() => document.querySelector('#dlgError').textContent.includes('Betrag'));
  // neues Budget
  await fatih.fill('#dlgBody [name=say]', 'Lege ein Budget Urlaub mit 300 € im Monat an');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=v0_name]')?.value === 'Urlaub');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  const urlaub = (await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Urlaub');
  assert.deepEqual([urlaub.amount, urlaub.icon, urlaub.categories], [300, '✈️', ['Urlaub']]);
  await api(fatih, 'DELETE', `/api/pots/${urlaub.id}`);
  await api(fatih, 'DELETE', `/api/pot-entries/${voicePot.id}`);
  await api(fatih, 'DELETE', `/api/entries/${doener.id}`);

  // ---------- 6e. Kategorie aus freiem Text erkennen ----------
  await fatih.click('#fab');
  await fatih.click('[data-qa=ausgabe]');
  await fatih.waitForSelector('#dlg[open]');
  await fatih.fill('#dlgBody [name=note]', 'Auto heile machen');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=category]').value === 'Auto & Verschleiß');
  assert.match(await fatih.textContent('#dlgBody [data-auto-cat]'), /Erkannt: Auto & Verschleiß/);
  // und die passende gemeinsame Kasse (Tanken hat „Auto & Verschleiß“)
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=paid_from]').selectedOptions[0].textContent.includes('Tanken'));
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-21-text-erkannt.png');
  await fatih.click('#dlgCancel');
  // Fixkosten: Name „Kfz-Steuer“ -> Auto
  await fatih.click('#fab');
  await fatih.click('[data-qa=fix]');
  await fatih.fill('#dlgBody [name=name]', 'Kita Gebühr');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=category]').value === 'Kinder');
  await fatih.click('#dlgCancel');

  // ---------- 6e2. Topf „Auto“: Text wird dem Topf mit passendem Namen zugeordnet, Minus wird übertragen ----------
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  await fatih.waitForSelector('#potList .pot');
  await fatih.click('#potAdd');
  await fatih.waitForSelector('#dlg[open]');
  await fatih.fill('#dlgBody [name=name]', 'Auto');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=categories][value="Auto & Verschleiß"]').checked, null, { timeout: 5000 });
  await fatih.selectOption('#dlgBody [name=icon]', '💰');
  await fatih.fill('#dlgBody [name=amount]', '100');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelectorAll('#potList .pot').length === 4);
  await fatih.click('#fab');
  await fatih.click('[data-qa=ausgabe]');
  await fatih.fill('#dlgBody [name=note]', 'Auto wieder fit gemacht');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=paid_from]').selectedOptions[0].textContent.includes('Auto ('));
  await fatih.fill('#dlgBody [name=amount]', '250');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => /150,00\s€ überschritten/.test(document.querySelector('#potList').textContent));
  assert.match(await fatih.textContent('#potList'), /Achtet mehr darauf oder passt das Budget an/);
  const autoNext = (await api(fatih, 'GET', `/api/pots?month=${nextYm}`)).pots.find((p) => p.name === 'Auto');
  assert.equal(autoNext.carryIn, -150, 'Minus wird in den nächsten Monat übertragen');
  assert.equal(autoNext.available, -50);
  // von Hand korrigieren, mit Grund
  const autoCard = await fatih.$$eval('#potList .pot', (cards) => cards.findIndex((c) => c.querySelector('.title').textContent.includes('Auto')));
  await fatih.click(`#potList .pot:nth-child(${autoCard + 1}) [data-pot-fix]`);
  await fatih.waitForSelector('#dlg[open]');
  await fatih.fill('#dlgBody [name=amount]', '50');
  await fatih.click('#dlgForm button[type=submit]');
  assert.equal(await fatih.$eval('#dlgBody [name=note]', (el) => el.validity.valueMissing), true, 'Grund ist Pflicht');
  await fatih.fill('#dlgBody [name=note]', 'Werkstatt hat 50 € Rabatt erstattet');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#potList').textContent.includes('Korrektur: Werkstatt hat 50'));
  assert.equal((await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Auto').available, -100);
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-23-auto-ueberschritten.png', true);
  // Budget ab nächstem Monat erhöhen, mit Grund -> Verlauf
  const autoPot = (await api(fatih, 'GET', `/api/pots?month=${nextYm}`)).pots.find((p) => p.name === 'Auto');
  await api(fatih, 'PUT', `/api/pots/${autoPot.id}`, { name: 'Auto', icon: '💰', amount: '200', carryover: 'on', categories: autoPot.categories.join('|'), month: nextYm, reason: 'Auto ist älter, mehr Reparaturen' });
  await fatih.evaluate((m) => { state.month = m; render(); }, nextYm);
  await fatih.waitForFunction(() => document.querySelectorAll('#potList .pot').length === 4);
  await fatih.click(`#potList .pot:nth-child(${autoCard + 1}) [data-pot-edit]`);
  await fatih.waitForSelector('#dlg[open] .history');
  assert.match(await fatih.textContent('#dlgBody .history'), /Auto ist älter, mehr Reparaturen/);
  await fatih.click('#dlgCancel');
  // Topf „Auto“ wieder entfernen, damit die weiteren Prüfungen unverändert bleiben
  await api(fatih, 'DELETE', `/api/pots/${autoPot.id}`);
  await fatih.evaluate((m) => { state.month = m; render(); }, curYm);

  // ---------- 6e3. Eigene Töpfe der Partnerin; App lernt, was wohin gehört ----------
  const newPot = async (page, name, amount) => {
    await page.click('#potAdd');
    await page.waitForSelector('#dlg[open]');
    await page.fill('#dlgBody [name=name]', name);
    await page.fill('#dlgBody [name=amount]', amount);
    await page.click('#dlgForm button[type=submit]');
    await page.waitForSelector('#dlg', { state: 'hidden' });
  };
  await frau.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  await frau.waitForSelector('#potList .pot');
  await newPot(frau, 'Ladenausgabe', '300');
  await newPot(frau, 'Anlage', '100');
  const potsNow = (await api(frau, 'GET', `/api/pots?month=${curYm}`)).pots;
  const laden = potsNow.find((p) => p.name === 'Ladenausgabe');
  const anlage = potsNow.find((p) => p.name === 'Anlage');
  assert.deepEqual(laden.categories, ['Einkaufen & Lebensmittel'], 'aus dem Namen erkannt');
  assert.deepEqual(anlage.categories, ['Sparen & Rücklagen']);
  assert.equal(laden.createdBy, 'Partnerin', 'wer hat angelegt');
  await fatih.evaluate(() => render());
  await fatih.waitForFunction(() => document.querySelector('#potList').textContent.includes('von Partnerin'));
  const expensePot = async (text) => {
    await fatih.click('#fab');
    await fatih.click('[data-qa=ausgabe]');
    await fatih.waitForSelector('#dlg[open] [name=paid_from] option:nth-child(2)', { state: 'attached' });
    await fatih.fill('#dlgBody [name=note]', text);
    await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=paid_from]').classList.contains('auto-filled'));
    return fatih.$eval('#dlgBody [name=paid_from]', (s) => s.selectedOptions[0].textContent);
  };
  assert.match(await expensePot('Aktien gekauft'), /Anlage/, 'Aktien -> Anlage');
  await fatih.click('#dlgCancel');
  // „Mayonnaise“: zuerst ein Lebensmittel-Topf; einmal von Hand auf Ladenausgabe -> gelernt
  await expensePot('Mayonnaise');
  await fatih.selectOption('#dlgBody [name=paid_from]', laden.id);
  await fatih.fill('#dlgBody [name=amount]', '3,49');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(async () => true);
  await fatih.waitForTimeout(500);
  const learned = (await api(fatih, 'GET', `/api/pots?month=${curYm}`)).pots.find((p) => p.name === 'Ladenausgabe').keywords;
  assert.ok(learned.includes('mayonnaise'), 'gelernt: ' + learned);
  assert.match(await expensePot('Mayonnaise und Ketchup'), /Ladenausgabe/, 'nächstes Mal automatisch');
  await fatih.click('#dlgCancel');
  // Stichwörter stehen im Formular und lassen sich ändern
  await frau.evaluate(() => render());
  await frau.waitForSelector('#potList .pot');
  const ladenIdx = await frau.$$eval('#potList .pot', (cards) => cards.findIndex((c) => c.querySelector('.title').textContent.includes('Ladenausgabe')));
  await frau.click(`#potList .pot:nth-child(${ladenIdx + 1}) [data-pot-edit]`);
  await frau.waitForSelector('#dlg[open]');
  assert.match(await frau.inputValue('#dlgBody [name=keywords]'), /mayonnaise/);
  assert.match(await frau.textContent('#dlgBody'), /Angelegt von Partnerin/);
  await frau.waitForTimeout(250);
  await shot(frau, 'cloud-24-topf-stichwoerter.png');
  await frau.click('#dlgCancel');
  await api(fatih, 'DELETE', `/api/pots/${laden.id}`);
  await api(fatih, 'DELETE', `/api/pots/${anlage.id}`);
  await frau.evaluate(() => switchTab('overview'));

  // ---------- 6f. Gegenseitig ansehen (Freigabe, nur lesen) ----------
  await frau.click('[data-tab=account]');
  await frau.waitForSelector('#shareCard:not([hidden])');
  assert.equal(await frau.isChecked('[name=shareLevel][value=none]'), true, 'anfangs privat');
  assert.equal(await frau.isVisible('#viewAs'), false, 'ohne Freigabe kein Umschalter');
  await fatih.click('[data-tab=account]');
  await fatih.waitForSelector('#shareCard:not([hidden])');
  await fatih.check('[name=shareLevel][value=view]');
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('Freigegeben zum Ansehen'));
  await frau.reload();
  await frau.waitForSelector('#app:not([hidden])');
  await frau.waitForSelector('#viewAs:not([hidden])');
  await frau.selectOption('#viewAs', { label: '👀 Fatih' });
  await frau.waitForSelector('#viewBanner:not([hidden])');
  await frau.evaluate(() => { state.month = '2026-11'; state.kosten = 'variabel'; switchTab('kosten'); });
  await frau.waitForFunction(() => document.querySelector('#entryList').textContent.includes('Lidl'));
  assert.equal(await frau.isVisible('#fab'), false, 'kein ＋ beim Ansehen');
  assert.equal(await frau.$$eval('#entryList .del-btn', (els) => els.filter((e) => e.offsetParent).length), 0, 'kein −');
  await frau.click('#entryList li[data-id]');
  await frau.waitForSelector('#dlg[open]');
  assert.match(await frau.textContent('#dlgTitle'), /nur ansehen/);
  assert.equal(await frau.isVisible('#dlgForm button[type=submit]'), false);
  assert.equal(await frau.isDisabled('#dlgBody [name=amount]'), true);
  await frau.waitForTimeout(250);
  await shot(frau, 'cloud-22-partner-ansehen.png');
  await frau.click('#dlgCancel');
  assert.match(await apiErr(frau, 'POST', '/api/entries', { kind: 'mehr', date: '2026-11-05', category: 'Sonstiges', amount: '1' }), /ändern kann nur Fatih/);
  // zurück zu den eigenen Daten
  await frau.click('#viewBack');
  await frau.waitForSelector('#viewBanner', { state: 'hidden' });
  assert.equal(await frau.isVisible('#fab'), true);
  assert.ok(!(await api(frau, 'GET', '/api/entries?month=2026-11')).some((e) => e.shop === 'Lidl'), 'wieder eigene Daten');
  // ---------- 6g. Ändern erlauben: Fatih schaltet es ein, seine Frau trägt bei ihm ein; dann wieder aus ----------
  fatih.once('dialog', (d) => d.dismiss());
  await fatih.click('[name=shareLevel][value=edit]');
  await fatih.waitForTimeout(200);
  assert.equal(await fatih.isChecked('[name=shareLevel][value=view]'), true, 'Abbrechen lässt alles beim Alten');
  fatih.once('dialog', (d) => d.accept());
  await fatih.check('[name=shareLevel][value=edit]');
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('Ansehen und Ändern'));
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-27-freigabe-stufen.png');
  await frau.reload();
  await frau.waitForSelector('#app:not([hidden])');
  await frau.selectOption('#viewAs', { label: '✏️ Fatih' });
  await frau.waitForSelector('#viewBanner:not([hidden])');
  assert.match(await frau.textContent('#viewBanner'), /bearbeitest die Einträge von Fatih/);
  await frau.evaluate(() => { state.month = '2026-11'; state.kosten = 'variabel'; switchTab('kosten'); });
  await frau.waitForFunction(() => document.querySelector('#entryList').textContent.includes('Lidl'));
  assert.equal(await frau.isVisible('#fab'), true, '＋ beim Ändern erlaubt');
  await frau.click('#entryList li[data-id]');
  await frau.waitForSelector('#dlg[open]');
  assert.doesNotMatch(await frau.textContent('#dlgTitle'), /nur ansehen/);
  assert.equal(await frau.isDisabled('#dlgBody [name=amount]'), false);
  await frau.click('#dlgCancel');
  await api(frau, 'POST', '/api/entries', { kind: 'mehr', date: '2026-11-06', category: 'Sonstiges', amount: '7,50', shop: 'Von meiner Frau eingetragen' });
  const forFatih = (await api(frau, 'GET', '/api/entries?month=2026-11')).find((e) => e.shop === 'Von meiner Frau eingetragen');
  assert.ok(forFatih, 'Eintrag in Fatihs Daten');
  await frau.evaluate(async ([id, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await Cloud.upload('entry', id, new File([bytes], 'beleg.png', { type: 'image/png' }));
  }, [forFatih.id, png]);
  await frau.evaluate(() => render());
  await frau.waitForFunction(() => document.querySelector('#entryList').textContent.includes('Von meiner Frau eingetragen'));
  await frau.waitForTimeout(250);
  await shot(frau, 'cloud-28-partner-bearbeiten.png');
  {
    const fdb = (await userDb('fatih@example.com')).db;
    const row = fdb.exec("SELECT e.id, a.file_path FROM entries e LEFT JOIN attachments a ON a.owner_id = e.id AND a.owner_type = 'entry' WHERE e.shop = 'Von meiner Frau eingetragen'")[0];
    assert.ok(row, 'in der Cloud bei Fatih gespeichert');
    assert.ok(String(row.values[0][1]).startsWith(backend.users.get('fatih@example.com').id + '/'), 'Beleg liegt in Fatihs Ordner');
  }
  await fatih.reload();
  await fatih.waitForSelector('#app:not([hidden])');
  assert.ok((await api(fatih, 'GET', '/api/entries?month=2026-11')).some((e) => e.shop === 'Von meiner Frau eingetragen'), 'Fatih sieht den Eintrag');
  // Fatih nimmt das Ändern zurück (nur noch ansehen) – seine Frau ist noch in seiner Ansicht
  await fatih.click('[data-tab=account]');
  await fatih.check('[name=shareLevel][value=view]');
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('nicht ändern'));
  assert.match(await apiErr(frau, 'DELETE', `/api/entries/${forFatih.id}`), /Ändern ausgeschaltet/);
  await frau.waitForFunction(() => document.body.classList.contains('readonly'));
  assert.match(await frau.textContent('#viewBanner'), /nur ansehen/);
  assert.equal(await frau.isVisible('#fab'), false);
  await api(fatih, 'DELETE', `/api/entries/${forFatih.id}`);
  await frau.click('#viewBack');
  await frau.waitForSelector('#viewBanner', { state: 'hidden' });
  assert.equal(await frau.evaluate(() => document.body.classList.contains('editing-other') || document.body.classList.contains('readonly')), false);

  // Freigabe ganz zurücknehmen
  await fatih.check('[name=shareLevel][value=none]');
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('ausgeschaltet'));
  await frau.reload();
  await frau.waitForSelector('#app:not([hidden])');
  await frau.waitForTimeout(300);
  assert.equal(await frau.isVisible('#viewAs'), false);
  await go(fatih, 'overview');
  await go(frau, 'overview');

  // ---------- 6h. 👥 Gemeinsam – bei jeder Sache: Schalter, „zählt bei“, Pflicht-Begründung, Verlauf, 🔔 ----------
  const OFF = 1000000;
  const sumFix = async (page) => (await api(page, 'GET', `/api/summary?month=${curYm}`)).fixedTotal;
  await api(fatih, 'POST', '/api/fixed', { name: 'Miete gemeinsam', category: 'Haus & Wohnen', amount: '1200', interval: 1, share: 100 });
  const fixBefore = await sumFix(fatih);
  const frauFixBefore = await sumFix(frau);
  // Fatih schaltet bei den Fixkosten „👥 Gemeinsam“ ein
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  const mieteOwn = (await api(fatih, 'GET', `/api/fixed?month=${curYm}`)).find((f) => f.name === 'Miete gemeinsam');
  await fatih.click(`#fixedList li[data-id="${mieteOwn.id}"] .title`);
  await fatih.waitForSelector('#dlg[open] [name=shared]');
  assert.equal(await fatih.isVisible('#dlgBody [name=reason]'), false, 'Begründung erst beim Einschalten');
  await fatih.check('#dlgBody [name=shared]');
  assert.equal(await fatih.isVisible('#dlgBody [name=reason]'), true);
  await fatih.fill('#dlgBody [name=reason]', 'Miete zahlen wir zusammen');
  await fatih.evaluate(() => document.querySelector('#dlgBody [data-share-box]').scrollIntoView({ block: 'center' }));
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-34-schalter-gemeinsam.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('Jetzt gemeinsam'));
  const miete = (await api(fatih, 'GET', `/api/fixed?month=${curYm}`)).find((f) => f.name === 'Miete gemeinsam');
  assert.ok(miete.id >= OFF && miete.shared && !miete.foreign && miete.owner === 'Fatih', JSON.stringify(miete));
  assert.equal(await sumFix(fatih), fixBefore, 'zählt weiter bei Fatih');
  await fatih.waitForSelector(`#fixedList li[data-id="${miete.id}"] .shared-pill`);
  // die Partnerin sieht die Miete („zählt bei Fatih“), bei ihr wird nichts abgezogen
  await frau.reload();
  await frau.waitForSelector('#app:not([hidden])');
  const frauMiete = (await api(frau, 'GET', `/api/fixed?month=${curYm}`)).find((f) => f.name === 'Miete gemeinsam');
  assert.ok(frauMiete && frauMiete.foreign && frauMiete.owner === 'Fatih' && frauMiete.id === miete.id, JSON.stringify(frauMiete));
  assert.equal(await sumFix(frau), frauFixBefore, 'bei ihr nicht abgezogen');
  // sie ändert den Betrag – ohne Begründung geht es nicht
  await frau.evaluate((m) => { state.month = m; state.kosten = 'fix'; switchTab('kosten'); }, curYm);
  await frau.waitForSelector(`#fixedList li[data-id="${miete.id}"] .shared-pill`);
  await frau.evaluate((id) => document.querySelector(`#fixedList li[data-id="${id}"]`).scrollIntoView({ block: 'center' }), miete.id);
  await frau.waitForTimeout(250);
  await shot(frau, 'cloud-35-frau-zaehlt-bei.png');
  await frau.click(`#fixedList li[data-id="${miete.id}"] .title`);
  await frau.waitForSelector('#dlg[open] [name=reason]');
  assert.match(await frau.textContent('#dlgBody [data-share-box]'), /zählt bei Fatih/);
  assert.equal(await frau.$('#dlgBody [name=shared]'), null, 'nur Fatih kann es wieder privat machen');
  await frau.fill('#dlgBody [name=amount]', '1250');
  await frau.click('#dlgForm button[type=submit]');
  await frau.waitForTimeout(300);
  assert.equal(await frau.isVisible('#dlg[open]'), true, 'ohne Begründung kein Speichern');
  await frau.fill('#dlgBody [name=reason]', 'Mieterhöhung ab diesem Monat');
  await frau.evaluate(() => document.querySelector('#dlgBody [data-share-box]').scrollIntoView({ block: 'start' }));
  await frau.waitForTimeout(250);
  await shot(frau, 'cloud-36-frau-aendert.png');
  await frau.waitForTimeout(150);
  await shot(frau, 'cloud-30-gemeinsam-begruendung.png');
  await frau.click('#dlgForm button[type=submit]');
  await frau.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.evaluate(() => Cloud.refreshShared()); // passiert sonst automatisch (Glocke, Zurückkehren in die App, spätestens nach 4 s)
  assert.equal(await sumFix(fatih), fixBefore + 50, 'die Änderung der Partnerin kommt bei Fatih an');
  // auch ohne Formular (z. B. „−“) wird nach der Begründung gefragt; ohne Begründung kein Speichern
  assert.match(await apiErr(frau, 'PUT', `/api/fixed/${miete.id}`, { ...frauMiete, amount: '1', interval: 1 }), /Begründung/);
  // weitere Bereiche: Einkommen, Ausgabe, Geburtstag, Zekât, Vermögen, Schuld – jeweils gemeinsam anlegen
  const R = { shared: 'on', reason: 'gemeinsam angelegt' };
  await api(frau, 'POST', '/api/incomes', { name: 'Kindergeld gemeinsam', amount: '255', interval: 1, ...R });
  await api(frau, 'POST', '/api/entries', { kind: 'mehr', date: `${curYm}-03`, category: 'Kinder', amount: '40', note: 'Schuhe Kinder gemeinsam', ...R });
  await api(frau, 'POST', '/api/birthdays', { name: 'Oma gemeinsam', day: 3, month: 4, ...R });
  await api(frau, 'POST', '/api/zakat/years', { label: 'Gemeinsam 2026', due: '300', ...R });
  await api(frau, 'POST', '/api/assets', { type: 'bargeld', name: 'Notgroschen gemeinsam', quantity: '1000', ...R });
  const { id: kreditId } = await api(frau, 'POST', '/api/debts', { direction: 'schuld', person: 'Sparkasse', title: 'Gemeinsamer Kredit', amount: '1000', ...R });
  assert.ok(kreditId >= OFF);
  const seen = async (page, path, pick) => pick(await api(page, 'GET', path));
  await fatih.evaluate(() => Cloud.refreshShared());
  assert.ok((await seen(fatih, `/api/incomes?month=${curYm}`, (l) => l.find((x) => x.name === 'Kindergeld gemeinsam'))).foreign);
  assert.ok((await seen(fatih, `/api/entries?month=${curYm}`, (l) => l.find((x) => x.note === 'Schuhe Kinder gemeinsam'))).foreign);
  assert.ok((await seen(fatih, '/api/birthdays', (l) => l.find((x) => x.name === 'Oma gemeinsam'))).foreign);
  assert.ok((await seen(fatih, '/api/zakat', (z) => z.years.find((x) => x.label === 'Gemeinsam 2026'))).foreign);
  assert.ok((await seen(fatih, '/api/assets', (z) => z.assets.find((x) => x.name === 'Notgroschen gemeinsam'))).foreign);
  // Fatih zahlt 200 € auf den gemeinsamen Kredit – ohne Begründung abgelehnt, mit Begründung für beide abgeglichen
  assert.match(await apiErr(fatih, 'POST', `/api/debts/${kreditId}/payments`, { type: 'zahlung', amount: '200', date: `${curYm}-05` }), /Begründung/);
  await api(fatih, 'POST', `/api/debts/${kreditId}/payments`, { type: 'zahlung', amount: '200', date: `${curYm}-05`, reason: 'Rate November' });
  await frau.evaluate(() => Cloud.refreshShared());
  const kredit = (await api(frau, 'GET', '/api/debts')).find((d) => d.id === kreditId);
  assert.equal(kredit.remaining, 800, 'bei der Partnerin abgeglichen');
  assert.match(kredit.payments[0].note, /eingetragen von Fatih/);
  assert.match(await apiErr(fatih, 'PUT', `/api/debts/${kreditId}`, { ...kredit, shared: false, shared_field: '1', reason: 'x' }), /Nur Partnerin kann/);
  // Beleg zur gemeinsamen Schuld: Fatih lädt hoch, die Partnerin sieht ihn
  await fatih.evaluate(async ([id, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await Cloud.upload('debt', id, new File([bytes], 'vertrag.png', { type: 'image/png' }));
  }, [kreditId, png]);
  await frau.evaluate(() => Cloud.refreshShared());
  const fa = await api(frau, 'GET', `/api/attachments?type=debt&id=${kreditId}`);
  assert.ok(fa.length === 1 && fa[0].url && fa[0].id >= OFF, JSON.stringify(fa));
  // Fatih: 🔔 zeigt die Änderungen der Partnerin mit Begründung
  await fatih.evaluate(() => Cloud.markActivitySeen());
  const oma = (await api(frau, 'GET', '/api/birthdays')).find((x) => x.name === 'Oma gemeinsam');
  await api(frau, 'PUT', `/api/birthdays/${oma.id}`, { name: 'Oma Fatma', day: 3, month: 4, reason: 'Name ergänzt' });
  await fatih.evaluate(() => refreshBell());
  await fatih.waitForSelector('#bellCount:not([hidden])');
  assert.equal(await fatih.textContent('#bellCount'), '1');
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('🔔 Partnerin hat „Oma gemeinsam“ geändert'));
  await fatih.click('#bellBtn');
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [data-activity]')?.textContent.includes('Oma'));
  const feed = await fatih.textContent('#dlgBody [data-activity]');
  assert.match(feed, /Partnerin hat „Oma gemeinsam“ geändert: Name Oma gemeinsam → Oma Fatma – Begründung: Name ergänzt/);
  assert.match(feed, /Du hast bei „Sparkasse – Gemeinsamer Kredit“ −200,00\s€ eingetragen – jetzt offen 800,00\s€ – Begründung: Rate November/);
  assert.match(feed, /Partnerin hat „Miete gemeinsam“ geändert: Betrag 1\.200,00\s€ → 1\.250,00\s€ – Begründung: Mieterhöhung ab diesem Monat/);
  assert.match(feed, /Du hast die Fixkosten „Miete gemeinsam“ gemeinsam gemacht/);
  await fatih.waitForTimeout(300);
  await shot(fatih, 'cloud-31-verlauf.png');
  await fatih.click('#dlgCancel');
  await fatih.waitForSelector('#bellCount', { state: 'hidden' });
  // ⓘ an der Miete: nur ihr Verlauf
  await fatih.evaluate(() => render());
  await fatih.click(`#fixedList li[data-id="${miete.id}"] [data-info]`);
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [data-activity]')?.textContent.includes('Mieterhöhung'));
  assert.equal(await fatih.$$eval('#dlgBody [data-activity] li', (l) => l.length), 2, 'gemeinsam gemacht + Betrag geändert');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-32-info-verlauf.png');
  await fatih.click('#dlgCancel');
  await shot(fatih, 'cloud-33-gemeinsam-liste.png');
  // „−“ bei einem gemeinsamen Eintrag fragt nach der Begründung
  await fatih.evaluate((m) => { state.month = m; state.kosten = 'variabel'; switchTab('kosten'); }, curYm);
  const schuhe = (await api(fatih, 'GET', `/api/entries?month=${curYm}`)).find((x) => x.note === 'Schuhe Kinder gemeinsam');
  await fatih.waitForSelector(`#entryList li[data-id="${schuhe.id}"] .del-btn`);
  const answers = [];
  const onDialog = (d) => { answers.push(d.type()); d.type() === 'prompt' ? d.accept('doppelt eingetragen') : d.accept(); };
  fatih.on('dialog', onDialog);
  await fatih.click(`#entryList li[data-id="${schuhe.id}"] .del-btn`);
  await fatih.waitForFunction((id) => !document.querySelector(`#entryList li[data-id="${id}"]`), schuhe.id);
  fatih.off('dialog', onDialog);
  assert.deepEqual(answers, ['confirm', 'prompt']);
  await frau.evaluate(() => Cloud.refreshShared());
  assert.ok(!(await api(frau, 'GET', `/api/entries?month=${curYm}`)).some((x) => x.note === 'Schuhe Kinder gemeinsam'), 'auch bei ihr weg');
  // Fatih macht die Miete wieder privat (nur er darf, weil sie bei ihm zählt)
  await api(fatih, 'PUT', `/api/fixed/${miete.id}`, { name: 'Miete gemeinsam', category: 'Haus & Wohnen', amount: '1250', interval: 1, share: 100, shared_field: '1', reason: 'zahle ich wieder allein' });
  const back = (await api(fatih, 'GET', `/api/fixed?month=${curYm}`)).find((f) => f.name === 'Miete gemeinsam');
  assert.ok(back.id < OFF && !back.shared, JSON.stringify(back));
  assert.equal(await sumFix(fatih), fixBefore + 50);
  await frau.evaluate(() => Cloud.refreshShared());
  assert.ok(!(await api(frau, 'GET', `/api/fixed?month=${curYm}`)).some((f) => f.name === 'Miete gemeinsam'));
  // aufräumen
  await api(fatih, 'DELETE', `/api/fixed/${back.id}`);
  for (const [path, pick] of [[`/api/incomes?month=${curYm}`, (l) => l.find((x) => x.name === 'Kindergeld gemeinsam')], ['/api/birthdays', (l) => l.find((x) => x.name === 'Oma Fatma')],
    ['/api/zakat', (z) => z.years.find((x) => x.label === 'Gemeinsam 2026')], ['/api/assets', (z) => z.assets.find((x) => x.name === 'Notgroschen gemeinsam')], ['/api/debts', (l) => l.find((x) => x.id === kreditId)]]) {
    const it = pick(await api(frau, 'GET', path));
    const base = path.split('?')[0].replace('/api/zakat', '/api/zakat/years');
    await api(frau, 'DELETE', `${base}/${it.id}`, { reason: 'Test aufräumen' });
  }
  await fatih.evaluate(() => { state.kosten = 'fix'; state.tab = 'overview'; switchTab('overview'); });
  await frau.evaluate(() => { state.kosten = 'fix'; state.tab = 'overview'; switchTab('overview'); });

  // ---------- 6i. 🧾 Belege-Archiv: Hinweise bestätigen, Original speichern, gesperrt, prüfen, korrigieren, stornieren, PDF ----------
  const monthBeforeArchive = await fatih.evaluate(() => state.month);
  await fatih.evaluate((m) => { state.month = m; }, curYm);
  await go(fatih, 'archiv');
  await fatih.waitForSelector('#archiveDlg[open]');
  assert.match(await fatih.textContent('#archiveDlg'), /keine geprüfte GoBD-Software/);
  assert.match(await fatih.textContent('#archiveDlg'), /Datenschutz – kein besonderer Schutz/);
  assert.equal(await fatih.isDisabled('#archiveOk'), true, 'erst nach dem Häkchen');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-39-archiv-hinweis.png');
  await fatih.check('#archiveAccept');
  await fatih.click('#archiveOk');
  await fatih.waitForSelector('#archiveDlg', { state: 'hidden' });
  assert.ok(backend.users.get('fatih@example.com').meta.accepted_archive_v1, 'Bestätigung gespeichert');
  await fatih.waitForSelector('section[data-view=archiv] .archive-warn');
  // Bon als Bild (hier: Bildschirmfoto eines Kassenbons)
  const archBonPage = await browser.newPage({ viewport: { width: 420, height: 520 } });
  await archBonPage.setContent(`<body style="font:22px monospace;padding:30px;background:#fff">METRO Cash &amp; Carry<br>Hauptstr. 1<br><br>Mehl 25kg 18,90<br>Oel 10l 27,00<br><br>SUMME EUR 45,90<br>BAR 50,00<br>RÜCKGELD 4,10<br><br>${dd} 10:12</body>`);
  const archPng = await archBonPage.screenshot({ type: "png" });
  await archBonPage.close();
  await fatih.setInputFiles('section[data-view=archiv] input[data-archive-file]:not([capture])', { name: 'metro.png', mimeType: 'image/png', buffer: archPng });
  await fatih.waitForSelector('#dlg[open] [name=supplier]');
  await fatih.waitForFunction(() => !document.querySelector('[data-archive-status]').classList.contains('busy'), null, { timeout: 60000 });
  // Barzahlung: nicht „BAR 50,00“, sondern die Summe – die anderen Beträge stehen zum Antippen bereit
  assert.equal(await fatih.inputValue('#dlgBody [name=amount]'), '45,90', 'Summe statt gegebenem Geld');
  const chips = await fatih.$$eval('#dlgBody [data-pick-amount]', (b) => b.map((x) => x.textContent));
  assert.ok(chips.some((c) => /50,00/.test(c)) && chips.some((c) => /4,10/.test(c)), 'andere Beträge: ' + chips);
  await fatih.click('#dlgBody [data-pick-amount]');
  assert.equal(await fatih.inputValue('#dlgBody [name=amount]'), '50,00', 'Antippen übernimmt den Betrag');
  await fatih.fill('#dlgBody [name=doc_date]', `${curYm}-05`);
  await fatih.fill('#dlgBody [name=supplier]', 'Metro');
  await fatih.fill('#dlgBody [name=amount]', '45,90');
  await fatih.selectOption('#dlgBody [name=category]', 'Wareneinkauf');
  await fatih.selectOption('#dlgBody [name=payment]', 'karte');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForTimeout(200);
  assert.equal(await fatih.isVisible('#dlg[open]'), true, 'ohne „vollständig und lesbar“ kein Speichern');
  await fatih.check('#dlgBody [name=complete]');
  await fatih.waitForTimeout(200);
  await shot(fatih, 'cloud-40-archiv-erfassen.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('archiviert'));
  await fatih.waitForFunction(() => document.querySelector('#archiveList')?.textContent.includes('Nr. 1 · Metro'));
  const row = (await backend.pg.query('select * from public.archive_receipts')).rows[0];
  assert.equal(Number(row.file_size), archPng.length, 'Original-Größe – nicht verkleinert');
  assert.equal(row.sha256, require('crypto').createHash('sha256').update(archPng).digest('hex'), 'Fingerabdruck stimmt');
  assert.equal(Number(row.amount), 45.9);
  // ansehen + Echtheit prüfen
  await fatih.click('#archiveList li[data-archive-id]');
  await fatih.waitForSelector('#dlg[open] [data-verify]');
  await fatih.click('#dlgBody [data-verify]');
  await fatih.waitForFunction(() => document.querySelector('[data-verify-result]').textContent.includes('Unverändert'));
  await fatih.waitForSelector('#dlgBody [data-archive-preview] img');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-41-archiv-beleg.png');
  // korrigieren: nur mit Begründung, Original bleibt
  await fatih.click('#dlgBody [data-correct]');
  await fatih.waitForSelector('#dlg[open] [name=reason]');
  await fatih.fill('#dlgBody [name=amount]', '49,90');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForTimeout(200);
  assert.equal(await fatih.isVisible('#dlg[open]'), true, 'ohne Begründung keine Korrektur');
  await fatih.fill('#dlgBody [name=reason]', 'Betrag falsch abgelesen');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => /49,90/.test(document.querySelector('#archiveList').textContent));
  assert.equal(Number((await backend.pg.query('select amount from public.archive_receipts')).rows[0].amount), 45.9, 'Original unverändert');
  // zweiter Beleg: PDF-Rechnung, danach stornieren
  await fatih.setInputFiles('section[data-view=archiv] input[data-archive-file]:not([capture])', { name: 'rechnung.pdf', mimeType: 'application/pdf', buffer: invoicePdf });
  await fatih.waitForSelector('#dlg[open] [name=supplier]');
  await fatih.waitForFunction(() => /Erkannt|Nichts|nicht geklappt/.test(document.querySelector('[data-archive-status]').textContent), null, { timeout: 60000 });
  assert.equal(await fatih.inputValue('#dlgBody [name=amount]'), '72,40', 'Betrag aus der PDF-Rechnung');
  assert.equal(await fatih.inputValue('#dlgBody [name=category]'), 'Fahrzeug & Tanken');
  await fatih.fill('#dlgBody [name=doc_date]', `${curYm}-06`);
  await fatih.check('#dlgBody [name=complete]');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#archiveList')?.textContent.includes('Nr. 2'));
  await fatih.click('#archiveList li[data-archive-id]:has-text("Nr. 2")');
  await fatih.waitForSelector('#dlg[open] [data-storno]');
  fatih.once('dialog', (d) => d.accept('doppelt erfasst'));
  await fatih.click('#dlgBody [data-storno]');
  await fatih.waitForFunction(() => document.querySelector('#archiveList li.storniert'));
  assert.match(await fatih.textContent('#archiveSummary'), /1\s*\+ 1 storniert/);
  assert.match(await fatih.textContent('#archiveSummary'), /49,90/, 'Storno zählt nicht zur Summe');
  assert.equal((await backend.pg.query('select count(*)::int n from public.archive_receipts')).rows[0].n, 2, 'storniert bleibt im Archiv');
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-42-archiv-liste.png', true);
  // PDF herunterladen
  const [pdfDl] = await Promise.all([fatih.waitForEvent('download', { timeout: 60000 }), fatih.click('#archivePdf')]);
  const pdfBuf = require('fs').readFileSync(await pdfDl.path());
  if (OUT) require('fs').writeFileSync(path.join(OUT, 'Belegarchiv-Beispiel.pdf'), pdfBuf);
  assert.equal(pdfBuf.slice(0, 4).toString(), '%PDF');
  const pdfStr = pdfBuf.toString('latin1');
  assert.ok(pdfStr.includes('Belegarchiv') && pdfStr.includes('Metro') && pdfStr.includes(row.sha256), 'Liste, Lieferant und Fingerabdruck im PDF');
  assert.ok(pdfStr.includes('keine gepr'), 'Hinweis im PDF');
  assert.ok((pdfStr.match(/\/Type \/Page\b/g) || []).length >= 3, 'Deckblatt + je Beleg eine Seite');
  assert.match(pdfDl.suggestedFilename(), /^Belegarchiv_.*\.pdf$/);
  const [docDl] = await Promise.all([fatih.waitForEvent('download'), fatih.click('#archiveDoc')]);
  assert.equal(require('fs').readFileSync(await docDl.path()).slice(0, 4).toString(), '%PDF');
  if (OUT) require('fs').copyFileSync(await docDl.path(), path.join(OUT, 'Verfahrensdokumentation-Vorlage.pdf'));
  assert.equal(docDl.suggestedFilename(), 'Verfahrensdokumentation_Vorlage.pdf');
  // privat: die Partnerin sieht nichts davon
  assert.deepEqual(await frau.evaluate(() => Cloud.archive.list()), []);
  // Kachel auf der Startseite
  await go(fatih, 'overview');
  await fatih.waitForFunction(() => /1 Beleg/.test(document.querySelector('#tiles [data-tile=archiv]')?.textContent || ''));
  await fatih.evaluate((m) => { state.month = m; render(); }, monthBeforeArchive);

  // ---------- 7. Zweites Gerät von Fatih: gleichzeitige Änderungen gehen nicht verloren ----------
  const handy = await newPage('handy');
  await handy.fill('#loginForm [name=email]', 'FATIH@example.com');
  await handy.fill('#loginForm [name=password]', 'falsch');
  await handy.click('#loginForm button[type=submit]');
  await handy.waitForFunction(() => document.querySelector('#authError').textContent.includes('falsch'));
  await handy.fill('#loginForm [name=password]', 'geheim123');
  await handy.click('#loginForm button[type=submit]');
  await handy.waitForSelector('#app:not([hidden])');
  await api(handy, 'POST', '/api/entries', { kind: 'mehr', date: '2026-11-20', shop: 'Amazon', category: 'Sonstiges', amount: '45,50' });
  // fatih (Laptop) hat noch den alten Stand und speichert trotzdem
  await api(fatih, 'POST', '/api/entries', { kind: 'mehr', date: '2026-11-21', shop: 'dm', category: 'Drogerie & Haushalt', amount: '12' });
  const shops = (await api(fatih, 'GET', '/api/entries?month=2026-11')).map((e) => e.shop);
  assert.ok(shops.includes('Amazon') && shops.includes('dm'), 'beide Änderungen erhalten: ' + shops);
  // Rückkehr zur App lädt den neuen Stand
  await handy.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await handy.waitForTimeout(300);
  await api(handy, 'DELETE', `/api/entries/${(await api(handy, 'GET', '/api/entries?month=2026-11')).find((e) => e.shop === 'dm').id}`);
  await fatih.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await fatih.waitForTimeout(300);
  assert.ok(!(await api(fatih, 'GET', '/api/entries?month=2026-11')).some((e) => e.shop === 'dm'));

  // ---------- 8. Ausgabe mit Belegen löschen -> Dateien weg; Fremdschlüssel greifen ----------
  await api(fatih, 'DELETE', `/api/entries/${lidl.id}`);
  await fatih.waitForTimeout(300);
  assert.equal([...backend.files.entries()].filter(([k, v]) => v && k.startsWith('belege/')).length, 0, 'Belege im Storage gelöscht');
  assert.equal([...backend.files.entries()].filter(([k, v]) => v && k.startsWith('archiv/')).length, 2, 'Archiv-Belege bleiben (nie löschbar)');
  const { db: fdb, version } = await userDb('fatih@example.com');
  assert.equal(fdb.exec("select count(*) from debt_payments where debt_id not in (select id from debts)")[0].values[0][0], 0, 'Zahlungen der gelöschten Schuld mitgelöscht');
  assert.equal(fdb.exec('select count(*) from attachments')[0].values[0][0], 0);
  assert.ok(version > 20);

  // ---------- 9. Passwort ändern, CSV, Abmelden ----------
  assert.equal(await apiErr(fatih, 'POST', '/api/password', { oldPassword: 'xx', newPassword: 'neuespasswort' }), 'Altes Passwort ist falsch.');
  await api(fatih, 'POST', '/api/password', { oldPassword: 'geheim123', newPassword: 'neuespasswort' });
  const csv = await fatih.evaluate(() => Cloud.exportCsv());
  assert.ok(csv.includes('"Gehalt"') && csv.includes('"Armreif"') && csv.includes('"Moschee"'));

  // ---------- 10. Bildschirmfotos ----------
  await fatih.evaluate(() => { state.month = '2026-11'; switchTab('overview'); });
  await fatih.waitForTimeout(500);
  await shot(fatih, 'cloud-2-uebersicht.png', true);
  // Übersicht endet mit der Tabelle Fix vs. Variabel
  const fv = await fatih.$$eval('#fixVarTable tfoot td', (tds) => tds.map((t) => t.textContent));
  assert.equal(fv[0], 'Summe');
  assert.ok(fv[1].includes('800,00') && fv[2].includes('476,69') && fv[3].includes('1.276,69'), 'Fix/Variabel-Summen: ' + fv);
  // Navigation oben: Kosten mit Umschalter
  await go(fatih, 'kosten');
  await fatih.waitForSelector('[data-kostenview=fix]:not([hidden])'); // nach dem Neuladen: Fixkosten zuerst
  assert.equal(await fatih.isVisible('[data-kostenview=einkommen]'), false);
  await fatih.click('[data-kosten=einkommen]');
  await fatih.waitForSelector('#incomeList li[data-id]');
  await fatih.click('[data-kosten=variabel]');
  await fatih.waitForSelector('#entryList li[data-id]');
  await shot(fatih, 'cloud-6-kosten-variabel.png');
  await fatih.click('[data-kosten=fix]');
  await fatih.waitForSelector('[data-kostenview=fix]:not([hidden]) #fixedList li');
  assert.equal(await fatih.isVisible('[data-kostenview=variabel]'), false);
  // Halbjährliche Fixkosten über das Formular: Frage „Wann wird abgezogen?“ erscheint nur bei 3/6/12 Monaten
  await fatih.click('#addFixed');
  await fatih.waitForSelector('#dlg[open]');
  assert.equal(await fatih.isVisible('[data-due-box]'), false, 'bei monatlich keine Frage');
  await fatih.fill('#dlgBody [name=name]', 'Kfz-Versicherung');
  await fatih.selectOption('#dlgBody [name=category]', 'Versicherungen');
  await fatih.fill('#dlgBody [name=amount]', '600');
  await fatih.selectOption('#dlgBody [name=interval]', '6');
  assert.equal(await fatih.isVisible('[data-due-box]'), true);
  assert.equal(await fatih.textContent('[data-due-every]'), 'alle 6 Monate');
  await fatih.click('#dlgForm button[type=submit]');
  assert.equal(await fatih.$eval('#dlgBody [name=due_date]', (el) => el.validity.valueMissing), true, 'Datum ist Pflicht');
  await fatih.fill('#dlgBody [name=due_date]', '2026-11-15');
  await shot(fatih, 'cloud-8-fixkosten-faellig.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#fixedList').textContent.includes('nächste Fälligkeit'));
  const kfzRow = await fatih.$eval('#fixedList', (el) => [...el.querySelectorAll('li')].find((li) => li.textContent.includes('Kfz')).textContent);
  assert.ok(kfzRow.includes('halbjährlich') && kfzRow.includes('diesen Monat fällig') && kfzRow.includes('600,00'), kfzRow);
  assert.equal((await api(fatih, 'GET', '/api/summary?month=2026-11')).fixedTotal, 1400);
  assert.equal((await api(fatih, 'GET', '/api/summary?month=2026-12')).fixedTotal, 800);
  await shot(fatih, 'cloud-7-kosten-fix.png', true);
  // Listen-Bereiche direkt oben erreichbar
  for (const [tab, title] of [['schuld', 'Schulden & Forderungen'], ['vermoegen', 'Mein Vermögen'], ['zekat', 'Zekât'], ['geburtstag', 'Geburtstage & Geschenke']]) {
    await go(fatih, tab);
    await fatih.waitForFunction((t) => document.querySelector('#listTitle').textContent === t, title);
    assert.equal(await fatih.isVisible('section[data-view=lists]'), true);
  }
  assert.equal(await fatih.$('.topnav'), null, 'keine Reiter mehr – Startseite mit Kacheln');
  // ein Reiter, zwei Abschnitte mit eigenem ＋
  await go(fatih, 'schuld');
  await fatih.waitForSelector('#listBody [data-new-debt=forderung]');
  const sections = await fatih.$$eval('#listBody .section-title', (els) => els.map((e) => e.textContent));
  assert.deepEqual(sections, ['📉 Ich schulde', '📈 Bekomme ich zurück']);
  assert.equal(await fatih.isVisible('#listAdd'), false);
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-37-schulden-forderungen.png', true);
  await fatih.click('#listBody [data-new-debt=forderung]');
  await fatih.waitForSelector('#dlg[open]');
  assert.equal(await fatih.textContent('#dlgTitle'), 'Neue Forderung');
  await fatih.click('#dlgCancel');
  // Geschenk mit Teilzahlung: kostet 1.500 €, 200 € angezahlt (per ＋ Zahlung)
  const { id: schwesterId } = await api(fatih, 'POST', '/api/birthdays', { name: 'Schwester', day: 28, month: 12 });
  await go(fatih, 'geburtstag');
  await fatih.waitForSelector(`#listBody li[data-id="${schwesterId}"] [data-gift-pay]`);
  await fatih.click(`#listBody li[data-id="${schwesterId}"] [data-gift-pay]`);
  await fatih.waitForSelector('#dlg[open] [name=price]');
  await fatih.fill('#dlgBody [name=price]', '1.500');
  await fatih.fill('#dlgBody [name=amount]', '200');
  await fatih.waitForFunction(() => document.querySelector('[data-gift-after]').textContent.includes('1.300,00'));
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction((id) => /bezahlt\s*200,00\s€\s*von\s*1\.500,00\s€\s*·\s*offen\s*1\.300,00/.test(document.querySelector(`#listBody li[data-id="${id}"]`)?.textContent || ''), schwesterId);
  await fatih.click(`#listBody li[data-id="${schwesterId}"] [data-gift-pay]`);
  await fatih.waitForSelector('#dlg[open] [name=amount]');
  assert.equal(await fatih.$('#dlgBody [name=price]'), null, 'Preis steht schon fest');
  await fatih.fill('#dlgBody [name=amount]', '300');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  const schwester = (await api(fatih, 'GET', '/api/birthdays')).find((b) => b.id === schwesterId);
  assert.deepEqual([schwester.gift.paid, schwester.gift.open, schwester.gift.payments.length], [500, 1000, 2]);
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-38-geschenk-teilzahlung.png');
  await api(fatih, 'DELETE', `/api/birthdays/${schwesterId}`);
  // gebuchte Ausgaben wieder entfernen, damit spätere Summen stimmen
  const giftEntries = (await api(fatih, 'GET', `/api/entries?month=${curYm}`)).filter((e) => /Geschenk für Schwester/.test(e.note));
  for (const e of giftEntries) await api(fatih, 'DELETE', `/api/entries/${e.id}`);
  // „＋“ unten rechts: Schnell eintragen
  await go(fatih, 'kosten');
  await fatih.click('[data-kosten=variabel]');
  await fatih.click('#fab');
  await fatih.waitForSelector('#quickDlg[open]');
  await shot(fatih, 'cloud-9-schnell-eintragen.png');
  await fatih.click('[data-qa=ausgabe]');
  await fatih.waitForSelector('#dlg[open]');
  assert.equal(await fatih.isVisible('#quickDlg'), false);
  await fatih.fill('#dlgBody [name=amount]', '9,99');
  await fatih.fill('#dlgBody [name=shop]', 'Kiosk');
  await fatih.fill('#dlgBody [name=date]', '2026-11-22');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('Gespeichert'));
  await fatih.waitForFunction(() => document.querySelector('#entryList').textContent.includes('Kiosk'));
  // „−“ mit Rückfrage: Abbrechen lässt den Eintrag stehen, OK entfernt ihn – ohne den Bearbeiten-Dialog zu öffnen
  const kioskIdx = () => fatih.$$eval('#entryList li', (lis) => lis.findIndex((li) => li.textContent.includes('Kiosk')));
  const minusSel = async () => `#entryList li:nth-child(${(await kioskIdx()) + 1}) .del-btn`;
  let asked = '';
  fatih.once('dialog', (d) => { asked = d.message(); d.dismiss(); });
  await fatih.click(await minusSel());
  assert.match(asked, /„Kiosk 9,99\s€“ wirklich löschen\?/);
  assert.equal(await fatih.isVisible('#dlg'), false, 'kein Bearbeiten-Dialog');
  assert.ok((await kioskIdx()) >= 0, 'nach Abbrechen noch da');
  fatih.once('dialog', (d) => d.accept());
  await fatih.click(await minusSel());
  await fatih.waitForFunction(() => !document.querySelector('#entryList').textContent.includes('Kiosk'));
  assert.equal(await fatih.isVisible('#dlg'), false);
  // Kassenbon scannen: echte Texterkennung auf einem erzeugten Bon-Foto, danach bestätigen
  const bonPage = await browser.newPage({ viewport: { width: 640, height: 560 } });
  await bonPage.setContent(`<body style="margin:0;background:#fff"><pre style="font:26px/1.45 'DejaVu Sans Mono',monospace;color:#111;padding:24px;margin:0">
     REWE Markt GmbH
   Musterstrasse 5, Stuttgart

Milch 3,5%            1,19
Vollkornbrot          2,49
Gouda Kaese           3,99
--------------------------
SUMME EUR             7,67
Geg. EC-Karte         7,67

20.11.2026      18:04
</pre></body>`);
  const bonPng = await bonPage.screenshot();
  await bonPage.close();
  // gemeinsame Budgets gelten ab dem aktuellen Monat – den oben einstellen (unabhängig vom heutigen Datum)
  await fatih.evaluate((m) => { state.month = m; }, curYm);
  await fatih.click('#fab');
  await fatih.waitForSelector('#quickDlg[open]');
  const [chooser] = await Promise.all([fatih.waitForEvent('filechooser'), fatih.click('[data-qa=scan]')]);
  assert.equal(await fatih.isVisible('#quickDlg'), false, 'Menü geschlossen');
  await chooser.setFiles({ name: 'kassenbon.png', mimeType: 'image/png', buffer: bonPng });
  await fatih.waitForSelector('#dlg[open] [data-scan-status]');
  await fatih.waitForFunction(() => /Erkannt|nichts sicher|nicht geklappt|nicht geladen/.test(document.querySelector('[data-scan-status]').textContent), null, { timeout: 180000 });
  const scanStatus = await fatih.textContent('[data-scan-status]');
  assert.match(scanStatus, /Erkannt: Betrag, Geschäft, Datum/, scanStatus);
  assert.equal(await fatih.inputValue('#dlgBody [name=amount]'), '7,67');
  assert.equal(await fatih.inputValue('#dlgBody [name=shop]'), 'Rewe');
  assert.equal(await fatih.inputValue('#dlgBody [name=date]'), '2026-11-20');
  assert.equal(await fatih.inputValue('#dlgBody [name=category]'), 'Einkaufen & Lebensmittel');
  // Betrag, Geschäft, Datum, Kategorie – und „Bezahlt aus“ (es gibt jetzt die Kasse „Einkaufen“)
  await fatih.waitForFunction(() => document.querySelector('#dlgBody [name=paid_from]').selectedOptions[0].textContent.includes('Einkaufen'));
  assert.equal((await fatih.$$('#dlgBody .auto-filled')).length, 5, 'erkannte Felder markiert');
  assert.equal((await fatih.$$('#dlgBody [data-pending] .att-thumb')).length, 1, 'Foto als Beleg angehängt');
  // diesmal privat bezahlt: von Hand auf „Meinem eigenen Geld“ umstellen
  await fatih.selectOption('#dlgBody [name=paid_from]', '');
  assert.equal(await fatih.isVisible('#dlgBody [data-kind-box]'), true);
  await shot(fatih, 'cloud-11-kassenbon-erkannt.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  const scanned = (await api(fatih, 'GET', '/api/entries?month=2026-11')).find((e) => e.amount === 7.67);
  assert.ok(scanned && scanned.shop === 'Rewe' && scanned.date === '2026-11-20' && scanned.files === 1, JSON.stringify(scanned));
  // Laufzeiten: Schuld mit „Rate ausrechnen“ und automatisch abziehen
  const nowD = new Date();
  const ymOff = (off) => { const d = new Date(nowD.getFullYear(), nowD.getMonth() + off, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
  await fatih.click('#fab');
  await fatih.click('[data-qa=schuld]');
  await fatih.waitForSelector('#dlg[open]');
  await fatih.fill('#dlgBody [name=person]', 'Autohaus');
  await fatih.fill('#dlgBody [name=title]', 'Autokredit');
  await fatih.fill('#dlgBody [name=amount]', '1.200');
  await fatih.fill('#dlgBody [name=start_date]', `${ymOff(0)}-01`);
  await fatih.fill('#dlgBody [name=due_date]', `${ymOff(11)}-28`);
  await fatih.click('#dlgBody [data-calc-rate]');
  assert.equal(await fatih.inputValue('#dlgBody [name=monthly_rate]'), '100,00', '1.200 € auf 12 Monate');
  assert.equal(await fatih.isVisible('#dlgBody [data-in-budget]'), true);
  await fatih.check('#dlgBody [name=auto_pay]');
  assert.equal(await fatih.isVisible('#dlgBody [data-in-budget]'), false, 'automatisch ersetzt „bei Fixkosten mitrechnen“');
  await fatih.waitForTimeout(300);
  await shot(fatih, 'cloud-12-schuld-automatisch.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  const autoDebt = (await api(fatih, 'GET', '/api/debts')).find((x) => x.person === 'Autohaus');
  assert.ok(autoDebt.auto_pay && autoDebt.monthly_rate === 100 && autoDebt.autoMonths === 1 && autoDebt.remaining === 1100, JSON.stringify(autoDebt));
  assert.equal(autoDebt.autoEnd, ymOff(11));
  await go(fatih, 'schuld');
  await fatih.waitForFunction(() => document.querySelector('#listBody').textContent.includes('jeden Monat automatisch'));
  // Fixkosten mit „Läuft bis“
  await fatih.click('#fab');
  await fatih.click('[data-qa=fix]');
  await fatih.waitForSelector('#dlg[open]');
  await fatih.fill('#dlgBody [name=name]', 'Fitnessstudio');
  await fatih.selectOption('#dlgBody [name=category]', 'Freizeit');
  await fatih.fill('#dlgBody [name=amount]', '30');
  await fatih.fill('#dlgBody [name=end_month]', ymOff(1));
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  const fit = (await api(fatih, 'GET', `/api/fixed?month=${ymOff(2)}`)).find((f) => f.name === 'Fitnessstudio');
  assert.ok(fit.end_month === ymOff(1) && fit.ended && fit.thisMonth === 0, JSON.stringify(fit));
  // ＋ → „Zahlung zu Schuld / Forderung“: Ahmet hat 100 € zurückgezahlt
  await fatih.click('#fab');
  await fatih.click('[data-qa=zahlung]');
  await fatih.waitForSelector('#dlg[open] [name=debt_pick]');
  await fatih.fill('#dlgBody [name=amount]', '100');
  const ahmet = (await api(fatih, 'GET', '/api/debts')).find((x) => x.person === 'Ahmet');
  await fatih.selectOption('#dlgBody [name=debt_pick]', String(ahmet.id));
  await fatih.waitForFunction(() => document.querySelector('#dlgBody').textContent.includes('zurückbekommen'));
  assert.equal(await fatih.inputValue('#dlgBody [name=amount]'), '100', 'Betrag bleibt beim Umschalten');
  await fatih.waitForTimeout(300); // Einblenden abwarten
  await shot(fatih, 'cloud-13-zahlung-plus.png');
  await fatih.click('#dlgForm button[type=submit]');
  await fatih.waitForSelector('#dlg', { state: 'hidden' });
  assert.equal((await api(fatih, 'GET', '/api/debts')).find((x) => x.person === 'Ahmet').remaining, ahmet.remaining - 100);
  await go(fatih, 'kosten');
  // „−“ auch bei Fixkosten, Einkommen, Schulden, Vermögen, Geburtstagen
  await fatih.click('[data-kosten=fix]');
  await fatih.waitForSelector('#fixedList .del-btn');
  assert.ok((await fatih.$$('#fixedList .del-btn')).length >= 5);
  await fatih.click('[data-kosten=einkommen]');
  await fatih.waitForSelector('#incomeList .del-btn');
  assert.equal((await fatih.$$('#incomeList .del-btn')).length, 1);
  for (const tab of ['schuld', 'vermoegen', 'geburtstag']) {
    await go(fatih, tab);
    await fatih.waitForSelector('#listBody .del-btn');
  }
  await go(fatih, 'schuld');
  await fatih.waitForSelector('#listBody .del-btn');
  await shot(fatih, 'cloud-10-schulden-minus.png');
  await go(fatih, 'stats');
  await fatih.waitForTimeout(500);
  await shot(fatih, 'cloud-3-auswertung.png');
  await frau.evaluate(() => { state.month = '2026-11'; switchTab('household'); });
  await frau.waitForTimeout(500);
  await shot(frau, 'cloud-4-haushalt.png');

  await fatih.click('[data-tab=account]');
  await fatih.click('#logout');
  await fatih.waitForSelector('#auth:not([hidden])');
  await fatih.reload();
  await fatih.waitForSelector('#auth:not([hidden])');
  await fatih.fill('#loginForm [name=email]', 'fatih@example.com');
  await fatih.fill('#loginForm [name=password]', 'neuespasswort');
  await fatih.click('#loginForm button[type=submit]');
  await fatih.waitForSelector('#app:not([hidden])');
  assert.equal((await api(fatih, 'GET', '/api/incomes')).length, 1, 'Daten nach erneutem Anmelden da');

  // ---------- 11. Mit E-Mail-Bestätigung (Standard bei Supabase) ----------
  backend.opts.confirmEmail = true;
  const neu = await newPage('neu');
  await neu.click('[data-auth-tab=register]');
  await neu.fill('#registerForm [name=name]', 'Ayse');
  await neu.fill('#registerForm [name=email]', 'ayse@example.com');
  await neu.fill('#registerForm [name=password]', 'geheim789');
  await neu.check('#registerForm input[value=join]');
  await neu.fill('#registerForm [name=inviteCode]', 'FALSCH22');
  await neu.click('#registerForm button[type=submit]');
  await neu.check('#noticeAccept');
  await neu.click('#noticeOk');
  await neu.waitForFunction(() => document.querySelector('#authError').textContent.includes('Einladungscode'));
  await neu.fill('#registerForm [name=inviteCode]', me.household.inviteCode.toLowerCase());
  await neu.click('#registerForm button[type=submit]');
  await neu.waitForFunction(() => document.querySelector('#authError').textContent.includes('E-Mail geschickt'));
  assert.equal(await neu.isVisible('#loginForm'), true, 'wechselt zur Anmeldung');
  assert.equal(await neu.inputValue('#loginForm [name=email]'), 'ayse@example.com');
  await shot(neu, 'cloud-5-email-bestaetigen.png');
  await neu.fill('#loginForm [name=password]', 'geheim789');
  await neu.click('#loginForm button[type=submit]');
  await neu.waitForFunction(() => document.querySelector('#authError').textContent.includes('bestätige zuerst'));
  backend.users.get('ayse@example.com').confirmed = true;
  await neu.click('#loginForm button[type=submit]');
  await neu.waitForSelector('#app:not([hidden])');
  assert.equal((await api(neu, 'GET', '/api/me')).household.name, 'Familie Kantarci', 'nach Bestätigung im richtigen Haushalt');

  // ---------- 12. Passwort vergessen ----------
  const vergessen = await newPage('vergessen');
  await vergessen.click('#forgotPw');
  await vergessen.waitForFunction(() => document.querySelector('#authError').textContent.includes('E-Mail-Adresse eingeben'));
  await vergessen.fill('#loginForm [name=email]', 'frau@example.com');
  await vergessen.click('#forgotPw');
  await vergessen.waitForFunction(() => document.querySelector('#authError').textContent.includes('neues Passwort'));
  assert.deepEqual(backend.resets, [{ email: 'frau@example.com', redirectTo: base }]);
  // Link aus der E-Mail: Supabase meldet die Person an und hängt #…type=recovery an die Adresse
  await frau.goto('about:blank');
  await frau.goto(base + '#access_token=x&type=recovery');
  await frau.waitForSelector('section[data-view=account]:not([hidden])');
  assert.equal(await frau.isVisible('#oldPwLabel'), false, 'altes Passwort wird nicht verlangt');
  assert.equal(new URL(frau.url()).hash, '', 'Token aus der Adresse entfernt');
  await frau.fill('#pwForm [name=newPassword]', 'ganzneu123');
  await frau.click('#pwForm button[type=submit]');
  await frau.waitForFunction(() => !document.querySelector('#oldPwLabel').hidden);
  assert.equal(backend.users.get('frau@example.com').password, 'ganzneu123');
  assert.equal(await apiErr(frau, 'POST', '/api/password', { oldPassword: 'falsch', newPassword: 'nochmalneu1' }), 'Altes Passwort ist falsch.', 'danach wieder mit altem Passwort');

  // ---------- 13. Besitzer sperrt, entsperrt und löscht ein Konto ----------
  await fatih.click('[data-tab=account]');
  await fatih.waitForFunction(() => document.querySelector('#adminList').textContent.includes('ayse@example.com'));
  assert.equal(await fatih.$$eval('#adminList li', (lis) => lis.find((li) => li.textContent.includes('fatih@example.com')).querySelectorAll('[data-kick]').length), 0, 'sich selbst nicht');
  const ayseBtn = (attr) => fatih.$eval('#adminList', (el, a) => [...el.querySelectorAll('li')].find((li) => li.textContent.includes('ayse@example.com')).querySelector(`[${a}]`).dataset[a === 'data-ban' ? 'ban' : 'kick'], attr);
  const ayseId = await ayseBtn('data-ban');
  // Knöpfe sind erst nach „Verwalten“ sichtbar
  assert.equal(await fatih.isVisible(`[data-ban="${ayseId}"]`), false, 'versteckt');
  const ayseManage = await fatih.$$eval('#adminList li', (lis) => lis.findIndex((li) => li.textContent.includes('ayse@example.com')));
  await fatih.click(`#adminList li:nth-child(${ayseManage + 1}) [data-manage]`);
  assert.equal(await fatih.isVisible(`[data-ban="${ayseId}"]`), true);
  fatih.once('dialog', (d) => d.accept());
  await fatih.click(`[data-ban="${ayseId}"]`);
  await fatih.waitForFunction(() => document.querySelector('#adminList').textContent.includes('gesperrt'));
  await fatih.waitForTimeout(250);
  await shot(fatih, 'cloud-18-sperren.png');
  // gesperrt: Anmeldung geht nicht mehr
  const ayse2 = await newPage('ayse2');
  await ayse2.fill('#loginForm [name=email]', 'ayse@example.com');
  await ayse2.fill('#loginForm [name=password]', 'geheim789');
  await ayse2.click('#loginForm button[type=submit]');
  await ayse2.waitForFunction(() => document.querySelector('#authError').textContent.includes('gesperrt'));
  // entsperren: Anmeldung geht wieder
  await fatih.click(`#adminList li:nth-child(${(await fatih.$$eval('#adminList li', (lis) => lis.findIndex((li) => li.textContent.includes('ayse@example.com')))) + 1}) [data-manage]`);
  fatih.once('dialog', (d) => d.accept());
  await fatih.click(`[data-ban="${ayseId}"]`);
  await fatih.waitForFunction(() => !document.querySelector('#adminList').textContent.includes('gesperrt'));
  await ayse2.click('#loginForm button[type=submit]');
  await ayse2.waitForSelector('#app:not([hidden])');
  // löschen: falscher Name -> nichts passiert; richtiger Name -> Konto weg
  await fatih.click(`#adminList li:nth-child(${(await fatih.$$eval('#adminList li', (lis) => lis.findIndex((li) => li.textContent.includes('ayse@example.com')))) + 1}) [data-manage]`);
  fatih.once('dialog', (d) => d.accept('Falsch'));
  await fatih.click(`[data-kick="${ayseId}"]`);
  await fatih.waitForFunction(() => document.querySelector('#toast').textContent.includes('nichts gelöscht'));
  assert.ok(backend.users.has('ayse@example.com'));
  // nach falschem Namen bleibt „Verwalten“ offen
  let promptText = '';
  fatih.once('dialog', (d) => { promptText = d.message(); d.accept('ayse'); });
  await fatih.click(`[data-kick="${ayseId}"]`);
  await fatih.waitForFunction(() => !document.querySelector('#adminList').textContent.includes('ayse@example.com'));
  assert.match(promptText, /ENDGÜLTIG/);
  assert.equal((await backend.pg.query('select count(*)::int n from auth.users where email = $1', ['ayse@example.com'])).rows[0].n, 0);
  assert.equal((await backend.pg.query('select count(*)::int n from public.members m join public.households h on h.id = m.household_id where h.name = $1', ['Familie Kantarci'])).rows[0].n, 2, 'Familie bleibt');
  assert.match(await fatih.textContent('#adminStats'), /Konten\s*2/);

  assert.deepEqual(errors, []);
  await browser.close();
  srv.close();
  console.log('Cloud-Modus: alle Prüfungen bestanden.');
})().catch((e) => { console.error(e); process.exit(1); });
