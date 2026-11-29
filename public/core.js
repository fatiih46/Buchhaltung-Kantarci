// Haushaltsbuch Kantarci – Rechenlogik und Datenzugriff.
// Läuft gleich im Node-Server (node:sqlite) und im Browser (sql.js, Cloud-Modus mit Supabase).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HaushaltCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
'use strict';

const CATEGORIES = [
  'Haus & Wohnen', 'Kredit / Abtrag', 'Nebenkosten & Energie', 'Einkaufen & Lebensmittel',
  'Auto & Verschleiß', 'Versicherungen', 'Urlaub', 'Handy, Internet & Abos',
  'Kleidung & Shopping', 'Drogerie & Haushalt', 'Essen gehen & Lieferdienste',
  'Kinder', 'Gesundheit', 'Freizeit', 'Geschenke', 'Schulden & Raten', 'Geliehenes / Rückzahlungen',
  'Spenden & Zekât', 'Sparen & Rücklagen', 'Sonstiges',
];
const INTERVALS = [1, 3, 6, 12];

const round2 = (n) => Math.round(n * 100) / 100;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function str(v, field, max = 120) {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, `${field} fehlt.`);
  return v.trim().slice(0, max);
}
// Deutsche Schreibweise verstehen: "1.400,50" -> 1400.5, "38.500" -> 38500, "12,5" -> 12.5, "12.5" -> 12.5
function parseAmount(v) {
  const t = v.trim().replace(/\s|€/g, '');
  if (!t) return NaN;
  if (t.includes(',')) return Number(t.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3}(\.\d{3})+$/.test(t)) return Number(t.replace(/\./g, ''));
  return Number(t);
}
function num(v, field, { min = 0, max = 10_000_000 } = {}) {
  const n = typeof v === 'string' ? parseAmount(v) : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${field} ist ungültig.`);
  return round2(n);
}
function interval(v) {
  const n = Number(v ?? 1);
  if (!INTERVALS.includes(n)) throw new HttpError(400, 'Intervall ist ungültig.');
  return n;
}
function category(v) {
  if (!CATEGORIES.includes(v)) throw new HttpError(400, 'Kategorie ist ungültig.');
  return v;
}
function dateStr(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, 'Datum ist ungültig.');
  return v;
}
// optionaler Monat „JJJJ-MM“ (auch „JJJJ-MM-TT“, „MM/JJJJ“ oder „MM.JJJJ“) oder null
function optMonth(v, field = 'Monat') {
  if (v == null || v === '') return null;
  const t = String(v).trim();
  let m = t.match(/^(\d{4})-(\d{2})(?:-\d{2})?$/);
  if (m && Number(m[2]) >= 1 && Number(m[2]) <= 12) return `${m[1]}-${m[2]}`;
  m = t.match(/^(\d{1,2})[./](\d{4})$/);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return `${m[2]}-${String(m[1]).padStart(2, '0')}`;
  throw new HttpError(400, `${field} ist ungültig.`);
}
function monthStr(v) {
  if (typeof v === 'string' && /^\d{4}-\d{2}$/.test(v)) return v;
  return new Date().toISOString().slice(0, 7);
}

// db: Objekt mit prepare(sql).all/get/run und exec(sql) (node:sqlite DatabaseSync oder sql.js-Wrapper)
// hooks.removeFile(path): wird aufgerufen, wenn ein Beleg gelöscht wurde
function createCore(db, hooks = {}) {
const removeFile = (p) => { if (p && hooks.removeFile) hooks.removeFile(p); };

// ---------- Datenbank-Schema ----------
function migrate() {
  db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS households (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    invite_code TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    household_id INTEGER NOT NULL REFERENCES households(id),
    name TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    pw_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS incomes (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    amount REAL NOT NULL,
    interval INTEGER NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS fixed_costs (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    interval INTEGER NOT NULL DEFAULT 1,
    share REAL NOT NULL DEFAULT 100
  );
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('mehr','weniger')),
    category TEXT NOT NULL,
    amount REAL NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_entries_user_date ON entries(user_id, date);

  -- Schulden (ich schulde) und Forderungen (mir wird geschuldet)
  CREATE TABLE IF NOT EXISTS debts (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    direction TEXT NOT NULL CHECK (direction IN ('schuld','forderung')),
    person TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL,
    start_date TEXT,
    due_date TEXT,
    monthly_rate REAL NOT NULL DEFAULT 0,
    in_budget INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS debt_payments (
    id INTEGER PRIMARY KEY,
    debt_id INTEGER NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    amount REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL
  );

  -- Geburtstage und Geschenke (ein Geschenk pro Person und Jahr)
  CREATE TABLE IF NOT EXISTS birthdays (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    day INTEGER NOT NULL,
    month INTEGER NOT NULL,
    year INTEGER,
    note TEXT NOT NULL DEFAULT ''
  );
  -- Zekât: ein Eintrag pro Jahr mit Soll, dazu Zahlungen (auch Fitre/Sadaka) mit optionalem Beleg
  CREATE TABLE IF NOT EXISTS zakat_years (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    due REAL NOT NULL DEFAULT 0,
    due_date TEXT,
    calc TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS zakat_payments (
    id INTEGER PRIMARY KEY,
    year_id INTEGER NOT NULL REFERENCES zakat_years(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    amount REAL NOT NULL,
    kind TEXT NOT NULL DEFAULT 'zekat' CHECK (kind IN ('zekat','fitre','sadaka')),
    recipient TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
    file_name TEXT,
    file_type TEXT,
    file_path TEXT
  );
  CREATE TABLE IF NOT EXISTS gifts (
    id INTEGER PRIMARY KEY,
    birthday_id INTEGER NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE,
    year INTEGER NOT NULL,
    idea TEXT NOT NULL DEFAULT '',
    budget REAL NOT NULL DEFAULT 0,
    price REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'offen' CHECK (status IN ('offen','idee','gekauft','verschenkt')),
    entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
    UNIQUE (birthday_id, year)
  );
  `);

  // Spalten nachrüsten, falls die Datenbank aus einer älteren Version stammt
  const hasColumn = (table, col) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  if (!hasColumn('fixed_costs', 'kind')) db.exec("ALTER TABLE fixed_costs ADD COLUMN kind TEXT NOT NULL DEFAULT 'fix'");
  if (!hasColumn('debt_payments', 'type')) db.exec("ALTER TABLE debt_payments ADD COLUMN type TEXT NOT NULL DEFAULT 'zahlung'");
  if (!hasColumn('entries', 'shop')) db.exec("ALTER TABLE entries ADD COLUMN shop TEXT NOT NULL DEFAULT ''");
  // Fixkosten alle 3/6/12 Monate: Datum einer Fälligkeit -> ganzer Betrag nur in den Fälligkeitsmonaten
  if (!hasColumn('fixed_costs', 'due_date')) db.exec('ALTER TABLE fixed_costs ADD COLUMN due_date TEXT');
  // „Läuft bis“ (Monat JJJJ-MM): danach zählt der Eintrag nicht mehr
  if (!hasColumn('fixed_costs', 'end_month')) db.exec('ALTER TABLE fixed_costs ADD COLUMN end_month TEXT');
  if (!hasColumn('incomes', 'end_month')) db.exec('ALTER TABLE incomes ADD COLUMN end_month TEXT');
  // Schulden/Forderungen: Rate jeden Monat automatisch abziehen (ab start_date bis due_date oder bis alles bezahlt ist)
  if (!hasColumn('debts', 'auto_pay')) db.exec('ALTER TABLE debts ADD COLUMN auto_pay INTEGER NOT NULL DEFAULT 0');

  // Belege (Fotos/PDFs) – beliebig viele pro Ausgabe, Schuld, Schulden-Zahlung, Zekât-Zahlung oder Vermögensposten
  // Ältere Datenbanken kennen 'asset' noch nicht: Tabelle einmalig mit erweiterter Prüfung neu aufbauen (Daten bleiben).
  {
    const old = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").get();
    if (old && !old.sql.includes("'asset'")) {
      db.exec(`BEGIN;
        CREATE TABLE attachments_new (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner_type TEXT NOT NULL CHECK (owner_type IN ('entry','debt','debt_payment','zakat_payment','asset')),
    owner_id INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    file_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO attachments_new SELECT id, user_id, owner_type, owner_id, file_name, file_type, file_path, created_at FROM attachments;
        DROP TABLE attachments;
        ALTER TABLE attachments_new RENAME TO attachments;
        COMMIT;`);
    }
  }
  db.exec(`
  CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    owner_type TEXT NOT NULL CHECK (owner_type IN ('entry','debt','debt_payment','zakat_payment','asset')),
    owner_id INTEGER NOT NULL,
    file_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    file_path TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_attachments_owner ON attachments(owner_type, owner_id);
  INSERT INTO attachments (user_id, owner_type, owner_id, file_name, file_type, file_path)
    SELECT y.user_id, 'zakat_payment', p.id, COALESCE(p.file_name, 'beleg'), p.file_type, p.file_path
    FROM zakat_payments p JOIN zakat_years y ON y.id = p.year_id WHERE p.file_path IS NOT NULL;
  UPDATE zakat_payments SET file_name = NULL, file_type = NULL, file_path = NULL WHERE file_path IS NOT NULL;
  `);

  // Vermögen: Posten (Euro-Wert oder Gramm bei Edelmetallen) mit Zu-/Abgängen; reine Übersicht
  db.exec(`
  CREATE TABLE IF NOT EXISTS assets (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    quantity REAL NOT NULL DEFAULT 0,
    purity REAL,
    zakat INTEGER NOT NULL DEFAULT 1,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (date('now'))
  );
  CREATE TABLE IF NOT EXISTS asset_moves (
    id INTEGER PRIMARY KEY,
    asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    amount REAL NOT NULL,
    note TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS user_settings (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  -- Teilzahlungen für ein Geschenk (z. B. kostet 1.500 €, 200 € schon bezahlt)
  CREATE TABLE IF NOT EXISTS gift_payments (
    id INTEGER PRIMARY KEY,
    birthday_id INTEGER NOT NULL REFERENCES birthdays(id) ON DELETE CASCADE,
    year INTEGER NOT NULL,
    date TEXT NOT NULL,
    amount REAL NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL
  );
  `);
}

