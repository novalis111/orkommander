# orkommander — lokale Werkbank auf orko-host (SSOT-Oberfläche)

**Der orkommander ist DIE EINE Oberfläche** (kein Kachel-Hub mehr daneben):
ein Two-Pane-Dateimanager (Norton-Commander-Stil, Cyber-Grimoire-Look), aus dem
ALLE Orko-Tools per Rechtsklick-Kontextmenü laufen. Datei finden → Rechtsklick →
passendes Tool. Bildgenerierung, Bearbeitung, Medien→Text, Datei-Ops — alles lokal,
kein Auth, nur LAN. Der schnelle Weg zu allem, was Leitivo nicht (gut) macht.

## orkommander — Bedienung
- **Two-Pane** + Tabs pro Pane + Wurzel-Umschalter (orko / inbox / outbox)
- **Rechtsklick** auf Datei = passende Tools (Bild→Kontext/Upscale/Inpaint/img2img/rembg/Face,
  Video/Audio→Transkript/Diarize, .md→PDF/Edit, alle→Download/Kopieren/Verschieben/Umbenennen/Löschen)
- **Bar-Aktionen** (kein Eingabebild nötig): 🎨 Bild erschaffen (txt2img), ✨ agy, 🧺 Korb, ⚙ Queue
- **Clipboard:** Strg+C/X/V · **F-Tasten:** F5 Copy, F6 Move, F7 Ordner, F8 Delete · **Leertaste:** markieren
- **Favoriten** (★, localStorage) · **In-Place-Edit:** Tool-Ergebnis landet neben der Quelldatei
- Secrets (.git/.secrets/.env/*-key.pem) sind versteckt + geblockt (auch in ~/orko)

Frontend: index.html (lädt Commander direkt) + app.css + app.js (Tool-Engines/Modals) + commander.js.

## URL
- `http://orko.example.lan/orko/`  (Fallback IPv4: `http://192.0.2.10/orko/`)
- orko-host ist fuer den Owner NICHT localhost → Remote-Zugriff ueber LAN.

## Architektur (KISS, erweiterbar)
```
Browser → Caddy (:80) → FastAPI (127.0.0.1:7860) → flux-CLI / agy / ComfyUI (:8188)
```
- **Frontend:** `static/index.html` — eine Datei, Design via frontend-design
  ("Wirken statt Verwalten"). Kacheln werden dynamisch aus `/api/tools` gerendert.
- **Backend:** `server.py` (FastAPI). Tool-Registry `TOOLS` = SSOT.
- **venv:** `~/.venvs/orko-web` · **Port:** 7860 · **Proxy:** `/etc/caddy/Caddyfile`
- **Service:** `systemd orko-web.service` (enabled).

## Bedienen / Betrieb
```bash
sudo systemctl restart orko-web      # nach Code-Aenderung
sudo systemctl status orko-web
journalctl -u orko-web -f            # Logs
sudo systemctl reload caddy          # nach Caddyfile-Aenderung
```

## Neue Kachel / Tool hinzufuegen (das ist der ganze Trick)
1. Eintrag in `TOOLS` (server.py) anlegen: `id`, `icon`, `title`, `subtitle`,
   `kind` (render/dump/basket/...), `fields[]`, `engine`.
2. Falls neue Engine: Job-Funktion (`_job_*`) + Dispatch in `_process`.
3. Falls neuer Feldtyp: Renderer-Zweig in `index.html` (`openTool`).
4. `sudo systemctl restart orko-web` — Kachel erscheint automatisch.

## Feldtypen (Frontend)
`text` · `textarea` · `number` · `range` · `file` (einzeln) · `multifile` (mehrere)

## Ablage-Konventionen
- Bild-/Render-Ergebnisse: `~/nextcloud/outbox/orko_web/<job_id>/`
- Notizen (Dump): `~/nextcloud/outbox/orko_web/_dumps/`
- Orko-Koerbe (Melanie → Orko): `~/nextcloud/inbox/orko_baskets/<ts>_<slug>/`
  mit Manifest `_orko_auftrag.md` (Auftrag + Notizen + Datei-Liste).

## API
| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/orko/api/tools` | Tool-Registry (Frontend rendert Kacheln) |
| GET | `/orko/api/health` | Engine-Status (comfyui/agy) |
| POST | `/orko/api/render` | Bild-Job starten → `{job_id}` |
| GET | `/orko/api/job/{id}` | Job-Status + Ergebnis-URLs |
| POST | `/orko/api/dump` | Text-Notiz ablegen |
| POST | `/orko/api/basket` | Multi-Upload + Auftrag → Inbox-Paket |
| GET | `/orko/files/{path}` | Ergebnis-Datei ausliefern |

## Fallen
- **ufw:** Port 80 nur fuer `192.168.1.0/24` frei. localhost-Test gruen ≠ LAN erreichbar.
- **Caddy:** HTTP-only erzwungen (`:80`-Site), sonst will Caddy TLS-Zertifikat (scheitert im LAN).
- **DNS:** `orko.example.lan` ggf. nur IPv6 — bei Windows-Problemen IPv4-IP nutzen.

## SUPIR-Setup (Foto-Restauration)
SUPIR braucht das Modell im checkpoints-Ordner (ComfyUI-SUPIR sucht dort):
```bash
ln -sfn ~/ComfyUI/models/supir/SUPIR-v0Q_fp16.safetensors \
        ~/ComfyUI/models/checkpoints/SUPIR-v0Q_fp16.safetensors
```
Verifiziert 2026-06-24: SUPIR_Upscale-Graph läuft (45 Steps, tiled VAE, keep_model_loaded=False für 12GB-VRAM).
