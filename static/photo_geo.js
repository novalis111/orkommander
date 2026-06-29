/**
 * photo_geo.js — Geo-Weltkarte für das Foto-Cockpit (Leaflet 1.9.4, vendored/offline).
 * Globale Funktion: photoGeoRender(container, ctx)
 * Wird nach commander.js in index.html eingebunden.
 */

/* Leaflet lazy laden — nur einmal, auch bei mehrfachem Aufruf */
let _leafletLoadPromise = null;

function _leafletLaden() {
  if (window.L) return Promise.resolve();
  if (_leafletLoadPromise) return _leafletLoadPromise;

  _leafletLoadPromise = new Promise((resolve, reject) => {
    // CSS injizieren (nur einmal)
    if (!document.querySelector('link[data-leaflet-css]')) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = `${ROOT}/static/vendor/leaflet/leaflet.css`;
      link.dataset.leafletCss = '1';
      document.head.appendChild(link);
    }

    // JS injizieren
    const script = document.createElement('script');
    script.src = `${ROOT}/static/vendor/leaflet/leaflet.js`;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Leaflet konnte nicht geladen werden'));
    document.head.appendChild(script);
  });

  return _leafletLoadPromise;
}

/**
 * Rendert die Foto-Karte in `container` (DOM-Element).
 * ctx = { root, dirPath, currentRel, onPick(rel) }
 *   root       = FS-Root-Key (z.B. 'orko_data')
 *   dirPath    = Ordner des aktuellen Bildes (für geo-index)
 *   currentRel = relativer Pfad des aktuell geöffneten Bildes (Pin hervorheben)
 *   onPick(rel)= Callback wenn ein Pin angeklickt wird
 */
