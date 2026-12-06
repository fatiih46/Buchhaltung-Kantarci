'use strict';
// Cloud-Modus: Anmeldung, Haushalt und Speicherung über Supabase (kostenloser Tarif reicht).
// Die Rechenlogik (public/core.js) läuft dabei direkt im Browser auf einer SQLite-Datenbank (sql.js).
// Jede Person hat eine eigene Datenbank in der Tabelle user_data, die nur sie selbst lesen darf.
// Für die Haushaltsübersicht werden nur Monatssummen in die Tabelle summaries geschrieben.
(function () {
  const cfg = window.HAUSHALT_CONFIG || {};
  const Cloud = { enabled: !!(cfg.supabaseUrl && cfg.supabaseKey) };
  window.Cloud = Cloud;
  if (!Cloud.enabled) return;
  // Kommt man über den Link aus „Passwort vergessen?“, darf man ohne altes Passwort ein neues setzen
  Cloud.recovery = /type=recovery/.test(location.hash);

  const C = window.HaushaltCore;
  const { HttpError } = C;
  const ME = { id: 1 };          // in der eigenen Datenbank ist man immer Person 1
  const BUCKET = 'belege';
  const SUMMARY_FIELDS = ['income', 'fixedTotal', 'budgetTotal', 'spent', 'refunds', 'available'];

  let sb = null, SQL = null, ready = null;
  let auth = null;               // { uid, email, meta }
  let member = null;             // { name, household_id }
  let raw = null, db = null, core = null;
  let version = 0, savedB64 = null;
  let pendingRemovals = [];
  let queue = Promise.resolve();
  let summaryTimer = null;
  let markedActive = false;

  // ---------- Hilfsfunktionen ----------
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve;
      s.onerror = () => reject(new Error(`${src} konnte nicht geladen werden.`));
      document.head.appendChild(s);
    });
  }
  function init() {
    ready ||= (async () => {
      await Promise.all([loadScript('vendor/supabase.js'), loadScript('vendor/sql-wasm.js')]);
      sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
      sb.auth.onAuthStateChange((event) => { if (event === 'PASSWORD_RECOVERY') Cloud.recovery = true; });
      SQL = await window.initSqlJs({ locateFile: (f) => `vendor/${f}` });
    })().catch((err) => { ready = null; throw err; });
    return ready;
  }
  // Fehler der Datenbank verständlich machen: echte Verbindungsprobleme vs. fehlende Einrichtung
  const offline = (error) => {
    const code = error && error.code;
    if (code === '42501' || code === '42P01' || code === 'PGRST202' || code === 'PGRST205')
      return new HttpError(500, 'Die Datenbank ist noch nicht vollständig eingerichtet. Bitte supabase/setup.sql im Supabase SQL Editor (erneut) ausführen.');
    if (code) return new HttpError(500, `Datenbankfehler: ${error.message || code}`);
    return new HttpError(503, 'Keine Verbindung zur Datenbank – bitte Internetverbindung prüfen.');
  };
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  function toB64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const monthKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

  // sql.js so verpacken, dass es sich wie node:sqlite (DatabaseSync) verhält
  function wrap(r) {
    const withStmt = (sql, params, fn) => {
      const st = r.prepare(sql);
      try {
        st.bind(params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v)));
        return fn(st);
      } finally { st.free(); }
    };
    return {
      prepare: (sql) => ({
        all: (...p) => withStmt(sql, p, (st) => { const out = []; while (st.step()) out.push(st.getAsObject()); return out; }),
        get: (...p) => withStmt(sql, p, (st) => (st.step() ? st.getAsObject() : undefined)),
        run: (...p) => {
          withStmt(sql, p, (st) => st.step());
          const changes = r.getRowsModified();
          return { changes, lastInsertRowid: r.exec('SELECT last_insert_rowid()')[0].values[0][0] };
        },
      }),
      exec: (sql) => { r.exec(sql); },
    };
  }
  function openDb(bytes) {
    if (raw) raw.close();
    raw = bytes ? new SQL.Database(bytes) : new SQL.Database();
    db = wrap(raw);
    core = C.createCore(db, { removeFile: (p) => pendingRemovals.push(p) });
    core.migrate();
    if (!db.prepare('SELECT 1 FROM users WHERE id = 1').get()) {
      db.prepare("INSERT OR IGNORE INTO households (id, name, invite_code) VALUES (1, 'lokal', 'LOKAL')").run();
      db.prepare("INSERT INTO users (id, household_id, name, email, pw_hash) VALUES (1, 1, 'ich', '', '')").run();
    }
  }
  // export() öffnet die Datenbank neu und setzt dabei PRAGMAs zurück -> Fremdschlüssel wieder einschalten
  function exportDb() {
    const bytes = raw.export();
    raw.exec('PRAGMA foreign_keys = ON');
    return toB64(bytes);
  }
  function reset() {
    if (raw) raw.close();
    raw = db = core = null; auth = member = null; version = 0; savedB64 = null;
    if (hh && hh.raw) hh.raw.close();
    if (merged) merged.raw.close();
    hh = null; merged = null; hhCheckedAt = 0;
    clearTimeout(summaryTimer);
  }

  // ---------- Anmeldung ----------
  function setAuth(session) {
    const u = session.user;
    if (auth && auth.uid !== u.id) reset();
    auth = { uid: u.id, email: u.email, meta: u.user_metadata || {} };
  }
  async function requireAuth() {
    if (!auth) {
      const { data } = await sb.auth.getSession();
      if (data.session) setAuth(data.session);
    }
    if (!auth) throw new HttpError(401, 'Bitte anmelden.');
  }
  const AUTH_MESSAGES = {
    invalid_credentials: 'E-Mail oder Passwort falsch.',
    email_not_confirmed: 'Bitte bestätige zuerst deine E-Mail-Adresse (Link in deinem Postfach) und melde dich dann an.',
    user_already_exists: 'Diese E-Mail ist bereits registriert.',
    weak_password: 'Das Passwort ist zu schwach.',
    over_email_send_rate_limit: 'Zu viele E-Mails verschickt. Bitte später erneut versuchen.',
    over_request_rate_limit: 'Zu viele Versuche. Bitte später erneut versuchen.',
    user_banned: 'Dieses Konto wurde gesperrt. Bitte wende dich an den Besitzer der App.',
  };
  function authError(error) {
    if (!error) return null;
    const byText = /invalid login/i.test(error.message) ? 'invalid_credentials'
      : /not confirmed/i.test(error.message) ? 'email_not_confirmed'
      : /already registered/i.test(error.message) ? 'user_already_exists'
      : /banned/i.test(error.message) ? 'user_banned' : null;
    const msg = AUTH_MESSAGES[error.code] || AUTH_MESSAGES[byText];
    if (msg) return new HttpError(400, msg);
    if (error.status === 0 || /fetch/i.test(error.message)) return offline();
    return new HttpError(error.status || 400, error.message);
  }

  // Haushalt beim ersten Anmelden anlegen bzw. beitreten (Angaben stammen aus der Registrierung)
  async function ensureMember() {
    if (member) return;
    const read = () => sb.from('members').select('name, household_id').eq('user_id', auth.uid).maybeSingle();
    let { data, error } = await read();
    if (error) throw offline(error);
    if (!data) {
      const name = String(auth.meta.name || auth.email.split('@')[0]).slice(0, 60);
      const res = auth.meta.invite_code
        ? await sb.rpc('join_household', { p_code: auth.meta.invite_code, p_name: name })
        : await sb.rpc('create_household', { p_household_name: auth.meta.household_name || '', p_name: name });
      if (res.error) throw new HttpError(400, res.error.message);
      ({ data, error } = await read());
      if (error || !data) throw offline(error);
    }
    member = data;
  }

  // ---------- Daten laden & speichern ----------
  async function loadData() {
    const { data, error } = await sb.from('user_data').select('data, version').eq('user_id', auth.uid).maybeSingle();
    if (error) throw offline(error);
    if (data) {
      openDb(fromB64(data.data));
      version = data.version; savedB64 = data.data;
      return;
    }
    openDb(null);
    const b64 = exportDb();
    const ins = await sb.from('user_data').insert({ user_id: auth.uid, data: b64, version: 1 });
    if (ins.error) {
      if (ins.error.code === '23505') return loadData(); // gleichzeitig auf einem anderen Gerät angelegt
      throw offline(ins.error);
    }
    version = 1; savedB64 = b64;
    scheduleSummaries(0);
  }
  async function ensureData() {
    await requireAuth();
    await ensureMember();
    if (!raw) await loadData();
    if (!hh) await syncHH();
  }

  // Änderung ausführen und speichern. Hat ein anderes Gerät inzwischen gespeichert, wird dessen Stand
  // geladen und die Änderung darauf noch einmal ausgeführt – so geht nichts verloren.
  function mutate(fn) {
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        pendingRemovals = [];
        let result;
        raw.exec('BEGIN');
        try { result = clone(fn()); raw.exec('COMMIT'); }
        catch (err) { raw.exec('ROLLBACK'); throw err; }
        const b64 = exportDb();
        const { data, error } = await sb.from('user_data')
          .update({ data: b64, version: version + 1, updated_at: new Date().toISOString() })
          .eq('user_id', auth.uid).eq('version', version).select('version');
        if (error) {
          openDb(fromB64(savedB64)); // Änderung verwerfen, damit Anzeige und Cloud übereinstimmen
          throw new HttpError(503, 'Speichern fehlgeschlagen – bitte Internetverbindung prüfen und erneut versuchen.');
        }
        if (data.length) {
          version = data[0].version; savedB64 = b64;
          const removed = pendingRemovals; pendingRemovals = [];
          if (removed.length) sb.storage.from(BUCKET).remove(removed).catch(() => {});
          scheduleSummaries();
          return result;
        }
        if (attempt >= 4) throw new HttpError(409, 'Die Daten wurden gerade auf einem anderen Gerät geändert. Bitte erneut versuchen.');
        await loadData();
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }

  // Monatssummen für die Haushaltsübersicht veröffentlichen (2 Jahre zurück bis 1 Jahr voraus + alle Monate mit Buchungen)
  function scheduleSummaries(delay = 1500) {
    clearTimeout(summaryTimer);
    summaryTimer = setTimeout(() => { publishSummaries().catch(() => {}); }, delay);
  }
  function summaryMonths(c, d) {
    const now = new Date();
    const keys = new Set();
    for (let i = -24; i <= 12; i++) keys.add(monthKey(new Date(now.getFullYear(), now.getMonth() + i, 1)));
    for (const r of d.prepare('SELECT DISTINCT substr(date, 1, 7) AS m FROM entries WHERE user_id = 1').all()) keys.add(r.m);
    const months = {};
    for (const m of keys) {
      const s = c.summaryFor(ME.id, m);
      months[m] = Object.fromEntries(SUMMARY_FIELDS.map((k) => [k, s[k]]));
    }
    return months;
  }
  async function publishSummaries() {
    if (!core || !auth || !member) return;
    const m = mergedCtx();
    await sb.from('summaries').upsert({ user_id: auth.uid, months: summaryMonths(m.core, m.db), updated_at: new Date().toISOString() });
  }

  // ---------- Routen, die nicht in core.js stecken ----------
  async function register(body) {
    const name = C.str(body.name, 'Name', 60);
    const email = C.str(body.email, 'E-Mail', 120).toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'E-Mail ist ungültig.');
    if (password.length < 8) throw new HttpError(400, 'Passwort muss mindestens 8 Zeichen haben.');
    const code = typeof body.inviteCode === 'string' ? body.inviteCode.trim().toUpperCase() : '';
    if (code) {
      const { data, error } = await sb.rpc('check_invite', { p_code: code });
      if (error) throw offline(error);
      if (!data) throw new HttpError(400, 'Einladungscode nicht gefunden.');
    }
    const householdName = typeof body.householdName === 'string' ? body.householdName.trim().slice(0, 60) : '';
    const { data, error } = await sb.auth.signUp({
      email, password,
      options: {
        data: { name, invite_code: code || null, household_name: householdName || null,
          accepted_notice: null, accepted_terms_v3: body.acceptedNotice ? new Date().toISOString() : null },
        emailRedirectTo: location.origin + location.pathname,
      },
    });
    if (error) throw authError(error);
    if (!data.session) {
      const info = new HttpError(202, 'Fast geschafft! Wir haben dir eine E-Mail geschickt. Bitte klicke auf den Link darin und melde dich danach hier an.');
      info.info = true;
      throw info;
    }
    setAuth(data.session);
    await ensureData();
    return { ok: true };
  }
  async function login(body) {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const { data, error } = await sb.auth.signInWithPassword({ email, password: String(body.password || '') });
    if (error) throw authError(error);
    setAuth(data.session);
    await ensureData();
    scheduleSummaries(0);
    return { ok: true };
  }
  async function me() {
    await ensureData();
    const [hh, members0] = await Promise.all([
      sb.from('households').select('name, invite_code').eq('id', member.household_id).single(),
      sb.from('members').select('user_id, name, share_all, share_edit').order('created_at'),
    ]);
    // setup.sql noch nicht neu ausgeführt (Spalte share_edit fehlt): ohne „Ändern erlauben“ weiter
    const members = members0.error && members0.error.code === '42703'
      ? await sb.from('members').select('user_id, name, share_all').order('created_at') : members0;
    if (hh.error || members.error) throw offline(hh.error || members.error);
    // „zuletzt aktiv“ für die Nutzer-Übersicht des Besitzers (nur der Zeitpunkt), einmal pro Öffnen
    if (!markedActive) { markedActive = true; sb.rpc('mark_active').then(() => {}, () => {}); }
    const admin = await sb.rpc('is_admin');
    return {
      user: { id: auth.uid, name: member.name, email: auth.email },
      household: { name: hh.data.name, inviteCode: hh.data.invite_code },
      members: members.data.map((m) => ({ id: m.user_id, name: m.name, shareAll: !!m.share_all, shareEdit: !!(m.share_all && m.share_edit) })),
      isAdmin: admin.data === true,
      noticeAccepted: !!auth.meta.accepted_terms_v3, // Version 3: mit Haftungsausschluss und Datenschutz-Hinweis
    };
  }
  async function acceptNotice() {
    await requireAuth();
    const { data, error } = await sb.auth.updateUser({ data: { accepted_terms_v3: new Date().toISOString() } });
    if (error) throw authError(error);
    if (data && data.user) auth.meta = data.user.user_metadata || auth.meta;
    return { ok: true };
  }
  // Sperren / Löschen: die Datenbank prüft selbst, dass nur der Besitzer das darf (und nicht sich selbst)
  async function adminRpc(name, args) {
    await requireAuth();
    const { error } = await sb.rpc(name, args);
    if (error) throw new HttpError(403, error.message || 'Nicht erlaubt.');
    return { ok: true };
  }
  async function adminUsers() {
    await requireAuth();
    const { data, error } = await sb.rpc('admin_overview');
    if (error) throw new HttpError(403, /Besitzer/.test(error.message) ? 'Nur für den Besitzer.' : 'Übersicht nicht verfügbar – bitte supabase/setup.sql erneut ausführen.');
    return data;
  }
  async function household(query) {
    await ensureData();
    const month = C.monthStr(query.get('month'));
    const [members, sums] = await Promise.all([
      sb.from('members').select('user_id, name').order('created_at'),
      sb.from('summaries').select('user_id, months'),
    ]);
    if (members.error || sums.error) throw offline(members.error || sums.error);
    const empty = Object.fromEntries(SUMMARY_FIELDS.map((k) => [k, 0]));
    const list = members.data.map((m) => {
      const isMe = m.user_id === auth.uid;
      const s = isMe ? mergedCtx().core.summaryFor(ME.id, month)
        : (sums.data.find((x) => x.user_id === m.user_id)?.months?.[month] || empty);
      return { id: m.user_id, name: m.name, isMe, ...Object.fromEntries(SUMMARY_FIELDS.map((k) => [k, s[k] || 0])) };
    });
    const sum = (k) => C.round2(list.reduce((s, m) => s + m[k], 0));
    return { month, members: list, total: Object.fromEntries(SUMMARY_FIELDS.map((k) => [k, sum(k)])) };
  }
  async function changePassword(body) {
    await requireAuth();
    if (typeof body.newPassword !== 'string' || body.newPassword.length < 8) throw new HttpError(400, 'Neues Passwort muss mindestens 8 Zeichen haben.');
    if (!Cloud.recovery) {
      const check = await sb.auth.signInWithPassword({ email: auth.email, password: String(body.oldPassword || '') });
      if (check.error) throw new HttpError(400, 'Altes Passwort ist falsch.');
    }
    const { error } = await sb.auth.updateUser({ password: body.newPassword });
    if (error) throw authError(error);
    Cloud.recovery = false;
    return { ok: true };
  }
  async function forgotPassword(body) {
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, 'Bitte zuerst oben deine E-Mail-Adresse eingeben.');
    const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + location.pathname });
    if (error) throw authError(error);
    return { ok: true };
  }
  async function logout() {
    await queue;
    if (view) { view.raw.close(); view = null; }
    await sb.auth.signOut().catch(() => {});
    reset();
    return { ok: true };
  }
  // Belege: Liste mit zeitlich begrenzten Links zu den Dateien
  // ---------- Daten des Partners ansehen – und ändern, wenn er/sie es unter ⚙ erlaubt hat ----------
  let view = null; // { uid, name, canEdit, raw, db, core, version, savedB64, removals }
  async function loadView(v) {
    const { data, error } = await sb.from('user_data').select('data, version').eq('user_id', v.uid).maybeSingle();
    if (error) throw offline(error);
    if (!data) throw new HttpError(403, `${v.name} hat die eigenen Einträge (noch) nicht freigegeben.`);
    if (v.raw) v.raw.close();
    v.raw = new SQL.Database(fromB64(data.data));
    v.db = wrap(v.raw);
    v.core = C.createCore(v.db, { removeFile: (p) => v.removals.push(p) });
    v.core.migrate();
    v.version = data.version; v.savedB64 = data.data;
  }
  Cloud.setView = async (uid, name) => {
    await init();
    await ensureData();
    if (view) { view.raw.close(); view = null; }
    if (!uid) return { canEdit: false };
    const m = await sb.from('members').select('share_edit').eq('user_id', uid).maybeSingle();
    const v = { uid, name, canEdit: !!m.data?.share_edit, raw: null, removals: [] };
    await loadView(v);
    view = v;
    return { canEdit: v.canEdit };
  };
  Cloud.viewing = () => (view ? view.name : null);
  // Änderung in den Daten des Partners (nur mit Erlaubnis – die Datenbank prüft das selbst noch einmal)
  function mutateView(fn) {
    const v = view;
    return mutateOther(v, {
      table: 'user_data', col: 'user_id', id: v.uid, reload: () => loadView(v),
      saved: () => sb.from('summaries').update({ months: summaryMonths(v.core, v.db), updated_at: new Date().toISOString() })
        .eq('user_id', v.uid).then(() => {}, () => {}),
      denied: () => {
        v.canEdit = false;
        window.dispatchEvent(new Event('haushalt:viewlocked'));
        throw new HttpError(403, `${v.name} hat das Ändern ausgeschaltet – du kannst die Einträge nur noch ansehen.`);
      },
    }, fn);
  }
  // Speichern einer Datenbank, die nicht die eigene ist (Partner oder Haushalt), mit Versionsprüfung
  function mutateOther(v, t, fn) {
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        v.removals = [];
        let result;
        v.raw.exec('BEGIN');
        try { result = clone(fn(v)); v.raw.exec('COMMIT'); }
        catch (err) { v.raw.exec('ROLLBACK'); throw err; }
        const bytes = v.raw.export();
        v.raw.exec('PRAGMA foreign_keys = ON');
        const b64 = toB64(bytes);
        const { data, error } = await sb.from(t.table)
          .update({ data: b64, version: v.version + 1, updated_at: new Date().toISOString() })
          .eq(t.col, t.id).eq('version', v.version).select('version');
        if (error) {
          await t.reload().catch(() => {});
          throw error.code ? offline(error) : new HttpError(503, 'Speichern fehlgeschlagen – bitte Internetverbindung prüfen und erneut versuchen.');
        }
        if (data.length) {
          v.version = data[0].version; v.savedB64 = b64;
          const removed = v.removals; v.removals = [];
          if (removed.length) sb.storage.from(BUCKET).remove(removed).catch(() => {});
          if (t.saved) t.saved();
          return result;
        }
        // nichts gespeichert: entweder hat jemand anderes inzwischen gespeichert – oder die Erlaubnis fehlt
        const before = v.version;
        await t.reload();
        if (v.version === before) t.denied();
        if (attempt >= 4) throw new HttpError(409, 'Die Daten wurden gerade auf einem anderen Gerät geändert. Bitte erneut versuchen.');
      }
    };
    const p = queue.then(run, run);
    queue = p.catch(() => {});
    return p;
  }
  // ---------- Gemeinsame Einträge: eigene SQLite-Datenbank des Haushalts (alle dürfen lesen und ändern) ----------
  let hh = null; // { raw, db, core, version, savedB64, removals }
  const eur = (n) => new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' }).format(n || 0);
  function openCtx(v, bytes) {
    if (v.raw) v.raw.close();
    v.raw = bytes ? new SQL.Database(bytes) : new SQL.Database();
    v.db = wrap(v.raw);
    v.core = C.createCore(v.db, { removeFile: (p) => v.removals.push(p) });
    v.core.migrate();
    if (!v.db.prepare('SELECT 1 FROM users WHERE id = 1').get()) {
      v.db.prepare("INSERT OR IGNORE INTO households (id, name, invite_code) VALUES (1, 'haushalt', 'HAUSHALT')").run();
      v.db.prepare("INSERT INTO users (id, household_id, name, email, pw_hash) VALUES (1, 1, 'haushalt', '', '')").run();
    }
  }
  async function loadHH() {
    const v = hh || { raw: null, removals: [] };
    const { data, error } = await sb.from('household_data').select('data, version').eq('household_id', member.household_id).maybeSingle();
    if (error) throw offline(error);
    if (data) {
      openCtx(v, fromB64(data.data));
      v.version = data.version; v.savedB64 = data.data;
    } else {
      openCtx(v, null);
      const bytes = v.raw.export(); v.raw.exec('PRAGMA foreign_keys = ON');
      const b64 = toB64(bytes);
      const ins = await sb.from('household_data').insert({ household_id: member.household_id, data: b64, version: 1 });
      if (ins.error) {
        if (ins.error.code === '23505') { hh = v; return loadHH(); }
        throw offline(ins.error);
      }
      v.version = 1; v.savedB64 = b64;
    }
    hh = v;
  }
  const hhTarget = () => ({
    table: 'household_data', col: 'household_id', id: member.household_id, reload: loadHH,
    denied: () => { throw new HttpError(403, 'Gemeinsame Einträge konnten nicht gespeichert werden. Bitte supabase/setup.sql erneut ausführen.'); },
  });
  const mutateHH = (fn) => mutateOther(hh, hhTarget(), fn);

  // ---------- Verlauf: wer hat wann was gemacht ----------
  async function logActivity(item, text) {
    if (!member) return;
    await sb.from('activity').insert({ household_id: member.household_id, user_id: auth.uid, item: String(item || '').slice(0, 80), text: String(text).slice(0, 300) })
      .then(() => {}, () => {});
  }
  Cloud.activity = async ({ item } = {}) => {
    await init();
    await ensureData();
    let q = sb.from('activity').select('id, user_id, item, text, at');
    if (item) q = q.eq('item', item);
    const [acts, members] = await Promise.all([q.order('at', { ascending: false }).limit(300),
      sb.from('members').select('user_id, name, activity_seen_at')]);
    if (acts.error || members.error) throw offline(acts.error || members.error);
    const names = Object.fromEntries(members.data.map((m) => [m.user_id, m.name]));
    const seenAt = members.data.find((m) => m.user_id === auth.uid)?.activity_seen_at || null;
    const list = acts.data.map((a) => ({ id: a.id, item: a.item, text: a.text, at: a.at, mine: a.user_id === auth.uid,
      who: a.user_id ? (names[a.user_id] || 'gelöschtes Konto') : 'gelöschtes Konto' }));
    return { list, unseen: list.filter((a) => !a.mine && (!seenAt || a.at > seenAt)).length };
  };
  Cloud.markActivitySeen = async () => { await sb.rpc('mark_activity_seen'); };

  // ---------- 👥 Gemeinsame Einträge – für alle Bereiche ----------
  // Gemeinsame Einträge liegen in der Haushalts-Datenbank; jede Person ist dort ein eigener Nutzer (users.email = Konto-ID),
  // damit jeder Eintrag weiter bei einer Person zählt („zählt bei Fatih“). Nach außen bekommen gemeinsame Einträge
  // Nummern ab 1.000.000 – daran erkennt jede Route, dass sie in die Haushalts-Datenbank gehört.
  const OFF = 1000000;
  Cloud.SHARED_OFFSET = OFF;
  const TYPES = {
    incomes: { table: 'incomes', noun: 'das Einkommen' },
    fixed: { table: 'fixed_costs', noun: 'die Fixkosten' },
    entries: { table: 'entries', noun: 'den Eintrag', att: 'entry' },
    debts: { table: 'debts', noun: 'die Schuld/Forderung', att: 'debt', children: [{ table: 'debt_payments', fk: 'debt_id', att: 'debt_payment' }] },
    birthdays: { table: 'birthdays', noun: 'den Geburtstag', children: [{ table: 'gifts', fk: 'birthday_id' }, { table: 'gift_payments', fk: 'birthday_id' }] },
    'zakat/years': { table: 'zakat_years', noun: 'das Zekât-Jahr', children: [{ table: 'zakat_payments', fk: 'year_id', att: 'zakat_payment' }] },
    assets: { table: 'assets', noun: 'den Vermögensposten', att: 'asset', children: [{ table: 'asset_moves', fk: 'asset_id' }] },
  };
  const ROOT_TABLES = Object.values(TYPES).map((t) => t.table);
  const CHILD_TABLES = ['debt_payments', 'gifts', 'gift_payments', 'zakat_payments', 'asset_moves'];
  const FK_COLS = ['debt_id', 'entry_id', 'birthday_id', 'year_id', 'asset_id', 'owner_id'];
  // Listen, in denen auch die gemeinsamen Einträge der anderen erscheinen (Schlüssel = Feld mit der Liste)
  const LISTS = { '/api/incomes': null, '/api/fixed': null, '/api/entries': null, '/api/debts': null, '/api/birthdays': null, '/api/zakat': 'years', '/api/assets': 'assets' };
  const needReason = () => Object.assign(new HttpError(428, 'Bitte eine Begründung angeben – bei gemeinsamen Einträgen ist das Pflicht.'), { needReason: true });

  let hhCheckedAt = 0;
  // Haushalts-Datenbank aktuell halten; force: Fehler weitergeben (beim Ändern), sonst still ohne gemeinsame Einträge
  async function syncHH(force = false) {
    if (!member) return;
    try {
      if (!hh) {
        if (!force && Date.now() - hhCheckedAt < 30000) return;
        hhCheckedAt = Date.now();
        await loadHH();
        return;
      }
      if (!force && Date.now() - hhCheckedAt < 4000) return;
      hhCheckedAt = Date.now();
      const { data, error } = await sb.from('household_data').select('version').eq('household_id', member.household_id).maybeSingle();
      if (error) throw offline(error);
      if (data && data.version !== hh.version) await loadHH();
    } catch (err) { if (force) throw err; }
  }
  Cloud.refreshShared = async () => { await init(); await ensureData(); await syncHH(true); };
  function localUser(d, uid, name) {
    const r = d.prepare('SELECT id FROM users WHERE email = ?').get(uid);
    if (r) return r.id;
    return Number(d.prepare("INSERT INTO users (household_id, name, email, pw_hash) VALUES (1, ?, ?, '')").run(String(name || '').slice(0, 60), uid).lastInsertRowid);
  }
  const myLocal = (d) => d.prepare('SELECT id FROM users WHERE email = ?').get(auth.uid)?.id ?? null;
  const localName = (d, id) => d.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || 'jemand';

  function insertRow(d1, table, row) {
    const keys = Object.keys(row);
    return Number(d1.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
      .run(...keys.map((k) => row[k])).lastInsertRowid);
  }
  // eigene Daten + meine gemeinsamen Einträge (zählen bei mir) in einer Kopie – damit rechnen Monat, Auswertung und Listen
  let merged = null;
  function mergedCtx() {
    if (!hh || !savedB64) return { core, db };
    const key = `${version}|${hh.version}`;
    if (merged && merged.key === key) return merged;
    if (merged) merged.raw.close();
    const r = new SQL.Database(fromB64(savedB64));
    r.exec('PRAGMA foreign_keys = OFF');
    const d = wrap(r);
    const me = myLocal(hh.db);
    if (!d.prepare('SELECT 1 FROM users WHERE id = 2').get()) d.prepare("INSERT INTO users (id, household_id, name, email, pw_hash) VALUES (2, 1, 'andere', 'andere@haushalt', '')").run();
    for (const t of [...ROOT_TABLES, ...CHILD_TABLES, 'attachments']) {
      for (const row of hh.db.prepare(`SELECT * FROM ${t}`).all()) {
        const out = { ...row, id: row.id + OFF };
        for (const c of FK_COLS) if (row[c] != null && c in row) out[c] = row[c] + OFF;
        if ('user_id' in row) out.user_id = row.user_id === me ? ME.id : 2;
        insertRow(d, t, out);
      }
    }
    merged = { key, raw: r, db: d, core: C.createCore(d, {}) };
    return merged;
  }
  // Nummern gemeinsamer Einträge nach außen um OFF verschieben
  function shiftIds(v) {
    if (Array.isArray(v)) return v.map(shiftIds);
    if (!v || typeof v !== 'object') return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = (k === 'id' || FK_COLS.includes(k)) && typeof x === 'number' ? x + OFF : shiftIds(x);
    return out;
  }
  const listOf = (path, res) => (LISTS[path] ? res[LISTS[path]] : res);
  function markShared(path, res) {
    if (!(path in LISTS) || !hh) return res;
    for (const it of listOf(path, res) || []) {
      if (it.id >= OFF) Object.assign(it, { shared: true, owner: member.name, foreign: false });
    }
    return res;
  }
  // gemeinsame Einträge, die bei den anderen zählen, ebenfalls anzeigen
  function addForeign(path, res, query) {
    if (!(path in LISTS) || !hh) return res;
    const me = myLocal(hh.db);
    const others = hh.db.prepare('SELECT id, name FROM users WHERE id <> 1 AND id IS NOT ?').all(me);
    const list = listOf(path, res);
    for (const o of others) {
      const f = hh.core.match('GET', path);
      const theirs = listOf(path, clone(f.route.handler({ user: { id: o.id }, params: f.params, query, body: {} }))) || [];
      for (const it of shiftIds(theirs)) list.push({ ...it, shared: true, owner: o.name, foreign: true });
    }
    return res;
  }
  const hasSharedId = (path, query) => path.split('/').some((x) => /^\d+$/.test(x) && Number(x) >= OFF) || Number(query.get('id')) >= OFF;
  const toHHPath = (path) => path.split('/').map((x) => (/^\d+$/.test(x) && Number(x) >= OFF ? String(Number(x) - OFF) : x)).join('/');
  function toHHQuery(query) {
    const q = new URLSearchParams(query);
    if (Number(q.get('id')) >= OFF) q.set('id', String(Number(q.get('id')) - OFF));
    return q;
  }
  // Bereich + Nummer aus einem Pfad wie /api/fixed/5 oder /api/zakat/years/3/payments
  function typeOfPath(path) {
    const seg = path.split('/').slice(2);
    if (seg[0] === 'zakat' && seg[1] === 'years') return { type: 'zakat/years', id: seg[2] ? Number(seg[2]) : null };
    return TYPES[seg[0]] ? { type: seg[0], id: seg[1] && /^\d+$/.test(seg[1]) ? Number(seg[1]) : null } : null;
  }
  function rootRow(d, type, id) {
    const row = id ? d.prepare(`SELECT * FROM ${TYPES[type].table} WHERE id = ?`).get(Number(id)) : null;
    return row ? { type, id: row.id, row, owner: row.user_id } : null;
  }
  const ATT_ROOT = {
    entry: (d, id) => rootRow(d, 'entries', id), debt: (d, id) => rootRow(d, 'debts', id), asset: (d, id) => rootRow(d, 'assets', id),
    debt_payment: (d, id) => rootRow(d, 'debts', d.prepare('SELECT debt_id AS p FROM debt_payments WHERE id = ?').get(Number(id))?.p),
    zakat_payment: (d, id) => rootRow(d, 'zakat/years', d.prepare('SELECT year_id AS p FROM zakat_payments WHERE id = ?').get(Number(id))?.p),
  };
  // zu welchem Haupteintrag gehört ein Pfad (auch Zahlungen, Bewegungen, Belege)?
  function rootOf(d, path, query) {
    const t = typeOfPath(path);
    if (t && t.id) return rootRow(d, t.type, t.id);
    const seg = path.split('/').slice(2);
    if (seg[0] === 'payments') return ATT_ROOT.debt_payment(d, seg[1]);
    if (seg[0] === 'zakat' && seg[1] === 'payments') return ATT_ROOT.zakat_payment(d, seg[2]);
    if (seg[0] === 'asset-moves') return rootRow(d, 'assets', d.prepare('SELECT asset_id AS p FROM asset_moves WHERE id = ?').get(Number(seg[1]))?.p);
    if (seg[0] === 'gift-payments') return rootRow(d, 'birthdays', d.prepare('SELECT birthday_id AS p FROM gift_payments WHERE id = ?').get(Number(seg[1]))?.p);
    if (seg[0] === 'files') {
      const a = d.prepare('SELECT owner_type, owner_id FROM attachments WHERE id = ?').get(Number(seg[1]));
      return a && ATT_ROOT[a.owner_type] ? ATT_ROOT[a.owner_type](d, a.owner_id) : null;
    }
    if (seg[0] === 'attachments' && query) return ATT_ROOT[query.get('type')]?.(d, query.get('id')) || null;
    return null;
  }
  // was vorher/nachher anders ist (für den Verlauf)
  const FIELDS = { name: 'Name', person: 'Bei wem', title: 'Wofür', amount: 'Betrag', interval: 'alle … Monate', share: 'Anteil %',
    category: 'Kategorie', date: 'Datum', shop: 'Geschäft', note: 'Notiz', start_date: 'Seit', due_date: 'Fällig', monthly_rate: 'Rate',
    end_month: 'Läuft bis', kind: 'Art', day: 'Tag', month: 'Monat', year: 'Jahr', label: 'Jahr', due: 'Soll', quantity: 'Menge', purity: 'Feingehalt' };
  const MONEY = new Set(['amount', 'monthly_rate', 'due']);
  const fmtVal = (k, v) => (v == null || v === '' ? '–' : MONEY.has(k) ? eur(v) : /date$/.test(k) || k === 'date' ? String(v).split('-').reverse().join('.') : String(v));
  function diffText(before, after) {
    if (!before || !after) return '';
    return Object.keys(FIELDS).filter((k) => k in before && String(before[k] ?? '') !== String(after[k] ?? ''))
      .map((k) => `${FIELDS[k]} ${fmtVal(k, before[k])} → ${fmtVal(k, after[k])}`).join(', ');
  }
  function labelOf(type, row) {
    if (!row) return '';
    if (type === 'debts') return `${row.person}${row.title ? ` – ${row.title}` : ''}`;
    if (type === 'entries') return `${row.shop || row.note || row.category} (${eur(row.amount)})`;
    if (type === 'zakat/years') return `Zekât ${row.label}`;
    return row.name || '';
  }
  // Beschreibung einer Änderung an einem Teil-Eintrag (Zahlung, Bewegung, Geschenk, Beleg)
  function childText(method, path, input, child) {
    const seg = path.split('/').slice(2);
    const last = seg[seg.length - 1];
    const amount = input && input.amount != null && input.amount !== '' ? Number(String(input.amount).replace(/\./g, '').replace(',', '.')) : null;
    if (method === 'POST' && last === 'payments' && seg[0] === 'debts') return `${input.type === 'erhoehung' ? '+' : '−'}${eur(amount)} eingetragen`;
    if (method === 'POST' && last === 'payments' && seg[0] === 'birthdays') return `${eur(amount)} für das Geschenk bezahlt`;
    if (method === 'POST' && last === 'payments') return `${eur(amount)} gegeben (${input.kind || 'zekat'})`;
    if (method === 'POST' && last === 'moves') return `${amount > 0 ? '+' : ''}${String(input.amount)} eingetragen`;
    if (last === 'gift') return `das Geschenk geändert${input.idea ? ` („${String(input.idea).slice(0, 40)}“)` : ''}${input.status ? `, Status: ${input.status}` : ''}`;
    if (method === 'DELETE' && seg[0] === 'files') return 'einen Beleg gelöscht';
    if (method === 'DELETE' && child) return `den Eintrag über ${eur(Math.abs(child.amount))}${child.date ? ` vom ${fmtVal('date', child.date)}` : ''} gelöscht`;
    return 'etwas geändert';
  }
  function childRowOf(d, path) {
    const seg = path.split('/').slice(2);
    if (seg[0] === 'payments') return d.prepare('SELECT * FROM debt_payments WHERE id = ?').get(Number(seg[1]));
    if (seg[0] === 'zakat' && seg[1] === 'payments') return d.prepare('SELECT * FROM zakat_payments WHERE id = ?').get(Number(seg[2]));
    if (seg[0] === 'asset-moves') return d.prepare('SELECT * FROM asset_moves WHERE id = ?').get(Number(seg[1]));
    if (seg[0] === 'gift-payments') return d.prepare('SELECT * FROM gift_payments WHERE id = ?').get(Number(seg[1]));
    return null;
  }

  // Ändern eines gemeinsamen Eintrags (immer mit Begründung, immer im Verlauf)
  async function hhWrite(method, path, input, query, { create = false } = {}) {
    const reason = String(input.reason || '').trim().slice(0, 200);
    if (!reason) throw needReason();
    await syncHH(true);
    const body = { ...input };
    delete body.reason;
    // bei Zahlungen/Bewegungen steht dabei, wer sie eingetragen hat
    if (method === 'POST' && /\/(payments|moves)$/.test(path)) body.note = `${String(body.note || '').trim()}${body.note ? ' · ' : ''}eingetragen von ${member.name}`.slice(0, 200);
    let info = null;
    const res = await mutateHH((v) => {
      const me = localUser(v.db, auth.uid, member.name);
      const f = v.core.match(method, path);
      if (!f) throw new HttpError(404, 'Nicht gefunden.');
      const r0 = create ? null : rootOf(v.db, path, query);
      if (!create && !r0) throw new HttpError(404, 'Nicht gefunden.');
      const child = childRowOf(v.db, path);
      const out = f.route.handler({ user: { id: r0 ? r0.owner : me }, body, params: f.params, query });
      let r1 = null;
      if (create) {
        const t = typeOfPath(path);
        const id = out && out.id ? out.id : v.db.prepare(`SELECT MAX(id) AS m FROM ${TYPES[t.type].table} WHERE user_id = ?`).get(me).m;
        r1 = rootRow(v.db, t.type, id);
      } else r1 = rootRow(v.db, r0.type, r0.id);
      info = { r0, r1, child };
      return out;
    });
    const { r0, r1, child } = info;
    const r = r1 || r0;
    const label = labelOf(r.type, (r1 || r0).row);
    const isRoot = !!typeOfPath(path)?.id && path.split('/').length === (r.type === 'zakat/years' ? 5 : 4);
    let text;
    if (create) text = `hat ${TYPES[r.type].noun} „${label}“ gemeinsam angelegt${r1.row.amount != null ? ` (${eur(r1.row.amount)})` : ''}`;
    else if (isRoot && method === 'DELETE') text = `hat ${TYPES[r.type].noun} „${labelOf(r0.type, r0.row)}“ gelöscht`;
    else if (isRoot && method === 'PUT') { const diff = diffText(r0.row, r1 && r1.row); text = `hat „${labelOf(r0.type, r0.row)}“ geändert${diff ? `: ${diff}` : ''}`; }
    else {
      text = `hat bei „${label}“ ${childText(method, path, input, child)}`;
      if (r.type === 'debts' && r1) {
        const f = hh.core.match('GET', '/api/debts');
        const d = f.route.handler({ user: { id: r1.owner }, params: {}, query, body: {} }).find((x) => x.id === r1.id);
        if (d) text += ` – jetzt offen ${eur(Math.max(0, d.remaining))}`;
      }
    }
    await logActivity(`${r.type}:${r.id}`, `${text} – Begründung: ${reason}`);
    return shiftIds(clone(res));
  }
  function readOwner(path, query) {
    const r = rootOf(hh.db, path, query);
    if (!r) throw new HttpError(404, 'Nicht gefunden.');
    return r.owner;
  }

  // ---------- Eintrag gemeinsam machen / wieder privat ----------
  function readTree(d, type, id) {
    const T = TYPES[type];
    const root = d.prepare(`SELECT * FROM ${T.table} WHERE id = ?`).get(Number(id));
    if (!root) throw new HttpError(404, 'Nicht gefunden.');
    const children = (T.children || []).map((c) => ({ ...c, rows: d.prepare(`SELECT * FROM ${c.table} WHERE ${c.fk} = ? ORDER BY id`).all(root.id) }));
    const atts = [];
    if (T.att) atts.push(...d.prepare('SELECT * FROM attachments WHERE owner_type = ? AND owner_id = ? ORDER BY id').all(T.att, root.id));
    for (const c of children) if (c.att) for (const row of c.rows) atts.push(...d.prepare('SELECT * FROM attachments WHERE owner_type = ? AND owner_id = ? ORDER BY id').all(c.att, row.id));
    return { type, root, children, atts };
  }
  function writeTree(d, pack, userId) {
    const { id: _r, ...root } = pack.root;
    root.user_id = userId;
    const newId = insertRow(d, TYPES[pack.type].table, root);
    const map = {}; // owner_type -> alte id -> neue id
    if (TYPES[pack.type].att) map[TYPES[pack.type].att] = { [pack.root.id]: newId };
    for (const c of pack.children) {
      for (const row of c.rows) {
        const { id: oldId, ...rest } = row;
        if ('entry_id' in rest) rest.entry_id = null; // Buchungen bleiben, wo sie sind
        const nid = insertRow(d, c.table, { ...rest, [c.fk]: newId });
        if (c.att) (map[c.att] ||= {})[oldId] = nid;
      }
    }
    for (const a of pack.atts) {
      const { id: _a, ...rest } = a;
      insertRow(d, 'attachments', { ...rest, user_id: userId, owner_id: map[a.owner_type][a.owner_id] });
    }
    return newId;
  }
  function dropTree(d, pack) { // ohne die Dateien zu löschen – die gehören jetzt zur Kopie
    for (const a of pack.atts) d.prepare('DELETE FROM attachments WHERE id = ?').run(a.id);
    for (const c of pack.children) for (const row of c.rows) d.prepare(`DELETE FROM ${c.table} WHERE id = ?`).run(row.id);
    d.prepare(`DELETE FROM ${TYPES[pack.type].table} WHERE id = ?`).run(pack.root.id);
  }
  async function shareItem(type, id) {
    await syncHH(true);
    await queue;
    const pack = readTree(db, type, id);
    for (const a of pack.atts) await sb.from('shared_files').insert({ path: a.file_path, household_id: member.household_id }).then(() => {}, () => {});
    let newId;
    await mutateHH((v) => { newId = writeTree(v.db, readTree(db, type, id), localUser(v.db, auth.uid, member.name)); });
    await mutate(() => { const cur = (() => { try { return readTree(db, type, id); } catch { return null; } })(); if (cur) dropTree(db, cur); });
    await logActivity(`${type}:${newId}`, `hat ${TYPES[type].noun} „${labelOf(type, pack.root)}“ gemeinsam gemacht – alle im Haushalt dürfen jetzt ändern (zählt bei ${member.name})`);
    return newId + OFF;
  }
  async function unshareItem(type, hhId, reason) {
    await syncHH(true);
    const pack = readTree(hh.db, type, hhId);
    const me = myLocal(hh.db);
    if (pack.root.user_id !== me) throw new HttpError(403, `Nur ${localName(hh.db, pack.root.user_id)} kann das wieder privat machen – es zählt bei ${localName(hh.db, pack.root.user_id)}.`);
    const newId = await mutate(() => writeTree(db, readTree(hh.db, type, hhId), ME.id));
    await mutateHH((v) => { try { dropTree(v.db, readTree(v.db, type, hhId)); } catch { /* schon weg */ } });
    await logActivity(`${type}:${hhId}`, `hat ${TYPES[type].noun} „${labelOf(type, pack.root)}“ wieder privat gemacht – jetzt nur noch bei ${member.name}${reason ? ` – Begründung: ${reason}` : ''}`);
    return newId;
  }

  // Zuordnung lernen: Wörter einer bestätigten Ausgabe merkt sich der Topf (für alle im Haushalt)
  Cloud.learnPotWords = async (potId, text) => {
    const words = window.HaushaltReceipt.significantWords(text);
    if (!potId || !words.length || (view && !view.canEdit)) return;
    const all = await sb.from('pots').select('id, keywords');
    if (all.error) return;
    for (const p of all.data) {
      const known = p.keywords || [];
      // Wort gehört jetzt hierher: beim Ziel ergänzen, bei anderen Töpfen entfernen (sonst würden sie konkurrieren)
      const next = p.id === potId ? [...new Set([...known, ...words])].slice(-200) : known.filter((k) => !words.includes(k));
      if (next.length !== known.length) await sb.from('pots').update({ keywords: next }).eq('id', p.id);
    }
  };
  const NOUNS = { entries: 'einen Eintrag', fixed: 'Fixkosten', incomes: 'Einkommen', debts: 'eine Schuld/Forderung', payments: 'eine Zahlung',
    birthdays: 'einen Geburtstag', gifts: 'ein Geschenk', assets: 'Vermögen', zakat: 'Zekât', files: 'einen Beleg', settings: 'Einstellungen' };
  function describeChange(method, path, input) {
    const noun = NOUNS[path.split('/')[2]] || 'etwas';
    const verb = method === 'POST' ? 'hinzugefügt' : method === 'DELETE' ? 'gelöscht' : 'geändert';
    const amount = input && input.amount ? ` (${eur(Number(String(input.amount).replace(/\./g, '').replace(',', '.')) || 0)})` : '';
    const what = input && (input.shop || input.name || input.person || input.note) ? ` „${String(input.shop || input.name || input.person || input.note).slice(0, 40)}“` : '';
    return `${noun}${what}${amount} ${verb}`;
  }
  const readOnly = () => new HttpError(403, `Du siehst gerade die Einträge von ${view.name} – ändern kann nur ${view.name} selbst (außer ${view.name} erlaubt es unter ⚙). Oben auf „Meine Daten“ wechseln.`);
  const viewLocked = () => view && !view.canEdit;
  async function setShare(input) {
    await requireAuth();
    const level = ['none', 'view', 'edit'].includes(input.level) ? input.level : (input.share ? 'view' : 'none');
    const { error } = await sb.rpc('set_share', { p_level: level });
    if (error) throw offline(error);
    return { ok: true };
  }

  async function attachments(query, ctx = { core, db }, user = ME) {
    const list = ctx.core.match('GET', '/api/attachments').route.handler({ user, query, body: {}, params: {} });
    if (!list.length) return [];
    const paths = list.map((a) => ctx.db.prepare('SELECT file_path FROM attachments WHERE id = ?').get(a.id).file_path);
    const { data } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
    return list.map((a, i) => ({ ...a, url: data?.[i]?.signedUrl || '' }));
  }

  // ---------- Öffentliche Schnittstelle (ersetzt fetch('/api/...')) ----------
  // ---------- Gemeinsame Kasse (gehört dem Haushalt) ----------
  const toNum = (v) => Number(v);
  const UUID = '([0-9a-f-]{36})';
  async function potsFor(query) {
    const month = C.monthStr(query.get('month'));
    const [pots, entries, members] = await Promise.all([
      sb.from('pots').select('*').order('created_at'),
      sb.from('pot_entries').select('*').order('date'),
      sb.from('members').select('user_id, name'),
    ]);
    if (pots.error || entries.error || members.error) throw offline(pots.error || entries.error || members.error);
    const names = Object.fromEntries(members.data.map((m) => [m.user_id, m.name]));
    const monthEntries = entries.data.filter((e) => String(e.date).slice(0, 7) === month);
    const paths = monthEntries.filter((e) => e.file_path).map((e) => e.file_path);
    const urls = {};
    if (paths.length) {
      const { data } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
      (data || []).forEach((x) => { if (x.signedUrl) urls[x.path] = x.signedUrl; });
    }
    // letzte 6 Monate für „Reichen eure Budgets?“
    const [y0, m0] = month.split('-').map(Number);
    const last6 = Array.from({ length: 6 }, (_, i) => { const d = new Date(y0, m0 - 6 + i, 1); return monthKey(d); });
    const list = pots.data.map((p) => {
      const mine = entries.data.filter((e) => e.pot_id === p.id);
      const history = C.budgetReport(`${p.icon} ${p.name}`, last6.map((m) => {
        const st = C.potStatus(p.plan, mine, m);
        return { month: m, budget: st.active ? st.amount : 0, spent: st.spent };
      }), { potId: p.id, shared: true });
      return {
        id: p.id, name: p.name, icon: p.icon, categories: p.categories || [], plan: p.plan, history,
        keywords: p.keywords || [], createdBy: p.created_by ? (names[p.created_by] || 'gelöschtes Konto') : null, createdAt: p.created_at,
        ...C.potStatus(p.plan, mine, month),
        entries: monthEntries.filter((e) => e.pot_id === p.id).sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .map((e) => ({ id: e.id, kind: e.kind || 'ausgabe', date: String(e.date).slice(0, 10), amount: toNum(e.amount), shop: e.shop, note: e.note,
            who: e.user_id ? (names[e.user_id] || 'gelöschtes Konto') : 'gelöschtes Konto', mine: e.user_id === auth.uid,
            fileType: e.file_type, url: e.file_path ? urls[e.file_path] || '' : '' })),
      };
    });
    const sum = (k) => C.round2(list.filter((x) => x.active).reduce((s, x) => s + x[k], 0));
    return { month, pots: list, totals: { amount: sum('amount'), carryIn: sum('carryIn'), spent: sum('spent'), available: sum('available') } };
  }
  function potFields(body) {
    const name = C.str(body.name, 'Name', 40);
    const icon = typeof body.icon === 'string' && body.icon.trim() ? body.icon.trim().slice(0, 8) : '💰';
    const amount = C.num(body.amount, 'Betrag pro Monat');
    const carryover = body.carryover === true || body.carryover === 'on' || body.carryover === '1';
    const cats = (Array.isArray(body.categories) ? body.categories : String(body.categories || '').split('|'))
      .filter((k) => C.CATEGORIES.includes(k));
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
    // Stichwörter: Komma, Zeilenumbruch oder „|“ getrennt, vereinheitlicht und ohne Doppelte
    const norm = window.HaushaltReceipt.normalize;
    const keywords = [...new Set((Array.isArray(body.keywords) ? body.keywords : String(body.keywords || '').split(/[,|\n]/))
      .map((k) => norm(k).trim()).filter((k) => k.length >= 2))].slice(0, 200);
    return { name, icon, amount, carryover, categories: cats, month: C.monthStr(body.month), reason, keywords };
  }
  async function createPot(body) {
    const f = potFields(body);
    const { data, error } = await sb.from('pots').insert({ household_id: member.household_id, name: f.name, icon: f.icon,
      categories: f.categories, keywords: f.keywords, created_by: auth.uid,
      plan: [{ from: f.month, amount: f.amount, carryover: f.carryover }] }).select('id');
    if (error) throw offline(error);
    await logActivity(`pot:${data[0].id}`, `hat das gemeinsame Budget ${f.icon} „${f.name}“ mit ${eur(f.amount)} im Monat angelegt`);
    return { ok: true, id: data[0].id };
  }
  async function updatePot(id, body) {
    const f = potFields(body);
    const cur = await sb.from('pots').select('plan').eq('id', id).maybeSingle();
    if (cur.error) throw offline(cur.error);
    if (!cur.data) throw new HttpError(404, 'Nicht gefunden.');
    const { error } = await sb.from('pots').update({ name: f.name, icon: f.icon, categories: f.categories, keywords: f.keywords,
      plan: C.potPlanUpdate(cur.data.plan, f.month, f.amount, f.carryover, f.reason) }).eq('id', id);
    if (error) throw offline(error);
    await logActivity(`pot:${id}`, `hat das Budget ${f.icon} „${f.name}“ geändert (${eur(f.amount)} im Monat)${f.reason ? ` – Grund: ${f.reason}` : ''}`);
    return { ok: true };
  }
  async function deletePotRow(table, id) {
    // für den Verlauf: was wird gelöscht?
    let info = '', item = '';
    if (table === 'pots') {
      const p = (await sb.from('pots').select('name, icon').eq('id', id).maybeSingle()).data;
      if (p) { info = `hat das Budget ${p.icon} „${p.name}“ gelöscht`; item = `pot:${id}`; }
    } else {
      const e = (await sb.from('pot_entries').select('pot_id, amount, shop, kind').eq('id', id).maybeSingle()).data;
      const p = e && (await sb.from('pots').select('name, icon').eq('id', e.pot_id).maybeSingle()).data;
      if (e && p) { info = `hat bei ${p.icon} „${p.name}“ ${e.kind === 'korrektur' ? 'die Korrektur' : 'die Ausgabe'} über ${eur(Math.abs(e.amount))}${e.shop ? ` (${e.shop})` : ''} gelöscht`; item = `pot:${e.pot_id}`; }
    }
    // Kassenbons zuerst löschen (solange die Ausgabe noch existiert, erlaubt das die Regel dem ganzen Haushalt)
    const paths = table === 'pot_entries'
      ? [(await sb.from('pot_entries').select('file_path').eq('id', id).maybeSingle()).data?.file_path].filter(Boolean)
      : ((await sb.from('pot_entries').select('file_path').eq('pot_id', id)).data || []).map((e) => e.file_path).filter(Boolean);
    if (paths.length) await sb.storage.from(BUCKET).remove(paths).catch(() => {});
    const { error } = await sb.from(table).delete().eq('id', id);
    if (error) throw offline(error);
    if (info) await logActivity(item, info);
    return { ok: true };
  }
  // Ausgabe aus der Kasse, optional mit Kassenbon-Foto (liegt im eigenen Ordner, der Haushalt darf es ansehen)
  Cloud.addPotEntry = async (body, file) => {
    await init();
    await ensureData();
    if (viewLocked()) throw readOnly();
    const date = C.dateStr(body.date);
    const kind = body.kind === 'korrektur' ? 'korrektur' : 'ausgabe';
    let amount = C.num(body.amount, 'Betrag', { min: 0.01 });
    if (!body.pot_id) throw new HttpError(400, 'Bitte ein Budget auswählen.');
    if (kind === 'korrektur') {
      if (!String(body.note || '').trim()) throw new HttpError(400, 'Bitte einen Grund für die Korrektur angeben.');
      if (body.direction === 'minus') amount = -amount;
    }
    let filePath = null, fileType = null;
    if (file) {
      const ftype = String(file.type || '').toLowerCase();
      if (!C.UPLOAD_TYPES[ftype]) throw new HttpError(415, 'Nur Fotos (JPG, PNG, WEBP, HEIC) oder PDF erlaubt.');
      if (file.size > C.MAX_UPLOAD) throw new HttpError(413, 'Datei zu groß (max. 8 MB).');
      const rand = crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
      filePath = `${auth.uid}/kasse-${rand}${C.UPLOAD_TYPES[ftype]}`;
      const up = await sb.storage.from(BUCKET).upload(filePath, file, { contentType: ftype, upsert: false });
      if (up.error) throw new HttpError(400, `Upload fehlgeschlagen: ${up.error.message}`);
      fileType = ftype;
    }
    const { error } = await sb.from('pot_entries').insert({ pot_id: body.pot_id, household_id: member.household_id, user_id: auth.uid,
      date, amount, kind, shop: String(body.shop || '').trim().slice(0, 60), note: String(body.note || '').trim().slice(0, 200),
      file_path: filePath, file_type: fileType });
    if (error) {
      if (filePath) sb.storage.from(BUCKET).remove([filePath]).catch(() => {});
      throw offline(error);
    }
    const pot = (await sb.from('pots').select('name, icon').eq('id', body.pot_id).maybeSingle()).data;
    const where = pot ? `${pot.icon} „${pot.name}“` : 'einem Budget';
    await logActivity(`pot:${body.pot_id}`, kind === 'korrektur'
      ? `hat bei ${where} ${eur(Math.abs(amount))} ${amount > 0 ? 'hinzugefügt' : 'abgezogen'} – Grund: ${String(body.note).trim()}`
      : `hat ${eur(amount)} bei ${where} eingetragen${body.shop ? ` (${String(body.shop).trim()})` : ''}`);
    return { ok: true };
  };

  // ---------- 🧾 Belege-Archiv: unveränderbar, mit Fingerabdruck (SHA-256) und Zeitpunkt vom Server ----------
  // Die Datenbank erlaubt hier nur Hinzufügen und Ansehen. Korrekturen/Stornos sind eigene Einträge mit Begründung.
  const ARCHIV = 'archiv';
  const ARCHIVE_MAX = 20 * 1024 * 1024;
  const ARCHIVE_FIELDS = ['doc_date', 'supplier', 'amount', 'category', 'payment', 'note'];
  const PAYMENTS = ['bar', 'karte', 'ueberweisung', 'paypal', 'sonstiges'];
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  const sha256 = async (blob) => hex(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  const normDate = (d) => String(d || '').slice(0, 10);
  const normAmount = (a) => (a == null || a === '' ? null : Number(a));
  function archiveFields(body) {
    return {
      doc_date: C.dateStr(normDate(body.doc_date)),
      supplier: String(body.supplier || '').trim().slice(0, 120),
      amount: body.amount === '' || body.amount == null ? null : C.num(body.amount, 'Betrag'),
      category: String(body.category || '').trim().slice(0, 60),
      payment: PAYMENTS.includes(body.payment) ? body.payment : '',
      note: String(body.note || '').trim().slice(0, 300),
    };
  }
  const archiveReason = (reason) => {
    const r = String(reason || '').trim();
    if (r.length < 3) throw new HttpError(400, 'Bitte eine Begründung angeben (mindestens 3 Zeichen).');
    return r.slice(0, 300);
  };
  Cloud.archive = {
    MAX: ARCHIVE_MAX,
    accepted: () => !!(auth && auth.meta && auth.meta.accepted_archive_v1),
    async accept() {
      await init(); await requireAuth();
      const { data, error } = await sb.auth.updateUser({ data: { accepted_archive_v1: new Date().toISOString() } });
      if (error) throw authError(error);
      if (data && data.user) auth.meta = data.user.user_metadata || auth.meta;
      return { ok: true };
    },
    // alle eigenen Belege, laufend nummeriert (Nr. 1, 2, …) in der Reihenfolge des Archivierens
    async list() {
      await init(); await ensureData();
      const [r, e] = await Promise.all([sb.from('archive_receipts').select('*').order('archived_at'), sb.from('archive_events').select('*').order('at')]);
      if (r.error || e.error) throw offline(r.error || e.error);
      return r.data.map((x, i) => {
        const original = { ...x, doc_date: normDate(x.doc_date), amount: normAmount(x.amount) };
        const events = e.data.filter((ev) => ev.receipt_id === x.id);
        const cur = { ...original };
        for (const ev of events) {
          if (ev.kind !== 'korrektur') continue;
          for (const [k, v] of Object.entries(ev.changes || {})) if (ARCHIVE_FIELDS.includes(k) && Array.isArray(v)) cur[k] = v[1];
        }
        return { ...cur, nr: i + 1, original, events, storno: events.find((ev) => ev.kind === 'storno') || null };
      });
    },
    async add(body, file) {
      await init(); await ensureData();
      if (!Cloud.archive.accepted()) throw new HttpError(403, 'Bitte zuerst die Hinweise zum Belege-Archiv bestätigen.');
      const f = archiveFields(body);
      const ftype = String(file.type || '').toLowerCase();
      if (!C.UPLOAD_TYPES[ftype]) throw new HttpError(415, 'Nur Fotos (JPG, PNG, WEBP, HEIC) oder PDF erlaubt.');
      if (!file.size) throw new HttpError(400, 'Datei ist leer.');
      if (file.size > ARCHIVE_MAX) throw new HttpError(413, 'Datei zu groß (max. 20 MB).');
      if (!C.fileMatchesType(ftype, new Uint8Array(await file.slice(0, 12).arrayBuffer()))) throw new HttpError(415, 'Dateiinhalt passt nicht zum Dateityp.');
      const hash = await sha256(file);
      const rand = crypto.getRandomValues(new Uint8Array(8)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
      const path = `${auth.uid}/${f.doc_date.slice(0, 4)}/${f.doc_date}_${rand}${C.UPLOAD_TYPES[ftype]}`;
      const up = await sb.storage.from(ARCHIV).upload(path, file, { contentType: ftype, upsert: false });
      if (up.error) throw new HttpError(400, `Hochladen fehlgeschlagen: ${up.error.message}`);
      const { data, error } = await sb.from('archive_receipts').insert({ ...f, file_path: path, file_type: ftype,
        file_name: C.cleanFileName(file.name || 'beleg').slice(0, 200), file_size: file.size, sha256: hash }).select('id, archived_at');
      if (error) throw offline(error);
      return { ok: true, id: data[0].id, sha256: hash, archived_at: data[0].archived_at };
    },
    async correct(id, body, reason) {
      const r = (await Cloud.archive.list()).find((x) => x.id === id);
      if (!r) throw new HttpError(404, 'Nicht gefunden.');
      if (r.storno) throw new HttpError(400, 'Dieser Beleg ist storniert.');
      const why = archiveReason(reason);
      const f = archiveFields({ ...r, ...body });
      const changes = {};
      for (const k of ARCHIVE_FIELDS) if (String(r[k] ?? '') !== String(f[k] ?? '')) changes[k] = [r[k], f[k]];
      if (!Object.keys(changes).length) throw new HttpError(400, 'Es wurde nichts geändert.');
      const { error } = await sb.from('archive_events').insert({ receipt_id: id, kind: 'korrektur', changes, reason: why });
      if (error) throw offline(error);
      return { ok: true };
    },
    async storno(id, reason) {
      await init(); await ensureData();
      const why = archiveReason(reason);
      const { error } = await sb.from('archive_events').insert({ receipt_id: id, kind: 'storno', changes: {}, reason: why });
      if (error) throw offline(error);
      return { ok: true };
    },
    async fileUrl(path) {
      await init(); await ensureData();
      const { data } = await sb.storage.from(ARCHIV).createSignedUrls([path], 3600);
      return (data && data[0] && data[0].signedUrl) || '';
    },
    async fileBlob(path) {
      await init(); await ensureData();
      const { data, error } = await sb.storage.from(ARCHIV).download(path);
      if (error || !data) throw new HttpError(404, 'Datei nicht gefunden.');
      return data;
    },
    // Echtheit prüfen: Datei neu laden, Fingerabdruck neu berechnen und vergleichen
    async verify(r) {
      const blob = await Cloud.archive.fileBlob(r.file_path);
      const now = await sha256(blob);
      return { ok: now === r.sha256, sha256: now, expected: r.sha256 };
    },
  };

  Cloud.api = async (method, url, body) => {
    await init();
    const u = new URL(url, location.href);
    const path = u.pathname.slice(u.pathname.indexOf('/api/'));
    const input = clone(body || {});
    if (path === '/api/meta') return { categories: C.CATEGORIES, intervals: C.INTERVALS };
    if (path === '/api/register' && method === 'POST') return register(input);
    if (path === '/api/login' && method === 'POST') return login(input);
    if (path === '/api/logout' && method === 'POST') return logout();
    if (path === '/api/password' && method === 'POST') return changePassword(input);
    if (path === '/api/forgot' && method === 'POST') return forgotPassword(input);
    if (path === '/api/notice' && method === 'POST') return acceptNotice();
    if (path === '/api/share' && method === 'POST') return setShare(input);
    // beim Ansehen fremder Daten ist alles andere als Lesen gesperrt – außer der Partner hat das Ändern erlaubt
    if (viewLocked() && method !== 'GET') throw readOnly();
    if (path === '/api/admin/users') return adminUsers();
    const adminUser = path.match(/^\/api\/admin\/users\/([0-9a-f-]{36})(\/ban)?$/);
    if (adminUser && method === 'POST' && adminUser[2]) return adminRpc('admin_set_banned', { p_user: adminUser[1], p_banned: !!input.banned });
    if (adminUser && method === 'DELETE' && !adminUser[2]) return adminRpc('admin_delete_user', { p_user: adminUser[1] });
    if (path === '/api/me') return me();
    await ensureData();
    // 👥 Schalter im Formular: shared_field = Schalter war da, shared = angehakt
    const shareField = !!input.shared_field;
    const shareOn = input.shared === 'on' || input.shared === true;
    delete input.shared_field; delete input.shared;
    if (!view && hasSharedId(path, u.searchParams)) {
      // gemeinsamer Eintrag (Nummer ab 1.000.000)
      await syncHH(true);
      const hp = toHHPath(path), hq = toHHQuery(u.searchParams);
      if (method === 'GET') {
        await queue;
        if (hp === '/api/attachments') return shiftIds(await attachments(hq, hh, { id: readOwner(hp, hq) }));
        const f = hh.core.match('GET', hp);
        if (!f) throw new HttpError(404, 'Nicht gefunden.');
        return shiftIds(clone(f.route.handler({ user: { id: readOwner(hp, hq) }, params: f.params, query: hq, body: input })));
      }
      const t = typeOfPath(hp);
      const unshare = method === 'PUT' && shareField && !shareOn && t && t.id;
      if (unshare && rootOf(hh.db, hp).owner !== myLocal(hh.db)) {
        const o = rootOf(hh.db, hp).owner;
        throw new HttpError(403, `Nur ${localName(hh.db, o)} kann das wieder privat machen – es zählt bei ${localName(hh.db, o)}.`);
      }
      const res = await hhWrite(method, hp, input, hq);
      if (unshare) return { ok: true, id: await unshareItem(t.type, t.id, String(input.reason || '').trim()) };
      return res;
    }
    // neuer Eintrag mit „👥 gemeinsam“ angehakt
    if (!view && method === 'POST' && shareOn && typeOfPath(path) && !typeOfPath(path).id) return hhWrite('POST', path, input, u.searchParams, { create: true });
    if (path === '/api/household') return household(u.searchParams);
    if (path === '/api/pots' && method === 'GET') return potsFor(u.searchParams);
    if (path === '/api/pots' && method === 'POST') return createPot(input);
    let pm = path.match(new RegExp(`^/api/pots/${UUID}$`));
    if (pm && method === 'PUT') return updatePot(pm[1], input);
    if (pm && method === 'DELETE') return deletePotRow('pots', pm[1]);
    pm = path.match(new RegExp(`^/api/pot-entries/${UUID}$`));
    if (pm && method === 'DELETE') return deletePotRow('pot_entries', pm[1]);
    if (path === '/api/attachments' && method === 'GET') return attachments(u.searchParams, view || mergedCtx());
    if (view) {
      // Datenbank des Partners (Kopie im Speicher; Änderungen nur mit Erlaubnis)
      if (!view.core.match(method, path)) throw new HttpError(404, 'Nicht gefunden.');
      const callView = (v) => {
        const found = v.core.match(method, path);
        return found.route.handler({ user: ME, body: input, params: found.params, query: u.searchParams });
      };
      if (method === 'GET') { await queue; return clone(callView(view)); }
      const res = await mutateView(callView);
      await logActivity(`user:${view.uid}`, `hat bei ${view.name} ${describeChange(method, path, input)}`);
      return res;
    }
    if (!core.match(method, path)) throw new HttpError(404, 'Nicht gefunden.');
    if (method === 'GET') {
      // Lesen: eigene Daten + gemeinsame, die bei mir zählen; Listen zeigen auch die gemeinsamen der anderen
      await queue;
      await syncHH();
      const ctx = mergedCtx();
      const f = ctx.core.match(method, path);
      let res = clone(f.route.handler({ user: ME, body: input, params: f.params, query: u.searchParams }));
      res = markShared(path, res);
      return addForeign(path, res, u.searchParams);
    }
    const call = () => {
      const found = core.match(method, path); // nach dem Neuladen gehört die Route zur neuen Datenbank
      return found.route.handler({ user: ME, body: input, params: found.params, query: u.searchParams });
    };
    const res = await mutate(call);
    // „👥 Gemeinsam“ bei einem eigenen Eintrag angehakt: in die Haushalts-Datenbank verschieben
    const t = typeOfPath(path);
    if (method === 'PUT' && shareField && shareOn && t && t.id && path.split('/').length === (t.type === 'zakat/years' ? 5 : 4)) {
      return { ok: true, id: await shareItem(t.type, t.id) };
    }
    return res;
  };

  Cloud.upload = async (type, id, file) => {
    await init();
    await ensureData();
    const shared = !view && Number(id) >= OFF;
    if (shared) { id = Number(id) - OFF; await syncHH(true); }
    else if (viewLocked()) throw readOnly();
    const query = new URLSearchParams({ type, id: String(id) });
    // gemeinsame Einträge: Datei im eigenen Ordner, für den Haushalt freigegeben; zählt beim Besitzer des Eintrags
    const sharedRoot = shared ? rootOf(hh.db, '/api/attachments', query) : null;
    if (shared && !sharedRoot) throw new HttpError(404, 'Nicht gefunden.');
    const target = shared ? { uid: auth.uid, core: hh.core, user: sharedRoot.owner } : view ? { uid: view.uid, core: view.core, user: ME.id } : { uid: auth.uid, core, user: ME.id };
    const o = target.core.attOwner(target.user, query);
    if (target.core.attCount(o.type, o.id) >= target.core.MAX_FILES_PER_ITEM) throw new HttpError(400, `Maximal ${target.core.MAX_FILES_PER_ITEM} Belege pro Eintrag.`);
    const ftype = String(file.type || '').toLowerCase();
    if (!C.UPLOAD_TYPES[ftype]) throw new HttpError(415, 'Nur Fotos (JPG, PNG, WEBP, HEIC) oder PDF erlaubt.');
    if (!file.size) throw new HttpError(400, 'Datei ist leer.');
    if (file.size > C.MAX_UPLOAD) throw new HttpError(413, 'Datei zu groß (max. 8 MB).');
    if (!C.fileMatchesType(ftype, new Uint8Array(await file.slice(0, 12).arrayBuffer())))
      throw new HttpError(415, 'Dateiinhalt passt nicht zum Dateityp.');
    const rand = crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, '0'), '');
    const path = `${target.uid}/${rand}${C.UPLOAD_TYPES[ftype]}`; // Beleg liegt im Ordner der Person, der der Eintrag gehört
    const up = await sb.storage.from(BUCKET).upload(path, file, { contentType: ftype, upsert: false });
    if (up.error) throw new HttpError(400, `Upload fehlgeschlagen: ${up.error.message}`);
    const insert = (c, d) => {
      const owner = c.attOwner(target.user, query);
      const newId = Number(d.prepare(`INSERT INTO attachments (user_id, owner_type, owner_id, file_name, file_type, file_path)
        VALUES (?, ?, ?, ?, ?, ?)`).run(target.user, owner.type, owner.id, C.cleanFileName(file.name), ftype, path).lastInsertRowid);
      return { ok: true, id: newId };
    };
    try {
      if (shared) {
        const reg = await sb.from('shared_files').insert({ path, household_id: member.household_id });
        if (reg.error) throw offline(reg.error);
        const res = await mutateHH((v) => insert(v.core, v.db));
        await logActivity(`${sharedRoot.type}:${sharedRoot.id}`, `hat bei „${labelOf(sharedRoot.type, sharedRoot.row)}“ einen Beleg hinzugefügt (${C.cleanFileName(file.name)})`);
        return shiftIds(res);
      }
      return await (view ? mutateView((v) => insert(v.core, v.db)) : mutate(() => insert(core, db)));
    } catch (err) {
      sb.storage.from(BUCKET).remove([path]).catch(() => {});
      throw err;
    }
  };

  Cloud.exportCsv = async () => {
    await init();
    await ensureData();
    return core.exportCsv(ME.id);
  };

  // Beim Zurückkehren zur App prüfen, ob auf einem anderen Gerät etwas geändert wurde
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !raw || !auth) return;
    try {
      await queue;
      const { data } = await sb.from('user_data').select('version').eq('user_id', auth.uid).maybeSingle();
      let changed = false;
      if (data && data.version !== version) { await loadData(); changed = true; }
      if (hh) {
        const h = await sb.from('household_data').select('version').eq('household_id', member.household_id).maybeSingle();
        if (h.data && h.data.version !== hh.version) { await loadHH(); changed = true; }
      }
      if (view) {
        const v = await sb.from('user_data').select('version').eq('user_id', view.uid).maybeSingle();
        if (v.data && v.data.version !== view.version) { await loadView(view); changed = true; }
      }
      if (changed) window.dispatchEvent(new Event('haushalt:sync'));
    } catch { /* offline – später erneut */ }
  });
})();
