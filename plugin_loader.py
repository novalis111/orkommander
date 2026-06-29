"""orkommander Plugin-System — deklarative Tool-Manifeste aus ``tools.d/``.

Ein Plugin = eine JSON-Datei. Die *Engine* (dieses Modul + ``_job_cli`` in
``server.py``) interpretiert deklarative Felder; ein Plugin enthaelt NIE Code
(kein RCE-Wildwuchs) und NIE Secrets (nur ``secret_ref`` auf einen ``.env``-Namen).

Vision-Doctrine: das Schema deckt die anspruchsvollsten Faelle ab (Auth via
OAuth/Keyfile, Multi-Input, Pre-Flight, Multi-Step, Confirm-Gates), auch wenn die
heute migrierten Tools nur einen Bruchteil davon nutzen. So braucht ein neues Tool
"git bis inkscape mit OAuth + Keyfile" spaeter nur eine JSON-Datei — kein Umbau.

Schema (alle Felder ausser id/title/cmd|engine optional):

    {
      "id": "github_release",           # eindeutig, [a-z0-9_]
      "schema_version": 1,
      "icon": "🐙", "title": "...", "subtitle": "...",
      "kind": "render|text|dump",       # wie das Ergebnis behandelt wird
      "engine": "cli",                  # nur "cli" ist plugin-faehig
      "cmd": ["bash","-c","..."],       # mit {input} {outfile} {out} {feldname} ...
      "fields": [ {name,type,label,...} ],
      "out_ext": "txt", "timeout": 120, "needs_input": true,

      "requires": {                     # Pre-Flight; nicht erfuellt -> Tool ausgegraut
        "binaries": ["gh"],             # shutil.which
        "apt": "gh", "brew": "gh",      # Installationshinweis
        "env": ["GITHUB_TOKEN"],        # diese .env-Variablen muessen gesetzt sein
        "min_input": 1,
        "input_kind": ["file","dir"]    # auf welche Eintraege das Tool anwendbar ist
      },

      "auth": {                         # Secret-Materialisierung (DEIN OAuth/Keyfile-Fall)
        "type": "bearer|basic|api_key|oauth2|keyfile|ssh_key|none",
        "secret_ref": "GITHUB_TOKEN",   # Name in os.environ / .env — NIE der Wert selbst
        "user_ref": "GITHUB_USER",      # bei basic
        "inject_as": "env|arg|header|file",
        "env_name": "GH_TOKEN",         # bei inject_as=env  -> {env}-Verfuegbarkeit
        "arg_placeholder": "{auth}",    # bei inject_as=arg
        "keyfile_mode": 384             # 0o600 fuer materialisierte Keyfiles
      },

      "inputs": {                       # mehr als eine Eingabe-Datei
        "extra": [ {"name":"profile","label":"ICC-Profil","required":false} ]
      },

      "env": { "LANG": "C.UTF-8" },     # statische Umgebungsvariablen fuer den Prozess

      "steps": [ ... ],                 # optional: Multi-Step-Kette (Output->Input)

      "confirm": { "level":"none|soft|hard", "text":"..." },  # destruktiv -> Gate
      "output": { "ext":"png", "image":true, "open":"viewer|download|toast" },
      "danger": false,                  # RCE-nah -> nur mit Feature-Flag
      "tags": ["vcs","read-only"], "doc_url": null
    }

``server.py`` ruft beim Start ``load_plugins(TOOLS_DIR)`` und merged das Ergebnis in
``TOOLS``. Validierung ist fail-soft pro Datei: ein kaputtes Plugin wird mit Grund
uebersprungen, der Rest laedt weiter (ein Fehler darf nicht alle Tools killen).
"""
from __future__ import annotations

import json
import os
import shutil
import tempfile
from pathlib import Path

SCHEMA_VERSION = 1

# Feldtypen, die die Engine kennt (deckt die migrierten + erweiterbare ab)
KNOWN_FIELD_TYPES = {"text", "textarea", "select", "number", "range", "file", "multifile", "checkbox"}
KNOWN_AUTH_TYPES = {"none", "bearer", "basic", "api_key", "oauth2", "keyfile", "ssh_key"}
KNOWN_CONFIRM = {"none", "soft", "hard"}


class PluginError(ValueError):
    """Ein Plugin-Manifest ist ungueltig (mit menschenlesbarem Grund)."""


def _require(cond: bool, msg: str) -> None:
    if not cond:
        raise PluginError(msg)


