# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-07-20

Initial public open-source release of **orkommander** under the **GNU AGPL-3.0-or-later** license.
A self-hosted, AI-assisted two-pane file manager (Total Commander × AI) for Linux.

### Added
- **Two-Pane File Commander (`photo` & `fs` Cockpits)** — Norton/Total-Commander-style dual navigation with instant keyboard-first controls (Space, Arrow keys, `+`/`-`/`0`, `F`, `I`, `H`, `L`, `M`, `0-5` ratings, `P`, `X`, `G`).
- **AI Right-Click Action Pipeline** — Context-aware AI operations directly from the file tree:
  - Image editing and generation via local ComfyUI/FLUX integration (`:8188`).
  - OCR extraction via `tesseract-ocr` (`tesseract-ocr-deu`).
  - Audio and video transcription (`ffmpeg` + Whisper / ASR proxy).
  - Smart content-based renaming and directory organization.
  - Voice dictation microphone inside chat and agent spawn modals.
- **Matrix-Style Glass Photo Viewer (`photo-Viewer`)** — Single SSOT viewer with EXIF metadata overlay, RGB histogram, 1:1 pixel zoom/pan, rating filter, and pin-able tool groups (`--pv-strip-h`).
- **Layered Navigation Cockpit (`Strg+D`)** — Favorite directories, inline-CRUD, cross-filtering, and keyboard-agnostic layer traversal.
- **Enterprise-Grade Pre-Push Quality Gates (`make check`)** — Comprehensive verification suite (`scripts/check.sh`):
  - `py_compile` for syntax across all Python files.
  - `ruff check` for fast, strict Python linting (`[tool.ruff]`).
  - `node --check` for JavaScript syntax across `static/*.js`.
  - `z-index-SSOT` check prohibiting raw numeric `z-index` values in CSS (enforcing `--z-*` tokens).
  - `pyright-Gate` baseline-checked static typing (`[tool.pyright]`).
  - `smoke` live HTTP boot and route checks (`scripts/smoke.py`).
- **PWA Support (Wave 0)** — Standalone installation (`Strg+W`) with enterprise-grade manifest.
- **Plugin Loader & Sidecar Architecture** — Declarative tool plugins (`tools.d/*.json`) with `_job_cli` execution engine and security containment preventing path traversal (`../`).
- **OSS Standardization & GitHub CI/CD** — Canonical GNU AGPL-3.0 licensing, automated CI workflow (`ci.yml`) with Trivy security/secret scanning, automated GitHub releases (`release.yml`) with Syft SBOM generation (`spdx-json`), and `CONTRIBUTING.md`.

### Changed
- **SSOT Lightbox Consolidation** — Removed legacy lightboxes and consolidated on `photo-Viewer` as the sole SSOT.
- **CSS `z-index` SSOT** — Migrated all ad-hoc numeric `z-index` properties to structured `:root` variables (`--z-*`) to eliminate overlay collisions.
- **Privacy & Security Scrub** — Scrubbed internal user paths (`/home/...`) and personal names across all tool plugins (`tools.d/*.json`), static scripts (`static/commander.js`), documentation (`SETUP.md`, `docs/ideas/`), and configuration.

### Fixed
- Fixed focus guards, modal bubbling, and keyboard interaction in `Strg+D` dialogs and context menus.
- Fixed layout clipping and Mosaik stack overflows above the filmstrip (`height: 100%`).
- Fixed thumbnail generation, image title display, and progress timeout tracking in AI image editing tools.
- Fixed single-source-of-truth variable propagation (`--pv-strip-h` on root).
