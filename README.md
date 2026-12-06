# Haushaltsbuch Kantarci

Eine kleine Web-App für zwei (oder mehr) Personen in einem Haushalt:

- **Startseite mit Kacheln** – keine Reiter: oben „Für mich verfügbar“ mit Einkommen / Fixkosten / Variabel und
  Aufteilungs-Balken, dann „⏳ Steht noch an“ (fällige Fixkosten, offene Raten, Geschenke, Zekât) und „✅ Schon bezahlt“,
  darunter große Kacheln (Einnahmen & Kosten,
  Gemeinsame Budgets, Schulden & Forderungen, Geburtstage & Geschenke, Vermögen, Zekât, Auswertung, Haushalt) mit der
  wichtigsten Zahl. Antippen öffnet den Bereich, „← Start“ führt zurück. Darunter „Mein Monat im Detail“.
- **🧾 Belege-Archiv** (z. B. für einen Laden) – Bons/Rechnungen im Original, danach gesperrt (die Datenbank erlaubt nur
  Hinzufügen), SHA-256-Fingerabdruck + Server-Zeitstempel, Korrektur/Storno nur mit Begründung, PDF-Export für den
  Steuerberater und Vorlage für die Verfahrensdokumentation. **Keine geprüfte GoBD-Software, kein besonderer Datenschutz,
  keine Haftung** – Details und Hinweise in [docs/BELEGARCHIV.md](docs/BELEGARCHIV.md).
- **Geschenke mit Teilzahlungen** – „kostet insgesamt“ + „＋ Zahlung“ (bezahlt / offen; jede Zahlung optional als Ausgabe
  „Geschenke“ gebucht). Schulden und Forderungen stehen auf einer Seite.
- **Datenbank-Updates automatisch** – GitHub-Ablauf „Datenbank aktualisieren“ führt `supabase/setup.sql` nach Updates
  selbst aus, sobald das Geheimnis `SUPABASE_DB_URL` hinterlegt ist (docs/CLOUD.md, Schritt 9).
- **Eigene Konten** – jede Person meldet sich mit eigener E-Mail und eigenem Passwort an.
- **Haushalt verbinden** – die erste Person legt den Haushalt an, die zweite tritt mit dem **Einladungscode** (oder dem Einladungslink aus „Haushalt → Kopieren“) bei.
- **Einkommen** (Gehalt, Kindergeld …) – monatlich, vierteljährlich, halbjährlich oder jährlich.
- **Bedienung** – oben eine Leiste mit allen Bereichen nebeneinander (am Handy wischbar): Übersicht · Kosten ·
  Auswertung · Schulden · Forderungen · Vermögen & Gold · Zekât · Geburtstage · Haushalt. Unter **Kosten** schaltet
  man zwischen **Einkommen | Fixkosten | Variabel** um.
- **Gemeinsame Budgets** (Cloud-Modus, unter „Kosten → Fixkosten“) – Töpfe für den ganzen Haushalt mit Monatsbudget, z. B.
  ⛽ Tanken 200 €, 🛒 Einkaufen 150 €, 🎉 Lifestyle 50 €. Beide tragen ein und sehen denselben Stand (wer, wann, wie viel,
  Kassenbon). Gescannte Bons werden anhand der Kategorie automatisch der passenden Kasse zugeordnet („Bezahlt aus“).
  Plus wie Minus werden in den nächsten Monat übertragen (pro Budget abschaltbar), bei Minus mit Hinweis; „✏️ Korrigieren“
  ändert den Stand mit Pflicht-Grund, Betragsänderungen speichern einen Grund im Verlauf. Die Auswertung
  „📊 Reichen eure Budgets?“ (letzte 6 Monate, auch für eigene Budgets) schlägt Anpassungen vor. Ausgaben werden dem
  Budget zugeordnet, dessen **Stichwörter** oder **Name** im Text stehen („Auto wieder fit gemacht“ → „Auto“), sonst über
  die Kategorie. Die App **lernt** aus bestätigten Zuordnungen („Mayonnaise“ einmal → „Ladenausgabe“, danach automatisch);
  jeder Topf zeigt, wer ihn angelegt hat.