def validate_plugin(d: dict) -> dict:
    """Validiert ein Plugin-Manifest streng und gibt es normalisiert zurueck.

    Wirft ``PluginError`` mit klarer Begruendung bei Verstoss. Strenge Validierung
    hier ist die Sicherheitsgrenze: nur wohlgeformte, vom Schema gedeckte Tools
    erreichen jemals die Ausfuehrungs-Engine.
    """
    _require(isinstance(d, dict), "Manifest ist kein JSON-Objekt")
    tid = d.get("id")
    _require(isinstance(tid, str) and tid, "Pflichtfeld 'id' fehlt oder leer")
    _require(all(c.isalnum() or c == "_" for c in tid),
             f"id '{tid}' darf nur [a-z0-9_] enthalten")
    _require(isinstance(d.get("title"), str) and d["title"], f"[{tid}] 'title' fehlt")

    ver = d.get("schema_version", SCHEMA_VERSION)
    _require(ver <= SCHEMA_VERSION, f"[{tid}] schema_version {ver} > unterstuetzt {SCHEMA_VERSION}")

    engine = d.get("engine", "cli")
    _require(engine == "cli", f"[{tid}] nur engine='cli' ist plugin-faehig (engine='{engine}')")
    cmd = d.get("cmd")
    _require(isinstance(cmd, list) and cmd and all(isinstance(p, str) for p in cmd),
             f"[{tid}] 'cmd' muss eine nicht-leere Liste von Strings sein")

    for f in d.get("fields", []):
        _require(isinstance(f, dict) and f.get("name"), f"[{tid}] Feld ohne 'name'")
        ft = f.get("type", "text")
        _require(ft in KNOWN_FIELD_TYPES, f"[{tid}] Feld '{f['name']}': unbekannter Typ '{ft}'")
        if ft == "select":
            _require(isinstance(f.get("options"), list) and f["options"],
                     f"[{tid}] select-Feld '{f['name']}' braucht 'options'")

    req = d.get("requires")
    if req is not None:
        _require(isinstance(req, dict), f"[{tid}] 'requires' muss ein Objekt sein")
        for key in ("binaries", "env", "input_kind"):
            if key in req:
                _require(isinstance(req[key], list), f"[{tid}] requires.{key} muss eine Liste sein")

    auth = d.get("auth")
    if auth is not None:
        _require(isinstance(auth, dict), f"[{tid}] 'auth' muss ein Objekt sein")
        at = auth.get("type", "none")
        _require(at in KNOWN_AUTH_TYPES, f"[{tid}] auth.type '{at}' unbekannt")
        if at != "none":
            _require(isinstance(auth.get("secret_ref"), str) and auth["secret_ref"],
                     f"[{tid}] auth.type='{at}' braucht 'secret_ref' (Name in .env, NIE der Wert)")
            # Secret darf NIE inline stehen
            _require("secret" not in auth and "token" not in auth and "key" not in auth,
                     f"[{tid}] auth darf KEIN Secret inline enthalten — nur 'secret_ref'")
        inj = auth.get("inject_as", "env")
        _require(inj in ("env", "arg", "header", "file"), f"[{tid}] auth.inject_as '{inj}' unbekannt")

    conf = d.get("confirm")
    if conf is not None:
        _require(isinstance(conf, dict), f"[{tid}] 'confirm' muss ein Objekt sein")
        _require(conf.get("level", "none") in KNOWN_CONFIRM, f"[{tid}] confirm.level unbekannt")

    return d


def plugin_ready(d: dict) -> tuple[bool, str]:
    """Pre-Flight: ist das Tool auf diesem System einsatzbereit?

    Prueft requires.binaries (shutil.which) und requires.env (gesetzt?).
    Gibt (ready, hinweis) zurueck — Hinweis nennt das fehlende Binary/apt-Paket
    bzw. die fehlende Env-Variable, damit die UabI dem Nutzer sagen kann, was tun.
    """
    req = d.get("requires") or {}
    for b in req.get("binaries", []):
        if not shutil.which(b):
            apt = req.get("apt")
            hint = f"benoetigt '{b}'" + (f" (apt: {apt})" if apt else "")
            return False, hint
    for ev in req.get("env", []):
        if not os.environ.get(ev):
            return False, f"benoetigt Umgebungsvariable {ev} (.env)"
    auth = d.get("auth") or {}
    if auth.get("type", "none") != "none":
        ref = auth.get("secret_ref")
        if ref and not os.environ.get(ref):
            return False, f"benoetigt Secret {ref} in .env"
    return True, ""


