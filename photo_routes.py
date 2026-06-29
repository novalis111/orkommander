"""
Foto-Cockpit Routen (Welle 1) — registriert via register_photo_routes(app, deps).
Kein Import von server.py — alle Helfer kommen als deps-Dict herein.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

from fastapi import Form, HTTPException
from fastapi.responses import JSONResponse


def register_photo_routes(app, deps: dict) -> None:  # noqa: ANN001
    """Registriert alle photo/*-Routen am FastAPI-app."""

    ROOT: str = deps["ROOT"]
    safe = deps["safe"]
    sidecar_read = deps["sidecar_read"]
    sidecar_write = deps["sidecar_write"]
    xmp_rating_sync = deps["xmp_rating_sync"]
    orkoprox_vision = deps["orkoprox_vision"]
    THUMB_EXT: set[str] = deps["THUMB_EXT"]
    enable_flag = deps["enable_flag"]
    run_blocking = deps["run_blocking"]

    # ------------------------------------------------------------------
    # Hilfsfunktionen (privat in diesem Modul)
    # ------------------------------------------------------------------

    def _exposure_as_fraction(val) -> str:
        """ExposureTime-Float als lesbaren Bruch zurückgeben, z.B. 0.005 -> '1/200'."""
        try:
            f = float(val)
        except (TypeError, ValueError):
            return str(val)
        if f <= 0:
            return str(val)
        if f >= 1:
            return f"{f:.1f}s" if f != int(f) else f"{int(f)}s"
        denom = round(1.0 / f)
        return f"1/{denom}"

    def _mime_from_suffix(suffix: str) -> str:
        """Dateiendung -> MIME-Typ für Vision-Aufruf."""
        return {
            ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
            ".png": "image/png", ".webp": "image/webp",
            ".gif": "image/gif", ".bmp": "image/bmp",
            ".tiff": "image/tiff", ".tif": "image/tiff",
        }.get(suffix.lower(), "image/jpeg")

    def _extract_json_from_text(text: str) -> dict | None:
        """Versucht JSON aus LLM-Freitext zu extrahieren."""
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            pass
        m = re.search(r"\{.*\}", text, re.DOTALL)
        if m:
            try:
                return json.loads(m.group())
            except json.JSONDecodeError:
                pass
        return None

    _KURATIERTE_EXIF_FELDER = {
        "Make", "Model", "LensModel", "Lens",
        "FNumber", "ExposureTime", "ISO", "FocalLength",
        "DateTimeOriginal", "CreateDate",
        "ImageWidth", "ImageHeight",
        "GPSLatitude", "GPSLongitude", "Orientation",
    }

    # ------------------------------------------------------------------
    # Route 1: EXIF-Daten lesen
    # ------------------------------------------------------------------

    @app.get(f"{ROOT}/api/photo/exif")
    async def photo_exif(root: str, path: str):
        target = safe(root, path)
        if not target.is_file(): raise HTTPException(404, "Datei nicht gefunden")
        if not shutil.which("exiftool"):
            return JSONResponse({"exif": {}, "raw": {}, "error": "exiftool fehlt"})

        def _run():
            return subprocess.run(
                ["exiftool", "-j", "-n", str(target)],
                capture_output=True, timeout=20, text=True,
            )

        proc = await run_blocking(_run)
        if proc.returncode != 0 or not proc.stdout.strip():
            return JSONResponse({"exif": {}, "raw": {}, "error": "exiftool-Fehler"})
        try:
            raw_list = json.loads(proc.stdout)
            raw: dict = raw_list[0] if raw_list else {}
        except (json.JSONDecodeError, IndexError):
            return JSONResponse({"exif": {}, "raw": {}, "error": "JSON-Parse-Fehler"})

        kuratiert = {k: v for k, v in raw.items() if k in _KURATIERTE_EXIF_FELDER}
        if "ExposureTime" in kuratiert:
            kuratiert["ExposureTime"] = _exposure_as_fraction(kuratiert["ExposureTime"])
        return JSONResponse({"exif": kuratiert, "raw": raw})

    # ------------------------------------------------------------------
    # Route 2: RGB-Histogramm
    # ------------------------------------------------------------------

    @app.get(f"{ROOT}/api/photo/histogram")
    async def photo_histogram(root: str, path: str, bins: int = 256):
        target = safe(root, path)
        if not target.is_file(): raise HTTPException(404, "Datei nicht gefunden")
        bins = max(16, min(256, bins))

        def _calc():
            from PIL import Image  # noqa: PLC0415
            im = Image.open(target)
            im.thumbnail((1024, 1024), Image.LANCZOS)
            im = im.convert("RGB")
            raw_hist = im.histogram()  # 768 Werte: R[0..255], G[0..255], B[0..255]
            r256 = raw_hist[0:256]; g256 = raw_hist[256:512]; b256 = raw_hist[512:768]

            def _lum_hist():
                import array  # noqa: PLC0415
                lum = array.array("l", [0] * 256)
                px = im.getdata()
                for rv, gv, bv in px:
                    lum[int(0.299 * rv + 0.587 * gv + 0.114 * bv)] += 1
                return list(lum)

            lum256 = _lum_hist()

            def _bucket(data256):
                if bins == 256: return data256
                step = 256 // bins
                return [sum(data256[i * step:(i + 1) * step]) for i in range(bins)]

            return {
                "r": _bucket(r256), "g": _bucket(g256),
                "b": _bucket(b256), "lum": _bucket(lum256),
                "bins": bins,
            }

        try:
            result = await run_blocking(_calc)
        except Exception as exc:
            raise HTTPException(415, f"Histogramm-Fehler: {exc}")
        return JSONResponse(result)

    # ------------------------------------------------------------------
    # Route 3: Geo-Index (Ordner rekursiv)
    # ------------------------------------------------------------------

    _GEO_CACHE = Path.home() / ".cache" / "orkommander" / "geo"
    _GEO_JOBS: dict = {}   # ckey -> {"state": running|done|error, "done": n, "total": n, "result": {...}}

    def _geo_build_sync(base, ckey, cfile):
        """Blockierender geo-Build (läuft im Executor). Aktualisiert _GEO_JOBS-Fortschritt.
        exiftool gibt pro Datei eine JSON-Gruppe via -progress auf stderr; wir zählen grob
        über die Ausgabe. Schreibt das Ergebnis in den Platten-Cache."""
        ext_args = []
        for e in ("jpg", "jpeg", "png", "tiff", "heic", "webp", "dng", "cr2", "cr3", "nef", "arw"):
            ext_args += ["-ext", e]
        job = _GEO_JOBS[ckey]
        try:
            proc = subprocess.run(
                ["exiftool", "-j", "-n", "-c", "%.6f", "-fast2",
                 "-GPSLatitude", "-GPSLongitude", "-DateTimeOriginal",
                 *ext_args, "-r", str(base)],
                capture_output=True, timeout=900, text=True)
            raw = (proc.stdout or "").strip()
            try:
                entries = json.loads(raw) if raw else []
            except json.JSONDecodeError:
                cut = raw.rfind("}")
                entries = json.loads(raw[:cut + 1] + "]") if cut > 0 else []
        except (subprocess.SubprocessError, ValueError):
            entries = []
        points = []; capped = False
        for e in entries:
            lat = e.get("GPSLatitude"); lon = e.get("GPSLongitude")
            if lat is None or lon is None: continue
            src = e.get("SourceFile", "")
            rel = os.path.relpath(src, base) if src else ""
            if len(points) >= 5000: capped = True; break
            points.append({"rel": rel, "lat": float(lat), "lon": float(lon),
                           "date": e.get("DateTimeOriginal")})
        result = {"points": points, "count": len(points), "capped": capped, "scanned": len(entries)}
        try:
            _GEO_CACHE.mkdir(parents=True, exist_ok=True)
            tmp = cfile.with_suffix(".tmp")
            tmp.write_text(json.dumps(result), encoding="utf-8"); tmp.replace(cfile)
        except OSError:
            pass
        job["state"] = "done"; job["result"] = result
        return result

    @app.get(f"{ROOT}/api/photo/geo-index")
    async def photo_geo_index(root: str, path: str, refresh: int = 0):
        """Asynchron: liefert SOFORT. Cache-Hit -> Punkte direkt. Sonst startet ein
        Hintergrund-Build und liefert {building:true}; der Client pollt bis state=done.
        Karte muss nie blockierend warten (großer WebDAV-Ordner = Minuten)."""
        base = safe(root, path)
        if not base.is_dir(): raise HTTPException(400, "Kein Verzeichnis")
        if not shutil.which("exiftool"):
            return JSONResponse({"points": [], "count": 0, "building": False, "error": "exiftool fehlt"})
        try:
            dir_mtime = int(base.stat().st_mtime)
        except OSError:
            dir_mtime = 0
        import hashlib
        ckey = hashlib.sha256(f"{root}|{path}|{dir_mtime}".encode()).hexdigest()[:20]
        cfile = _GEO_CACHE / f"{ckey}.json"
        if not refresh and cfile.is_file():
            try:
                d = json.loads(cfile.read_text(encoding="utf-8")); d["building"] = False
                return JSONResponse(d)
            except (OSError, ValueError):
                pass
        job = _GEO_JOBS.get(ckey)
        if job and job["state"] == "done":
            r = dict(job["result"]); r["building"] = False; return JSONResponse(r)
        if not job or job["state"] == "error" or refresh:
            _GEO_JOBS[ckey] = {"state": "running", "done": 0, "total": 0, "result": None}
            loop = asyncio.get_event_loop()
            loop.run_in_executor(None, lambda: _geo_build_sync(base, ckey, cfile))
        return JSONResponse({"building": True, "points": [], "count": 0})

    # ------------------------------------------------------------------
    # Route 4: GPS-Koordinaten setzen
    # ------------------------------------------------------------------

    @app.post(f"{ROOT}/api/photo/geo-set")
    async def photo_geo_set(root: str = Form(...), path: str = Form(...),
                            lat: str = Form(...), lon: str = Form(...)):
        target = safe(root, path)
        if not target.is_file(): raise HTTPException(404, "Datei nicht gefunden")
        try:
            flat = float(lat); flon = float(lon)
        except ValueError:
            raise HTTPException(400, "lat/lon müssen Dezimalzahlen sein")
        if not (-90 <= flat <= 90): raise HTTPException(400, "Latitude außerhalb -90..90")
        if not (-180 <= flon <= 180): raise HTTPException(400, "Longitude außerhalb -180..180")
        lat_ref = "N" if flat >= 0 else "S"; lon_ref = "E" if flon >= 0 else "W"

        def _run():
            return subprocess.run(
                [
                    "exiftool", "-overwrite_original",
                    f"-GPSLatitude={abs(flat)}", f"-GPSLatitudeRef={lat_ref}",
                    f"-GPSLongitude={abs(flon)}", f"-GPSLongitudeRef={lon_ref}",
                    str(target),
                ],
                capture_output=True, timeout=20,
            )

        proc = await run_blocking(_run)
        if proc.returncode != 0:
            raise HTTPException(502, "exiftool schlug fehl beim GPS-Setzen")
        return JSONResponse({"ok": True, "lat": flat, "lon": flon})

    # ------------------------------------------------------------------
    # Route 5: KI-Caption + Tags via Vision
    # ------------------------------------------------------------------

    _DEFAULT_VISION_PROMPT = (
        'Beschreibe dieses Foto in einem Satz (Caption) und liste 5-10 Motiv-/Szenen-Tags. '
        'Antworte als JSON: {"caption":"...","tags":["..."]}'
    )

    @app.post(f"{ROOT}/api/photo/vision-tag")
    async def photo_vision_tag(root: str = Form(...), path: str = Form(...),
                               prompt: str = Form(default="")):
        target = safe(root, path)
        if not target.is_file() or target.suffix.lower() not in THUMB_EXT:
            raise HTTPException(400, "Kein unterstütztes Bild")
        image = target.read_bytes()
        mime = _mime_from_suffix(target.suffix)
        used_prompt = prompt.strip() or _DEFAULT_VISION_PROMPT

        def _call_vision():
            return orkoprox_vision(image, used_prompt, mime=mime, max_tokens=400)

        try:
            caption_raw = await run_blocking(_call_vision)
        except RuntimeError as exc:
            raise HTTPException(503, f"Kein LLM konfiguriert: {exc}")
        except Exception as exc:
            raise HTTPException(502, f"Vision-Fehler: {exc}")

        parsed = _extract_json_from_text(caption_raw)
        if parsed and isinstance(parsed, dict):
            caption = parsed.get("caption", caption_raw)
            tags = parsed.get("tags", [])
        else:
            caption = caption_raw; tags = []

        meta = sidecar_read(target)
        meta["caption"] = caption; meta["tags"] = tags
        meta["ai_caption"] = True   # AI-Act-Kennzeichnung: KI-generierter Inhalt
        meta["ai_model"] = "vision_x"
        sidecar_write(target, meta)
        return JSONResponse({"caption": caption, "tags": tags, "ai": True})

    # ------------------------------------------------------------------
    # Route 6: Bewertung / Pick / Label
    # ------------------------------------------------------------------

    _VALID_PICKS = {"pick", "reject", ""}
    _VALID_LABELS = {"red", "yellow", "green", "blue", "purple", ""}

    @app.post(f"{ROOT}/api/photo/rate")
    async def photo_rate(root: str = Form(...), path: str = Form(...),
                         rating: int = Form(...), pick: str = Form(default=""),
                         label: str = Form(default=""), reject: str = Form(default="")):
        target = safe(root, path)
        if not target.is_file(): raise HTTPException(404, "Datei nicht gefunden")
        rating = max(0, min(5, rating))
        if pick not in _VALID_PICKS: raise HTTPException(400, f"Ungültiger pick-Wert: {pick!r}")
        if label not in _VALID_LABELS: raise HTTPException(400, f"Ungültiger label-Wert: {label!r}")

        meta = sidecar_read(target)
        if rating > 0: meta["rating"] = rating
        elif "rating" in meta: del meta["rating"]
        # reject: binäres Cull-Flag (neues schlankes System). '1'/'true' = verworfen.
        rej = reject.strip().lower() in ("1", "true", "yes", "on")
        if rej:
            meta["reject"] = True
            meta.pop("pick", None)              # altes pick-System weicht dem reject-Flag
        else:
            meta.pop("reject", None)
        # pick/label bleiben rückwärtskompatibel pflegbar (Altbestand), aber reject hat Vorrang.
        if pick and not rej: meta["pick"] = pick
        elif "pick" in meta and not pick and not rej: del meta["pick"]
        if label: meta["label"] = label
        elif "label" in meta: del meta["label"]
        sidecar_write(target, meta)

        def _sync(): xmp_rating_sync(target, rating)
        await run_blocking(_sync)   # fail-soft: xmp_rating_sync fängt Fehler intern
        return JSONResponse({"meta": meta})

    # ------------------------------------------------------------------
    # Route 7: Generative Bildbearbeitung [GEGATET, Cap-Feature]
    # ------------------------------------------------------------------
    # Anschluss-Stub: Der IMAGE-Endpoint (inpaint/outpaint/style) ist ein
    # Owner-Scope-Backlog-Punkt — orkoprox unterstützt derzeit nur Vision/Text.
    # Route + Gate existieren; die echte Implementierung kommt wenn orkoprox IMAGE
    # verfügbar ist. KEINE Fake-Implementierung.

    _VALID_MODES = {"inpaint", "outpaint", "style"}

    @app.post(f"{ROOT}/api/photo/generative")
    async def photo_generative(root: str = Form(...), path: str = Form(...),
                               mode: str = Form(...), prompt: str = Form(...),
                               mask: str = Form(default="")):
        if not enable_flag("ENABLE_PHOTO_GENERATIVE"):
            raise HTTPException(403, "Generativ deaktiviert (ENABLE_PHOTO_GENERATIVE=true in .env setzen)")
        target = safe(root, path)
        if not target.is_file(): raise HTTPException(404, "Datei nicht gefunden")
        if mode not in _VALID_MODES: raise HTTPException(400, f"Unbekannter Modus: {mode!r}")
        raise HTTPException(501, {
            "error": "Bild-Generierung benötigt orkoprox IMAGE-Endpoint (noch nicht verdrahtet)",
            "mode": mode,
        })

    # ------------------------------------------------------------------
    # Route 8: Gesichts-Cluster [GEGATET, Art.9 — besondere Kategorie]
    # ------------------------------------------------------------------

    @app.get(f"{ROOT}/api/photo/face-cluster")
    async def photo_face_cluster(root: str, path: str):
        if not enable_flag("ENABLE_FACE_CLUSTER"):
            raise HTTPException(403,
                "Gesichts-Cluster deaktiviert (ENABLE_FACE_CLUSTER=true + Art.9-Einwilligung in .env)")
        safe(root, path)   # Pfad-Containment erzwingen auch im Gate-Fall
        raise HTTPException(501, {
            "error": (
                "Gesichts-Cluster benötigt face_recognition/dlib (nicht installiert) "
                "— Art.9-besondere-Kategorie, bewusst opt-in"
            ),
            "clusters": [],
        })