- **Kategorie aus Text** – „Auto heile machen“ → Auto & Verschleiß (Wort-Erkennung auf dem Gerät, `public/receipt.js`).
- **🎤 Sprachassistent** – ＋ → „🎤 Einfach sagen“: „120 € bei Tanken“, „Füge bei Sparen 200 ein“, „Gestern 45,90 bei Rewe
  und 20 € Döner“, „Lege ein Budget Urlaub mit 300 € an“, „Wie viel ist noch bei Tanken?“. Gesprochen wird über das 🎤 der
  iPhone-Tastatur (oder „Jetzt sprechen“, wo der Browser Spracherkennung hat). Der Satz wird **auf dem Gerät** verstanden
  (`parseCommand` in `public/receipt.js`, keine KI-Cloud, kostenlos); vor dem Speichern zeigt die App, was sie verstanden hat
  und wohin es geht (Budget oder eigene Kategorie) – man bestätigt oder ändert. Bestätigte Zuordnungen werden gelernt.
- **👥 Gemeinsam – bei jeder Sache** – in jedem Formular (Einkommen, Fixkosten/Budgets, Ausgaben, Schulden & Forderungen,
  Geburtstage, Zekât, Vermögen) gibt es den Schalter „👥 Gemeinsam“. Gemeinsame Einträge liegen in der Haushalts-Datenbank
  (`household_data`), alle im Haushalt sehen sie und dürfen ändern – ändert die eine Person etwas, ändert es sich bei allen.
  Jeder gemeinsame Eintrag **zählt bei einer Person** (der, die ihn gemeinsam gemacht hat); die anderen sehen „👥 zählt bei …“.
  **Jede Änderung braucht eine Begründung** (sonst wird nicht gespeichert) und landet mit Name, Uhrzeit, „vorher → nachher“
  im Verlauf. Haken wieder raus (nur die Person, bei der er zählt) = wieder privat. Technisch bekommen gemeinsame Einträge
  Nummern ab 1.000.000; `public/cloud.js` leitet sie in die Haushalts-Datenbank um und rechnet die eigenen Monatswerte
  aus „eigene Daten + gemeinsame, die bei mir zählen“. Belege bleiben im Ordner der Person, der Haushalt darf sie sehen (`shared_files`).
- **🔔 Neuigkeiten & Verlauf** – wer hat wann was gemacht: gemeinsame Budgets, gemeinsame Schulden und Änderungen bei
  anderen werden dauerhaft in `activity` gespeichert (nicht änderbar). Die Glocke oben zeigt neue Einträge der anderen
  (am iPhone auch als Zahl am App-Symbol), ⓘ am Eintrag zeigt nur dessen Verlauf.
- **Freigabe in drei Stufen** – unter ⚙ entscheidet jede Person selbst über ihre Einträge und Belege: 🔒 privat,
  👀 nur ansehen oder ✏️ ansehen und ändern. Oben unter dem Namen umschalten; beim Bearbeiten zeigt ein blauer Hinweis,
  wessen Daten man gerade ändert. Zurücknehmen gilt sofort (die Datenbank prüft die Erlaubnis selbst, `share_edit`).
- **Kassenbon, Screenshot oder PDF-Rechnung scannen** – ＋ → „📷 Kassenbon fotografieren“ oder „🖼️ Screenshot /
  Rechnung (PDF)“ (auch im Ausgabe-Formular). PDFs werden direkt als Text gelesen (pdf.js), Fotos per Texterkennung. Die App liest
  **Betrag, Geschäft, Datum** und schlägt die **Kategorie** vor; das Foto hängt als Beleg dran. Man prüft die farbig
  markierten Felder und speichert. Die Texterkennung läuft komplett auf dem Handy (kostenlos, ohne weiteres Konto).
- **Schnell eintragen und austragen** – das runde **＋** unten rechts öffnet auf jeder Seite ein Menü (Ausgabe,
  Einnahme, Fixkosten, Einkommen, Schuld, Forderung, Vermögen, Geburtstag). Das **−** an jedem Eintrag löscht ihn –
  immer erst nach einer Rückfrage.
- **Fixkosten** – einmal eintragen, zählen automatisch, bis man sie ändert: monatliche jeden Monat; vierteljährliche,
  halbjährliche und jährliche wahlweise mit vollem Betrag im Monat der Fälligkeit (mit Datum) oder auf die Monate verteilt
  (Hausabtrag, Versicherungen, Abos …). Mit **„Läuft bis“** (z. B. 06/2027) hören Fixkosten, Budgets und Einkommen
  nach diesem Monat automatisch auf. Bei gemeinsamen Kosten (z. B. Hausabtrag halbe-halbe) gibt man den Gesamtbetrag
  und seinen **Anteil in %** an.
