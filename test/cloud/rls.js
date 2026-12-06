// Prüft die Zugriffsregeln aus supabase/setup.sql in echtem Postgres (PGlite) mit nachgebauten Supabase-Schemas
const { PGlite } = require('@electric-sql/pglite');
const fs = require('fs');
const assert = require('assert/strict');
(async () => {
  const pg = new PGlite();
  await pg.exec(fs.readFileSync(__dirname + '/stubs.sql', 'utf8'));
  const setup = fs.readFileSync(require('path').join(__dirname, '../../supabase/setup.sql'), 'utf8');
  await pg.exec(setup);
  await pg.exec(setup); // zweimal: muss wiederholbar sein
  const A = '11111111-1111-1111-1111-111111111111', B = '22222222-2222-2222-2222-222222222222', C = '33333333-3333-3333-3333-333333333333';
  await pg.exec(`insert into auth.users values ('${A}','a@x'),('${B}','b@x'),('${C}','c@x')`);
  // als Person ausführen
  const as = async (uid, sql, params = []) => {
    await pg.exec('begin');
    try {
      await pg.query(`select set_config('request.jwt.claim.sub', $1, true)`, [uid || '']);
      await pg.exec(`set local role ${uid ? 'authenticated' : 'anon'}`);
      const r = await pg.query(sql, params);
      await pg.exec('commit');
      return r.rows;
    } catch (e) { await pg.exec('rollback'); throw e; }
  };
  const code = (await as(A, `select public.create_household('Familie K', 'Fatih') as c`))[0].c;
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal((await as(A, `select public.create_household('X', 'Fatih') as c`))[0].c, code, 'zweimal anlegen -> gleicher Haushalt');
  assert.equal((await as(null, `select public.check_invite($1) as ok`, [code.toLowerCase()]))[0].ok, true);
  assert.equal((await as(null, `select public.check_invite('FALSCH12') as ok`))[0].ok, false);
  await assert.rejects(as(null, `select public.create_household('x','y')`), /permission denied/);
  await assert.rejects(as(B, `select public.join_household('FALSCH12', 'Frau')`), /Einladungscode nicht gefunden/);
  await as(B, `select public.join_household($1, 'Partnerin')`, [code]);
  await assert.rejects(as(B, `select public.join_household($1, 'Partnerin')`, [code]), /schon zu einem Haushalt/);
  await as(C, `select public.create_household('Nachbarn', 'Fremd')`);
  await assert.rejects(as(A, `select public.new_invite_code()`), /permission denied/);

  // Mitglieder & Haushalt: nur der eigene
  assert.deepEqual((await as(A, `select name from members order by created_at, name`)).map((r) => r.name).sort(), ['Fatih', 'Partnerin']);
  assert.deepEqual((await as(C, `select name from members`)).map((r) => r.name), ['Fremd']);
  assert.equal((await as(C, `select * from households`)).length, 1);
  await assert.rejects(as(null, `select * from members`), /permission denied/);
  await assert.rejects(as(null, `select * from user_data`), /permission denied/);
  // Direkt in members schreiben ist verboten (nur über die Funktionen)
  await assert.rejects(as(C, `insert into members values ($1, (select household_id from members where user_id=$2), 'Hacker')`, [C, A]), /row-level security|permission/);

  // user_data: nur die eigenen
  await as(A, `insert into user_data (user_id, data) values ($1, 'AAA')`, [A]);
  await assert.rejects(as(B, `insert into user_data (user_id, data) values ($1, 'BBB')`, [A]), /row-level security|duplicate/);
  await assert.rejects(as(B, `insert into user_data (user_id, data) values ($1, 'BBB')`, [C]), /row-level security/);
  assert.equal((await as(B, `select * from user_data`)).length, 0, 'Partnerin sieht meine Daten nicht');
  assert.equal((await as(B, `update user_data set data='X' where user_id=$1 returning 1`, [A])).length, 0);
  // Versionsprüfung: Update mit alter Version ändert nichts
  assert.equal((await as(A, `update user_data set data='A2', version=version+1 where user_id=$1 and version=1 returning version`, [A]))[0].version, 2);
  assert.equal((await as(A, `update user_data set data='A3', version=version+1 where user_id=$1 and version=1 returning version`, [A])).length, 0);

  // summaries: Haushalt liest, nur selbst schreiben
  await as(A, `insert into summaries (user_id, months) values ($1, '{"2026-11":{"available":5}}')`, [A]);
  await as(C, `insert into summaries (user_id, months) values ($1, '{}')`, [C]);
  await assert.rejects(as(B, `insert into summaries (user_id, months) values ($1, '{}')`, [C]), /row-level security|duplicate/);
  assert.equal((await as(B, `select * from summaries`)).length, 1, 'Partnerin sieht meine Summen');
  assert.equal((await as(C, `select * from summaries`)).length, 1, 'Fremde sehen nur eigene');
  assert.equal((await as(B, `update summaries set months='{}' where user_id=$1 returning 1`, [A])).length, 0);

  // Storage: nur eigener Ordner
  await as(A, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${A}/x.jpg`]);
  await assert.rejects(as(B, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${A}/y.jpg`]), /row-level security/);
  assert.equal((await as(B, `select * from storage.objects`)).length, 0);
  assert.equal((await as(A, `select * from storage.objects`)).length, 1);
  assert.equal((await as(B, `delete from storage.objects returning 1`)).length, 0);
  assert.equal((await pg.query(`select count(*)::int n from storage.buckets where id='belege'`)).rows[0].n, 1);
  // Nutzer-Übersicht: nur für den Besitzer, ohne Inhalte
  await assert.rejects(as(A, `select * from public.admin_overview()`), /Nur für den Besitzer/);
  await assert.rejects(as(A, `select public.make_admin('a@x')`), /permission denied/, 'nicht aus der App');
  await assert.rejects(as(null, `select public.make_admin('a@x')`), /permission denied/);
  await assert.rejects(as(A, `select * from public.app_admins`), /permission denied/);
  assert.match((await pg.query(`select public.make_admin('A@X') as r`)).rows[0].r, /Fertig/); // im SQL Editor (als Besitzer der Datenbank)
  await assert.rejects(pg.query(`select public.make_admin('gibtsnicht@x')`), /Kein Konto/);
  assert.equal((await as(A, `select public.is_admin() as a`))[0].a, true);
  assert.equal((await as(B, `select public.is_admin() as a`))[0].a, false);
  await as(B, `select public.mark_active()`);
  const ov = await as(A, `select * from public.admin_overview()`);
  assert.deepEqual(ov.map((r) => r.email).sort(), ['a@x', 'b@x', 'c@x']);
  const rowB = ov.find((r) => r.email === 'b@x');
  assert.equal(rowB.name, 'Partnerin');
  assert.equal(rowB.household, 'Familie K');
  assert.equal(rowB.household_members, 2);
  assert.ok(rowB.last_seen_at, 'zuletzt aktiv gesetzt');
  assert.deepEqual(Object.keys(rowB).sort(), ['banned', 'confirmed', 'email', 'household', 'household_members', 'is_me', 'last_saved_at', 'last_seen_at', 'last_sign_in_at', 'name', 'registered_at', 'user_id'], 'keine Inhalte');
  assert.equal(ov.find((r) => r.email === 'a@x').is_me, true);
  assert.equal(rowB.is_me, false);
  assert.equal(rowB.banned, false);
  assert.ok(!JSON.stringify(ov).includes('AAA'), 'gespeicherte Daten tauchen nicht auf');
  await assert.rejects(as(B, `select * from public.admin_overview()`), /Nur für den Besitzer/);
  await assert.rejects(as(null, `select * from public.admin_overview()`), /permission denied/);

  // Sperren / entsperren / löschen: nur der Besitzer, nie sich selbst
  await assert.rejects(as(B, `select public.admin_set_banned($1, true)`, [C]), /Nur für den Besitzer/);
  await assert.rejects(as(B, `select public.admin_delete_user($1)`, [C]), /Nur für den Besitzer/);
  await assert.rejects(as(null, `select public.admin_delete_user($1)`, [C]), /permission denied/);
  await assert.rejects(as(A, `select public.admin_set_banned($1, true)`, [A]), /nicht selbst sperren/);
  await assert.rejects(as(A, `select public.admin_delete_user($1)`, [A]), /nicht selbst löschen/);
  await as(A, `select public.admin_set_banned($1, true)`, [B]);
  assert.equal((await pg.query('select banned_until > now() as b from auth.users where id = $1', [B])).rows[0].b, true);
  assert.equal((await as(A, `select banned from public.admin_overview() where email = 'b@x'`))[0].banned, true);
  await as(A, `select public.admin_set_banned($1, false)`, [B]);
  assert.equal((await pg.query('select banned_until from auth.users where id = $1', [B])).rows[0].banned_until, null);
  // C (eigener Haushalt „Nachbarn“) endgültig löschen: Konto, Mitgliedschaft, Summen und leerer Haushalt weg
  await as(A, `select public.admin_delete_user($1)`, [C]);
  assert.equal((await pg.query('select count(*)::int n from auth.users where id = $1', [C])).rows[0].n, 0);
  assert.equal((await pg.query('select count(*)::int n from public.members where user_id = $1', [C])).rows[0].n, 0);
  assert.equal((await pg.query('select count(*)::int n from public.summaries where user_id = $1', [C])).rows[0].n, 0);
  assert.equal((await pg.query(`select count(*)::int n from public.households where name = 'Nachbarn'`)).rows[0].n, 0);
  assert.equal((await pg.query(`select count(*)::int n from public.households where name = 'Familie K'`)).rows[0].n, 1, 'anderer Haushalt bleibt');
  await assert.rejects(as(A, `select public.admin_delete_user($1)`, [C]), /nicht gefunden/);

  // Gemeinsame Kasse: gehört dem Haushalt
  const E = '44444444-4444-4444-4444-444444444444';
  await pg.exec(`insert into auth.users (id, email) values ('${E}', 'e@x')`);
  await as(E, `select public.create_household('Fremde', 'Erik')`);
  const hhA = (await as(A, `select public.my_household() as h`))[0].h;
  const hhE = (await as(E, `select public.my_household() as h`))[0].h;
  const pot = (await as(A, `insert into public.pots (household_id, name, icon, plan) values ($1, 'Tanken', '⛽', '[{"from":"2026-11","amount":200,"carryover":true}]') returning id`, [hhA]))[0].id;
  await assert.rejects(as(E, `insert into public.pots (household_id, name, plan) values ($1, 'X', '[]')`, [hhA]), /row-level security/, 'nicht in fremden Haushalt');
  assert.equal((await as(B, `select * from public.pots`)).length, 1, 'Partnerin sieht den Topf');
  assert.equal((await as(E, `select * from public.pots`)).length, 0, 'Fremde nicht');
  // Ausgaben: Partnerin trägt ein (mit Kassenbon im eigenen Ordner), Besitzer sieht sie
  await as(B, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${B}/bon.jpg`]);
  await as(B, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${B}/privat.jpg`]);
  await as(B, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount, shop, file_path, file_type) values ($1, $2, $3, '2026-11-20', 61.5, 'Aral', $4, 'image/jpeg')`, [pot, hhA, B, `${B}/bon.jpg`]);
  const seen = await as(A, `select user_id, amount, shop from public.pot_entries where kind = 'ausgabe'`);
  assert.equal(seen.length, 1);
  assert.equal(Number(seen[0].amount), 61.5);
  assert.equal(seen[0].user_id, B);
  assert.equal((await as(E, `select * from public.pot_entries`)).length, 0);
  await assert.rejects(as(A, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount) values ($1, $2, $3, '2026-11-20', 5)`, [pot, hhA, B]), /row-level security/, 'nicht im Namen anderer');
  await assert.rejects(as(E, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount) values ($1, $2, $3, '2026-11-20', 5)`, [pot, hhE, E]), /row-level security/, 'Topf eines fremden Haushalts');
  await assert.rejects(as(A, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount, file_path) values ($1, $2, $3, '2026-11-20', 5, $4)`, [pot, hhA, A, `${B}/privat.jpg`]), /row-level security/, 'keine fremden Belege verknüpfen');
  // Kassenbon der Kasse: für den Haushalt sichtbar, private Belege nicht
  assert.deepEqual((await as(A, `select name from storage.objects where bucket_id = 'belege' and name like $1`, [`${B}/%`])).map((r) => r.name), [`${B}/bon.jpg`]);
  assert.equal((await as(E, `select name from storage.objects where name like $1`, [`${B}/%`])).length, 0);
  assert.equal((await as(A, `delete from storage.objects where name = $1 returning 1`, [`${B}/privat.jpg`])).length, 0, 'private Belege: nur die Person selbst');
  assert.equal((await as(E, `delete from storage.objects where name = $1 returning 1`, [`${B}/bon.jpg`])).length, 0, 'Fremde nicht');
  assert.equal((await as(A, `delete from storage.objects where name = $1 returning 1`, [`${B}/bon.jpg`])).length, 1, 'Kassenbon: Haushalt darf mitlöschen');
  // Korrekturen: +/− mit Grund; normale Ausgaben nur positiv
  await as(A, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount, kind, note) values ($1, $2, $3, '2026-11-21', -20, 'korrektur', 'Bargeld vergessen')`, [pot, hhA, A]);
  await assert.rejects(as(A, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount, kind, note) values ($1, $2, $3, '2026-11-21', 20, 'korrektur', '  ')`, [pot, hhA, A]), /korrektur_check/, 'Grund Pflicht');
  await assert.rejects(as(A, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount) values ($1, $2, $3, '2026-11-21', -5)`, [pot, hhA, A]), /amount_check/, 'Ausgabe nicht negativ');
  await assert.rejects(as(A, `insert into public.pot_entries (pot_id, household_id, user_id, date, amount, kind, note) values ($1, $2, $3, '2026-11-21', 5, 'quatsch', 'x')`, [pot, hhA, A]), /kind_check/);
  // Gegenseitig ansehen: erst nach Freigabe, nur lesen, nur im eigenen Haushalt
  await as(B, `insert into user_data (user_id, data) values ($1, 'BBB')`, [B]);
  assert.equal((await as(A, `select * from user_data where user_id = $1`, [B])).length, 0, 'ohne Freigabe nichts');
  assert.equal((await as(A, `select name from storage.objects where name = $1`, [`${B}/privat.jpg`])).length, 0);
  await as(B, `select public.set_share_all(true)`);
  assert.equal((await as(A, `select data from user_data where user_id = $1`, [B]))[0].data, 'BBB', 'nach Freigabe lesbar');
  assert.equal((await as(A, `select name from storage.objects where name = $1`, [`${B}/privat.jpg`])).length, 1, 'Belege auch');
  assert.equal((await as(A, `update user_data set data = 'X' where user_id = $1 returning 1`, [B])).length, 0, 'aber nicht änderbar');
  assert.equal((await as(A, `delete from storage.objects where name = $1 returning 1`, [`${B}/privat.jpg`])).length, 0, 'und nicht löschbar');
  assert.equal((await as(E, `select * from user_data where user_id = $1`, [B])).length, 0, 'andere Haushalte nie');
  assert.equal((await as(B, `select * from user_data where user_id = $1`, [A])).length, 0, 'Freigabe gilt nur in eine Richtung');
  await assert.rejects(as(A, `update public.members set share_all = true where user_id = $1`, [B]), /permission denied|row-level/, 'Freigabe nur selbst');
  await as(B, `select public.set_share_all(false)`);
  assert.equal((await as(A, `select * from user_data where user_id = $1`, [B])).length, 0, 'zurückgenommen');
  // Ändern erlauben (zweite Stufe): nur wenn B es einschaltet, nur in eine Richtung, jederzeit zurücknehmbar
  await as(B, `insert into public.summaries (user_id, months) values ($1, '{}')`, [B]);
  await as(B, `select public.set_share('edit')`);
  assert.equal((await as(A, `update user_data set data = 'VON-A' where user_id = $1 returning 1`, [B])).length, 1, 'mit Erlaubnis änderbar');
  assert.equal((await as(A, `update public.summaries set months = '{"x":1}' where user_id = $1 returning 1`, [B])).length, 1, 'Summen auch');
  await as(A, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${B}/von-a.jpg`]);
  assert.equal((await as(A, `delete from storage.objects where name = $1 returning 1`, [`${B}/von-a.jpg`])).length, 1, 'Belege hochladen/löschen');
  assert.equal((await as(A, `delete from user_data where user_id = $1 returning 1`, [B])).length, 0, 'ganze Daten löschen nie');
  assert.equal((await as(B, `update user_data set data = 'X' where user_id = $1 returning 1`, [A])).length, 0, 'gilt nur in eine Richtung');
  assert.equal((await as(E, `update user_data set data = 'X' where user_id = $1 returning 1`, [B])).length, 0, 'andere Haushalte nie');
  await assert.rejects(as(E, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${B}/fremd.jpg`]), /row-level/);
  await as(B, `select public.set_share('view')`);
  assert.equal((await as(A, `update user_data set data = 'X' where user_id = $1 returning 1`, [B])).length, 0, 'nur ansehen: nicht mehr änderbar');
  assert.equal((await as(A, `select data from user_data where user_id = $1`, [B]))[0].data, 'VON-A', 'aber lesbar');
  await assert.rejects(as(A, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${B}/x.jpg`]), /row-level/);
  await as(B, `select public.set_share('edit')`);
  await as(B, `select public.set_share_all(false)`);
  const lvl = (await pg.query('select share_all, share_edit from public.members where user_id = $1', [B])).rows[0];
  assert.deepEqual([lvl.share_all, lvl.share_edit], [false, false], 'alte Abschaltung nimmt auch Ändern zurück');
  assert.equal((await as(A, `update user_data set data = 'X' where user_id = $1 returning 1`, [B])).length, 0);
  // Gemeinsame Einträge: Haushalts-Datenbank für alle im Haushalt, nicht für Fremde
  await as(A, `insert into public.household_data (household_id, data) values ($1, 'HH')`, [hhA]);
  assert.equal((await as(B, `update public.household_data set data = 'HH-B', version = 2 where household_id = $1 returning 1`, [hhA])).length, 1, 'Partner darf ändern');
  assert.equal((await as(E, `select * from public.household_data where household_id = $1`, [hhA])).length, 0, 'Fremde sehen nichts');
  assert.equal((await as(E, `update public.household_data set data = 'X' where household_id = $1 returning 1`, [hhA])).length, 0);
  await assert.rejects(as(E, `insert into public.household_data (household_id, data) values ($1, 'X')`, [hhA]), /row-level|duplicate/);
  assert.equal((await as(A, `delete from public.household_data where household_id = $1 returning 1`, [hhA]).catch(() => [])).length, 0, 'löschen nicht erlaubt');
  // Belege gemeinsamer Einträge
  await as(B, `insert into storage.objects (bucket_id, name) values ('belege', $1)`, [`${B}/gemeinsam.jpg`]);
  assert.equal((await as(A, `select 1 from storage.objects where name = $1`, [`${B}/gemeinsam.jpg`])).length, 0, 'vor dem Teilen privat');
  await assert.rejects(as(A, `insert into public.shared_files (path) values ($1)`, [`${B}/gemeinsam.jpg`]), /row-level/, 'nur eigene Dateien teilen');
  await as(B, `insert into public.shared_files (path) values ($1)`, [`${B}/gemeinsam.jpg`]);
  assert.equal((await as(A, `select 1 from storage.objects where name = $1`, [`${B}/gemeinsam.jpg`])).length, 1, 'geteilt: sichtbar');
  assert.equal((await as(E, `select 1 from storage.objects where name = $1`, [`${B}/gemeinsam.jpg`])).length, 0, 'Fremde nicht');
  assert.equal((await as(A, `delete from storage.objects where name = $1 returning 1`, [`${B}/gemeinsam.jpg`])).length, 1, 'mit dem Eintrag löschbar');
  // Verlauf: lesbar im Haushalt, nur unter eigenem Namen schreiben, nicht änderbar
  await as(B, `insert into public.activity (item, text) values ('debt:1', 'hat 200,00 € bezahlt')`);
  await assert.rejects(as(B, `insert into public.activity (user_id, text) values ($1, 'gefälscht')`, [A]), /row-level/, 'nicht im Namen anderer');
  assert.equal((await as(A, `select text from public.activity`)).map((r) => r.text).join(), 'hat 200,00 € bezahlt');
  assert.equal((await as(E, `select 1 from public.activity`)).length, 0, 'Fremde sehen den Verlauf nicht');
  await assert.rejects(as(B, `update public.activity set text = 'anders'`), /permission denied/, 'Verlauf bleibt dokumentiert');
  await assert.rejects(as(B, `delete from public.activity`), /permission denied/);
  await as(A, `select public.mark_activity_seen()`);
  // 🧾 Belege-Archiv: nur hinzufügen und ansehen – nie ändern oder löschen (auch nicht der Besitzer)
  const H = 'a'.repeat(64);
  await as(B, `insert into storage.objects (bucket_id, name) values ('archiv', $1)`, [`${B}/2026/bon1.jpg`]);
  const rid = (await as(B, `insert into public.archive_receipts (doc_date, supplier, amount, file_path, file_type, file_size, sha256, archived_at, user_id)
    values ('2026-11-20', 'Metro', 45.90, $1, 'image/jpeg', 1234, $2, '2001-01-01', $3) returning id, archived_at, user_id`, [`${B}/2026/bon1.jpg`, H, A]))[0];
  assert.equal(rid.user_id, B, 'Person setzt der Server');
  assert.ok(new Date(rid.archived_at).getFullYear() >= 2025, 'Zeitpunkt setzt der Server, nicht das Handy');
  await assert.rejects(as(B, `insert into public.archive_receipts (doc_date, file_path, file_type, file_size, sha256) values ('2026-11-20', $1, 'image/jpeg', 1, $2)`, [`${A}/fremd.jpg`, H]), /eigenen Ordner/);
  await assert.rejects(as(B, `insert into public.archive_receipts (doc_date, file_path, file_type, file_size, sha256) values ('2026-11-20', $1, 'image/jpeg', 1, 'kein-hash')`, [`${B}/x.jpg`]), /sha256_check/);
  await assert.rejects(as(B, `update public.archive_receipts set amount = 1 where id = $1`, [rid.id]), /permission denied/, 'nicht änderbar');
  await assert.rejects(as(B, `delete from public.archive_receipts where id = $1`, [rid.id]), /permission denied/, 'nicht löschbar');
  assert.equal((await as(A, `select 1 from public.archive_receipts where id = $1`, [rid.id])).length, 0, 'privat – auch nicht für den Partner');
  assert.equal((await as(B, `delete from storage.objects where name = $1 returning 1`, [`${B}/2026/bon1.jpg`])).length, 0, 'Datei nicht löschbar');
  assert.equal((await as(A, `select 1 from storage.objects where name = $1`, [`${B}/2026/bon1.jpg`])).length, 0, 'Datei privat');
  assert.equal((await as(B, `select 1 from storage.objects where name = $1`, [`${B}/2026/bon1.jpg`])).length, 1);
  await assert.rejects(as(B, `insert into storage.objects (bucket_id, name) values ('archiv', $1)`, [`${A}/x.jpg`]), /row-level/);
  // Korrektur / Storno nur mit Begründung, nur am eigenen Beleg, selbst wieder unveränderbar
  await as(B, `insert into public.archive_events (receipt_id, kind, changes, reason) values ($1, 'korrektur', '{"amount":[45.9,49.9]}', 'Betrag falsch abgelesen')`, [rid.id]);
  await assert.rejects(as(B, `insert into public.archive_events (receipt_id, kind, reason) values ($1, 'storno', '  ')`, [rid.id]), /reason_check/);
  await assert.rejects(as(A, `insert into public.archive_events (receipt_id, kind, reason) values ($1, 'storno', 'fremder Beleg')`, [rid.id]), /row-level/);
  await assert.rejects(as(B, `update public.archive_events set reason = 'anders'`), /permission denied/);
  await assert.rejects(as(B, `delete from public.archive_events`), /permission denied/);
  assert.equal((await as(B, `select kind from public.archive_events where receipt_id = $1`, [rid.id])).length, 1);
  // Löschen eines Topfs entfernt seine Ausgaben
  await as(A, `delete from public.pots where id = $1`, [pot]);
  assert.equal((await pg.query('select count(*)::int n from public.pot_entries')).rows[0].n, 0);
  console.log('Alle RLS-Prüfungen bestanden.');
})().catch((e) => { console.error(e); process.exit(1); });
