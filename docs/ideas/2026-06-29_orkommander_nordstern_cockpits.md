---
plan_id: 2026-06-29_orkommander_nordstern_cockpits
repo: orkommander
created: '2026-06-29'
updated: '2026-06-29'
status: completed
owner: maintainer
external_blockers: []
wrap_2026-06-29: >-
  Welle 1 (Foto-Cockpit) GRÜN + live deployt (orkommander.service, 127.0.0.1:7860).
  Commits: 68be01c (Pre-Push-Gates ENTERPRISE GRADE — Owner-Direktive mid-welle, war
  KEIN Gate/Hook/Test im Repo), d695108 (photo-Pane Viewer + EXIF/Histogramm/Lupe/
  Rating + photo/* Routen), 0f45bd0 (Geo-Karte Leaflet vendored + semantische Foto-
  Suche). Geliefert: photo-Tab via registerPaneType (1:1-Pixel-Zoom/Pan/Fit, Tastatur-
  First Space/←→/+/-/0/F/I/H/L/M/0-5/P/X/G), EXIF-Overlay + RGB-Histogramm + Pixel-
  Lupe, Sterne-Rating+Pick/Reject via Sidecar+XMP-Roundtrip, KI-Vision-Tags/Caption
  (orkoprox vision_x, AI-Act-Badge), semantische Foto-Suche (Caption->embed->Cosine
  in semantic.db kind='photo', DRY: ein Index/numpy-Cosine, kein FAISS), Geo-Weltkarte
  HYBRID (Leaflet 1.9.4 vendored, OSM nur mit ENABLE_OSM_TILES). Generativ +
  Gesichts-Cluster ehrlich gegated (501-Anschluss, Art.9/AI-Act, default OFF).
  photo_routes.py entkoppelt via register_photo_routes(app, deps). PT plan 70 -> real
  ~62 (W0-Fundament sparte massiv; +Gates ausserhalb Plan-PT). Live-Verify: alle 8
  photo-Routen mit echtem Bild grün (Sidecar+XMP verifiziert), Foto-Suche semantischer
  Rank korrekt am echten orkoprox (Meer->strand 0.64, Gipfel->berg 0.82), Chrome-MCP
  voller Flow (EXIF+Histogramm+Geo 3 Pins, 0 Konsolen-Fehler). make check ALLE GRÜN.
  Owner-TODOs: ENABLE_OSM_TILES/ENABLE_PHOTO_GENERATIVE/ENABLE_FACE_CLUSTER in .env
  bewusst aktivieren wenn gewünscht (default OFF). HUB-RESTPOSTEN: Compendium-Promotion
  (register_*_routes(deps)-Muster, semantic.db kind-Filter-DRY, Gate-Baseline-Pattern),
  nächster Wellen-Schnitt (W2 System+Daten-Cockpit), sync_wave_status.py kennt Repo-
  Slug 'orkommander' nicht (Hub-Skript-Registry ergänzen).
waves:
  - wave_id: 0
    name: Fundament (Pane-Kernel, KI-Layer, Sidecar, Embed-Index, Grid/Gauge, PWA+StrgW)
    inventur: >-
      cmdRender(i) @commander.js dispatcht heute nur files/editor/chat — kein
      generischer registerPaneType. orkoprox_chat/_transcribe existieren,
      orkoprox_embed NICHT (embed live verifiziert 3584-dim). Kein Sidecar-Service,
      kein Embed-Index, kein Grid/Gauge/SVG-Renderer, kein Manifest/Service-Worker.
    dry_anker:
      mode: neu
      audit_datum: '2026-06-29'
      audit_beleg: docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md (Fundament F1-F5 + PWA)
      claimed_absent:
        - registerPaneType-Kernel (Tab-Typ-Registry, Timer/WS-Hygiene, History generisch)
        - orkoprox_embed() + orkoprox_vision() (vision-image-message) + srt-Pfad
        - Sidecar-Meta-Layer (.json/.xmp read/write, exiftool-XMP-Interop)
        - Embed-Index-Service (~/.cache/orkommander/semantic.db, numpy-Rank)
        - generischer Grid/Gauge/SVG-Renderer (cmdDataGrid)
        - manifest.webmanifest + Service-Worker + Strg+W->cmdCloseTab (PWA standalone)
    aufwand_pt: 44
    akzeptanz:
      - registerPaneType registriert einen Dummy-Pane-Typ, der im Browser rendert + sauber schliesst (kein Timer-Leak)
      - orkoprox_embed("test") liefert 3584-dim Vektor vom echten Proxy (Live-Verify)
      - Sidecar schreibt/liest .json neben Datei, exiftool -XMP:Rating round-trip
      - semantic.db inkrementeller Build skippt unveraenderte Dateien (mtime+sha)
      - orkommander als PWA installierbar (standalone), Strg+W schliesst Cockpit-Tab statt Browser-Tab
    smoke_skript:
      - 'python-urllib POST /api/embed mit input=test -> 200 + dims==3584'
      - 'Chrome-MCP installierbar-Check + Strg+W im standalone schliesst Tab (Page-idx orkommander)'
    doctrine_fit: >-
      Groesster DRY-Hebel bei 7 gleichrangigen Cockpits — Kernel einmal, jeder
      Pane nur noch render+Routen. KISS/Vanilla-JS, Libs vendored (kein CDN).
      orkoprox entkoppelt (EU/DSGVO), NIE Leitivo-gekoppelt.
    status: completed
  - wave_id: 1
    name: Foto-Cockpit (Pixel-Viewer, EXIF/Histogramm, Geo-Karte, Vision-Tags, sem. Suche)
    inventur: >-
      Lightbox/Diashow/Crop-Rotate (lb*-Funktionen) liegen in app.js (LEGACY).
      thumb-Route (ETag/304/Pillow), Galerie (cmdView_ 256px), exif_info.json +
      exif_strip.json, voiceToggle existieren. Kein photo-Pane-Typ, kein
      Geo-Index, kein Vision-Tag, kein Rating-Sidecar, keine sem. Foto-Suche.
    dry_anker:
      mode: erweitert
      audit_datum: '2026-06-29'
      audit_beleg: docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md (Foto-Cockpit, Owner-Scope 2b)
      target_files:
        - tools/imagegen/orko-web/static/commander.js (neuer photo-Pane via registerPaneType, NICHT app.js)
        - 'tools/imagegen/orko-web/server.py (photo/* Routen-Bundle: exif, histogram, geo-index, vision-tag, dedup-hash, rate, enhance)'
        - tools/imagegen/orko-web/tools.d/ (leichte Bild-Ops bleiben JSON-Plugins)
    aufwand_pt: 70
    akzeptanz:
      - photo-Pane mit 1:1-Pixel-Zoom/Pan + EXIF-Overlay + Histogramm + Lupe rendert im Browser (Tastatur-First)
      - Geo-Weltkarte HYBRID (vendored Leaflet offline-Vektor + ENABLE_OSM_TILES-Toggle) zeigt Pins, Klick->Bild, Geo-Tag setzbar
      - KI-Vision-Tags (vision_x) + Caption landen im Sidecar, editierbar, KI-gekennzeichnet (AI-Act)
      - semantische Foto-Suche 'Strand bei Sonnenuntergang' rankt Treffer (Caption->embed->Cosine)
      - Sterne-Rating (0-5) als XMP-Sidecar, Badge in Galerie; Gesichts-Cluster NUR mit ENABLE_FACE_CLUSTER (Art.9-Einwilligung)
      - 'Generativ Inpaint/Outpaint/Stil (Owner-Scope: voll rein, ComfyUI-Pfad + orkoprox-image entkoppelt)'
    smoke_skript:
      - 'Chrome-MCP: Foto-Ordner oeffnen -> photo-Pane -> Zoom 1:1 + EXIF-Overlay sichtbar + Geo-Karte mit Pin'
      - 'python-urllib POST /api/photo/vision-tag mit Testbild -> 200 + Tags im Sidecar; semantic-search liefert Rang'
    doctrine_fit: >-
      Viewer als NEUER commander.js photo-Pane (app.js-lb als Vorlage portiert,
      NIE importiert; openLightbox langfristig deprecaten). Sidecar SSOT +
      Cache-Index. Disziplin-Deckel: Auto-Enhance/rembg/RAW = One-Shot/Preview,
      KEIN Develop-Ausbau (sonst Spezialsoftware = 20%).
    status: completed
  - wave_id: 2
    name: System-Cockpit + Daten-Cockpit (gleichrangig, disjunkt)
    inventur: >-
      /api/system liefert NUR df+meminfo+uptime-Snapshot (KEIN CPU%/GPU/Top/Poll,
      KEIN cmdSystemPanel — verifiziert). Python sqlite3+csv-Modul da (Binaries
      fehlen). Kein Daten-Pane, kein Grid (kommt aus Fundament F5).
    dry_anker:
      mode: erweitert
      audit_datum: '2026-06-29'
      audit_beleg: docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md (System + Daten-Cockpit)
      target_files:
        - tools/imagegen/orko-web/server.py (/api/system um CPU-pro-Core/nvidia-smi/loadavg/top erweitern; data/* Routen sandboxed-SQL)
        - tools/imagegen/orko-web/static/commander.js (sysmon-Pane 2s-Poll + data-Pane, beide via F1-Kernel + F5-Grid/Gauge)
    aufwand_pt: 108
    akzeptanz:
      - Live-Sysmon-Pane zeigt CPU-pro-Core + RTX-GPU + Top-Procs, 2s-Poll, KEIN Timer-Leak beim Schliessen (EIN Balken, kein Voll-btop)
      - Disk-Treemap (du-tree) rendert groesste Verzeichnisse; Proc-Kill nur ENABLE+confirm:hard+SIGTERM+pid-Guard
      - Daten-Pane CSV/SQLite Doppelklick -> Tabelle sortier/filter/paginiert (server-side)
      - Read-only-SQL sandboxed (set_authorizer SELECT-only, ATTACH/load_extension geblockt) + NL->SQL editierbar+KI-Badge
    smoke_skript:
      - 'Chrome-MCP: System-Pane CPU/GPU-Balken live; Treemap rendert. Daten-Pane: CSV oeffnen, sortieren, NL-Frage -> SQL'
      - 'python-urllib /api/data/query mit "SELECT 1" -> 200; mit "ATTACH" -> 400 (Sandbox-Goldstandard-Test)'
    doctrine_fit: >-
      Beide klein, beweisen Kernel-Polymorphie ueber voellig andere Pane-Typen.
      Disziplin-Deckel: Sysmon EIN Balken (kein btop-Nachbau), SQL read-only
      (keine IDE), SVG-Chart 2-3 fixe Typen (kein BI-Tool). Sparkline rein (Owner).
  - wave_id: 3
    name: Code-Git-Cockpit + Dokument-Cockpit (gleichrangig)
    inventur: >-
      git_status.json + file_diff.json + cmdFileDiff + lineDiff (Hunk-Renderer)
      existieren. ocr.json + pdf_ocr.json (ocrmypdf/tesseract) + fs/search
      (content=1 Volltext!) da. Kein git-Pane, kein docs-Pane, kein Doc-Q&A.
    dry_anker:
      mode: erweitert
      audit_datum: '2026-06-29'
      audit_beleg: docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md (Code-Git + Dokument-Cockpit)
      target_files:
        - tools/imagegen/orko-web/server.py (git/* blame+log-graph; docs/* index+qa, NUR lokale Ordner KEIN Leitivo-KB)
        - tools/imagegen/orko-web/static/commander.js (git-Pane + docs-Pane via F1; lineDiff wiederverwenden)
        - tools/imagegen/orko-web/tools.d/git_status.json (durch git-Pane abloesen, nicht parallel halten)
    aufwand_pt: 120
    akzeptanz:
      - git-Pane Status/klickbare-Hunks/Stage + log--graph + Blame; Write-Mode NUR commit/push hinter ENABLE_GIT_WRITE (kein Rebase/force im UI)
      - KI-Diff-Review + KI-Commit-Msg (reason-Alias) am offenen Diff
      - docs-Pane indexiert LOKALEN PDF/Scan-Ordner semantisch (F4), Doc-Q&A mit Seitenzitat
      - git_status.json entfernt (kein Doppelbau); git -C _safe-contained
    smoke_skript:
      - 'Chrome-MCP: Git-Ordner -> Status farbig, Hunk klicken, log-graph scrollt, KI-Review-Knopf liefert Text'
      - 'Chrome-MCP: PDF-Ordner -> Index bauen -> Frage stellen -> Antwort mit Seitenzitat'
    doctrine_fit: >-
      KI-Synthese-stark. Dokument STRIKT datei-/ordner-zentriert (lokaler
      Ad-hoc-Index, KEIN Entitaets-Modell/Team-Sharing -> das ist Leitivo-KB).
      Disziplin-Deckel: Code-Q&A am sichtbaren Repo (kein RAG/Cursor), PII-Schwaerzung
      BACKLOG (Rechts-Risiko). git-Write nur commit/push.
  - wave_id: 4
    name: Semantik-Omni + Media-Studio (gleichrangig)
    inventur: >-
      embed=0 heute (Neuland). audio_convert/video_transcode/video_to_gif/diarize
      JSON-Plugins + voice/whisper-Alias da. fs/search Substring existiert.
      Kein Omni-Pane, kein Studio-Player-Pane, keine Mastering-Presets.
    dry_anker:
      mode: erweitert
      audit_datum: '2026-06-29'
      audit_beleg: docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md (Semantik-Omni + Media-Studio)
      target_files:
        - tools/imagegen/orko-web/server.py (semantic/* nutzt F4-Index; media/* Studio-Player Range-Seek)
        - tools/imagegen/orko-web/static/commander.js (omni-Pane + studio-Pane via F1)
        - 'tools/imagegen/orko-web/tools.d/ (Mastering-Presets als JSON-Plugins: loudnorm 2-pass, contact-sheet, stream)'
    aufwand_pt: 110
    akzeptanz:
      - Omni-Pane EIN Suchschlitz ueber Text+Bild+Meta (F4-Index), Hybrid-Rank Semantik+Substring, Build-Manager mit Fortschritt+ENABLE-Flag
      - Bild-Caption->embed mit Mengen-Cap/Opt-in pro Ordner (kein Bestands-Vollscan)
      - 'Media: Loudness EBU-R128 2-Pass (EIN bash-c), Contact-Sheet, Untertitel SRT/VTT (whisper), scrubbarer Studio-Player (Range-Seek)'
      - scene-tag (vision_x, Owner-Scope rein) taggt Video-Szenen ins Sidecar
    smoke_skript:
      - 'Chrome-MCP: Omni-Suche "Strand" findet Text+Bild quer; Index-Build zeigt Fortschritt'
      - 'Tool-Run: loudnorm-Preset auf Test-Audio -> -16 LUFS verifiziert (ffmpeg-Messung); Untertitel-SRT generiert'
    doctrine_fit: >-
      Letzte Cockpits, setzen maximal auf Fundament (F2+F4) + Plugins auf. Omni
      verbindet ALLE Cockpits semantisch (lokal, verlaesst nie das LAN, DSGVO).
      Disziplin-Deckel: numpy-Rank (kein FAISS), Diarize read-only Auto-Annotation.
  - wave_id: 5
    name: Enterprise-Mantel + NICE-Hochzug
    inventur: >-
      Bestehende Tests: Parallel-Runner-Muster im Repo. Chrome-MCP verfuegbar
      (Page-idx orkommander). PII in Plugin-JSON (/home/<user>-Pfade in diarize.json)
      noch drin -> scrubben. KEINE durchgaengige Test-Coverage der neuen Panes.
    dry_anker:
      mode: erweitert
      audit_datum: '2026-06-29'
      audit_beleg: docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md (Enterprise-Mantel)
      target_files:
        - tools/imagegen/orko-web/ (Test-Coverage neue Routen/Panes, OSS-Scrub, i18n DE+EN String-Zentralisierung, Doku)
    aufwand_pt: 42
    akzeptanz:
      - Test-Coverage >=80% Branch neue Routen; Goldstandard-Tests fuer SQL-Sandbox + Proc-Kill + Gesichts-Cluster-Gate
      - jeder neue Pane Chrome-MCP-Browser-verifiziert (konkreter Page-Smoke, NIE /health)
      - 'i18n DE+EN (Vanilla-JS String-Zentralisierung, messages-Map), DE mit ä/ö/ü/ß'
      - 'OSS-Scrub: keine internen Pfade/PII in Sidecars/Captions/semantic.db/Plugin-JSON; .cache gitignored'
    smoke_skript:
      - 'make test (Parallel-Runner) gruen; Coverage-Report >=80% Branch neue Module'
      - 'python-Scan: kein /home/<user> + keine interne URL/IP in tools.d/*.json + static/* + docs/'
    doctrine_fit: >-
      Hier wird "gleich richtig" eingezogen. Hebt die organischen ~191 Feature-PT
      ehrlich auf ~470 (kein Luftnummer). NICE-Hochzug (Sterne/Export/Sparkline).
      PWA+Strg+W ist in Welle 0. E-Mail/Kalender/Firmen-KB bleiben Cut-Line (Leitivo).
---

# orkommander Nordstern-Cockpits (7 Cockpits, ~470 PT, TC×KI)

<!-- Plan-SSOT: 2026-06-29_orkommander_nordstern_cockpits -->
<!-- Frontmatter via scripts/plan_frontmatter.py pflegen. -->

## Kontext

**Produkt-Doktrin (Owner 2026-06-29):** „Bestes Frontend aller Zeiten (Total Commander) × KI-Revolution.
Alles ist eine Datei." Jeder Dateityp bekommt sein **Cockpit** — TC-Tastatur-First-Power UND echte KI-Magie.
**Pareto-Ziel:** Nutzer muss den Lieblings-Dateikontext nicht verlassen, um 80% der Dinge in 80%-Qualität
zu tun; für die 20% wechselt er bewusst zu Spezialsoftware.

**Methodik:** Verifizierter Ist-Stand (origin/main=757e380) → adversarischer Audit (rettete vor Doppelbau:
Volltext-Suche CUT, da `fs/search?content=1` live) → 7 Cockpits tief ausgearbeitet → ehrliche PT-Synthese →
**Pareto-Sanity-Check** (47/65 CORE_80) → **Owner-Einzelentscheid** über EDGE/BORDERLINE. Voll-Audit:
`docs/audits/2026-06-29_NORDSTERN_AUDIT_500PT.md`.

**KI-Backend:** orkoprox (`llm.true-code.de`, EU/OVH/DSGVO, NICHT Leitivo-gekoppelt) — `embed` (3584-dim live),
`vision`/`vision_x`, `image` (Bild-Gen ohne lokale GPU), `ocr`, `voice`. Semantische Suche + Vision-Tagging +
Bild-Gen alle entkoppelt, kein lokales GPU nötig (ComfyUI/flux_cli = optionaler GPU-Power-Pfad).

**Harte Leitplanken:** OSS/AGPL (keine internen URLs/IPs/PII, History gescrubbt). Entkoppelt von Leitivo
(nur optionales `prov_*`-Modul; E-Mail/Kalender/Firmen-KB = Backlog, siehe
`docs/ideas/2026-06-29_leitivo_abgrenzung_und_pwa_strgw.md`). KISS Vanilla-JS, Libs vendored (kein CDN).
commander.js ist SSOT-UI (NIE app.js/Legacy). i18n DE+EN. Sicherheit: Pfad-Containment, ENABLE_*-Flags
default-OFF für RCE-/Auto-Exec-nahes, Human-in-the-Loop (AI-Act).

## Wellen

Reihenfolge: **Fundament zuerst** (Welle 0, größter DRY-Hebel bei 7 gleichrangigen Cockpits), dann Foto
(erster sichtbarer Wow + härtester Kernel-Test), dann Cockpits paarweise gleichrangig. Enterprise-Mantel
(Welle 5) zieht „gleich richtig" final ein. Details je Welle im Frontmatter `waves`; volle Feature-Tabellen +
Owner-Scope-Entscheidungen + Disziplin-Deckel im Audit.

**Ehrliche PT-Obergrenze ~470** (DE+EN-only). Die organischen Feature-PT (~191) werden ehrlich gehoben durch
Fundament (44) + Enterprise-Mantel + NICE-Hochzug — KEINE erfundenen Features, keine gestreckten Stunden.

## Cut-Line (Backlog, auch bei 470)

E-Mail/Kalender/Firmen-KB (Leitivo-Provider) · PII-Schwärzung (Rechts-Risiko → Acrobat) · RAW-Develop ·
FAISS/Vektor-DB-Skalierung · `steps[]`-Chain-Executor (nur falls ≥2 Cockpits ihn real nutzen) ·
Office-Vollindexierung (soffice fehlt) · Watch-Folder-Auto-Reindex.

## Status-Hinweis

`status: draft` — wird nach Owner-Approval via `plan_frontmatter.py set` auf `approved` gesetzt.
NICHT von Hand. Erst dann ist Gate-1 (loop) offen.
