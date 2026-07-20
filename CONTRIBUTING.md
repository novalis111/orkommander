# Contributing to orkommander

Thank you for considering a contribution! This document covers how to set up your local development environment, run the pre-push gates, and submit a pull request.

---

## Prerequisites

- **Python 3.11** or newer
- **Node.js** (for JavaScript syntax validation via `node --check`)
- **Linux CLI Tools** (optional, for testing specific features):
  - `poppler-utils`, `qpdf`, `ghostscript`, `ocrmypdf`, `img2pdf` (PDF tools)
  - `tesseract-ocr`, `tesseract-ocr-deu` (OCR)
  - `ffmpeg` (Audio/Video)
  - `rclone`, `fuse3` (Cloud-Mounts)
  - `udisks2`, `gvfs` (USB and SMB network mounts)

---

## Dev Setup

```bash
# Clone the repository
git clone https://github.com/novalis111/orkommander.git
cd orkommander

# Create and activate a virtual environment
python3 -m venv .venv
source .venv/bin/activate   # Linux/macOS

# Install in editable mode along with dev dependencies
pip install --upgrade pip
pip install -e ".[dev]"
```

Copy the example configuration:
```bash
cp .env.example .env
# Edit .env as needed for local testing
```

Start the server locally:
```bash
make run
# or directly:
python server.py
# Server binds to http://127.0.0.1:7860
```

---

## Running the Pre-Push Gates (`make check`)

We enforce strict pre-push quality gates (`ENTERPRISE GRADE`). Before pushing any branch or opening a PR, you **must** ensure `make check` passes:

```bash
make check
```

This runs the full test suite (`scripts/check.sh`):
1. **`py_compile`**: Syntactic validation of all `.py` files.
2. **`ruff check`**: Fast, strict linting.
3. **`node --check`**: Syntax verification across all `static/*.js` files.
4. **`z-index-SSOT`**: Verifies that all `z-index` rules in `static/app.css` reference `:root` CSS variables (`--z-*`) rather than raw numbers.
5. **`pyright-Gate`**: Baseline-checked static type verification.
6. **`smoke`**: Live server boot and route verification (`scripts/smoke.py`).

---

## Linting and Formatting

We use [ruff](https://docs.astral.sh/ruff/) for Python code linting and formatting.

```bash
make lint          # Run ruff check
make fix           # Run ruff check --fix (safe auto-fixes)
```

### Code Style Rules
- **Line length:** 110 characters (configured in `pyproject.toml`).
- **Target:** Python 3.11+ (`py311`).
- **KISS & Compact Style:** Compact statements (`server.py` boilerplate) are allowed where they improve scannability, but must strictly conform to existing lint guidelines.
- **SSOT for `z-index`:** Never write raw `z-index: 99;` in CSS. Always define and use `--z-*` tokens in `static/app.css`.

---

## Pull Request Process

1. Fork the repository and create a feature/bugfix branch from `main`.
2. Make your changes and test locally (`make check`).
3. Ensure no secrets, internal paths, or PII are committed (`.env`, SSH keys, absolute local paths).
4. Open a PR against `main` describing the changes and motivation clearly.
5. All CI checks must pass before a review/merge.

---

## License & Licensing Terms

This project is licensed under the **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)**.
By contributing, you agree that your contributions will be licensed under the same AGPL-3.0 license terms.