// ---------- Schulden, Forderungen, Geburtstage ----------
function debtsFor(userId) {
  const debts = db.prepare('SELECT * FROM debts WHERE user_id = ? ORDER BY direction, person').all(userId);
  const payStmt = db.prepare('SELECT * FROM debt_payments WHERE debt_id = ? ORDER BY date DESC, id DESC');
  return debts.map((d) => {
    const payments = payStmt.all(d.id).map((p) => ({ ...p, files: attCount('debt_payment', p.id) }));
    // "zahlung" = Rückzahlung (Betrag wird kleiner), "erhoehung" = weiteres Geld geliehen/verliehen (Betrag wird größer)
    const paid = round2(payments.filter((p) => p.type !== 'erhoehung').reduce((s, p) => s + p.amount, 0));
    const increased = round2(payments.filter((p) => p.type === 'erhoehung').reduce((s, p) => s + p.amount, 0));
    const total = round2(d.amount + increased);
    // automatisch abgezogene Raten bis einschließlich diesen Monat
    const auto = autoPlan(d, total - paid);
    const autoMonths = auto.monthsUntil(currentMonth());
    const autoPaid = round2(auto.paidUntil(currentMonth()));
    const remaining = round2(total - paid - autoPaid);
    const monthsLeft = d.monthly_rate > 0 && remaining > 0 ? Math.ceil(remaining / d.monthly_rate) : null;
    const files = attCount('debt', d.id);
    return { ...d, in_budget: !!d.in_budget, auto_pay: !!d.auto_pay, payments, paid, increased, total, remaining, done: remaining <= 0, monthsLeft,
      autoPaid, autoMonths, autoEnd: auto.lastMonth,
      files, filesTotal: files + payments.reduce((n, p) => n + p.files, 0) };
  });
}

const currentMonth = () => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}`; };
// Plan für „Rate jeden Monat automatisch abziehen“: ab dem Monat von start_date, höchstens bis due_date,
// und nur so lange, bis der Betrag (capacity = gesamt − von Hand bezahlt) erreicht ist
function autoPlan(d, capacity) {
  const active = !!d.auto_pay && d.monthly_rate > 0 && !!d.start_date && capacity > 0;
  const start = active ? monthIndex(d.start_date.slice(0, 7)) : 0;
  const end = active && d.due_date ? monthIndex(d.due_date.slice(0, 7)) : Infinity;
  const count = active ? Math.min(Math.ceil(capacity / d.monthly_rate), end - start + 1) : 0; // Anzahl Raten insgesamt
  const rateIn = (month) => {
    if (!active) return 0;
    const k = monthIndex(month) - start;
    if (k < 0 || k >= count) return 0;
    return Math.min(d.monthly_rate, capacity - k * d.monthly_rate);
  };
  const monthsUntil = (month) => (active ? Math.max(0, Math.min(count, monthIndex(month) - start + 1)) : 0);
  const paidUntil = (month) => { let s = 0; for (let k = 0; k < monthsUntil(month); k++) s += Math.min(d.monthly_rate, capacity - k * d.monthly_rate); return s; };
  const last = active && count > 0 ? start + count - 1 : null;
  const lastMonth = last == null ? null : `${Math.floor(last / 12)}-${String((last % 12) + 1).padStart(2, '0')}`;
  return { rateIn, monthsUntil, paidUntil, lastMonth };
}

function todayParts() {
  const t = new Date();
  return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate(), date: new Date(t.getFullYear(), t.getMonth(), t.getDate()) };
}
function birthdaysFor(userId) {
  const today = todayParts();
  const list = db.prepare('SELECT * FROM birthdays WHERE user_id = ?').all(userId);
  const giftStmt = db.prepare('SELECT * FROM gifts WHERE birthday_id = ? ORDER BY year DESC');
  const giftPayStmt = db.prepare('SELECT * FROM gift_payments WHERE birthday_id = ? ORDER BY date DESC, id DESC');
  return list.map((b) => {
    // 29. Februar in Nicht-Schaltjahren -> 28. Februar
    const dateIn = (y) => {
      const dim = new Date(y, b.month, 0).getDate();
      return new Date(y, b.month - 1, Math.min(b.day, dim));
    };
    let nextYear = today.y;
    if (dateIn(nextYear) < today.date) nextYear++;
    const next = dateIn(nextYear);
    const daysUntil = Math.round((next - today.date) / 86400_000);
    const pays = giftPayStmt.all(b.id);
    // Kosten = Preis (sonst Budget); bezahlt = Summe der Teilzahlungen; offen = Rest
    const withPay = (g) => {
      const payments = pays.filter((p) => p.year === g.year);
      const paid = round2(payments.reduce((s, p) => s + p.amount, 0));
      const cost = g.price || g.budget || 0;
      return { ...g, payments, paid, cost, open: round2(Math.max(0, cost - paid)) };
    };
    const gifts = giftStmt.all(b.id).map(withPay);
    // Zahlungen für ein Jahr ohne geplantes Geschenk: trotzdem anzeigen
    for (const y of new Set(pays.map((p) => p.year))) {
      if (!gifts.some((g) => g.year === y)) gifts.push(withPay({ birthday_id: b.id, year: y, idea: '', budget: 0, price: 0, status: 'offen', entry_id: null }));
    }
    gifts.sort((x, y) => y.year - x.year);
    const gift = gifts.find((g) => g.year === nextYear) || null;
    const iso = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
    return { ...b, nextYear, nextDate: iso, daysUntil, turns: b.year ? nextYear - b.year : null, gift, gifts };
  }).sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name, 'de'));
}

function bookEntry(userId, { date, kind, category, amount, note, shop = '' }) {
  return Number(db.prepare('INSERT INTO entries (user_id, date, kind, category, amount, note, shop) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(userId, date, kind, category, amount, note.slice(0, 200), shop.slice(0, 60)).lastInsertRowid);
}

// ---------- Berechnungen ----------
// ---------- Fixkosten: monatlich, verteilt oder im Fälligkeitsmonat ----------
const monthIndex = (ym) => { const [y, m] = ym.split('-').map(Number); return y * 12 + (m - 1); };
// wird im Fälligkeitsmonat abgezogen (nur Fixkosten mit Intervall > 1 und Datum)
const isDueMode = (f) => f.kind !== 'budget' && f.interval > 1 && !!f.due_date;
function isDueIn(f, month) {
  if (!isDueMode(f)) return false;
  const diff = monthIndex(month) - monthIndex(f.due_date.slice(0, 7));
  return diff >= 0 && diff % f.interval === 0;
}
// Betrag (eigener Anteil), der in diesem Monat zählt
function fixedAmountFor(f, month) {
  if (f.end_month && month > f.end_month) return 0;
  const share = f.share / 100;
  if (isDueMode(f)) return isDueIn(f, month) ? f.amount * share : 0;
  return (f.amount / f.interval) * share;
}
// nächste Fälligkeit ab heute (Tag wird an kürzere Monate angepasst, z. B. 31. -> 30.)
function nextDueDate(f, today = new Date()) {
  if (!isDueMode(f)) return null;
  const endIso = f.end_month ? `${f.end_month}-31` : null;
  const [y, m, d] = f.due_date.split('-').map(Number);
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  for (let i = 0; i < 1000; i++) {
    const idx = y * 12 + (m - 1) + i * f.interval;
    const yy = Math.floor(idx / 12), mm = (idx % 12) + 1;
    const dd = Math.min(d, new Date(yy, mm, 0).getDate());
    const iso = `${yy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
    if (endIso && iso > endIso) return null;
    if (iso >= todayStr) return iso;
  }
  return null;
}

