# orkommander — Entwickler-Targets (Owner-Direktive 2026-06-29: ENTERPRISE GRADE Gates)
# venv: ~/.venvs/orkommander  ·  Server: 127.0.0.1:7860 (ROOT-Präfix /orko/)
PY ?= $(HOME)/.venvs/orkommander/bin/python

.PHONY: help check lint typecheck js smoke compile fix run gates-baseline check-file-sizes

help:
	@echo "orkommander make-Targets:"
	@echo "  make check       — ALLE Pre-Push-Gates (compile, ruff, js, pyright, smoke)"
	@echo "  make lint        — nur ruff check"
	@echo "  make typecheck   — nur pyright-Gate (Baseline-basiert)"
	@echo "  make js          — nur node --check static/*.js"
	@echo "  make smoke       — nur HTTP-Smoke (echter Server-Boot)"
	@echo "  make compile     — nur py_compile"
	@echo "  make fix         — ruff check --fix (sichere Auto-Fixes)"
	@echo "  make run         — Dev-Server auf 127.0.0.1:7860"
	@echo "  make gates-baseline — pyright-Baseline NEU schreiben (bewusst)"
	@echo "  make check-file-sizes — Dateigroessen-Gate (SOFT, informativ, kein Push-Blocker)"

check:
	@bash scripts/check.sh

lint:
	@$(PY) -m ruff check .

typecheck:
	@$(PY) scripts/pyright_gate.py

js:
	@for f in static/*.js; do node --check "$$f" && echo "  ✓ $$f"; done

smoke:
	@$(PY) scripts/smoke.py --verbose

compile:
	@$(PY) -m py_compile $$(git ls-files '*.py')

fix:
	@$(PY) -m ruff check --fix .

run:
	@$(PY) server.py

gates-baseline:
	@$(PY) scripts/pyright_gate.py --update-baseline

check-file-sizes:
	@$(PY) scripts/check_file_sizes.py
