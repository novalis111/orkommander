# orkommander

**Ein Datei-Manager, der zum lokalen KI-Cockpit wird.** Two-Pane-Oberfläche im
Norton/Total-Commander-Stil (Cyber-Grimoire-Look) — aber unter der Haube orchestriert
sie über 60 lokale Linux-Werkzeuge und KI-Aktionen per Rechtsklick. Datei finden →
Rechtsklick → das passende Werkzeug läuft. Selbst gehostet, ohne Cloud-Zwang.

> **The power of Linux at your fingertips, paired with AI.**

## Was es kann

- **Two-Pane-Commander**: Tabs pro Pane (Dateien · Markdown-Editor · KI-Chat), Maus + Tastatur
  (Total-Commander-Defaults: F3–F8, Tab, Strg+T/W) + Touch.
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
python3 -m venv ~/.venvs/orko-web
~/.venvs/orko-web/bin/pip install fastapi uvicorn pillow python-multipart
cp .env.example .env        # Pfade/LLM-Endpunkt eintragen
~/.venvs/orko-web/bin/python server.py    # http://127.0.0.1:7860/
```

Hinter einem Reverse-Proxy (Caddy/nginx) erreichbar; optionaler Pfad-Präfix `/orko/`.
**Vollständige Einrichtung, Tool-Liste, Mounts, Sicherheit:** siehe [`SETUP.md`](SETUP.md).

## Prinzip

orkommander mountet/rendert nie selbst — es ruft die passenden Linux-CLI-Werkzeuge auf.
Das hält es schlank, sicher und erweiterbar: ein neues Werkzeug ist ein Registry-Eintrag
mit `cmd`-Template (Platzhalter werden injection-sicher via `shlex.quote` substituiert).

Fehlt ein optionales Werkzeug, ist nur die jeweilige Aktion inaktiv — der Rest läuft.

## Sicherheit

- `.env`, Keys (`*.pem`/`*.key`), `secret`/`token`-Namen, `.git`/`.ssh` werden nie gelistet/ausgeliefert.
- Pfad-Containment gegen `../`-Ausbruch; Löschen geht in den Papierkorb (Strg+Z).
- Agenten-Chats (tmux-Spawn) sind ein RCE-Pfad → standardmäßig AUS (`ENABLE_TMUX_SPAWN`), hinter Auth.

## Lizenz

AGPL-3.0 (geplant).
