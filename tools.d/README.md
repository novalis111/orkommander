# orkommander-Plugins (`tools.d/`)

Jede `*.json`-Datei hier ist ein **Werkzeug**, das beim Start geladen wird. Kein Code-Deploy:
neue Datei rein → neu starten → das Werkzeug erscheint im Rechtsklick-Menü.

Die Engine substituiert Platzhalter im `cmd`-Template **injection-sicher** (`shlex.quote`).
Ein Plugin enthält **nie** Code und **nie** Secrets (nur `secret_ref` auf einen `.env`-Namen).

## Minimal

```json
{
  "id": "wc_lines",
  "icon": "🔢",
  "title": "Zeilen zählen",
  "subtitle": "Zeilen/Wörter/Bytes · wc",
  "out_ext": "txt",
  "needs_input": true,
  "cmd": ["bash", "-c", "wc {input} > {outfile}"],
  "fields": [{ "name": "image", "type": "file", "label": "Datei" }],
  "requires": { "binaries": ["wc"], "apt": "coreutils" }
}
```

## Platzhalter

| Platzhalter | Wert |
|---|---|
| `{input}` | hochgeladene/gewählte Eingabedatei (sicherer Pfad) |
| `{outfile}` | Ziel-Datei (`out.<out_ext>`) |
| `{out}` | Ziel-Ordner (für Tools mit mehreren Ausgaben) |
| `{feldname}` | jedes deklarierte Feld wird zu `{name}` — `select` gegen Whitelist, `file` als sicherer Pfad, Text via `shlex.quote` |
| `{auth}` / `{auth_header}` / `{keyfile}` | aus dem `auth`-Block materialisiert (siehe unten) |

## Felder

`type`: `text` · `textarea` · `select` (+ `options`) · `number` · `range` · `file` · `multifile` · `checkbox`.

## Volle Ausbautiefe (optional)

```json
{
  "requires": {
    "binaries": ["gh"], "apt": "gh", "brew": "gh",
    "env": ["GITHUB_TOKEN"],
    "input_kind": ["file", "dir"], "min_input": 1
  },
  "auth": {
    "type": "bearer|basic|api_key|oauth2|keyfile|ssh_key",
    "secret_ref": "GITHUB_TOKEN",      // Name in .env — NIE der Wert
    "user_ref": "GITHUB_USER",          // bei basic
    "inject_as": "env|arg|header|file", // wie das Secret ans CLI kommt
    "env_name": "GH_TOKEN"              // bei inject_as=env
  },
  "inputs": { "extra": [ { "name": "mask", "label": "Maske", "required": false } ] },
  "env": { "LANG": "C.UTF-8" },
  "confirm": { "level": "soft|hard", "text": "Wirklich ...?" },
  "output": { "ext": "png", "image": true, "open": "viewer|download|toast" }
}
```

**Auth-Sicherheit:** `secret_ref` zeigt nur auf eine `.env`-Variable; der Wert verlässt das Backend nie.
`inject_as: "file"` (Keyfiles) schreibt eine temporäre Datei mit `0600`, gibt sie als `{keyfile}` in den
Befehl und löscht sie nach dem Job. So lassen sich OAuth-Tokens, API-Keys und SSH-/Deploy-Keys nutzen,
ohne sie ins Plugin oder ins Argument-Log zu schreiben.

**Pre-Flight:** Fehlt ein `requires.binaries`-Tool oder eine `requires.env`-Variable, erscheint das
Werkzeug **ausgegraut** mit dem Hinweis, was zu installieren/setzen ist — kein harter Fehler.
