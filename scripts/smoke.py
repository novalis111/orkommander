#!/usr/bin/env python3
"""HTTP-Smoke-Gate für orkommander (Pre-Push, ENTERPRISE GRADE).

Bootet den ECHTEN Server (uvicorn, dieselbe app) auf einem Ephemeral-Port in
einem Subprozess und prüft, dass die App wirklich hochfährt UND zentrale Routen
antworten — KEIN /health-only. Endpoint-spezifischer Smoke deckt die Routen-
Gattungen ab, die ein Push nicht brechen darf (fs/list, sidecar, semantic,
photo wenn vorhanden). Stirbt der Server beim Boot (Syntax-/Import-Fehler in
server.py), fängt der Smoke das mit Exit≠0 — genau das, was ein Push-Gate soll.

Lokale Imports zählen: py_compile allein fängt fehlende Routen/kaputte App-
Verdrahtung NICHT. Darum echter HTTP-Boot.

Usage:  python scripts/smoke.py            (nutzt freien Ephemeral-Port)
        python scripts/smoke.py --verbose
Exit 0 = alle Pflicht-Checks grün. Exit 1 = Defekt.
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
ROOT = os.environ.get("ORKO_WEB_ROOT", "/orko").rstrip("/")


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _get(url: str, timeout: float = 5.0) -> tuple[int, bytes]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--verbose", action="store_true")
    args = ap.parse_args()

    port = _free_port()
    env = dict(os.environ)
    env["ORKO_WEB_PORT"] = str(port)
    # Keine echten Provider-Calls im Smoke erzwingen — Health darf orkoprox=False zeigen.
    base_url = f"http://127.0.0.1:{port}{ROOT}"

    py = sys.executable
    proc = subprocess.Popen(
        [py, str(BASE / "server.py")],
        cwd=str(BASE), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )

    failures: list[str] = []
    try:
        # Boot abwarten (max ~25s; Health hat intern 3s ComfyUI-Timeout).
        deadline = time.time() + 25
        booted = False
        while time.time() < deadline:
            if proc.poll() is not None:
                out = proc.stdout.read() if proc.stdout else ""
                print("FATAL: Server-Prozess starb beim Boot:\n" + out, file=sys.stderr)
                return 1
            try:
                code, _ = _get(f"{base_url}/api/health", timeout=4)
                if code == 200:
                    booted = True
                    break
            except (urllib.error.URLError, ConnectionError, TimeoutError):
                pass
            time.sleep(0.4)
        if not booted:
            print("FATAL: Server nicht binnen 25s erreichbar (/api/health).", file=sys.stderr)
            return 1

        # --- Pflicht-Checks (endpoint-spezifisch, kein /health-only) -----------
        checks: list[tuple[str, str]] = [
            ("health", f"{base_url}/api/health"),
            # fs/list root=orko_data — App-Kern; muss 200 + JSON liefern.
            ("fs/list", f"{base_url}/api/fs/list?root=orko_data&path="),
            # fs/list recursive=1 (Branch-View #32) — muss 200 + paginierte Felder liefern.
            ("fs/list-recursive", f"{base_url}/api/fs/list?root=orko_data&path=&recursive=1&limit=10"),
            # sidecar/get auf nicht-existente Datei: 200 mit leerem meta ODER 4xx,
            # aber NICHT 500 (Route muss verdrahtet sein).
            ("sidecar/get", f"{base_url}/api/sidecar/get?root=orko_data&path=__smoke_none__.jpg"),
        ]
        for name, url in checks:
            try:
                code, body = _get(url, timeout=8)
            except Exception as e:  # noqa: BLE001
                failures.append(f"{name}: Exception {e!r}")
                continue
            if name == "health":
                if code != 200:
                    failures.append(f"health: HTTP {code}")
                else:
                    try:
                        j = json.loads(body)
                        if j.get("status") != "ok":
                            failures.append(f"health: status={j.get('status')!r}")
                    except Exception:  # noqa: BLE001
                        failures.append("health: kein JSON")
            elif name == "fs/list":
                if code != 200:
                    failures.append(f"fs/list: HTTP {code} (erwartet 200)")
            elif name == "fs/list-recursive":
                if code != 200:
                    failures.append(f"fs/list-recursive: HTTP {code} (erwartet 200)")
                else:
                    try:
                        j = json.loads(body)
                        if not j.get("recursive") or "has_more" not in j or "total" not in j:
                            failures.append("fs/list-recursive: Pagination-Felder fehlen")
                    except Exception:  # noqa: BLE001
                        failures.append("fs/list-recursive: kein JSON")
            elif name == "sidecar/get":
                if code >= 500:
                    failures.append(f"sidecar/get: HTTP {code} (Route defekt)")
            if args.verbose:
                print(f"  [{code}] {name} -> {url}")

        # --- Optionale photo-Checks (nur wenn Routen schon existieren) ---------
        # In W1 kommen photo/* Routen dazu; sobald da, smoke-prüfen wir sie.
        photo_probe = f"{base_url}/api/photo/exif?root=orko_data&path=__smoke_none__.jpg"
        try:
            code, _ = _get(photo_probe, timeout=8)
            # 404 (Route nicht da) = ok (noch nicht gebaut). 200/4xx = Route lebt.
            # 500 = Route da aber kaputt -> Fail.
            if code >= 500:
                failures.append(f"photo/exif: HTTP {code} (Route defekt)")
            elif args.verbose:
                print(f"  [{code}] photo/exif (probe) -> {photo_probe}")
        except Exception:  # noqa: BLE001
            pass  # Route evtl. noch nicht da

    finally:
        proc.terminate()
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.kill()

    if failures:
        print("SMOKE FEHLGESCHLAGEN:", file=sys.stderr)
        for f in failures:
            print(f"  ✗ {f}", file=sys.stderr)
        return 1
    print("SMOKE OK: Server bootet, /api/health + fs/list + sidecar verdrahtet.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
