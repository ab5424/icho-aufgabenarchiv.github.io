# IChO Aufgabenarchiv – Web Viewer (Öffentliches Repo)

Dieses Verzeichnis ist ein reiner, build-freier Statik-Client (`HTML + CSS + JS`) für GitHub Pages.

## Nutzung
1. Statisch über **GitHub Pages** oder lokal via `python3 -m http.server 8000 --directory web` öffnen.
2. **Sofort testen:** Auf **Demo laden** klicken (lädt Beispielaufgaben direkt im Browser).
3. **Mit realen Daten:** Über **Datenbank öffnen (.sql / .sqlite)** entweder die Git-freundliche `archive.sql` oder eine `archive.sqlite` laden. In der Statusleiste wird die aktive Version (z. B. `v2023.05.0`) angezeigt.
4. **Optional (für PDF-Zuschnitte):** Über **PDF-Ordner verknüpfen** einen beliebigen lokalen Ordner (inkl. Unterordner) mit den heruntergeladenen PDFs auswählen. Alle PDFs bleiben lokal auf dem Rechner.
5. **Änderungen sichern (Git-Diffable):**
   - **Patch exportieren (.sql):** Erzeugt eine kleine `patch_vYYYY.RR.N.sql`-Datei nur mit den eigenen Änderungen und erhöht die Patch-Nummer `N` automatisch.
   - **DB exportieren (.sql):** Schreibt eine vollständige, deterministische `archive.sql` (strikte 1-Zeilen-`INSERT`s nach Primärschlüssel sortiert).