function summaryFor(userId, month) {
  const incomes = db.prepare('SELECT * FROM incomes WHERE user_id = ?').all(userId);
  const fixed = db.prepare('SELECT * FROM fixed_costs WHERE user_id = ?').all(userId);
  const entries = db.prepare("SELECT * FROM entries WHERE user_id = ? AND substr(date, 1, 7) = ?").all(userId, month);

  const income = round2(incomes.filter((i) => !i.end_month || month <= i.end_month).reduce((s, i) => s + i.amount / i.interval, 0));
  const cats = {};
  const cat = (name) => (cats[name] ||= { fixed: 0, budget: 0, spent: 0, refund: 0, count: 0 });
  const dueThisMonth = [];
  for (const f of fixed) {
    const monthly = fixedAmountFor(f, month);
    if (f.kind === 'budget') cat(f.category).budget += monthly; else cat(f.category).fixed += monthly;
    if (isDueIn(f, month)) dueThisMonth.push({ name: f.name, amount: round2(monthly), interval: f.interval });
  }
  // Raten von Schulden, die "bei Fixkosten mitzählen" sollen (solange noch etwas offen ist)
  const debts = debtsFor(userId);
  for (const d of debts) {
    if (d.auto_pay) {
      // automatisch: Schuld-Rate zählt als Fixkosten, Forderungs-Rate als Einnahme – nach Plan, auch für andere Monate
      const amt = autoPlan(d, d.total - d.paid).rateIn(month);
      if (!amt) continue;
      if (d.direction === 'schuld') cat('Schulden & Raten').fixed += amt;
      else cat('Geliehenes / Rückzahlungen').refund += amt;
      continue;
    }
    if (d.direction !== 'schuld' || !d.in_budget || d.monthly_rate <= 0 || d.remaining <= 0) continue;
    if (d.start_date && d.start_date.slice(0, 7) > month) continue;
    if (d.due_date && month > d.due_date.slice(0, 7)) continue;
    cat('Schulden & Raten').fixed += Math.min(d.monthly_rate, d.remaining);
  }
  for (const e of entries) {
    const c = cat(e.category);
    if (e.kind === 'mehr') { c.spent += e.amount; c.count++; } else c.refund += e.amount;
  }

  let fixedTotal = 0, budgetTotal = 0, spent = 0, refunds = 0, variableCost = 0, budgetLeft = 0, overBudget = 0;
  const categories = Object.entries(cats).map(([name, c]) => {
    // Ausgaben verbrauchen zuerst das Budget der Kategorie; erst darüber hinaus kostet es extra.
    const variable = Math.max(c.budget, c.spent);
    fixedTotal += c.fixed; budgetTotal += c.budget; spent += c.spent; refunds += c.refund; variableCost += variable;
    if (c.budget > 0) { budgetLeft += Math.max(0, c.budget - c.spent); overBudget += Math.max(0, c.spent - c.budget); }
    return { name, fixed: round2(c.fixed), budget: round2(c.budget), spent: round2(c.spent), refund: round2(c.refund),
      count: c.count, total: round2(c.fixed + variable) };
  }).filter((c) => c.total > 0 || c.refund > 0).sort((a, b) => b.total - a.total);

  fixedTotal = round2(fixedTotal);
  const available = round2(income - fixedTotal - variableCost + refunds);
  return {
    month, income, fixedTotal,
    budgetTotal: round2(budgetTotal), spent: round2(spent), budgetLeft: round2(budgetLeft), overBudget: round2(overBudget),
    refunds: round2(refunds),
    plannedAvailable: round2(income - fixedTotal - budgetTotal),
    available, categories, dueThisMonth,
    debtsOpen: round2(debts.filter((d) => d.direction === 'schuld').reduce((s, d) => s + Math.max(0, d.remaining), 0)),
    receivablesOpen: round2(debts.filter((d) => d.direction === 'forderung').reduce((s, d) => s + Math.max(0, d.remaining), 0)),
    zakatOpen: zakatFor(userId).totals.open,
    assetsTotal: assetsFor(userId).totals.total,
    upcomingBirthdays: birthdaysFor(userId).filter((b) => b.daysUntil <= 30).slice(0, 5)
      .map((b) => ({ name: b.name, nextDate: b.nextDate, daysUntil: b.daysUntil, turns: b.turns, gift: b.gift })),
  };
}

// ---------- Auswertung & Sparpotenzial ----------
const shopKey = (e) => e.shop || `${e.category} (ohne Händler)`;
function statsFor(userId, month) {
  const cur = summaryFor(userId, month);
  const entries = db.prepare("SELECT * FROM entries WHERE user_id = ? AND kind = 'mehr' AND substr(date, 1, 7) = ?").all(userId, month);

  const group = (list, key) => {
    const m = {};
    for (const e of list) { const k = key(e); (m[k] ||= { name: k, total: 0, count: 0 }); m[k].total += e.amount; m[k].count++; }
    return Object.values(m).map((x) => ({ ...x, total: round2(x.total) })).sort((a, b) => b.total - a.total);
  };
  const byShop = group(entries, shopKey);

  // Verlauf: die letzten 6 Monate inkl. aktuellem
  const [y, mo] = month.split('-').map(Number);
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(y, mo - 1 - i, 1);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const trend = months.map((m) => {
    const s = m === month ? cur : summaryFor(userId, m);
    return { month: m, spent: s.spent, fixedTotal: s.fixedTotal, income: s.income, available: s.available };
  });
  // Reichen die Budgets? Pro Budget-Kategorie die letzten 6 Monate: Budget gegen tatsächliche Ausgaben
  const budgetItems = db.prepare("SELECT * FROM fixed_costs WHERE user_id = ? AND kind = 'budget'").all(userId);
  const budgetCats = [...new Set(budgetItems.map((f) => f.category))];
  const spentStmt = db.prepare("SELECT COALESCE(SUM(amount), 0) AS s FROM entries WHERE user_id = ? AND kind = 'mehr' AND category = ? AND substr(date, 1, 7) = ?");
  const budgetHistory = budgetCats.map((cat) => {
    const items = budgetItems.filter((f) => f.category === cat);
    return budgetReport(cat, months.map((m) => ({
      month: m,
      budget: round2(items.reduce((t, f) => t + fixedAmountFor(f, m), 0)),
      spent: round2(spentStmt.get(userId, cat, m).s),
    })), { fixedId: items.length === 1 ? items[0].id : null });
  });

  // Durchschnitt der 3 Vormonate, nur Monate mit erfassten Ausgaben
  const prevMonths = months.slice(2, 5);
  const prevEntries = db.prepare(`SELECT * FROM entries WHERE user_id = ? AND kind = 'mehr'
    AND substr(date, 1, 7) IN (${prevMonths.map(() => '?').join(',')})`).all(userId, ...prevMonths);
  const activeMonths = new Set(prevEntries.map((e) => e.date.slice(0, 7))).size;
  const avg = (list) => activeMonths ? round2(list.reduce((s, e) => s + e.amount, 0) / activeMonths) : null;
  const avgSpent = avg(prevEntries);
  const avgBy = (key) => {
    const m = {};
    for (const e of prevEntries) { const k = key(e); m[k] = (m[k] || 0) + e.amount; }
    for (const k in m) m[k] = round2(m[k] / activeMonths);
    return m;
  };
  const avgShop = activeMonths ? avgBy(shopKey) : {};
  const avgCat = activeMonths ? avgBy((e) => e.category) : {};

  const small = entries.filter((e) => e.amount < 20);
  const top = [...entries].sort((a, b) => b.amount - a.amount).slice(0, 5)
    .map((e) => ({ date: e.date, shop: e.shop, category: e.category, amount: e.amount, note: e.note }));

  // Sparpotenzial
  const tips = [];
  const fmt = (n) => n.toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
  for (const c of cur.categories) {
    if (c.budget > 0 && c.spent > c.budget)
      tips.push({ type: 'warn', title: `${c.name}: ${fmt(c.spent - c.budget)} über Budget`,
        text: `Budget ${fmt(c.budget)}, ausgegeben ${fmt(c.spent)}.`, amount: round2(c.spent - c.budget) });
  }
  const flaggedShops = new Set();
  for (const s of byShop) {
    const a = avgShop[s.name];
    if (a && s.total > a * 1.2 && s.total - a >= 15) {
      flaggedShops.add(s.name);
      tips.push({ type: 'warn', title: `${s.name}: ${fmt(s.total - a)} mehr als üblich`,
        text: `Diesen Monat ${fmt(s.total)}, sonst im Schnitt ${fmt(a)}.`, amount: round2(s.total - a) });
    }
  }
  for (const c of cur.categories) {
    const a = avgCat[c.name];
    // nicht doppelt melden, wenn ein Händler dieser Kategorie schon auffällt
    const covered = entries.some((e) => e.category === c.name && flaggedShops.has(shopKey(e)));
    if (!c.budget && !covered && a && c.spent > a * 1.2 && c.spent - a >= 15)
      tips.push({ type: 'warn', title: `${c.name}: ${fmt(c.spent - a)} mehr als üblich`,
        text: `Diesen Monat ${fmt(c.spent)}, sonst im Schnitt ${fmt(a)}.`, amount: round2(c.spent - a) });
  }
  // Händler, deren Käufe komplett in Budget-Kategorien unterhalb des Budgets liegen, brauchen keinen Spartipp
  const withinBudget = (shop) => entries.filter((e) => shopKey(e) === shop).every((e) => {
    const c = cur.categories.find((x) => x.name === e.category);
    return c && c.budget > 0 && c.spent <= c.budget;
  });
  const topShop = byShop.find((s) => !s.name.endsWith('(ohne Händler)') && !flaggedShops.has(s.name) && !withinBudget(s.name));
  if (topShop && topShop.total >= 30) {
    const save = round2(topShop.total * 0.25);
    tips.push({ type: 'idea', title: `Bei ${topShop.name} 25 % weniger = ${fmt(save * 12)} im Jahr`,
      text: `Dort hast du diesen Monat viel ausgegeben (${fmt(topShop.total)} bei ${topShop.count} Kauf${topShop.count === 1 ? '' : 'en'}). Ein Viertel weniger spart ${fmt(save)} pro Monat.`,
      amount: save });
  }
  if (small.length >= 5) {
    const sum = round2(small.reduce((s, e) => s + e.amount, 0));
    tips.push({ type: 'idea', title: `${small.length} Kleinkäufe unter 20 € = ${fmt(sum)}`,
      text: `Kleine Beträge summieren sich – aufs Jahr gerechnet ca. ${fmt(sum * 12)}.`, amount: round2(sum / 2) });
  }
  if (cur.budgetLeft > 0)
    tips.push({ type: 'good', title: `${fmt(cur.budgetLeft)} Budget noch nicht verbraucht`,
      text: 'Was davon am Monatsende übrig bleibt, kannst du direkt zur Seite legen.', amount: 0 });
  if (cur.income > 0 && cur.available > 0)
    tips.push({ type: 'good', title: `${fmt(cur.available)} bleiben dir diesen Monat`,
      text: `Das ist eine Sparquote von ${Math.round((cur.available / cur.income) * 100)} %. Legst du das jeden Monat zurück, sind es ${fmt(cur.available * 12)} im Jahr.`, amount: 0 });
  const potential = round2(tips.reduce((s, t) => s + (t.amount || 0), 0));

  return {
    month, summary: cur, byShop, trend, avgSpent, activeMonths,
    count: entries.length, avgPurchase: entries.length ? round2(cur.spent / entries.length) : 0,
    smallCount: small.length, smallTotal: round2(small.reduce((s, e) => s + e.amount, 0)),
    top, tips, potential, budgetHistory,
    savingsRate: cur.income > 0 ? Math.round((cur.available / cur.income) * 100) : null,
  };
}