def load_plugins(tools_dir: Path, existing_ids: set[str] | None = None) -> tuple[list[dict], list[str]]:
    """Laedt alle ``*.json`` aus ``tools_dir``.

    Fail-soft: ein kaputtes/duplikates Plugin wird mit Grund in ``warnings``
    vermerkt und uebersprungen — der Rest laedt weiter. Plugins mit einer id, die
    bereits im Code existiert (``existing_ids``), werden uebersprungen (Code gewinnt,
    damit ein Plugin keine eingebaute Engine-Funktion ueberschreibt).
    """
    existing_ids = existing_ids or set()
    out: list[dict] = []
    warnings: list[str] = []
    seen: set[str] = set()
    if not tools_dir.is_dir():
        return out, warnings
    for fn in sorted(tools_dir.glob("*.json")):
        try:
            d = json.loads(fn.read_text(encoding="utf-8"))
            validate_plugin(d)
        except (PluginError, ValueError, OSError) as e:
            warnings.append(f"{fn.name}: {e}")
            continue
        tid = d["id"]
        if tid in existing_ids:
            warnings.append(f"{fn.name}: id '{tid}' existiert bereits im Code — uebersprungen")
            continue
        if tid in seen:
            warnings.append(f"{fn.name}: id '{tid}' doppelt in tools.d — uebersprungen")
            continue
        seen.add(tid)
        d.setdefault("engine", "cli")
        d.setdefault("kind", "render")
        d["_source"] = "plugin"          # Marker: aus tools.d geladen (fuers UI/Debug)
        out.append(d)
    return out, warnings


class AuthContext:
    """Materialisiert Plugin-Auth fuer die Dauer EINES Jobs (Context-Manager).

    - secret_ref -> os.environ[ref]  (Secret bleibt im Backend, nie im JSON)
    - inject_as=env   -> liefert env-Dict-Eintrag (env_name=secret)
    - inject_as=arg   -> liefert {auth}-Substitution (z.B. "Bearer <token>")
    - inject_as=file / type=keyfile|ssh_key -> temp-Datei mit 0600, {keyfile}-Subst,
      im __exit__ zwingend geloescht (kein Key-Leak ueber Job-Dauer hinaus).

    Verwendung in _job_cli:
        with AuthContext(tooldef) as auth:
            subst.update(auth.subst); env.update(auth.env)
            ... run ...
    """

    def __init__(self, tooldef: dict):
        self.spec = tooldef.get("auth") or {}
        self.subst: dict[str, str] = {}
        self.env: dict[str, str] = {}
        self._tmpfiles: list[str] = []

    def __enter__(self) -> "AuthContext":
        at = self.spec.get("type", "none")
        if at == "none":
            return self
        ref = self.spec.get("secret_ref", "")
        secret = os.environ.get(ref, "")
        if not secret:
            # Pre-Flight haette das gefangen; defensiv hier nochmal hart.
            raise PluginError(f"Auth-Secret {ref} ist nicht gesetzt (.env)")
        inject = self.spec.get("inject_as", "env")

        if inject == "file" or at in ("keyfile", "ssh_key"):
            mode = int(self.spec.get("keyfile_mode", 0o600))
            fd, path = tempfile.mkstemp(prefix="orko_key_")
            try:
                os.write(fd, secret.encode())
            finally:
                os.close(fd)
            os.chmod(path, mode)
            self._tmpfiles.append(path)
            self.subst["{keyfile}"] = path
        elif inject == "env":
            self.env[self.spec.get("env_name", "AUTH_TOKEN")] = secret
        elif inject == "arg":
            if at == "bearer":
                self.subst["{auth}"] = f"Bearer {secret}"
            elif at == "basic":
                import base64
                user = os.environ.get(self.spec.get("user_ref", ""), "")
                token = base64.b64encode(f"{user}:{secret}".encode()).decode()
                self.subst["{auth}"] = f"Basic {token}"
            else:  # api_key / oauth2-token
                self.subst["{auth}"] = secret
        elif inject == "header":
            # Header-Wert als {auth_header} bereitstellen (z.B. fuer curl -H)
            prefix = "Bearer " if at in ("bearer", "oauth2") else ""
            self.subst["{auth_header}"] = f"{prefix}{secret}"
        return self

    def __exit__(self, *exc) -> None:
        for p in self._tmpfiles:
            try:
                os.unlink(p)
            except OSError:
                pass
        self._tmpfiles.clear()