- **Budgets** – Obergrenzen für variable Ausgaben (z. B. Einkaufen 450 €). Ausgaben derselben Kategorie werden damit
  verrechnet: unter Budget = gespart, darüber = kostet extra.
- **Variable Ausgaben** (Kosten → Variabel) – selbst eintragen mit Betrag, **Händler/Plattform** (PayPal, Vinted, eBay,
  Amazon, Lidl …, mit Vorschlägen und automatischer Kategorie), Datum und Notiz. Dazu Einnahmen/Erstattungen
  (z. B. Vinted-Verkauf, Rücksendung).
- **Auswertung & Sparpotenzial** – pro Monat: Ausgaben nach Händler, Budget vs. Ausgaben, Verlauf der letzten
  6 Monate, größte Ausgaben, Vergleich mit dem Durchschnitt, Kleinkäufe, Sparquote und konkrete Spartipps.
- **Listen** (jeweils eigener Bereich in der Leiste oben):
  - **Schulden** – was ich noch zurückzahlen muss (Kredite, Ratenkäufe, geliehenes Geld): Gesamtbetrag,
    monatliche Rate, Fälligkeit. Mit „± Eintragen“ erfasst man Teilzahlungen (Betrag wird kleiner) oder
    weiteres geliehenes Geld (Betrag wird größer). Offener Betrag, Verlauf und Restlaufzeit werden automatisch berechnet.
    Mit **„🔁 Rate jeden Monat automatisch abziehen“** wird die Rate ab einem Datum jeden Monat abgezogen (bei Schulden
    als Fixkosten, bei Forderungen als Einnahme) – bis zum „bis“-Datum oder bis alles bezahlt ist; **„Rate ausrechnen“**
    verteilt den Betrag bis zum Datum. Zahlungen gehen auch schnell über **＋ → „Zahlung zu Schuld / Forderung“**.
  - **Forderungen** – was ich zurückbekomme: wer, wie viel, was schon zurückgezahlt wurde – ebenfalls mit
    Teil-Rückzahlungen und „noch mehr verliehen“.
  - **Geburtstage & Geschenke** – sortiert nach dem nächsten Geburtstag, mit Alter, Geschenkidee, Budget,
    Preis und Status (Idee → gekauft → verschenkt), frühere Geschenke bleiben als Verlauf erhalten.
  - **Vermögen** – nur zur Übersicht (wird nirgends abgezogen): Bargeld, Konten, Gold und Silber in Gramm mit
    Feinheit (Wert über den eingetragenen Grammpreis), Aktien/ETF, Krypto, Immobilie, Auto, Sonstiges. Zu- und Abgänge
    oder neuer Stand mit Verlauf, Belege möglich. Pro Posten einstellbar, ob er für die Zekât zählt; ein Knopf übernimmt
    alles samt Nisab (85 g Gold) in den Zekât-Rechner.
  - **Zekât** – pro Jahr: wie viel zu geben ist (mit Rechner: 2,5 % vom Vermögen, Nisab-Grenze), was schon gegeben
    wurde und was noch offen ist. Jede Zahlung mit Datum, Empfänger, Notiz und optionalem **Beleg** (Foto oder PDF).
    Fitre und Sadaka werden mit dokumentiert. Archiv über alle Jahre und **Nachweis zum Drucken / als PDF**.
  - Zahlungen und gekaufte Geschenke lassen sich per Häkchen direkt als Ausgabe/Einnahme im Monat buchen.
- **Belege fotografieren** – an jede Ausgabe, jede Schuld/Forderung, jede einzelne Zahlung darin und jede
  Zekât-Zahlung lassen sich beliebig viele Fotos oder PDFs hängen („📷 Foto aufnehmen“ öffnet am Handy direkt die
  Kamera, „🖼️ Galerie / PDF“ erlaubt mehrere auf einmal). Fotos werden automatisch verkleinert; ein 📎 in den Listen
  zeigt, wo Belege dranhängen. Belege sieht nur das eigene Konto.
- **Übersicht** – am Ende eine Tabelle **Fixkosten und variable Kosten** pro Kategorie mit Summen; dazu Einkommen − Fixkosten − Mehrverbrauch + Wenigerverbrauch = **„Für mich verfügbar“**, mit Aufteilung nach Kategorie.
- **Haushaltsübersicht** – was jede Person und ihr gemeinsam noch übrig habt (die Details der anderen Person bleiben privat, nur Summen sind sichtbar).
- CSV-Export (für Excel), Passwort ändern (⚙ oben rechts), Hell-/Dunkelmodus, auf dem Handy als App installierbar („Zum Home-Bildschirm“).

