# Handoff — Foto-Cockpit Iteration (Session 01XhSz…)

**Datum:** 2026-06-29 · **Repo:** orkommander · **Branch:** main (`6e5e37b`, gepusht + deployt)
**Grund Handoff:** Kontext der ausführenden Session voll. Frischer Hub übernimmt.

## Stand (alles LIVE auf 127.0.0.1:7860, gepusht)

Diese Session war eine lange interaktive Politur-Iteration des Foto-Cockpits (W1) nach
Owner-Live-Feedback mit echtem Nextcloud-Mount. Gelieferte + gepushte Commits (main):

- `dc2f18b` rclone-Mounts überleben Server-Restart (ROOTS war in-memory → Mount verschwand)
- `cbf5148` Thumb-Platten-Cache (380× gemessen) + Viewer lädt Vorschau (fs/thumb s=1280) statt fs/raw
- `efe4615` rclone Chunk-Read (`--vfs-read-chunk-size`, 10× gemessen) + Geo-Cache + Timeout-Fix + Pane-Glow
- `0269da4` Geo-Index ASYNCHRON (Karte öffnet sofort building:true, Build im Hintergrund, Cache 0.014s)
- `a053a55` Geo-Karte richtig gut: echte CartoDB-dark-Kacheln (osm default an), halbtransparentes
  Overlay statt Vollbild, Hover-Thumbnail, SVG-Offline-Fallback (static/img/world.svg)
- `3b2bade` Pin-Klick lässt Karte offen (Bild wechselt im Hintergrund)
- `e4e99ff` Breadcrumb in eigene cmd-crumbs-Zeile mit sichtbaren ▾-Dropdown-Markern (Agent)
- `e56d541` Esc staffelt: erst Karte/Panel/Lupe/Info schließen, dann Viewer
- `6e5e37b` semantische Foto-Suche lag hinter dem Viewer (z80<90) → z115

Frühere Session-Commits (auch live): Pre-Push-Gates, photo-Pane, Vollbild-Loupe-Viewer,
Auto-Hide entfernt, Cloud-Mount-Wizard (Nextcloud/WebDAV, kein Voll-Sync), Hidden-Files
(Strg+H, default an), versteckte Sidecars (.prä-dotted), Service-Worker network-first,
Galerie/Kacheln-Fix, Matrix-Scrollbar, Filmstrip Apple-Dock + Größen/Modi, gruppierte
Pane-Kopfleiste, „orkommander"-Topbar entfernt, Tab-Shortcuts (Strg+Enter/Alt+W/Alt+.,/
Alt+Shift+T + Mittelklick/Doppelklick), Zoom-Cycle Fit→100→200→400.

## OFFENE PUNKTE für den Hub (Prioritätsreihenfolge)

### 1. ⚠️ KRITISCH: Master-Viewer-Agent-Worktree ernten + mergen
Ein Sonnet-Agent lief in `.claude/worktrees/agent-a6b5f244643fd0475`
(Branch `worktree-agent-a6b5f244643fd0475`, Commit `dd8f804`: „Viewer-WOW-Komposition —
Toolbox, schmale Map, Rotate/Crop/Tools.d"). Er basiert auf `3b2bade` — VOR den 3 neueren
main-Commits (Breadcrumb e4e99ff, Esc e56d541, Such-z-index 6e5e37b). **Merge-Konflikt in
static/commander.js (photo-Block) + static/app.css (pv-*) wahrscheinlich.** Aufgabe:
- Worktree-Commit prüfen (Diff lesen), Qualität bewerten, `make check` im Worktree.
- Sauber nach main mergen, Konflikte auflösen (Breadcrumb-Region vs Viewer-Region sind
  meist disjunkt; pv-* CSS könnte kollidieren). Live per Chrome-MCP testen (Toolbox,
  Map schmaler+transluzent, Rotate/Crop, Tab blendet alles aus, Animationen).
- Deckt Tasks #27 + #30 ab. Worktree danach aufräumen.

### 2. Task #31: z-index-System (SSOT) + Gate
Owner-Frust: z-index-Bugs wiederholt (Wizard hinter Mount-Manager z130>95, Suche hinter
Viewer z90>80). KEINE zentrale Ordnung. Bauen: z-index-Skala als :root-CSS-Variablen
(--z-pane … --z-toast, klar gestaffelt), ALLE z-index darauf umstellen, + Gate in
scripts/check.sh das rohe numerische z-index in app.css verbietet (nur var(--z-*)).
ACHTUNG: erst NACH dem Master-Viewer-Merge (sonst Konflikt in app.css).
Aktuelle z-index-Landschaft (Stand jetzt): pane 10, scrim/overlay diverse, photo-viewer 90,
photo-search 115, mnt-modal/orko-ask 130, cloud-wiz 140, pv-help 12 (im Viewer-Kontext).

### 3. Task #32: Rekursive Bild-Ansicht (Branch View, TC-Strg+B)
Owner: „alle Bilder von 2025 auf einmal in einem View". Server fs/list?recursive=1
(flach, nur Bild-Ext, HARTER Cap ~2000 + Hinweis, Blocked/Hidden respektieren), Frontend
Galerie über den Satz, Lazy-Thumbnails (fs/thumb gecacht). SANE+performant über Mounts.

## DOKTRIN-NOTIZEN (für den Hub)
- WELLE-ENDE-MODUS: pre-push-Gates (scripts/check.sh) müssen grün, KEIN --no-verify.
  Deploy = `sudo systemctl restart orkommander.service` (System-Unit, läuft aus dem Repo).
- Performance-Pattern über Mounts: Thumb-Disk-Cache + rclone-Chunk-Read + async-Jobs.
  Diese 3 sind compendium-kandidat (Mount-Performance-Pattern).
- z-index-SSOT+Gate ist compendium-kandidat (wiederkehrender Frontend-Fehler).
- Mount-Restore (_restore_mounts beim Start) + stale-FUSE-Cleanup ist orko-spezifisch.
- Chrome-MCP-Live-Verify war bei JEDEM Fix Pflicht und hat viele z-index/Render-Bugs
  gefangen, die py_compile/JS-Check durchließen.

## PLAN-SSOT
docs/ideas/2026-06-29_orkommander_nordstern_cockpits.md (W1 = completed). Diese Iteration
ist Politur INNERHALB W1, kein neuer Wellen-Schnitt. Der nächste Schnitt (W2 System/Daten-
Cockpit) bleibt Hub-Sache.
