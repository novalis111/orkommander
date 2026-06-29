---
title: E-Mail-Pareto via Leitivo-MCP-Provider (KEIN voller Mail-Client)
date: 2026-06-29
status: backlog
slug: email_pareto_via_leitivo_mcp_provider
origin: Owner-Idee 2026-06-29 (waehrend orkommander-Nordstern-Audit)
tier: BACKLOG
---

# E-Mail in orkommander — Pareto, nicht Vollausbau

## Kern-Entscheidung (Owner 2026-06-29)
**KEIN vollwertiger E-Mail-Client in orkommander.** Leitivo hat bereits einen. orkommander
soll eine **Pareto-Loesung** abbilden: Leitivo-Mailboxen lesen + grundlegendes CRUD
(lesen, beantworten, archivieren, loeschen) **ueber den Leitivo-MCP / die Leitivo-API**,
eingebettet als **Provider** (`prov_*`-Muster, das es schon gibt) — nicht als Spezial-Client.

## Warum das passt (Doktrin-Fit)
- **Self-Contained / Entkopplung:** orkommander baut keinen IMAP/SMTP-Stack (Zaubereien-Verbot),
  sondern konsumiert nur die oeffentliche Leitivo-API ueber `.env`-Key — laeuft ohne Leitivo weiter,
  Sektion bleibt einfach leer/ausgegraut (Pre-Flight-Muster).
- **"Alles ist eine Datei":** Mailbox = Ordner, Mail = Datei (.eml/.md-Projektion). Fuegt sich ins
  mentale Modell, ohne ein Fremdkoerper-Client zu sein.
- **Provider-Architektur existiert:** `LeitivoProvider` (LV_BASE_URL/LV_API_KEY) dispatcht schon
  list/read/mkdir/delete an HTTP-API. Mailbox-Adapter = neue Provider-Methode, kein neues Pane-System.

## Pareto-Scope (wenn ueberhaupt, dann minimal)
- **Lesen:** Mailbox-Baum (Posteingang/Gesendet/Ordner) -> Mail-Liste -> Mail als gerenderte
  read-only .md-Projektion (Betreff/Von/An/Datum/Body), wie die bestehende CRM-Visitenkarte.
- **CRUD-Pareto:** Antworten (KI-Entwurf via `compose`-Alias), als gelesen markieren, archivieren,
  loeschen (harter Confirm wie bei Leitivo-Entitaeten). KEIN Compose-from-scratch-UI, KEIN Anhang-Mgmt.
- **KI-Hebel:** Mail zusammenfassen (`chat`), Antwort-Entwurf (`compose`), Stapel-Triage
  ("welche brauchen Antwort?") — der eigentliche Wow gegenueber jedem normalen Webmail.

## Voraussetzungen / offene Punkte
- Leitivo-MCP/-API muss Mailbox-Endpunkte exponieren (Scope pruefen — HQ-Key kann heute
  dashboard/tasks/contacts/calendar/invoices/time, **Mail-Scope unklar**). Blocker vor Bau klaeren.
- Gehoert konzeptionell zum **Leitivo-Modul** von orkommander, nicht zum generischen Datei-Kern.
- DSGVO: Mail-Inhalte sind sensibel — read-only-Default, KI-Calls nur auf Opt-in, EU-Proxy (orkoprox).

## Status
**BACKLOG / Idee.** NICHT Teil des 500-PT-Nordstern-Schnitts. Erst nach Mailbox-Scope-Klaerung
und nur wenn der Provider-Pareto-Weg den Aufwand rechtfertigt (sonst: Leitivo-Client direkt nutzen).
