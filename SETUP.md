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
| OCR / Video / PDF | `tesseract`, `ffmpeg`, `poppler-utils` | optional |
| LLM-Aktionen (Umformulieren, KI-Rename) | OpenAI-kompatibler LLM-Endpunkt | optional |

Fehlt ein optionales Tool, ist nur das jeweilige Feature inaktiv — der Rest läuft.

## 2. Installation

```bash
git clone <repo> orkommander && cd orkommander
python3 -m venv ~/.venvs/orko-web
~/.venvs/orko-web/bin/pip install fastapi uvicorn pillow python-multipart
cp .env.example .env        # Pfade/Keys eintragen (siehe §4)
~/.venvs/orko-web/bin/python server.py    # Dev-Start auf 127.0.0.1:7860
```

Produktiv als systemd-Service (`deploy/`-Vorlagen anpassen):
```ini
# /etc/systemd/system/orko-web.service
[Service]
User=<user>
WorkingDirectory=/pfad/zu/orkommander
ExecStart=/home/<user>/.venvs/orko-web/bin/python server.py
Environment=ORKO_WEB_PORT=7860
Restart=always
[Install]
WantedBy=multi-user.target
```
```bash
sudo systemctl enable --now orko-web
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
# Passwort-Auth (optional, s. §5):
# ORKO_USERS=name:pbkdf2hash,...
# Mission-Control / tmux-Agent-Spawn (optional, RCE — nur vertrautes Netz):
# ENABLE_TMUX_SPAWN=true
```

## 5. Passwort-Auth (optional)

Standard: **kein Login** (für vertrautes Heimnetz). Für 1–10 User mit Login:
```bash
~/.venvs/orko-web/bin/python server.py --add-user alice   # fragt Passwort, gibt Hash
# Hash in .env an ORKO_USERS anhängen (kommagetrennt): ORKO_USERS=alice:pbkdf2$...
sudo systemctl restart orko-web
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
# deploy/orko-web.service.d__gvfs.conf nach /etc/systemd/system/orko-web.service.d/gvfs.conf kopieren
#   (setzt DBUS_SESSION_BUS_ADDRESS + XDG_RUNTIME_DIR auf die UID des Service-Users)
sudo systemctl daemon-reload && sudo systemctl restart orko-web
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

- **Secret-Block:** `.env*`, Keys (`.pem/.key/...`), `secret/password/token/id_rsa`-Namen, `.git/.ssh/.aws/...`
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
