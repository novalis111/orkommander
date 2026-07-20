# orkommander

[![CI](https://github.com/novalis111/orkommander/actions/workflows/ci.yml/badge.svg)](https://github.com/novalis111/orkommander/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)
[![Python 3.11+](https://img.shields.io/badge/python-3.11%2B-blue.svg)](https://www.python.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-ready-009688.svg?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com)

**Ein Datei-Manager, der zum lokalen KI-Cockpit wird.** Two-Pane-Oberfläche im
Norton/Total-Commander-Stil (Cyber-Grimoire-Look) — aber unter der Haube orchestriert
sie über 60 lokale Linux-Werkzeuge und KI-Aktionen per Rechtsklick. Datei finden →
Rechtsklick → das passende Werkzeug läuft. Selbst gehostet, ohne Cloud-Zwang.

> **The power of Linux at your fingertips, paired with AI.**

## Was es kann

- **Two-Pane-Commander**: Tabs pro Pane (Dateien · Markdown-Editor · KI-Chat · **Foto-Cockpit**), Maus + Tastatur
  (Total-Commander-Defaults: F3–F8, Tab, Strg+T/W) + Touch.
- **Foto-Cockpit** (Bild öffnen → eigener Tab): 1:1-Pixel-Viewer (Zoom/Pan/Fit), EXIF-Overlay,
  RGB-Histogramm, Pixel-Lupe, Sterne-Rating + Pick/Reject (als XMP/Sidecar, Lightroom-kompatibel),
  KI-Vision-Tags & Caption, **semantische Foto-Suche** („Strand bei Sonnenuntergang") und
  **Geo-Weltkarte** (offline-Vektor, optional OSM-Tiles) — alles Tastatur-First.
- **60+ Werkzeuge per Rechtsklick** — dateityp-erkannt:
  - **Bild**: KI-Generierung/Edit/Upscale/Inpaint/Outpaint (FLUX) · WebP/HEIC/SVG/Format · Metadaten
  - **PDF**: OCR-durchsuchbar · Text · komprimieren · Seiten · drehen · → Bilder
  - **Medien**: transkribieren (Whisper) · Video → GIF/MP4/Frames · HandBrake · Audio umwandeln
  - **Daten**: Prüfsumme · verschlüsseln (AES-256) · JSON formatieren · Hex · Encoding → UTF-8 · Code → HTML
  - **Verwalten**: ZIP/TAR · entpacken · Duplikate · Ordnerbaum · Größen-Report · Git-Status
- **KI-Killer-Features**: Orko-Pipeline (Natursprache → Tool-Kette), Ordner-Steckbrief
  (Magic-Bytes + KI-Analyse), QR-Bridge (Datei → Handy ohne Cloud), KI-Chat-Sessions im Ordner (tmux).
- **Anbinden**: Cloud (rclone: GDrive/Dropbox/S3/…), USB, SMB, sowie externe SaaS als virtueller Dateibaum.
- **Optional**: Datei-Vorschauen (PDF/Video-Thumbnails, gecacht) — abschaltbar.

## Schnellstart

```bash
# Repo klonen & venv anlegen
git clone https://github.com/novalis111/orkommander.git
cd orkommander
python3 -m venv ~/.venvs/orkommander
source ~/.venvs/orkommander/bin/activate

# Installation im Editable-Modus mit Abhängigkeiten
pip install --upgrade pip
pip install -e .

# Konfiguration anlegen & Dev-Server starten
cp .env.example .env        # Pfade/LLM-Endpunkt eintragen
python server.py            # http://127.0.0.1:7860/
```

Oder alternativ per Makefile:
```bash
make run                    # Startet server.py im venv auf Port 7860
```

Hinter einem Reverse-Proxy (Caddy/nginx) erreichbar; optionaler Pfad-Präfix `/orko/`.
**Vollständige Einrichtung, Tool-Liste, Mounts, Sicherheit:** siehe [`SETUP.md`](SETUP.md).

## Prinzip

orkommander mountet/rendert nie selbst — es ruft die passenden Linux-CLI-Werkzeuge auf.
Das hält es schlank, sicher und erweiterbar.

### Plugins (`tools.d/`)

Ein Werkzeug ist eine **JSON-Datei** in `tools.d/` — kein Code-Deploy. Beim Start liest
orkommander alle `tools.d/*.json`, validiert sie und mischt sie zur Tool-Liste (eingebaute
Engine-Tools wie FLUX bleiben im Code). Platzhalter im `cmd`-Template werden
injection-sicher substituiert (`shlex.quote`).

Das Schema ist auf die **anspruchsvollsten Fälle** ausgelegt, damit später kein Umbau nötig ist:

- `requires` — Pre-Flight: fehlt das Binary, ist das Werkzeug ausgegraut + nennt das apt-Paket.
- `auth` — Secret/Token/Keyfile via `secret_ref` (Name in `.env`, **nie** der Wert im JSON);
  Keyfiles werden für die Job-Dauer als temporäre Datei mit `0600` materialisiert und danach gelöscht.
- `inputs.extra` — mehrere Eingabedateien (z. B. PDF-Merge, Maske + Bild).
- `env` — statische Umgebungsvariablen · `confirm` — Bestätigungs-Gate bei destruktiven Aktionen.

Ein kaputtes Plugin wird mit Grund übersprungen — der Rest lädt weiter.
Fehlt ein optionales Werkzeug, ist nur die jeweilige Aktion inaktiv.

## Sicherheit

- `.env`, Keys (`*.pem`/`*.key`), `secret`/`token`-Namen, `.git`/`SSH-Key` werden nie gelistet/ausgeliefert.
- Pfad-Containment gegen `../`-Ausbruch; Löschen geht in den Papierkorb (Strg+Z).
- Agenten-Chats (tmux-Spawn) sind ein RCE-Pfad → standardmäßig AUS (`ENABLE_TMUX_SPAWN`), hinter Auth.

## Mitwirken (Contributing)

Beiträge und Pull Requests sind willkommen! Für Details zur lokalen Einrichtung, den Enterprise-Grade Pre-Push-Gates (`make check`) und Coding-Richtlinien siehe [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Lizenz

Dieses Projekt ist unter der **GNU Affero General Public License v3.0 oder neuer (AGPL-3.0-or-later)** lizenziert.
Den vollständigen Lizenztext finden Sie in der Datei [`LICENSE`](LICENSE).