async function photoGeoRender(container, ctx) {
  // Vorherige Karte sauber entfernen
  if (container._leafletMap) {
    container._leafletMap.remove();
    container._leafletMap = null;
  }
  container.innerHTML = '';

  // Wartehinweis
  const ladeHinweis = document.createElement('div');
  ladeHinweis.className = 'ph-geo-ladehinweis';
  ladeHinweis.textContent = 'Karte wird geladen…';
  container.appendChild(ladeHinweis);

  // Leaflet lazy laden
  try {
    await _leafletLaden();
  } catch (err) {
    container.innerHTML = `<div class="ph-geo-fehler">Kartenmodul nicht verfügbar: ${esc ? esc(err.message) : err.message}</div>`;
    return;
  }

  // Marker-Icon-Pfade explizit setzen, damit Leaflet die vendored PNGs findet
  const iconBasisPfad = `${ROOT}/static/vendor/leaflet/images/`;
  L.Icon.Default.prototype.options.imagePath = iconBasisPfad;

  // Geo-Index holen — asynchron: bei building=true pollen bis fertig (großer WebDAV-Ordner
  // kann Minuten brauchen). Container zeigt solange einen Fortschritts-Spinner.
  let punkte = [];
  const url = `${ROOT}/api/photo/geo-index?root=${encodeURIComponent(ctx.root)}&path=${encodeURIComponent(ctx.dirPath)}`;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  try {
    let tries = 0;
    for (;;) {
      const antwort = await fetch(url);
      if (!antwort.ok) throw new Error(`HTTP ${antwort.status}`);
      const daten = await antwort.json();
      if (daten.error) { container.innerHTML = `<div class="ph-geo-leer">${esc ? esc(daten.error) : daten.error}</div>`; return; }
      if (!daten.building) { punkte = daten.points || []; break; }
      // läuft noch -> Spinner mit verstrichener Zeit, dann erneut fragen
      tries++;
      const sec = (tries * 1.5).toFixed(0);
      if (container.querySelector('.pv-map-spin') || container.querySelector('.ph-geo-load')) {
        const lt = container.querySelector('.pv-map-ls, .ph-geo-load-sub');
        if (lt) lt.textContent = `Geo-Daten werden gesammelt … (${sec}s)`;
      } else {
        container.innerHTML = `<div class="pv-map-load"><div class="pv-map-spin"></div>
          <div class="pv-map-lt">Karte wird vorbereitet …</div>
          <div class="pv-map-ls">Geo-Daten werden gesammelt … (${sec}s)</div></div>`;
      }
      if (tries > 400) throw new Error('Zeitüberschreitung');   // ~10 min Deckel
      await sleep(1500);
    }
  } catch (err) {
    container.innerHTML = `<div class="ph-geo-fehler">Geo-Index konnte nicht geladen werden: ${esc ? esc(String(err)) : String(err)}</div>`;
    return;
  }

  // Ladehinweis entfernen, Karte initialisieren
  container.innerHTML = '';

  // Kein-Fotos-Hinweis
  if (punkte.length === 0) {
    container.innerHTML = '<div class="ph-geo-leer">Keine Geo-getaggten Fotos in diesem Ordner</div>';
    return;
  }

  // Karten-Container (Leaflet braucht ein Kind-Element mit Größe)
  const kartenDiv = document.createElement('div');
  kartenDiv.style.width = '100%';
  kartenDiv.style.height = '100%';
  container.appendChild(kartenDiv);

  const karte = L.map(kartenDiv, { zoomControl: true, attributionControl: true });
  container._leafletMap = karte;

  // ECHTE Kartenkacheln. Default an (DISABLE_OSM_TILES=true schaltet auf Offline-Gitter).
  // Dunkler CartoDB-Stil passt zum Cyber-Grimoire; bei Tile-Fehler Fallback auf Standard-OSM.
  const osmAktiv = !(window.ORKO_FLAGS && window.ORKO_FLAGS.osm_tiles === false);
  if (osmAktiv) {
    kartenDiv.parentElement.classList.add('has-tiles');
    const dark = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · © <a href="https://carto.com/attributions">CARTO</a>',
      subdomains: 'abcd', maxZoom: 20
    });
    let fellBack = false;
    dark.on('tileerror', () => {                       // CartoDB nicht erreichbar -> Standard-OSM
      if (fellBack) return; fellBack = true;
      karte.removeLayer(dark);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap-Mitwirkende', maxZoom: 19
      }).addTo(karte);
    });
    dark.addTo(karte);
  } else {
    kartenDiv.style.background = '#0c1a1d';            // Offline: Cyber-Gitter (CSS)
  }

  // Icons definieren: Standard und hervorgehoben (aktuelles Bild)
  const standardIcon = L.icon({
    iconUrl: `${iconBasisPfad}marker-icon.png`,
    iconRetinaUrl: `${iconBasisPfad}marker-icon-2x.png`,
    shadowUrl: `${iconBasisPfad}marker-shadow.png`,
    iconSize: [25, 41],
    iconAnchor: [12, 41],
    popupAnchor: [1, -34],
    shadowSize: [41, 41]
  });

  // Hervorgehobenes Icon (orangefarbene Tönung via CSS-Filter)
  const aktivIcon = L.icon({
    iconUrl: `${iconBasisPfad}marker-icon.png`,
    iconRetinaUrl: `${iconBasisPfad}marker-icon-2x.png`,
    shadowUrl: `${iconBasisPfad}marker-shadow.png`,
    iconSize: [30, 49],
    iconAnchor: [15, 49],
    popupAnchor: [1, -40],
    shadowSize: [49, 49],
    className: 'ph-geo-marker-aktiv'
  });

  const grenzen = [];
  const aktuellerRel = ctx.currentRel || '';
  // Marker + Icons am Container ablegen, damit photoGeoHighlight() den aktiven Pin später
  // OHNE Karten-Neubau umschalten kann (Bildwechsel via Filmstrip/Pfeile lässt Karte stehen).
  container._geoMarkers = [];
  container._geoIcons = { standard: standardIcon, aktiv: aktivIcon };

  for (const punkt of punkte) {
    const lat = parseFloat(punkt.lat);
    const lon = parseFloat(punkt.lon);
    if (isNaN(lat) || isNaN(lon)) continue;

    // Aktuelles Bild erkennen: currentRel endet mit point.rel oder ist gleich
    const istAktuell = aktuellerRel === punkt.rel ||
      aktuellerRel.endsWith('/' + punkt.rel) ||
      punkt.rel.endsWith('/' + aktuellerRel);

    const marker = L.marker([lat, lon], {
      icon: istAktuell ? aktivIcon : standardIcon,
      title: punkt.rel
    });
    container._geoMarkers.push({ marker, rel: punkt.rel });

    // Thumbnail-URL aufbauen
    const bildPfad = ctx.dirPath
      ? ctx.dirPath.replace(/\/$/, '') + '/' + punkt.rel
      : punkt.rel;
    const thumbUrl = `${ROOT}/api/fs/thumb?root=${encodeURIComponent(ctx.root)}&path=${encodeURIComponent(bildPfad)}&s=120`;
    const vollbildUrl = `${ROOT}/api/fs/raw?root=${encodeURIComponent(ctx.root)}&path=${encodeURIComponent(bildPfad)}`;

    const dateiname = punkt.rel.split('/').pop();
    const datumStr = punkt.date ? `<div class="ph-geo-popup-datum">${esc ? esc(punkt.date) : punkt.date}</div>` : '';

    marker.bindPopup(
      `<div class="ph-geo-popup">` +
      `<a href="${vollbildUrl}" target="_blank">` +
      `<img src="${thumbUrl}" alt="${dateiname}" width="120" style="display:block;border-radius:3px;">` +
      `</a>` +
      `<div class="ph-geo-popup-name">${esc ? esc(dateiname) : dateiname}</div>` +
      datumStr +
      `</div>`,
      { maxWidth: 150 }
    );

    // Hover -> Thumbnail-Popup sofort zeigen (nicht erst Klick). Klick -> Bild öffnen.
    marker.on('mouseover', () => marker.openPopup());
    marker.on('click', () => { if (typeof ctx.onPick === 'function') ctx.onPick(punkt.rel); });

    marker.addTo(karte);
    grenzen.push([lat, lon]);
    if (istAktuell) marker.openPopup();
  }

  // Karte auf alle Pins zoomen
  if (grenzen.length > 0) {
    if (grenzen.length === 1) {
      karte.setView(grenzen[0], 13);
    } else {
      karte.fitBounds(grenzen, { padding: [30, 30] });
    }
  } else {
    // Europa als Standard-Ansicht
    karte.setView([48, 11], 4);
  }

  // invalidateSize nach Sichtbarwerden aufrufen (display:none -> sichtbar)
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      karte.invalidateSize();
    });
  });
}

/**
 * Aktiven Pin umschalten OHNE die Karte neu zu bauen (Bildwechsel via Filmstrip/Pfeile).
 * container = dieselbe Karte-DOM (mit _geoMarkers/_geoIcons aus photoGeoRender).
 * currentRel = relativer Pfad/Dateiname des jetzt aktiven Bildes.
 */
function photoGeoHighlight(container, currentRel) {
  if (!container || !container._geoMarkers || !container._geoIcons) return;
  const cur = currentRel || '';
  const ist = (rel) => cur === rel || cur.endsWith('/' + rel) || rel.endsWith('/' + cur);
  let aktiv = null;
  for (const { marker, rel } of container._geoMarkers) {
    const an = ist(rel);
    marker.setIcon(an ? container._geoIcons.aktiv : container._geoIcons.standard);
    if (an) aktiv = marker;
  }
  if (aktiv) { aktiv.openPopup(); if (aktiv.setZIndexOffset) aktiv.setZIndexOffset(1000); }
}
