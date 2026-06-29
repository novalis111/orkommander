#!/usr/bin/env python3
"""pyright-Gate mit Baseline für orkommander (Pre-Push, ENTERPRISE GRADE).

Politik: NEUE Typfehler blocken den Push, der dokumentierte Bestand nicht.
Der Vanilla-W0-Bestand hat eine Reihe von pyright-Stub-False-Positives
(urllib.error-Submodul, PIL.Image.LANCZOS, dynamisch getypte Plugin-Dicts).
Die als Block-Gate auf 0 zu zwingen hieße, den ganzen Bestand mit
Suppress-Kommentaren zu fluten — kein echter Qualitätsgewinn.

Stattdessen: Baseline der Fehler-FINGERPRINTS (datei::rule::message, OHNE
Zeilennummer, damit Verschiebungen durch neuen Code nicht fälschlich auslösen).
Kommt ein Fingerprint dazu, der nicht in der Baseline steht -> Exit 1.
Verschwindet einer -> nur Hinweis (Baseline kann verschlankt werden).

Baseline neu schreiben (bewusst, nach Bestands-Cleanup):
    python scripts/pyright_gate.py --update-baseline
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from collections import Counter
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
BASELINE = BASE / "scripts" / "pyright_baseline.json"


def _fingerprint(d: dict) -> str:
    fn = Path(d["file"]).name
    rule = d.get("rule", "?")
    # Nur erste Zeile der Message, Zahlen normalisiert (Stub-Versionen variieren).
    msg = d["message"].split("\n")[0].strip()
    return f"{fn}::{rule}::{msg}"


def _run_pyright() -> list[dict]:
    py = sys.executable
    proc = subprocess.run(
        [py, "-m", "pyright", "--outputjson"],
        cwd=str(BASE), capture_output=True, text=True,
    )
    if not proc.stdout.strip():
        print("pyright lieferte keine JSON-Ausgabe:\n" + proc.stderr, file=sys.stderr)
        sys.exit(2)
    data = json.loads(proc.stdout)
    return [x for x in data.get("generalDiagnostics", []) if x.get("severity") == "error"]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--update-baseline", action="store_true")
    args = ap.parse_args()

    errors = _run_pyright()
    current = Counter(_fingerprint(e) for e in errors)

    if args.update_baseline:
        BASELINE.write_text(
            json.dumps({k: current[k] for k in sorted(current)}, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        print(f"Baseline geschrieben: {len(current)} Fingerprints, {sum(current.values())} Fehler.")
        return 0

    if not BASELINE.exists():
        print("Keine Baseline — erst `python scripts/pyright_gate.py --update-baseline`.", file=sys.stderr)
        return 2
    baseline = Counter(json.loads(BASELINE.read_text(encoding="utf-8")))

    # NEU = Fingerprint, dessen Count die Baseline übersteigt.
    new: list[str] = []
    for fp, n in current.items():
        if n > baseline.get(fp, 0):
            new.append(f"  ✗ (+{n - baseline.get(fp, 0)}) {fp}")

    if new:
        print("pyright-GATE: NEUE Typfehler (nicht in Baseline):", file=sys.stderr)
        for line in sorted(new):
            print(line, file=sys.stderr)
        print("\nFix die neuen Fehler ODER (bewusst) `--update-baseline`.", file=sys.stderr)
        return 1

    fixed = sum(baseline.values()) - sum(min(current.get(k, 0), v) for k, v in baseline.items())
    msg = f"pyright-GATE OK: keine neuen Typfehler (Baseline {sum(baseline.values())})."
    if fixed > 0:
        msg += f" {fixed} Bestandsfehler behoben — Baseline kann verschlankt werden."
    print(msg)
    return 0


if __name__ == "__main__":
    sys.exit(main())
