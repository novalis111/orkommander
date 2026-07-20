# orkommander — Einrichtung

orkommander ist ein selbst-gehosteter, KI-gestützter Datei-Manager (Two-Pane, Norton/Total-Commander-Stil)
für Linux. Er orchestriert lokale Linux-Tools (rclone, ffmpeg, poppler, tesseract, ComfyUI) und bietet
KI-Aktionen per Rechtsklick — Bild bearbeiten, OCR, transkribieren, nach Inhalt umbenennen.

**Prinzip:** orkommander mountet/rendert NIE selbst — es ruft die passenden Linux-CLI-Tools auf.
Das hält es schlank, sicher und DRY.

## 1. Voraussetzungen

| Zweck | Tool | Pflicht? |
|---|---|---|
| Backend | Python ≥ 3.11 + venv | ✅ |
| Thumbnails / Bild-Save | Pillow (`pip install pillow`) | ✅ |
| Reverse-Proxy (LAN/HTTPS) | Caddy (oder nginx) | empfohlen |
| Cloud-Mounts | `rclone` ≥ 1.70 + FUSE3 (`fusermount3`) | optional |
| USB-Mounts | `udisksctl` (udisks2) | optional |
| Netzwerk-Mounts (SMB) | `gio` (gvfs) + Linger (s.u.) | optional |
| Bild-Gen / Edit (FLUX) | ComfyUI auf `:8188` + FLUX-Modelle | optional |
| Audio/Video → Text | `ffmpeg` (+ lokal: faster-whisper · oder OVH-Proxy) | optional |
| Bild-OCR | `tesseract-ocr` + Sprachpakete (`tesseract-ocr-deu`) | optional |
| **PDF-Werkzeuge** | `poppler-utils` · `qpdf` · `ghostscript` · `ocrmypdf` · `img2pdf` | optional |
| Voice-Diktat | Mikrofon im Browser + LLM-Endpunkt (Whisper) | optional |
| Agenten-Chats (Mission Control) | `tmux` + `ENABLE_TMUX_SPAWN=true` + Auth | optional |
| LLM-Aktionen (Umformulieren, KI-Rename, Diktat-Veredelung) | OpenAI-kompatibler LLM-Endpunkt | optional |

Fehlt ein optionales Tool, ist nur das jeweilige Feature inaktiv — der Rest läuft.
Welches Tool fehlt, zeigt orkommander pro Aktion mit klarem Hinweis (kein stiller Fehler).

### Schnell-Install aller optionalen CLI-Tools (Debian/Ubuntu)
```bash
sudo apt-get install -y \
  poppler-utils qpdf ghostscript ocrmypdf img2pdf \
  tesseract-ocr tesseract-ocr-deu \
  ffmpeg rclone fuse3 udisks2 gvfs gvfs-backends tmux \
  zip p7zip-full libimage-exiftool-perl imagemagick pandoc \
  unar unrar rdfind trash-cli detox libheif-examples webp pngquant jpegoptim \
  librsvg2-bin mediainfo exiv2 handbrake-cli sox qrencode zbar-tools bat \
  b3sum colordiff tree
# gpg/openssl/diff/tar/du/split/sha256sum sind in jeder Debian/Ubuntu-Basis
# Cloud-Mounts: danach einmalig `rclone config` pro Dienst (s. §6)
# Bild-Generierung (FLUX) ist separat: ComfyUI auf :8188 (s. eigene ComfyUI-Doku)
```

**Tool ↔ Feature-Mapping** (welches Tool schaltet was frei):
| Tool | Schaltet frei (Rechtsklick-Aktionen) |
|---|---|
| `poppler-utils` | PDF → Bilder · PDF → Text · PDF-Info · PDF: Bilder extrahieren |
| `qpdf` | PDF-Seiten extrahieren · PDF drehen |
| `ghostscript` | PDF verkleinern (komprimieren) |
| `ocrmypdf` + `tesseract-ocr-*` | PDF durchsuchbar machen (OCR) |
| `img2pdf` | Bilder → PDF |
| `tesseract-ocr` | Text aus Bild (OCR) |
| `ffmpeg` | Video → GIF/MP4/Frames · Video schneiden |
| `rclone`/`fuse3` | Cloud-Mounts (GDrive/Dropbox/OneDrive/S3/…) |
| `udisks2` | USB-Mounts · `gvfs` | SMB/Netzwerk-Mounts |
| `tmux` | Agenten-Chats / Mission Control (gegated) |

