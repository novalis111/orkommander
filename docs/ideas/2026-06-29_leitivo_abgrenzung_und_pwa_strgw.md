---
title: Leitivo-Abgrenzung der Nordsterne + PWA/Strg+W-Enabler
date: 2026-06-29
status: decision
slug: leitivo_abgrenzung_und_pwa_strgw
origin: Owner-Direktiven 2026-06-29 (Nordstern-Audit)
---

# 1. Leitivo-Abgrenzung — Trennlinie (Owner-Direktive, hart)

**Doktrin (Owner):** orkommander (OSS/AGPL) und Leitivo (proprietaer) haben verschiedene
Lizenzen. orkommander soll Leitivo **NUR als optionales Modul** (Provider, `prov_*`-Muster)
einbinden, **NICHT nachbauen** — und Leitivo NICHT ueberfluessig machen. Wo ein Nordstern in
Leitivo-Produktterritorium ragt, wird er in orkommander **nicht nativ gebaut**, sondern hoechstens
ueber das optionale Leitivo-Modul angekoppelt.

## Die Trennlinie (mentales Modell)
- **orkommander-Territorium:** generische Operationen auf **lokalen Dateien** im Dateisystem/Mount.
  Linux-Doktrin „alles ist eine Datei". Kein Entitaets-/Geschaeftslogik-Modell.
- **Leitivo-Territorium:** **Geschaeftsprozess-Orchestrierung mit Entitaeten** (Kontakte,
  Rechnungen, Termine, Mailboxen, Wissensbasis als CRM-Objekte mit Verknuepfung/Workflow/Compliance).

## Nordstern-fuer-Nordstern (geprueft 2026-06-29)
| Nordstern | Leitivo-Ueberschneidung? | Entscheidung |
|---|---|---|
| 📷 Foto-Cockpit | **NEIN** | Voll nativ bauen. Leitivo hat keine Foto-Verwaltung. |
| 📊 Daten-Cockpit (CSV/SQLite/Log) | **NEIN** | Voll nativ. Lokale Daten-Exploration, kein CRM. |
| 🔀 Code/Git-Cockpit | **NEIN** | Voll nativ. Leitivo macht kein Git. |
| 🎬 Media-Studio | **NEIN** | Voll nativ. Lokale A/V-Bearbeitung. |
| 🖥️ System-Cockpit | **NEIN** | Voll nativ. Host-Monitor, kein Leitivo-Bezug. |
| 🔍 Semantik-Omnisuche | **NEIN (ueber lokale Dateien)** | Voll nativ — aber NUR ueber lokale Dateien. Firmen-Wissensbasis-Suche bleibt Leitivo-KB. |
| 📄 Dokument/OCR/RAG | **TEILWEISE** | Siehe Feinschnitt unten. |
| ✉️ E-Mail | **JA** (Leitivo-Mailbox) | NICHT nativ. Nur via optionalem Leitivo-Provider-Modul. BACKLOG. |
| 📅 Kalender | **JA** (`leitivo_calendar_*`) | NICHT nativ. Kein Kalender in orkommander. Hoechstens Provider-Read-only. BACKLOG. |

## Feinschnitt Dokument/OCR/RAG (der kniffligste Fall)
Leitivo hat eine Wissensbasis (`leitivo_kb_*`) + OCR-Folder. Trennung:
- **orkommander (nativ, OK):** OCR + semantischer Index + Q&A ueber **lokale PDF/Scan-Ordner**,
  die der Nutzer gerade im Dateimanager vor sich hat. Ad-hoc, datei-zentriert, kein Entitaets-Modell,
  bleibt lokal (DSGVO: verlaesst nie das LAN). Das ist Datei-Arbeit, nicht CRM.
- **Leitivo (NICHT nachbauen):** persistente **Firmen-Wissensbasis** mit Entitaets-Verknuepfung
  (Dokument↔Kontakt↔Projekt), Team-Sharing, Workflow, Audit-Trail. Wenn orkommander darauf will →
  Leitivo-Provider (`prov_*`, optionales Modul), NICHT eigene KB-DB.
- **Faustregel:** „Durchsuche DIESEN Ordner" = orkommander. „Durchsuche die FIRMEN-Wissensbasis" = Leitivo.

**Konsequenz fuer den 500-PT-Plan:** Das Dokument-Cockpit bleibt im Scope, aber strikt
**datei-/ordner-zentriert** (lokaler Ad-hoc-Index in ~/.cache, kein Entitaets-Modell, kein
Team-Sharing). Damit kein Leitivo-Doppelbau, keine Kannibalisierung.

# 2. PWA-Faehigkeit + Strg+W (Owner-Wunsch)

**Verifiziert 2026-06-29:** orkommander ist **NICHT PWA-faehig** — kein Manifest, kein
Service-Worker, kein `display-mode`/`standalone` im Code.

**Strg+W-Problem:** In einem normalen Browser-Tab ist `Ctrl+W` (Tab schliessen) ein
**geschuetzter Browser-Shortcut** — JavaScript kann ihn **nicht zuverlaessig abfangen**
(`preventDefault` greift dort nicht). Ein naiver keydown-Handler loest das NICHT.

**Loesung = PWA (Owner-Intuition korrekt):** Als **installierte PWA** laeuft orkommander im
`display: standalone`-Mode **ohne Browser-Tab-Leiste**. Dann gibt es keinen Browser-Tab zum
Schliessen → `Ctrl+W` wird an die App durchgereicht und kann **Cockpit-Tabs schliessen**
(`cmdCloseTab`). PWA loest den Strg+W-„Bug" als Nebeneffekt.

**Scope (klein, ins Fundament Welle 0):** ~2 PT — `manifest.webmanifest` (name/icons/start_url/
`display:standalone`/theme), minimaler Service-Worker (App-Shell-Cache, KEIN aggressives Offline-
Caching das Dev stoert), Icon-Set, `<link rel=manifest>` in index.html, `Ctrl+W`→`cmdCloseTab`
(greift nur im standalone-Mode, im Browser-Tab harmloser No-op). Installierbar = „App-Gefuehl"
+ behebt Strg+W. **NICHT** voll-offline (Tool braucht Server-Backend) — nur App-Shell.

**Status:** ✅ UMGESETZT + DEPLOYT (Fundament-Welle 0, 2026-06-30). manifest.webmanifest
(enterprise-grade: id/name/short_name=Orko/display:standalone/display_override/theme/3 Icons
inkl. maskable), Root-Route `/manifest.webmanifest` (application/manifest+json), Service-Worker
(network-first App-Shell, kein aggressives Offline-Caching), `<link rel=manifest>`+theme-color
in index.html. Strg+W (+Strg+Shift+T) greift NUR im standalone-Mode (`cmdIsStandalone()` via
`matchMedia('(display-mode: standalone)')`) — im Browser-Tab harmloser No-op, KEIN globales
preventDefault. Live verifiziert: SW aktiviert, Manifest 200, Strg+W schließt Cockpit-Tab nur
standalone. Leitivo-Abgrenzung bleibt verbindliche Plan-Leitplanke fuer alle Wellen.
