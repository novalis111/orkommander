# orkommander v1.0.0 — Initial Public Open-Source Release

We are thrilled to announce the initial public open-source release of **orkommander** under the **GNU AGPL-3.0-or-later** license!

**orkommander** is a self-hosted, AI-powered two-pane file manager for Linux (`Total Commander × AI`). It provides a fast, keyboard-driven navigation cockpit while securely orchestrating over 60 local Linux CLI tools (`ffmpeg`, `poppler`, `tesseract`, `rclone`, `ComfyUI/FLUX`, etc.) via context-aware right-click actions.

## 🌟 Highlights & Key Features

- **Cyber-Grimoire Two-Pane Commander**: Dual-pane layout (`photo` & `fs` tabs) with full keyboard-first control (`Space`, arrow keys, `+`/`-`/`0`, `F`, `I`, `H`, `L`, `M`, `0-5` star ratings, `P`, `X`, `G`).
- **60+ Context-Aware Right-Click Tools**:
  - **Image & AI**: Local ComfyUI/FLUX integration (`:8188`) for image generation, inpainting, outpainting, upscaling, and format conversion.
  - **PDF Powerhouse**: Searchable OCR generation (`ocrmypdf`), compression, rotation, page splitting, and image extraction (`poppler-utils`, `qpdf`).
  - **Audio/Video**: Transcription (`faster-whisper`), frame extraction, trimming, and conversion (`ffmpeg`, `HandBrake`).
  - **AI Automation**: Natural-language tool chains (`Orko-Pipeline`), smart directory summaries, and AI renaming based on content.
- **Matrix-Style Glass Photo Viewer (`photo-Viewer`)**: Single SSOT viewer featuring 1:1 pixel zoom/pan, EXIF metadata overlays, real-time RGB histograms, pixel magnifying glass, and non-destructive XMP rating/picking compatible with Lightroom.
- **Layered Navigation Cockpit (`Strg+D`)**: Quick-jump bookmarks, inline directory management, and cross-filtering across complex directory structures.
- **Declarative Security-First Plugin Engine (`tools.d/`)**: Extensible JSON tool definitions with strict pre-flight binary checks (`requires`), injection-safe command building (`shlex.quote`), and path containment against directory traversal (`../`).
- **Enterprise-Grade Pre-Push Quality Gates (`make check`)**: Fully automated test runner verifying Python syntax (`py_compile`), strict linting (`ruff`), JavaScript syntax (`node --check`), CSS `z-index` token adherence, static typing (`pyright`), and live HTTP boot smoke tests.

## 📦 Installation & Upgrade

### Python Package / Editable Install
```bash
git clone https://github.com/novalis111/orkommander.git
cd orkommander
python3 -m venv ~/.venvs/orkommander
source ~/.venvs/orkommander/bin/activate

pip install --upgrade pip
pip install -e .

cp .env.example .env
make run
```

## 🔐 Licensing

Distributed under the **GNU Affero General Public License v3.0 or later (AGPL-3.0-or-later)**.
See [`LICENSE`](file:///home/ingo/daten/Projekte/10-products/orkommander/LICENSE) for terms and [`CONTRIBUTING.md`](file:///home/ingo/daten/Projekte/10-products/orkommander/CONTRIBUTING.md) for contribution guidelines.