## 2. Installation

```bash
git clone <repo> orkommander && cd orkommander
python3 -m venv ~/.venvs/orkommander
~/.venvs/orkommander/bin/pip install fastapi uvicorn pillow python-multipart
cp .env.example .env        # Pfade/Keys eintragen (siehe §4)
~/.venvs/orkommander/bin/python server.py    # Dev-Start auf 127.0.0.1:7860
```

Produktiv als systemd-Service (`deploy/`-Vorlagen anpassen):
```ini
# /etc/systemd/system/orkommander.service
[Service]
User=<user>
WorkingDirectory=/pfad/zu/orkommander
ExecStart=/home/<user>/.venvs/orkommander/bin/python server.py
Environment=ORKO_WEB_PORT=7860
Restart=always
[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl enable --now orkommander
```

## 3. Zugriff (Caddy-Proxy)
```
<host> {
  handle_path /orko/* { reverse_proxy 127.0.0.1:7860 }
}
```
Dann erreichbar unter `http(s)://<host>/orko/`.

## 4. Konfiguration (`.env`)

```bash
ORKO_DATA_DIR=/home/<user>/daten        # Standard-Heimat-Ordner (sonst ~/nextcloud/orkommander)
# LLM (optional, für Umformulieren/KI-Rename/Orko-fragen) — OpenAI-kompatibel:
ORKOPROX_URL=https://dein-llm-endpunkt
ORKOPROX_API_KEY=sk-...
ORKOPROX_MODEL=chat
# OneTimeSecret (optional, für "Per OneTimeSecret teilen"):
# OTS_BASE_URL=https://onetimesecret.com   # oder eigene self-hosted Instanz
# OTS_USER=...        # optional (Account-Auth; anonyme API geht ohne)
# OTS_API_KEY=...
# Passwort-Auth (optional, s. §5):
# ORKO_USERS=name:pbkdf2hash,...
# Mission-Control / tmux-Agent-Spawn (optional, RCE — nur vertrautes Netz):
# ENABLE_TMUX_SPAWN=true
# Foto-Cockpit (alle default AUS):
# ENABLE_OSM_TILES=true        # Geo-Karte mit OpenStreetMap-Kacheln (sonst offline-Vektor)
# ENABLE_PHOTO_GENERATIVE=true # generatives Inpaint/Outpaint (braucht Bild-Gen-Endpoint)
# ENABLE_FACE_CLUSTER=true     # Gesichts-Cluster — DSGVO Art. 9 (besondere Kategorie), Einwilligung nötig
```

## 5. Passwort-Auth (optional)

Standard: **kein Login** (für vertrautes Heimnetz). Für 1–10 User mit Login:
```bash
~/.venvs/orkommander/bin/python server.py --add-user alice   # fragt Passwort, gibt Hash
# Hash in .env an ORKO_USERS anhängen (kommagetrennt): ORKO_USERS=alice:pbkdf2$...
sudo systemctl restart orkommander
```
Dann ist alles außer `/login` + `/static` hinter dem Login (signiertes httponly-Cookie, 14 Tage).

## 6. Cloud / USB / Netzwerk einbinden (rclone & Co.)

orkommander mountet selbst nichts — es steuert die Linux-Tools. In der Sidebar: **📌 Mountpoints → ＋**.

**Cloud (rclone, 70+ Dienste inkl. GDrive/Dropbox/OneDrive/S3/Nextcloud/SFTP):**
```bash
rclone config        # einmalig pro Dienst einrichten
# S3/WebDAV/SFTP: nur Keys/URL — sofort fertig.
# GDrive/Dropbox/OneDrive: einmaliger Browser-OAuth, danach headless.
```
Konfigurierte Remotes erscheinen automatisch im Mount-Manager → Klick = einbinden, ⏏ = aushängen.
Gemountete Clouds sind danach ganz normale Ordner — alle orkommander-Features greifen darauf.

**USB:** angesteckte Wechseldatenträger erscheinen automatisch (via `udisksctl`/`lsblk`).

**SMB/Netzwerk (gio):** braucht einmalig den gvfs-Service-Fix:
```bash
sudo loginctl enable-linger <user>
# deploy/orkommander.service.d__gvfs.conf nach /etc/systemd/system/orkommander.service.d/gvfs.conf kopieren
#   (setzt DBUS_SESSION_BUS_ADDRESS + XDG_RUNTIME_DIR auf die UID des Service-Users)
sudo systemctl daemon-reload && sudo systemctl restart orkommander
```
Dann im Mount-Manager: `smb://host/share` + optional Credentials.

