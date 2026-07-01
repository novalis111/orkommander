#!/usr/bin/env python3
"""orkommander — lokales Quick-Tools-Cockpit (self-hosted Dateimanager).

KISS-Plattform, erweiterbar ueber eine Tool-Registry (TOOLS unten): jede
Faehigkeit ist EIN Eintrag, kein neuer Code. Heute: flux txt2img/img2img,
agy-Bildgen, Upscale, Text-Dump. Morgen: neue Kachel = neuer Registry-Eintrag.

Nur lokales Netz, KEIN Auth (bewusst, Heimnetz). Bild-Jobs sind asynchron
(60-80s) — Frontend pollt /api/job/{id}.

Start:  ~/.venvs/orko-web/bin/python server.py   (oder via systemd)
Proxy:  Caddy/nginx -> http://127.0.0.1:7860/  (Pfad-Präfix optional, z.B. /orko/)
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import secrets as _secrets
import shlex
import shutil
import time
import uuid
from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles

from plugin_loader import AuthContext, load_plugins, plugin_ready

# --- Pfade -----------------------------------------------------------------
BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
HOME = Path.home()


def _load_env() -> None:
    """Lädt BASE/.env in os.environ (SSOT für Provider-Keys: ORKOPROX, LV_*, …).
    Eigener Parser → keine Dependency, funktioniert unter systemd UND beim Dev-Start.
    Setzt nur Variablen, die nicht schon in der Umgebung stehen (Umgebung gewinnt)."""
    envf = BASE / ".env"
    if not envf.exists():
        return
    for line in envf.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        k, v = k.strip(), v.strip().strip('"').strip("'")
        if k and k not in os.environ:
            os.environ[k] = v


_load_env()
FLUX = HOME / "daten/Projekte/orko/tools/imagegen/flux_cli.py"
VENV_PY = HOME / ".venvs/comfyui/bin/python"
AGY = HOME / ".local/bin/agy"
# orko_data = Default-Heimat des Orkommander (KONFIGURIERBAR via ORKO_DATA_DIR).
# Nextcloud-gesynct "on top", aber der User kann den Pfad frei setzen — nicht festgenagelt.
ORKO_DATA = Path(os.environ.get("ORKO_DATA_DIR", str(HOME / "nextcloud/orkommander"))).expanduser()
RENDER_DIR = ORKO_DATA / "renders"          # erzeugte Bilder (flux/agy) — in der Heimat
OUT_DIR = ORKO_DATA / ".orko_web"           # interne Web-Daten (versteckt)
UPLOAD_DIR = OUT_DIR / "_uploads"
DUMP_DIR = ORKO_DATA / "notizen"            # Notizen/Dumps sichtbar in der Heimat
INBOX_DIR = HOME / "nextcloud/inbox/orko_baskets"   # Melanies Pakete fuer Orko (bleibt inbox)
for d in (ORKO_DATA, OUT_DIR, RENDER_DIR, UPLOAD_DIR, DUMP_DIR, INBOX_DIR):
    d.mkdir(parents=True, exist_ok=True)

# Unter welchem Pfad-Praefix laeuft die App hinter Caddy?
ROOT = os.environ.get("ORKO_WEB_ROOT", "/orko").rstrip("/")

# --- orkoprox (LLM-Proxy, EU-AI-Act-SSOT) ----------------------------------
# Credentials aus orko-web/.env (gitignored). orkoprox = Nachfolger tc-llm-proxy,
# OpenAI-kompatibel. Endpoint via .env (LLM_BASE_URL/ORKOPROX_URL) — KEINE interne URL im Code.
def _load_env_file(path: Path) -> None:
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip())


_load_env_file(BASE / ".env")
ORKOPROX_URL = os.environ.get("ORKOPROX_URL", "").rstrip("/")
ORKOPROX_KEY = os.environ.get("ORKOPROX_API_KEY", "")
ORKOPROX_MODEL = os.environ.get("ORKOPROX_MODEL", "chat")
ORKOPROX_WHISPER_MODEL = os.environ.get("ORKOPROX_WHISPER_MODEL", "whisper-1")
# OneTimeSecret: einmal-lesbarer Link für sensiblen Text. Default öffentlicher Dienst,
# self-hosted via OTS_BASE_URL. Account-Auth optional (anonyme API geht ohne).
OTS_BASE_URL = os.environ.get("OTS_BASE_URL", "https://onetimesecret.com").rstrip("/")
OTS_USER = os.environ.get("OTS_USER", "")
OTS_API_KEY = os.environ.get("OTS_API_KEY", "")


def _orkoprox_urlopen(req, timeout: int, attempts: int = 3):
    """Gemeinsamer Low-Level-Aufruf mit Retry bei Netzwerkfehlern (URLError) — DRY-Basis
    fuer alle orkoprox_*-Funktionen, damit Netzwerk-Robustheit konsistent ist (nicht nur
    beim Embedding-Call, der das urspruenglich als einziger hatte)."""
    import urllib.request
    last_err: Exception | None = None
    for _attempt in range(attempts):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read())
        except urllib.error.URLError as e:
            last_err = e
    if last_err is not None:
        raise last_err
    raise RuntimeError("orkoprox-Aufruf fehlgeschlagen (kein Fehler erfasst)")


def orkoprox_chat(messages: list[dict], model: str | None = None,
                  timeout: int = 120, max_tokens: int | None = None) -> str:
    """Wiederverwendbarer LLM-Chat-Call (OpenAI-kompatibel, Provider via .env).
    DRY-Basis fuer Text-Tools (Zusammenfassen/Uebersetzen/Agent-Edit/Doc-Q&A).
    KEINE Abhaengigkeit von orkoprox als Produkt — generischer Endpunkt."""
    if not ORKOPROX_URL or not ORKOPROX_KEY:
        raise RuntimeError("LLM-Endpoint nicht konfiguriert (orko-web/.env fehlt?).")
    import urllib.request
    payload = {"model": model or ORKOPROX_MODEL, "messages": messages}
    if max_tokens:
        payload["max_tokens"] = max_tokens
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        f"{ORKOPROX_URL}/v1/chat/completions", data=body,
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {ORKOPROX_KEY}"})
    data = _orkoprox_urlopen(req, timeout)
    return data["choices"][0]["message"]["content"]


def orkoprox_transcribe(audio: bytes, filename: str, language: str = "de",
                        model: str | None = None, timeout: int = 180) -> str:
    """Whisper-Transkription über denselben OpenAI-kompatiblen Proxy (.env, OSS-sicher).
    OVH whisper-large-v3-turbo via /v1/audio/transcriptions. Provider-URL aus ORKOPROX_URL."""
    if not ORKOPROX_URL or not ORKOPROX_KEY:
        raise RuntimeError("LLM-Endpoint nicht konfiguriert (orko-web/.env fehlt?).")
    import urllib.request
    # Multipart/form-data von Hand (keine requests-Dependency nötig)
    boundary = "----orko" + uuid.uuid4().hex
    parts = []
    parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\n{model or ORKOPROX_WHISPER_MODEL}\r\n")
    if language:
        parts.append(f"--{boundary}\r\nContent-Disposition: form-data; name=\"language\"\r\n\r\n{language}\r\n")
    pre = ("".join(parts) +
           f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
           f"Content-Type: application/octet-stream\r\n\r\n").encode()
    body = pre + audio + f"\r\n--{boundary}--\r\n".encode()
    req = urllib.request.Request(
        f"{ORKOPROX_URL}/v1/audio/transcriptions", data=body,
        headers={"Content-Type": f"multipart/form-data; boundary={boundary}",
                 "Authorization": f"Bearer {ORKOPROX_KEY}"})
    data = _orkoprox_urlopen(req, timeout)
    return (data.get("text") or "").strip()


def orkoprox_embed(texts: list[str], model: str = "embed",
                   timeout: int = 120, batch: int = 32) -> list[list[float]]:
    """Embeddings über denselben OpenAI-kompatiblen Proxy (.env, OSS-sicher, EU/DSGVO).
    OVH bge-multilingual-gemma2 (3584-dim) via /v1/embeddings. DRY-Basis für semantische
    Suche (Datei-/Foto-Index). Batcht die Eingabe; gibt Vektoren in Eingabe-Reihenfolge.
    KEINE Abhängigkeit von orkoprox als Produkt — generischer Endpunkt."""
    if not ORKOPROX_URL or not ORKOPROX_KEY:
        raise RuntimeError("LLM-Endpoint nicht konfiguriert (orko-web/.env fehlt?).")
    if not texts:
        return []
    import urllib.request
    out: list[list[float]] = []
    for i in range(0, len(texts), batch):
        chunk = texts[i:i + batch]
        body = json.dumps({"model": model, "input": chunk}).encode()
        req = urllib.request.Request(
            f"{ORKOPROX_URL}/v1/embeddings", data=body,
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {ORKOPROX_KEY}"})
        data = _orkoprox_urlopen(req, timeout)
        rows = sorted(data.get("data", []), key=lambda d: d.get("index", 0))
        out.extend([d["embedding"] for d in rows])
    return out


def orkoprox_vision(image: bytes, prompt: str, mime: str = "image/jpeg",
                    model: str = "vision_x", timeout: int = 120,
                    max_tokens: int | None = None) -> str:
    """Bildverstehen (Caption/Tags/OCR) über den OpenAI-kompatiblen Proxy (.env, EU/DSGVO).
    OVH Qwen2.5-VL-72B via /v1/chat/completions mit base64-image-Message. Speist
    Vision-Tagging + Foto-Suche. Bild verlässt nie das LAN außer zum EU-Proxy."""
    if not ORKOPROX_URL or not ORKOPROX_KEY:
        raise RuntimeError("LLM-Endpoint nicht konfiguriert (orko-web/.env fehlt?).")
    import base64
    import urllib.request
    b64 = base64.b64encode(image).decode()
    content = [
        {"type": "text", "text": prompt},
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
    ]
    payload: dict = {"model": model, "messages": [{"role": "user", "content": content}]}
    if max_tokens:
        payload["max_tokens"] = max_tokens
    body = json.dumps(payload).encode()
    req = urllib.request.Request(
        f"{ORKOPROX_URL}/v1/chat/completions", data=body,
        headers={"Content-Type": "application/json",
                 "Authorization": f"Bearer {ORKOPROX_KEY}"})
    data = _orkoprox_urlopen(req, timeout)
    return data["choices"][0]["message"]["content"]


# ── Agent-Edit-Aktionen (datengetrieben, analog TOOLS) ──
# Jede Aktion: System-Disziplin + Anweisung + Tier + Output-Ziel.
AGENT_ACTIONS = {
    "rewrite": {
        "label": "Umformulieren", "tier": "compose", "output": "inplace",
        "system": "Du bist ein Text-Editor. Gib NUR den überarbeiteten Text selbst aus — "
                  "exakt so, wie er in der Datei stehen soll. VERBOTEN: einleitende Sätze "
                  "('Hier ist…', 'Klar,…'), abschließende Erklärungen ('Ich habe…'), "
                  "Code-Fences (```), umschließende --- Trennlinien. Nur der reine Inhalt.",
        "instruction": "Formuliere den folgenden Text klarer und flüssiger, behalte Aussage und Sprache bei.",
    },
    "extend": {
        "label": "Erweitern", "tier": "compose", "output": "inplace",
        "system": "Du erweiterst den Text. Gib AUSSCHLIESSLICH den vollständigen erweiterten "
                  "Text zurück — keine Erklärung, keine Code-Fences.",
        "instruction": "Führe den folgenden Text im selben Stil sinnvoll weiter / baue ihn aus.",
    },
    "summarize": {
        "label": "Zusammenfassen", "tier": "long_context", "output": "newfile", "suffix": ".summary.md",
        "system": "Du fasst zusammen. Gib AUSSCHLIESSLICH die Zusammenfassung als Markdown zurück.",
        "instruction": "Fasse den folgenden Text prägnant zusammen (Kernpunkte als Markdown).",
    },
    "newfile": {
        "label": "Neue Datei aus Beschreibung", "tier": "compose", "output": "newfile", "suffix": ".md",
        "system": "Du erstellst ein neues Markdown-Dokument. Gib AUSSCHLIESSLICH den "
                  "Dokument-Inhalt als Markdown zurück.",
        "instruction": "Erstelle ein neues Markdown-Dokument gemäß dieser Beschreibung:",
    },
    "shorten": {
        "label": "Kürzen", "tier": "compose", "output": "inplace",
        "system": "Du bist ein Text-Editor. Gib NUR den gekürzten Text selbst aus — keine Vorrede, "
                  "keine Erklärung, keine Code-Fences, keine --- Trennlinien.",
        "instruction": "Kürze den folgenden Text auf das Wesentliche, behalte Aussage und Sprache bei.",
    },
    "prompt": {
        "label": "Frag Orko", "tier": "compose", "output": "inplace",
        "system": "Du bist ein Text-Editor. Gib NUR den bearbeiteten Text selbst aus — keine Vorrede, "
                  "keine Erklärung, keine Code-Fences, keine --- Trennlinien.",
        "instruction": "Wende die folgende Anweisung des Nutzers auf den Text an:",
    },
}

# --- Tool-Registry (HIER erweitern — eine Kachel = ein Eintrag) ------------
# kind: "render" (Bild raus), "text" (Text rein/raus), "dump" (Ablage)
TOOLS = [
    {
        "id": "flux_txt2img",
        "icon": "🦊",
        "title": "Bild aus Text",
        "subtitle": "FLUX · txt2img · enterprise",
        "kind": "render",
        "fields": [
            {"name": "prompt", "type": "textarea", "label": "Was soll Orko malen?",
             "placeholder": "a majestic fox in a misty autumn forest, cinematic, highly detailed"},
            {"name": "quality", "type": "select", "label": "Qualität",
             "options": ["Standard", "Schnell", "Maximal (Hi-Res-Refine)"]},
            {"name": "aspect", "type": "select", "label": "Format",
             "options": ["Quadrat 1:1", "Quer 3:2", "Hoch 2:3", "Breit 16:9"]},
            {"name": "count", "type": "number", "label": "Anzahl Bilder", "default": 1},
            {"name": "seed", "type": "text", "label": "Seed (leer = zufällig, fest = reproduzierbar)",
             "placeholder": "leer lassen für Zufall"},
        ],
        "engine": "flux",
    },
    {
        "id": "kontext",
        "icon": "🪄",
        "title": "Bild bearbeiten (Anweisung)",
        "subtitle": "FLUX-Kontext · sag was geändert werden soll",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "file", "label": "Bild"},
            {"name": "prompt", "type": "textarea", "label": "Was soll geändert werden?",
             "placeholder": "z.B. setz ihm einen Zylinder auf · mach den Hintergrund zu einem Strand · entferne die Person rechts"},
        ],
        "engine": "kontext",
    },
    {
        "id": "flux_img2img",
        "icon": "🖼️",
        "title": "Bild aus Bild",
        "subtitle": "FLUX · img2img · enterprise",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "multifile", "label": "Ausgangsbild(er)"},
            {"name": "prompt", "type": "textarea", "label": "Was ändern?",
             "placeholder": "more fog, golden hour, painterly"},
            {"name": "strength", "type": "range", "label": "Stärke (0=nah am Original)",
             "min": 0.2, "max": 0.9, "step": 0.05, "default": 0.55},
            {"name": "quality", "type": "select", "label": "Qualität",
             "options": ["Standard", "Schnell", "Maximal (Hi-Res-Refine)"]},
        ],
        "engine": "flux",
    },
    {
        "id": "agy_image",
        "icon": "✨",
        "title": "Premium-Bild (agy)",
        "subtitle": "Nano Banana Pro · bester Text-im-Bild",
        "kind": "render",
        "fields": [
            {"name": "prompt", "type": "textarea", "label": "Beschreibung",
             "placeholder": "a tarot card, gold filigree border, mystical"},
        ],
        "engine": "agy",
    },
    {
        "id": "upscale",
        "icon": "🔍",
        "title": "Hochskalieren",
        "subtitle": "4× schärfer · UltraSharp / RealESRGAN",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "multifile", "label": "Bild(er)"},
            {"name": "model", "type": "select", "label": "Upscaler",
             "options": ["4x-UltraSharp.pth", "RealESRGAN_x4plus.pth"]},
        ],
        "engine": "upscale",
    },
    {
        "id": "inpaint",
        "icon": "🩹",
        "title": "Bildteil ersetzen",
        "subtitle": "Inpainting · FLUX-Fill (Maske + Prompt)",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "file", "label": "Bild"},
            {"name": "prompt", "type": "textarea", "label": "Was soll dort hin?",
             "placeholder": "z.B. a bouquet of flowers"},
            {"name": "strength", "type": "range", "label": "Stärke",
             "min": 0.5, "max": 1.0, "step": 0.05, "default": 0.85},
        ],
        "engine": "inpaint",
    },
    {
        "id": "outpaint",
        "icon": "🖼",
        "title": "Bild erweitern",
        "subtitle": "Outpainting · über den Rand malen (FLUX-Fill)",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "file", "label": "Bild"},
            {"name": "prompt", "type": "textarea", "label": "Was kommt in den neuen Bereich?",
             "placeholder": "z.B. mehr Landschaft, Himmel, Wald"},
            {"name": "model", "type": "select", "label": "Richtung",
             "options": ["Allseitig", "Breiter", "Höher", "Links", "Rechts", "Oben", "Unten"]},
            {"name": "steps", "type": "number", "label": "Pixel erweitern", "default": 256},
        ],
        "engine": "outpaint",
    },
    {
        "id": "reactor",
        "icon": "🎭",
        "title": "Gesichter tauschen",
        "subtitle": "ReActor · Gesichter aus Foto A in Foto B (mehrere möglich)",
        "kind": "render", "engine": "reactor",
        "fields": [
            {"name": "image", "type": "file", "label": "Ziel-Bild (Szene, in die getauscht wird)"},
            {"name": "mask", "type": "file", "label": "Quell-Bild (Gesicht/Gesichter)"},
            {"name": "faces_target", "type": "text", "label": "Ziel-Gesichter (Index, z.B. 0 oder 0,1,2)", "default": "0"},
            {"name": "faces_source", "type": "text", "label": "Quell-Gesichter (Index)", "default": "0"},
        ],
    },
    {
        "id": "face_swap",
        "icon": "🧑",
        "title": "Gesicht einsetzen",
        "subtitle": "Neue Szene generieren · PuLID-Flux (1 Gesicht)",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "file", "label": "Referenz-Gesicht"},
            {"name": "prompt", "type": "textarea", "label": "Neue Szene",
             "placeholder": "z.B. a portrait in renaissance painting style"},
        ],
        "engine": "face_swap",
    },
    {
        "id": "controlnet",
        "icon": "🎛️",
        "title": "Komposition steuern",
        "subtitle": "ControlNet · Pose/Tiefe/Kanten · FLUX Union-Pro",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "file", "label": "Vorlage (Pose / Tiefenkarte / Kantenbild / Skizze)"},
            {"name": "prompt", "type": "textarea", "label": "Was soll entstehen?",
             "placeholder": "z.B. a knight in shining armor, dramatic lighting — folgt der Vorlagen-Struktur"},
            {"name": "cn_strength", "type": "range", "label": "Stärke der Steuerung", "default": 0.7,
             "min": 0.1, "max": 1.5, "step": 0.05},
            {"name": "cn_end", "type": "range", "label": "Wirkt bis (Anteil der Schritte)", "default": 0.8,
             "min": 0.3, "max": 1.0, "step": 0.05},
        ],
        "engine": "controlnet",
    },
    {
        "id": "supir",
        "icon": "💎",
        "title": "Foto-Restauration",
        "subtitle": "SUPIR · 8K, alte/unscharfe Fotos retten",
        "kind": "render",
        "fields": [
            {"name": "image", "type": "file", "label": "Bild"},
            {"name": "prompt", "type": "text", "label": "Beschreibung (hilft SUPIR)",
             "placeholder": "z.B. sharp detailed photograph"},
            {"name": "scale_by", "type": "range", "label": "Vergrößerung", "default": 1.0,
             "min": 1.0, "max": 4.0, "step": 0.5},
        ],
        "engine": "supir",
    },
    {
        "id": "rembg",
        "icon": "✂️",
        "title": "Hintergrund weg",
        "subtitle": "Freisteller · rembg",
        "kind": "render",
        "fields": [{"name": "image", "type": "multifile", "label": "Bild(er)"}],
        "engine": "rembg",
    },
    # ── Welle-1-Tools aus Deep-Audit (AUDIT_linux_tool_landkarte.md) ──
    # ── Welle-2 (sane selection aus AUDIT_welle2_tools): Integrität, Krypto, Vergleich, Archiv, Struktur ──
    # ── Welle-2b (sane selection: Daten/Dev/Web — generische Feld-Subst, kein Subst-Dict-Edit) ──
    {
        "id": "file_browser",
        "icon": "🗂️",
        "title": "Dateien",
        "subtitle": "Inbox & Outbox · anzeigen, laden, bearbeiten",
        "kind": "browser",
        "fields": [],
        "engine": "browser",
    },
    {
        "id": "orko_basket",
        "icon": "🧺",
        "title": "Orko-Korb",
        "subtitle": "Dateien + Text + Auftrag → Paket fuer Orko",
        "kind": "basket",
        "fields": [
            {"name": "title", "type": "text", "label": "Paket-Name",
             "placeholder": "z.B. Melanie Persona-Material"},
            {"name": "files", "type": "multifile", "label": "Dateien (Bilder, Docs, …)"},
            {"name": "notes", "type": "textarea", "label": "Text / Notizen (optional)",
             "placeholder": "Hier Text eintippen, der mit ins Paket soll …"},
            {"name": "instruction", "type": "textarea", "label": "Auftrag an Orko (optional)",
             "placeholder": "z.B. Alle Dateien in Melanies Persona einarbeiten, Tone of Voice schaerfen"},
        ],
        "engine": "basket",
    },
]
# Gruppen-Zuordnung (Informationsarchitektur) — zentral, nicht pro Eintrag.
# create = neues Bild erschaffen · edit = vorhandenes Bild bearbeiten · manage = Dateien/Notizen/Körbe
TOOL_GROUP = {
    "flux_txt2img": "create", "agy_image": "create",
    "kontext": "edit", "flux_img2img": "edit", "upscale": "edit", "inpaint": "edit",
    "outpaint": "edit", "face_swap": "edit", "supir": "edit", "rembg": "edit",
    "transcribe": "media", "diarize": "media", "ocr": "media", "md2pdf": "media",
    "pdf_to_images": "media", "video_to_gif": "media", "video_extract_frames": "media",
    "video_convert": "media", "video_trim": "media",
    "pdf_text": "media", "pdf_ocr": "media", "pdf_compress": "media", "pdf_pages": "media",
    "pdf_rotate": "media", "pdf_info": "media", "pdf_extract_images": "media", "images_to_pdf": "media",
    "zip_file": "manage", "exif_info": "media", "exif_strip": "edit", "img_convert": "edit",
    "doc_convert": "media",
    "archive_extract": "manage", "dupes_find": "manage", "names_clean": "manage",
    "heic_to_jpg": "edit", "img_webp": "edit", "img_optimize": "edit", "svg_to_png": "edit",
    "media_info": "media", "video_transcode": "media", "audio_convert": "media",
    "qr_make": "create", "qr_read": "media",
    "checksum_make": "data", "encrypt_file": "data", "decrypt_file": "data", "file_diff": "data",
    "tar_compress": "manage", "folder_tree": "manage", "dir_size_report": "manage",
    "json_pretty": "data", "hex_dump": "data", "encoding_convert": "data", "code_highlight": "data",
    "git_status": "dev", "gif_optimize": "edit", "url_download": "create",
    "controlnet": "edit",
    "file_browser": "manage", "orko_basket": "manage",
}
for _t in TOOLS:
    _t["group"] = TOOL_GROUP.get(_t["id"], "manage")

GROUP_LABELS = {
    "manage": "🗄️ Dateien & Körbe",
    "media": "🎙️ Medien & Text",
    "create": "🎨 Erschaffen",
    "edit": "🪄 Bild bearbeiten",
}
GROUP_ORDER = ["manage", "media", "create", "edit"]

# --- Plugin-System: deklarative Tools aus tools.d/ dazuladen -----------------
# Code-Tools (flux/agy/upscale/... = engine-gebunden) bleiben in TOOLS oben.
# CLI-Tools sind als JSON-Manifeste nach tools.d/ ausgelagert (siehe plugin_loader).
# Code gewinnt bei id-Kollision; ein kaputtes Plugin wird mit Grund uebersprungen.
TOOLS_DIR = Path(__file__).parent / "tools.d"
_PLUGINS, _PLUGIN_WARNINGS = load_plugins(TOOLS_DIR, existing_ids={t["id"] for t in TOOLS})
for _p in _PLUGINS:
    _p["group"] = TOOL_GROUP.get(_p["id"], "manage")   # Gruppe wie bei Code-Tools
TOOLS = TOOLS + _PLUGINS
for _w in _PLUGIN_WARNINGS:
    print(f"[plugin] WARN {_w}")
print(f"[plugin] {len(_PLUGINS)} Tool-Plugins aus tools.d/ geladen ({len(TOOLS)} Tools gesamt)")

TOOLS_BY_ID = {t["id"]: t for t in TOOLS}

# --- Job-Store (KISS: im Speicher) -----------------------------------------
# job = {id, status: queued|running|done|error, tool, result:[urls], error, ts}
JOBS: dict[str, dict] = {}

app = FastAPI(title="orkommander")
MAX_INMEM_UPLOAD = 64 * 1024 * 1024   # 64 MB Limit für RAM-Read-Uploads (Bild/Maske/Korb) → OOM-Schutz

# ──────────── Passwort-Auth (1-10 User via .env, KISS) ────────────
# .env: ORKO_USERS=name:pbkdf2hash,name2:hash2  (Hash erzeugen: python server.py --add-user <name>)
# Leeres ORKO_USERS = Auth AUS (Heimnetz-Default bleibt möglich). Cookie signiert (HMAC).
_AUTH_SECRET = os.environ.get("ORKO_SECRET") or _secrets.token_hex(32)   # Restart = alle ausgeloggt (ok für 1-10 User)
COOKIE = "orko_session"
_PBKDF_ITER = 240_000


def _hash_pw(pw: str, salt: str | None = None) -> str:
    salt = salt or _secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), _PBKDF_ITER)
    return f"pbkdf2${salt}${dk.hex()}"


def _verify_pw(pw: str, stored: str) -> bool:
    try:
        _, salt, h = stored.split("$", 2)
        dk = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), _PBKDF_ITER)
        return hmac.compare_digest(dk.hex(), h)
    except (ValueError, AttributeError):
        return False


def _users() -> dict[str, str]:
    raw = os.environ.get("ORKO_USERS", "").strip()
    out: dict[str, str] = {}
    if raw:
        for pair in raw.split(","):
            if ":" in pair:
                name, h = pair.split(":", 1)
                out[name.strip()] = h.strip()
    return out


def _auth_on() -> bool:
    return bool(_users())


def _sign(name: str) -> str:
    sig = hmac.new(_AUTH_SECRET.encode(), name.encode(), hashlib.sha256).hexdigest()[:32]
    return f"{name}.{sig}"


def _verify_cookie(val: str | None) -> str | None:
    if not val or "." not in val:
        return None
    name, sig = val.rsplit(".", 1)
    if name in _users() and hmac.compare_digest(_sign(name).rsplit(".", 1)[1], sig):
        return name
    return None


@app.middleware("http")
async def _auth_gate(request: Request, call_next):
    if not _auth_on():
        return await call_next(request)
    p = request.url.path
    allow = (f"{ROOT}/static/" in p or p == f"{ROOT}/login" or p == f"{ROOT}/api/login"
             or p == f"{ROOT}/api/health" or p.endswith("/favicon.ico")
             or f"{ROOT}/api/share/get/" in p)   # QR-Bridge: Token IST die Auth (Handy hat kein Cookie)
    if not allow and not _verify_cookie(request.cookies.get(COOKIE)):
        if p.startswith(f"{ROOT}/api") or p.startswith(f"{ROOT}/ws"):
            return JSONResponse({"detail": "auth"}, status_code=401)
        return RedirectResponse(f"{ROOT}/login")
    return await call_next(request)


@app.post(f"{ROOT}/api/login")
async def login(name: str = Form(...), password: str = Form(...)) -> JSONResponse:
    stored = _users().get(name)
    if not stored or not _verify_pw(password, stored):
        raise HTTPException(401, "Falscher Name oder Passwort")
    r = JSONResponse({"ok": True, "name": name})
    r.set_cookie(COOKIE, _sign(name), httponly=True, samesite="lax", max_age=86400 * 14, path=ROOT)
    return r


@app.post(f"{ROOT}/api/logout")
async def logout() -> JSONResponse:
    r = JSONResponse({"ok": True}); r.delete_cookie(COOKIE, path=ROOT); return r


async def _read_capped(upload, limit: int = MAX_INMEM_UPLOAD) -> bytes:
    """Liest einen Upload in den Speicher, aber gedeckelt (verhindert OOM durch Riesen-Datei)."""
    data = await upload.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(413, f"Datei zu groß (max {limit // (1024*1024)} MB für diesen Upload)")
    return data


# OSError (Datei-IO: Permission, Disk voll, kaputter Pfad) → saubere 500 statt
# rohem Traceback im Response-Body (deckt alle FS-Mutations-Endpunkte ab).
@app.exception_handler(OSError)
async def _oserror_handler(request: Request, exc: OSError) -> JSONResponse:
    return JSONResponse({"detail": f"Dateisystem-Fehler: {exc.strerror or exc}"}, status_code=500)


# --- Helpers ---------------------------------------------------------------
def _result_url(path: Path) -> str:
    """Pfad eines Render-Ergebnisses -> oeffentliche URL.

    Render-Bilder liegen in flux_renders (= outbox/flux_renders) und werden
    ueber den Datei-Browser-Endpunkt ausgeliefert, damit ein Topf reicht.
    """
    from urllib.parse import quote
    rp = path.resolve()
    # generisch über ROOTS: den Mount finden, unter dem die Datei liegt (kein hartes Pinning)
    for key, base in ROOTS.items():
        try:
            rel = rp.relative_to(base.resolve())
            return f"{ROOT}/api/fs/raw?root={key}&path={quote(str(rel))}"
        except ValueError:
            continue
    # Fallback: über den internen /files-Endpunkt (OUT_DIR), falls außerhalb aller ROOTS
    try:
        return f"{ROOT}/files/{quote(str(rp.relative_to(OUT_DIR.resolve())))}"
    except ValueError:
        return ""


async def _run(cmd: list[str], cwd: Path | None = None, timeout: int = 1800) -> None:
    proc = await asyncio.create_subprocess_exec(
        *cmd, cwd=str(cwd) if cwd else None,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
    )
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        proc.kill()
        raise RuntimeError(f"Timeout nach {timeout}s")
    if proc.returncode != 0:
        tail = (out or b"").decode(errors="replace")[-800:]
        raise RuntimeError(f"Exit {proc.returncode}: {tail}")


# Qualitaets-Presets: Steps + Basis-Aufloesung. "Maximal" rendert + Hi-Res-Refine.
QUALITY = {
    "Schnell":                  {"steps": 14, "base": 768},
    "Standard":                 {"steps": 25, "base": 1024},
    "Maximal (Hi-Res-Refine)":  {"steps": 32, "base": 1024, "hires": True},
}
ASPECT = {
    "Quadrat 1:1": (1, 1), "Quer 3:2": (3, 2),
    "Hoch 2:3": (2, 3), "Breit 16:9": (16, 9),
}


def _dims(aspect: str, base: int) -> tuple[int, int]:
    """Maße aus Seitenverhältnis + Basiskante, auf 64 gerundet (FLUX-freundlich)."""
    rw, rh = ASPECT.get(aspect, (1, 1))
    if rw >= rh:
        w = base; h = round(base * rh / rw / 64) * 64
    else:
        h = base; w = round(base * rw / rh / 64) * 64
    return max(512, w), max(512, h)


def _job_out_dir(job: dict, params: dict) -> Path:
    """Ausgabe-Ordner: In-Place neben Quelldatei (_out_dir) ODER flux_renders/<job>."""
    od = params.get("_out_dir")
    if od:
        p = Path(od); p.mkdir(parents=True, exist_ok=True); return p
    p = RENDER_DIR / job["id"]; p.mkdir(parents=True, exist_ok=True); return p


def _unique_path(folder: Path, stem: str, suffix: str) -> Path:
    """Kollisionsfreier Pfad in `folder`: `stem+suffix`, sonst `stem-2`, `stem-3`, …
    Verhindert Dopplungen UND Überschreiben (jede Bearbeitung bleibt erhalten)."""
    cand = folder / f"{stem}{suffix}"
    if not cand.exists():
        return cand
    n = 2
    while (folder / f"{stem}-{n}{suffix}").exists():
        n += 1
    return folder / f"{stem}-{n}{suffix}"


COMFY_HOST = os.environ.get("COMFYUI_URL", "http://127.0.0.1:8188").rstrip("/")
COMFY_DIR = Path(os.environ.get("COMFY_DIR", str(HOME / "ComfyUI")))
_comfy_proc = None
_comfy_lock = asyncio.Lock()


def _comfy_up() -> bool:
    import urllib.request
    try:
        with urllib.request.urlopen(f"{COMFY_HOST}/system_stats", timeout=3):
            return True
    except Exception:  # noqa: BLE001
        return False


async def _ensure_comfyui(on_progress=None) -> None:
    """orkommander IST die Abstraktion: fährt ComfyUI on-demand hoch, falls down.
    IDEMPOTENT: Lock serialisiert parallele Jobs (kein Doppel-Start/Port-Konflikt),
    Prozess-Wiederverwendung wenn schon gestartet. Wartet bis bereit (max ~120s)."""
    global _comfy_proc
    if _comfy_up():
        return
    async with _comfy_lock:                       # nur EINER startet
        if _comfy_up():                           # zweiter Job: inzwischen oben
            return
        # läuft unser Prozess noch (gestartet, aber Backend noch nicht bereit)?
        already = _comfy_proc is not None and _comfy_proc.returncode is None
        if not already:
            if not (COMFY_DIR / "main.py").is_file():
                raise RuntimeError("ComfyUI nicht gefunden (COMFY_DIR). Bild-Engine nicht verfügbar.")
            if on_progress:
                on_progress("ComfyUI startet…")
            port = COMFY_HOST.rsplit(":", 1)[-1]
            _comfy_proc = await asyncio.create_subprocess_exec(
                str(VENV_PY), "main.py", "--listen", "127.0.0.1", "--port", port,
                cwd=str(COMFY_DIR),
                stdout=open(OUT_DIR / "comfyui.log", "ab"), stderr=asyncio.subprocess.STDOUT,
                start_new_session=True)
        for _ in range(60):                       # bis ~120s auf Bereitschaft warten
            await asyncio.sleep(2)
            if _comfy_up():
                return
        raise RuntimeError("ComfyUI-Start dauerte zu lange (>120s).")


async def _job_flux(job: dict, params: dict, upload: Path | None) -> list[Path]:
    job_out = _job_out_dir(job, params)
    prompt = (params.get("prompt") or "").strip()
    if not prompt:
        raise RuntimeError("Kein Prompt angegeben.")
    await _ensure_comfyui(lambda m: job.update(note=m))   # Backend on-demand hochfahren
    q = QUALITY.get(params.get("quality") or "Standard", QUALITY["Standard"])
    w, h = _dims(params.get("aspect") or "Quadrat 1:1", q["base"])
    cmd = [str(VENV_PY), str(FLUX), prompt, "-o", str(job_out),
           "--steps", str(q["steps"]), "--count", str(int(params.get("count", 1) or 1)),
           "-W", str(w), "-H", str(h)]
    # Reproduzierbarkeit: fester Seed wenn angegeben (sonst wuerfelt flux_cli)
    seed_in = params.get("seed")
    if seed_in:
        cmd += ["--seed", str(int(seed_in))]
    if upload is not None:
        cmd += ["-i", str(upload), "-s", str(float(params.get("strength", 0.55) or 0.55))]
    await _run(cmd, timeout=1800)
    imgs = sorted(job_out.glob("*.png"))
    # Verwendeten Seed aus Dateiname extrahieren (flux_<seed>_N.png) -> in den Job
    if imgs:
        m = re.search(r"flux_(\d+)_", imgs[0].name)
        if m:
            job["seed"] = int(m.group(1))
    # img2img-EDIT (Original vorhanden): Ergebnis sortiert neben das Original umbenennen
    # (<original-stem>__<tool>.png), Kollisionen hochzählen. Reine txt2img-Generierung behält
    # den flux_<seed>-Namen (kein _out_name gesetzt).
    out_name = params.get("_out_name")
    if out_name and imgs:
        renamed = []
        for ix, img in enumerate(imgs):
            stem = out_name if ix == 0 else f"{out_name}-{ix + 1}"
            dst = _unique_path(job_out, stem, img.suffix or ".png")
            img.rename(dst); renamed.append(dst)
        imgs = renamed

    # Hi-Res-Refine: jedes Basisbild 2x hochskalieren (UltraSharp) fuer Enterprise-
    # Schaerfe. (Voller Latent-Refine-Pass folgt, wenn VRAM-Budget verifiziert.)
    if q.get("hires") and imgs:
        refined = []
        for img in imgs:
            try:
                ups = await _upscale_file(img, job["id"], "4x-UltraSharp.pth")
                refined.append(ups or img)
            except Exception:
                refined.append(img)
        return refined
    return imgs


async def _job_agy(job: dict, params: dict) -> list[Path]:
    job_out = RENDER_DIR / job["id"]
    job_out.mkdir(exist_ok=True)
    prompt = (params.get("prompt") or "").strip()
    if not prompt:
        raise RuntimeError("Kein Prompt angegeben.")
    target = job_out / "agy.png"
    full = (f"Generate an image: {prompt}. Save it as {target}. "
            f"Confirm the saved path.")
    await _run([str(AGY), "-p", full], timeout=600)
    return [target] if target.exists() else []


# ComfyUI-HTTP-Helfer fuer Workflows, die nicht ueber flux_cli laufen (Upscale).
def _comfy_post(workflow: dict) -> str | None:
    import urllib.request
    data = json.dumps({"prompt": workflow}).encode()
    req = urllib.request.Request("http://127.0.0.1:8188/prompt", data=data,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read()).get("prompt_id")   # None wenn ComfyUI den Graph ablehnt
    except (OSError, ValueError):
        return None                                          # Backend tot/überlastet → sauberer Job-Fehler statt Crash


async def _upscale_file(image: Path, job_id: str, model: str) -> Path | None:
    """Skaliert EINE Bilddatei mit einem Upscale-Modell hoch. Wiederverwendbar
    fuer das Upscale-Tool UND den Hi-Res-Refine-Pass. Gibt das Ergebnis zurueck."""
    import shutil as _sh
    comfy_in = HOME / "ComfyUI/input"; comfy_in.mkdir(exist_ok=True)
    server_name = f"ups_{job_id}_{image.stem}{image.suffix.lower() or '.png'}"
    _sh.copyfile(image, comfy_in / server_name)
    wf = {
        "1": {"class_type": "LoadImage", "inputs": {"image": server_name}},
        "2": {"class_type": "UpscaleModelLoader", "inputs": {"model_name": model}},
        "3": {"class_type": "ImageUpscaleWithModel",
              "inputs": {"upscale_model": ["2", 0], "image": ["1", 0]}},
        "4": {"class_type": "SaveImage",
              "inputs": {"images": ["3", 0], "filename_prefix": "upscale"}},
    }
    out = await _comfy_run_wait(wf, job_id, "upscaled")
    return out[0] if out else None


async def _job_upscale(job: dict, params: dict, upload: Path | None) -> list[Path]:
    if upload is None:
        raise RuntimeError("Upscale braucht ein Eingabebild.")
    model = params.get("model") or "4x-UltraSharp.pth"
    res = await _upscale_file(upload, job["id"], model)
    if not res:
        raise RuntimeError("Upscale lieferte kein Ergebnis.")
    return [res]


async def _job_rembg(job: dict, params: dict, upload: Path | None) -> list[Path]:
    """Hintergrund entfernen (rembg, im comfyui-venv installiert)."""
    if upload is None:
        raise RuntimeError("Hintergrund-Entfernen braucht ein Bild.")
    job_out = _job_out_dir(job, params)
    out = job_out / f"nobg_{upload.stem}.png"
    # rembg als API (kein -m verfuegbar): kurzes Inline-Skript im comfyui-venv
    code = ("from rembg import remove;"
            f"open({str(out)!r},'wb').write(remove(open({str(upload)!r},'rb').read()))")
    await _run_env([str(VENV_PY), "-c", code], timeout=300)
    if not out.exists():
        raise RuntimeError("rembg lieferte kein Ergebnis.")
    return [out]


def _pagespec(v) -> str:
    """PDF-Seitenbereich injection-sicher: nur Ziffern/Bindestrich/Komma (z.B. '1-3,5,8-').
    Leer/ungültig → '1-z' (qpdf: alle Seiten). Verhindert Shell-/Arg-Tricks."""
    s = re.sub(r"[^0-9,\-z]", "", str(v or "").strip())
    return s or "1-z"


def _shq(value: str) -> str:
    """Shell-sichere Quotierung fuer Werte, die in ein `bash -c`-Template gehen.
    shlex.quote liefert die Quotes selbst -> Templates nutzen {token} OHNE manuelle '...'.
    Schuetzt gegen Command-Injection ueber boesartige Dateinamen/Freitext (Audit R1)."""
    return shlex.quote(value or "")


async def _job_cli(job: dict, params: dict, upload: Path | None) -> list[Path]:
    """DRY-Engine fuer beliebige CLI-Tools (lokale Linux-CLIs).

    Das Tool definiert in der Registry ein `cmd`-Template (Liste). Platzhalter
    werden sicher substituiert (Whitelist, keine Shell-Interpolation, args bleibt
    Liste -> injection-sicher). Ergebnisse landen im Job-Ordner.

    Platzhalter:
      {py}      -> Python aus dem comfyui-venv
      {input}   -> Pfad der hochgeladenen Datei
      {out}     -> Job-Ausgabeordner
      {outfile} -> Job-Ausgabeordner/out.<ext> (ext aus Tool-def 'out_ext')
      {prompt}  -> Freitext-Param
      {env:VAR} -> Umgebungsvariable (z.B. HF_HOME-Falle bei diarize)
    """
    tooldef = TOOLS_BY_ID[job["tool"]]
    cmd_tmpl = tooldef.get("cmd")
    if not cmd_tmpl:
        raise RuntimeError(f"Tool '{job['tool']}' hat kein cmd-Template.")
    if tooldef.get("needs_input") and upload is None:
        raise RuntimeError("Dieses Tool braucht eine Eingabedatei.")

    job_out = RENDER_DIR / job["id"] if tooldef.get("image_out") else (OUT_DIR / "cli" / job["id"])
    job_out.mkdir(parents=True, exist_ok=True)
    out_ext = tooldef.get("out_ext", "txt")
    outfile = job_out / f"out.{out_ext}"

    def _num(v, default):
        # injection-sichere numerische Whitelist: float() zwingt jede Nicht-Zahl auf Default,
        # bevor der Wert ins Argument geht (zusätzlich zur Listen-exec → kein Shell)
        try:
            return str(float(v))
        except (TypeError, ValueError):
            return str(default)

    subst = {
        "{py}": str(VENV_PY),
        "{input}": _shq(str(upload)) if upload else "",
        "{out}": _shq(str(job_out)),
        "{outfile}": _shq(str(outfile)),
        "{prompt}": _shq((params.get("prompt") or "").strip()),
        "{start}": _num(params.get("start"), 0),        # Video-Trim: Startsekunde
        "{duration}": _num(params.get("duration"), 5),  # Video-Trim: Dauer in Sek
        "{fps}": _num(params.get("fps"), 12),           # GIF/Frame-Extraktion
        "{pages}": _pagespec(params.get("pages")),      # PDF-Seitenbereich, z.B. 1-3,5 (validiert)
        "{rotate}": _num(params.get("rotate"), 90),     # PDF drehen (Grad)
        "{lang}": (params.get("lang") or "deu").replace("/", "")[:24],   # OCR-Sprache (tesseract-Code)
        "{maxpx}": _num(params.get("maxpx"), 2048),     # ImageMagick max. Kantenlänge
        "{imgfmt}": re.sub(r"[^a-z0-9]", "", str(params.get("imgfmt") or "jpg").lower())[:5],   # Bild-Zielformat
        "{docfmt}": re.sub(r"[^a-z0-9]", "", str(params.get("docfmt") or "docx").lower())[:5],  # Doc-Zielformat
    }
    # Generische Feld-Substitution (Erweiterbarkeit): jedes deklarierte Tool-Feld wird zu {name}.
    # select → gegen opts validiert (Whitelist, Audit R3); file → _safe-Pfad; sonst geshq'ter Freitext (R1).
    for fld in tooldef.get("fields", []):
        name = fld.get("name", "")
        if not name or f"{{{name}}}" in subst:
            continue   # schon ein fester Platzhalter (z.B. imgfmt) → nicht überschreiben
        raw = params.get(name, "")
        ftype = fld.get("type", "text")
        if ftype == "select":
            opts = fld.get("options", [])
            val = raw if raw in opts else (opts[0] if opts else "")   # nur erlaubte Optionen
            subst[f"{{{name}}}"] = shlex.quote(str(val))
        elif ftype == "file":
            # zweite Datei (z.B. Vergleich): root:relpath → _safe, sonst leer
            try:
                r2, p2 = str(raw).split(":", 1) if ":" in str(raw) else (job.get("out_root", ""), str(raw))
                subst[f"{{{name}}}"] = _shq(str(_safe(r2, p2))) if r2 in ROOTS else "''"
            except Exception:  # noqa: BLE001
                subst[f"{{{name}}}"] = "''"
        else:
            subst[f"{{{name}}}"] = _shq(str(raw))   # text/textarea → shell-sicher
    # Multi-Input (inputs.extra): weitere Dateien als {name} bereitstellen.
    # Wert kommt als "root:relpath" aus den Form-Feldern → _safe-Pfad.
    for extra in (tooldef.get("inputs", {}) or {}).get("extra", []):
        ename = extra.get("name", "")
        if not ename or f"{{{ename}}}" in subst:
            continue
        raw = params.get(ename, "")
        try:
            r2, p2 = str(raw).split(":", 1) if ":" in str(raw) else ("", str(raw))
            subst[f"{{{ename}}}"] = _shq(str(_safe(r2, p2))) if r2 in ROOTS else "''"
        except Exception:  # noqa: BLE001
            if extra.get("required"):
                raise RuntimeError(f"Pflicht-Eingabe '{ename}' fehlt.")
            subst[f"{{{ename}}}"] = "''"

    # Statische env-Variablen aus dem Plugin (env: {...}) — z.B. LANG.
    static_env = {k: str(v) for k, v in (tooldef.get("env") or {}).items()}

    # Auth-Materialisierung (bearer/basic/api_key/keyfile/...) fuer Job-Dauer.
    # AuthContext liefert {auth}/{auth_header}/{keyfile}-Subst + env (env_name=secret),
    # materialisiert Keyfiles als temp 0600 und loescht sie im __exit__ (kein Leak).
    with AuthContext(tooldef) as auth:
        subst.update(auth.subst)
        cmd = []
        extra_env = dict(static_env)
        extra_env.update(auth.env)
        for part in cmd_tmpl:
            if isinstance(part, str) and part.startswith("{env:"):
                var = part[5:-1]
                extra_env[var] = tooldef.get("env", {}).get(var, "")
                continue
            for k, v in subst.items():
                part = part.replace(k, v) if isinstance(part, str) else part
            if part != "":
                cmd.append(part)

        env = {**os.environ, **extra_env} if extra_env else None
        await _run_env(cmd, env=env, timeout=tooldef.get("timeout", 1800))

    # Ergebnisse einsammeln: explizite outfile ODER alles Neue im Ordner
    if outfile.exists():
        return [outfile]
    found = sorted([p for p in job_out.rglob("*") if p.is_file()])
    if not found:
        raise RuntimeError("Tool lieferte keine Ausgabedatei.")
    return found


async def _run_env(cmd: list[str], env: dict | None = None, timeout: int = 1800) -> None:
    proc = await asyncio.create_subprocess_exec(
        *cmd, env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=timeout)
    except TimeoutError:
        proc.kill()
        raise RuntimeError(f"Timeout nach {timeout}s")
    if proc.returncode != 0:
        tail = (out or b"").decode(errors="replace")[-800:]
        raise RuntimeError(f"Exit {proc.returncode}: {tail}")


async def _comfy_run_wait(workflow: dict, job_id: str, prefix: str,
                          job: dict | None = None, out_dir: str | None = None,
                          out_name: str | None = None) -> list[Path]:
    """Schickt einen Workflow an ComfyUI, wartet, holt Ergebnisbilder.
    Setzt (wenn `job` übergeben) laufend job['note']/job['progress'], damit das
    Frontend echte Phasen ("ComfyUI startet…", "Schritt X/Y") + Fortschritt zeigt.
    `out_dir` (= params['_out_dir']) legt das Ergebnis NEBEN die Quelldatei (In-Place-Edit);
    fehlt es, landet es im Default RENDER_DIR/<job> (wie zuvor).
    `out_name` (= params['_out_name']) ist der gewünschte Datei-Stem (z.B. „Foto__kontext")
    → liegt sortiert neben dem Original; Kollisionen werden hochgezählt (keine Dopplung)."""
    import urllib.parse
    import urllib.request

    def _note(msg, prog=None):
        if job is not None:
            job["note"] = msg
            if prog is not None:
                job["progress"] = prog

    # ComfyUI kalt? → on-demand hochfahren (kann beim ersten Mal Minuten dauern: Modell-Load).
    if not _comfy_up():
        _note("ComfyUI startet… (erstmaliger Modell-Load, das dauert etwas)")
    await _ensure_comfyui(on_progress=lambda m: _note(m))
    _note("Auftrag wird übergeben…")
    pid = await asyncio.get_event_loop().run_in_executor(None, _comfy_post, workflow)
    if not pid:
        raise RuntimeError("ComfyUI hat den Auftrag nicht angenommen (Backend nicht erreichbar?).")
    # Ergebnis NEBEN die Quelldatei (In-Place-Edit), wenn out_dir gesetzt — sonst Default-Render-Ordner.
    job_out = Path(out_dir) if out_dir else (RENDER_DIR / job_id)
    job_out.mkdir(parents=True, exist_ok=True)
    # Erwartete Step-Zahl aus dem Workflow ziehen (KSampler.steps) für %-Anzeige.
    total_steps = 0
    for node in workflow.values():
        if isinstance(node, dict) and "steps" in (node.get("inputs") or {}):
            try:
                total_steps = max(total_steps, int(node["inputs"]["steps"]))
            except (TypeError, ValueError):
                pass
    _note("KI rechnet… (Modell wird geladen)" if not _comfy_up() else "KI rechnet…")
    deadline = time.time() + 1200
    stalls = 0
    t_sampling = time.time()        # ab hier läuft (nach Modell-Load) das Sampling
    # Erwartete Sampling-Dauer grob: total_steps × ~8.5s/Step (GGUF-Q8 auf 12GB-VRAM gemessen).
    est_total = max(20.0, (total_steps or 24) * 8.5)
    while time.time() < deadline:
        await asyncio.sleep(2)
        # Ehrliche Fortschritts-Schätzung (ComfyUI liefert Step-Detail nur via WS;
        # elapsed/erwartet ist robust und reicht für eine sich bewegende Anzeige). Bei 95% kappen,
        # bis das echte Ergebnis da ist — nie 100% vortäuschen.
        frac = min(0.95, (time.time() - t_sampling) / est_total)
        _note(f"KI rechnet… ~{int(frac * 100)}%", round(frac, 3))
        try:
            hist = json.loads(urllib.request.urlopen(
                f"http://127.0.0.1:8188/history/{pid}", timeout=10).read())
        except (OSError, ValueError):
            stalls += 1
            if stalls >= 8:   # ComfyUI ~16s nicht erreichbar → abbrechen statt 20 Min hängen
                raise RuntimeError("ComfyUI nicht mehr erreichbar — Render abgebrochen.")
            continue
        stalls = 0
        # Job in der Queue verschwunden + kein Output → Fehlschlag (z.B. Node-Error), nicht ewig warten
        entry = hist.get(pid)
        if entry and entry.get("status", {}).get("status_str") == "error":
            raise RuntimeError("ComfyUI-Render fehlgeschlagen (Node-Fehler — siehe ComfyUI-Log).")
        if entry and entry.get("outputs"):
            saved = []
            for node_out in entry["outputs"].values():
                for img in node_out.get("images", []):
                    q = urllib.parse.urlencode({"filename": img["filename"],
                        "subfolder": img.get("subfolder", ""), "type": img.get("type", "output")})
                    raw = urllib.request.urlopen(f"http://127.0.0.1:8188/view?{q}", timeout=60).read()
                    suffix = Path(img["filename"]).suffix or ".png"
                    if out_name:
                        # Gewünschter Stem (z.B. „Foto__kontext"); bei mehreren Bildern -2/-3,
                        # bei Kollision mit Bestand ebenfalls hochzählen → nie überschreiben/doppeln.
                        stem = out_name if not saved else f"{out_name}-{len(saved) + 1}"
                        dest = _unique_path(job_out, stem, suffix)
                    else:
                        dest = job_out / f"{prefix}_{img['filename']}"
                    dest.write_bytes(raw); saved.append(dest)
            if saved:
                _note("Ergebnis wird gespeichert…", 1.0)
                return saved
    raise RuntimeError("Timeout beim Warten auf ComfyUI")


def _copy_to_comfy_input(upload: Path, job_id: str) -> str:
    comfy_in = HOME / "ComfyUI/input"; comfy_in.mkdir(exist_ok=True)
    import shutil as _sh
    name = f"in_{job_id}{upload.suffix.lower() or '.png'}"
    _sh.copyfile(upload, comfy_in / name)
    return name


BASE_UNET = "flux1-dev-Q8_0.gguf"
FILL_UNET = "flux1-fill-dev-Q8_0.gguf"
KONTEXT_UNET = "flux1-kontext-dev-Q8_0.gguf"
PULID_MODEL = "pulid_flux_v0.9.1.safetensors"
CN_UNION = "flux1-dev-controlnet-union-pro-2.safetensors"
SUPIR_MODEL = "SUPIR-v0Q_fp16.safetensors"   # via Symlink in models/checkpoints/ (Node sucht dort)
SDXL_BASE = "sd_xl_base_1.0.safetensors"


def _flux_base(prompt: str) -> dict:
    """Gemeinsame FLUX-Loader-Nodes (DRY fuer alle Power-Workflows)."""
    return {
        "11": {"class_type": "DualCLIPLoader",
               "inputs": {"clip_name1": "t5xxl_fp8_e4m3fn.safetensors",
                          "clip_name2": "clip_l.safetensors", "type": "flux"}},
        "12": {"class_type": "VAELoader", "inputs": {"vae_name": "ae.safetensors"}},
        "13": {"class_type": "CLIPTextEncode", "inputs": {"clip": ["11", 0], "text": prompt}},
        "14": {"class_type": "FluxGuidance", "inputs": {"conditioning": ["13", 0], "guidance": 3.5}},
    }


async def _job_power(job: dict, params: dict, upload: Path | None, engine: str) -> list[Path]:
    """Power-Engines (inpaint/face_swap/controlnet) — echte ComfyUI-Workflows.
    Nur aufrufbar wenn Modell geladen (ready-gating) + verifiziert."""
    if upload is None:
        raise RuntimeError(f"{engine} braucht ein Eingabebild.")
    prompt = (params.get("prompt") or "").strip()
    if not prompt and engine not in ("supir", "reactor"):   # SUPIR/ReActor brauchen keinen Pflicht-Prompt
        raise RuntimeError("Bitte einen Prompt angeben.")
    img = _copy_to_comfy_input(upload, job["id"])
    seed = uuid.uuid4().int % (2**32)

    if engine == "reactor":
        # ReActor Multi-Face-Swap: Gesichter aus Quell-Bild (mask_server) in Ziel-Szene (img) tauschen.
        # input_faces_index/source_faces_index = "0,1,2" für mehrere Personen. GFPGAN-Restore.
        src_name = params.get("_mask_server")   # Quell-Gesichter (zweites Upload, wie inpaint-Maske)
        if not src_name:
            raise RuntimeError("ReActor braucht ein Quell-Bild mit dem/den Gesicht(ern).")
        idx_in = str(params.get("faces_target", "0")).strip() or "0"
        idx_src = str(params.get("faces_source", "0")).strip() or "0"
        wf = {
            "30": {"class_type": "LoadImage", "inputs": {"image": img}},        # Ziel-Szene
            "31": {"class_type": "LoadImage", "inputs": {"image": src_name}},   # Quell-Gesichter
            "32": {"class_type": "ReActorFaceSwap",
                   "inputs": {"enabled": True, "input_image": ["30", 0], "source_image": ["31", 0],
                              "swap_model": "inswapper_128.onnx", "facedetection": "retinaface_resnet50",
                              "face_restore_model": "GFPGANv1.4.pth", "face_restore_visibility": 1.0,
                              "codeformer_weight": 0.5, "detect_gender_input": "no", "detect_gender_source": "no",
                              "input_faces_index": idx_in, "source_faces_index": idx_src,
                              "console_log_level": 1}},
            "18": {"class_type": "SaveImage", "inputs": {"images": ["32", 0], "filename_prefix": "faceswap"}},
        }
        return await _comfy_run_wait(wf, job["id"], "reactor", job, params.get("_out_dir"), params.get("_out_name"))

    if engine == "supir":
        # SUPIR_Upscale (ComfyUI-SUPIR): All-in-One-Node, liefert direkt IMAGE → eigener Tail.
        # Modelle aus models/checkpoints/ (SUPIR via Symlink). VRAM-hungrig (SDXL+SUPIR).
        scale = max(1.0, min(4.0, float(params.get("scale_by", 1.0))))
        wf = {
            "20": {"class_type": "LoadImage", "inputs": {"image": img}},
            "21": {"class_type": "SUPIR_Upscale",
                   "inputs": {
                       "supir_model": SUPIR_MODEL, "sdxl_model": SDXL_BASE, "image": ["20", 0],
                       "seed": seed, "resize_method": "lanczos", "scale_by": scale, "steps": 45,
                       "restoration_scale": -1.0, "cfg_scale": 4.0,
                       "a_prompt": prompt or "high quality, detailed, sharp photograph",
                       "n_prompt": "bad quality, blurry, messy, low resolution",
                       "s_churn": 5, "s_noise": 1.003, "control_scale": 1.0,
                       "cfg_scale_start": 4.0, "control_scale_start": 0.0, "color_fix_type": "Wavelet",
                       # diese 4 sind in der installierten ComfyUI-SUPIR-Version REQUIRED (via object_info verifiziert):
                       "keep_model_loaded": False,          # nach Lauf entladen → FLUX kann zurück (12GB VRAM)
                       "use_tiled_vae": True,               # Tiled VAE = weniger VRAM-Spitze
                       "encoder_tile_size_pixels": 512, "decoder_tile_size_latent": 64}},
            "18": {"class_type": "SaveImage", "inputs": {"images": ["21", 0], "filename_prefix": "supir"}},
        }
        return await _comfy_run_wait(wf, job["id"], "supir", job, params.get("_out_dir"), params.get("_out_name"))
    # Inpaint: Prompt verstaerken, damit FLUX-Fill ein EIGENSTAENDIGES Objekt malt
    # (sonst neigt es zu "Umgebung fortsetzen"). Nur fuer inpaint, nicht andere Engines.
    eff_prompt = prompt
    if engine == "inpaint":
        eff_prompt = (f"{prompt}, clearly visible, detailed, distinct subject "
                      f"filling the masked area, high quality")
    wf = _flux_base(eff_prompt)

    if engine == "inpaint":
        wf["10"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": FILL_UNET}}
        wf["20"] = {"class_type": "LoadImage", "inputs": {"image": img}}
        mask_name = params.get("_mask_server")
        if mask_name:
            # ECHTES maskiertes Inpainting: nur der gemalte Bereich wird neu gerendert.
            # Maske als 2. Bild laden, Alpha/Luminanz -> Maske.
            wf["22"] = {"class_type": "LoadImage", "inputs": {"image": mask_name}}
            wf["23"] = {"class_type": "ImageToMask", "inputs": {"image": ["22", 0], "channel": "red"}}
            # Maske vergroessern + weiche Kante: gibt FLUX-Fill Raum, etwas
            # EIGENSTAENDIGES zu rendern (statt nur die Raender anzupassen).
            wf["25"] = {"class_type": "GrowMask",
                        "inputs": {"mask": ["23", 0], "expand": 24, "tapered_corners": True}}
            wf["26"] = {"class_type": "FeatherMask",
                        "inputs": {"mask": ["25", 0], "left": 12, "top": 12, "right": 12, "bottom": 12}}
            wf["24"] = {"class_type": "InpaintModelConditioning",
                        "inputs": {"positive": ["14", 0], "negative": ["13", 0],
                                   "vae": ["12", 0], "pixels": ["20", 0], "mask": ["26", 0],
                                   "noise_mask": True}}
            wf["16"] = {"class_type": "KSampler",
                        "inputs": {"model": ["10", 0], "positive": ["24", 0], "negative": ["24", 1],
                                   "latent_image": ["24", 2], "seed": seed, "steps": 28,
                                   "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple",
                                   "denoise": float(params.get("strength", 0.95) or 0.95)}}
        else:
            # Kein Mask -> ganzes Bild als Fill-Kontext (Fallback)
            wf["21"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["20", 0], "vae": ["12", 0]}}
            wf["16"] = _ksampler("10", "14", "13", "21", seed,
                                 steps=28, denoise=float(params.get("strength", 0.85) or 0.85))
    elif engine == "face_swap":
        wf["10"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": BASE_UNET}}
        wf["30"] = {"class_type": "PulidFluxModelLoader", "inputs": {"pulid_file": PULID_MODEL}}
        wf["31"] = {"class_type": "LoadImage", "inputs": {"image": img}}
        # PuLID braucht Eva-Clip + InsightFace-Loader (von der Node mitgeliefert)
        wf["32"] = {"class_type": "PulidFluxEvaClipLoader", "inputs": {}}
        wf["33"] = {"class_type": "PulidFluxInsightFaceLoader", "inputs": {"provider": "CUDA"}}
        wf["34"] = {"class_type": "ApplyPulidFlux",
                    "inputs": {"model": ["10", 0], "pulid_flux": ["30", 0],
                               "eva_clip": ["32", 0], "face_analysis": ["33", 0],
                               "image": ["31", 0], "weight": 0.9,
                               "start_at": 0.0, "end_at": 1.0}}
        wf["15"] = {"class_type": "EmptySD3LatentImage",
                    "inputs": {"width": 1024, "height": 1024, "batch_size": 1}}
        wf["16"] = _ksampler("34", "14", "13", "15", seed, steps=25, denoise=1.0)
    elif engine == "kontext":
        # FLUX.1-Kontext: Instruction-Editing — "sag was du willst, es aendert's".
        # Bild als Referenz-Latent in die Conditioning, Prompt = Anweisung.
        wf["10"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": KONTEXT_UNET}}
        wf["20"] = {"class_type": "LoadImage", "inputs": {"image": img}}
        wf["21"] = {"class_type": "FluxKontextImageScale", "inputs": {"image": ["20", 0]}}
        wf["22"] = {"class_type": "VAEEncode", "inputs": {"pixels": ["21", 0], "vae": ["12", 0]}}
        wf["23"] = {"class_type": "ReferenceLatent",
                    "inputs": {"conditioning": ["14", 0], "latent": ["22", 0]}}
        wf["16"] = {"class_type": "KSampler",
                    "inputs": {"model": ["10", 0], "positive": ["23", 0], "negative": ["13", 0],
                               "latent_image": ["22", 0], "seed": seed, "steps": 24,
                               "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}}
    elif engine == "outpaint":
        # Bild erweitern: Pad erzeugt groesseres Bild + Rand-Maske -> Fill fuellt den Rand.
        wf["10"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": FILL_UNET}}
        wf["20"] = {"class_type": "LoadImage", "inputs": {"image": img}}
        px = int(params.get("steps", 256) or 256)  # "steps"-Feld als Pixel-Menge missbraucht
        direction = (params.get("model") or "Allseitig")
        pad = {"left": 0, "top": 0, "right": 0, "bottom": 0, "feathering": 40}
        if direction == "Allseitig": pad.update(left=px, top=px, right=px, bottom=px)
        elif direction == "Links": pad["left"] = px
        elif direction == "Rechts": pad["right"] = px
        elif direction == "Oben": pad["top"] = px
        elif direction == "Unten": pad["bottom"] = px
        elif direction == "Breiter": pad.update(left=px, right=px)
        elif direction == "Höher": pad.update(top=px, bottom=px)
        wf["21"] = {"class_type": "ImagePadForOutpaint",
                    "inputs": {"image": ["20", 0], **pad}}
        wf["24"] = {"class_type": "InpaintModelConditioning",
                    "inputs": {"positive": ["14", 0], "negative": ["13", 0],
                               "vae": ["12", 0], "pixels": ["21", 0], "mask": ["21", 1],
                               "noise_mask": True}}
        wf["16"] = {"class_type": "KSampler",
                    "inputs": {"model": ["10", 0], "positive": ["24", 0], "negative": ["24", 1],
                               "latent_image": ["24", 2], "seed": seed, "steps": 28,
                               "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}}
    elif engine == "controlnet":
        # Union-Pro-CN erkennt den Typ (Kanten/Tiefe/Pose/Tile) aus dem Vorlagenbild selbst.
        # Echte Stellschrauben: strength + Wirkungsfenster (start/end_percent). Aus params durchgereicht.
        cn_strength = max(0.0, min(2.0, float(params.get("cn_strength", 0.7))))
        cn_end = max(0.1, min(1.0, float(params.get("cn_end", 0.8))))
        wf["10"] = {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": BASE_UNET}}
        wf["40"] = {"class_type": "ControlNetLoader", "inputs": {"control_net_name": CN_UNION}}
        wf["41"] = {"class_type": "LoadImage", "inputs": {"image": img}}
        wf["42"] = {"class_type": "ControlNetApplyAdvanced",
                    "inputs": {"positive": ["14", 0], "negative": ["13", 0],
                               "control_net": ["40", 0], "image": ["41", 0],
                               "strength": cn_strength, "start_percent": 0.0, "end_percent": cn_end,
                               "vae": ["12", 0]}}
        wf["15"] = {"class_type": "EmptySD3LatentImage",
                    "inputs": {"width": 1024, "height": 1024, "batch_size": 1}}
        wf["16"] = {"class_type": "KSampler",
                    "inputs": {"model": ["10", 0], "positive": ["42", 0], "negative": ["42", 1],
                               "latent_image": ["15", 0], "seed": seed, "steps": 25,
                               "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": 1.0}}
    else:
        raise RuntimeError(f"Engine '{engine}' noch nicht implementiert.")

    wf["17"] = {"class_type": "VAEDecode", "inputs": {"samples": ["16", 0], "vae": ["12", 0]}}
    wf["18"] = {"class_type": "SaveImage", "inputs": {"images": ["17", 0], "filename_prefix": engine}}
    return await _comfy_run_wait(wf, job["id"], engine, job, params.get("_out_dir"), params.get("_out_name"))


def _ksampler(model_n, pos_n, neg_n, latent_n, seed, steps, denoise):
    return {"class_type": "KSampler",
            "inputs": {"model": [model_n, 0], "positive": [pos_n, 0], "negative": [neg_n, 0],
                       "latent_image": [latent_n, 0], "seed": seed, "steps": steps,
                       "cfg": 1.0, "sampler_name": "euler", "scheduler": "simple", "denoise": denoise}}


async def _process(job_id: str, params: dict, upload: Path | None) -> None:
    job = JOBS[job_id]
    job["status"] = "running"
    job["started"] = time.time()
    try:
        engine = TOOLS_BY_ID[job["tool"]]["engine"]
        if engine == "flux":
            paths = await _job_flux(job, params, upload)
        elif engine == "agy":
            paths = await _job_agy(job, params)
        elif engine == "upscale":
            paths = await _job_upscale(job, params, upload)
        elif engine == "cli":
            # Ordner-Tools (folder_tree/dupes/…) ohne Upload: {input} = sicherer Server-Pfad
            cli_input = upload
            if cli_input is None and params.get("src_root") in ROOTS:
                try:
                    cli_input = _safe(params["src_root"], params.get("src_path", ""))
                except Exception:  # noqa: BLE001
                    cli_input = None
            paths = await _job_cli(job, params, cli_input)
        elif engine == "rembg":
            paths = await _job_rembg(job, params, upload)
        elif engine in ("inpaint", "face_swap", "supir", "controlnet", "outpaint", "kontext", "reactor"):
            # Modell-Check (ready-gating greift im Frontend, hier doppelt sicher)
            if not _tool_ready(job["tool"]):
                raise RuntimeError("Modell laedt noch — Funktion gleich verfuegbar.")
            paths = await _job_power(job, params, upload, engine)
        else:
            raise RuntimeError(f"Engine '{engine}' nicht als Job ausfuehrbar.")
        if not paths:
            raise RuntimeError("Keine Ausgabe erzeugt.")
        job["result"] = [_result_url(p) for p in paths]
        job["result_names"] = [p.name for p in paths]   # für portable Inline-MD-Links
        job["status"] = "done"
    except Exception as e:  # noqa: BLE001 — Fehler dem Frontend zeigen
        job["status"] = "error"
        job["error"] = str(e)
    finally:
        job["finished"] = time.time()


# --- Serieller Job-Worker (EIN Render gleichzeitig -> GPU-Schutz + echte Queue) ---
JOB_QUEUE: asyncio.Queue = asyncio.Queue()


async def _job_worker():
    while True:
        job_id, params, upload = await JOB_QUEUE.get()
        try:
            if job_id in JOBS and JOBS[job_id]["status"] == "queued":
                await _process(job_id, params, upload)
        finally:
            JOB_QUEUE.task_done()


def _ensure_worker():
    """Worker beim ersten Render-Request starten (lifespan-frei, robust)."""
    if not getattr(_ensure_worker, "started", False):
        asyncio.create_task(_job_worker())
        _ensure_worker.started = True


# Welche Modell-Datei braucht ein Tool? (fuer ready-Flag / capability-gating)
MODELS = HOME / "ComfyUI/models"
TOOL_REQUIRES = {
    "flux_txt2img": MODELS / "unet/flux1-dev-Q8_0.gguf",
    "flux_img2img": MODELS / "unet/flux1-dev-Q8_0.gguf",
    "upscale": MODELS / "upscale_models/4x-UltraSharp.pth",
    "inpaint": MODELS / "unet/flux1-fill-dev-Q8_0.gguf",
    "outpaint": MODELS / "unet/flux1-fill-dev-Q8_0.gguf",
    "kontext": MODELS / "unet/flux1-kontext-dev-Q8_0.gguf",
    "face_swap": MODELS / "pulid/pulid_flux_v0.9.1.safetensors",
    "controlnet": MODELS / "controlnet/flux1-dev-controlnet-union-pro-2.safetensors",
    "supir": MODELS / "supir/SUPIR-v0Q_fp16.safetensors",
}


# Power-Engines, deren ComfyUI-Workflow noch NICHT end-to-end verifiziert ist.
# Bleiben im Frontend gesperrt (ehrlich), bis Orko den Graph gegen das echte
# Modell getestet hat. Nach Verifikation hier entfernen -> Kachel wird aktiv.
# Scharf: inpaint (verifiziert), face_swap + controlnet + supir (Standard-Nodes registriert,
# per Owner-Direktive scharf wg. GPU-Last). SUPIR: SUPIR_Upscale-Node verifiziert (ComfyUI-SUPIR
# NODE_CLASS_MAPPINGS), Modell via Symlink models/checkpoints/SUPIR-v0Q_fp16.safetensors. GPU-Smoke ausstehend.
UNVERIFIED: set[str] = set()   # supir entsperrt (SUPIR_Upscale-Node + Symlink), GPU-Smoke ausstehend


# Mindest-Dateigroesse pro Modell (Bytes) — schuetzt vor "Teildatei gilt als fertig"
# waehrend ein grosses Modell noch laedt. Q8-FLUX ~12GB, Encoder/LoRA kleiner.
MIN_SIZE = {
    "flux1-kontext-dev-Q8_0.gguf": 11_000_000_000,
    "flux1-fill-dev-Q8_0.gguf": 11_000_000_000,
    "SUPIR-v0Q_fp16.safetensors": 2_000_000_000,
}


def _tool_ready(tool_id: str) -> bool:
    if tool_id in UNVERIFIED:
        return False
    td = TOOLS_BY_ID.get(tool_id)
    if td and td.get("_source") == "plugin":
        # Plugin-Tools: Pre-Flight via Binaries/env/Secret (kein ComfyUI-Modell).
        return plugin_ready(td)[0]
    req = TOOL_REQUIRES.get(tool_id)
    if req is None:
        return True            # agy/basket/browser brauchen kein lokales Modell
    if not req.is_file():
        return False
    min_sz = MIN_SIZE.get(req.name, 50_000_000)
    return req.stat().st_size >= min_sz


def _tool_hint(tool_id: str) -> str:
    """Menschenlesbarer Grund, warum ein Tool nicht bereit ist (UI-Tooltip)."""
    td = TOOLS_BY_ID.get(tool_id)
    if td and td.get("_source") == "plugin":
        return plugin_ready(td)[1]
    return ""


# --- API -------------------------------------------------------------------
@app.get(f"{ROOT}/api/tools")
async def list_tools() -> JSONResponse:
    def _pub(t: dict) -> dict:
        # interne Marker (_source) nicht ans Frontend; ready + hint fuer U1-Ausgrauen
        d = {k: v for k, v in t.items() if not k.startswith("_")}
        d["ready"] = _tool_ready(t["id"])
        if not d["ready"]:
            d["hint"] = _tool_hint(t["id"])
        return d
    return JSONResponse({
        "tools": [_pub(t) for t in TOOLS],
        "groups": [{"key": g, "label": GROUP_LABELS[g]} for g in GROUP_ORDER],
    })


@app.get(f"{ROOT}/api/health")
async def health() -> JSONResponse:
    # ist die Bild-Engine (ComfyUI) erreichbar?
    import urllib.request
    comfy = "down"
    try:
        urllib.request.urlopen("http://127.0.0.1:8188/system_stats", timeout=3)
        comfy = "up"
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse({"status": "ok", "comfyui": comfy,
                         "agy": AGY.exists(), "jobs": len(JOBS),
                         "orkoprox": bool(ORKOPROX_URL and ORKOPROX_KEY)})


@app.post(f"{ROOT}/api/render")
async def render(tool: str = Form(...), prompt: str = Form(""),
                 steps: int = Form(25), count: int = Form(1),
                 strength: float = Form(0.55), model: str = Form(""),
                 quality: str = Form("Standard"), aspect: str = Form("Quadrat 1:1"),
                 seed: str = Form(""),
                 faces_target: str = Form("0"), faces_source: str = Form("0"),
                 scale_by: float = Form(1.0), cn_strength: float = Form(0.7), cn_end: float = Form(0.8),
                 fps: str = Form("12"), start: str = Form("0"), duration: str = Form("5"),
                 pages: str = Form("1-z"), rotate: str = Form("90"), lang: str = Form("deu"),
                 maxpx: str = Form("2048"), imgfmt: str = Form("jpg"), docfmt: str = Form("docx"),
                 out_root: str = Form(""), out_path: str = Form(""),
                 image: UploadFile | None = File(None),
                 mask: UploadFile | None = File(None),
                 request: Request = None) -> JSONResponse:
    import sys
    print(f"[render] tool={tool!r} prompt={prompt[:30]!r} "
          f"img={'ja' if image and image.filename else 'nein'} "
          f"mask={'ja' if mask and mask.filename else 'nein'}", file=sys.stderr, flush=True)
    if tool not in TOOLS_BY_ID:
        raise HTTPException(400, f"Unbekanntes Tool: {tool!r} (bekannt: {list(TOOLS_BY_ID)})")
    job_id = uuid.uuid4().hex[:12]
    upload_path = None
    if image is not None and image.filename:
        upload_path = UPLOAD_DIR / f"{job_id}_{Path(image.filename).name}"
        upload_path.write_bytes(await _read_capped(image))
    # Maske (Inpaint-Pinsel) -> direkt in ComfyUI-input, Servername in params
    mask_server = None
    if mask is not None and mask.filename:
        comfy_in = HOME / "ComfyUI/input"; comfy_in.mkdir(exist_ok=True)
        mask_server = f"mask_{job_id}.png"
        (comfy_in / mask_server).write_bytes(await _read_capped(mask))
    _tool = TOOLS_BY_ID.get(tool, {})
    JOBS[job_id] = {"id": job_id, "status": "queued", "tool": tool,
                    "icon": _tool.get("icon", "✨"),
                    "label": (prompt or _tool.get("title", "Bild"))[:48],
                    "result": [], "error": None, "ts": time.time(),
                    # Ziel-Ordner für „im Commander öffnen" (leer = Default flux_renders)
                    "out_root": out_root if (out_root and out_root in ROOTS) else "orko_data",
                    "out_path": out_path or "renders"}
    # In-Place-Edit: Ergebnis NEBEN die Quelldatei (gleicher Ordner) statt flux_renders
    out_override = None
    if out_root and out_root in ROOTS:
        try:
            out_override = _safe(out_root, out_path)
        except Exception:  # noqa: BLE001
            out_override = None
    # Ziel-Dateiname: bei Bild-EDIT (Original vorhanden) „<original-stem>__<tool>" → liegt direkt
    # neben dem Original und sortiert mit ihm. Bei reiner GENERIERUNG (kein Upload) None → der
    # Engine-Default-Name greift. Kollisionen werden beim Speichern hochgezählt (keine Dopplung).
    out_name = None
    if image is not None and image.filename:
        out_name = f"{Path(image.filename).stem}__{tool}"
    params = {"prompt": prompt, "steps": steps, "count": count,
              "strength": strength, "model": model,
              "quality": quality, "aspect": aspect, "_mask_server": mask_server,
              "faces_target": faces_target, "faces_source": faces_source,
              "scale_by": scale_by, "cn_strength": cn_strength, "cn_end": cn_end,
              "fps": fps, "start": start, "duration": duration, "pages": pages,
              "rotate": rotate, "lang": lang, "maxpx": maxpx, "imgfmt": imgfmt, "docfmt": docfmt,
              "seed": (seed.strip() or None), "_out_dir": str(out_override) if out_override else None,
              "_out_name": out_name}
    # Generisch ALLE weiteren Form-Felder einlesen (Erweiterbarkeit: neue Tool-Felder
    # brauchen KEINE Signatur-Änderung — _job_cli substituiert sie über tooldef.fields).
    if request is not None:
        try:
            form = await request.form()
            for fk, fv in form.items():
                if fk not in params and not hasattr(fv, "filename"):   # keine Datei-Uploads
                    params[fk] = fv
        except Exception:  # noqa: BLE001
            pass
    _ensure_worker()
    await JOB_QUEUE.put((job_id, params, upload_path))
    JOBS[job_id]["queue_pos"] = JOB_QUEUE.qsize()
    return JSONResponse({"job_id": job_id})


@app.get(f"{ROOT}/api/job/{{job_id}}")
async def job_status(job_id: str) -> JSONResponse:
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "Job unbekannt")
    # note/progress/started durchreichen → Frontend kann echte Phasen + elapsed zeigen
    # (Power-Renders dauern bei ComfyUI-Kaltstart mehrere Minuten; ohne diese Felder
    #  sah der Fortschritt „mickrig" aus und das Frontend brach fälschlich mit Fehler ab).
    return JSONResponse({**{k: job[k] for k in ("id", "status", "result", "error")},
                         "result_names": job.get("result_names", []),
                         "seed": job.get("seed"),
                         "note": job.get("note"),
                         "progress": job.get("progress"),
                         "queue_pos": job.get("queue_pos"),
                         "started": job.get("started"),
                         "ts": job.get("ts")})


@app.get(f"{ROOT}/api/jobs")
async def jobs_list() -> JSONResponse:
    """Alle Render-Jobs (laufend + fertig + Fehler), neueste zuerst — fuer die
    persistente Queue-Ansicht (ueberlebt Browser-Reload, solange Service laeuft)."""
    items = sorted(JOBS.values(), key=lambda j: j.get("ts", 0), reverse=True)[:30]
    return JSONResponse([{k: j.get(k) for k in
                          ("id", "status", "icon", "label", "result", "error",
                           "ts", "started", "finished", "out_root", "out_path")}
                         for j in items])



def _slug(s: str, fallback: str = "paket") -> str:
    out = "".join(c if c.isalnum() else "-" for c in (s or "").strip().lower())
    out = "-".join(p for p in out.split("-") if p)[:50]
    return out or fallback


@app.post(f"{ROOT}/api/basket")
async def basket(title: str = Form(""), notes: str = Form(""),
                 instruction: str = Form(""),
                 files: list[UploadFile] = File(default=[])) -> JSONResponse:
    """Sammel-Korb: Dateien + Text + Auftrag -> ein Paket in der Orko-Inbox."""
    ts = time.strftime("%Y%m%d_%H%M", time.localtime())
    pkg = INBOX_DIR / f"{ts}_{_slug(title)}"
    pkg.mkdir(parents=True, exist_ok=True)

    saved_files = []
    for up in files or []:
        if not up or not up.filename:
            continue
        # Pfad-Sicherheit: nur Basename, keine Traversal
        name = Path(up.filename).name
        (pkg / name).write_bytes(await _read_capped(up))
        saved_files.append(name)

    # Manifest fuer Orko — selbsterklaerendes Auftrags-Dokument
    manifest = [f"# Orko-Korb: {title or '(ohne Titel)'}", "",
                f"- Angelegt: {time.strftime('%Y-%m-%d %H:%M')}",
                f"- Dateien: {len(saved_files)}", ""]
    if instruction.strip():
        manifest += ["## Auftrag an Orko", "", instruction.strip(), ""]
    if notes.strip():
        manifest += ["## Notizen / Text", "", notes.strip(), ""]
    if saved_files:
        manifest += ["## Enthaltene Dateien", ""] + [f"- {n}" for n in saved_files] + [""]
    (pkg / "_orko_auftrag.md").write_text("\n".join(manifest), encoding="utf-8")

    return JSONResponse({"package": str(pkg), "files": len(saved_files),
                         "has_instruction": bool(instruction.strip())})


@app.get(f"{ROOT}/api/baskets")
async def baskets() -> JSONResponse:
    """Korb-Rueckkanal: alle Pakete + Status (offen / von Orko beantwortet).

    Konvention: Orko legt seine Antwort als `_orko_antwort.md` ins Paket.
    Ist sie da -> 'beantwortet', sonst 'offen'.
    """
    items = []
    for pkg in sorted(INBOX_DIR.iterdir(), reverse=True):
        if not pkg.is_dir():
            continue
        answered = (pkg / "_orko_antwort.md").is_file()
        n_files = sum(1 for f in pkg.iterdir()
                      if f.is_file() and not f.name.startswith("_orko_"))
        title = pkg.name
        manifest = pkg / "_orko_auftrag.md"
        if manifest.is_file():
            first = manifest.read_text(encoding="utf-8").splitlines()
            if first and first[0].startswith("# Orko-Korb:"):
                title = first[0].replace("# Orko-Korb:", "").strip()
        items.append({
            "name": pkg.name, "title": title, "files": n_files,
            "status": "beantwortet" if answered else "offen",
            "rel": f"orko_baskets/{pkg.name}",          # fuer den Datei-Browser
            "mtime": int(pkg.stat().st_mtime),
        })
    return JSONResponse({"baskets": items})


# --- Datei-Ausgabe (Ergebnisse) + Hub-Seite --------------------------------
@app.get(f"{ROOT}/files/{{path:path}}")
async def files(path: str) -> FileResponse:
    base = OUT_DIR.resolve()
    target = (OUT_DIR / path).resolve()
    # Containment per commonpath (kein Prefix-Confusion via String-startswith) + Secret-Block
    try:
        contained = os.path.commonpath([base, target]) == str(base)
    except ValueError:
        contained = False
    if not contained or _is_blocked(target) or not target.is_file():
        raise HTTPException(404, "nicht gefunden")
    return FileResponse(target)


# --- Datei-Browser (Inbox/Outbox) ------------------------------------------
# Whitelist der erlaubten Wurzeln. Client schickt root-Key + relativen Pfad,
# NIE absolute Pfade. Jeder Pfad wird gegen die Wurzel geprueft (kein .. raus).
# Gemountete Wurzeln. orko_data = Heimat des Orkommander (Default, Nextcloud-gesynct),
# orko = lokales Orko-Repo (zum Stöbern), inbox/outbox = Nextcloud-Austausch.
ROOTS = {
    "orko_data": ORKO_DATA,                         # DEFAULT-Heimat (konfigurierbar, s.o.)
    "orko": HOME / "daten/Projekte/orko",          # lokales Orko-Repo (Markdown/Bilder/PDF/…)
    "nextcloud": HOME / "nextcloud",               # EIN gemounteter Nextcloud-Ordner (inbox/outbox darunter)
    "tmp": Path("/tmp"),                            # Scratchpad/Temp (Secret-Block greift via _is_blocked)
}
TEXT_EXT = {".txt", ".md", ".json", ".csv", ".log", ".py", ".sh", ".yaml",
            ".yml", ".html", ".css", ".js", ".ini", ".toml", ".xml",
            # erweiterter Universal-Viewer (F3): gängige Code-/Config-/Daten-Formate
            ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".vue", ".svelte",
            ".go", ".rs", ".c", ".h", ".cpp", ".hpp", ".java", ".kt", ".rb", ".php", ".lua", ".pl",
            ".sql", ".env", ".conf", ".cfg", ".properties", ".gitignore", ".dockerignore",
            ".dockerfile", ".makefile", ".mk", ".gradle", ".tsv", ".jsonl", ".ndjson",
            ".tex", ".rst", ".adoc", ".org", ".bat", ".ps1", ".zsh", ".fish",
            ".tf", ".hcl", ".proto", ".graphql", ".gql", ".diff", ".patch", ".srt", ".vtt"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"}
VIDEO_EXT = {".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"}
AUDIO_EXT = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac"}
# Sensibles im auth-losen LAN-Tool NIE zeigen/ausliefern (Secret-Block, alle Endpunkte).
BLOCKED_PARTS = {".git", ".secrets", "secrets", "node_modules", "__pycache__",
                 ".venv", ".venv-plan-frontmatter", ".pytest_cache", ".githooks",
                 ".ruff_cache", ".mypy_cache", ".ssh", ".aws", ".gnupg"}
BLOCKED_SUFFIX = (".pem", ".key", ".keystore", ".jks", ".p12", ".pfx", ".ppk",
                  ".crt", ".cer", ".asc", ".gpg")
# Substrings im Dateinamen (lowercase), die auf Secrets hindeuten
BLOCKED_SUBSTR = ("secret", "password", "passwd", "credential", "id_rsa", "id_ed25519",
                  "api_key", "apikey", "private_key", ".htpasswd")


def _is_blocked(p: Path) -> bool:
    parts = set(p.parts)
    if parts & BLOCKED_PARTS:
        return True
    n = p.name.lower()
    if n.startswith(".env"):                      # .env, .env.local, .env.production …
        return True
    if n.endswith(BLOCKED_SUFFIX):
        return True
    if any(s in n for s in BLOCKED_SUBSTR):       # secret/password/token/key im Namen
        return True
    return False


def _safe(root_key: str, rel: str) -> Path:
    # Default-Deny für Virtual Provider: prov_*-Roots sind KEINE Dateisystem-Pfade
    # (ROOTS["prov_*"] = Path("/") als Platzhalter). Endpunkte, die Provider unterstützen,
    # dispatchen VOR diesem Aufruf; alle anderen werden hier sauber abgewiesen, statt
    # versehentlich auf dem echten FS-Root zu operieren. Fail-closed: neue Endpunkte sind
    # automatisch sicher.
    if root_key.startswith("prov_"):
        raise HTTPException(400, "Diese Aktion ist für externe Provider (SaaS-Mounts) nicht verfügbar.")
    base = ROOTS.get(root_key)
    if base is None:
        raise HTTPException(400, f"Unbekannte Wurzel: {root_key}")
    base = base.resolve()
    target = (base / (rel or "")).resolve()
    if target != base and base not in target.parents:
        raise HTTPException(400, "Pfad ausserhalb der erlaubten Wurzel.")
    # Secret-Block relativ zur Wurzel pruefen
    rel_target = target.relative_to(base) if target != base else Path(".")
    if _is_blocked(rel_target):
        raise HTTPException(403, "Geschützter Pfad (Secrets/Git).")
    return target


# ── Folder-Context-Agent: jeder Ordner traegt seinen eigenen Agent-Kontext ──
# Kontext-Datei _orko.md (Frontmatter steuert mode, Body = Kontext-Text).
# mode: cascade (erbt von Eltern) | global (nutzt Preset) | own (nur eigener).
CONTEXT_FILE = "_orko.md"
PRESETS_DIR = "_orko_presets"          # unter ROOTS["orko"]
AGENTS_FALLBACK = ("AGENTS.md", "CLAUDE.md")
# _orko.md / _orko_presets werden von _is_blocked NICHT geblockt (kein Secret-Keyword) → sichtbar/editierbar.


def _split_frontmatter(text: str) -> tuple[dict, str]:
    """Flacher YAML-Frontmatter-Parser (key: value). Verschachteltes bleibt roh.
    Fehlertolerant: kaputtes/fehlendes Frontmatter -> ({}, ganzer Text)."""
    if not text.startswith("---"):
        return {}, text
    end = text.find("\n---", 3)
    if end == -1:
        return {}, text
    fm_raw = text[3:end].strip("\n")
    body = text[end + 4:].lstrip("\n")
    fm: dict = {}
    cur_key = None
    for line in fm_raw.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if line[0] in " \t" and cur_key:        # einfache 1-Ebene-Verschachtelung
            sub = line.strip()
            if ":" in sub:
                k, v = sub.split(":", 1)
                fm.setdefault(cur_key, {})
                if isinstance(fm[cur_key], dict):
                    fm[cur_key][k.strip()] = v.strip().strip('"')
            continue
        if ":" in line:
            k, v = line.split(":", 1)
            k = k.strip(); v = v.strip().strip('"')
            cur_key = k
            fm[k] = v if v else {}
    return fm, body


def _read_orko(folder: Path) -> tuple[dict, str]:
    f = folder / CONTEXT_FILE
    if not f.is_file():
        return {}, ""
    try:
        return _split_frontmatter(f.read_text(encoding="utf-8", errors="replace"))
    except Exception:  # noqa: BLE001
        return {}, ""


def _read_agents_md(folder: Path) -> str | None:
    for name in AGENTS_FALLBACK:
        f = folder / name
        if f.is_file():
            try:
                return f.read_text(encoding="utf-8", errors="replace")[:8000]
            except Exception:  # noqa: BLE001
                return None
    return None


def _load_preset(preset_id: str | None):
    """Preset = _orko_presets/<id>.md unter ROOTS['orko']. ({} ,'') wenn nicht da."""
    if not preset_id:
        return None
    pdir = ROOTS["orko"].resolve() / PRESETS_DIR
    f = pdir / f"{preset_id}.md"
    if not f.is_file():
        return None
    fm, body = _split_frontmatter(f.read_text(encoding="utf-8", errors="replace"))
    return {"id": preset_id, "fm": fm, "body": body}


def resolve_context(root_key: str, rel_path: str) -> dict:
    """Sammelt den wirksamen Agent-Kontext fuer einen Ordner.
    Praezedenz schwach->stark: AGENTS.md < Eltern-Kaskade < globales Preset < eigener Body.
    Strukturierte defaults: Kind-Override gewinnt. Gibt layers (ohne body) fuer Transparenz."""
    target = _safe(root_key, rel_path)
    if target.is_file():
        target = target.parent
    base = ROOTS[root_key].resolve()
    layers: list[dict] = []
    merged: dict = {}
    warnings: list[str] = []

    self_fm, self_body = _read_orko(target)
    mode = self_fm.get("mode", "cascade")
    if mode not in ("cascade", "global", "own"):
        warnings.append(f"unbekannter mode '{mode}' -> cascade")
        mode = "cascade"

    def add(kind, src, body):
        if body and body.strip():
            layers.append({"kind": kind, "src": src, "chars": len(body), "_body": body})

    if mode == "own":
        add("folder-own", str(target.relative_to(base)) or "/", self_body)
        merged = dict(self_fm.get("defaults", {})) if isinstance(self_fm.get("defaults"), dict) else {}

    elif mode == "global":
        preset = _load_preset(self_fm.get("use"))
        if preset is None:
            warnings.append("Preset nicht gefunden — nur eigener Kontext")
        else:
            add(f"preset:{preset['id']}", PRESETS_DIR, preset["body"])
            if isinstance(preset["fm"].get("defaults"), dict):
                merged.update(preset["fm"]["defaults"])
        add("folder-own", str(target.relative_to(base)) or "/", self_body)
        if isinstance(self_fm.get("defaults"), dict):
            merged.update(self_fm["defaults"])

    else:  # cascade — Eltern Wurzel->Elter sammeln (generisch zuerst)
        chain = []
        node = target.parent if target != base else None
        while node is not None:
            fm, body = _read_orko(node)
            agents = (_read_agents_md(node)
                      if not fm and not body
                      and self_fm.get("allow_agents_md_fallback", "true") != "false"
                      else None)
            chain.append((node, fm, body, agents))
            if node == base:
                break
            node = node.parent
        chain.reverse()
        if str(self_fm.get("inherit", "true")).lower() == "false":
            chain = []
        for node, fm, body, agents in chain:
            rel = str(node.relative_to(base)) or "/"
            if agents:
                add("agents-md", rel, agents)
            add("folder-cascade", rel, body)
            if isinstance(fm.get("defaults"), dict):
                merged.update(fm["defaults"])
        add("folder-own", str(target.relative_to(base)) or "/", self_body)
        if isinstance(self_fm.get("defaults"), dict):
            merged.update(self_fm["defaults"])

    system_prompt = "\n\n---\n\n".join(L["_body"] for L in layers)
    return {
        "root": root_key, "path": rel_path, "mode": mode,
        "preset_id": self_fm.get("use") if mode == "global" else None,
        "layers": [{k: v for k, v in L.items() if k != "_body"} for L in layers],
        "defaults": merged, "system_prompt": system_prompt, "warnings": warnings,
    }


def _kind(p: Path) -> str:
    ext = p.suffix.lower()
    if ext in IMAGE_EXT:
        return "image"
    if ext in VIDEO_EXT:
        return "video"
    if ext in AUDIO_EXT:
        return "audio"
    if ext == ".pdf":
        return "pdf"
    if ext in TEXT_EXT:
        return "text"
    return "binary"


# ════════════ VIRTUAL PROVIDERS (generalistisch: SaaS/Cloud als Dateibaum) ════════════
# Ein Provider übersetzt eine externe Quelle (Leitivo, später Notion/GitHub/…) in einen
# virtuellen Verzeichnisbaum. Roots mit Präfix "prov_<name>" werden NICHT auf der Platte
# aufgelöst, sondern an den registrierten Adapter dispatcht. Adapter liefern dieselbe
# entries-Struktur wie fs_list (name/rel/dir/size/mtime/kind) → Frontend rendert ohne Änderung.
#
# Interface (Duck-Typing, alle Methoden async):
#   list(path)  -> list[entry-dict]              (Pflicht)
#   read(path)  -> (bytes, mime)                 (für Datei-Anzeige/Download)
#   write(path, data, filename) -> dict          (optional — Upload)
#   mkdir(path, name) -> dict                    (optional — neue Entität)
#   delete(path) -> dict                         (optional)
#   rename(path, newname) -> dict                (optional)
# Fehlt eine optionale Methode, ist die Aktion im Frontend einfach nicht verfügbar.

PROVIDERS: dict[str, object] = {}   # root_key "prov_<name>" -> Adapter-Instanz


def _entry(name, rel, is_dir, size=0, mtime=0, kind=None, meta=None):
    e = {"name": name, "rel": rel, "dir": is_dir, "size": size, "mtime": mtime,
         "kind": "dir" if is_dir else (kind or "binary")}
    if meta:
        e["meta"] = meta
    return e


class LeitivoProvider:
    """Leitivo-HQ als Dateibaum (nach Entität gruppiert). Direkt HTTP-API + Bearer-Key,
    scope-robust (zeigt nur, wozu der Key berechtigt). Lizenz entkoppelt: nur öffentliche API."""

    # Top-Level-„Ordner" → (API-Pfad, benötigter Scope, Icon-Hint)
    SECTIONS = {
        "Kontakte": ("contacts", "read:contacts"),
        "Aufgaben": ("tasks", "read:tasks"),
        "Rechnungen": ("invoices/open", "read:invoices"),
    }

    def __init__(self, base_url: str, api_key: str):
        self.base = base_url.rstrip("/")
        self.key = api_key
        self._scopes: set[str] | None = None

    def _req(self, method: str, path: str, *, body=None, raw=False):
        import urllib.request
        url = f"{self.base}/api/{path.lstrip('/')}"
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(url, data=data, method=method,
                                     headers={"Authorization": f"Bearer {self.key}",
                                              "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                blob = r.read()
                return blob if raw else json.loads(blob or b"{}")
        except urllib.error.HTTPError as e:
            code = e.code
            if code == 403:
                raise PermissionError("scope")
            if code in (401, 404):
                raise FileNotFoundError(path)
            raise

    def _items(self, api_path: str) -> list[dict]:
        d = self._req("GET", f"{api_path}?page_size=200")
        if isinstance(d, list):
            return d
        return d.get("items") or d.get("data") or []

    async def list(self, path: str) -> list[dict]:
        import asyncio as _a
        loop = _a.get_event_loop()
        parts = [p for p in path.split("/") if p]
        if not parts:
            # Root: die Sektionen als Ordner
            return [_entry(s, s, True) for s in self.SECTIONS]
        section = parts[0]
        if section not in self.SECTIONS:
            raise FileNotFoundError(path)
        api_path, _scope = self.SECTIONS[section]
        if len(parts) == 1:
            # Sektion: Einträge als Ordner (Kontakt/Aufgabe/Rechnung)
            try:
                items = await loop.run_in_executor(None, self._items, api_path)
            except PermissionError:
                return [_entry("⚠ kein Zugriff (Scope fehlt)", f"{section}/.noaccess", False, kind="text")]
            out = []
            for it in items:
                label = it.get("name") or it.get("title") or it.get("number") or it.get("id", "?")
                label = re.sub(r"[/\n]", "_", str(label))[:80]
                out.append(_entry(label, f"{section}/{it['id']}", True,
                                  mtime=_iso_ts(it.get("updated_at") or it.get("created_at")),
                                  meta={"entity": section, "id": it["id"]}))
            return out
        # Detail eines Eintrags → dessen Felder als Dateien
        eid = parts[1]
        try:
            obj = await loop.run_in_executor(None, lambda: self._req("GET", f"{api_path.split('/')[0]}/{eid}"))
        except (FileNotFoundError, PermissionError):
            obj = {"id": eid}
        files = []
        # Haupt-Datensatz als lesbares Markdown
        files.append(_entry("_details.md", f"{section}/{eid}/_details.md", False,
                            size=len(json.dumps(obj)), mtime=_iso_ts(obj.get("updated_at")), kind="text",
                            meta={"entity": section, "id": eid, "view": "details"}))
        # Notizen (falls vorhanden) als eigene Datei
        if obj.get("notes"):
            files.append(_entry("notizen.md", f"{section}/{eid}/notizen.md", False,
                                size=len(str(obj["notes"])), kind="text",
                                meta={"entity": section, "id": eid, "view": "notes"}))
        # Kontakt-Verlauf (Timeline: Aktivitäten, Mails, Aufgaben) als Datei
        if section == "Kontakte":
            files.append(_entry("verlauf.md", f"{section}/{eid}/verlauf.md", False, kind="text",
                                meta={"entity": section, "id": eid, "view": "timeline"}))
        return files

    async def read(self, path: str):
        import asyncio as _a
        loop = _a.get_event_loop()
        parts = [p for p in path.split("/") if p]
        if len(parts) < 3:
            raise FileNotFoundError(path)
        section, eid, fname = parts[0], parts[1], parts[-1]
        api_path = self.SECTIONS[section][0].split("/")[0]
        if fname == "verlauf.md":
            # Kontakt-Timeline als lesbares Markdown
            try:
                tl = await loop.run_in_executor(None, lambda: self._req("GET", f"{api_path}/{eid}/timeline"))
            except (FileNotFoundError, PermissionError):
                return b"# Verlauf\n\n_(kein Zugriff / leer)_\n", "text/markdown"
            events = tl if isinstance(tl, list) else (tl.get("items") or tl.get("events") or [])
            lines = ["# Verlauf", ""]
            for ev in events[:200]:
                ts = ev.get("created_at") or ev.get("timestamp") or ""
                typ = ev.get("type") or ev.get("kind") or "Ereignis"
                txt = ev.get("title") or ev.get("summary") or ev.get("description") or ""
                lines.append(f"- **{ts[:16]}** · _{typ}_ · {txt}")
            if len(lines) == 2:
                lines.append("_(noch keine Aktivitäten)_")
            return ("\n".join(lines) + "\n").encode(), "text/markdown"
        obj = await loop.run_in_executor(None, lambda: self._req("GET", f"{api_path}/{eid}"))
        if fname == "notizen.md":
            return str(obj.get("notes", "")).encode(), "text/markdown"
        # _details.md: strukturiert + deutsche Labels + leere/technische Felder weg (Info-Architektur)
        return _render_entity_md(obj, eid).encode(), "text/markdown"

    async def mkdir(self, path: str, name: str) -> dict:
        """Neuer Ordner in einer Sektion = neue Entität (write-Scope nötig)."""
        import asyncio as _a
        parts = [p for p in path.split("/") if p]
        if len(parts) != 1:
            raise RuntimeError("Neue Einträge nur direkt in einer Sektion (z.B. Aufgaben/)")
        section = parts[0]
        loop = _a.get_event_loop()
        if section == "Aufgaben":
            await loop.run_in_executor(None, lambda: self._req("POST", "tasks", body={"title": name}))
        elif section == "Kontakte":
            await loop.run_in_executor(None, lambda: self._req("POST", "contacts", body={"name": name, "type": "person"}))
        else:
            raise RuntimeError(f"Anlegen in {section} nicht unterstützt (Scope/Endpunkt)")
        return {"ok": True}

    async def delete(self, path: str) -> dict:
        """Entität löschen (nur ein Eintrag in einer Sektion, NICHT die Detail-Dateien)."""
        import asyncio as _a
        parts = [p for p in path.split("/") if p]
        if len(parts) != 2:
            raise RuntimeError("Nur ganze Einträge löschbar (Sektion/ID), nicht einzelne Detail-Dateien")
        section, eid = parts
        api_path = self.SECTIONS[section][0].split("/")[0]
        await _a.get_event_loop().run_in_executor(
            None, lambda: self._req("DELETE", f"{api_path}/{eid}"))
        return {"ok": True}


# Deutsche Labels + Gruppierung für Entitäts-Felder (Info-Architektur, generalistisch).
_FIELD_LABELS = {
    "company": "Firma", "email": "E-Mail", "phone": "Telefon",
    "preferred_channel": "Bevorzugter Kanal", "lifecycle_stage": "Phase",
    "address_line1": "Straße", "address_line2": "Zusatz", "postal_code": "PLZ",
    "city": "Ort", "country": "Land", "territory": "Region",
    "website_url": "Website", "linkedin_url": "LinkedIn", "twitter_url": "Twitter/X",
    "tags": "Tags", "notes": "Notiz", "type": "Typ", "source": "Quelle",
    "title": "Titel", "description": "Beschreibung", "status": "Status",
    "priority": "Priorität", "due_date": "Fällig", "category": "Kategorie",
    "created_at": "Erstellt", "updated_at": "Geändert",
}
# Felder, die im Detail NICHT angezeigt werden (technisches Rauschen)
_FIELD_HIDE = {"id", "avatar_url", "version", "completeness_score", "owner_user_id",
               "parent_contact_id", "org_unit_id", "custom_fields", "snoozed_until",
               "waiting_for", "waiting_since", "project_id", "context", "energy",
               "name", "title",   # stehen schon im H1-Titel
               "notes"}   # notes hat eigene Datei
_FIELD_GROUPS = [
    ("Kontakt", ["company", "email", "phone", "preferred_channel"]),
    ("Adresse", ["address_line1", "address_line2", "postal_code", "city", "country", "territory"]),
    ("Web", ["website_url", "linkedin_url", "twitter_url"]),
    ("Status", ["type", "status", "priority", "lifecycle_stage", "category", "due_date", "tags", "source"]),
    ("Zeit", ["created_at", "updated_at"]),
]


def _fmt_val(k, v) -> str:
    if isinstance(v, list):
        return " · ".join(str(x) for x in v) if v else ""
    if k in ("created_at", "updated_at", "due_date") and v:
        return str(v)[:16].replace("T", " ")
    return str(v)


def _render_entity_md(obj: dict, eid: str) -> str:
    title = obj.get("name") or obj.get("title") or eid
    out = [f"# {title}", ""]
    used = set()
    for group, keys in _FIELD_GROUPS:
        rows = []
        for k in keys:
            v = obj.get(k)
            used.add(k)
            if v in (None, "", [], {}):
                continue
            rows.append(f"- **{_FIELD_LABELS.get(k, k)}:** {_fmt_val(k, v)}")
        if rows:
            out.append(f"## {group}")
            out.extend(rows)
            out.append("")
    # Beschreibung (Aufgaben) prominent unten, falls vorhanden
    if obj.get("description"):
        out += ["## Beschreibung", str(obj["description"]), ""]
        used.add("description")
    # Restliche, nicht zugeordnete + nicht versteckte Felder (Vollständigkeit ohne Rauschen)
    rest = [f"- **{_FIELD_LABELS.get(k, k)}:** {_fmt_val(k, v)}"
            for k, v in obj.items()
            if k not in used and k not in _FIELD_HIDE and v not in (None, "", [], {})]
    if rest:
        out.append("## Weiteres")
        out.extend(rest)
    return "\n".join(out) + "\n"


def _iso_ts(s) -> int:
    if not s:
        return 0
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp())
    except (ValueError, TypeError):
        return 0


def _register_providers() -> None:
    """Adapter aus .env aktivieren (Plugin: nur wenn Key da). Generalistisch erweiterbar."""
    lv_key = os.environ.get("LV_API_KEY", "").strip()
    lv_url = os.environ.get("LV_BASE_URL", "").strip()
    if lv_key and lv_url:
        PROVIDERS["prov_leitivo"] = LeitivoProvider(lv_url, lv_key)
        ROOTS["prov_leitivo"] = Path("/")   # Platzhalter — wird nie auf Platte aufgelöst


_register_providers()


# Bekannte Provider-Typen (für den Mount-Manager: was IST aktiv, was WÄRE möglich).
# Generalistisch erweiterbar: neuer Adapter → hier eintragen + in _register_providers().
PROVIDER_CATALOG = [
    {"key": "prov_leitivo", "name": "Leitivo", "icon": "🔗",
     "desc": "CRM-HQ als Dateibaum (Kontakte/Aufgaben/Rechnungen)",
     "env": ["LV_BASE_URL", "LV_API_KEY"]},
]


@app.get(f"{ROOT}/api/providers")
async def api_providers() -> JSONResponse:
    out = [{**p, "active": p["key"] in PROVIDERS} for p in PROVIDER_CATALOG]
    return JSONResponse({"providers": out})


@app.post(f"{ROOT}/api/provider/summarize")
async def provider_summarize(root: str = Form(...), path: str = Form(...)) -> JSONResponse:
    """KI-Zusammenfassung einer Provider-Entität: sammelt deren Detail-Dateien (DRY über
    den Adapter) und lässt Orko sie zusammenfassen. Der 'unwiderstehlich'-Faktor:
    CRM-Daten + lokale KI ohne Copy-Paste."""
    if not (root.startswith("prov_") and root in PROVIDERS):
        raise HTTPException(400, "Kein Provider-Pfad")
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert (ORKOPROX_URL in .env)")
    prov = PROVIDERS[root]
    try:
        files = await prov.list(path)               # die virtuellen Dateien der Entität
    except (FileNotFoundError, PermissionError):
        raise HTTPException(404, "Entität nicht gefunden / kein Zugriff")
    chunks = []
    for f in files:
        if f.get("dir"):
            continue
        try:
            data, _mime = await prov.read(f["rel"])
            chunks.append(f"## {f['name']}\n{data.decode('utf-8', 'replace')[:4000]}")
        except Exception:  # noqa: BLE001
            continue
    if not chunks:
        raise HTTPException(404, "Keine lesbaren Daten")
    corpus = "\n\n".join(chunks)[:12000]
    msgs = [
        {"role": "system", "content": "Du bist Orko, ein präziser Assistent. Fasse die Daten "
         "dieses CRM-Eintrags knapp + handlungsorientiert auf Deutsch zusammen: Wer/Was, "
         "offene Punkte, nächste sinnvolle Schritte. Markdown, keine Erfindungen."},
        {"role": "user", "content": corpus},
    ]
    loop = asyncio.get_event_loop()
    try:
        answer = await loop.run_in_executor(
            None, lambda: orkoprox_chat(msgs, model="long_context", max_tokens=700))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"LLM-Fehler: {str(e)[:120]}")
    return JSONResponse({"summary": answer})


FS_RECURSIVE_PAGE = 500      # Bilder pro Seite (Roundtrip) — Frontend lädt weitere via offset nach
FS_RECURSIVE_SCAN_CAP = 50_000  # Obergrenze des Metadaten-Scans (stat ist billig, gegen Endlos-Bäume)
FS_RECURSIVE_TIME_BUDGET = 12.0  # Walltime-Deckel (s): bricht den Walk ab statt zu hängen
                                 # (riesige Code-Bäume / blockierender Mount) → liefert Teilsatz


def _fs_list_recursive(root: str, path: str, hidden: int, offset: int, limit: int) -> JSONResponse:
    """Flacher Bild-Satz unter path (alle Unterordner), neueste zuerst, PAGINIERT.
    Der Metadaten-Scan (nur stat, kein Thumb) ist billig und läuft über den ganzen Baum bis
    FS_RECURSIVE_SCAN_CAP; die teuren Thumbnails lädt das Frontend lazy pro sichtbarer Kachel.
    So bleibt die GANZE Galerie browsbar (offset+limit), ohne pro Request den Mount leerzusaugen.
    Geblockte Teilbäume + (ohne hidden) Dotfile-Ordner werden nicht betreten. Ein Walltime-
    Budget kappt sehr große Bäume / hängende Mounts, statt den Request hängen zu lassen."""
    base = ROOTS[root].resolve()
    start = _safe(root, path)
    parent = "" if not path else str(Path(path).parent) if str(Path(path).parent) != "." else ""
    if not start.is_dir():
        return {"root": root, "path": path, "parent": parent, "entries": [],
                "recursive": True, "total": 0, "offset": 0, "has_more": False,
                "scan_capped": False}
    all_items: list[dict] = []
    scan_capped = False
    deadline = time.monotonic() + FS_RECURSIVE_TIME_BUDGET
    for dirpath, dirnames, filenames in os.walk(start):
        dp = Path(dirpath)
        # Walltime-Budget: lieber einen Teilsatz liefern als den Request hängen lassen.
        if time.monotonic() > deadline:
            scan_capped = True
            break
        # Teilbäume prunen: geblockt (Secrets/Git), und ohne hidden=1 keine Dotfile-Ordner
        dirnames[:] = [
            d for d in dirnames
            if not _is_blocked((dp / d).relative_to(base))
            and (hidden or not d.startswith("."))
        ]
        for fn in filenames:
            if Path(fn).suffix.lower() not in IMAGE_EXT:
                continue
            if _is_sidecar(fn) or (fn.startswith(".") and not hidden):
                continue
            p = dp / fn
            rel = p.relative_to(base)
            if _is_blocked(rel):
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            all_items.append({
                "name": fn, "rel": str(rel), "dir": False,
                "size": st.st_size, "mtime": int(st.st_mtime),
                "kind": "image", "hidden": fn.startswith("."),
            })
            if len(all_items) >= FS_RECURSIVE_SCAN_CAP:
                scan_capped = True
                break
        if scan_capped:
            break
    # neueste zuerst — „alle Bilder von 2025" liest sich am natürlichsten chronologisch absteigend
    all_items.sort(key=lambda e: e["mtime"], reverse=True)
    total = len(all_items)
    offset = max(0, offset)
    limit = max(1, min(limit or FS_RECURSIVE_PAGE, FS_RECURSIVE_PAGE))
    page = all_items[offset:offset + limit]
    return {"root": root, "path": path, "parent": parent, "entries": page,
            "recursive": True, "total": total, "offset": offset,
            "has_more": offset + len(page) < total, "scan_capped": scan_capped}


@app.get(f"{ROOT}/api/fs/list")
async def fs_list(root: str = "orko_data", path: str = "", hidden: int = 0,
                  recursive: int = 0, offset: int = 0, limit: int = 0) -> JSONResponse:
    # hidden=1 zeigt versteckte Dateien/Ordner (Dotfiles). Default aus (Total-Commander-
    # Verhalten). orkommander-Sidecars werden NIE als normale Datei gelistet (interne Meta).
    # recursive=1 (Branch-View, TC-Strg+B): FLACHER Satz ALLER Bilder unter path, über alle
    # Unterordner — für „alle Fotos von 2025 auf einmal". Paginiert (offset/limit) damit die
    # GANZE Galerie browsbar bleibt; Thumbnails lädt das Frontend lazy. Nur Bild-Ext, Blocked
    # und (ohne hidden=1) Dotfile-Teilbäume ausgespart. Lokales DS only (keine Provider).
    if recursive and not (root.startswith("prov_") and root in PROVIDERS):
        # Walk (bis zu FS_RECURSIVE_TIME_BUDGET s) im Executor — Event-Loop nicht blockieren.
        data = await asyncio.get_event_loop().run_in_executor(
            None, _fs_list_recursive, root, path, hidden, offset, limit)
        return JSONResponse(data)
    # Virtual Provider? → an Adapter dispatchen statt Dateisystem
    if root.startswith("prov_") and root in PROVIDERS:
        try:
            entries = await PROVIDERS[root].list(path)
        except (FileNotFoundError, PermissionError):
            entries = []
        except Exception as e:  # noqa: BLE001
            entries = [_entry(f"⚠ Fehler: {str(e)[:60]}", path + "/.err", False, kind="text")]
        parent = "/".join(path.split("/")[:-1]) if path else ""
        return JSONResponse({"root": root, "path": path, "parent": parent, "entries": entries})
    target = _safe(root, path)
    # Robust: fehlt der Ordner (z.B. von Nextcloud-Sync entfernt), wieder anlegen
    # und leer zeigen — NIE 404, damit der Browser nicht ins Leere laeuft.
    if not target.exists():
        try:
            target.mkdir(parents=True, exist_ok=True)
        except Exception:  # noqa: BLE001
            return JSONResponse({"root": root, "path": path, "parent": "", "entries": []})
    if not target.is_dir():
        raise HTTPException(400, "Kein Verzeichnis (ist eine Datei)")
    entries = []
    base = ROOTS[root].resolve()
    for p in sorted(target.iterdir(), key=lambda x: (x.is_file(), x.name.lower())):
        if _is_blocked(p.relative_to(base)):
            continue   # Secrets/Git nicht mal anzeigen
        if _is_sidecar(p.name):
            continue   # orkommander-Meta-Sidecar — nie als normale Datei zeigen
        is_hidden = p.name.startswith(".")
        if is_hidden and not hidden:
            continue   # Dotfiles nur mit hidden=1 (Strg+H)
        rel = str(p.relative_to(base))
        # TOCTOU-Schutz: zwischen iterdir() und stat() kann der Eintrag verschwinden
        # (volatile Ordner wie /tmp). Dann den Eintrag still überspringen statt 500.
        try:
            st = p.stat()
            is_dir = p.is_dir()
        except OSError:
            continue
        entries.append({
            "name": p.name, "rel": rel, "dir": is_dir,
            "size": st.st_size, "mtime": int(st.st_mtime),
            "kind": "dir" if is_dir else _kind(p),
            "hidden": is_hidden,
        })
    parent = "" if not path else str(Path(path).parent) if str(Path(path).parent) != "." else ""
    return JSONResponse({"root": root, "path": path, "parent": parent, "entries": entries})


@app.get(f"{ROOT}/api/fs/tree")
async def fs_tree(root: str = "orko_data", path: str = "") -> JSONResponse:
    """Nur die direkten UNTERORDNER eines Pfades (lazy Baum-Navigation, kein
    rekursives Voll-Laden). Secrets/Blocked ausgespart."""
    # Virtual Provider? → nur die Verzeichnis-Einträge aus dem Adapter
    if root.startswith("prov_") and root in PROVIDERS:
        try:
            entries = await PROVIDERS[root].list(path)
        except (FileNotFoundError, PermissionError, Exception):  # noqa: BLE001
            entries = []
        dirs = [{"name": e["name"], "rel": e["rel"]} for e in entries if e.get("dir")]
        return JSONResponse({"root": root, "path": path, "dirs": dirs})
    target = _safe(root, path)
    base = ROOTS[root].resolve()
    dirs = []
    if target.is_dir():
        for p in sorted(target.iterdir(), key=lambda x: x.name.lower()):
            if not p.is_dir():
                continue
            rel = p.relative_to(base)
            if _is_blocked(rel):
                continue
            # hat dieser Ordner selbst Unterordner? (für Aufklapp-Pfeil) — billig: erstes Vorkommen
            has_sub = False
            try:
                for c in p.iterdir():
                    if c.is_dir() and not _is_blocked(c.relative_to(base)):
                        has_sub = True; break
            except Exception:  # noqa: BLE001
                pass
            dirs.append({"name": p.name, "rel": str(rel), "has_sub": has_sub})
    return JSONResponse({"root": root, "path": path, "dirs": dirs})


# Settings: NUR ungefährliche Werte (Allowlist). Secrets/URLs/Pfade NIE im UI.
SETTINGS_FILE = OUT_DIR / "settings.json"
SETTINGS_ALLOW = {
    "default_quality": {"label": "Standard-Qualität", "default": "Standard",
                        "options": ["Schnell", "Standard", "Maximal (Hi-Res-Refine)"]},
    "default_aspect": {"label": "Standard-Format", "default": "Quadrat 1:1",
                       "options": ["Quadrat 1:1", "Quer 3:2", "Hoch 2:3", "Breit 16:9"]},
    "default_image_engine": {"label": "Standard-Bild-Engine", "default": "lokal (flux)",
                             "options": ["lokal (flux)", "agy (Cloud)"]},
    "fx_mode": {"label": "Effekte (Scanlines/Glow)", "default": "minimal",
                "options": ["voll", "minimal", "aus"]},
}


def _load_settings() -> dict:
    if SETTINGS_FILE.is_file():
        try:
            return json.loads(SETTINGS_FILE.read_text())
        except Exception:  # noqa: BLE001
            pass
    return {}


@app.get(f"{ROOT}/api/settings")
async def get_settings() -> JSONResponse:
    cur = _load_settings()
    schema = []
    for key, meta in SETTINGS_ALLOW.items():
        schema.append({"key": key, "label": meta["label"], "options": meta["options"],
                       "value": cur.get(key, meta["default"])})
    return JSONResponse({"schema": schema})


@app.post(f"{ROOT}/api/settings")
async def set_settings(key: str = Form(...), value: str = Form(...)) -> JSONResponse:
    if key not in SETTINGS_ALLOW:
        raise HTTPException(400, "Unbekannte/geschützte Einstellung")
    if value not in SETTINGS_ALLOW[key]["options"]:
        raise HTTPException(400, "Ungültiger Wert")
    cur = _load_settings(); cur[key] = value
    SETTINGS_FILE.write_text(json.dumps(cur, indent=2))
    return JSONResponse({"ok": True})


@app.get(f"{ROOT}/api/fs/du")
async def fs_du(root: str = "orko_data", path: str = "") -> JSONResponse:
    """Rekursive Ordnergröße (Total-Commander Strg+Space). Zählt Bytes + Dateien,
    überspringt geblockte/Symlinks. Cap 200k Dateien gegen Endlos-Bäume."""
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(400, "Kein Ordner")
    total = 0
    nfiles = 0
    capped = False
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if not _is_blocked(Path(dirpath) / d)]  # geblockte Teilbäume aus
        for fn in filenames:
            fp = Path(dirpath) / fn
            if _is_blocked(fp) or fp.is_symlink():
                continue
            try:
                total += fp.stat().st_size
                nfiles += 1
            except OSError:
                pass
            if nfiles >= 200_000:
                capped = True
                break
        if capped:
            break
    return JSONResponse({"bytes": total, "files": nfiles, "capped": capped})


@app.get(f"{ROOT}/api/fs/search")
async def fs_search(root: str = "orko_data", path: str = "", q: str = "",
                    content: int = 0) -> JSONResponse:
    """Rekursive Suche: Dateiname immer, Inhalt (content=1) nur in Text-Dateien <2MB.
    Secret-Block + Caps (200 Treffer, 20k Dateien gescannt) gegen Hänger."""
    q = q.strip().lower()
    if not q:
        return JSONResponse({"hits": [], "scanned": 0})
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(400, "Kein Ordner")
    hits = []
    scanned = 0
    capped = False
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if not _is_blocked(Path(dirpath) / d)]
        for fn in filenames:
            fp = Path(dirpath) / fn
            if _is_blocked(fp):
                continue
            scanned += 1
            if scanned > 20_000:
                capped = True
                break
            rel = str(fp.relative_to(ROOTS[root].resolve()))
            name_hit = q in fn.lower()
            content_hit = False
            line = ""
            if content and fp.suffix.lower() in TEXT_EXT and not name_hit:
                try:
                    if fp.stat().st_size <= 2_000_000:
                        for ln in fp.read_text(encoding="utf-8", errors="ignore").splitlines():
                            if q in ln.lower():
                                content_hit = True
                                line = ln.strip()[:120]
                                break
                except OSError:
                    pass
            if name_hit or content_hit:
                hits.append({"name": fn, "rel": rel, "dir": str(fp.parent.relative_to(ROOTS[root].resolve())),
                             "kind": _kind(fp), "where": "name" if name_hit else "inhalt", "line": line})
                if len(hits) >= 200:
                    capped = True
                    break
        if capped:
            break
    return JSONResponse({"hits": hits, "scanned": scanned, "capped": capped})


@app.get(f"{ROOT}/api/fs/roots")
async def fs_roots() -> JSONResponse:
    """Gemountete Wurzeln mit echtem Pfad (~ gekürzt) — für die Sidebar-Mountpoints.
    CRUD vorerst via .env/Code (ORKO_DATA_DIR etc.), hier nur Anzeige."""
    home = str(HOME)
    out = []
    for key, p in ROOTS.items():
        disp = str(p).replace(home, "~", 1)
        # Mount-Roots kriegen ein lesbares Label (rclone-Remote-Name / USB-Label)
        label = None
        if key.startswith("prov_"):
            label = "🔗 " + key[len("prov_"):].capitalize()   # SaaS-Provider (Leitivo etc.)
        elif key.startswith("mnt_rc_"):
            label = "☁ " + key[len("mnt_rc_"):]
        elif key.startswith("mnt_usb_"):
            label = "🔌 " + p.name
        out.append({"key": key, "path": disp if not key.startswith("prov_") else "live",
                    "exists": True if key.startswith("prov_") else p.exists(), "label": label,
                    "mount": key.startswith(("mnt_", "prov_"))})
    return JSONResponse(out)


# ── Mount-Orchestrierung: orkommander steuert NUR die Linux-Tools (rclone/udisksctl), mountet nie selbst ──
MOUNTS_DIR = HOME / "mounts"
RCLONE_CACHE = HOME / ".cache/rclone-vfs"
_RNAME_RE = re.compile(r"^[A-Za-z0-9_.\-]+$")   # erlaubte rclone-Remote-Namen (injection-sicher)

# rclone-Mount-Optionen (SSOT). KERN für Performance über WebDAV/Cloud bei GROSSEN
# Bild-Sammlungen: --vfs-read-chunk-size lädt Dateien PROGRESSIV in Chunks statt immer
# die ganze Datei — EXIF/GPS/Thumbnail-Header (erste KB) sind so in ~0.5s statt ~5s da
# (gemessen: 10× schneller). --vfs-cache-mode full cacht die geladenen Teile auf Platte,
# zweiter Zugriff ist instant. Großer VFS-Cache (40G) hält viele Thumbs/Previews lokal.
RCLONE_MOUNT_OPTS = [
    "--vfs-cache-mode", "full",
    "--vfs-read-chunk-size", "1M", "--vfs-read-chunk-size-limit", "64M",
    "--buffer-size", "16M",
    "--dir-cache-time", "5m", "--poll-interval", "15s",
    "--vfs-cache-max-age", "72h", "--vfs-cache-max-size", "40G",
    "--cache-dir", str(RCLONE_CACHE),
]


def _rclone_remotes() -> list[dict]:
    import subprocess
    try:
        r = subprocess.run(["rclone", "listremotes", "--long"], capture_output=True, text=True, timeout=10)
        out = []
        for ln in r.stdout.splitlines():
            if ":" in ln:
                name, _, typ = ln.partition(":")
                out.append({"name": name.strip(), "type": typ.strip()})
        return out
    except (OSError, subprocess.SubprocessError):
        return []


def _is_mounted(path: Path) -> bool:
    import subprocess
    return subprocess.run(["mountpoint", "-q", str(path)], capture_output=True).returncode == 0


def _restore_mounts() -> None:
    """Beim Server-Start vorhandene, noch AKTIVE rclone-Mounts wieder in ROOTS aufnehmen.
    ROOTS lebt nur im Speicher — ohne das wäre nach jedem Restart der Mount 'verschwunden'
    (Mount auf Platte da, aber dem Server unbekannt). Macht Mounts restart-fest."""
    if not MOUNTS_DIR.is_dir():
        return
    for d in MOUNTS_DIR.iterdir():
        try:
            if d.name.startswith("rc_") and d.is_dir() and _is_mounted(d):
                ROOTS[f"mnt_{d.name}"] = d   # rc_<name> -> mnt_rc_<name>
        except OSError:
            continue


_restore_mounts()


def _gvfs_ready() -> bool:
    """gio/SMB braucht laufenden gvfsd-fuse + DBus-Session-Bus (siehe systemd-Override gvfs.conf)."""
    import subprocess
    bus = os.environ.get("DBUS_SESSION_BUS_ADDRESS", "")
    if not bus:
        return False
    # gvfsd-fuse spawnt on-demand; ein 'gio mount -l' triggert + prüft die Erreichbarkeit
    try:
        return subprocess.run(["gio", "mount", "-l"], capture_output=True, timeout=8).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


@app.get(f"{ROOT}/api/mounts/list")
async def mounts_list() -> JSONResponse:
    """rclone-Remotes (fertig konfiguriert) + USB-Wechseldatenträger + Mount-Status."""
    import subprocess
    remotes = []
    for rm in _rclone_remotes():
        mp = MOUNTS_DIR / f"rc_{rm['name']}"
        remotes.append({**rm, "mounted": mp.exists() and _is_mounted(mp),
                        "root_key": f"mnt_rc_{rm['name']}"})
    # USB via lsblk (Wechseldatenträger, nicht gemountet)
    usb = []
    try:
        lb = subprocess.run(["lsblk", "-J", "-o", "NAME,PATH,SIZE,TYPE,MOUNTPOINT,FSTYPE,LABEL,RM,HOTPLUG"],
                            capture_output=True, text=True, timeout=10)
        data = json.loads(lb.stdout)

        def walk(nodes):
            for n in nodes:
                if n.get("type") == "part" and (n.get("rm") or n.get("hotplug")) and n.get("fstype"):
                    usb.append({"dev": n["path"], "size": n.get("size"), "label": n.get("label") or n["name"],
                                "mounted": bool(n.get("mountpoint")), "mountpoint": n.get("mountpoint")})
                if n.get("children"):
                    walk(n["children"])
        walk(data.get("blockdevices", []))
    except (OSError, json.JSONDecodeError, subprocess.SubprocessError):
        pass
    return JSONResponse({"remotes": remotes, "usb": usb, "rclone": bool(remotes) or True})


@app.post(f"{ROOT}/api/mounts/mount")
async def mounts_mount(kind: str = Form(...), name: str = Form(""),
                       mount_user: str = Form(""), mount_pass: str = Form(""),
                       mount_domain: str = Form("")) -> JSONResponse:
    """kind=rclone (name=Remote) oder kind=usb (name=/dev/sdX1). Mountet via Linux-Tool, fügt Pfad zu ROOTS."""
    name = name.strip()
    if kind == "rclone":
        if not _RNAME_RE.match(name) or name not in {r["name"] for r in _rclone_remotes()}:
            raise HTTPException(400, "Unbekanntes rclone-Remote")
        mp = MOUNTS_DIR / f"rc_{name}"
        mp.mkdir(parents=True, exist_ok=True)
        RCLONE_CACHE.mkdir(parents=True, exist_ok=True)
        if _is_mounted(mp):
            ROOTS[f"mnt_rc_{name}"] = mp
            return JSONResponse({"ok": True, "already": True, "root_key": f"mnt_rc_{name}"})
        proc = await asyncio.create_subprocess_exec(
            "rclone", "mount", f"{name}:", str(mp), "--daemon", "--daemon-wait", "15s",
            *RCLONE_MOUNT_OPTS,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        # Non-blocking: kurz auf Bereitschaft pollen statt auf den Daemon-Exit zu warten
        for _ in range(24):
            await asyncio.sleep(0.5)
            if _is_mounted(mp):
                ROOTS[f"mnt_rc_{name}"] = mp
                return JSONResponse({"ok": True, "root_key": f"mnt_rc_{name}", "label": name})
        # noch nicht fertig — Daemon läuft weiter, Mount erscheint gleich (kein Fehler)
        ROOTS[f"mnt_rc_{name}"] = mp
        return JSONResponse({"ok": True, "pending": True, "root_key": f"mnt_rc_{name}", "label": name})
    elif kind == "usb":
        if not name.startswith("/dev/"):
            raise HTTPException(400, "Ungültiges Gerät")
        import subprocess
        r = subprocess.run(["udisksctl", "mount", "-b", name, "--no-user-interaction"],
                           capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            raise HTTPException(500, f"USB-Mount fehlgeschlagen: {r.stderr[:200]}")
        fm = subprocess.run(["findmnt", "-n", "-o", "TARGET", "--source", name], capture_output=True, text=True)
        path = fm.stdout.strip()
        if not path:
            raise HTTPException(500, "Mount-Pfad nicht gefunden")
        key = "mnt_usb_" + re.sub(r"[^a-z0-9]", "", name.lower())
        ROOTS[key] = Path(path)
        return JSONResponse({"ok": True, "root_key": key, "label": Path(path).name})
    elif kind == "smb":
        # name = smb://host/share ; Credentials via Form (user/pass/domain), an gio über stdin.
        if not name.startswith("smb://"):
            raise HTTPException(400, "Erwarte smb://host/share")
        if not _gvfs_ready():
            raise HTTPException(503, "Netzwerk-Mounts (gvfs) nicht bereit — siehe Doku/SMB-Setup")
        import subprocess
        user = (mount_user or "").strip()
        if user:
            stdin_data = f"{user}\n{(mount_domain or 'WORKGROUP').strip()}\n{mount_pass or ''}\n".encode()
            proc = subprocess.run(["gio", "mount", name], input=stdin_data,
                                  capture_output=True, timeout=30)
        else:
            proc = subprocess.run(["gio", "mount", "-a", name], capture_output=True, timeout=30)  # anonym
        if proc.returncode != 0:
            raise HTTPException(500, f"SMB-Mount fehlgeschlagen: {proc.stderr.decode()[:200]}")
        # gvfs-FUSE-Pfad finden: /run/user/UID/gvfs/smb-share:server=...,share=...
        gvfs = Path(f"/run/user/{os.getuid()}/gvfs")
        host = name[6:].split("/")[0]
        share = name.rstrip("/").split("/")[-1]
        target = next((d for d in gvfs.glob("smb-share:*")
                       if host in d.name and share in d.name), None) if gvfs.is_dir() else None
        if not target:
            raise HTTPException(500, "SMB gemountet, aber gvfs-Pfad nicht gefunden (gvfsd-fuse aktiv?)")
        key = "mnt_smb_" + re.sub(r"[^a-z0-9]", "", (host + share).lower())
        ROOTS[key] = target
        return JSONResponse({"ok": True, "root_key": key, "label": f"{host}/{share}"})
    raise HTTPException(400, "Unbekannter Mount-Typ")


@app.post(f"{ROOT}/api/mounts/cloud-setup")
async def mounts_cloud_setup(provider: str = Form(...), name: str = Form(...),
                             url: str = Form(...), user: str = Form(...),
                             password: str = Form(...)) -> JSONResponse:
    """Geführter Cloud-Mount (Nextcloud/WebDAV): legt EIN rclone-WebDAV-Remote an und
    mountet es live (FUSE, kein Voll-Sync). Passwort wird via `rclone obscure` verschleiert
    abgelegt (rclone-Standard) und NIE im Klartext geloggt.

    provider: 'nextcloud' | 'owncloud' | 'webdav'. url: Basis-URL (Nextcloud:
    https://host/remote.php/dav/files/<user>/). Danach erscheint mnt_rc_<name> als Root.
    """
    name = name.strip()
    if not _RNAME_RE.match(name):
        raise HTTPException(400, "Ungültiger Remote-Name (nur a-z, 0-9, _-)")
    if name in {r["name"] for r in _rclone_remotes()}:
        raise HTTPException(409, f"Remote '{name}' existiert schon — anderen Namen wählen oder direkt mounten")
    url = url.strip()
    if not (url.startswith("https://") or url.startswith("http://")):
        raise HTTPException(400, "URL muss mit http(s):// beginnen")
    vendor = {"nextcloud": "nextcloud", "owncloud": "owncloud"}.get(provider, "other")
    # Passwort verschleiern (rclone obscure) — Eingabe via stdin, nicht als Argument (Prozessliste!).
    try:
        obsc = await asyncio.create_subprocess_exec(
            "rclone", "obscure", "-",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        out, err = await obsc.communicate(password.encode())
        if obsc.returncode != 0:
            raise HTTPException(500, "rclone obscure fehlgeschlagen")
        obscured = out.decode().strip()
    except FileNotFoundError:
        raise HTTPException(503, "rclone ist nicht installiert")
    # Remote anlegen (config create) — Passwort ist schon obscured, daher --obscure=false.
    # WICHTIG: Flags MÜSSEN vor die key-value-Paare (sonst 'found key without value').
    create = await asyncio.create_subprocess_exec(
        "rclone", "config", "create", name, "webdav", "--obscure=false", "--non-interactive",
        "url", url, "vendor", vendor, "user", user, "pass", obscured,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    _o, cerr = await create.communicate()
    if create.returncode != 0:
        raise HTTPException(502, f"Remote anlegen fehlgeschlagen: {cerr.decode()[:160]}")
    # Jetzt mounten (gleiche Logik wie mounts_mount kind=rclone).
    mp = MOUNTS_DIR / f"rc_{name}"
    mp.mkdir(parents=True, exist_ok=True)
    RCLONE_CACHE.mkdir(parents=True, exist_ok=True)
    await asyncio.create_subprocess_exec(
        "rclone", "mount", f"{name}:", str(mp), "--daemon", "--daemon-wait", "20s",
        *RCLONE_MOUNT_OPTS,
        stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    for _ in range(30):
        await asyncio.sleep(0.5)
        if _is_mounted(mp):
            ROOTS[f"mnt_rc_{name}"] = mp
            return JSONResponse({"ok": True, "root_key": f"mnt_rc_{name}", "label": name})
    # Daemon läuft weiter; Mount erscheint gleich. Remote ist angelegt -> kein harter Fehler.
    ROOTS[f"mnt_rc_{name}"] = mp
    return JSONResponse({"ok": True, "pending": True, "root_key": f"mnt_rc_{name}", "label": name})


@app.post(f"{ROOT}/api/mounts/unmount")
async def mounts_unmount(root_key: str = Form(...)) -> JSONResponse:
    import subprocess
    p = ROOTS.get(root_key)
    if not p:
        raise HTTPException(404, "Mount unbekannt")
    if root_key.startswith("mnt_rc_"):
        subprocess.run(["fusermount3", "-u", str(p)], capture_output=True)
        if _is_mounted(p):
            subprocess.run(["fusermount3", "-u", "-z", str(p)], capture_output=True)  # lazy
    elif root_key.startswith("mnt_usb_"):
        # udisksctl unmount braucht das Block-Device, nicht den Mount-Pfad → via findmnt auflösen
        dev = subprocess.run(["findmnt", "-n", "-o", "SOURCE", "--target", str(p)],
                             capture_output=True, text=True).stdout.strip()
        if dev:
            subprocess.run(["udisksctl", "unmount", "-b", dev, "--no-user-interaction"], capture_output=True)
    elif root_key.startswith("mnt_smb_"):
        # gvfs-Pfadname → smb://-URL rekonstruieren: smb-share:server=HOST,share=SHARE
        m = re.search(r"server=([^,]+),share=([^,/]+)", p.name)
        if m:
            subprocess.run(["gio", "mount", "-u", f"smb://{m.group(1)}/{m.group(2)}"], capture_output=True)
    ROOTS.pop(root_key, None)
    return JSONResponse({"ok": True})


@app.get(f"{ROOT}/api/fs/raw")
async def fs_raw(root: str, path: str, download: int = 0):
    # Virtual Provider? → Bytes vom Adapter
    if root.startswith("prov_") and root in PROVIDERS:
        prov = PROVIDERS[root]
        if not hasattr(prov, "read"):
            raise HTTPException(404, "Nicht lesbar")
        try:
            data, mime = await prov.read(path)
        except (FileNotFoundError, PermissionError):
            raise HTTPException(404, "Nicht gefunden / kein Zugriff")
        headers = {"Content-Disposition": f'attachment; filename="{Path(path).name}"'} if download else {}
        return Response(content=data, media_type=mime, headers=headers)
    target = _safe(root, path)
    if not target.is_file():
        raise HTTPException(404, "Keine Datei")
    dl = target.name if download else None
    return FileResponse(target, filename=dl)


_THUMB_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff"}


@app.post(f"{ROOT}/api/secret/share")
async def secret_share(root: str = Form(...), path: str = Form(""),
                       text: str = Form(""), passphrase: str = Form(""),
                       ttl_days: int = Form(7)) -> JSONResponse:
    """Datei-/Textinhalt als OneTimeSecret teilen → einmal-lesbarer Link.
    Klartext geht an den OTS-Dienst (extern, wenn onetimesecret.com). Serverseitiger
    Call (API-Key bleibt im Backend). stdlib-urllib, kein Extra-Dependency."""
    # Inhalt: entweder direkt übergeben (text) oder aus einer Datei (root/path)
    content = text
    if not content and path:
        target = _safe(root, path)
        if not target.is_file():
            raise HTTPException(404, "Keine Datei")
        if target.stat().st_size > 200_000:   # OTS-Limit-Schutz (~100 KB Default)
            raise HTTPException(400, "Datei zu groß für OneTimeSecret (max ~100 KB)")
        content = target.read_text(errors="replace")
    if not content.strip():
        raise HTTPException(400, "Leerer Inhalt")
    import base64 as _b64
    import urllib.parse
    import urllib.request
    ttl = max(1, min(30, ttl_days)) * 86400
    form = {"secret": content, "ttl": str(ttl)}
    if passphrase:
        form["passphrase"] = passphrase
    data = urllib.parse.urlencode(form).encode()
    req = urllib.request.Request(f"{OTS_BASE_URL}/api/v1/share", data=data, method="POST")
    req.add_header("User-Agent", "orkommander")
    if OTS_USER and OTS_API_KEY:   # optionale Account-Auth (anonyme API geht ohne)
        token = _b64.b64encode(f"{OTS_USER}:{OTS_API_KEY}".encode()).decode()
        req.add_header("Authorization", f"Basic {token}")

    def _call() -> dict:
        with urllib.request.urlopen(req, timeout=20) as resp:   # G2: Timeout
            return json.loads(resp.read().decode())
    try:
        result = await asyncio.get_event_loop().run_in_executor(None, _call)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"OneTimeSecret-Fehler: {str(e)[:120]}")
    key = result.get("secret_key")
    if not key:
        raise HTTPException(502, f"Kein secret_key in Antwort: {str(result)[:120]}")
    return JSONResponse({
        "link": f"{OTS_BASE_URL}/secret/{key}",
        "service": OTS_BASE_URL,
        "expires_days": ttl // 86400,
        "has_passphrase": bool(passphrase),
    })


@app.get(f"{ROOT}/api/fs/preview")
async def fs_preview(root: str, path: str, request: Request, s: int = 256) -> Response:
    """Vorschau-Thumbnail für PDF (erste Seite, poppler) + Video (ein Frame, ffmpeg).
    Gerendert in regenerierbaren Cache (~/.cache/orkommander/previews/, NICHT im Sync).
    Default im Frontend AUS (I/O) — nur angefragt wenn Setting aktiv. Browser-ETag-Cache."""
    target = _safe(root, path)
    if not target.is_file():
        raise HTTPException(404, "Keine Datei")
    ext = target.suffix.lower()
    is_pdf = ext == ".pdf"
    is_video = ext in {".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v"}
    if not (is_pdf or is_video):
        raise HTTPException(404, "Keine Vorschau für diesen Typ")
    s = max(64, min(512, s))
    st = target.stat()
    etag = f'"{abs(hash((str(target), int(st.st_mtime), st.st_size, s))):x}"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "max-age=86400"})
    import hashlib
    import subprocess

    from PIL import Image
    cache_dir = Path.home() / ".cache" / "orkommander" / "previews"
    cache_dir.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(f"{target}:{int(st.st_mtime)}:{st.st_size}:{s}".encode()).hexdigest()[:24]
    cached = cache_dir / f"{key}.jpg"

    def _render() -> bytes:
        if not cached.exists():
            tmp = cache_dir / f"{key}_src.png"
            try:
                if is_pdf:
                    subprocess.run(["pdftoppm", "-png", "-singlefile", "-scale-to", str(s),
                                    str(target), str(tmp.with_suffix(""))],
                                   check=True, capture_output=True, timeout=30)
                else:
                    subprocess.run(["ffmpeg", "-y", "-ss", "1", "-i", str(target),
                                    "-frames:v", "1", "-vf", f"scale={s}:-1", str(tmp)],
                                   check=True, capture_output=True, timeout=30)
            except Exception as e:  # noqa: BLE001
                raise HTTPException(500, f"Vorschau fehlgeschlagen: {str(e)[:60]}")
            with Image.open(tmp) as im:
                im = im.convert("RGB"); im.thumbnail((s, s), Image.LANCZOS)
                im.save(cached, "JPEG", quality=72, optimize=True)
            tmp.unlink(missing_ok=True)
        return cached.read_bytes()

    data = await asyncio.get_event_loop().run_in_executor(None, _render)
    return Response(content=data, media_type="image/jpeg",
                    headers={"ETag": etag, "Cache-Control": "max-age=86400"})


THUMB_CACHE = HOME / ".cache" / "orkommander" / "thumbs"


@app.get(f"{ROOT}/api/fs/thumb")
async def fs_thumb(root: str, path: str, request: Request, s: int = 128) -> Response:
    """Thumbnail mit PLATTEN-Cache (~/.cache/orkommander/thumbs). Pro Datei+Größe wird
    EINMAL gerendert (= einmal die Remote-Datei über WebDAV/rclone geladen), danach aus
    dem Plattencache geliefert — entscheidend für Mounts (Bandbreite). ETag → Browser-304.
    s bis 1280 (Viewer-Vorschau: erst klein+schnell, dann Vollbild lazy)."""
    target = _safe(root, path)
    if not target.is_file() or target.suffix.lower() not in _THUMB_EXT:
        raise HTTPException(404, "Kein Bild")
    s = max(16, min(1280, s))
    st = target.stat()
    key = f"{abs(hash((str(target), int(st.st_mtime), st.st_size, s))):x}"
    etag = f'"{key}"'
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers={"ETag": etag, "Cache-Control": "max-age=86400"})
    cached = THUMB_CACHE / f"{key}.jpg"
    if cached.is_file():
        return Response(content=cached.read_bytes(), media_type="image/jpeg",
                        headers={"ETag": etag, "Cache-Control": "max-age=86400"})
    import io

    from PIL import Image

    def _render() -> bytes:
        with Image.open(target) as im:
            im.draft("RGB", (s, s))                 # DCT-Downscale schon beim Dekodieren
            im = im.convert("RGB")
            im.thumbnail((s, s), Image.LANCZOS)
            buf = io.BytesIO()
            im.save(buf, "JPEG", quality=72, optimize=True)
            return buf.getvalue()

    data = await asyncio.get_event_loop().run_in_executor(None, _render)
    try:                                            # Plattencache schreiben (atomar, fail-soft)
        THUMB_CACHE.mkdir(parents=True, exist_ok=True)
        tmp = cached.with_suffix(".tmp")
        tmp.write_bytes(data); tmp.replace(cached)
    except OSError:
        pass
    return Response(content=data, media_type="image/jpeg",
                    headers={"ETag": etag, "Cache-Control": "max-age=86400"})


@app.get(f"{ROOT}/api/fs/text")
async def fs_text(root: str, path: str) -> JSONResponse:
    # Virtual Provider? → Text vom Adapter (read-only Projektion)
    if root.startswith("prov_") and root in PROVIDERS:
        prov = PROVIDERS[root]
        if not hasattr(prov, "read"):
            raise HTTPException(404, "Nicht lesbar")
        try:
            data, _mime = await prov.read(path)
        except (FileNotFoundError, PermissionError):
            raise HTTPException(404, "Nicht gefunden / kein Zugriff")
        return JSONResponse({"text": data.decode("utf-8", "replace"), "readonly": True})
    target = _safe(root, path)
    if not target.is_file():
        raise HTTPException(404, "Keine Datei")
    if target.stat().st_size > 2_000_000:
        raise HTTPException(413, "Datei zu gross fuer den Editor (>2 MB)")
    try:
        content = target.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        raise HTTPException(415, "Keine Textdatei")
    return JSONResponse({"root": root, "path": path, "content": content})


@app.get(f"{ROOT}/api/fs/stat")
async def fs_stat(root: str, path: str) -> JSONResponse:
    """Datei-Eigenschaften (read-only): Groesse, Datum, Rechte, MIME, absoluter Pfad.

    Liefert den absoluten Server-Pfad fuer 'Pfad kopieren' (C1) und die Stat-Werte
    fuer den Eigenschaften-Dialog (C2). Containment via _safe; Secret-Block greift.
    """
    import stat as _stat
    target = _safe(root, path)
    if not target.exists():
        raise HTTPException(404, "Nicht gefunden")
    st = target.stat()
    mode = st.st_mode
    is_dir = target.is_dir()
    # MIME: 'file --mime-type' wenn da, sonst mimetypes-Fallback (kein harter Zwang)
    mime = ""
    if not is_dir:
        if shutil.which("file"):
            try:
                proc = await asyncio.create_subprocess_exec(
                    "file", "--mime-type", "-b", str(target),
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
                out, _ = await asyncio.wait_for(proc.communicate(), timeout=5)
                mime = (out or b"").decode(errors="replace").strip()
            except (TimeoutError, OSError):
                mime = ""
        if not mime:
            import mimetypes
            mime = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
    # Ordner: Anzahl der direkten Eintraege (best effort)
    child_count = None
    if is_dir:
        try:
            child_count = sum(1 for _ in target.iterdir())
        except OSError:
            child_count = None
    return JSONResponse({
        "root": root, "path": path, "name": target.name,
        "abspath": str(target),
        "is_dir": is_dir,
        "size": st.st_size,
        "mtime": int(st.st_mtime),
        "ctime": int(st.st_ctime),
        "mode_octal": oct(mode & 0o777)[2:],
        "mode_rwx": _stat.filemode(mode),
        "mime": mime,
        "child_count": child_count,
    })


# ── Sidecar-Meta-Layer (Fundament W0.2) ──
# Foto-/Datei-Metadaten (Rating/Tags/Caption/Notiz/KI-Flag) als portable Sidecar
# NEBEN der Datei: SSOT, sync-bar (Nextcloud), übersteht Verschieben mit der Datei.
# Industry-Standard wie Lightroom/digiKam. Cache-Index (semantic.db) ist nur abgeleitet.
SIDECAR_SUFFIX = ".orko.json"


def _sidecar_path(target: Path) -> Path:
    """Versteckter Sidecar-Pfad: .<datei>.orko.json (führender Punkt = versteckt auf
    Linux/macOS/Nextcloud/Mobil, stört Galerie nicht). Neuer Standard seit 2026-06."""
    return target.with_name("." + target.name + SIDECAR_SUFFIX)


def _sidecar_path_legacy(target: Path) -> Path:
    """Alter (sichtbarer) Sidecar-Pfad <datei>.orko.json — nur fürs Lesen/Migrieren."""
    return target.with_name(target.name + SIDECAR_SUFFIX)


def _is_sidecar(name: str) -> bool:
    """Ist dieser Dateiname ein orkommander-Sidecar (versteckt ODER alt-sichtbar)?
    -> nie als normale Datei listen. Erkennt '.foto.jpg.orko.json' und 'foto.jpg.orko.json'."""
    return name.endswith(SIDECAR_SUFFIX)


def _sidecar_read(target: Path) -> dict:
    """Liest die Sidecar-Meta. Bevorzugt die versteckte Variante; fällt auf die alte
    sichtbare zurück (Bestand). Leeres dict wenn keine da / kaputt — fail-soft."""
    for sc in (_sidecar_path(target), _sidecar_path_legacy(target)):
        if sc.is_file():
            try:
                return json.loads(sc.read_text(encoding="utf-8")) or {}
            except (OSError, ValueError):
                return {}
    return {}


def _sidecar_write(target: Path, meta: dict) -> None:
    """Schreibt die Sidecar-Meta atomar (tmp+replace) als VERSTECKTE Datei. Migriert dabei
    eine evtl. vorhandene alte sichtbare Sidecar (löschen). Leeres dict -> Sidecar löschen."""
    sc = _sidecar_path(target)
    legacy = _sidecar_path_legacy(target)
    if not meta:
        sc.unlink(missing_ok=True)
        legacy.unlink(missing_ok=True)
        return
    tmp = sc.with_name(sc.name + ".tmp")
    tmp.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(sc)
    if legacy.exists():           # Migration: alte sichtbare Sidecar entfernen
        legacy.unlink(missing_ok=True)


def _xmp_rating_sync(target: Path, rating: int) -> None:
    """Schreibt Rating zusätzlich ins XMP der Datei (Lightroom/digiKam-Interop), wenn
    exiftool da ist. Fail-soft: ohne exiftool oder bei Fehler bleibt die JSON-Sidecar SSOT."""
    if not shutil.which("exiftool"):
        return
    import subprocess
    try:
        subprocess.run(
            ["exiftool", "-overwrite_original", f"-XMP:Rating={int(rating)}", str(target)],
            capture_output=True, timeout=20, check=False)
    except (OSError, subprocess.SubprocessError):
        pass


@app.get(f"{ROOT}/api/sidecar/get")
async def sidecar_get(root: str = "", path: str = "") -> JSONResponse:
    """Liest die Sidecar-Meta einer Datei (Rating/Tags/Caption/Notiz/KI-Flag)."""
    target = _safe(root, path)
    if not target.exists():
        raise HTTPException(404, "Nicht gefunden")
    return JSONResponse({"meta": _sidecar_read(target)})


@app.post(f"{ROOT}/api/sidecar/set")
async def sidecar_set(root: str = Form(...), path: str = Form(...),
                      meta: str = Form(...)) -> JSONResponse:
    """Setzt die Sidecar-Meta (merge in bestehende). `meta` ist ein JSON-Objekt.
    Rating wird zusätzlich ins XMP gespiegelt (exiftool, fail-soft). SSOT bleibt die JSON-Sidecar."""
    target = _safe(root, path)
    if not target.is_file():
        raise HTTPException(404, "Keine Datei")
    try:
        patch = json.loads(meta)
        if not isinstance(patch, dict):
            raise ValueError
    except ValueError:
        raise HTTPException(400, "meta muss ein JSON-Objekt sein")
    cur = _sidecar_read(target)
    cur.update(patch)
    # Leere Werte (None/"") entfernen sauberen Schlüssel
    cur = {k: v for k, v in cur.items() if v not in (None, "", [], {})}
    _sidecar_write(target, cur)
    if "rating" in patch and isinstance(patch["rating"], int):
        loop = asyncio.get_event_loop()
        await loop.run_in_executor(None, lambda: _xmp_rating_sync(target, patch["rating"]))
    return JSONResponse({"meta": cur})


# ── Foto-Cockpit Routen (Welle 1) ──
# photo/* (exif, histogram, geo-index/set, vision-tag, rate, generative, face-cluster)
# leben in photo_routes.py (entkoppelt, testbar). Helfer kommen als deps-Dict herein —
# kein Import-Zyklus. exif/histogram/geo nutzen exiftool+Pillow, vision-tag orkoprox.
def _enable_flag(name: str) -> bool:
    """ENABLE_*-Flag aus der Umgebung (1/true/yes = an). Default-OFF für RCE-/Art.9-Nähe."""
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


async def _run_blocking(fn):
    """Führt eine blockierende Funktion (subprocess/Pillow/orkoprox) im Executor aus."""
    return await asyncio.get_event_loop().run_in_executor(None, fn)


from photo_routes import register_photo_routes  # noqa: E402

register_photo_routes(app, {
    "ROOT": ROOT,
    "safe": _safe,
    "sidecar_read": _sidecar_read,
    "sidecar_write": _sidecar_write,
    "xmp_rating_sync": _xmp_rating_sync,
    "orkoprox_vision": orkoprox_vision,
    "THUMB_EXT": _THUMB_EXT,
    "enable_flag": _enable_flag,
    "run_blocking": _run_blocking,
})


# ── Embed-Index-Service (Fundament W0.3) ──
# Semantischer Datei-Index als regenerierbarer Cache in ~/.cache/orkommander (NIE im
# Sync-Pfad). EIN Index für semantik/dokument/foto-Suche. Inkrementell (mtime+sha-Skip),
# numpy-Matmul-Cosine-Ranking (KEIN FAISS — Build-Drift). SSOT bleibt die Datei selbst.
SEMANTIC_DB = HOME / ".cache" / "orkommander" / "semantic.db"
_INDEX_EXT = {".txt", ".md", ".markdown", ".rst", ".org", ".tex",
              ".py", ".js", ".ts", ".jsx", ".tsx", ".json", ".yaml", ".yml",
              ".html", ".css", ".sh", ".go", ".rs", ".java", ".c", ".cpp", ".h",
              ".csv", ".log", ".ini", ".toml", ".cfg"}
_INDEX_MAX_BYTES = 2_000_000          # Text-Dateien <2MB (wie fs_search)
_INDEX_CHUNK_CHARS = 2000             # Chunk-Größe für Embedding


def _semantic_conn():
    """Öffnet (und initialisiert) die semantic.db. Regenerierbar — Schema-Drop bei Bedarf."""
    import sqlite3
    SEMANTIC_DB.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(SEMANTIC_DB))
    conn.execute(
        "CREATE TABLE IF NOT EXISTS chunks ("
        " path TEXT, root TEXT, rel TEXT, mtime INTEGER, sha TEXT,"
        " kind TEXT, chunk_idx INTEGER, text TEXT, vector BLOB,"
        " PRIMARY KEY (path, chunk_idx))")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_path ON chunks(path)")
    return conn


def _file_sha(p: Path) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for blk in iter(lambda: f.read(65536), b""):
            h.update(blk)
    return h.hexdigest()


def _chunk_text(text: str) -> list[str]:
    """Zerlegt Text in ~2000-Zeichen-Chunks an Absatzgrenzen (grob, KISS)."""
    text = text.strip()
    if len(text) <= _INDEX_CHUNK_CHARS:
        return [text] if text else []
    chunks, cur = [], []
    size = 0
    for para in text.split("\n\n"):
        if size + len(para) > _INDEX_CHUNK_CHARS and cur:
            chunks.append("\n\n".join(cur))
            cur, size = [], 0
        cur.append(para)
        size += len(para)
    if cur:
        chunks.append("\n\n".join(cur))
    return [c for c in chunks if c.strip()]


def _semantic_build(base: Path, root: str) -> dict:
    """Inkrementeller Index-Build über einen Ordner. Skippt unveränderte Dateien
    (mtime+sha). Embeddet neue/geänderte Chunks via orkoprox_embed. Gibt Statistik."""
    import struct
    conn = _semantic_conn()
    indexed = skipped = removed = 0
    seen_paths = set()
    pending: list[tuple] = []          # (path, root, rel, mtime, sha, kind, idx, text)
    pending_texts: list[str] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if not _is_blocked(Path(dirpath) / d)]
        for fn in filenames:
            fp = Path(dirpath) / fn
            if _is_blocked(fp) or fp.suffix.lower() not in _INDEX_EXT:
                continue
            try:
                st = fp.stat()
            except OSError:
                continue
            if st.st_size > _INDEX_MAX_BYTES:
                continue
            spath = str(fp)
            seen_paths.add(spath)
            mtime = int(st.st_mtime)
            row = conn.execute(
                "SELECT mtime, sha FROM chunks WHERE path=? LIMIT 1", (spath,)).fetchone()
            if row and row[0] == mtime:
                skipped += 1
                continue
            sha = _file_sha(fp)
            if row and row[1] == sha:
                conn.execute("UPDATE chunks SET mtime=? WHERE path=?", (mtime, spath))
                skipped += 1
                continue
            try:
                text = fp.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            conn.execute("DELETE FROM chunks WHERE path=?", (spath,))
            rel = str(fp.relative_to(base))
            for ci, chunk in enumerate(_chunk_text(text)):
                pending.append((spath, root, rel, mtime, sha, "text", ci, chunk))
                pending_texts.append(chunk)
            indexed += 1
    # Entfernte Dateien aus dem Index löschen
    for (old_path,) in conn.execute(
            "SELECT DISTINCT path FROM chunks WHERE path LIKE ?", (str(base) + "%",)).fetchall():
        if old_path not in seen_paths and Path(old_path).is_relative_to(base):
            if not Path(old_path).exists():
                conn.execute("DELETE FROM chunks WHERE path=?", (old_path,))
                removed += 1
    # Embeddings in Batches holen + speichern
    if pending_texts:
        vecs = orkoprox_embed(pending_texts)
        for (rowmeta, vec) in zip(pending, vecs, strict=False):
            blob = struct.pack(f"{len(vec)}f", *vec)
            conn.execute(
                "INSERT OR REPLACE INTO chunks"
                " (path, root, rel, mtime, sha, kind, chunk_idx, text, vector)"
                " VALUES (?,?,?,?,?,?,?,?,?)", (*rowmeta, blob))
    conn.commit()
    conn.close()
    return {"indexed": indexed, "skipped": skipped, "removed": removed,
            "chunks": len(pending_texts)}


def _semantic_query(base: Path, query: str, top_k: int = 20, kind: str | None = None) -> list[dict]:
    """Semantische Suche im Index unter `base`: Query embedden + numpy-Cosine-Rank.
    kind=None sucht über alle Chunk-Arten (Text). kind='photo' grenzt auf Foto-Captions
    ein (W1.6 Foto-Suche) — derselbe Index, ein numpy-Cosine, kein zweiter Service."""
    import numpy as np
    conn = _semantic_conn()
    if kind:
        rows = conn.execute(
            "SELECT path, rel, chunk_idx, text, vector FROM chunks WHERE path LIKE ? AND kind=?",
            (str(base) + "%", kind)).fetchall()
    else:
        rows = conn.execute(
            "SELECT path, rel, chunk_idx, text, vector FROM chunks WHERE path LIKE ?",
            (str(base) + "%",)).fetchall()
    conn.close()
    if not rows:
        return []
    qvec = np.asarray(orkoprox_embed([query])[0], dtype=np.float32)
    qn = qvec / (np.linalg.norm(qvec) + 1e-9)
    mat = np.stack([
        np.frombuffer(r[4], dtype=np.float32) for r in rows])
    mat = mat / (np.linalg.norm(mat, axis=1, keepdims=True) + 1e-9)
    scores = mat @ qn
    order = np.argsort(-scores)[:top_k]
    out = []
    for i in order:
        r = rows[int(i)]
        out.append({"path": r[0], "rel": r[1], "chunk_idx": r[2],
                    "snippet": (r[3] or "")[:240], "score": round(float(scores[int(i)]), 4)})
    return out


@app.post(f"{ROOT}/api/semantic/build")
async def semantic_build(root: str = Form(...), path: str = Form("")) -> JSONResponse:
    """Baut/aktualisiert den semantischen Index über einen lokalen Ordner (inkrementell)."""
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert (ORKOPROX_URL in .env)")
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(400, "Kein Ordner")
    loop = asyncio.get_event_loop()
    try:
        stats = await loop.run_in_executor(None, lambda: _semantic_build(base, root))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Index-Build fehlgeschlagen: {str(e)[:140]}")
    return JSONResponse(stats)


@app.get(f"{ROOT}/api/semantic/search")
async def semantic_search(root: str = "", path: str = "", q: str = "",
                          top_k: int = 20) -> JSONResponse:
    """Semantische Suche im Index unter dem Ordner (Bedeutung, nicht Substring)."""
    q = q.strip()
    if not q:
        return JSONResponse({"hits": []})
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert (ORKOPROX_URL in .env)")
    base = _safe(root, path)
    loop = asyncio.get_event_loop()
    try:
        hits = await loop.run_in_executor(
            None, lambda: _semantic_query(base, q, min(top_k, 50)))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Suche fehlgeschlagen: {str(e)[:140]}")
    return JSONResponse({"hits": hits})


# ── Foto-Suche (Welle 1, W1.6) ──
# Caption/Tags aus den Foto-Sidecars (vision-tag) embedden -> semantic.db als kind='photo'.
# DRY: derselbe Index + dasselbe numpy-Cosine wie die Text-Suche (kein FAISS, kein
# zweiter Service). Inkrementell über mtime der Datei (Caption ändert sich mit der Datei).
_PHOTO_EXT_IDX = {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"}


def _photo_index(base: Path, root: str) -> dict:
    """Indexiert Foto-Captions/Tags eines Ordners (rekursiv) in die semantic.db.
    Nur Bilder MIT Caption/Tags im Sidecar (vision-tag muss vorher gelaufen sein).
    Skippt unveränderte (mtime). Embeddet die Caption + Tags als EINEN Chunk pro Bild."""
    import struct
    conn = _semantic_conn()
    indexed = skipped = 0
    pending: list[tuple] = []
    pending_texts: list[str] = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if not _is_blocked(Path(dirpath) / d)]
        for fn in filenames:
            fp = Path(dirpath) / fn
            if fp.suffix.lower() not in _PHOTO_EXT_IDX or _is_blocked(fp):
                continue
            meta = _sidecar_read(fp)
            cap = (meta.get("caption") or "").strip()
            tags = meta.get("tags") or []
            text = (cap + " " + " ".join(str(t) for t in tags)).strip()
            if not text:
                continue                       # ohne Caption nichts zu suchen
            try:
                mtime = int(fp.stat().st_mtime)
            except OSError:
                continue
            spath = str(fp)
            row = conn.execute(
                "SELECT mtime FROM chunks WHERE path=? AND kind='photo' LIMIT 1", (spath,)).fetchone()
            if row and row[0] == mtime:
                skipped += 1
                continue
            conn.execute("DELETE FROM chunks WHERE path=? AND kind='photo'", (spath,))
            rel = str(fp.relative_to(base))
            pending.append((spath, root, rel, mtime, "", "photo", 0, text))
            pending_texts.append(text)
            indexed += 1
    if pending_texts:
        vecs = orkoprox_embed(pending_texts)
        for (rowmeta, vec) in zip(pending, vecs, strict=False):
            blob = struct.pack(f"{len(vec)}f", *vec)
            conn.execute(
                "INSERT OR REPLACE INTO chunks"
                " (path, root, rel, mtime, sha, kind, chunk_idx, text, vector)"
                " VALUES (?,?,?,?,?,?,?,?,?)", (*rowmeta, blob))
    conn.commit()
    conn.close()
    return {"indexed": indexed, "skipped": skipped}


@app.post(f"{ROOT}/api/photo/index")
async def photo_index(root: str = Form(...), path: str = Form("")) -> JSONResponse:
    """Baut den Foto-Suchindex über einen Ordner (Captions/Tags der Sidecars)."""
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert (ORKOPROX_URL in .env)")
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(400, "Kein Ordner")
    try:
        stats = await _run_blocking(lambda: _photo_index(base, root))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Foto-Index fehlgeschlagen: {str(e)[:140]}")
    return JSONResponse(stats)


@app.get(f"{ROOT}/api/photo/search")
async def photo_search(root: str = "", path: str = "", q: str = "",
                       top_k: int = 30) -> JSONResponse:
    """Semantische Foto-Suche ('Strand bei Sonnenuntergang') über die Caption-Embeddings."""
    q = q.strip()
    if not q:
        return JSONResponse({"hits": []})
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert (ORKOPROX_URL in .env)")
    base = _safe(root, path)
    try:
        hits = await _run_blocking(lambda: _semantic_query(base, q, min(top_k, 60), kind="photo"))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Foto-Suche fehlgeschlagen: {str(e)[:140]}")
    return JSONResponse({"hits": hits})


@app.post(f"{ROOT}/api/fs/save")
async def fs_save(root: str = Form(...), path: str = Form(...),
                  content: str = Form("")) -> JSONResponse:    # leerer Inhalt ist erlaubt
    target = _safe(root, path)
    if target.is_dir():
        raise HTTPException(400, "Ziel ist ein Verzeichnis")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(content, encoding="utf-8")
    return JSONResponse({"saved": True, "path": path})


# ── Operation-Log + Papierkorb (Undo-Fundament, Strg+Z) ──
# In-Memory LIFO-Stack (überlebt keinen Neustart — "letzte Aktionen zurück", kein Versionssystem).
# Trash bleibt persistent auf Platte unter .orko_web/trash/.
TRASH_DIR = OUT_DIR / "trash"
OP_LOG: list[dict] = []
_op_seq = 0


def _record_op(op: dict) -> None:
    global _op_seq
    _op_seq += 1
    op["id"] = _op_seq
    OP_LOG.append(op)
    if len(OP_LOG) > 200:
        OP_LOG.pop(0)


def _to_trash(target: Path) -> Path:
    """Verschiebt nach Trash statt Hard-Delete. Gibt den Trash-Pfad zurück (für Undo)."""
    import shutil as _sh
    TRASH_DIR.mkdir(parents=True, exist_ok=True)
    stamp = uuid.uuid4().hex[:8]
    dest = TRASH_DIR / f"{stamp}__{target.name}"
    _sh.move(str(target), str(dest))
    return dest


@app.post(f"{ROOT}/api/fs/delete")
async def fs_delete(root: str = Form(...), path: str = Form(...)) -> JSONResponse:
    # Virtual Provider? → Entität löschen (NICHT undoable — Frontend macht harten Confirm)
    if root.startswith("prov_") and root in PROVIDERS:
        prov = PROVIDERS[root]
        if not hasattr(prov, "delete"):
            raise HTTPException(400, "Löschen wird von diesem Provider nicht unterstützt")
        try:
            await prov.delete(path)
        except PermissionError:
            raise HTTPException(403, "Kein Löschrecht (Scope fehlt)")
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, str(e)[:120])
        return JSONResponse({"deleted": True, "undoable": False})
    target = _safe(root, path)
    if target in (r.resolve() for r in ROOTS.values()):
        raise HTTPException(400, "Wurzel kann nicht geloescht werden")
    if not target.exists():
        raise HTTPException(404, "nicht gefunden")
    trashed = _to_trash(target)        # Papierkorb statt rmtree/unlink → wiederherstellbar
    _record_op({"type": "delete", "orig_root": root, "orig_path": path, "trash": str(trashed)})
    return JSONResponse({"deleted": True, "undoable": True})


@app.post(f"{ROOT}/api/fs/move")
async def fs_move(src_root: str = Form(...), src_path: str = Form(...),
                  dst_root: str = Form(...), dst_dir: str = Form(""),
                  copy: int = Form(0),
                  on_conflict: str = Form("rename")) -> JSONResponse:
    """Verschieben/Kopieren (Commander-Kern, auch zwischen Wurzeln/Panes).
    on_conflict bei existierendem Zielnamen: rename (Default, _copy-Suffix,
    abwärtskompatibel) | overwrite (Ziel ersetzen) | skip (nichts tun, ok:False)."""
    import shutil as _sh
    src = _safe(src_root, src_path)
    if not src.exists():
        raise HTTPException(404, "Quelle nicht gefunden")
    dst_base = _safe(dst_root, dst_dir)
    dst_base.mkdir(parents=True, exist_ok=True)
    dst = dst_base / src.name
    if dst.exists():
        if on_conflict == "skip":
            return JSONResponse({"ok": False, "skipped": True, "name": dst.name})
        if on_conflict == "overwrite":
            if dst.is_dir():
                _sh.rmtree(dst)
            else:
                dst.unlink()
        else:
            dst = dst_base / f"{src.stem}_copy{src.suffix}"
    if copy:
        (_sh.copytree if src.is_dir() else _sh.copyfile)(src, dst)
        _record_op({"type": "copy", "made_root": dst_root, "made_path": str(dst.relative_to(ROOTS[dst_root].resolve()))})
    else:
        _sh.move(str(src), str(dst))
        _record_op({"type": "move", "from_root": src_root, "from_path": src_path,
                    "to_root": dst_root, "to_path": str(dst.relative_to(ROOTS[dst_root].resolve()))})
    return JSONResponse({"ok": True, "name": dst.name})


@app.post(f"{ROOT}/api/fs/rename")
async def fs_rename(root: str = Form(...), path: str = Form(...),
                    newname: str = Form(...)) -> JSONResponse:
    src = _safe(root, path)
    if not src.exists():
        raise HTTPException(404, "nicht gefunden")
    safe_name = Path(newname).name  # keine Pfad-Tricks
    dst = _safe(root, str(src.relative_to(ROOTS[root].resolve()).parent / safe_name))
    if dst.exists() and dst != src:                 # kein stilles Überschreiben
        raise HTTPException(409, f"{safe_name} existiert bereits")
    src.rename(dst)
    rel_parent = str(src.relative_to(ROOTS[root].resolve()).parent)
    new_rel = (rel_parent + "/" + safe_name).lstrip("/")
    _record_op({"type": "rename", "root": root, "from_path": new_rel, "old_name": src.name})
    return JSONResponse({"ok": True, "name": dst.name})


@app.post(f"{ROOT}/api/fs/undo")
async def fs_undo() -> JSONResponse:
    """Macht die letzte Datei-Operation rückgängig (LIFO). Delete→aus Trash, Move→zurück,
    Rename→alter Name, Copy→Kopie löschen (in Trash)."""
    import shutil as _sh
    if not OP_LOG:
        raise HTTPException(400, "Nichts rückgängig zu machen")
    op = OP_LOG.pop()
    t = op["type"]
    try:
        if t == "delete":
            orig = _safe(op["orig_root"], op["orig_path"])
            _sh.move(op["trash"], str(orig)); desc = f"Wiederhergestellt: {orig.name}"
        elif t == "move":
            cur = _safe(op["to_root"], op["to_path"]); back = _safe(op["from_root"], op["from_path"])
            back.parent.mkdir(parents=True, exist_ok=True); _sh.move(str(cur), str(back)); desc = f"Zurückverschoben: {back.name}"
        elif t == "rename":
            cur = _safe(op["root"], op["from_path"]); old = cur.parent / op["old_name"]
            cur.rename(old); desc = f"Name zurück: {op['old_name']}"
        elif t == "copy":
            made = _safe(op["made_root"], op["made_path"]); _to_trash(made); desc = f"Kopie entfernt: {made.name}"
        else:
            raise HTTPException(400, "Nicht rückgängig-fähig")
    except (OSError, KeyError) as e:
        raise HTTPException(500, f"Undo fehlgeschlagen: {e}")
    return JSONResponse({"ok": True, "desc": desc, "remaining": len(OP_LOG)})


@app.get(f"{ROOT}/api/fs/undo-info")
async def fs_undo_info() -> JSONResponse:
    """Was würde Undo rückgängig machen? (für Button-Label/Tooltip)"""
    if not OP_LOG:
        return JSONResponse({"available": False})
    op = OP_LOG[-1]
    label = {"delete": "Löschen", "move": "Verschieben", "rename": "Umbenennen", "copy": "Kopieren"}.get(op["type"], op["type"])
    return JSONResponse({"available": True, "label": label, "count": len(OP_LOG)})


@app.post(f"{ROOT}/api/fs/batch-rename")
async def fs_batch_rename(root: str = Form(...), pairs: str = Form(...)) -> JSONResponse:
    """Multi-Rename: pairs = JSON [{path, newname}, ...]. Kollisions-sicher + zyklus-fest
    (zwei Phasen über Temp-Namen, damit a→b & b→a nicht überschreiben)."""
    try:
        items = json.loads(pairs)
    except (ValueError, TypeError):
        raise HTTPException(400, "Ungültige Liste")
    if not isinstance(items, list) or not items:
        raise HTTPException(400, "Leere Liste")
    if len(items) > 1000:
        raise HTTPException(400, "Zu viele Dateien (max 1000)")
    plan = []  # (src_path, final_path)
    finals = set()
    for it in items:
        src = _safe(root, it["path"])
        if not src.exists():
            raise HTTPException(404, f"nicht gefunden: {it['path']}")
        safe_name = Path(it["newname"]).name
        if not safe_name:
            raise HTTPException(400, "Leerer Name")
        dst = src.parent / safe_name
        if str(dst) in finals:
            raise HTTPException(409, f"Doppelter Zielname: {safe_name}")
        finals.add(str(dst))
        # Kollision mit EXISTIERENDER Datei, die NICHT selbst umbenannt wird → Block
        if dst.exists() and dst != src and str(dst) not in {str(_safe(root, x["path"])) for x in items}:
            raise HTTPException(409, f"{safe_name} existiert bereits")
        plan.append((src, dst))
    # Phase 1: alle auf eindeutige Temp-Namen (zyklus-fest), Phase 2: Temp → final
    tmps = []
    for idx, (src, dst) in enumerate(plan):
        tmp = src.parent / f".orkoren_{idx}_{src.name}"
        src.rename(tmp); tmps.append((tmp, dst))
    for tmp, dst in tmps:
        tmp.rename(dst)
    return JSONResponse({"ok": True, "renamed": len(plan)})


def _img_thumb_bytes(fp: Path, px: int = 384) -> bytes | None:
    """Bild → kleines JPEG-Thumbnail als Rohbytes (token-sparend für Vision). None bei Fehler."""
    try:
        import io

        from PIL import Image
        with Image.open(fp) as im:
            im.draft("RGB", (px, px))
            im = im.convert("RGB")
            im.thumbnail((px, px), Image.LANCZOS)
            buf = io.BytesIO(); im.save(buf, "JPEG", quality=80)
        return buf.getvalue()
    except Exception:  # noqa: BLE001
        return None


@app.post(f"{ROOT}/api/fs/ai-rename")
async def fs_ai_rename(root: str = Form(...), paths: str = Form(...), instruction: str = Form("")) -> JSONResponse:
    """KI-Benennungs-VORSCHLAG (schreibt NICHT): Orko schaut jedes Bild an + schlägt einen
    Dateinamen nach instruction vor. Ergebnis → Frontend-Vorschau, User bestätigt via batch-rename (SANE)."""
    try:
        rels = json.loads(paths)
    except (ValueError, TypeError):
        raise HTTPException(400, "Ungültige Liste")
    if not isinstance(rels, list) or not rels:
        raise HTTPException(400, "Leere Liste")
    if len(rels) > 60:
        raise HTTPException(400, "Zu viele Bilder für einen KI-Lauf (max 60)")
    instr = (instruction or "").strip() or "Vergib einen kurzen, beschreibenden Dateinamen nach Bildinhalt."
    prompt_prefix = ("Du benennst Bilddateien. Antworte mit EINEM kurzen Dateinamen OHNE Endung, "
                      "nur Kleinbuchstaben/Ziffern/Unterstrich, keine Umlaute, max 50 Zeichen, KEINE Erklärung. "
                      "Folge der Nutzer-Vorgabe. Wenn das Bild nicht zur Vorgabe passt, antworte exakt mit SKIP.")
    out = []
    for rel in rels:
        fp = _safe(root, rel)
        if not fp.is_file() or _is_blocked(fp):
            continue
        ext = fp.suffix
        thumb = _img_thumb_bytes(fp)
        if not thumb:
            continue
        try:
            vprompt = f"{prompt_prefix}\nVorgabe: {instr}\nAktueller Name: {fp.name}"
            raw = orkoprox_vision(thumb, vprompt, mime="image/jpeg", model="vision_x",
                                  max_tokens=40, timeout=60).strip()
            import re as _re
            base = _re.sub(r"[^a-z0-9_]+", "_", raw.lower()).strip("_")[:50]
            if not base or raw.upper().startswith("SKIP"):
                out.append({"path": rel, "old": fp.name, "newname": None, "skip": True})
            else:
                out.append({"path": rel, "old": fp.name, "newname": base + ext})
        except Exception as e:  # noqa: BLE001
            out.append({"path": rel, "old": fp.name, "newname": None, "error": str(e)[:80]})
    # Eindeutigkeit: bei Namens-Kollision _2/_3 anhängen (vor der User-Vorschau)
    seen: dict[str, int] = {}
    for it in out:
        nn = it.get("newname")
        if not nn:
            continue
        if nn in seen:
            seen[nn] += 1
            stem, dot, ex = nn.rpartition(".")
            it["newname"] = f"{stem}_{seen[nn]}{dot}{ex}" if dot else f"{nn}_{seen[nn]}"
        else:
            seen[nn] = 1
    return JSONResponse({"suggestions": out})


@app.post(f"{ROOT}/api/fs/mkdir")
async def fs_mkdir(root: str = Form(...), path: str = Form(...)) -> JSONResponse:
    # Virtual Provider? → neuer Ordner = neue Entität (write-Scope nötig)
    if root.startswith("prov_") and root in PROVIDERS:
        prov = PROVIDERS[root]
        if not hasattr(prov, "mkdir"):
            raise HTTPException(400, "Anlegen wird von diesem Provider nicht unterstützt")
        parent = "/".join(path.split("/")[:-1])
        name = path.split("/")[-1]
        try:
            await prov.mkdir(parent, name)
        except PermissionError:
            raise HTTPException(403, "Kein Schreibrecht (Scope fehlt)")
        except Exception as e:  # noqa: BLE001
            raise HTTPException(400, str(e)[:120])
        return JSONResponse({"ok": True})
    target = _safe(root, path)
    target.mkdir(parents=True, exist_ok=True)
    return JSONResponse({"ok": True})


@app.post(f"{ROOT}/api/fs/newfile")
async def fs_newfile(root: str = Form(...), dir: str = Form(""),
                     name: str = Form(...), content: str = Form("")) -> JSONResponse:
    """Neue (leere) Datei im Ordner anlegen. Kollisions-Schutz (Suffix -2)."""
    safe_name = Path(name).name                 # keine Pfad-Tricks
    if not safe_name:
        raise HTTPException(400, "Kein Dateiname")
    base = _safe(root, dir)
    base.mkdir(parents=True, exist_ok=True)
    dst = base / safe_name
    stem, suf = (dst.stem, dst.suffix or ".md")
    if not dst.suffix:
        dst = base / f"{safe_name}.md"          # Default-Endung .md
    n = 2
    while dst.exists():
        dst = base / f"{stem}-{n}{suf}"; n += 1
    dst.write_text(content, encoding="utf-8")
    return JSONResponse({"ok": True, "name": dst.name,
                         "rel": str(dst.relative_to(ROOTS[root].resolve()))})


# Schema: erlaubte Orko-Ordner-Aktionen (Frontmatter `actions:`). Editierbar, aber validiert.
ORKO_FOLDER_ACTIONS = {
    "summarize": "Inhalte zusammenfassen",
    "qa": "Fragen zum Ordner beantworten",
    "organize": "Aufräum-/Struktur-Vorschlag",
    "draft": "Neuen Entwurf passend zum Ordner schreiben",
    "review": "Inhalte prüfen/Feedback geben",
}


@app.get(f"{ROOT}/api/folder/profile")
async def folder_profile(root: str, path: str = "") -> JSONResponse:
    """Deterministisches Ordner-Profil (KEIN LLM): Fakten (gezählt) + Orko-Status.
    Ein Ordner mit _orko.md ist ein 'Orko-Ordner' → Frontmatter `actions:` schaltet
    kontext-spezifische Aktionen frei (schema-validiert). Sonst nur Fakten + Angebot,
    ihn zum Orko-Ordner zu machen."""
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(404, "Kein Ordner")
    # Fakten zählen (Logik, nicht LLM)
    counts: dict[str, int] = {}
    total_bytes = 0
    newest = None
    for p in base.iterdir():
        if p.name.startswith(".") or _is_blocked(p):
            continue
        if p.is_dir():
            counts["dir"] = counts.get("dir", 0) + 1
            continue
        ext = p.suffix.lower()
        kind = ("image" if ext in IMAGE_EXT else "video" if ext in VIDEO_EXT
                else "audio" if ext in {".mp3", ".wav", ".m4a", ".flac", ".ogg"}
                else "pdf" if ext == ".pdf" else "text" if ext in TEXT_EXT else "other")
        counts[kind] = counts.get(kind, 0) + 1
        try:
            st = p.stat(); total_bytes += st.st_size
            if newest is None or st.st_mtime > newest[1]:
                newest = (p.name, st.st_mtime)
        except OSError:
            pass
    # Unterordner-Struktur (1 Ebene, mit grobem Inhalt) — damit Orko die Struktur kennt
    subdirs = []
    for p in sorted(base.iterdir()):
        if p.is_dir() and not p.name.startswith(".") and not _is_blocked(p):
            try:
                kids = [k.name for k in list(p.iterdir())[:8] if not k.name.startswith(".")]
            except OSError:
                kids = []
            subdirs.append({"name": p.name, "sample": kids,
                            "is_orko": (p / CONTEXT_FILE).is_file()})
    # Orko-Status
    fm, body = _read_orko(base)
    is_orko = bool(fm) or bool(body)
    raw_actions = fm.get("actions") or []
    if isinstance(raw_actions, str):
        raw_actions = [a.strip() for a in raw_actions.split(",") if a.strip()]
    actions = [{"id": a, "label": ORKO_FOLDER_ACTIONS[a]} for a in raw_actions if a in ORKO_FOLDER_ACTIONS]
    return JSONResponse({
        "root": root, "path": path,
        "counts": counts, "total_bytes": total_bytes,
        "newest": newest[0] if newest else None,
        "is_orko": is_orko,
        "purpose": (fm.get("purpose") or "").strip() if isinstance(fm.get("purpose"), str) else "",
        "actions": actions,
        "subdirs": subdirs,
        "available_actions": [{"id": k, "label": v} for k, v in ORKO_FOLDER_ACTIONS.items()],
    })


@app.post(f"{ROOT}/api/folder/make-orko")
async def folder_make_orko(root: str = Form(...), path: str = Form(""),
                           purpose: str = Form(""), actions: str = Form("qa,summarize"),
                           body: str = Form(""), overwrite: int = Form(0)) -> JSONResponse:
    """Macht einen Ordner zum 'Orko-Ordner': legt _orko.md mit validiertem Frontmatter an.
    Optionaler `body` = der mit Orko erarbeitete Kontext-Text (was soll dieser Ordner?)."""
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(404, "Kein Ordner")
    f = base / CONTEXT_FILE
    if f.exists() and not overwrite:
        raise HTTPException(409, "_orko.md existiert bereits")
    acts = [a.strip() for a in actions.split(",") if a.strip() in ORKO_FOLDER_ACTIONS] or ["qa"]
    safe_purpose = (purpose or "Kurz beschreiben, wofür dieser Ordner da ist.").replace("\n", " ")[:300]
    fm = f"---\nmode: own\nactions: [{', '.join(acts)}]\npurpose: {safe_purpose}\n---\n\n"
    text = body.strip() or "<!-- Kontext für Orko: was hier liegt, Konventionen, Ziele. -->"
    f.write_text(fm + text + "\n", encoding="utf-8")
    return JSONResponse({"ok": True, "created": CONTEXT_FILE})


@app.post(f"{ROOT}/api/folder/suggest-orko")
async def folder_suggest_orko(root: str = Form(...), path: str = Form("")) -> JSONResponse:
    """Orko schlägt aus der Ordner-STRUKTUR (inkl. Unterordner) einen _orko.md-Entwurf vor.
    Echter struktureller Input → LLM ist hier sinnvoll (nicht raten über Einzelnamen)."""
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(404, "Kein Ordner")
    files = [p.name for p in sorted(base.iterdir()) if p.is_file() and not p.name.startswith(".")][:30]
    subs = []
    for p in sorted(base.iterdir()):
        if p.is_dir() and not p.name.startswith(".") and not _is_blocked(p):
            try:
                kids = [k.name for k in list(p.iterdir())[:6] if not k.name.startswith(".")]
            except OSError:
                kids = []
            subs.append(f"  - {p.name}/ : {', '.join(kids) or '(leer)'}")
    struct = f"Ordner: {path or '/'}\nDateien: {', '.join(files) or '(keine)'}\nUnterordner:\n" + ("\n".join(subs) or "  (keine)")
    prompt = (
        "Du hilfst, eine _orko.md-Projektdatei für einen Ordner zu entwerfen. Analysiere die STRUKTUR "
        "(inkl. Unterordner) und schreibe einen kurzen Markdown-Vorschlag: (1) **Zweck** des Ordners "
        "in 1 Satz, (2) **Was die Unterordner enthalten/wofür sie sind** (pro Unterordner 1 Zeile), "
        "(3) **Konventionen/nächste Schritte** falls erkennbar. Sei konkret, kein Geschwafel, keine Vorrede.\n\n"
        f"STRUKTUR:\n{struct}"
    )
    out = await asyncio.get_event_loop().run_in_executor(
        None, lambda: orkoprox_chat([{"role": "user", "content": prompt}], model="chat", timeout=60))
    return JSONResponse({"suggestion": _strip_llm_prose(out)})


@app.get(f"{ROOT}/api/context/resolve")
async def context_resolve(root: str = "orko", path: str = "") -> JSONResponse:
    """Wirksamer Ordner-Kontext (Transparenz-Pane): layers ohne body, defaults, mode.
    system_prompt wird NICHT roh an die UI gegeben (nur Laenge/Quelle pro layer)."""
    ctx = resolve_context(root, path)
    return JSONResponse({k: v for k, v in ctx.items() if k != "system_prompt"})


@app.get(f"{ROOT}/api/context/presets")
async def context_presets() -> JSONResponse:
    """Liste der globalen Kontext-Presets (_orko_presets/*.md)."""
    pdir = ROOTS["orko"].resolve() / PRESETS_DIR
    out = []
    if pdir.is_dir():
        for f in sorted(pdir.glob("*.md")):
            fm, _ = _split_frontmatter(f.read_text(encoding="utf-8", errors="replace"))
            out.append({"id": f.stem, "label": fm.get("label", f.stem)})
    return JSONResponse(out)


# ── Agent-Edit-Schleife: Datei + Ordner-Kontext + Aktion -> Vorschlag (Diff vor Schreiben) ──
HISTORY_DIR = ".orko/history"

# Vorrede/Nachrede, die kleine Modelle trotz System-Prompt manchmal anhaengen.
_PROSE_RE = re.compile(
    r"^\s*(hier ist|hier kommt|klar[,!]|gerne[,!]|natürlich[,!]|sicher[,!]|"
    r"ich habe|ich würde|der überarbeitete|die überarbeitete|folgendermaßen|"
    r"here is|here's|sure[,!]|certainly[,!]|i('ve| have))\b.*?:?\s*$",
    re.IGNORECASE)


def _strip_llm_prose(text: str) -> str:
    """Entfernt Code-Fences + typische Vorrede/Nachrede-ZEILEN. KONSERVATIV:
    fasst --- Trenner NIE an (legitimes Markdown/Frontmatter) und gibt NIE leer
    zurueck (Fallback: Original) — leeren statt verschmutzen waere schlimmer."""
    t = text.strip()
    t = re.sub(r"^```[a-zA-Z]*\n", "", t)
    t = re.sub(r"\n```\s*$", "", t).strip()
    lines = t.split("\n")
    # nur fuehrende/abschliessende reine Vorrede/Nachrede-Zeilen (+ folgende Leerzeile) weg
    while lines and _PROSE_RE.match(lines[0]):
        lines.pop(0)
        while lines and not lines[0].strip():
            lines.pop(0)
    while lines and _PROSE_RE.match(lines[-1]):
        lines.pop()
        while lines and not lines[-1].strip():
            lines.pop()
    cleaned = "\n".join(lines).strip()
    return cleaned if cleaned else t   # NIE leer ausliefern


@app.post(f"{ROOT}/api/agent/edit")
async def agent_edit(root: str = Form(...), path: str = Form(...),
                     action: str = Form(...),
                     selection: str = Form(""), hint: str = Form("")) -> JSONResponse:
    """Fuehrt eine Agent-Aktion im Ordner-Kontext aus. Liefert NUR den Vorschlag
    (schreibt NICHTS — das macht /apply nach Diff-Bestaetigung)."""
    act = AGENT_ACTIONS.get(action)
    if not act:
        raise HTTPException(400, f"Unbekannte Aktion: {action}")
    src = _safe(root, path)
    # Selektion schlaegt Ganzdatei (Token-Netz Stufe 2)
    content = selection.strip()
    if not content and action != "newfile":
        if not src.is_file():
            raise HTTPException(404, "Datei nicht gefunden")
        content = src.read_text(encoding="utf-8", errors="replace")
    ctx = resolve_context(root, path)
    # Token-Netz Stufe 1: grobe Schaetzung, Eskalation statt stiller Truncation
    est = (len(ctx["system_prompt"]) + len(content)) // 4
    tier = act["tier"]
    if est > 6000 and tier == "compose":
        tier = "long_context"
    sys_prompt = (ctx["system_prompt"] + "\n\n" if ctx["system_prompt"] else "") + act["system"]
    user = f"{act['instruction']}\n"
    if hint:
        user += f"Zusätzlicher Hinweis: {hint}\n"
    user += f"\n--- INHALT ---\n{content}" if action != "newfile" else f"\n{hint or content}"
    try:
        result = await asyncio.get_event_loop().run_in_executor(
            None, lambda: orkoprox_chat(
                [{"role": "system", "content": sys_prompt},
                 {"role": "user", "content": user}],
                model=tier, timeout=120, max_tokens=4000))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"LLM-Fehler: {e}")
    result = _strip_llm_prose(result)
    return JSONResponse({"action": action, "output": act["output"],
                         "suffix": act.get("suffix", ".md"),
                         "original": content, "proposal": result,
                         "context_layers": len(ctx["layers"]), "tier_used": tier})


@app.post(f"{ROOT}/api/voice/transcribe")
async def voice_transcribe(
        audio: UploadFile = File(...),
        refine: int = Form(1),                 # 1 = von Orko glätten/formulieren · 0 = roh
        instruction: str = Form(""),           # optionale Anweisung ("als Stichpunkte", "förmlich", …)
        selection: str = Form(""),             # markierter Text ("was soll damit passieren")
        root: str = Form(""), path: str = Form(""),   # für Folder-Kontext (optional)
        language: str = Form("de")) -> JSONResponse:
    """Voice → Text: Whisper (OVH via Proxy) + optional LLM-Veredelung im Folder-Kontext.
    Default OVH-Cloud (ORKOPROX_URL); lokale GPU ist eine separate Einstellung (transcribe-Tool)."""
    blob = await _read_capped(audio)
    loop = asyncio.get_event_loop()
    try:
        raw = await loop.run_in_executor(
            None, lambda: orkoprox_transcribe(blob, audio.filename or "voice.webm", language))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Transkription fehlgeschlagen: {str(e)[:140]}")
    if not raw:
        return JSONResponse({"raw": "", "text": "", "refined": False})
    if not refine:
        return JSONResponse({"raw": raw, "text": raw, "refined": False})
    # Veredelung: Folder-Kontext + optionale Anweisung + ggf. markierter Text als Bezug
    ctx = resolve_context(root, path) if root else {"system_prompt": "", "layers": []}
    sys_prompt = ((ctx["system_prompt"] + "\n\n") if ctx.get("system_prompt") else "") + (
        "Du bist ein Schreib-Assistent. Wandle das diktierte Roh-Transkript in sauberen, "
        "gut lesbaren Text um: Füllwörter/Versprecher raus, Sätze glätten, Sprache des Diktats "
        "beibehalten, Markdown wo sinnvoll. Gib NUR den fertigen Text aus — keine Vorrede, "
        "keine Erklärung, keine Code-Fences.")
    user = ""
    if selection.strip():
        user += f"Bezugstext (markiert):\n{selection.strip()}\n\n"
    if instruction.strip():
        user += f"Anweisung: {instruction.strip()}\n\n"
    user += f"Diktiertes Roh-Transkript:\n{raw}"
    try:
        refined = await loop.run_in_executor(
            None, lambda: orkoprox_chat(
                [{"role": "system", "content": sys_prompt},
                 {"role": "user", "content": user}],
                model="compose", timeout=90, max_tokens=2000))
        refined = _strip_llm_prose(refined)
    except Exception:  # noqa: BLE001
        refined = raw   # LLM-Fehler → wenigstens das Roh-Transkript liefern
    return JSONResponse({"raw": raw, "text": refined, "refined": True})


@app.post(f"{ROOT}/api/embed")
async def api_embed(text: str = Form(...)) -> JSONResponse:
    """Embedding eines Textes (OVH bge-multilingual-gemma2, 3584-dim, EU/DSGVO via Proxy).
    Fundament-Baustein für semantische Datei-/Foto-Suche. Gibt den Vektor + Dimension zurück."""
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert (ORKOPROX_URL in .env)")
    loop = asyncio.get_event_loop()
    try:
        vecs = await loop.run_in_executor(None, lambda: orkoprox_embed([text]))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"Embedding fehlgeschlagen: {str(e)[:140]}")
    vec = vecs[0] if vecs else []
    return JSONResponse({"dims": len(vec), "embedding": vec})


# ── „Agent hier starten" Stufe 1: Briefing → Copy-Befehl (SICHER, kein RCE) ──
# Agenten-Registry: Default + via .env (AGENT_SPAWN_CONFIG = JSON-Pfad) überschreibbar.
_AGENT_PLACEHOLDERS = {"{cwd}", "{briefing_file}", "{briefing_text}", "{file}"}
_DEFAULT_AGENTS = [
    {"id": "claude", "label": "Claude Code",
     "cmd_template": 'cd {cwd} && claude --append-system-prompt "$(cat {briefing_file})"',
     "cmd_template_yolo": 'cd {cwd} && claude --dangerously-skip-permissions --append-system-prompt "$(cat {briefing_file})"',
     "briefing_mode": "file"},
    {"id": "codex", "label": "Codex CLI",
     "cmd_template": 'cd {cwd} && codex "$(cat {briefing_file})"',
     "cmd_template_yolo": 'cd {cwd} && codex --full-auto --dangerously-bypass-approvals-and-sandbox "$(cat {briefing_file})"',
     "briefing_mode": "file"},
    {"id": "cursor", "label": "Cursor Agent",
     "cmd_template": "cd {cwd} && cursor-agent --instructions {briefing_file}",
     "briefing_mode": "file"},
]


def _agent_registry() -> list[dict]:
    """Validierte Agenten-Liste. .env AGENT_SPAWN_CONFIG (JSON-Datei) überschreibt Default.
    Schema: id/label/cmd_template Pflicht; nur erlaubte Platzhalter; KEINE Secrets im Template."""
    import re as _re
    cfg = os.environ.get("AGENT_SPAWN_CONFIG", "").strip()
    raw = _DEFAULT_AGENTS
    if cfg and Path(cfg).expanduser().is_file():
        try:
            data = json.loads(Path(cfg).expanduser().read_text())
            raw = data.get("agents", raw) if isinstance(data, dict) else raw
        except Exception:  # noqa: BLE001
            raw = _DEFAULT_AGENTS
    out = []
    for a in raw:
        if not isinstance(a, dict) or not a.get("id") or not a.get("cmd_template"):
            continue
        # Platzhalter-Allowlist: nur {cwd}/{briefing_file}/{briefing_text}/{file}
        bad = set(_re.findall(r"\{[a-z_]+\}", a["cmd_template"] + a.get("cmd_template_yolo", "")))
        if bad - _AGENT_PLACEHOLDERS:
            continue
        out.append({"id": a["id"], "label": a.get("label", a["id"]),
                    "cmd_template": a["cmd_template"], "cmd_template_yolo": a.get("cmd_template_yolo"),
                    "has_yolo": bool(a.get("cmd_template_yolo"))})
    return out


def _yolo_default() -> bool:
    return os.environ.get("AGENT_SPAWN_YOLO_DEFAULT", "").lower() in ("1", "true", "yes")


@app.get(f"{ROOT}/api/agents")
async def agents_list() -> JSONResponse:
    ag = _agent_registry()
    # Templates NICHT roh an die UI (nur Meta) — Rendern passiert serverseitig
    return JSONResponse({"agents": [{"id": a["id"], "label": a["label"], "has_yolo": a["has_yolo"]} for a in ag],
                         "yolo_default": _yolo_default()})


@app.post(f"{ROOT}/api/agent/spawn-cmd")
async def agent_spawn_cmd(root: str = Form(...), path: str = Form(""), agent_id: str = Form(...),
                          briefing: str = Form(""), yolo: int = Form(0)) -> JSONResponse:
    """Schreibt Briefing (+ Ordner-Kontext) nach {cwd}/.orko/briefing_<ts>.md und rendert den
    Shell-Befehl zum Kopieren. FÜHRT NICHTS AUS (kein RCE) — der Mensch pastet ins Terminal."""
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(404, "Kein Ordner")
    ag = next((a for a in _agent_registry() if a["id"] == agent_id), None)
    if not ag:
        raise HTTPException(400, "Unbekannter Agent")
    # Mission-Prompt + Ordner-Kontext voranstellen
    ctx_fm, ctx_body = _read_orko(base)
    ctx = (f"# Kontext: {ctx_fm.get('purpose','')}\n{ctx_body}\n\n" if (ctx_fm or ctx_body) else "")
    full = ctx + (briefing or "Arbeite in diesem Ordner. Dokumentiere deine Schritte.")
    orko_dir = base / ".orko"; orko_dir.mkdir(exist_ok=True)
    import time as _t
    bf = orko_dir / f"briefing_{int(_t.time())}.md"
    bf.write_text(full + "\n", encoding="utf-8")
    tmpl = (ag.get("cmd_template_yolo") or ag["cmd_template"]) if yolo else ag["cmd_template"]
    cmd = (tmpl.replace("{cwd}", str(base)).replace("{briefing_file}", str(bf))
              .replace("{briefing_text}", full.replace('"', '\\"')).replace("{file}", str(base)))
    return JSONResponse({"cmd": cmd, "briefing_path": str(bf), "yolo": bool(yolo)})


# ── „Agent hier starten" Stufe 2: Mission Control (tmux-Spawn) — RCE, GEGATET ──
# NUR aktiv mit ENABLE_TMUX_SPAWN=true (.env) UND Auth (Middleware schützt /api/mission/*).
MISSIONS: dict[str, dict] = {}
MISSION_PROMPT = (
    "\n\n---\nMISSIONS-MODUS: Du arbeitest vollständig autonom. KEINE interaktiven Rückfragen — "
    "bei Unklarheit triff die beste begründete Annahme und dokumentiere sie. Schreibe deinen GESAMTEN "
    "Fortschritt + Ergebnis ausschließlich nach ./MISSION_REPORT.md (Frontmatter `status: running` beim "
    "Start, am Ende `status: done` oder `status: failed`; darunter ein Markdown-Log). Arbeite bis die "
    "Mission abgeschlossen ist, dann beende dich.\n")


def _tmux_spawn_enabled() -> bool:
    return os.environ.get("ENABLE_TMUX_SPAWN", "").lower() in ("1", "true", "yes")


@app.post(f"{ROOT}/api/mission/spawn")
async def mission_spawn(root: str = Form(...), path: str = Form(""), agent_id: str = Form(...),
                        briefing: str = Form(""), yolo: int = Form(1)) -> JSONResponse:
    """Startet einen Agenten in eigener tmux-Session (orkm_<id>), fire-and-forget.
    GEGATET: ENABLE_TMUX_SPAWN + Auth. Mission läuft autonom, Report via MISSION_REPORT.md."""
    if not _tmux_spawn_enabled():
        raise HTTPException(403, "tmux-Spawn deaktiviert (ENABLE_TMUX_SPAWN=true in .env setzen)")
    import shutil as _sh
    if not _sh.which("tmux"):
        raise HTTPException(500, "tmux nicht installiert")
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(404, "Kein Ordner")
    ag = next((a for a in _agent_registry() if a["id"] == agent_id), None)
    if not ag:
        raise HTTPException(400, "Unbekannter Agent")
    mid = uuid.uuid4().hex[:10]
    sess = f"orkm_{mid}"
    ctx_fm, ctx_body = _read_orko(base)
    ctx = (f"# Kontext: {ctx_fm.get('purpose','')}\n{ctx_body}\n\n" if (ctx_fm or ctx_body) else "")
    full = ctx + (briefing or "Arbeite in diesem Ordner.") + MISSION_PROMPT
    orko_dir = base / ".orko"; orko_dir.mkdir(exist_ok=True)
    bf = orko_dir / f"mission_{mid}.md"; bf.write_text(full + "\n", encoding="utf-8")
    # Mission läuft IMMER yolo (autonom = ohne Rückfragen, sonst hängt der Agent)
    tmpl = ag.get("cmd_template_yolo") or ag["cmd_template"]
    inner = (tmpl.replace("{cwd}", str(base)).replace("{briefing_file}", str(bf))
                 .replace("{briefing_text}", full.replace('"', '\\"')).replace("{file}", str(base)))
    # tmux-Session detached starten — NUR orkm_-Präfix (nie fremde Sessions)
    proc = await asyncio.create_subprocess_exec(
        "tmux", "new-session", "-d", "-s", sess, "bash", "-lc", inner,
        start_new_session=True)
    await proc.wait()
    MISSIONS[mid] = {"id": mid, "session": sess, "agent": agent_id, "root": root, "path": path,
                     "cwd": str(base), "report": str(base / "MISSION_REPORT.md"),
                     "started": time.time(), "state": "running"}
    return JSONResponse({"ok": True, "mission_id": mid, "session": sess})


def _mission_status(m: dict) -> str:
    """Live-Status: tmux-Session weg → done/killed; sonst Frontmatter aus MISSION_REPORT.md."""
    rep = Path(m["report"])
    if rep.is_file():
        try:
            fm, _ = _split_frontmatter(rep.read_text(encoding="utf-8", errors="replace"))
            st = (fm.get("status") or "").strip().lower()
            if st in ("done", "failed"):
                return st
        except Exception:  # noqa: BLE001
            pass
    # Session noch da?
    import subprocess
    alive = subprocess.run(["tmux", "has-session", "-t", m["session"]],
                           capture_output=True).returncode == 0
    return "running" if alive else "ended"


@app.get(f"{ROOT}/api/missions")
async def missions_list() -> JSONResponse:
    out = []
    for m in sorted(MISSIONS.values(), key=lambda x: x["started"], reverse=True):
        m["state"] = _mission_status(m)
        out.append({k: m.get(k) for k in ("id", "session", "agent", "root", "path", "started", "state")})
    return JSONResponse({"missions": out, "enabled": _tmux_spawn_enabled()})


@app.get(f"{ROOT}/api/mission/{{mid}}/report")
async def mission_report(mid: str) -> JSONResponse:
    m = MISSIONS.get(mid)
    if not m:
        raise HTTPException(404, "Unbekannte Mission")
    rep = Path(m["report"])
    return JSONResponse({"markdown": rep.read_text(encoding="utf-8", errors="replace") if rep.is_file() else "_(noch kein Report)_",
                         "state": _mission_status(m)})


@app.post(f"{ROOT}/api/mission/{{mid}}/kill")
async def mission_kill(mid: str) -> JSONResponse:
    m = MISSIONS.get(mid)
    if not m:
        raise HTTPException(404, "Unbekannte Mission")
    import subprocess
    subprocess.run(["tmux", "kill-session", "-t", m["session"]], capture_output=True)  # nur orkm_-Session
    m["state"] = "killed"
    return JSONResponse({"ok": True})


# ── W3: interaktives Web-Terminal zu einer Mission-tmux-Session (sehen + eingreifen) ──
@app.websocket(f"{ROOT}/ws/terminal")
async def ws_terminal(ws: WebSocket):
    # Auth am Handshake (Cookie); Session muss orkm_-Präfix haben (nie fremde tmux-Sessions)
    if _auth_on() and not _verify_cookie(ws.cookies.get(COOKIE)):
        await ws.close(code=1008); return
    sess = ws.query_params.get("session", "")
    if not sess.startswith("orkm_") or not _tmux_spawn_enabled():
        await ws.close(code=1008); return
    await ws.accept()
    import subprocess
    stop = False

    async def pump_out():
        last = None
        while not stop:
            r = subprocess.run(["tmux", "capture-pane", "-p", "-e", "-t", sess], capture_output=True, text=True)
            if r.returncode != 0:
                try: await ws.send_json({"type": "end"})
                except Exception: pass
                return
            if r.stdout != last:
                last = r.stdout
                try: await ws.send_json({"type": "screen", "data": r.stdout})
                except Exception: return
            await asyncio.sleep(1.0)

    task = asyncio.create_task(pump_out())
    try:
        while True:
            msg = await ws.receive_json()
            if msg.get("type") == "keys":
                keys = msg.get("data", "")
                # send-keys NUR an die orkm_-Session dieses Sockets (kein Targeting fremder Sessions)
                subprocess.run(["tmux", "send-keys", "-t", sess, "-l", keys], capture_output=True)
            elif msg.get("type") == "enter":
                subprocess.run(["tmux", "send-keys", "-t", sess, "Enter"], capture_output=True)
            elif msg.get("type") == "key":     # Spezialtasten (Up/Down/C-c …)
                subprocess.run(["tmux", "send-keys", "-t", sess, msg.get("data", "")], capture_output=True)
    except WebSocketDisconnect:
        pass
    except Exception:  # noqa: BLE001
        pass
    finally:
        stop = True
        task.cancel()


# ════════════ CHAT-SESSIONS ⇄ tmux-Bridge (Spec: SPEC_chat_sessions_tmux_bridge.md) ════════════
# Ordnergebundene Agenten-Chats. tmux = Engine (orkc_<id>), JSONL im Ordner = persistente Wahrheit.
# Gate: ENABLE_TMUX_SPAWN + Auth (wie Mission Control). RAG bewusst NICHT hier (Backlog, entkoppelt).
CHATS: dict[str, dict] = {}          # live-Registry (id -> meta), nach Restart aus Platte rehydrierbar
SHARE_TOKENS: dict[str, dict] = {}   # QR-Bridge: einmalige Datei-Share-Token (10 Min, kein Account)
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07|\r")


def _chat_dir(base: Path) -> Path:
    d = base / ".orko" / "sessions"; d.mkdir(parents=True, exist_ok=True); return d


def _chat_append(cid: str, obj: dict) -> None:
    m = _chat_rehydrate(cid)
    if not m:
        return
    obj = {"t": int(time.time()), **obj}
    with open(m["jsonl"], "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")


def _chat_save_meta(m: dict) -> None:
    keep = {k: m.get(k) for k in ("id", "agent", "root", "path", "cwd", "session",
                                  "started", "ended", "status", "title")}
    Path(m["meta"]).write_text(json.dumps(keep, ensure_ascii=False, indent=0), encoding="utf-8")


def _chat_alive(sess: str) -> bool:
    import subprocess
    return subprocess.run(["tmux", "has-session", "-t", sess], capture_output=True).returncode == 0


def _chat_status(m: dict) -> str:
    if m.get("status") in ("ended", "killed"):
        return m["status"]
    return "running" if _chat_alive(m["session"]) else "ended"


def _chat_rehydrate(cid: str) -> dict | None:
    """Session aus der Platte in CHATS laden, falls nach Server-Restart nicht mehr im RAM.
    So überleben laufende + archivierte Sessions den Neustart (JSONL/tmux leben weiter)."""
    if cid in CHATS:
        return CHATS[cid]
    for meta in _scan_all_sessions():
        if meta.get("id") == cid:
            base = ROOTS.get(meta["root_key"], Path("/"))
            sdir = Path(meta["_metafile"]).parent
            stem = Path(meta["_metafile"]).stem
            m = {**meta, "cwd": str((base / (meta.get("path") or "")).resolve()),
                 "session": f"orkc_{cid}", "jsonl": str(sdir / f"{stem}.jsonl"),
                 "rawlog": str(sdir / f"{stem}.rawlog"), "meta": meta["_metafile"], "_rawpos": 0}
            CHATS[cid] = m
            return m
    return None


def _chat_read_turns(m: dict) -> list[dict]:
    """Liest JSONL-Turns + segmentiert frischen Agent-Output aus dem rawlog (ANSI-bereinigt)."""
    turns: list[dict] = []
    jf = Path(m["jsonl"])
    if jf.is_file():
        for line in jf.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                turns.append(json.loads(line))
            except ValueError:
                continue
    return turns


@app.post(f"{ROOT}/api/chat/start")
async def chat_start(root: str = Form(...), path: str = Form(""), agent_id: str = Form(...),
                     title: str = Form("")) -> JSONResponse:
    """Startet eine interaktive Agenten-Session in tmux (orkc_<id>) im Ordner-cwd.
    pipe-pane schreibt den Output verlustfrei mit; JSONL/meta liegen IM Ordner."""
    if not _tmux_spawn_enabled():
        raise HTTPException(403, "tmux-Spawn deaktiviert (ENABLE_TMUX_SPAWN=true in .env)")
    import shutil as _sh
    if not _sh.which("tmux"):
        raise HTTPException(500, "tmux nicht installiert")
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(404, "Kein Ordner")
    ag = next((a for a in _agent_registry() if a["id"] == agent_id), None)
    if not ag:
        raise HTTPException(400, "Unbekannter Agent")
    cid = uuid.uuid4().hex[:10]
    sess = f"orkc_{cid}"
    sdir = _chat_dir(base)
    from datetime import datetime
    stamp = datetime.now().strftime("%Y-%m-%d_%H%M")
    stem = f"{stamp}_{agent_id}_{cid}"
    jsonl = sdir / f"{stem}.jsonl"
    rawlog = sdir / f"{stem}.rawlog"
    m = {"id": cid, "agent": agent_id, "root": root, "path": path, "cwd": str(base),
         "session": sess, "started": time.time(), "ended": None, "status": "running",
         "title": (title.strip() or f"{ag['label']} · {base.name}"),
         "jsonl": str(jsonl), "rawlog": str(rawlog), "meta": str(sdir / f"{stem}.meta")}
    CHATS[cid] = m
    # Interaktiver Start (NICHT yolo-autonom — User chattet mit). Folder-Kontext vorweg.
    ctx_fm, ctx_body = _read_orko(base)
    if ctx_fm or ctx_body:
        (base / ".orko").mkdir(exist_ok=True)
    tmpl = ag["cmd_template"]
    inner = (tmpl.replace("{cwd}", str(base)).replace("{briefing_file}", "/dev/null")
                 .replace("{briefing_text}", "").replace("{file}", str(base)))
    proc = await asyncio.create_subprocess_exec(
        "tmux", "new-session", "-d", "-s", sess, "bash", "-lc", inner, start_new_session=True)
    await proc.wait()
    # pipe-pane: Output verlustfrei in den rawlog (append)
    await (await asyncio.create_subprocess_exec(
        "tmux", "pipe-pane", "-o", "-t", sess, f"cat >> {rawlog}")).wait()
    _chat_append(cid, {"role": "event", "kind": "started", "agent": agent_id})
    _chat_save_meta(m)
    return JSONResponse({"ok": True, "id": cid, "session": sess, "title": m["title"]})


@app.post(f"{ROOT}/api/chat/{{cid}}/send")
async def chat_send(cid: str, text: str = Form(...)) -> JSONResponse:
    m = _chat_rehydrate(cid)
    if not m:
        raise HTTPException(404, "Unbekannte Session")
    if not _chat_alive(m["session"]):
        raise HTTPException(409, "Session beendet")
    import subprocess
    subprocess.run(["tmux", "send-keys", "-t", m["session"], "-l", text], capture_output=True)
    subprocess.run(["tmux", "send-keys", "-t", m["session"], "Enter"], capture_output=True)
    _chat_append(cid, {"role": "user", "text": text})
    return JSONResponse({"ok": True})


def _chat_get_payload(cid: str) -> dict:
    m = _chat_rehydrate(cid)
    if not m:
        raise HTTPException(404, "Unbekannte Session")
    # Frischen Agent-Output seit letztem Lesen aus rawlog segmentieren → JSONL
    raw = Path(m["rawlog"])
    if raw.is_file():
        data = raw.read_text(encoding="utf-8", errors="replace")
        seen = m.get("_rawpos", 0)
        if len(data) > seen:
            chunk = _ANSI_RE.sub("", data[seen:]).strip()
            m["_rawpos"] = len(data)
            if chunk:
                _chat_append(cid, {"role": "agent", "text": chunk[:8000]})
    return {"id": cid, "title": m["title"], "agent": m["agent"],
            "root": m["root"], "path": m["path"], "status": _chat_status(m),
            "turns": _chat_read_turns(m)}


@app.post(f"{ROOT}/api/chat/{{cid}}/stop")
async def chat_stop(cid: str) -> JSONResponse:
    m = _chat_rehydrate(cid)
    if not m:
        raise HTTPException(404, "Unbekannte Session")
    import subprocess
    subprocess.run(["tmux", "kill-session", "-t", m["session"]], capture_output=True)
    m["status"] = "ended"; m["ended"] = time.time()
    _chat_append(cid, {"role": "event", "kind": "ended"})
    _chat_save_meta(m)
    return JSONResponse({"ok": True})


@app.get(f"{ROOT}/api/chat/sessions")
async def chat_sessions(root: str = "", path: str = "") -> JSONResponse:
    """Sessions EINES Ordners (laufend + archiviert) — aus .orko/sessions/*.meta."""
    if not root:
        return JSONResponse({"sessions": []})
    base = _safe(root, path)
    sdir = base / ".orko" / "sessions"
    out = []
    if sdir.is_dir():
        for mf in sorted(sdir.glob("*.meta"), reverse=True):
            try:
                meta = json.loads(mf.read_text(encoding="utf-8", errors="replace"))
            except ValueError:
                continue
            live = CHATS.get(meta.get("id"))
            meta["status"] = _chat_status(live) if live else (meta.get("status") or "ended")
            out.append(meta)
    return JSONResponse({"sessions": out, "enabled": _tmux_spawn_enabled()})


@app.post(f"{ROOT}/api/chat/{{cid}}/to-md")
async def chat_to_md(cid: str, content: str = Form(...), name: str = Form("")) -> JSONResponse:
    """Select-Text / Verlauf → Markdown-Datei IM Ordner der Session."""
    m = _chat_rehydrate(cid)
    if not m:
        raise HTTPException(404, "Unbekannte Session")
    base = Path(m["cwd"])
    safe_name = Path(name or "chat_notiz").name
    if not safe_name.endswith(".md"):
        safe_name += ".md"
    dest = base / safe_name
    n = 2
    while dest.exists():
        dest = base / f"{safe_name[:-3]}_{n}.md"; n += 1
    dest.write_text(content, encoding="utf-8")
    return JSONResponse({"ok": True, "file": dest.name})


def _scan_all_sessions(limit: int = 500) -> list[dict]:
    """Scannt alle echten FS-Roots nach .orko/sessions/*.meta (globale Übersicht/Suche-Basis)."""
    out = []
    for key, base in ROOTS.items():
        if key.startswith("prov_"):
            continue
        try:
            broot = base.resolve()
        except OSError:
            continue
        if not broot.is_dir():
            continue
        for mf in broot.rglob(".orko/sessions/*.meta"):
            try:
                meta = json.loads(mf.read_text(encoding="utf-8", errors="replace"))
            except (ValueError, OSError):
                continue
            meta["root_key"] = key
            meta["_metafile"] = str(mf)
            live = CHATS.get(meta.get("id"))
            meta["status"] = _chat_status(live) if live else (meta.get("status") or "ended")
            out.append(meta)
            if len(out) >= limit:
                return out
    return out


@app.get(f"{ROOT}/api/chat/sessions/all")
async def chat_sessions_all() -> JSONResponse:
    """GLOBALE Übersicht aller Sessions (laufend + vergangen, alle Ordner)."""
    sessions = sorted(_scan_all_sessions(), key=lambda m: m.get("started", 0), reverse=True)
    return JSONResponse({"sessions": sessions, "enabled": _tmux_spawn_enabled()})


@app.get(f"{ROOT}/api/chat/search")
async def chat_search(q: str, cap: int = 80) -> JSONResponse:
    """Volltext-grep über alle Chat-Verläufe (JSONL). Simpel, KEIN RAG (Backlog/entkoppelt)."""
    ql = q.strip().lower()
    if len(ql) < 2:
        return JSONResponse({"hits": []})
    hits = []
    for meta in _scan_all_sessions():
        jf = Path(meta["_metafile"]).with_suffix(".jsonl")
        if not jf.is_file():
            continue
        try:
            for line in jf.read_text(encoding="utf-8", errors="replace").splitlines():
                obj = json.loads(line)
                txt = obj.get("text", "")
                if ql in txt.lower():
                    idx = txt.lower().find(ql)
                    snippet = txt[max(0, idx - 40):idx + 80].replace("\n", " ")
                    hits.append({"id": meta.get("id"), "title": meta.get("title"),
                                 "root": meta.get("root"), "path": meta.get("path"),
                                 "role": obj.get("role"), "snippet": snippet, "t": obj.get("t")})
                    if len(hits) >= cap:
                        return JSONResponse({"hits": hits, "capped": True})
        except (ValueError, OSError):
            continue
    return JSONResponse({"hits": hits})


# Dynamische {cid}-GET-Route NACH den statischen (/sessions, /search) registriert —
# FastAPI matcht in Reihenfolge, so kollidiert {cid} nicht mehr mit 'sessions'/'search'.
@app.get(f"{ROOT}/api/chat/{{cid}}")
async def chat_get(cid: str) -> JSONResponse:
    return JSONResponse(_chat_get_payload(cid))


@app.post(f"{ROOT}/api/chat/{{cid}}/resume")
async def chat_resume(cid: str) -> JSONResponse:
    """Beendete Session wieder aufnehmen: tmux neu im selben cwd, rawlog/JSONL fortschreiben.
    Best-Guess: nutzt --resume falls der Agent es kann (Template-Flag), sonst frischer Start im cwd."""
    # Aus Platte rehydrieren falls nicht mehr live
    m = _chat_rehydrate(cid)
    if not m:
        for meta in _scan_all_sessions():
            if meta.get("id") == cid:
                base = _safe(meta["root"], meta.get("path", ""))
                sdir = base / ".orko" / "sessions"
                stem = Path(meta["_metafile"]).stem
                m = {**meta, "cwd": str(base), "session": f"orkc_{cid}",
                     "jsonl": str(sdir / f"{stem}.jsonl"), "rawlog": str(sdir / f"{stem}.rawlog"),
                     "meta": meta["_metafile"]}
                CHATS[cid] = m
                break
    if not m:
        raise HTTPException(404, "Unbekannte Session")
    if not _tmux_spawn_enabled():
        raise HTTPException(403, "tmux-Spawn deaktiviert")
    if _chat_alive(m["session"]):
        return JSONResponse({"ok": True, "already": True})
    ag = next((a for a in _agent_registry() if a["id"] == m["agent"]), None)
    if not ag:
        raise HTTPException(400, "Agent nicht mehr verfügbar")
    base = Path(m["cwd"])
    tmpl = ag.get("cmd_template_resume") or ag["cmd_template"]
    inner = (tmpl.replace("{cwd}", str(base)).replace("{briefing_file}", "/dev/null")
                 .replace("{briefing_text}", "").replace("{file}", str(base)))
    await (await asyncio.create_subprocess_exec(
        "tmux", "new-session", "-d", "-s", m["session"], "bash", "-lc", inner,
        start_new_session=True)).wait()
    await (await asyncio.create_subprocess_exec(
        "tmux", "pipe-pane", "-o", "-t", m["session"], f"cat >> {m['rawlog']}")).wait()
    m["status"] = "running"; m["ended"] = None; m["_rawpos"] = 0
    _chat_append(cid, {"role": "event", "kind": "resumed"})
    _chat_save_meta(m)
    return JSONResponse({"ok": True, "resumed": True})


@app.post(f"{ROOT}/api/pipeline/plan")
async def pipeline_plan(root: str = Form(...), path: str = Form(""),
                        instruction: str = Form(...), files: str = Form("")) -> JSONResponse:
    """Killer-Feature A: Natursprache → Tool-Kette. LLM mappt die Anweisung auf eine SEQUENZ
    registrierter Tools (NUR existierende IDs, kein freies Shell). Gibt Dry-Run-Plan zurück —
    AUSGEFÜHRT wird erst nach Nutzer-Freigabe (Human-in-the-Loop, AI-Act-konform)."""
    if not ORKOPROX_URL:
        raise HTTPException(503, "Kein LLM konfiguriert")
    # Tool-Katalog für den LLM (nur CLI/render-Tools, die auf EINE Datei wirken)
    catalog = [{"id": t["id"], "title": t["title"], "desc": t.get("subtitle", "")}
               for t in TOOLS if t.get("kind") == "render" and t.get("id") not in ("orko_basket", "file_browser")]
    sys_prompt = (
        "Du planst eine Datei-Verarbeitungs-Kette für orkommander. Aus der Nutzer-Anweisung + dem "
        "Tool-Katalog wähle die passende SEQUENZ von Tools (nacheinander auf die Datei angewendet). "
        "Gib NUR JSON zurück: {\"steps\":[{\"tool\":\"<id>\",\"why\":\"<1 Satz>\"}],\"summary\":\"<kurz>\"}. "
        "NUR Tool-IDs aus dem Katalog. Wenn nichts passt: leere steps + summary mit Begründung. "
        "Keine Erfindungen, kein Text außerhalb des JSON.")
    user = (f"ANWEISUNG: {instruction}\n\nTOOL-KATALOG:\n"
            + "\n".join(f"- {c['id']}: {c['title']} — {c['desc']}" for c in catalog))
    try:
        raw = await asyncio.get_event_loop().run_in_executor(
            None, lambda: orkoprox_chat(
                [{"role": "system", "content": sys_prompt}, {"role": "user", "content": user}],
                model="reason", timeout=60, max_tokens=700))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"LLM-Fehler: {str(e)[:100]}")
    # JSON robust extrahieren + gegen Registry validieren (nur echte Tool-IDs)
    plan = {}
    try:
        s = raw[raw.find("{"):raw.rfind("}") + 1]
        plan = json.loads(s)
    except (ValueError, json.JSONDecodeError):
        return JSONResponse({"steps": [], "summary": "Konnte keinen Plan erstellen.", "raw": raw[:200]})
    valid_ids = {t["id"] for t in TOOLS}
    steps = [st for st in plan.get("steps", []) if st.get("tool") in valid_ids]
    enriched = [{"tool": st["tool"], "why": st.get("why", ""),
                 "title": TOOLS_BY_ID[st["tool"]]["title"], "icon": TOOLS_BY_ID[st["tool"]].get("icon", "✨")}
                for st in steps]
    return JSONResponse({"steps": enriched, "summary": plan.get("summary", ""),
                         "dropped": len(plan.get("steps", [])) - len(steps)})


@app.get(f"{ROOT}/api/fs/diskfree")
async def fs_diskfree(root: str, path: str = "") -> JSONResponse:
    """Freier Speicher auf dem Laufwerk des Ordners (stdlib, kein CLI) — für die Statuszeile."""
    if root.startswith("prov_"):
        return JSONResponse({"free": None})
    try:
        import shutil as _sh
        target = _safe(root, path)
        if not target.exists():
            target = ROOTS[root]
        du = _sh.disk_usage(str(target))
        return JSONResponse({"free": du.free, "total": du.total, "used": du.used,
                             "pct": round(du.used / du.total * 100) if du.total else 0})
    except Exception:  # noqa: BLE001
        return JSONResponse({"free": None})


@app.get(f"{ROOT}/api/system")
async def api_system() -> JSONResponse:
    """System-/Speicher-Übersicht fürs Cockpit-Panel: Laufwerke (df) + RAM + Uptime."""
    import subprocess
    disks = []
    try:
        r = subprocess.run(["df", "-B1", "--output=target,fstype,size,used,avail,pcent",
                            "-x", "tmpfs", "-x", "devtmpfs", "-x", "squashfs"],
                           capture_output=True, text=True, timeout=8)
        for line in r.stdout.splitlines()[1:]:
            parts = line.split()
            if len(parts) >= 6 and not parts[0].startswith("/snap"):
                disks.append({"mount": parts[0], "fstype": parts[1],
                              "size": int(parts[2]), "used": int(parts[3]),
                              "avail": int(parts[4]), "pct": parts[5]})
    except Exception:  # noqa: BLE001
        pass
    ram = {}
    try:
        mem = Path("/proc/meminfo").read_text()
        tot = int(re.search(r"MemTotal:\s+(\d+)", mem).group(1)) * 1024
        av = int(re.search(r"MemAvailable:\s+(\d+)", mem).group(1)) * 1024
        ram = {"total": tot, "avail": av, "used": tot - av, "pct": round((tot - av) / tot * 100)}
    except Exception:  # noqa: BLE001
        pass
    up = ""
    try:
        up = subprocess.run(["uptime", "-p"], capture_output=True, text=True, timeout=4).stdout.strip()
    except Exception:  # noqa: BLE001
        pass
    return JSONResponse({"disks": disks, "ram": ram, "uptime": up})


@app.post(f"{ROOT}/api/folder/steckbrief")
async def folder_steckbrief(root: str = Form(...), path: str = Form("")) -> JSONResponse:
    """Killer-Feature: handlungsorientierter Ordner-Steckbrief. Magic-Bytes (file) = Wahrheit
    über Dateitypen (gegen Endungs-Lügen), Größen, Diskrepanzen → KI macht knappe Analyse +
    konkrete Vorschläge. Deterministische Fakten (Linux) + Synthese (KI), kein Halluzinieren."""
    base = _safe(root, path)
    if not base.is_dir():
        raise HTTPException(400, "Kein Ordner")
    import subprocess
    files = [p for p in sorted(base.iterdir()) if p.is_file()
             and not _is_blocked(p.relative_to(ROOTS[root].resolve()))][:400]
    by_type: dict[str, int] = {}
    mismatches = []
    total = 0
    for p in files:
        try:
            st = p.stat(); total += st.st_size
            mt = subprocess.run(["file", "--mime-type", "-b", str(p)],
                                capture_output=True, text=True, timeout=5).stdout.strip()
        except Exception:  # noqa: BLE001
            continue
        cat = mt.split("/")[0] if "/" in mt else mt
        by_type[cat] = by_type.get(cat, 0) + 1
        # Endung-vs-echter-Typ-Diskrepanz (die "Linux-DNA")
        ext = p.suffix.lower().lstrip(".")
        ext_map = {"jpg": "jpeg", "jpeg": "jpeg", "png": "png", "gif": "gif",
                   "pdf": "pdf", "mp4": "mp4", "zip": "zip"}
        if ext in ext_map and ext_map[ext] not in mt and mt and "octet" not in mt:
            mismatches.append(f"{p.name}: heißt .{ext}, ist aber {mt}")
    subdirs = [p.name for p in sorted(base.iterdir()) if p.is_dir()
               and not _is_blocked(p.relative_to(ROOTS[root].resolve()))][:30]
    facts = {"datei_anzahl": len(files), "gesamt_bytes": total,
             "typen": by_type, "unterordner": subdirs,
             "typ_diskrepanzen": mismatches[:15]}
    if not ORKOPROX_URL:
        return JSONResponse({"facts": facts, "steckbrief": "_(KI nicht konfiguriert — nur Fakten)_"})
    sys_prompt = ("Du bist Orko, Datei-Analyst. Aus den FAKTEN (echte Magic-Byte-Typen via Linux `file`, "
                  "nicht Endungen) schreibe einen KNAPPEN, handlungsorientierten Ordner-Steckbrief auf "
                  "Deutsch: was liegt hier (1-2 Sätze), Auffälligkeiten (v.a. Typ-Diskrepanzen!), und "
                  "2-4 konkrete VORSCHLÄGE als Liste (z.B. 'HEIC→JPG konvertieren', 'Duplikate prüfen', "
                  "'verschlüsseltes Archiv'). Nur Markdown, keine Vorrede, KEINE erfundenen Fakten.")
    try:
        out = await asyncio.get_event_loop().run_in_executor(
            None, lambda: orkoprox_chat(
                [{"role": "system", "content": sys_prompt},
                 {"role": "user", "content": json.dumps(facts, ensure_ascii=False)}],
                model="reason", timeout=90, max_tokens=900))
        out = _strip_llm_prose(out)
    except Exception as e:  # noqa: BLE001
        out = f"_(KI-Fehler: {str(e)[:80]})_"
    return JSONResponse({"facts": facts, "steckbrief": out})


@app.get(f"{ROOT}/api/share/qr")
async def share_qr(root: str, path: str) -> JSONResponse:
    """Killer-Feature: Datei → Handy ohne Cloud. Erzeugt einen einmaligen Token-Link
    auf die Datei (über DENSELBEN orkommander-Server, kein Extra-Port) + QR als data-URL.
    Kein Upload, kein Account — Handy scannt, lädt direkt aus dem LAN."""
    target = _safe(root, path)
    if not target.is_file():
        raise HTTPException(404, "Nur Dateien teilbar")
    import shutil as _sh
    if not _sh.which("qrencode"):
        raise HTTPException(500, "qrencode nicht installiert")
    token = uuid.uuid4().hex
    SHARE_TOKENS[token] = {"path": str(target), "name": target.name,
                           "expires": time.time() + 600}   # 10 Min gültig
    # LAN-Host aus der Anfrage (Caddy reicht Host-Header durch); Fallback Hostname
    host = os.environ.get("ORKO_LAN_HOST", "")
    url_path = f"{ROOT}/api/share/get/{token}"
    # QR auf die RELATIVE URL — das Handy nutzt denselben Host wie der Scan-Kontext
    full = (host.rstrip("/") + url_path) if host else url_path
    proc = await asyncio.create_subprocess_exec(
        "qrencode", "-s", "8", "-o", "-", full,
        stdout=asyncio.subprocess.PIPE)
    png, _ = await proc.communicate()
    import base64
    return JSONResponse({"token": token, "url": url_path, "full_url": full,
                         "name": target.name, "expires_in": 600,
                         "qr": "data:image/png;base64," + base64.b64encode(png).decode()})


@app.get(f"{ROOT}/api/share/get/{{token}}")
async def share_get(token: str):
    s = SHARE_TOKENS.get(token)
    if not s or s["expires"] < time.time():
        SHARE_TOKENS.pop(token, None)
        raise HTTPException(404, "Link abgelaufen oder ungültig")
    p = Path(s["path"])
    if not p.is_file():
        raise HTTPException(404, "Datei weg")
    return FileResponse(p, filename=s["name"])


@app.post(f"{ROOT}/api/agent/compose")
async def agent_compose(root: str = Form(...), path: str = Form(""),
                        kind: str = Form("text"), prompt: str = Form(...),
                        selection: str = Form("")) -> JSONResponse:
    """Frisches Markdown-Fragment erzeugen (Inline-Gen Text/Tabelle) im Ordner-Kontext.
    KEIN Diff (anders als agent_edit) — liefert direkt einzufügenden Markdown."""
    try:
        ctx = resolve_context(root, path) if path else {"system_prompt": "", "layers": []}
    except Exception:  # noqa: BLE001
        ctx = {"system_prompt": "", "layers": []}
    rules = {
        "text": "Schreibe NUR Markdown-Fließtext. Keine Vorrede, kein Codeblock, keine --- Linien.",
        "table": "Antworte mit GENAU EINER GitHub-Markdown-Tabelle. Keine Vorrede, kein Codeblock.",
    }.get(kind, "Schreibe NUR Markdown. Keine Vorrede, kein Codeblock.")
    sys = (ctx["system_prompt"] + "\n\n" if ctx["system_prompt"] else "") + rules
    user = prompt + (f"\n\n--- BEZUG ---\n{selection}" if selection.strip() else "")
    try:
        out = await asyncio.get_event_loop().run_in_executor(
            None, lambda: orkoprox_chat(
                [{"role": "system", "content": sys}, {"role": "user", "content": user}],
                model="compose", timeout=120, max_tokens=2000))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"LLM-Fehler: {e}")
    return JSONResponse({"markdown": _strip_llm_prose(out), "context_layers": len(ctx["layers"])})


@app.post(f"{ROOT}/api/agent/apply")
async def agent_apply(root: str = Form(...), path: str = Form(...),
                      content: str = Form(...), output: str = Form("inplace"),
                      suffix: str = Form(".md")) -> JSONResponse:
    """Schreibt den bestaetigten Vorschlag. inplace = Snapshot+ueberschreiben,
    newfile = neue Datei neben der Quelle. Erst NACH Diff-Bestaetigung im Frontend."""
    src = _safe(root, path)
    if output == "newfile":
        base = src if src.is_dir() else src.parent
        stem = (src.stem if src.is_file() else "neu")
        dst = base / f"{stem}{suffix}"
        n = 2
        while dst.exists():
            dst = base / f"{stem}-{n}{suffix}"; n += 1
        dst.write_text(content, encoding="utf-8")
    else:  # inplace: Snapshot in .orko/history, dann ueberschreiben
        if src.is_file():
            hist = src.parent / HISTORY_DIR
            hist.mkdir(parents=True, exist_ok=True)
            snaps = sorted(hist.glob(f"{src.name}.*"))
            for old in snaps[:-19]:    # FIFO, max 20
                old.unlink()
            (hist / f"{src.name}.{len(snaps)+1:04d}").write_text(
                src.read_text(encoding="utf-8", errors="replace"), encoding="utf-8")
        dst = src
        dst.write_text(content, encoding="utf-8")
    return JSONResponse({"ok": True, "written": str(dst.relative_to(ROOTS[root].resolve()))})


def _uniq_target(folder: Path, name: str) -> Path:
    """Kollisionsfreier Zielpfad: name.ext, name_1.ext, name_2.ext …"""
    safe = Path(name).name or "datei"
    dst = folder / safe
    if not dst.exists():
        return dst
    stem, suf = (safe.rsplit(".", 1) + [""])[:2] if "." in safe else (safe, "")
    i = 1
    while True:
        cand = folder / (f"{stem}_{i}.{suf}" if suf else f"{stem}_{i}")
        if not cand.exists():
            return cand
        i += 1


@app.post(f"{ROOT}/api/fs/upload")
async def fs_upload(root: str = Form(...), path: str = Form(""),
                    files: list[UploadFile] = File(default=[])) -> JSONResponse:
    """Multi-File (Altpfad/Kompatibilität). Streamt jede Datei chunk-weise auf Platte."""
    import shutil as _sh
    target = _safe(root, path)
    target.mkdir(parents=True, exist_ok=True)
    n = 0
    for up in files or []:
        if up and up.filename:
            dst = _uniq_target(target, up.filename)
            with dst.open("wb") as out:
                await asyncio.get_event_loop().run_in_executor(None, _sh.copyfileobj, up.file, out)
            n += 1
    return JSONResponse({"uploaded": n})


@app.post(f"{ROOT}/api/fs/upload-one")
async def fs_upload_one(root: str = Form(...), path: str = Form(""),
                        file: UploadFile = File(...)) -> JSONResponse:
    """EINE Datei, gestreamt (chunk-weise, KEIN RAM-Limit → GB-Dateien ok).
    Ein Request pro Datei = Pro-Datei-Fortschritt + Retry + Abbrechen im Client."""
    import shutil as _sh
    target = _safe(root, path)
    target.mkdir(parents=True, exist_ok=True)
    if not file or not file.filename:
        raise HTTPException(400, "Keine Datei")
    dst = _uniq_target(target, file.filename)
    try:
        with dst.open("wb") as out:
            await asyncio.get_event_loop().run_in_executor(None, _sh.copyfileobj, file.file, out, 1024 * 1024)
    except Exception as e:  # noqa: BLE001
        if dst.exists():
            try:
                dst.unlink()                # halbe Datei aufräumen → sauberer Retry
            except OSError:
                pass
        raise HTTPException(500, f"Upload fehlgeschlagen: {e}")
    return JSONResponse({"ok": True, "name": dst.name,
                         "rel": str(dst.relative_to(_safe(root, "")))})


@app.post(f"{ROOT}/api/fs/save-image")
async def fs_save_image(root: str = Form(...), path: str = Form(""),
                        name: str = Form(...), image: UploadFile = File(...),
                        overwrite: int = Form(0)) -> JSONResponse:
    """Bild-Editor-Ergebnis (Crop/Rotate als Blob) speichern. Default: neue Datei
    (_edit-Suffix bei Kollision), kein destruktives Überschreiben ohne overwrite."""
    import shutil as _sh
    folder = _safe(root, path)
    folder.mkdir(parents=True, exist_ok=True)
    safe = Path(name).name or "bild.png"
    if Path(safe).suffix.lower() not in _THUMB_EXT:
        safe = safe + ".png"
    dst = folder / safe
    if dst.exists() and not overwrite:
        stem = dst.stem; suf = dst.suffix
        dst = _uniq_target(folder, f"{stem}_edit{suf}")
    with dst.open("wb") as out:
        await asyncio.get_event_loop().run_in_executor(None, _sh.copyfileobj, image.file, out)
    return JSONResponse({"ok": True, "name": dst.name,
                         "rel": str(dst.relative_to(_safe(root, "")))})


@app.post(f"{ROOT}/api/fs/upload-note")
async def fs_upload_note(root: str = Form(...), path: str = Form(""),
                         note: str = Form(...)) -> JSONResponse:
    """Optionale Begleit-Notiz zu einem Upload → _upload_note.md im Zielordner."""
    target = _safe(root, path)
    target.mkdir(parents=True, exist_ok=True)
    if note.strip():
        (target / "_upload_note.md").write_text(note.strip() + "\n", encoding="utf-8")
    return JSONResponse({"ok": True})


@app.get(ROOT, response_class=HTMLResponse)
@app.get(f"{ROOT}/", response_class=HTMLResponse)
async def hub() -> HTMLResponse:
    html = (STATIC / "index.html").read_text(encoding="utf-8")
    # Cache-Busting: mtime der Assets anhaengen -> Browser laedt bei jedem Edit frisch
    try:
        for asset in ("app.js", "app.css", "commander.js", "photo_geo.js"):
            v = int((STATIC / asset).stat().st_mtime)
            html = html.replace(f"static/{asset}", f"static/{asset}?v={v}")
    except Exception:  # noqa: BLE001
        pass
    # Feature-Flags zum Client (Foto-Cockpit W1): OSM-Karten-Kacheln jetzt DEFAULT AN
    # (echte Karte statt leerer Pins-Hintergrund). Nur für reine Offline-/LAN-ohne-Internet-
    # Setups via DISABLE_OSM_TILES=true abschaltbar. Gesichts-Cluster/Generativ server-gegated.
    flags = {
        "osm_tiles": not _enable_flag("DISABLE_OSM_TILES"),
        "face_cluster": _enable_flag("ENABLE_FACE_CLUSTER"),
        "photo_generative": _enable_flag("ENABLE_PHOTO_GENERATIVE"),
    }
    inject = f"<script>window.ORKO_FLAGS={json.dumps(flags)};</script>"
    html = html.replace("</head>", inject + "</head>", 1)
    # Caddy/Browser nicht cachen lassen (die HTML selbst ist klein + dynamisch)
    return HTMLResponse(html, headers={"Cache-Control": "no-store"})


@app.get(f"{ROOT}/login", response_class=HTMLResponse)
async def login_page() -> HTMLResponse:
    av = f"{ROOT}/static/img/orko_avatar.png"
    return HTMLResponse(f"""<!doctype html><html lang="de"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>orkommander · Login</title>
<style>
body{{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
  background:radial-gradient(circle at 50% 35%,#0d2024,#040a0b);font-family:'JetBrains Mono',monospace;color:#cfe8e4}}
.box{{background:linear-gradient(160deg,#0d2024,#06100f);border:1px solid #1d6e6e88;border-radius:14px;
  padding:38px 40px;width:min(340px,90vw);box-shadow:0 0 50px #1d6e6e44;text-align:center}}
.orb{{width:64px;height:64px;border-radius:50%;margin:0 auto 14px;
  background:url('{av}') center/cover, radial-gradient(circle,#5fe3d8,#1d6e6e);
  box-shadow:0 0 18px #1d6e6e88;animation:p 3.5s ease-in-out infinite}}
@keyframes p{{0%,100%{{box-shadow:0 0 14px #1d6e6e66}}50%{{box-shadow:0 0 26px #5fe3d8aa}}}}
h1{{font-family:Cinzel,serif;color:#5fe3d8;font-size:20px;margin:0 0 22px;letter-spacing:.08em}}
input{{width:100%;box-sizing:border-box;background:#06100f;border:1px solid #1d6e6e55;border-radius:6px;
  color:#cfe8e4;font:inherit;font-size:14px;padding:11px 13px;margin-bottom:12px;outline:none}}
input:focus{{border-color:#5fe3d8;box-shadow:0 0 10px #1d6e6e55}}
button{{width:100%;background:linear-gradient(180deg,#13474a,#0d3033);border:1px solid #5fe3d8;color:#5fe3d8;
  font:inherit;font-size:14px;font-weight:600;padding:12px;border-radius:6px;cursor:pointer;letter-spacing:.04em}}
button:hover{{box-shadow:0 0 16px #1d6e6e88}}
.err{{color:#e0734a;font-size:12px;min-height:16px;margin-top:10px}}
</style></head><body>
<form class="box" id="f">
  <div class="orb"></div><h1>orkommander</h1>
  <input id="n" placeholder="Name" autocomplete="username" autofocus>
  <input id="p" type="password" placeholder="Passwort" autocomplete="current-password">
  <button type="submit">▸ Anmelden</button>
  <div class="err" id="e"></div>
</form>
<script>
const R="{ROOT}";
document.getElementById('f').onsubmit=async(ev)=>{{ev.preventDefault();
  const fd=new FormData(); fd.append('name',n.value); fd.append('password',p.value);
  const r=await fetch(R+'/api/login',{{method:'POST',body:fd}});
  if(r.ok){{ location.href=R+'/'; }} else {{ e.textContent='Falscher Name oder Passwort'; p.value=''; p.focus(); }}
}};
</script></body></html>""", headers={"Cache-Control": "no-store"})


# Service-Worker unter ROOT ausliefern MIT Service-Worker-Allowed-Header (W0.4):
# Ein SW darf per Default nur seinen eigenen Pfad scopen. Damit der SW unter static/
# die ganze App (ROOT/) kontrollieren kann, braucht es diesen Header (sonst greift
# nur static/-Scope und die App-Shell wird nicht gecached).
@app.get(f"{ROOT}/service-worker.js")
async def service_worker() -> FileResponse:
    return FileResponse(
        str(STATIC / "service-worker.js"), media_type="text/javascript",
        headers={"Service-Worker-Allowed": "./", "Cache-Control": "no-cache"})


# Favicon (W0.4): Browser fragt /favicon.ico automatisch (ohne ROOT-Präfix) — sauber bedienen.
@app.get("/favicon.ico")
@app.get(f"{ROOT}/favicon.ico")
async def favicon() -> FileResponse:
    return FileResponse(str(STATIC / "img" / "favicon.ico"), media_type="image/x-icon")


# PWA-Manifest: auch unter ROOT erreichbar (der <link> zeigt auf static/, aber Smoke/Tools
# fragen gern /manifest.webmanifest direkt). Korrekter media-type für Installierbarkeit.
@app.get("/manifest.webmanifest")
@app.get(f"{ROOT}/manifest.webmanifest")
async def web_manifest() -> FileResponse:
    return FileResponse(
        str(STATIC / "manifest.webmanifest"), media_type="application/manifest+json",
        headers={"Cache-Control": "no-cache"})


# statische Assets (Hero-Image, css/js) unter ROOT/static
app.mount(f"{ROOT}/static", StaticFiles(directory=str(STATIC)), name="static")


if __name__ == "__main__":
    import sys
    if len(sys.argv) >= 3 and sys.argv[1] == "--add-user":
        # Hash für .env erzeugen: python server.py --add-user <name>  (fragt Passwort ab)
        import getpass
        name = sys.argv[2]
        pw = getpass.getpass(f"Passwort für {name}: ")
        print(f"\nIn .env eintragen (an ORKO_USERS anhängen, kommagetrennt):\n  {name}:{_hash_pw(pw)}")
        sys.exit(0)
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=int(os.environ.get("ORKO_WEB_PORT", "7860")))
