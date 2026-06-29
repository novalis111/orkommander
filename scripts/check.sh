#!/usr/bin/env bash
# Pre-Push-Gate-Runner für orkommander (ENTERPRISE GRADE, Owner-Direktive 2026-06-29).
# Reihenfolge schnell->langsam, früher Abbruch. KEIN --no-verify je.
#   1. py_compile  — alle .py syntaktisch valide
#   2. ruff check  — Lint (echte Defekte; Stil-Konvention bewusst ausgenommen)
#   3. node --check — JS-Syntax static/*.js (kein toter Pane-Code im Push)
#   4. z-index-SSOT — kein rohes z-index:<zahl> in app.css (nur var(--z-*); #31)
#   5. pyright-Gate — keine NEUEN Typfehler ggü. Baseline
#   6. smoke       — echter Server-Boot + endpoint-spezifische Routen (kein /health-only)
set -uo pipefail
cd "$(dirname "$0")/.." || exit 2
ROOT_DIR="$(pwd)"

# venv-Python bevorzugen (ruff/pyright liegen dort).
PY="${ORKO_PY:-$HOME/.venvs/orkommander/bin/python}"
[ -x "$PY" ] || PY="$(command -v python3)"

RUFF="$($PY -c 'import shutil,sys; print(shutil.which("ruff") or "")' 2>/dev/null)"
[ -n "$RUFF" ] && RUFF=("$RUFF") || RUFF=("$PY" -m ruff)

fail=0
step() { printf '\n\033[1m▸ %s\033[0m\n' "$1"; }
ok()   { printf '  \033[32m✓ %s\033[0m\n' "$1"; }
bad()  { printf '  \033[31m✗ %s\033[0m\n' "$1"; fail=1; }

# 1. py_compile -------------------------------------------------------------
step "py_compile (alle .py)"
# getrackte + neu hinzugekommene (staged/untracked) .py, ohne __pycache__/vendor.
mapfile -t PYFILES < <(
  { git ls-files '*.py'; git ls-files --others --exclude-standard '*.py'; } 2>/dev/null \
    | sort -u | grep -vE '(^|/)(__pycache__|static/vendor)/' \
    || find . -name '*.py' -not -path './__pycache__/*'
)
if "$PY" -m py_compile "${PYFILES[@]}" 2>/tmp/orko_pycompile.err; then
  ok "py_compile (${#PYFILES[@]} Dateien)"
else
  bad "py_compile fehlgeschlagen:"; cat /tmp/orko_pycompile.err
fi

# 2. ruff check -------------------------------------------------------------
step "ruff check (Lint)"
if "${RUFF[@]}" check "$ROOT_DIR" 2>/tmp/orko_ruff.err; then
  ok "ruff check"
else
  bad "ruff check fand Probleme:"; cat /tmp/orko_ruff.err
fi

# 3. node --check static/*.js ----------------------------------------------
step "node --check (JS-Syntax)"
if command -v node >/dev/null 2>&1; then
  jsfail=0
  for f in static/*.js; do
    [ -e "$f" ] || continue
    if ! node --check "$f" 2>/tmp/orko_js.err; then
      bad "JS-Syntaxfehler in $f:"; cat /tmp/orko_js.err; jsfail=1
    fi
  done
  [ "$jsfail" = 0 ] && ok "node --check (static/*.js)"
else
  bad "node nicht gefunden — JS-Syntax-Gate kann nicht laufen"
fi

# 4. z-index-SSOT ----------------------------------------------------------
# Wiederkehrender Owner-Frust: z-index-Bugs (Overlay X hinter Y), weil rohe Zahlen
# über die ganze app.css verstreut waren. SSOT = :root-Variablen --z-* (klar gestaffelt).
# Dieses Gate verbietet rohes numerisches z-index in app.css — erlaubt sind NUR
# var(--z-*)-Referenzen und die Variablen-DEFINITIONEN selbst (--z-name:<zahl>;).
step "z-index-SSOT (nur var(--z-*) in app.css)"
CSS="static/app.css"
if [ -f "$CSS" ]; then
  # Rohes z-index mit Zahl (z-index:90). Variablen-Defs (--z-x:90;) matchen NICHT,
  # da ihnen kein 'z-index:' vorausgeht. Kommentar-Zeilen mit '*' ignorieren wir nicht
  # extra — relevant ist nur die Property-Schreibweise 'z-index:<zahl>'.
  if zraw="$(grep -nE 'z-index[[:space:]]*:[[:space:]]*[0-9]' "$CSS")"; then
    bad "rohes numerisches z-index in $CSS (nutze var(--z-*), SSOT in :root):"
    printf '%s\n' "$zraw" | sed 's/^/    /'
  else
    nvar="$(grep -cE 'z-index[[:space:]]*:[[:space:]]*var\(--z-' "$CSS" || true)"
    ok "z-index-SSOT ($nvar Referenzen, 0 rohe Werte)"
  fi
else
  ok "z-index-SSOT (kein $CSS — übersprungen)"
fi

# 5. pyright-Gate -----------------------------------------------------------
step "pyright-Gate (keine neuen Typfehler)"
if "$PY" scripts/pyright_gate.py; then
  ok "pyright-Gate"
else
  bad "pyright-Gate: neue Typfehler"
fi

# 6. Smoke ------------------------------------------------------------------
step "smoke (Server-Boot + Routen)"
if "$PY" scripts/smoke.py; then
  ok "smoke"
else
  bad "smoke fehlgeschlagen"
fi

echo
if [ "$fail" = 0 ]; then
  printf '\033[1;32m═══ ALLE GATES GRÜN ═══\033[0m\n'
else
  printf '\033[1;31m═══ GATES ROT — Push blockiert ═══\033[0m\n'
fi
exit "$fail"