**iCloud:** rclone unterstützt es (`iclouddrive`), aber Apple verlangt interaktive 2FA + 30-Tage-Reauth →
nur per CLI einrichten, nicht zuverlässig headless. Hinweis im UI.

## 6b. SaaS / Provider einbinden (Leitivo & Co.)

Neben echten Mounts kann orkommander **externe Dienste als virtuellen Dateibaum** zeigen —
über ein generalistisches Provider-Plugin-System. Ein Provider ist ein API-Adapter (kein Mount):
er übersetzt z.B. ein CRM in `Kontakte/ · Aufgaben/ · Rechnungen/` und rendert jeden Eintrag
als `_details.md` / `notizen.md` / `verlauf.md`. Lesen, Anlegen, Löschen — direkt aus dem
Dateimanager. Die Provider sind **lizenzrechtlich entkoppelt**: orkommander spricht nur die
öffentliche API des Dienstes (Bearer-Key), importiert keinen fremden Code, und läuft ohne ihn.

**Leitivo (mitgeliefert):** Dein Leitivo-CRM als Dateibaum.
```bash
# in .env:
LV_BASE_URL=https://dein-hq.leitivo.com
LV_API_KEY=lv_dein_api_key      # API-Key in Leitivo unter Persönlich → API-Keys erzeugen
```
Nach Neustart erscheint im Mount-Manager unter **🔗 SaaS / Provider** der Eintrag „Leitivo" →
„öffnen". Der Funktionsumfang richtet sich nach den **Scopes des Keys** (fehlt ein Scope, zeigt
der Ordner „⚠ kein Zugriff" statt zu crashen). Schreibaktionen (neue Aufgabe, Löschen) brauchen
`write:*`-Scopes; Löschen einer Entität ist **unwiderruflich** (harter Confirm, kein Papierkorb).

**Eigenen Provider bauen (generalistisch):** Eine Klasse mit `async list(path)` (Pflicht) +
optional `read/mkdir/delete`, in `_register_providers()` registrieren, in `PROVIDER_CATALOG`
eintragen. Roots mit Präfix `prov_` werden automatisch an den Adapter dispatcht — Frontend,
Tree, Suche und Kontextmenüs funktionieren ohne weitere Änderung.

## 7. Sicherheit

- **Secret-Block:** `.env*`, Keys (`.pem/.key/...`), `secret/password/token/SSH-Key`-Namen, `.git/.ssh/.aws/...`
  werden NIE gelistet/ausgeliefert — auf JEDEM Mount (auch Cloud/USB).
- **Pfad-Containment:** jeder Zugriff wird gegen die Mount-Wurzeln geprüft (kein `../`-Ausbruch).
- **Papierkorb statt Hard-Delete:** Löschen geht in `.orko_web/trash/`, per Strg+Z wiederherstellbar.
- **Mission-Control (tmux-Agent-Spawn)** ist ein RCE-Pfad → standardmäßig AUS (`ENABLE_TMUX_SPAWN`),
  zusätzlich hinter Auth. Nur in vertrautem Netz aktivieren.

## 8. Tastatur (Power-User)

`?` Hilfe · `Strg+P` Befehls-Palette · `Strg+Shift+F` Suche (rekursiv, Inhalt) · `Strg+Shift+C` Panes vergleichen ·
`Strg+Z` rückgängig · `Strg+G` gehe-zu-Pfad · `Strg+D` Lesezeichen · `Strg++/-` Auswahl per Muster ·
`F2` umbenennen · `Shift+F2` Multi-Rename (Muster ODER KI nach Bildinhalt) · `Strg+Space` Ordnergröße ·
`F3` ansehen · `F5/F6` kopieren/verschieben · `Alt+←/→` Verlauf · `G` Werkzeug-Galerie · `T` Baum.

## 9. Packaging / Deployment (Backlog für GitHub-Release)

- **Docker** (geplant): ein Image mit allen CLI-Tools (poppler/qpdf/gs/ocrmypdf/img2pdf/tesseract/ffmpeg/rclone/tmux) + Python-venv. Dann startet orkommander mit `docker run` ohne manuelle Tool-Installation. ComfyUI/FLUX bleibt extern (GPU). Dockerfile + compose folgen vor dem OSS-Release.
- **Bis dahin:** Schnell-Install-Block (§1) + `git clone` + venv (§2).