// ---------- Routen ----------
const routes = [];
const route = (method, pattern, handler, { auth = true, raw = false } = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '(\\d+)'; }) + '$');
  routes.push({ method, re, keys, handler, auth, raw });
};

route('GET', '/api/meta', () => ({ categories: CATEGORIES, intervals: INTERVALS }), { auth: false });

// Einkommen
route('GET', '/api/incomes', ({ user, query }) => {
  const month = monthStr(query && query.get('month'));
  return db.prepare('SELECT * FROM incomes WHERE user_id = ? ORDER BY amount DESC').all(user.id)
    .map((i) => ({ ...i, ended: !!i.end_month && month > i.end_month }));
});
const incomeFields = (body) => [str(body.name, 'Bezeichnung'), num(body.amount, 'Betrag'), interval(body.interval), optMonth(body.end_month, 'Läuft bis')];
route('POST', '/api/incomes', ({ user, body }) => {
  db.prepare('INSERT INTO incomes (name, amount, interval, end_month, user_id) VALUES (?, ?, ?, ?, ?)').run(...incomeFields(body), user.id);
  return { ok: true };
});
route('PUT', '/api/incomes/:id', ({ user, body, params }) => {
  const r = db.prepare('UPDATE incomes SET name = ?, amount = ?, interval = ?, end_month = ? WHERE id = ? AND user_id = ?')
    .run(...incomeFields(body), params.id, user.id);
  if (!r.changes) throw new HttpError(404, 'Nicht gefunden.');
  return { ok: true };
});
route('DELETE', '/api/incomes/:id', ({ user, params }) => {
  db.prepare('DELETE FROM incomes WHERE id = ? AND user_id = ?').run(params.id, user.id);
  return { ok: true };
});