## Kostenlos in der Cloud betreiben (empfohlen)

Ohne eigenen Rechner und ohne Kosten: Konten, Daten und Belegfotos liegen bei **Supabase** (kostenloser Tarif,
Serverstandort Frankfurt wählbar), die App selbst wird als Webseite kostenlos bei **Netlify** veröffentlicht.
Ihr öffnet sie dann einfach am Handy unter z. B. `https://haushalt-kantarci.netlify.app`.

Schritt-für-Schritt-Anleitung (ca. 20 Minuten, ohne Programmieren): **[docs/CLOUD.md](docs/CLOUD.md)**

Kurz: Supabase-Projekt anlegen → [`supabase/setup.sql`](supabase/setup.sql) im SQL Editor ausführen →
Project URL und Publishable key in [`public/config.js`](public/config.js) eintragen → Repository bei Netlify importieren.

## Auf einem eigenen Rechner starten

Alternativ läuft die App mit einem kleinen eigenen Server (dann bleibt `public/config.js` leer).
Voraussetzung: **Node.js 22.13 oder neuer** (keine weiteren Pakete nötig).

```bash
npm start
```

Dann im Browser <http://localhost:3000> öffnen. Die Daten liegen in `data/haushalt.db` (SQLite), hochgeladene
Belege in `data/belege/` – den ganzen Ordner `data/` regelmäßig sichern.

Einstellungen über Umgebungsvariablen:

| Variable        | Standard  | Bedeutung                                              |
|-----------------|-----------|--------------------------------------------------------|
| `PORT`          | `3000`    | Port des Servers                                       |
| `DATA_DIR`      | `./data`  | Ordner für die Datenbank                               |
| `SECURE_COOKIE` | –         | auf `1` setzen, wenn die App über HTTPS erreichbar ist |

## Auf dem Raspberry Pi installieren

Schritt-für-Schritt-Anleitung (mit automatischem Start, täglicher Sicherung und Zugriff von unterwegs):
**[docs/RASPBERRY-PI.md](docs/RASPBERRY-PI.md)**

Kurzfassung auf dem Pi:

```bash
git clone https://github.com/fatiih46/Buchhaltung-Kantarci.git
cd Buchhaltung-Kantarci
bash deploy/install-raspberry.sh
```

Sicherung von Hand: `npm run backup` (landet in `data/backups/`).

## Damit ihr beide vom Handy zugreifen könnt

Die App muss auf einem Rechner laufen, den beide Handys erreichen:

- **Zu Hause** (z. B. Raspberry Pi oder NAS): `npm start` bzw. Docker, dann im WLAN über `http://<IP-des-Geräts>:3000` öffnen.
- **Im Internet**: z. B. auf einem kleinen Server/VPS oder einem Hoster wie Render oder Fly.io mit Docker.
  Dann unbedingt **HTTPS** verwenden (z. B. über Caddy oder den Hoster) und `SECURE_COOKIE=1` setzen.

Mit Docker:

```bash
docker build -t haushaltsbuch .
docker run -d -p 3000:3000 -v haushalt-daten:/data --name haushaltsbuch haushaltsbuch
```

## Aufbau

- `public/` – die App (HTML, CSS, JavaScript). `public/core.js` enthält die gesamte Rechenlogik und wird vom
  Server **und** im Cloud-Modus direkt im Browser verwendet.
- `public/cloud.js` – Cloud-Modus: Anmeldung, Speicherung und Belege über Supabase.
- `server.js` – eigener Server (Anmeldung, Belege, Auslieferung der App) für den Betrieb ohne Supabase.
- `supabase/setup.sql` – Tabellen und Zugriffsregeln für Supabase.
- `public/version.json` – aktuelle Version und „Neu in dieser Version“. Bei jedem Update die Version dort **und** in
  `<meta name="app-version">` in `public/index.html` erhöhen: Dann zeigt die App allen „Neue Version verfügbar“
  (beim Öffnen und beim Zurückkehren in die App) und danach einmal die Neuerungen. `npm test` prüft, dass beide passen.

## Tests

```bash
npm test             # Server und Rechenlogik
npm run test:cloud   # Cloud-Modus: Supabase-Regeln und App im Browser (siehe test/cloud/README.md)
```
