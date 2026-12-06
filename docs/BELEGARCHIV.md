# 🧾 Belege-Archiv – Bons digital aufbewahren (z. B. für einen Laden)

> **⚠️ Wichtig – bitte zuerst lesen**
>
> - Das Belege-Archiv ist Teil einer **privat entwickelten App** und **keine geprüfte GoBD-Software**.
> - **Keine Gewähr**, dass das Finanzamt digital gespeicherte Belege anerkennt, dass sie vollständig erhalten bleiben
>   oder dass Aufbewahrungsfristen erfüllt sind. Die Verantwortung dafür liegt allein beim Nutzer.
> - **Keine Haftung** des Betreibers – soweit gesetzlich zulässig – für Datenverlust, Nichtanerkennung, Nachzahlungen,
>   Strafen oder sonstige Schäden (außer bei Vorsatz oder grober Fahrlässigkeit).
> - **Datenschutz – kein besonderer Schutz:** Die Belege liegen bei einem kostenlosen Cloud-Dienst (Supabase, Server in
>   Frankfurt), ohne Ende-zu-Ende-Verschlüsselung und ohne Vertrag zur Auftragsverarbeitung. Der Verwalter der Datenbank
>   hätte technisch Zugriff. **Keine Kundendaten** oder besonders schutzwürdigen Daten speichern.
> - **Vorher mit dem Steuerberater klären** und Papierbelege aufheben, bis er zugestimmt hat.
> - Der kostenlose Speicher ist begrenzt (1 GB) und der Dienst kann pausieren – **regelmäßig das PDF herunterladen und
>   selbst sichern**. Für ein Geschäft ist ein bezahlter Supabase-Tarif ratsam.

## Was die App macht

| Anforderung (GoBD, vereinfacht) | So setzt es die App um |
|---|---|
| Vollständig und lesbar | Datei wird **im Original** gespeichert (keine Verkleinerung); beim Erfassen muss „vollständig und gut lesbar“ bestätigt werden |
| Unveränderbar | Die Datenbank erlaubt für Archiv-Belege **nur Hinzufügen und Ansehen** – kein Ändern, kein Löschen (Tabellen `archive_receipts`, `archive_events`, Speicher-Bereich `archiv`) |
| Nachvollziehbar | Korrekturen und Stornos sind eigene Einträge mit **Pflicht-Begründung**; die Originalwerte bleiben erhalten |
| Echtheit | Pro Datei ein **SHA-256-Fingerabdruck**; „Echtheit prüfen“ lädt die Datei neu und vergleicht |
| Zeitgerecht / Reihenfolge | Zeitpunkt des Archivierens setzt der **Server**; laufende Nummer je Konto |
| Lesbar machen / Prüfung | **PDF-Export** je Monat, Quartal, Jahr oder alles: Liste mit Summen + jeder Beleg als eigene Seite mit Fingerabdruck |
| Verfahrensdokumentation | **Vorlage als PDF** in der App – ausfüllen und mit dem Steuerberater abstimmen |

Nicht abgedeckt: zertifizierte Archivierung, Langzeit-Speichergarantie, Zugriffsprotokoll des Anbieters, Kassenführung
(Kassensicherungsverordnung/TSE für die eigene Ladenkasse ist ein anderes Thema).

## So geht's

1. Eigenes Konto anlegen (am besten mit eigenem Haushalt, getrennt von privaten Daten).
2. Auf der Startseite die Kachel **„🧾 Belege-Archiv“** antippen und die Hinweise per Häkchen bestätigen.
3. **„📷 Bon fotografieren“** oder **„🖼️ Foto / PDF auswählen“** – Datum, Betrag und Lieferant werden erkannt, bitte prüfen.
4. „Vollständig und gut lesbar“ anhaken → **„🔒 Archivieren“**. Danach ist der Beleg gesperrt.
5. Fehler? Beleg antippen → **„✏️ Korrigieren“** oder **„🚫 Stornieren“**, jeweils mit Begründung.
6. Regelmäßig (z. B. monatlich) **„📄 PDF herunterladen“** und das PDF zusätzlich selbst sichern (z. B. in Dateien/iCloud
   oder per E-Mail an sich selbst) und an den Steuerberater geben.

Aufbewahrungsfrist: für Buchungsbelege in der Regel **8 Jahre** (seit 2025), für Bücher und Jahresabschlüsse 10 Jahre –
bitte mit dem Steuerberater prüfen.