// Fixkosten / Budgets
const fixedKind = (v) => (v === 'budget' ? 'budget' : 'fix');
route('GET', '/api/fixed', ({ user, query }) => {
  const month = monthStr(query && query.get('month'));
  return db.prepare('SELECT * FROM fixed_costs WHERE user_id = ? ORDER BY category, name').all(user.id).map((f) => ({
    ...f, dueMode: isDueMode(f), thisMonth: round2(fixedAmountFor(f, month)), dueNow: isDueIn(f, month) && !(f.end_month && month > f.end_month),
    nextDue: nextDueDate(f), ended: !!f.end_month && month > f.end_month,
  }));
});
// Fixkosten-Felder; bei 3/6/12 Monaten: due_mode „faellig“ (ganzer Betrag im Fälligkeitsmonat, Datum nötig) oder „verteilt“
function fixedFields(body) {
  const kind = fixedKind(body.kind);
  const iv = interval(body.interval);
  let due = null;
  if (kind === 'fix' && iv > 1 && body.due_mode === 'faellig') {
    if (!body.due_date) throw new HttpError(400, 'Bitte das Datum der nächsten Fälligkeit angeben.');
    due = dateStr(body.due_date);
  }
  return [str(body.name, 'Bezeichnung'), category(body.category), num(body.amount, 'Betrag'),
    iv, num(body.share ?? 100, 'Anteil', { min: 1, max: 100 }), kind, due, optMonth(body.end_month, 'Läuft bis')];
}
route('POST', '/api/fixed', ({ user, body }) => {
  db.prepare('INSERT INTO fixed_costs (name, category, amount, interval, share, kind, due_date, end_month, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(...fixedFields(body), user.id);
  return { ok: true };
});
route('PUT', '/api/fixed/:id', ({ user, body, params }) => {
  const r = db.prepare('UPDATE fixed_costs SET name = ?, category = ?, amount = ?, interval = ?, share = ?, kind = ?, due_date = ?, end_month = ? WHERE id = ? AND user_id = ?')
    .run(...fixedFields(body), params.id, user.id);
  if (!r.changes) throw new HttpError(404, 'Nicht gefunden.');
  return { ok: true };
});
route('DELETE', '/api/fixed/:id', ({ user, params }) => {
  db.prepare('DELETE FROM fixed_costs WHERE id = ? AND user_id = ?').run(params.id, user.id);
  return { ok: true };
});

// Variable Ausgaben & Einnahmen/Erstattungen
function normShop(userId, v) {
  if (typeof v !== 'string' || !v.trim()) return '';
  const shop = v.trim().replace(/\s+/g, ' ').slice(0, 60);
  // gleiche Schreibweise wie bei früheren Einträgen verwenden ("vinted" -> "Vinted")
  const known = db.prepare("SELECT shop FROM entries WHERE user_id = ? AND lower(shop) = lower(?) AND shop <> '' LIMIT 1").get(userId, shop);
  return known ? known.shop : shop;
}
function entryFields(userId, body) {
  return [
    dateStr(body.date), body.kind === 'weniger' ? 'weniger' : 'mehr', category(body.category), num(body.amount, 'Betrag', { min: 0.01 }),
    typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '', normShop(userId, body.shop),
  ];
}
route('GET', '/api/entries', ({ user, query }) =>
  db.prepare(`SELECT e.*, (SELECT COUNT(*) FROM attachments a WHERE a.owner_type = 'entry' AND a.owner_id = e.id) AS files
    FROM entries e WHERE user_id = ? AND substr(date, 1, 7) = ? ORDER BY date DESC, id DESC`)
    .all(user.id, monthStr(query.get('month'))));
route('POST', '/api/entries', ({ user, body }) => {
  const id = Number(db.prepare('INSERT INTO entries (date, kind, category, amount, note, shop, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(...entryFields(user.id, body), user.id).lastInsertRowid);
  return { ok: true, id };
});
route('PUT', '/api/entries/:id', ({ user, body, params }) => {
  const r = db.prepare('UPDATE entries SET date = ?, kind = ?, category = ?, amount = ?, note = ?, shop = ? WHERE id = ? AND user_id = ?')
    .run(...entryFields(user.id, body), params.id, user.id);
  if (!r.changes) throw new HttpError(404, 'Nicht gefunden.');
  return { ok: true };
});
route('DELETE', '/api/entries/:id', ({ user, params }) => {
  deleteEntry(user.id, params.id);
  return { ok: true };
});
// Bisher genutzte Händler mit zuletzt verwendeter Kategorie (für Vorschläge im Formular)
route('GET', '/api/shops', ({ user }) =>
  db.prepare(`SELECT shop, COUNT(*) AS count,
      (SELECT e2.category FROM entries e2 WHERE e2.user_id = e.user_id AND e2.shop = e.shop ORDER BY e2.date DESC, e2.id DESC LIMIT 1) AS category
    FROM entries e WHERE user_id = ? AND shop <> '' GROUP BY shop ORDER BY count DESC LIMIT 50`).all(user.id));
route('GET', '/api/stats', ({ user, query }) => statsFor(user.id, monthStr(query.get('month'))));

// Übersichten
route('GET', '/api/summary', ({ user, query }) => summaryFor(user.id, monthStr(query.get('month'))));

// Schulden & Forderungen
function optDate(v) {
  if (v == null || v === '') return null;
  return dateStr(v);
}
function debtFields(body) {
  return [
    body.direction === 'forderung' ? 'forderung' : 'schuld',
    str(body.person, 'Person / Gläubiger', 120),
    typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '',
    num(body.amount, 'Betrag', { min: 0.01 }),
    optDate(body.start_date),
    optDate(body.due_date),
    body.monthly_rate === '' || body.monthly_rate == null ? 0 : num(body.monthly_rate, 'Monatliche Rate'),
    body.in_budget === true || body.in_budget === 'on' || body.in_budget === '1' ? 1 : 0,
    typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '',
    autoPayField(body),
  ];
}
function autoPayField(body) {
  if (!(body.auto_pay === true || body.auto_pay === 'on' || body.auto_pay === '1')) return 0;
  const rate = body.monthly_rate === '' || body.monthly_rate == null ? 0 : num(body.monthly_rate, 'Monatliche Rate');
  if (!rate || !body.start_date) throw new HttpError(400, 'Für das automatische Abziehen bitte Rate pro Monat und „Ab wann“ angeben.');
  return 1;
}
function ownDebt(userId, id) {
  const d = db.prepare('SELECT * FROM debts WHERE id = ? AND user_id = ?').get(id, userId);
  if (!d) throw new HttpError(404, 'Nicht gefunden.');
  return d;
}
route('GET', '/api/debts', ({ user }) => debtsFor(user.id));
// Geldbewegung für Schuld/Forderung als Einnahme bzw. Ausgabe im Monat buchen
function bookDebtMovement(userId, d, type, date, amount, note) {
  const isDebt = d.direction === 'schuld';
  const increase = type === 'erhoehung';
  // Geld fließt zu mir: Schuld wird größer (geliehen bekommen) oder Forderung wird kleiner (zurückbekommen)
  const incoming = isDebt ? increase : !increase;
  const text = isDebt
    ? (increase ? `Geliehen von ${d.person}` : `Rückzahlung an ${d.person}`)
    : (increase ? `Verliehen an ${d.person}` : `Rückzahlung von ${d.person}`);
  return bookEntry(userId, {
    date, amount, shop: d.person,
    kind: incoming ? 'weniger' : 'mehr',
    category: isDebt && !increase ? 'Schulden & Raten' : 'Geliehenes / Rückzahlungen',
    note: `${text}${note ? ' – ' + note : ''}`,
  });
}
const isChecked = (v) => v === true || v === 'on' || v === '1';

route('POST', '/api/debts', ({ user, body }) => {
  const fields = debtFields(body);
  const id = Number(db.prepare(`INSERT INTO debts (direction, person, title, amount, start_date, due_date, monthly_rate, in_budget, note, auto_pay, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(...fields, user.id).lastInsertRowid);
  if (isChecked(body.book)) {
    const d = ownDebt(user.id, id);
    const t = todayParts();
    const date = d.start_date || `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`;
    // Der Anfangsbetrag ist wie eine "Erhöhung" von 0 aus: Geld bekommen (Schuld) bzw. Geld weggegeben (Forderung)
    bookDebtMovement(user.id, d, 'erhoehung', date, d.amount, d.title);
  }
  return { ok: true, id };
});
route('PUT', '/api/debts/:id', ({ user, body, params }) => {
  ownDebt(user.id, params.id);
  db.prepare(`UPDATE debts SET direction = ?, person = ?, title = ?, amount = ?, start_date = ?, due_date = ?,
    monthly_rate = ?, in_budget = ?, note = ?, auto_pay = ? WHERE id = ? AND user_id = ?`).run(...debtFields(body), params.id, user.id);
  return { ok: true };
});
route('DELETE', '/api/debts/:id', ({ user, params }) => {
  ownDebt(user.id, params.id);
  deleteAttachments('debt_payment', db.prepare('SELECT id FROM debt_payments WHERE debt_id = ?').all(params.id).map((r) => r.id));
  deleteAttachments('debt', [params.id]);
  db.prepare('DELETE FROM debts WHERE id = ? AND user_id = ?').run(params.id, user.id);
  return { ok: true };
});
route('POST', '/api/debts/:id/payments', ({ user, body, params }) => {
  const d = ownDebt(user.id, params.id);
  const type = body.type === 'erhoehung' ? 'erhoehung' : 'zahlung';
  const date = dateStr(body.date);
  const amount = num(body.amount, 'Betrag', { min: 0.01 });
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
  const entryId = isChecked(body.book) ? bookDebtMovement(user.id, d, type, date, amount, note) : null;
  const id = Number(db.prepare('INSERT INTO debt_payments (debt_id, date, amount, note, entry_id, type) VALUES (?, ?, ?, ?, ?, ?)')
    .run(d.id, date, amount, note, entryId, type).lastInsertRowid);
  return { ok: true, id };
});
route('DELETE', '/api/payments/:id', ({ user, params }) => {
  const p = db.prepare(`SELECT p.* FROM debt_payments p JOIN debts d ON d.id = p.debt_id
    WHERE p.id = ? AND d.user_id = ?`).get(params.id, user.id);
  if (!p) throw new HttpError(404, 'Nicht gefunden.');
  deleteAttachments('debt_payment', [p.id]);
  db.prepare('DELETE FROM debt_payments WHERE id = ?').run(p.id);
  if (p.entry_id) deleteEntry(user.id, p.entry_id);
  return { ok: true };
});

// Geburtstage & Geschenke
function birthdayFields(body) {
  const day = num(body.day, 'Tag', { min: 1, max: 31 });
  const month = num(body.month, 'Monat', { min: 1, max: 12 });
  if (!Number.isInteger(day) || !Number.isInteger(month) || day > new Date(2000, month, 0).getDate())
    throw new HttpError(400, 'Datum ist ungültig.');
  const year = body.year === '' || body.year == null ? null : num(body.year, 'Geburtsjahr', { min: 1900, max: 2100 });
  if (year !== null && !Number.isInteger(year)) throw new HttpError(400, 'Geburtsjahr ist ungültig.');
  return [str(body.name, 'Name', 120), day, month, year, typeof body.note === 'string' ? body.note.trim().slice(0, 300) : ''];
}
route('GET', '/api/birthdays', ({ user }) => birthdaysFor(user.id));
route('POST', '/api/birthdays', ({ user, body }) => {
  const id = Number(db.prepare('INSERT INTO birthdays (name, day, month, year, note, user_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(...birthdayFields(body), user.id).lastInsertRowid);
  return { ok: true, id };
});
route('PUT', '/api/birthdays/:id', ({ user, body, params }) => {
  const r = db.prepare('UPDATE birthdays SET name = ?, day = ?, month = ?, year = ?, note = ? WHERE id = ? AND user_id = ?')
    .run(...birthdayFields(body), params.id, user.id);
  if (!r.changes) throw new HttpError(404, 'Nicht gefunden.');
  return { ok: true };
});
route('DELETE', '/api/birthdays/:id', ({ user, params }) => {
  db.prepare('DELETE FROM birthdays WHERE id = ? AND user_id = ?').run(params.id, user.id);
  return { ok: true };
});
route('PUT', '/api/birthdays/:id/gift', ({ user, body, params }) => {
  const b = db.prepare('SELECT * FROM birthdays WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!b) throw new HttpError(404, 'Nicht gefunden.');
  const year = num(body.year, 'Jahr', { min: 1900, max: 2100 });
  const idea = typeof body.idea === 'string' ? body.idea.trim().slice(0, 200) : '';
  const budget = body.budget === '' || body.budget == null ? 0 : num(body.budget, 'Budget');
  const price = body.price === '' || body.price == null ? 0 : num(body.price, 'Preis');
  const status = ['offen', 'idee', 'gekauft', 'verschenkt'].includes(body.status) ? body.status : (idea ? 'idee' : 'offen');

  const existing = db.prepare('SELECT * FROM gifts WHERE birthday_id = ? AND year = ?').get(b.id, year);
  let entryId = existing ? existing.entry_id : null;
  const bought = status === 'gekauft' || status === 'verschenkt';
  if (entryId && price > 0) {
    // bereits gebuchte Ausgabe an den neuen Preis anpassen
    db.prepare('UPDATE entries SET amount = ? WHERE id = ? AND user_id = ?').run(price, entryId, user.id);
  } else if (entryId && price <= 0) {
    deleteEntry(user.id, entryId);
    entryId = null;
  } else if (!entryId && bought && price > 0 && (body.book === true || body.book === 'on')
    // mit Teilzahlungen wird jede Zahlung einzeln gebucht – nicht noch einmal der ganze Preis
    && !db.prepare('SELECT 1 FROM gift_payments WHERE birthday_id = ? AND year = ?').get(b.id, year)) {
    const t = todayParts();
    entryId = bookEntry(user.id, {
      date: `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`,
      kind: 'mehr', category: 'Geschenke', amount: price,
      note: `Geschenk für ${b.name}${idea ? ': ' + idea : ''}`,
    });
  }
  db.prepare(`INSERT INTO gifts (birthday_id, year, idea, budget, price, status, entry_id) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (birthday_id, year) DO UPDATE SET idea = excluded.idea, budget = excluded.budget,
    price = excluded.price, status = excluded.status, entry_id = excluded.entry_id`)
    .run(b.id, year, idea, budget, price, status, entryId);
  return { ok: true };
});


// Teilzahlung für ein Geschenk (optional als Ausgabe „Geschenke“ im Monat gebucht)
route('POST', '/api/birthdays/:id/gift/payments', ({ user, body, params }) => {
  const b = db.prepare('SELECT * FROM birthdays WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!b) throw new HttpError(404, 'Nicht gefunden.');
  const year = num(body.year, 'Jahr', { min: 1900, max: 2100 });
  const date = dateStr(body.date);
  const amount = num(body.amount, 'Betrag', { min: 0.01 });
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
  const g = db.prepare('SELECT * FROM gifts WHERE birthday_id = ? AND year = ?').get(b.id, year);
  // war schon der ganze Preis gebucht: ab jetzt zählen die einzelnen Zahlungen (sonst doppelt)
  if (g && g.entry_id) {
    db.prepare('UPDATE gifts SET entry_id = NULL WHERE birthday_id = ? AND year = ?').run(b.id, year);
    deleteEntry(user.id, g.entry_id);
  }
  const entryId = isChecked(body.book) ? bookEntry(user.id, {
    date, kind: 'mehr', category: 'Geschenke', amount,
    note: `Geschenk für ${b.name}${g && g.idea ? ': ' + g.idea : ''} (Teilzahlung)${note ? ' – ' + note : ''}`,
  }) : null;
  const id = Number(db.prepare('INSERT INTO gift_payments (birthday_id, year, date, amount, note, entry_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(b.id, year, date, amount, note, entryId).lastInsertRowid);
  return { ok: true, id };
});
route('DELETE', '/api/gift-payments/:id', ({ user, params }) => {
  const p = db.prepare(`SELECT p.* FROM gift_payments p JOIN birthdays b ON b.id = p.birthday_id
    WHERE p.id = ? AND b.user_id = ?`).get(params.id, user.id);
  if (!p) throw new HttpError(404, 'Nicht gefunden.');
  db.prepare('DELETE FROM gift_payments WHERE id = ?').run(p.id);
  if (p.entry_id) deleteEntry(user.id, p.entry_id);
  return { ok: true };
});

// CSV-Export der eigenen Buchungen
function exportCsv(userId) {
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = [['Typ', 'Bezeichnung/Notiz', 'Kategorie', 'Betrag', 'Intervall (Monate)', 'Anteil %', 'Datum', 'Händler']];
  for (const i of db.prepare('SELECT * FROM incomes WHERE user_id = ?').all(userId))
    rows.push(['Einkommen', i.name, '', i.amount, i.interval, '', '']);
  for (const f of db.prepare('SELECT * FROM fixed_costs WHERE user_id = ?').all(userId))
    rows.push([f.kind === 'budget' ? 'Budget' : 'Fixkosten', f.name, f.category, f.amount, f.interval, f.share, f.due_date || '', '']);
  for (const e of db.prepare('SELECT * FROM entries WHERE user_id = ? ORDER BY date').all(userId))
    rows.push([e.kind === 'mehr' ? 'Ausgabe' : 'Einnahme/Erstattung', e.note, e.category, e.amount, '', '', e.date, e.shop]);
  rows.push([], ['Typ', 'Person', 'Bezeichnung', 'Betrag gesamt', 'Zurückgezahlt', 'Offen', 'Rate/Monat', 'Fällig']);
  for (const d of debtsFor(userId))
    rows.push([d.direction === 'schuld' ? 'Schuld' : 'Forderung', d.person, d.title, d.total, d.paid, d.remaining, d.monthly_rate, d.due_date || '']);
  rows.push([], ['Geburtstag', 'Name', 'Datum', 'Jahr', 'Geschenk', 'Budget', 'Preis', 'Status']);
  for (const b of birthdaysFor(userId)) {
    const date = `${String(b.day).padStart(2, '0')}.${String(b.month).padStart(2, '0')}.${b.year || ''}`;
    if (!b.gifts.length) rows.push(['Geburtstag', b.name, date, '', '', '', '', '']);
    for (const g of b.gifts) rows.push(['Geburtstag', b.name, date, g.year, g.idea, g.budget, g.price, g.status]);
  }
  rows.push([], ['Vermögen', 'Art', 'Bezeichnung', 'Menge', 'Einheit', 'Wert (€)', 'Zekât', 'Notiz']);
  for (const a of assetsFor(userId).assets)
    rows.push(['Vermögen', a.typeLabel, a.name, a.amount, a.unit === 'g' ? 'g' : '€', a.value ?? '', a.zakat ? 'ja' : 'nein', a.note]);
  rows.push([], ['Zekât-Jahr', 'Art', 'Datum', 'Betrag', 'Empfänger', 'Notiz', 'Soll im Jahr', 'Belege']);
  for (const y of zakatFor(userId).years) {
    if (!y.payments.length) rows.push([y.label, '', '', '', '', '', y.due, '']);
    for (const p of y.payments) rows.push([y.label, ZAKAT_KINDS[p.kind], p.date, p.amount, p.recipient, p.note, y.due, p.files || '']);
  }
  return '\uFEFF' + rows.map((r) => r.map(esc).join(';')).join('\r\n');
}


// ---------- Zekât ----------
function zakatFor(userId) {
  const years = db.prepare('SELECT * FROM zakat_years WHERE user_id = ? ORDER BY label DESC, id DESC').all(userId);
  const payStmt = db.prepare('SELECT * FROM zakat_payments WHERE year_id = ? ORDER BY date DESC, id DESC');
  const list = years.map((y) => {
    const payments = payStmt.all(y.id).map((p) => {
      const { file_path: _p, file_name: _n, file_type: _t, ...rest } = p;
      return { ...rest, files: attCount('zakat_payment', p.id) };
    });
    const sum = (k) => round2(payments.filter((p) => p.kind === k).reduce((s, p) => s + p.amount, 0));
    const paid = sum('zekat');
    let calc = null;
    try { calc = y.calc ? JSON.parse(y.calc) : null; } catch { calc = null; }
    return { ...y, calc, payments, paid, fitre: sum('fitre'), sadaka: sum('sadaka'),
      remaining: round2(y.due - paid), done: y.due > 0 && paid >= y.due };
  });
  const total = (k) => round2(list.reduce((s, y) => s + y[k], 0));
  return { years: list, totals: { due: total('due'), paid: total('paid'), fitre: total('fitre'), sadaka: total('sadaka'),
    open: round2(list.reduce((s, y) => s + Math.max(0, y.remaining), 0)) } };
}
function ownZakatYear(userId, id) {
  const y = db.prepare('SELECT * FROM zakat_years WHERE id = ? AND user_id = ?').get(id, userId);
  if (!y) throw new HttpError(404, 'Nicht gefunden.');
  return y;
}
function ownZakatPayment(userId, id) {
  const p = db.prepare(`SELECT p.*, y.label FROM zakat_payments p JOIN zakat_years y ON y.id = p.year_id
    WHERE p.id = ? AND y.user_id = ?`).get(id, userId);
  if (!p) throw new HttpError(404, 'Nicht gefunden.');
  return p;
}
function zakatYearFields(body) {
  const calcNums = {};
  if (body.calc && typeof body.calc === 'object') {
    for (const k of ['cash', 'gold', 'other', 'receivables', 'debts', 'nisab']) {
      const v = body.calc[k];
      if (v !== '' && v != null) calcNums[k] = num(v, 'Rechner-Feld', { min: 0 });
    }
  }
  return [
    str(body.label, 'Jahr', 40),
    body.due === '' || body.due == null ? 0 : num(body.due, 'Betrag'),
    optDate(body.due_date),
    Object.keys(calcNums).length ? JSON.stringify(calcNums) : '',
    typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '',
  ];
}
route('GET', '/api/zakat', ({ user }) => zakatFor(user.id));
route('POST', '/api/zakat/years', ({ user, body }) => {
  const id = Number(db.prepare('INSERT INTO zakat_years (label, due, due_date, calc, note, user_id) VALUES (?, ?, ?, ?, ?, ?)')
    .run(...zakatYearFields(body), user.id).lastInsertRowid);
  return { ok: true, id };
});
route('PUT', '/api/zakat/years/:id', ({ user, body, params }) => {
  ownZakatYear(user.id, params.id);
  db.prepare('UPDATE zakat_years SET label = ?, due = ?, due_date = ?, calc = ?, note = ? WHERE id = ? AND user_id = ?')
    .run(...zakatYearFields(body), params.id, user.id);
  return { ok: true };
});
route('DELETE', '/api/zakat/years/:id', ({ user, params }) => {
  ownZakatYear(user.id, params.id);
  deleteAttachments('zakat_payment', db.prepare('SELECT id FROM zakat_payments WHERE year_id = ?').all(params.id).map((r) => r.id));
  db.prepare('DELETE FROM zakat_years WHERE id = ? AND user_id = ?').run(params.id, user.id);
  return { ok: true };
});
const ZAKAT_KINDS = { zekat: 'Zekât', fitre: 'Fitre', sadaka: 'Sadaka' };
route('POST', '/api/zakat/years/:id/payments', ({ user, body, params }) => {
  const y = ownZakatYear(user.id, params.id);
  const kind = ZAKAT_KINDS[body.kind] ? body.kind : 'zekat';
  const date = dateStr(body.date);
  const amount = num(body.amount, 'Betrag', { min: 0.01 });
  const recipient = typeof body.recipient === 'string' ? body.recipient.trim().slice(0, 120) : '';
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '';
  const entryId = isChecked(body.book) ? bookEntry(user.id, {
    date, amount, kind: 'mehr', category: 'Spenden & Zekât', shop: recipient,
    note: `${ZAKAT_KINDS[kind]} ${y.label}${note ? ' – ' + note : ''}`,
  }) : null;
  const id = Number(db.prepare(`INSERT INTO zakat_payments (year_id, date, amount, kind, recipient, note, entry_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(y.id, date, amount, kind, recipient, note, entryId).lastInsertRowid);
  return { ok: true, id };
});
route('DELETE', '/api/zakat/payments/:id', ({ user, params }) => {
  const p = ownZakatPayment(user.id, params.id);
  deleteAttachments('zakat_payment', [p.id]);
  db.prepare('DELETE FROM zakat_payments WHERE id = ?').run(p.id);
  if (p.entry_id) deleteEntry(user.id, p.entry_id);
  return { ok: true };
});
// ---------- Vermögen ----------
// Arten: Einheit (eur oder g = Gramm) und ob sie standardmäßig für Zekât zählen
const ASSET_TYPES = {
  bargeld: { label: 'Bargeld', unit: 'eur', zakat: true },
  konto: { label: 'Bankkonto / Tagesgeld', unit: 'eur', zakat: true },
  gold: { label: 'Gold', unit: 'g', zakat: true },
  silber: { label: 'Silber', unit: 'g', zakat: true },
  aktien: { label: 'Aktien / ETF / Fonds', unit: 'eur', zakat: true },
  krypto: { label: 'Krypto', unit: 'eur', zakat: true },
  immobilie: { label: 'Immobilie', unit: 'eur', zakat: false },
  auto: { label: 'Auto / Fahrzeug', unit: 'eur', zakat: false },
  sonstiges: { label: 'Sonstiges', unit: 'eur', zakat: false },
};
const NISAB_GOLD_G = 85;
function getSetting(userId, key) {
  const r = db.prepare('SELECT value FROM user_settings WHERE user_id = ? AND key = ?').get(userId, key);
  return r ? Number(r.value) : null;
}
function setSetting(userId, key, value) {
  if (value == null) db.prepare('DELETE FROM user_settings WHERE user_id = ? AND key = ?').run(userId, key);
  else db.prepare(`INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`).run(userId, key, String(value));
}
function assetsFor(userId) {
  const prices = { gold: getSetting(userId, 'gold_price_g'), silber: getSetting(userId, 'silver_price_g') };
  const moveStmt = db.prepare('SELECT * FROM asset_moves WHERE asset_id = ? ORDER BY date DESC, id DESC');
  const list = db.prepare('SELECT * FROM assets WHERE user_id = ? ORDER BY type, name').all(userId).map((a) => {
    const t = ASSET_TYPES[a.type] || ASSET_TYPES.sonstiges;
    const moves = moveStmt.all(a.id).map((m) => ({ ...m }));
    const amount = round2(a.quantity + moves.reduce((s, m) => s + m.amount, 0));
    let value = amount;
    if (t.unit === 'g') {
      const price = prices[a.type];
      value = price != null ? round2(amount * (a.purity ?? 1) * price) : null;
    }
    return { ...a, zakat: !!a.zakat, unit: t.unit, typeLabel: t.label, moves, amount, value, files: attCount('asset', a.id) };
  });
  const sum = (f) => round2(list.filter(f).reduce((s, a) => s + (a.value || 0), 0));
  const zak = (types) => sum((a) => a.zakat && types.includes(a.type));
  const byType = Object.keys(ASSET_TYPES).map((k) => ({ type: k, label: ASSET_TYPES[k].label, value: sum((a) => a.type === k),
    grams: ASSET_TYPES[k].unit === 'g' ? round2(list.filter((a) => a.type === k).reduce((s, a) => s + a.amount, 0)) : null }))
    .filter((t) => list.some((a) => a.type === t.type));
  return {
    assets: list, byType, prices, types: ASSET_TYPES,
    missingPrice: list.some((a) => a.value == null),
    totals: { total: sum(() => true), zakatable: sum((a) => a.zakat) },
    nisab: prices.gold != null ? round2(prices.gold * NISAB_GOLD_G) : null,
    // Vorschlag für den Zekât-Rechner (nur Posten, die als „zählt für Zekât“ markiert sind)
    zakatCalc: { cash: zak(['bargeld', 'konto']), gold: zak(['gold', 'silber']), other: zak(['aktien', 'krypto', 'immobilie', 'auto', 'sonstiges']) },
  };
}
function assetFields(body) {
  const type = ASSET_TYPES[body.type] ? body.type : 'sonstiges';
  const metal = ASSET_TYPES[type].unit === 'g';
  let purity = null;
  if (metal) {
    // Feinheit nicht auf Cent runden (22 Karat = 0,9167)
    purity = body.purity === '' || body.purity == null ? 1 : Number(String(body.purity).replace(',', '.'));
    if (!Number.isFinite(purity) || purity <= 0 || purity > 1) throw new HttpError(400, 'Feinheit ist ungültig.');
    purity = Math.round(purity * 10000) / 10000;
  }
  return [
    type, str(body.name, 'Bezeichnung', 120),
    body.quantity === '' || body.quantity == null ? 0 : num(body.quantity, metal ? 'Menge (g)' : 'Wert'),
    purity, isChecked(body.zakat) ? 1 : 0,
    typeof body.note === 'string' ? body.note.trim().slice(0, 300) : '',
  ];
}
function ownAsset(userId, id) {
  const a = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(id, userId);
  if (!a) throw new HttpError(404, 'Nicht gefunden.');
  return a;
}
route('GET', '/api/assets', ({ user }) => assetsFor(user.id));
route('POST', '/api/assets', ({ user, body }) => {
  const id = Number(db.prepare('INSERT INTO assets (type, name, quantity, purity, zakat, note, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(...assetFields(body), user.id).lastInsertRowid);
  return { ok: true, id };
});
route('PUT', '/api/assets/:id', ({ user, body, params }) => {
  ownAsset(user.id, params.id);
  db.prepare('UPDATE assets SET type = ?, name = ?, quantity = ?, purity = ?, zakat = ?, note = ? WHERE id = ? AND user_id = ?')
    .run(...assetFields(body), params.id, user.id);
  return { ok: true };
});
route('DELETE', '/api/assets/:id', ({ user, params }) => {
  ownAsset(user.id, params.id);
  deleteAttachments('asset', [params.id]);
  db.prepare('DELETE FROM assets WHERE id = ? AND user_id = ?').run(params.id, user.id);
  return { ok: true };
});
// Zugang (+) oder Abgang (−): z. B. „20 g Gold gekauft“, „500 € aufs Tagesgeld“
route('POST', '/api/assets/:id/moves', ({ user, body, params }) => {
  const a = ownAsset(user.id, params.id);
  const amount = num(body.amount, 'Menge', { min: 0.01 });
  const signed = body.direction === 'abgang' ? -amount : amount;
  const id = Number(db.prepare('INSERT INTO asset_moves (asset_id, date, amount, note) VALUES (?, ?, ?, ?)')
    .run(a.id, dateStr(body.date), signed, typeof body.note === 'string' ? body.note.trim().slice(0, 200) : '').lastInsertRowid);
  return { ok: true, id };
});
route('DELETE', '/api/asset-moves/:id', ({ user, params }) => {
  const m = db.prepare(`SELECT m.id FROM asset_moves m JOIN assets a ON a.id = m.asset_id WHERE m.id = ? AND a.user_id = ?`)
    .get(params.id, user.id);
  if (!m) throw new HttpError(404, 'Nicht gefunden.');
  db.prepare('DELETE FROM asset_moves WHERE id = ?').run(m.id);
  return { ok: true };
});
// Aktuelle Grammpreise für Gold (24 Karat) und Silber (Feinsilber)
route('PUT', '/api/settings/prices', ({ user, body }) => {
  const val = (v, f) => (v === '' || v == null ? null : num(v, f, { min: 0.01, max: 100000 }));
  setSetting(user.id, 'gold_price_g', val(body.gold, 'Goldpreis'));
  setSetting(user.id, 'silver_price_g', val(body.silver, 'Silberpreis'));
  return { ok: true };
});

// ---------- Belege (Fotos & PDFs) ----------
const ATT_OWNER_SQL = {
  entry: 'SELECT 1 FROM entries WHERE id = ? AND user_id = ?',
  debt: 'SELECT 1 FROM debts WHERE id = ? AND user_id = ?',
  debt_payment: 'SELECT 1 FROM debt_payments p JOIN debts d ON d.id = p.debt_id WHERE p.id = ? AND d.user_id = ?',
  zakat_payment: 'SELECT 1 FROM zakat_payments p JOIN zakat_years y ON y.id = p.year_id WHERE p.id = ? AND y.user_id = ?',
  asset: 'SELECT 1 FROM assets WHERE id = ? AND user_id = ?',
};
const MAX_FILES_PER_ITEM = 20;
function attOwner(userId, query) {
  const type = query.get('type');
  const id = Number(query.get('id'));
  if (!ATT_OWNER_SQL[type] || !Number.isInteger(id)) throw new HttpError(400, 'Ungültiger Eintrag.');
  if (!db.prepare(ATT_OWNER_SQL[type]).get(id, userId)) throw new HttpError(404, 'Nicht gefunden.');
  return { type, id };
}
function attCount(type, id) {
  return db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE owner_type = ? AND owner_id = ?').get(type, id).n;
}
function deleteAttachments(type, ids) {
  for (const id of ids) {
    for (const a of db.prepare('SELECT file_path FROM attachments WHERE owner_type = ? AND owner_id = ?').all(type, id)) removeFile(a.file_path);
    db.prepare('DELETE FROM attachments WHERE owner_type = ? AND owner_id = ?').run(type, id);
  }
}
function deleteEntry(userId, id) {
  if (!id) return;
  const r = db.prepare('DELETE FROM entries WHERE id = ? AND user_id = ?').run(id, userId);
  if (r.changes) deleteAttachments('entry', [id]);
}
route('GET', '/api/attachments', ({ user, query }) => {
  const o = attOwner(user.id, query);
  return db.prepare(`SELECT id, file_name, file_type, created_at FROM attachments
    WHERE owner_type = ? AND owner_id = ? ORDER BY id`).all(o.type, o.id);
});
route('DELETE', '/api/files/:id', ({ user, params }) => {
  const a = db.prepare('SELECT * FROM attachments WHERE id = ? AND user_id = ?').get(params.id, user.id);
  if (!a) throw new HttpError(404, 'Nicht gefunden.');
  removeFile(a.file_path);
  db.prepare('DELETE FROM attachments WHERE id = ?').run(a.id);
  return { ok: true };
});


function match(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = pathname.match(r.re);
    if (m) return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, Number(m[i + 1])])) };
  }
  return null;
}

return { migrate, routes, route, match, summaryFor, statsFor, debtsFor, birthdaysFor, zakatFor, assetsFor,
  exportCsv, attOwner, attCount, deleteAttachments, deleteEntry, bookEntry, MAX_FILES_PER_ITEM };
}

const UPLOAD_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/heic': '.heic', 'application/pdf': '.pdf' };
const MAX_UPLOAD = 8 * 1024 * 1024;
// Inhalt prüfen, nicht nur den angegebenen Typ (bytes: Uint8Array/Buffer mit mind. den ersten 12 Bytes)
function fileMatchesType(type, bytes) {
  const ascii = (a, b) => String.fromCharCode(...bytes.subarray(a, b));
  const isPdf = ascii(0, 5) === '%PDF-';
  const isImg = (bytes[0] === 0xff && bytes[1] === 0xd8) || (bytes[0] === 0x89 && bytes[1] === 0x50)
    || ascii(0, 4) === 'RIFF' || ascii(4, 8) === 'ftyp';
  return type === 'application/pdf' ? isPdf : isImg;
}
function cleanFileName(name) {
  return String(name || 'beleg').replace(/[^\w.\- äöüÄÖÜß()]/g, '_').slice(0, 100) || 'beleg';
}

// ---------- Gemeinsame Kasse: Stand eines Topfs in einem Monat ----------
// plan: [{from: 'JJJJ-MM', amount, carryover}] (sortiert oder nicht), entries: [{date, amount}]
// Der Stand (Plus wie Minus) wandert in den nächsten Monat, wenn carryover gilt – ein Minus mit Hinweis in der App.
// Korrekturen (kind 'korrektur', Betrag ±, mit Grund) verändern den Stand direkt.
const mIdx = (ym) => { const [y, m] = ym.split('-').map(Number); return y * 12 + (m - 1); };
const mStr = (i) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;
function potStatus(plan, entries, month) {
  const steps = [...(plan || [])].sort((a, b) => a.from.localeCompare(b.from));
  if (!steps.length || month < steps[0].from) return { active: false, carryIn: 0, amount: 0, spent: 0, corrections: 0, available: 0, carryover: true };
  const spentBy = {}, corrBy = {};
  for (const e of entries || []) {
    const k = String(e.date).slice(0, 7);
    if (e.kind === 'korrektur') corrBy[k] = (corrBy[k] || 0) + Number(e.amount);
    else spentBy[k] = (spentBy[k] || 0) + Number(e.amount);
  }
  let carry = 0;
  for (let i = mIdx(steps[0].from); i <= mIdx(month); i++) {
    const m = mStr(i);
    const step = steps.filter((s) => s.from <= m).pop();
    const spent = round2(spentBy[m] || 0);
    const corrections = round2(corrBy[m] || 0);
    const available = round2(carry + Number(step.amount) + corrections - spent);
    if (m === month) return { active: true, carryIn: round2(carry), amount: Number(step.amount), spent, corrections, available, carryover: !!step.carryover };
    carry = step.carryover ? available : 0;
  }
  return { active: false, carryIn: 0, amount: 0, spent: 0, corrections: 0, available: 0, carryover: true };
}
// Auswertung eines Budgets über mehrere Monate: wie oft überschritten, Durchschnitt, Vorschlag
// months: [{month, budget, spent}] – Monate ohne Budget zählen nicht
function budgetReport(name, months, extra = {}) {
  const active = months.filter((m) => m.budget > 0);
  const over = active.filter((m) => m.spent > m.budget);
  const avgSpent = active.length ? round2(active.reduce((t, m) => t + m.spent, 0) / active.length) : 0;
  const avgBudget = active.length ? round2(active.reduce((t, m) => t + m.budget, 0) / active.length) : 0;
  const lastBudget = active.length ? active[active.length - 1].budget : 0;
  const roundUp = (v) => Math.ceil(v / 10) * 10;
  let level = 'ok', advice = '';
  if (active.length >= 2 && over.length >= Math.ceil(active.length / 2)) {
    level = 'warn';
    advice = `Meistens überschritten – Budget auf etwa ${roundUp(avgSpent)} € anpassen oder mehr aufpassen.`;
  } else if (over.length) {
    level = 'info';
    advice = `${over.length}× überschritten – im Auge behalten.`;
  } else if (active.length >= 3 && avgSpent < lastBudget * 0.7) {
    level = 'low';
    advice = `Großzügig geplant – im Schnitt nur ${avgSpent.toLocaleString('de-DE')} € gebraucht, Budget ließe sich senken.`;
  } else if (active.length) {
    advice = 'Passt – Budget reicht.';
  }
  return { name, months, overCount: over.length, activeCount: active.length, avgSpent, avgBudget, level, advice, ...extra };
}

// Plan ab einem Monat ändern (frühere Monate bleiben wie sie waren)
// note: Grund der Änderung (wird im Verlauf angezeigt)
function potPlanUpdate(plan, month, amount, carryover, note = '') {
  const rest = (plan || []).filter((s) => s.from < month);
  const step = { from: month, amount: round2(Number(amount)), carryover: !!carryover };
  if (note && String(note).trim()) step.note = String(note).trim().slice(0, 200);
  return [...rest, step];
}

return { createCore, HttpError, CATEGORIES, INTERVALS, UPLOAD_TYPES, MAX_UPLOAD, fileMatchesType, cleanFileName,
  round2, str, num, dateStr, monthStr, potStatus, potPlanUpdate, budgetReport };
});
