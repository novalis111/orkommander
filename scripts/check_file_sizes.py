#!/usr/bin/env python3
"""Dateigroessen-Gate (SOFT) — orkommander.

Warnt vor zu grossen Dateien, damit sie LLM-Context und Review-Qualitaet nicht
sprengen (Richtwerte: ~/llm_foo/compendium/domains/app-architecture/FILE_SIZE_BEST_PRACTICES.md).
Exit-Code bleibt 0 (Soft-Gate) bis der Bestand aufgeraeumt ist — siehe Backlog-Eintrag.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Richtwerte je Datei-Klasse. Reihenfolge = Praezedenz (erster Treffer gewinnt).
LIMITS: list[tuple[str, int]] = [
    ("server.py", 400),  # API-Router-aequivalent in orkommander
    ("static/*.js", 400),  # Frontend-Logik (kein React hier -> Default-JS-Richtwert)
    ("*.py", 300),  # Service-/Modul-Dateien
    ("*.css", 500),
]
SKIP_DIRS = {"static/vendor", "_worktrees", "__pycache__", ".git"}


def classify(rel: str) -> int | None:
    for pattern, limit in LIMITS:
        if "/" in pattern:
            prefix, suffix = pattern.split("*", 1)
            if rel.startswith(prefix.rstrip("*")) and rel.endswith(suffix):
                return limit
        elif Path(rel).match(pattern):
            return limit
    return None


def tracked_files() -> list[str]:
    out = subprocess.run(
        ["git", "ls-files", "*.py", "*.js", "*.css"],
        cwd=ROOT, capture_output=True, text=True, check=True,
    )
    return [line for line in out.stdout.splitlines() if line.strip()]


def main() -> int:
    violations: list[tuple[str, int, int]] = []
    for rel in tracked_files():
        if any(rel.startswith(d) for d in SKIP_DIRS):
            continue
        limit = classify(rel)
        if limit is None:
            continue
        path = ROOT / rel
        try:
            lines = sum(1 for _ in path.open("r", encoding="utf-8", errors="replace"))
        except OSError:
            continue
        if lines > limit:
            violations.append((rel, lines, limit))

    if not violations:
        print("check-file-sizes: keine Ueberschreitungen.")
        return 0

    violations.sort(key=lambda v: v[1] - v[2], reverse=True)
    print(f"check-file-sizes (SOFT — informativ, kein Push-Blocker): {len(violations)} Datei(en) ueber Richtwert\n")
    for rel, lines, limit in violations:
        print(f"  {rel}: {lines} Zeilen (Richtwert {limit})")
    print(
        "\nRichtwerte + Split-Strategien: "
        "~/llm_foo/compendium/domains/app-architecture/FILE_SIZE_BEST_PRACTICES.md\n"
        "Aktion: NICHT sofort blockierend. Bei naechster grosser Aenderung an einer "
        "der Dateien oben: Split erwaegen statt weiter wachsen lassen."
    )
    return 0  # Soft-Gate: informativ, blockiert den Push nicht.


if __name__ == "__main__":
    sys.exit(main())
