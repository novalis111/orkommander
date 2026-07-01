// orkommander — Two-Pane-Dateimanager, EIN Kontext für alle Tools.
// Tabs pro Pane · Clipboard (Cut/Copy/Paste) · Favoriten · Multi-Select ·
// Kontextmenü pro Dateityp (Bild/Video/MD/PDF) · In-Place-Edit · F-Tasten.
// Nutzt bestehende FS-Endpunkte + Tool-Engines aus app.js. Kein Build.
'use strict';

const CMD = {
  roots: [['orko_data','🏠 Heimat'],['orko','📦 orko'],['nextcloud','☁ Nextcloud'],['tmp','🗂 /tmp']],
  panes: [
    {id:'L', tabs:[{root:'orko_data', path:'', sel:new Set(), cur:0, entries:[], parent:''}], at:0},
    {id:'R', tabs:[{root:'orko_data', path:'renders', sel:new Set(), cur:0, entries:[], parent:''}], at:0},
  ],
  active: 0,
  clip: null,   // {root, items:[rel...], mode:'copy'|'cut'}
};
let _lastClick={idx:-1, t:0}, _renameTimer=null;   // Klick-wait-Klick-Rename-State
// Deeplink: URL-Hash teilt den vollen Commander-Zustand (teilbar im LAN).
//   #root=X&path=Y            linker Pane (rückwärtskompatibel — alte Links gehen weiter)
//   &r2=X&p2=Y                rechter Pane
//   &a=0|1                    aktiver Pane
//   &sel=name                 markierte Datei im aktiven Pane (Cursor springt drauf)
// Fehlende Felder → Default/heutiges Verhalten. _validRoot() schützt vor Müll-Links.
function _validRoot(r){ return !!r && CMD.roots.some(x=>x[0]===r); }
function cmdApplyHash(){
  const h=location.hash.replace(/^#/,''); if(!h) return false;
  const p=new URLSearchParams(h);
  const root=p.get('root');
  if(!_validRoot(root)) return false;                       // ohne gültigen Haupt-Root: ignorieren
  CMD.panes[0].tabs[0].root=root;
  CMD.panes[0].tabs[0].path=p.get('path')||'';
  const r2=p.get('r2');
  if(_validRoot(r2)){
    CMD.panes[1].tabs[0].root=r2;
    CMD.panes[1].tabs[0].path=p.get('p2')||'';
  }
  const a=p.get('a'); if(a==='0'||a==='1') CMD.active=+a;
  CMD._pendingSel=p.get('sel')||null;                       // nach cmdLoad auf die Datei fokussieren
  CMD._fromHash=true;                                       // Hash hat Vorrang vor Session-Restore
  return true;
}
function cmdUpdateHash(){
  const t0=tab(0), t1=tab(1), a=CMD.active|0, ta=tab(a);
  const parts=[`root=${t0.root}`, `path=${encodeURIComponent(t0.path)}`,
               `r2=${t1.root}`, `p2=${encodeURIComponent(t1.path)}`, `a=${a}`];
  // markierte Datei mitschicken (nur wenn genau eine + kein Verzeichnis-Cursor)
  const cur=ta.entries && ta.entries[ta.cur];
  if(cur && !cur.dir && !cur.up) parts.push(`sel=${encodeURIComponent(cur.name)}`);
  const h=parts.join('&');
  if(location.hash.replace(/^#/,'')!==h) history.replaceState(null,'',`#${h}`);
  cmdSaveSession();                       // gleicher Zustand persistiert (ueberlebt Reload ohne Hash)
}
function tab(i){ const p=CMD.panes[i]; return p.tabs[p.at]; }

// ── Pane-Typ-Registry (Fundament W0.5) ──
// Polymorphe Panes: jeder Tab hat einen `type`. Statt den Dispatch in cmdRender/tabIcon/
// tabLabel hartzucodieren, registrieren Pane-Typen sich hier. Ein neues Cockpit (photo,
// data, sysmon, git, docs, omni) braucht dann nur registerPaneType(...) — KEIN Editieren
// von cmdRender. Default-Typ ist 'files' (klassische Datei-Liste, render=null = Inline-Pfad).
//   spec: { type, icon, label(tb)->string, render(i,box,tabbar) | null }
const PANE_TYPES = {};
function registerPaneType(spec){ PANE_TYPES[spec.type] = spec; }
function paneSpec(tb){ return PANE_TYPES[tb && tb.type] || PANE_TYPES.files; }

// Bestehende Typen registrieren (verhaltensneutral — identisch zum bisherigen Hardcode).
registerPaneType({ type:'files', icon:'📁',
  label:(tb)=> (tb.path.split('/').pop()||tb.root), render:null });
registerPaneType({ type:'editor', icon:'📝',
  label:(tb)=> (tb.path.split('/').pop()||'Editor'),
  render:(i,box,tabbar)=> cmdRenderEditor(i, box, tabbar) });
registerPaneType({ type:'chat', icon:'💬',
  label:(tb)=> (tb.title||'Chat'),
  render:(i,box,tabbar)=> cmdRenderChat(i, box, tabbar) });

// ── Render-Schicht: Grid / Gauge / SVG-Chart (Fundament W0.6) ──
// Wiederverwendbar für daten- (Tabelle), system- (Gauges/Sparkline) und git-Cockpit
// (log-Tabelle). KEINE externe Lib (Chart.js/D3) — handgemaltes SVG, KISS/Vanilla.

// Sortierbare HTML-Tabelle. columns=[{key,label,num?,fmt?}], rows=[{...}]. State (Sortier-
// Spalte/-Richtung) lebt im aufrufenden Pane; sortKey/sortDir steuern die Pfeile.
function cmdDataGrid(columns, rows, opts){
  opts=opts||{};
  const sk=opts.sortKey, sd=opts.sortDir||'asc';
  const arrow=(c)=> c.key===sk ? (sd==='desc'?' ▼':' ▲') : '';
  const head='<tr>'+columns.map(c=>
    `<th class="dg-th${c.num?' dg-num':''}" data-col="${esc(c.key)}">${esc(c.label||c.key)}${arrow(c)}</th>`).join('')+'</tr>';
  const body=rows.map(r=>'<tr class="dg-row">'+columns.map(c=>{
    let v=r[c.key]; if(c.fmt) v=c.fmt(v,r); else if(v==null) v='';
    return `<td class="dg-td${c.num?' dg-num':''}">${esc(String(v))}</td>`;
  }).join('')+'</tr>').join('');
  return `<table class="data-grid"><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

// Generische Sortierung für cmdDataGrid-Rows (num vs. string, stabil).
function cmdGridSort(rows, key, dir, num){
  const s=rows.slice().sort((a,b)=>{
    let x=a[key], y=b[key];
    if(num){ x=+x||0; y=+y||0; return x-y; }
    return String(x==null?'':x).localeCompare(String(y==null?'':y), 'de', {numeric:true});
  });
  return dir==='desc'? s.reverse() : s;
}

// Gauge-Balken (CPU/RAM/Disk). pct 0-100, label links, Wert rechts. Ampel: grün<70<gelb<90<rot.
function cmdGauge(label, pct, valueText){
  pct=Math.max(0, Math.min(100, pct||0));
  const cls = pct>=90?'g-red' : pct>=70?'g-amber' : 'g-green';
  return `<div class="gauge"><div class="gauge-top"><span class="gauge-lbl">${esc(label)}</span>`
    +`<span class="gauge-val">${esc(valueText!=null?String(valueText):pct.toFixed(0)+'%')}</span></div>`
    +`<div class="gauge-track"><div class="gauge-fill ${cls}" style="width:${pct}%"></div></div></div>`;
}

// Sparkline (Mini-Verlauf, z.B. CPU-Historie). values=[..], w/h optional.
function cmdSparkline(values, w, h){
  values=values||[]; w=w||120; h=h||28;
  if(values.length<2) return `<svg class="sparkline" width="${w}" height="${h}"></svg>`;
  const mn=Math.min(...values), mx=Math.max(...values), span=(mx-mn)||1;
  const step=w/(values.length-1);
  const pts=values.map((v,i)=>`${(i*step).toFixed(1)},${(h-2-((v-mn)/span)*(h-4)).toFixed(1)}`).join(' ');
  return `<svg class="sparkline" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    +`<polyline fill="none" stroke="currentColor" stroke-width="1.4" points="${pts}"/></svg>`;
}

// Einfaches SVG-Balken-/Linien-Chart (bewusst flach: kein Achsen-/Konfig-Ausbau -> kein BI-Tool).
// data=[{label,value}], type='bar'|'line'.
function cmdSvgChart(data, type, w, h){
  data=data||[]; type=type||'bar'; w=w||320; h=h||140;
  if(!data.length) return `<svg class="svg-chart" width="${w}" height="${h}"></svg>`;
  const pad=24, cw=w-pad*2, ch=h-pad*2;
  const mx=Math.max(...data.map(d=>+d.value||0))||1;
  let body='';
  if(type==='line'){
    const step=cw/Math.max(1,data.length-1);
    const pts=data.map((d,i)=>`${(pad+i*step).toFixed(1)},${(pad+ch-((+d.value||0)/mx)*ch).toFixed(1)}`).join(' ');
    body=`<polyline fill="none" stroke="currentColor" stroke-width="1.6" points="${pts}"/>`;
  } else {
    const bw=cw/data.length*0.7, gap=cw/data.length;
    body=data.map((d,i)=>{
      const bh=((+d.value||0)/mx)*ch, x=pad+i*gap+(gap-bw)/2, y=pad+ch-bh;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" class="chart-bar"/>`;
    }).join('');
  }
  const labels=data.map((d,i)=>{
    const gap=cw/data.length, x=pad+i*gap+gap/2;
    return `<text x="${x.toFixed(1)}" y="${h-6}" class="chart-lbl" text-anchor="middle">${esc(String(d.label||'').slice(0,8))}</text>`;
  }).join('');
  return `<svg class="svg-chart" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    +`<line x1="${pad}" y1="${pad+ch}" x2="${pad+cw}" y2="${pad+ch}" class="chart-axis"/>${body}${labels}</svg>`;
}

// Entprelltes Hash-Update bei Cursor-Bewegung/Pane-Wechsel (kein replaceState pro Tastendruck).
let _hashTimer=null;
function cmdUpdateHashSoon(){ clearTimeout(_hashTimer); _hashTimer=setTimeout(cmdUpdateHash, 400); }
// Matrix/Tron-Iconset: schlank + kantig (dünne Linie, eckige Joins), currentColor (glüht mit)
const _svg=(p)=>`<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="square" stroke-linejoin="miter">${p}</svg>`;
const ICO={
  // Sidebar-Toggle: Layout-Rahmen mit gefüllter linker Spalte (Panel-Metapher, kein Inhalts-Icon)
  sidepanel: _svg('<rect x="3.5" y="4.5" width="17" height="15" rx="1.5"/><rect x="3.5" y="4.5" width="6" height="15" rx="1.5" fill="currentColor" stroke="none" opacity="0.9"/>'),
  // Baum: eckige Verzweigung mit kleinen Quadrat-Knoten (kantig)
  tree: _svg('<path d="M4 4v16M4 8h6M4 16h6"/><rect x="10" y="5.5" width="5" height="5"/><rect x="10" y="13.5" width="5" height="5"/>'),
  // Bild: Rahmen + Berg-Linie, scharfe Ecken
  image: _svg('<rect x="3.5" y="5" width="17" height="14"/><path d="M3.5 16l4.5-4.5 3.5 3.5 4-4 5 5"/><path d="M8.5 9.5h.01"/>'),
  // agy/spark: kantiger 4-Strahl-Stern (Diamond-Funkel)
  spark: _svg('<path d="M12 3l2 7 7 2-7 2-2 7-2-7-7-2 7-2z"/>'),
  // Korb: eckige Box mit Henkel-Winkel
  basket: _svg('<path d="M4 8h16l-1.5 11h-13z"/><path d="M8.5 8l1-4h5l1 4"/>'),
  // Queue: eckige Uhr (oktagon-artig) mit Zeiger
  queue: _svg('<path d="M12 3.5l6 2.5 2.5 6-2.5 6-6 2.5-6-2.5L3.5 12 6 6z"/><path d="M12 8v4l3 2"/>'),
  // Settings: SCHIEBEREGLER (sliders) — klar 'Einstellungen', keine Sonne
  gear: _svg('<path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><rect x="13" y="4.5" width="3.5" height="5"/><rect x="5" y="14.5" width="3.5" height="5"/>'),
  chevR: _svg('<path d="M9 5l7 7-7 7"/>'),
  // separater Status-Diamant (kantig, kein runder Punkt)
  diamond: '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M12 2l10 10-10 10L2 12z" fill="currentColor"/></svg>',
  // Pane-Kopf Quick-Actions (einheitliche Glyphen, kein Emoji-Mix)
  newmd: _svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M9 13h6M9 17h4"/>'),
  mkdir: _svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M12 11v5M9.5 13.5h5"/>'),
  paste: _svg('<rect x="6" y="4" width="12" height="16" rx="1.5"/><rect x="9" y="2.5" width="6" height="3" rx="1"/>'),
  link: _svg('<path d="M10 13a4 4 0 0 0 5.5.5l3-3a4 4 0 0 0-5.5-5.5l-1.5 1.5"/><path d="M14 11a4 4 0 0 0-5.5-.5l-3 3a4 4 0 0 0 5.5 5.5l1.5-1.5"/>'),
  reload: _svg('<path d="M20 11a8 8 0 1 0-.5 4"/><path d="M20 5v6h-6"/>'),
  upload: _svg('<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'),
  robot: _svg('<rect x="4" y="8" width="16" height="11" rx="2"/><path d="M12 8V4M9 4h6"/><circle cx="9" cy="13" r="1.2"/><circle cx="15" cy="13" r="1.2"/><path d="M2 12v3M22 12v3"/>'),
  // Ansicht-Umschalter
  vDetails: _svg('<path d="M9 5h12M9 12h12M9 19h12M4 5h.01M4 12h.01M4 19h.01"/>'),
  vList: _svg('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  vTiles: _svg('<rect x="4" y="4" width="7" height="7"/><rect x="13" y="4" width="7" height="7"/><rect x="4" y="13" width="7" height="7"/><rect x="13" y="13" width="7" height="7"/>'),
  vGallery: _svg('<rect x="3" y="4" width="18" height="13"/><path d="M3 13l4-4 4 4 3-3 7 7"/><path d="M7 20h10"/>'),
};
function cmdView_(t){ return t.view || localStorage.getItem('orkoView') || 'details'; }
// Versteckte Dateien (Dotfiles) anzeigen? Pro-Tab, Default AN (Owner-Wunsch). Toggle: Strg+H.
function cmdHidden_(t){ return (t.showHidden!=null) ? t.showHidden : (localStorage.getItem('orkoHidden')!=='0'); }
// Versteckte Dateien ein/aus im aktiven Pane (Strg+H / 👁-Knopf). Neu laden, da Server filtert.
function cmdToggleHidden(i){
  const t=tab(i); const next=!cmdHidden_(t);
  t.showHidden=next; localStorage.setItem('orkoHidden', next?'1':'0');
  cmdLoad(i);   // fs/list neu mit/ohne hidden=1
}
// U2: leerer Ordner zeigt dezent die wichtigsten Affordances (knapp, kein Geschwafel).
function _emptyState(){
  return `<div class="cmd-empty"><div class="ce-mark">— leer —</div>
    <div class="ce-tips">Rechtsklick für Werkzeuge · <b>?</b> Tastenkürzel · <b>Strg+P</b> Befehle</div></div>`;
}
// Datei-Typ-Icons: monochrome SVG, currentColor → pro Typ via .fi-<kind> eingefärbt (SSOT-Tokens)
const FICO={
  up: _svg('<path d="M11 17l-5-5 5-5M6 12h9a4 4 0 0 1 0 8h-1"/>'),
  dir: _svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  image: _svg('<rect x="3.5" y="5" width="17" height="14" rx="1.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="M4 16l4.5-4 4 3.5 3.5-3 4 4"/>'),
  video: _svg('<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/>'),
  audio: _svg('<path d="M9 18V6l10-2v12"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/>'),
  pdf: _svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8.5 14h1a1.5 1.5 0 0 1 0 3h-1zM14 14v3M13.5 15.5h1"/>'),
  text: _svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/><path d="M8 13h8M8 17h5"/>'),
  file: _svg('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>'),
};
function fileIcon(e){
  if(e.up) return `<span class="ci fi-up">${FICO.up}</span>`;
  if(e.dir) return `<span class="ci fi-dir">${FICO.dir}</span>`;
  const k=e.kind; const g=FICO[k]||FICO.file;
  return `<span class="ci fi-${k||'file'}">${g}</span>`;
}
function favs(){ try{ return JSON.parse(localStorage.getItem('orkoFavs')||'[]'); }catch(e){ return []; } }
function setFavs(f){ localStorage.setItem('orkoFavs', JSON.stringify(f)); }
// Favoriten-ORDNER (Gruppierung im Strg+D-Cockpit). Bewusst SEPARAT vom flachen orkoFavs-
// Array gehalten: alte flache Favs bleiben unverändert gültig (kein `folder` → Wurzel/„Ohne
// Ordner"), und die index-basierten Konsumenten (Sidebar, Palette) bleiben heil. Ein Favorit
// gehört per optionalem String-Feld `folder` (= Ordner-id) in einen Ordner; fehlt es, ist er los.
// Schema je Ordner: {id, label, open}. `open` steuert auf-/zugeklappt im Dialog.
function favFolders(){ try{ const a=JSON.parse(localStorage.getItem('orkoFavFolders')||'[]'); return Array.isArray(a)?a:[]; }catch(e){ return []; } }
function setFavFolders(a){ localStorage.setItem('orkoFavFolders', JSON.stringify(a)); }
// Kollisionsarme id (kein Date.now-Zwang): höchste vorhandene +1, als 'fd<num>'.
function _newFolderId(){ const ex=favFolders().map(f=>+((''+f.id).replace(/^fd/,''))||0); return 'fd'+((ex.length?Math.max(...ex):0)+1); }
function favFolderAdd(label){ const a=favFolders(); const id=_newFolderId(); a.push({id, label:label||'Neuer Ordner', open:true}); setFavFolders(a); return id; }
function favFolderRename(id, label){ const a=favFolders(); const f=a.find(x=>x.id===id); if(f){ f.label=label; setFavFolders(a); } }
function favFolderToggle(id){ const a=favFolders(); const f=a.find(x=>x.id===id); if(f){ f.open=!f.open; setFavFolders(a); } }
// Ordner löschen: Favoriten darin werden NICHT gelöscht, nur aus dem Ordner gelöst (→ Wurzel).
function favFolderDelete(id){ setFavFolders(favFolders().filter(x=>x.id!==id));
  const f=favs(); let ch=false; f.forEach(x=>{ if(x.folder===id){ delete x.folder; ch=true; } }); if(ch) setFavs(f); }
// Favorit (per stabiler root+path-Identität, NICHT per Index) einem Ordner zuordnen / lösen.
function favSetFolder(root, path, folderId){ const f=favs(); const x=f.find(e=>e.root===root && (e.path||'')===(path||''));
  if(!x) return; if(folderId) x.folder=folderId; else delete x.folder; setFavs(f); }
// Favorit per Identität umbenennen / löschen (Dialog arbeitet identitätsbasiert, da Gruppierung
// die Array-Reihenfolge bricht — Index wäre dort unzuverlässig).
function favRenameByKey(root, path, label){ const f=favs(); const x=f.find(e=>e.root===root && (e.path||'')===(path||'')); if(x){ x.label=label; setFavs(f); } }
function favDeleteByKey(root, path){ const f=favs().filter(e=>!(e.root===root && (e.path||'')===(path||''))); setFavs(f); }
// Jump-History (zuletzt besuchte Orte, Pane-übergreifend, Ring-Buffer). Speist das
// Strg+D-Menü als Quick-Jumps. Dedupliziert auf root+path, neueste zuerst, Cap RECENT_MAX.
const RECENT_MAX=14;
function recents(){ try{ return JSON.parse(localStorage.getItem('orkoRecent')||'[]'); }catch(e){ return []; } }
function pushRecent(root, path){
  if(!root) return;
  path=path||'';
  let r=recents().filter(e=> !(e.root===root && e.path===path));   // alten Eintrag des Orts raus
  r.unshift({root, path, t:Date.now()});                            // neuesten vorn
  if(r.length>RECENT_MAX) r=r.slice(0, RECENT_MAX);
  try{ localStorage.setItem('orkoRecent', JSON.stringify(r)); }catch(e){}
}
// Session-Persistenz: zuletzt geoeffnete Ordner + aktiver Pane ueberleben den Reload.
// Bewusst schlank (root/path/active) — Tabs enthalten Set/Live-State, nicht serialisierbar.
function cmdSaveSession(){
  try{
    localStorage.setItem('orkoSession', JSON.stringify({
      l:{root:tab(0).root, path:tab(0).path},
      r:{root:tab(1).root, path:tab(1).path},
      a:CMD.active|0,
    }));
  }catch(e){ /* Storage voll/verboten — Session-Persistenz ist optional */ }
}
// Restore: nur wenn KEIN gueltiger Deeplink-Hash da war (Hash hat Vorrang). Roots werden
// gegen die aktuell verfuegbaren validiert (verschwundener Mount -> Default statt Fehler).
function cmdRestoreSession(){
  let s; try{ s=JSON.parse(localStorage.getItem('orkoSession')||'null'); }catch(e){ return; }
  if(!s) return;
  if(s.l && _validRoot(s.l.root)){ tab(0).root=s.l.root; tab(0).path=s.l.path||''; }
  if(s.r && _validRoot(s.r.root)){ tab(1).root=s.r.root; tab(1).path=s.r.path||''; }
  if(s.a===0||s.a===1) CMD.active=s.a;
}
// Sortierung PRO PANE/TAB (nicht global) — jeder Pane sortiert unabhängig.
// Neue Tabs erben den zuletzt genutzten Wert als Default (localStorage = nur Startwert).
function _sortDefault(){ try{ return JSON.parse(localStorage.getItem('orkoSort')||'{"by":"name","dir":"asc"}'); }catch(e){ return {by:'name',dir:'asc'}; } }
function cmdSort(t){ if(t&&!t.sortBy){ const d=_sortDefault(); t.sortBy=d.by; t.sortDir=d.dir; }  // einmal einfrieren
  return t?{by:t.sortBy, dir:t.sortDir}:_sortDefault(); }
function cmdSetSort(t,by,dir){ if(t){ t.sortBy=by; t.sortDir=dir; }
  localStorage.setItem('orkoSort', JSON.stringify({by,dir})); }   // nur Startwert für KÜNFTIGE neue Tabs
function fmtDate(ts){ const d=new Date(ts*1000); const p=n=>(''+n).padStart(2,'0');
  return `${p(d.getDate())}.${p(d.getMonth()+1)}.${(''+d.getFullYear()).slice(2)} ${p(d.getHours())}:${p(d.getMinutes())}`; }

function cmdOpen(){
  let el=$('#commander');
  if(!el){ el=document.createElement('div'); el.id='commander'; el.className='commander'; document.body.appendChild(el); }
  el.innerHTML=`
    <nav class="cmd-quickbar" id="cmd-quickbar">
      <span class="qb-orko-wrap"><img class="qb-orko" id="cmd-orko" alt="Orko" title="orkommander"></span>
      <button class="qb-sidetoggle" id="act-tree" data-help="Seitenleiste ein-/ausblenden: Mountpoints, Favoriten, Ordnerbaum (Taste T)" title="Seitenleiste (T)"><span class="qb-i">${ICO.sidepanel}</span><span class="qb-l">Seitenleiste</span></button>
      <span class="qb-sep"></span>
      <div class="qb-grp">
        <div class="qb-glabel">Erschaffen</div>
        <button class="qb-btn" id="act-txt2img" data-help="Neues Bild aus Text erzeugen (FLUX, lokal). Landet im aktiven Ordner."><span class="qb-i">${ICO.image}</span><span class="qb-l">Bild</span></button>
        <button class="qb-btn" id="act-agy" data-help="Premium-Bild via agy (Nano Banana, Cloud). Landet im aktiven Ordner."><span class="qb-i">${ICO.spark}</span><span class="qb-l">agy</span></button>
        <button class="qb-btn" id="act-tools" data-help="Alle Werkzeuge auf einen Blick — Bild-Gen, Bearbeiten, Medien/Video/OCR. Datei vorher markieren oder im Werkzeug wählen."><span class="qb-i">${ICO.gear}</span><span class="qb-l">Werkzeuge</span></button>
      </div>
      <div class="qb-grp">
        <div class="qb-glabel">System</div>
        <button class="qb-btn" id="act-upload" data-help="Dateien hochladen (Bulk, große Dateien, Notiz/_orko.md) in den aktiven Ordner."><span class="qb-i">${ICO.upload}</span><span class="qb-l">Upload</span></button>
        <button class="qb-btn" id="act-queue" data-help="Laufende & fertige Render-Jobs ansehen."><span class="qb-i">${ICO.queue}</span><span class="qb-l">Queue</span></button>
        <button class="qb-btn" id="act-agent" data-help="Agent (claude/codex…) für den aktiven Ordner starten — fertiger Terminal-Befehl zum Kopieren."><span class="qb-i">${ICO.robot}</span><span class="qb-l">Agent</span></button>
        <button class="qb-btn" id="act-settings" data-help="Einstellungen (ungefährliche Werte)"><span class="qb-i">${ICO.gear}</span><span class="qb-l">Einstellungen</span></button>
      </div>
      <div class="qb-grow"></div>
      <!-- FUSS (ganz unten): Status-Diamant + Verbindungslinie + Toggle ── -->
      <div class="qb-dock">
        <button class="qb-status" id="qb-status" data-help="Module-Status" title="Module">
          <span class="qb-dia" id="qb-dot">${ICO.diamond}</span><span class="qb-dock-l" id="qb-status-l">Module</span>
        </button>
        <span class="qb-link"></span>
        <button class="qb-orb" id="qb-toggle" title="Leiste ein-/ausklappen" data-help="Leiste ein-/ausklappen">
          <span class="qb-chev" id="qb-chev">${ICO.chevR}</span>
        </button>
      </div>
    </nav>
    <div class="qb-help" id="qb-help"></div>
    <div class="cmd-body">
      <div class="cmd-panes">
        <div class="cmd-panewrap" id="pane-L" data-i="0"></div>
        <div class="cmd-split" id="cmd-split" title="Ziehen zum Verschieben · Doppelklick = 50/50"></div>
        <div class="cmd-panewrap" id="pane-R" data-i="1"></div>
      </div>
      <div class="cmd-fkeys" id="cmd-fkeys">
        <button class="fkey" data-fk="view"><b>F3</b> Ansehen</button>
        <button class="fkey" data-fk="edit"><b>F4</b> Editieren</button>
        <button class="fkey" data-fk="copy"><b>F5</b> Kopieren</button>
        <button class="fkey" data-fk="move"><b>F6</b> Verschieben</button>
        <button class="fkey" data-fk="mkdir"><b>F7</b> Ordner</button>
        <button class="fkey" data-fk="del"><b>F8</b> Löschen</button>
        <span class="fkey-hint">Tab wechselt Seite · Rechtsklick = Orkos Tools · Strg+C/X/V</span>
      </div>
    </div>`;
  el.classList.add('open');
  // F-Tasten-Leiste unten klickbar (Norton-Stil): wirken auf aktiven Pane/Auswahl
  el.querySelectorAll('.fkey[data-fk]').forEach(b=>b.onclick=()=>{
    const i=CMD.active, t=tab(i), e=(t.cur!=null)?t.entries[t.cur]:null; const fk=b.dataset.fk;
    if(fk==='mkdir') return cmdMkdir(i);
    if(fk==='copy') return cmdTransferSel(i,true);
    if(fk==='move') return cmdTransferSel(i,false);
    if(fk==='del') return cmdDeleteSel(i);
    if(!e) return toast('ℹ️','Keine Auswahl','erst eine Datei wählen',null,null,true);
    if(fk==='view') return cmdOpenEntry(i,e);
    if(fk==='edit'){ if(e && !e.dir) cmdView(i, e, 'edit'); }
  });
  const av=$('#cmd-orko'); if(av){ av.src=`${ROOT}/static/img/orko_avatar.png`; av.onerror=()=>{av.onerror=null; av.src=`${ROOT}/static/img/orko_hero.png`;}; }
  const avw=$('.qb-orko-wrap'); if(avw){ avw.title='Orko fragen'; avw.onclick=()=>orkoAsk(); }
  $('#act-txt2img').onclick=()=>{ const t=TOOLS.find(x=>x.id==='flux_txt2img'); if(t){ window.cmdOutTarget={root:tab(CMD.active).root, path:tab(CMD.active).path}; openTool(t);} };
  $('#act-agy').onclick=()=>{ const t=TOOLS.find(x=>x.id==='agy_image'); if(t){ window.cmdOutTarget={root:tab(CMD.active).root, path:tab(CMD.active).path}; openTool(t);} };
  $('#act-upload').onclick=()=>{ const t=tab(CMD.active); uploadOpen(t.root, t.path); };   // SSOT-Upload
  $('#act-queue').onclick=()=>openQueue();
  $('#act-tree').onclick=()=>treeToggle();
  // Quickbar ein-/ausklappen (schmal=Icons, breit=Icon+Label), persistiert — Toggle UNTEN
  const qb=$('#cmd-quickbar');
  if(localStorage.getItem('orkoQb')==='wide') qb.classList.add('wide');
  const setTgl=()=>{ $('#qb-chev').classList.toggle('flip', qb.classList.contains('wide')); };
  $('#qb-toggle').onclick=()=>{ qb.classList.toggle('wide');
    localStorage.setItem('orkoQb', qb.classList.contains('wide')?'wide':'slim'); setTgl(); };
  setTgl();
  // Settings-Dialog (ungefährliche Werte)
  $('#act-agent').onclick=()=>cmdChatPicker(CMD.active);   // KI-Chat im aktiven Pane starten
  $('#act-agent').oncontextmenu=(ev)=>{ ev.preventDefault(); cmdChatOverview(); };   // Rechtsklick = Chat-Übersicht (alle Sessions + Suche)
  const tb=$('#act-tools'); if(tb) tb.onclick=()=>toolGallery();
  $('#act-settings').onclick=()=>openSettings();
  // Orb = Toggle (Klick, oben verdrahtet); Rechtsklick/Status-Label → Modul-Detail-Toast
  const showMods=()=>{
    const mods=[['Bild-Engine',_health.comfyui==='up'],['LLM',!!_health.orkoprox],['agy',!!_health.agy]];
    const down=mods.filter(m=>!m[1]).length;
    toast(down===0?'🟢':down===1?'🟡':'🔴','Module', mods.map(m=>`${m[1]?'🟢':'🔴'} ${m[0]}`).join('  ·  '), null,null,down>0);
  };
  const st=$('#qb-status'); if(st) st.onclick=showMods;   // separater Status-Button
  // Hilfe-Popup: Hover auf Quickbar-Button zeigt was es macht
  const help=$('#qb-help');
  qb.querySelectorAll('.qb-btn[data-help]').forEach(b=>{
    b.onmouseenter=()=>{ help.textContent=b.dataset.help; const r=b.getBoundingClientRect();
      help.style.top=r.top+'px'; help.style.left=(r.right+8)+'px'; help.classList.add('show'); };
    b.onmouseleave=()=>help.classList.remove('show');
  });
  cmdApplyHash();                       // Deeplink: #root=X&path=Y öffnet linken Pane dort
  cmdRender(0); cmdRender(1); cmdHealth();
  if(TREE.open) $('#act-tree').classList.add('on');
  document.addEventListener('keydown', cmdKeys);
}
let _health={};
async function cmdHealth(){
  try{ _health=await (await fetch(`${ROOT}/api/health`)).json(); }catch(e){ _health={}; }
  const mods=[
    ['Bild-Engine', _health.comfyui==='up', 'lokales FLUX (ComfyUI)'],
    ['LLM', !!_health.orkoprox, 'LLM-Endpoint (via .env)'],
    ['agy', !!_health.agy, 'Cloud-Premium-Bild'],
  ];
  const down=mods.filter(m=>!m[1]).length;
  const dot=$('#qb-dot'), lbl=$('#qb-status-l'), btn=$('#qb-status');
  if(dot){ dot.className='qb-dia '+(down===0?'st-ok':down===1?'st-warn':'st-err'); }
  if(lbl){ lbl.textContent = down===0?'Alle Module':down+' offline'; }
  if(btn){ btn.dataset.help = mods.map(m=>`${m[1]?'🟢':'🔴'} ${m[0]} — ${m[2]}`).join('\n'); }
  setTimeout(cmdHealth, 15000);
}
function cmdClose(){ const el=$('#commander'); if(el) el.classList.remove('open'); document.removeEventListener('keydown', cmdKeys); }

// Sortiert t.entries IN PLACE = einzige SSOT (Anzeige, cur, sel teilen den Index-Raum)
function cmdSortEntries(t){
  const s=cmdSort(t);
  t.entries.sort((a,b)=>{
    if(a.up!==b.up) return a.up?-1:1;             // ".." IMMER ganz oben (sortier-unabhängig)
    if(a.dir!==b.dir) return a.dir?-1:1;          // dann Ordner vor Dateien
    let r;
    if(s.by==='size') r=(a.size||0)-(b.size||0);
    else if(s.by==='mtime') r=(a.mtime||0)-(b.mtime||0);
    else r=a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return s.dir==='desc'?-r:r;
  });
}
// Verzeichnis-Historie pro Pane (Browser-artig: Alt+← zurück, Alt+→ vorwärts)
const HIST=[{stack:[], idx:-1},{stack:[], idx:-1}];
let _navByHist=false;
function histPush(i, root, path){
  if(_navByHist) return;                                  // Zurück/Vorwärts erzeugt keinen neuen Eintrag
  const h=HIST[i]; const cur=h.stack[h.idx];
  if(cur && cur.root===root && cur.path===path) return;   // Duplikat (Reload) ignorieren
  h.stack=h.stack.slice(0, h.idx+1);                      // Vorwärts-Zweig abschneiden
  h.stack.push({root, path}); if(h.stack.length>100) h.stack.shift();
  h.idx=h.stack.length-1;
}
function histGo(i, dir){
  const h=HIST[i]; const ni=h.idx+dir;
  if(ni<0 || ni>=h.stack.length) return;
  h.idx=ni; const e=h.stack[ni]; const t=tab(i);
  _navByHist=true; t.root=e.root; t.path=e.path; cmdLoad(i).finally(()=>{ _navByHist=false; });
}
async function cmdLoad(i, focusName){
  const t=tab(i);
  histPush(i, t.root, t.path);
  pushRecent(t.root, t.path);            // Jump-History fürs Strg+D-Menü (Pane-übergreifend)
  try{ const hid=cmdHidden_(t)?'&hidden=1':'';
    const d=await (await fetch(`${ROOT}/api/fs/list?root=${t.root}&path=${encodeURIComponent(t.path)}${hid}`)).json();
    t.entries=d.entries||[]; t.parent=d.parent;
  }catch(e){ t.entries=[]; }
  cmdSortEntries(t);
  // ".." als ersten navigierbaren Eintrag (Total-Commander-Stil) — Teil des Index-Raums,
  // damit Cursor/Enter es ansteuern. Virtuell (up:true), nur wenn nicht in der Wurzel.
  if(t.path) t.entries.unshift({name:'..', up:true, dir:true, rel:t.parent||'', kind:'up'});
  t.sel=new Set();
  // Deeplink &sel=: beim ersten Laden des aktiven Panes Cursor auf die geteilte Datei.
  if(!focusName && CMD._pendingSel && i===CMD.active){ focusName=CMD._pendingSel; CMD._pendingSel=null; }
  // Cursor: auf focusName (z.B. der Ordner aus dem man hochkam) sonst auf erstes Element
  const fi = focusName ? t.entries.findIndex(e=>e.name===focusName) : -1;
  t.cur = fi>=0 ? fi : 0;
  cmdRender(i); cmdScrollToCur(i);
  cmdUpdateHash();                      // voller Zustand (beide Panes + aktiv + Datei) ist teilbare Adresse
  if(i===CMD.active) cmdSyncTree();     // Baum folgt dem aktiven Pane (Root + Pfad-Highlight)
}
// Baum mit aktivem Pane synchronisieren: bei Root-Wechsel neu rendern, sonst nur Pfad hervorheben
function cmdSyncTree(){
  if(!TREE.open) return;
  const at=tab(CMD.active);
  if(TREE.root!==at.root){ renderTree(); return; }   // anderer Mount → Baum komplett neu
  cmdTreeHighlight(at.path||'');
}
function cmdTreeHighlight(path){
  const body=$('#tree-body'); if(!body) return;
  body.querySelectorAll('.tree-row.cur').forEach(r=>r.classList.remove('cur'));
  if(!path) return;
  const row=[...body.querySelectorAll('.tree-row')].find(r=>r.dataset.rel===path);
  if(row){ row.classList.add('cur'); row.scrollIntoView({block:'nearest'}); }
}
function cmdResort(){ CMD.panes.forEach((p,i)=>{ p.tabs.forEach(cmdSortEntries); }); cmdRender(0); cmdRender(1); }

// (renderFavs entfernt — Favoriten leben vollständig in der Sidebar via renderTree, Audit 2026-06-24)

// Affordance-Hint: hat dieser Eintrag eine orkommander-Spezial-Aktion? → kleines Token in der Zeile,
// damit der User sieht "hier geht was". Single source für Zeile + (optional) Tooltip. Rein clientseitig.
// Bereichs-Auswahl (Shift): markiert alle Einträge vom Anker bis idx (inkl., ohne ".."). DRY für Klick+Tastatur.
function _rangeSel(t, anchor, idx){
  const a=Math.min(anchor, idx), b=Math.max(anchor, idx);
  t.sel=new Set();
  for(let n=a; n<=b; n++){ const e=t.entries[n]; if(e && !e.up) t.sel.add(n); }
}
// Dateitypen mit Vorschau-Rendering (PDF/Video) — nur wenn Setting CMD.previews aktiv
function _canPreview(e){
  if(e.dir||e.up) return false;
  return /\.(pdf|mp4|mkv|mov|avi|webm|m4v)$/i.test(e.name||'');
}
// Vorschauen an/aus (default AUS — I/O-schonend). Persistiert in localStorage.
function cmdTogglePreviews(){
  CMD.previews=!CMD.previews;
  localStorage.setItem('orkoPreviews', CMD.previews?'1':'0');
  toast('🖼️', 'Datei-Vorschauen '+(CMD.previews?'AN':'AUS'), CMD.previews?'PDF/Video als Thumbnail':'nur Icons', null,null,false);
  cmdRender(0); cmdRender(1);
}
function _specialHint(e){
  if(e.up) return null;
  const n=(e.name||'').toLowerCase();
  if(e.dir){
    if(n==='.git') return {t:'⎇', tip:'Git-Repository — Rechtsklick: Git-Status'};
    return null;   // normale Ordner: kein Token (Steckbrief/Tools gelten generisch, kein Hint nötig)
  }
  // Dateitypen, für die orkommander spezielle Aktionen kennt
  if(/\.(zip|rar|7z|tar|gz|bz2|xz|tgz|tbz)$/.test(n)) return {t:'📦', tip:'Archiv — Rechtsklick: hier entpacken'};
  if(/\.he?ic$/.test(n)) return {t:'📱', tip:'HEIC — Rechtsklick: → JPG'};
  if(/\.svg$/.test(n)) return {t:'🖌', tip:'SVG — Rechtsklick: → PNG'};
  if(/\.json$/.test(n)) return {t:'{}', tip:'JSON — Rechtsklick: formatieren/prüfen'};
  if(/\.gif$/.test(n)) return {t:'🎞', tip:'GIF — Rechtsklick: optimieren'};
  if(/\.(py|js|ts|sh|c|cpp|java|go|rs|rb|php|css|sql|yaml|yml)$/.test(n)) return {t:'‹›', tip:'Code — Rechtsklick: Syntax-HTML / Hex'};
  if(/\.pdf$/.test(n)) return {t:'¶', tip:'PDF — Rechtsklick: OCR, Text, komprimieren …'};
  if(e.kind==='image') return {t:'✦', tip:'Bild — Rechtsklick: KI-Edit, WebP, Metadaten …'};
  if(e.kind==='video'||e.kind==='audio') return {t:'♪', tip:'Medien — Rechtsklick: transkribieren, umwandeln …'};
  if(/\.(md|docx|html|odt|rst|epub)$/.test(n)) return {t:'⇄', tip:'Dokument — Rechtsklick: umwandeln'};
  return null;
}
// Tab-Leiste verdrahten (DRY für alle Pane-Typen) — typ-bewusst: files lädt, editor/chat rendern nur.
function cmdWireTabs(box, i, p){
  // WICHTIG (TC-Verhalten): Tab-Aktionen auf mousedown, NICHT click — die Pane-Box hat einen
  // mousedown-Handler, der bei Klick in ein INAKTIVES Pane sofort cmdRender() (innerHTML-Neuaufbau)
  // auslöst. Liegt die Tab-Aktion auf 'click', wird das angeklickte Element zwischen mousedown und
  // click neu gebaut -> der Klick verpufft und man müsste zweimal klicken (Fokus, dann Aktion).
  // Auf mousedown + stopPropagation feuert die Aktion VOR dem Pane-Re-Render -> EIN Klick genügt.
  const activate=()=>{ if(CMD.active!==i){ CMD.active=i; } };
  box.querySelectorAll('.cmd-tab').forEach(tb=>{
    if(tb.dataset.newtab){ tb.onmousedown=(ev)=>{ ev.preventDefault(); ev.stopPropagation(); cmdNewTab(i); }; return; }
    tb.onmousedown=(ev)=>{
      ev.preventDefault(); ev.stopPropagation(); activate();
      // Mittelklick (Maus-Power-User, Browser-Konvention) = diesen Tab schließen.
      if(ev.button===1){ cmdCloseTab(i, +tb.dataset.t); cmdRender(1-i); return; }
      if(ev.button!==0) return;
      if(ev.target.dataset.ct!=null){ cmdCloseTab(i, +ev.target.dataset.ct); cmdRender(1-i); return; }
      p.at=+tb.dataset.t; cmdActivateTab(i); cmdRender(1-i);
    };
    tb.onauxclick=(ev)=>{ if(ev.button===1){ ev.preventDefault(); } };   // Mittelklick-Autoscroll unterdrücken
  });
  // Doppelklick auf freien Platz der Tab-Leiste = neuer Tab (Browser-/Editor-Konvention).
  // files-Pane = .cmd-tabs, andere Pane-Typen = .cmd-tabbar.
  const bar=box.querySelector('.cmd-tabs, .cmd-tabbar');
  if(bar){ bar.ondblclick=(ev)=>{ if(ev.target===bar){ ev.preventDefault(); cmdNewTab(i); } }; }
}
function cmdActivateTab(i){ const t=tab(i);
  if(!t.type || t.type==='files') cmdLoad(i); else cmdRender(i);   // editor/chat: kein Laden
}
// Freier Speicher in die Statuszeile (async, leise — Provider/Fehler = nichts anzeigen)
const _diskCache={};
async function cmdDiskFree(i, t){
  if(!t || (t.type && t.type!=='files') || (t.root||'').startsWith('prov_')) return;   // undefined=files
  const el=$(`#cs-disk-${i}`); if(!el) return;
  const key=t.root+':'+t.path;
  const show=(d)=>{ if(!d || d.free==null) return; el.textContent=`💾 ${fmtSize(d.free)} frei`;
    el.classList.toggle('low', d.pct>=90); };
  if(_diskCache[key]){ show(_diskCache[key]); return; }   // Cache: kein Flackern bei Re-Render
  try{ const d=await (await fetch(`${ROOT}/api/fs/diskfree?root=${t.root}&path=${encodeURIComponent(t.path||'')}`)).json();
    _diskCache[key]=d;
    const cur=tab(i);   // Pane zeigt noch denselben Pfad? (Objekt-Identität ist nach Re-Render unzuverlässig)
    if(cur && (!cur.type || cur.type==='files') && (cur.root+':'+cur.path)===key) show(d);
    setTimeout(()=>delete _diskCache[key], 15000);   // 15s frisch genug
  }catch(e){}
}
// 💾 Speicher-Panel: alle Laufwerke + RAM (Cockpit-Übersicht)
async function cmdSystemPanel(){
  document.querySelector('#sys-panel')?.remove();
  const m=document.createElement('div'); m.id='sys-panel'; m.className='orko-ask';
  m.innerHTML=`<div class="oa-box" style="width:min(540px,94vw)">
    <div class="oa-h"><span>💾 System &amp; Speicher</span></div>
    <div id="sys-body" style="padding:6px 2px"><div class="casting"><div class="ring"></div>lädt…</div></div>
    <div class="oa-bar"><button class="oa-x" id="sys-x">Schließen</button></div></div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); }; $('#sys-x').onclick=()=>m.remove();
  try{
    const d=await (await fetch(`${ROOT}/api/system`)).json();
    const bar=(pct)=>{ const p=parseInt(pct)||0; const col=p>=90?'var(--ember)':p>=75?'var(--gold)':'var(--cyan)';
      return `<div class="sys-bar"><div class="sys-fill" style="width:${p}%;background:${col}"></div></div>`; };
    const disks=(d.disks||[]).map(dk=>`<div class="sys-row">
      <span class="sys-mt">${esc(dk.mount)}</span>
      <span class="sys-info">${fmtSize(dk.avail)} frei / ${fmtSize(dk.size)} · ${esc(dk.pct)}</span>
      ${bar(dk.pct)}</div>`).join('');
    const r=d.ram||{};
    const ramRow=r.total?`<div class="sys-row"><span class="sys-mt">RAM</span>
      <span class="sys-info">${fmtSize(r.avail)} frei / ${fmtSize(r.total)} · ${r.pct}%</span>${bar(r.pct+'%')}</div>`:'';
    $('#sys-body').innerHTML=`<div class="sys-sec">Laufwerke</div>${disks}
      <div class="sys-sec">Arbeitsspeicher</div>${ramRow}
      ${d.uptime?`<div class="sys-up">⏱ ${esc(d.uptime)}</div>`:''}`;
  }catch(e){ $('#sys-body').innerHTML=`<div class="errbox">nicht ladbar: ${esc(''+e)}</div>`; }
}
// Markdown als editor-Tab IM Pane öffnen (Default statt Modal). focus=true → diesen Pane aktiv.
async function cmdOpenEditorTab(i, root, path){
  const p=CMD.panes[i];
  const ex=p.tabs.findIndex(tb=>tb.type==='editor' && tb.root===root && tb.path===path);
  if(ex>=0){ p.at=ex; cmdRender(i); return; }                     // schon offen → aktivieren
  p.tabs.push({type:'editor', root, path, dirty:false, _mde:null}); p.at=p.tabs.length-1;
  cmdRender(i);
}
// Pane-Render: Markdown-Editor (Split Edit|Vorschau), Speichern/Vollbild/Diktieren.
async function cmdRenderEditor(i, box, tabbar){
  const p=CMD.panes[i], t=tab(i);
  box.className='cmd-panewrap'+(i===CMD.active?' active':'')+' pane-editor';
  box.innerHTML=`<div class="cmd-tabs">${tabbar}</div>
    <div class="pe-bar">
      <span class="pe-title">📝 ${esc(t.path.split('/').pop()||'Editor')}<span class="pe-dirty" id="pe-dirty-${i}"></span></span>
      <span class="pe-sp"></span>
      <button class="pe-btn" data-pe="voice-${i}" title="Diktieren">🎙</button>
      <button class="pe-btn" data-pe="full-${i}" title="Vollbild (F11)">⛶</button>
      <button class="pe-btn pe-save" data-pe="save-${i}" title="Speichern (Strg+S)">💾 Speichern</button>
    </div>
    <div class="pe-body"><div class="pe-edit"><textarea id="pe-ta-${i}"></textarea></div>
      <div class="pe-prev markdown" id="pe-prev-${i}"></div></div>`;
  cmdWireTabs(box, i, p);
  box.onmousedown=()=>{ if(CMD.active!==i){ CMD.active=i; cmdRender(0); cmdRender(1); } };
  // Inhalt laden
  let content='';
  try{ content=await (await fetch(`${ROOT}/api/fs/text?root=${t.root}&path=${encodeURIComponent(t.path)}`)).json().then(d=>d.text||d.content||''); }
  catch(e){ content='(konnte nicht laden: '+e+')'; }
  const ta=$(`#pe-ta-${i}`); if(!ta) return; ta.value=content;
  const prev=$(`#pe-prev-${i}`);
  const sync=()=>{ prev.innerHTML = window.marked? marked.parse(t._mde?t._mde.value():ta.value) : esc(ta.value); };
  if(window.EasyMDE){
    t._mde=new EasyMDE({element:ta, spellChecker:false, status:false, autoDownloadFontAwesome:false,
      toolbar:["heading","bold","italic","|","quote","unordered-list","ordered-list","|","link","code","|","preview"],
      shortcuts:{toggleSideBySide:null,togglePreview:null,toggleFullScreen:null}, minHeight:"100%"});
    const cm=t._mde.codemirror;
    cm.on('change', ()=>{ t.dirty=true; $(`#pe-dirty-${i}`)?.classList.add('on'); sync(); });
    cm.setOption('extraKeys',{'Cmd-S':()=>cmdEditorSave(i),'Ctrl-S':()=>cmdEditorSave(i)});
    sync();
  } else { ta.oninput=()=>{ t.dirty=true; sync(); }; sync(); }
  // Bar-Buttons
  box.querySelectorAll('.pe-btn[data-pe]').forEach(b=>b.onclick=()=>{
    const act=b.dataset.pe.split('-')[0];
    if(act==='save') cmdEditorSave(i);
    else if(act==='full'){ cmdFullscreen(i); }   // Pane maximieren (Toggle), kein Modal
    else if(act==='voice'){ voiceToggle(b, {
      getCtx:()=>({root:t.root, path:t.path, selection:t._mde?t._mde.codemirror.getSelection():''}),
      insert:(txt)=>{ if(t._mde){ t._mde.codemirror.replaceSelection(txt); t.dirty=true; sync(); } } }); }
  });
}
async function cmdEditorSave(i){ const t=tab(i); const val=t._mde?t._mde.value():$(`#pe-ta-${i}`)?.value;
  try{ const fd=new FormData(); fd.append('root',t.root); fd.append('path',t.path); fd.append('content',val);
    await fetch(`${ROOT}/api/fs/save`,{method:'POST',body:fd});
    t.dirty=false; $(`#pe-dirty-${i}`)?.classList.remove('on');
    toast('💾','Gespeichert', t.path.split('/').pop(), null,null,false);
  }catch(e){ toast('⚠️','Speichern fehlgeschlagen', ''+e, null,null,true); }
}
// Chat starten → chat-Tab im aktiven Pane (KI-Agent im Ordner-cwd, mitlesen/eingreifen)
// Globale Chat-Übersicht: alle Sessions (laufend + vergangen, alle Ordner) + Suche → öffnen/resume.
async function cmdChatOverview(){
  document.querySelector('#chat-ov')?.remove();
  const m=document.createElement('div'); m.id='chat-ov'; m.className='cmd-pal-ov';
  m.innerHTML=`<div class="cp-box" style="width:min(640px,94vw);max-height:80vh;display:flex;flex-direction:column">
    <div class="fm-head" style="padding:12px"><b style="color:var(--cyan);font-size:14px">💬 KI-Chats — Übersicht</b>
      <input id="cov-q" placeholder="Verläufe durchsuchen…" autocomplete="off" style="margin-top:8px;width:100%;box-sizing:border-box;background:#06100f;border:1px solid var(--bd);border-radius:6px;color:var(--parch);font-family:'JetBrains Mono',monospace;padding:9px 11px;outline:none"></div>
    <div class="fm-list" id="cov-list" style="flex:1;overflow-y:auto"><div class="casting"><div class="ring"></div>lädt…</div></div>
    <div class="fm-actions"><div class="fm-row" data-cancel="1"><span class="fm-ic">✕</span><span class="fm-nm">Schließen</span></div></div></div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  m.querySelector('[data-cancel]').onclick=()=>m.remove();
  // Tastatur-Navigation ueber die aktuell sichtbaren .fm-row[data-open]-Zeilen — Pattern
  // aus cmdFavMenu (navRows/mark), hier schlank weil keine Layer/Gruppen: cur-Index +
  // mark() haelt EIN .on, ArrowUp/Down wandert, Enter/Klick triggern denselben Pfad.
  let cur=0;
  const rows=()=>[...m.querySelectorAll('.fm-row[data-open]')];
  const mark=()=>{ const rs=rows(); cur=Math.max(0,Math.min(cur, rs.length-1));
    m.querySelectorAll('.on').forEach(r=>r.classList.remove('on'));
    rs[cur]?.classList.add('on'); rs[cur]?.scrollIntoView({block:'nearest'}); };
  const render=(sessions)=>{
    const L=$('#cov-list'); if(!L) return;
    L.innerHTML=sessions.length? sessions.map(s=>{
      const live=s.status==='running';
      return `<div class="fm-row" data-open="${esc(s.id)}" data-root="${esc(s.root||'')}" data-path="${esc(s.path||'')}">
        <span class="fm-ic">${live?'🟢':'💬'}</span>
        <span class="fm-nm">${esc(s.title||s.agent||s.id)}</span>
        <span class="fm-sub">${esc(s.agent||'')} · ${live?'aktiv':'beendet'}</span></div>`;
    }).join('') : '<div class="fm-empty">— noch keine Chats —</div>';
    L.querySelectorAll('.fm-row[data-open]').forEach(r=>r.onclick=()=>{
      m.remove();
      const cid=r.dataset.open, p=CMD.panes[CMD.active];
      const ex=p.tabs.findIndex(tb=>tb.type==='chat' && tb.cid===cid);
      if(ex>=0){ p.at=ex; cmdRender(CMD.active); return; }
      // beendete Session als chat-Tab öffnen (Verlauf nachlesen; Resume-Button im View)
      p.tabs.push({type:'chat', cid, agent:r.dataset.ag||'', title:r.querySelector('.fm-nm').textContent, _seen:0});
      p.at=p.tabs.length-1; cmdRender(CMD.active);
    });
    cur=0; mark();
  };
  $('#cov-q').onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='ArrowDown'){ ev.preventDefault(); cur=Math.min(cur+1, rows().length-1); mark(); }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); cur=Math.max(cur-1, 0); mark(); }
    else if(ev.key==='Enter'){ ev.preventDefault(); rows()[cur]?.click(); }
  };
  try{ const d=await (await fetch(`${ROOT}/api/chat/sessions/all`)).json(); render(d.sessions||[]);
    let allS=d.sessions||[];
    $('#cov-q').oninput=async(ev)=>{ const q=ev.target.value.trim();
      if(q.length<2){ render(allS); return; }
      try{ const r=await (await fetch(`${ROOT}/api/chat/search?q=${encodeURIComponent(q)}`)).json();
        const L=$('#cov-list'); L.innerHTML=(r.hits||[]).map(h=>`<div class="fm-row" data-open="${esc(h.id)}">
          <span class="fm-ic">🔎</span><span class="fm-nm">${esc(h.title||h.id)}</span>
          <span class="fm-sub">…${esc(h.snippet||'')}…</span></div>`).join('')||'<div class="fm-empty">— keine Treffer —</div>';
        L.querySelectorAll('.fm-row[data-open]').forEach(rr=>rr.onclick=()=>{ m.remove();
          const p=CMD.panes[CMD.active]; p.tabs.push({type:'chat',cid:rr.dataset.open,title:rr.querySelector('.fm-nm').textContent,_seen:0}); p.at=p.tabs.length-1; cmdRender(CMD.active); });
        cur=0; mark();
      }catch(e){}
    };
  }catch(e){ $('#cov-list').innerHTML=`<div class="errbox">nicht ladbar: ${esc(''+e)}</div>`; }
}
// Chat-Picker: Agent wählen → Chat-Tab im aktiven Pane starten (im aktuellen Ordner-cwd)
async function cmdChatPicker(i){
  const t=tab(i);
  const ctxRoot = t.type==='files'?t.root:'orko_data';
  const ctxPath = t.type==='files'?t.path:'';
  let reg; try{ reg=await (await fetch(`${ROOT}/api/agents`)).json(); }catch(e){ toast('⚠️','Agenten nicht ladbar',''+e,null,null,true); return; }
  const agents=(reg.agents||reg||[]);
  // tmux-Gate prüfen via chat/sessions (enabled-Flag)
  let enabled=true; try{ enabled=(await (await fetch(`${ROOT}/api/chat/sessions?root=${ctxRoot}&path=`)).json()).enabled!==false; }catch(e){}
  if(!enabled){ toast('🔒','Chats deaktiviert','ENABLE_TMUX_SPAWN=true in .env setzen (RCE-Pfad, nur vertrautes Netz).',null,null,true); return; }
  document.querySelector('#chat-pick')?.remove();
  const m=document.createElement('div'); m.id='chat-pick'; m.className='cmd-pal-ov'; m.tabIndex=-1;
  m.innerHTML=`<div class="cp-box fm-box">
    <div class="fm-head" style="padding:12px 12px 4px"><b style="color:var(--cyan);font-size:13px">💬 KI-Chat starten</b>
      <div style="font-size:11px;color:var(--ash);margin-top:3px">im Ordner: ${esc(ctxRoot)}/${esc(ctxPath||'')}</div></div>
    <div class="fm-list">${agents.map(a=>`<div class="fm-row" data-ag="${esc(a.id)}"><span class="fm-ic">🤖</span><span class="fm-nm">${esc(a.label||a.id)}</span></div>`).join('')}</div>
    <div class="fm-actions"><div class="fm-row" data-cancel="1"><span class="fm-ic">✕</span><span class="fm-nm">Abbrechen</span></div></div>
  </div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  m.querySelectorAll('.fm-row').forEach(r=>r.onclick=()=>{
    if(r.dataset.cancel){ m.remove(); return; }
    m.remove(); cmdChatStart(i, ctxRoot, ctxPath, r.dataset.ag);
  });
  // Kein Suchfeld hier → Dialog selbst fokussierbar, traegt die Pfeiltasten-Navigation
  // (kein input.focus() wie in cmdFavMenu/cmdChatOverview vorhanden, sonst identisches Pattern).
  let cur=0;
  const rows=()=>[...m.querySelectorAll('.fm-row[data-ag]')];
  const mark=()=>{ const rs=rows(); cur=Math.max(0,Math.min(cur, rs.length-1));
    m.querySelectorAll('.on').forEach(r=>r.classList.remove('on'));
    rs[cur]?.classList.add('on'); rs[cur]?.scrollIntoView({block:'nearest'}); };
  mark();
  m.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='ArrowDown'){ ev.preventDefault(); cur=Math.min(cur+1, rows().length-1); mark(); }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); cur=Math.max(cur-1, 0); mark(); }
    else if(ev.key==='Enter'){ ev.preventDefault(); rows()[cur]?.click(); }
  };
  m.focus();
}
async function cmdChatStart(i, root, path, agentId){
  try{
    const fd=new FormData(); fd.append('root',root); fd.append('path',path||''); fd.append('agent_id',agentId);
    const r=await fetch(`${ROOT}/api/chat/start`,{method:'POST',body:fd});
    if(!r.ok) throw new Error((await r.json()).detail||r.status);
    const d=await r.json();
    const p=CMD.panes[i];
    p.tabs.push({type:'chat', cid:d.id, agent:agentId, title:d.title, _seen:0, _ws:null});
    p.at=p.tabs.length-1; cmdRender(i);
  }catch(e){ toast('⚠️','Chat-Start fehlgeschlagen', ''+e, null,null,true); }
}
function cmdRenderChat(i, box, tabbar){
  const p=CMD.panes[i], t=tab(i);
  box.className='cmd-panewrap'+(i===CMD.active?' active':'')+' pane-chat';
  box.innerHTML=`<div class="cmd-tabs">${tabbar}</div>
    <div class="pc-bar">
      <span class="pc-title">💬 ${esc(t.title||t.agent||'Chat')}<span class="pc-status" id="pc-st-${i}">…</span></span>
      <span class="pe-sp"></span>
      <button class="pe-btn" data-pcact="term-${i}" title="Live-Terminal (direkt eingreifen)">🖥</button>
      <button class="pe-btn" data-pcact="md-${i}" title="Auswahl → Markdown-Datei">↧ .md</button>
      <button class="pe-btn" data-pcact="stop-${i}" title="Session beenden">⏹</button>
    </div>
    <div class="pc-log" id="pc-log-${i}"><div class="casting"><div class="ring"></div>lädt…</div></div>
    <div class="pc-input"><textarea id="pc-in-${i}" placeholder="Nachricht an ${esc(t.agent||'Orko')}…  ·  Enter sendet, Shift+Enter = Zeile" rows="1"></textarea>
      <button class="pc-send" id="pc-send-${i}" title="Senden">▸</button></div>`;
  cmdWireTabs(box, i, p);
  box.onmousedown=()=>{ if(CMD.active!==i){ CMD.active=i; cmdRender(0); cmdRender(1); } };
  const inp=$(`#pc-in-${i}`);
  const send=async()=>{ const v=inp.value.trim(); if(!v) return; inp.value='';
    try{ const fd=new FormData(); fd.append('text',v);
      await fetch(`${ROOT}/api/chat/${t.cid}/send`,{method:'POST',body:fd}); cmdChatPoll(i,true);
    }catch(e){ toast('⚠️','Senden fehlgeschlagen',''+e,null,null,true); } };
  $(`#pc-send-${i}`).onclick=send;
  inp.onkeydown=(ev)=>{ ev.stopPropagation(); if(ev.key==='Enter'&&!ev.shiftKey){ ev.preventDefault(); send(); } };
  attachVoiceToField(inp, ()=>({root:'', path:''}));   // Diktieren im Chat (bislang nur Upload-Notiz hatte das)
  box.querySelectorAll('.pe-btn[data-pcact]').forEach(b=>b.onclick=()=>{
    const act=b.dataset.pcact.split('-')[0];
    if(act==='stop'){ fetch(`${ROOT}/api/chat/${t.cid}/stop`,{method:'POST'}).then(()=>cmdChatPoll(i)); }
    else if(act==='term'){ if(typeof missionTerminal==='function') missionTerminal(t.cid, 'orkc_'+t.cid); else window.open(`${ROOT}/#term=${t.cid}`,'_blank'); }
    else if(act==='md'){ const sel=window.getSelection().toString().trim() || $(`#pc-log-${i}`).innerText;
      const fd=new FormData(); fd.append('content',sel); fd.append('name','chat_notiz');
      fetch(`${ROOT}/api/chat/${t.cid}/to-md`,{method:'POST',body:fd}).then(r=>r.json()).then(d=>toast('↧','Als Markdown gespeichert',d.file||'',null,null,false)); }
  });
  cmdChatPoll(i, true);
}
let _chatPollTimer=null;
async function cmdChatPoll(i, immediate){
  const t=tab(i); if(!t || t.type!=='chat') return;
  try{
    const d=await (await fetch(`${ROOT}/api/chat/${t.cid}`)).json();
    const log=$(`#pc-log-${i}`); if(!log) return;
    log.innerHTML=(d.turns||[]).map(tn=>{
      if(tn.role==='event') return `<div class="pc-ev">— ${esc(tn.kind||'')} —</div>`;
      const cls=tn.role==='user'?'pc-msg user':'pc-msg agent';
      const body=window.marked?marked.parse(tn.text||''):esc(tn.text||'');
      return `<div class="${cls}">${body}</div>`;
    }).join('') || '<div class="pc-ev">— noch keine Nachrichten —</div>';
    log.scrollTop=log.scrollHeight;
    const st=$(`#pc-st-${i}`); if(st){ st.textContent=d.status==='running'?'● aktiv':'○ '+d.status;
      st.className='pc-status '+(d.status==='running'?'on':''); }
    // weiter pollen solange dieser chat-Tab aktiv + running
    clearTimeout(_chatPollTimer);
    if(tab(i)===t && d.status==='running') _chatPollTimer=setTimeout(()=>cmdChatPoll(i), 2200);
  }catch(e){ const log=$(`#pc-log-${i}`); if(log) log.innerHTML=`<div class="errbox">Chat nicht ladbar: ${esc(''+e)}</div>`; }
}
// N1: Stack der zuletzt geschlossenen Datei-Tabs (Strg+Shift+T stellt wieder her).
const _closedTabs=[];
function _pushClosed(i, t){ if(!t || (t.type && t.type!=='files')) return;   // nur Datei-Tabs sinnvoll wiederherzustellen
  _closedTabs.push({pane:i, root:t.root, path:t.path}); if(_closedTabs.length>10) _closedTabs.shift(); }
// Neuer Tab im Pane i (Datei-Tab, übernimmt Root/Pfad des aktuellen). Strg+Enter / +-Knopf / Doppelklick.
function cmdNewTab(i){
  if(CMD.active!==i) CMD.active=i;
  const p=CMD.panes[i], cur=tab(i);
  p.tabs.push({type:'files', root:cur.root||'orko_data', path:cur.type==='files'?cur.path:'', sel:new Set(), cur:0, entries:[], parent:''});
  p.at=p.tabs.length-1; cmdLoad(i); cmdRender(1-i);
}
// Tab-Wechsel innerhalb des aktiven Pane (Alt+. / Alt+,). Umlaufend.
function cmdCycleTab(i, delta){
  const p=CMD.panes[i]; if(p.tabs.length<2) return;
  p.at=(p.at+delta+p.tabs.length)%p.tabs.length;
  cmdActivateTab(i); cmdRender(i);
}
// Läuft die App als installierte PWA (display:standalone)? Nur dann reicht der Browser
// Strg+W/Strg+T an die App durch — im normalen Tab fängt sie der Browser ab (geschützt).
function cmdIsStandalone(){
  try{ return window.matchMedia('(display-mode: standalone)').matches
    || window.matchMedia('(display-mode: window-controls-overlay)').matches
    || navigator.standalone === true; }   // iOS-Safari-Heimbildschirm
  catch(e){ return false; }
}
function cmdCloseTab(i, ti){ const p=CMD.panes[i];
  if(ti==null) ti=p.at;   // ohne Index: aktiven Tab schließen (Tastatur)
  _pushClosed(i, p.tabs[ti]);
  if(p.tabs.length<=1){ p.tabs[0]={type:'files', root:tab(i).root||'orko_data', path:'', sel:new Set(), cur:0, entries:[], parent:''}; cmdLoad(i); return; }
  const closing=p.tabs[ti];
  if(closing && closing.type==='chat' && closing._ws){ try{ closing._ws.close(); }catch(e){} }   // WS sauber schließen
  p.tabs.splice(ti,1); p.at=Math.min(p.at, p.tabs.length-1); cmdActivateTab(i);
}
function cmdReopenTab(){
  const last=_closedTabs.pop();
  if(!last){ toast('ℹ️','Kein geschlossener Tab','Nichts wiederherzustellen',null,null,false); return; }
  const i=CMD.active, p=CMD.panes[i];
  p.tabs.push({type:'files', root:last.root, path:last.path, sel:new Set(), cur:0, entries:[], parent:''});
  p.at=p.tabs.length-1; cmdLoad(i);
}
function cmdRender(i){
  const p=CMD.panes[i], t=tab(i); const box=$('#pane-'+p.id); if(!box) return;
  // Scroll-Position der Liste über den innerHTML-Re-Render hinweg ERHALTEN
  // (sonst springt die Liste bei jedem Klick/Select nach oben).
  const prevList=box.querySelector('.cmd-list'); const prevScroll=prevList?prevList.scrollTop:0;
  const rootSel=CMD.roots.map(([k,l])=>`<option value="${k}" ${k===t.root?'selected':''}>${l}</option>`).join('');
  // Tab-Leiste (Icon + Label über die Pane-Typ-Registry — neue Cockpits ohne cmdRender-Edit)
  const tabIcon=(tb)=> paneSpec(tb).icon;
  const tabLabel=(tb)=> paneSpec(tb).label(tb);
  const tabbar=p.tabs.map((tb,ti)=>`<span class="cmd-tab t-${tb.type||'files'} ${ti===p.at?'on':''}" data-t="${ti}" title="Mittelklick = schließen"><span class="ct-ic">${tabIcon(tb)}</span>${esc(tabLabel(tb))}<i data-ct="${ti}" title="Tab schließen (Alt+W)">×</i></span>`).join('')
    +`<span class="cmd-tab add" data-newtab="1" title="Neuer Tab (Strg+Enter · Doppelklick)">+</span>`;
  // ── Polymorphe Panes: Typen mit eigenem Render-Pfad (editor/chat/…) über die Registry ──
  const spec=paneSpec(t);
  if(spec.render){ return spec.render(i, box, tabbar); }
  // t.entries IST bereits sortiert (cmdSortEntries beim Laden) -> direkt iterieren,
  // Index stimmt mit cur/sel ueberein (kein Huepfen bei Tastatur-Navigation).
  const s = cmdSort(t);
  const arrow=(col)=> s.by===col ? (s.dir==='desc'?' ▼':' ▲') : '';
  const fq=(t.filter||'').toLowerCase();   // Quick-Filter (non-destruktiv: data-idx bleibt 1:1)
  const rows = t.entries.map((e,idx)=>{
    const hide = fq && !e.up && !(e.name||'').toLowerCase().includes(fq) ? ' style="display:none"' : '';
    const clip = (CMD.clip && CMD.clip.root===t.root && CMD.clip.items.includes(e.rel)) ? (CMD.clip.mode==='cut'?'clip-cut ':'clip-copy ') : '';
    const cls = (t.sel.has(idx)?'mark ':'')+(t.cur===idx?'cur ':'')+(e.up?'up ':'')+clip;
    if(e.up) return `<div class="cmd-row ${cls}" data-idx="${idx}"${hide}>${fileIcon(e)}<span class="cn">..</span><small class="cdt"></small><small class="csz"></small></div>`;
    const ts = (cmdView_(t)==='galerie')?256:128;   // Galerie = größere Thumbs
    let thumb;
    if(e.kind==='image'){
      thumb=`<img class="ct" src="${ROOT}/api/fs/thumb?root=${t.root}&path=${encodeURIComponent(e.rel)}&s=${ts}" loading="lazy" decoding="async">`;
    } else if(CMD.previews && _canPreview(e)){
      // konfigurierbare PDF/Video-Vorschau (default AUS) — onerror fällt auf das Icon zurück
      thumb=`<img class="ct ct-pv" src="${ROOT}/api/fs/preview?root=${t.root}&path=${encodeURIComponent(e.rel)}&s=${ts}" loading="lazy" decoding="async" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'ci',innerHTML:'${(FICO[e.kind]||FICO.file)}'}))">`;
    } else { thumb=fileIcon(e); }
    const sz = e.dir?'<small class="csz"></small>':`<small class="csz">${fmtSize(e.size)}</small>`;
    const dt = `<small class="cdt">${e.mtime?fmtDate(e.mtime):''}</small>`;
    const h = _specialHint(e);   // Datei mit nutzbarem orkommander-Kontext → Icon hebt sich ab (kein Extra-Token)
    const act = h ? ' has-action' : '';
    const tt = h ? ` title="${esc(h.tip)}"` : '';
    return `<div class="cmd-row ${cls}${act}" data-idx="${idx}"${hide}${tt}>${thumb}<span class="cn">${esc(e.name)}</span>${dt}${sz}</div>`;
  }).join('');
  // Statuszeile: N markiert · Summe — sonst Ordner-Gesamt (Dirs + Dateien + Summe), Total-Commander-Stil
  const selArr=[...t.sel].filter(ix=>t.entries[ix]&&!t.entries[ix].dir);
  const selBytes=selArr.reduce((a,ix)=>a+(t.entries[ix].size||0),0);
  const real=t.entries.filter(e=>!e.up);
  const nDirs=real.filter(e=>e.dir).length, nFiles=real.filter(e=>!e.dir).length;
  const totBytes=real.reduce((a,e)=>a+(e.dir?0:(e.size||0)),0);
  const statusTxt = t.sel.size
    ? `${t.sel.size} markiert · ${fmtSize(selBytes)}`
    : `${nDirs?nDirs+' Ordner · ':''}${nFiles} Datei(en) · ${fmtSize(totBytes)}`;
  box.className='cmd-panewrap'+(i===CMD.active?' active':'');
  box.innerHTML=`
    <div class="cmd-tabs">${tabbar}</div>
    <div class="cmd-head">
      <span class="cmd-grp cmd-hist">
        <button class="hb" data-hist="-1" title="Zurück (Alt+←)"${HIST[i].idx<=0?' disabled':''}>◄</button>
        <button class="hb" data-hist="1" title="Vorwärts (Alt+→)"${HIST[i].idx>=HIST[i].stack.length-1?' disabled':''}>►</button>
        <button class="hb" data-hist="up" title="Eine Ebene hoch (Rücktaste)"${!t.path?' disabled':''}>▲</button>
      </span>
      <span class="cmd-head-flex"></span>
      <span class="cmd-grp cmd-views">
        ${['details','liste','kacheln','galerie'].map(v=>`<button class="va ${cmdView_(t)===v?'on':''}" data-view="${v}" title="${ {details:'Details',liste:'Liste',kacheln:'Kacheln',galerie:'Galerie'}[v] }">${ {details:ICO.vDetails,liste:ICO.vList,kacheln:ICO.vTiles,galerie:ICO.vGallery}[v] }</button>`).join('')}
      </span>
      <span class="cmd-grp cmd-quick">
        <button class="qa" data-qa="upload" title="Dateien hochladen (Bulk, große Dateien ok)">${ICO.upload}</button>
        <button class="qa" data-qa="newmd" title="Neue Markdown-Datei">${ICO.newmd}</button>
        <button class="qa" data-qa="mkdir" title="Neuer Ordner">${ICO.mkdir}</button>
        ${CMD.clip?`<button class="qa qa-paste" data-qa="paste" title="Einfügen (${CMD.clip.items.length})">${ICO.paste}</button>`:''}
        <button class="qa" data-qa="link" title="Link zu diesem Ordner kopieren (teilbar im LAN)">${ICO.link}</button>
        <button class="qa" data-qa="reload" title="Neu laden">${ICO.reload}</button>
      </span>
    </div>
    <div class="cmd-crumbs">
      <select class="crumbs-root" onchange="cmdSetRoot(${i}, this.value)">${rootSel}</select>
      <span class="crumbs-sep">/</span>
      <span class="cmd-path" title="/${esc(t.path)}">${cmdBreadcrumb(t)}</span>
    </div>
    ${t.filter!=null?`<div class="cmd-filter"><span class="cf-i">⌕</span><input class="cf-in" value="${esc(t.filter)}" placeholder="Filtern… (Esc schließt)"><span class="cf-x" title="Filter schließen">×</span></div>`:''}
    ${cmdView_(t)==='details'?`<div class="cmd-cols">
      <span class="ccol" data-sort="name">Name${arrow('name')}</span>
      <span class="ccol r" data-sort="mtime">Geändert${arrow('mtime')}</span>
      <span class="ccol r" data-sort="size">Größe${arrow('size')}</span>
    </div>`:''}
    <div class="cmd-list" data-view="${cmdView_(t)}">${rows||_emptyState()}</div>
    <div class="cmd-status"><span class="cs-l">${statusTxt}</span><span class="cs-disk" id="cs-disk-${i}" title="Speicherplatz"></span><span class="cs-r">${esc(t.root)}:/${esc(t.path)}</span></div>`;
  const newList=box.querySelector('.cmd-list'); if(newList && prevScroll) newList.scrollTop=prevScroll;  // Scroll erhalten
  cmdDiskFree(i, t);   // freier Speicher async in die Statuszeile
  // Verzeichnis-Historie-Buttons
  box.querySelectorAll('.cmd-hist .hb').forEach(b=>b.onclick=(ev)=>{ ev.stopPropagation(); CMD.active=i;
    const d=b.dataset.hist; if(d==='up') cmdGoUp(i); else histGo(i, +d); });
  // Breadcrumb: Segment-Sprung + Ellipsis-Dropdown (Zwischenebenen) + Geschwister-Dropdown (▾)
  box.querySelectorAll('.bc-seg[data-bc]').forEach(a=>a.onclick=(ev)=>{ ev.stopPropagation(); cmdGo(i, a.dataset.bc||''); });
  const bcMore=box.querySelector('.bc-ellipsis');
  if(bcMore) bcMore.onclick=(ev)=>{ ev.stopPropagation();
    const its=(cmdBC&&cmdBC.collapsed)||[];
    cmdBcDropdown(i, bcMore, its.map(it=>({label:it.label, path:it.path}))); };
  box.querySelectorAll('.bc-dd-btn').forEach(b=>b.onclick=async(ev)=>{ ev.stopPropagation();
    const parent = b.dataset.bcSib===' ' ? '' : b.dataset.bcSib;   // ' ' = Wurzel-Ebene
    const self = b.dataset.bcSelf||'';
    let dirs=[]; try{ const d=await (await fetch(`${ROOT}/api/fs/list?root=${t.root}&path=${encodeURIComponent(parent)}`)).json();
      dirs=(d.entries||[]).filter(e=>e.dir && !e.up).map(e=>({label:e.name, path:e.rel})); }catch(_){}
    cmdBcDropdown(i, b, dirs, self); });
  box.querySelectorAll('.ccol[data-sort]').forEach(c=>c.onclick=()=>{
    const tt=tab(i);                                  // NUR dieser Pane (nicht beide)
    const by=c.dataset.sort, cur=cmdSort(tt);
    cmdSetSort(tt, by, (cur.by===by && cur.dir==='asc')?'desc':'asc');
    tt.cur=0; tt.sel=new Set();
    cmdSortEntries(tt); cmdRender(i);                 // nur diesen Pane neu sortieren+rendern
  });
  box.dataset.i=i;
  // Drop-Handler EINMALIG verdrahten (box lebt dauerhaft; cmdRender ersetzt nur innerHTML →
  // addEventListener würde sich sonst bei jedem Render stapeln und N-fach feuern). Index via box.dataset.i.
  if(!box.dataset.dragWired){
    box.dataset.dragWired='1';
    box.addEventListener('dragover', (e)=>{
      const ty=e.dataTransfer.types;
      if(ty.includes('Files')||ty.includes('application/x-orko')){ e.preventDefault(); box.classList.add('pane-drag');
        e.dataTransfer.dropEffect=(e.ctrlKey||e.altKey)?'copy':'move'; } });
    box.addEventListener('dragleave', (e)=>{ if(e.target===box) box.classList.remove('pane-drag'); });
    box.addEventListener('drop', (e)=>{ box.classList.remove('pane-drag');
      const bi=+box.dataset.i;
      const orko=e.dataTransfer.getData('application/x-orko');
      if(orko){ e.preventDefault();                       // interner Pane-zu-Pane-Transfer
        try{ const p=JSON.parse(orko); cmdDropTransfer(p, bi, e.ctrlKey||e.altKey); }catch(_){ }
        return; }
      if(!e.dataTransfer.files.length) return; e.preventDefault();
      CMD.active=bi; const t=tab(bi); uploadOpen(t.root, t.path, [...e.dataTransfer.files]); });
  }
  // Quick-Action-Buttons (Norton-Stil über dem Ordner)
  box.querySelectorAll('.qa[data-qa]').forEach(b=>b.onclick=(ev)=>{
    ev.stopPropagation(); CMD.active=i; const qa=b.dataset.qa;
    if(qa==='upload'){ const t=tab(i); uploadOpen(t.root, t.path); }
    else if(qa==='newmd') cmdNewFile(i);
    else if(qa==='mkdir') cmdMkdir(i);
    else if(qa==='paste') cmdPaste(i);
    else if(qa==='link') cmdCopyLink(i);
    else if(qa==='reload') cmdLoad(i);
  });
  // Ansicht umschalten (Details/Liste/Kacheln/Galerie), pro Tab + global persistiert
  box.querySelectorAll('.va[data-view]').forEach(b=>b.onclick=(ev)=>{
    ev.stopPropagation(); CMD.active=i; tab(i).view=b.dataset.view;
    localStorage.setItem('orkoView', b.dataset.view); cmdRender(i);
  });
  // Rechtsklick in den LEERRAUM der Liste = Ordner-Aktionen (neue Datei/Ordner/Einfügen)
  const listEl=box.querySelector('.cmd-list');
  if(listEl) listEl.oncontextmenu=(ev)=>{
    if(ev.target.closest('.cmd-row')) return;   // Datei-Rechtsklick hat Vorrang
    ev.preventDefault(); CMD.active=i; cmdEmptyMenu(ev, i);
  };
  box.onmousedown=()=>{ if(CMD.active!==i){ CMD.active=i; cmdRender(0); cmdRender(1); } };
  cmdWireTabs(box, i, p);
  // Zeilen-Events (".." ist jetzt regulärer entries[0] mit e.up)
  box.querySelectorAll('.cmd-row').forEach(row=>{
    const idx=+row.dataset.idx, e=t.entries[idx];
    row.onclick=(ev)=>{ CMD.active=i; t.cur=idx;
      if(e.up){ t.sel=new Set(); cmdRender(i); return; }     // ".." nie selektieren
      // Klick-wait-Klick-Rename (Finder/Explorer): 2. Klick auf bereits allein-selektierte Zeile
      // mit Pause (>500ms, <1500ms, kein Doppelklick) → Inline-Rename.
      const now=Date.now(), wasSel=(t.sel.size===1 && t.sel.has(idx)), single=!ev.ctrlKey&&!ev.metaKey&&!ev.shiftKey;
      if(single && wasSel && _lastClick.idx===idx && (now-_lastClick.t)>500 && (now-_lastClick.t)<1500){
        _lastClick={idx:-1,t:0};
        _renameTimer=setTimeout(()=>cmdRenameInline(i, idx), 10);   // dblclick-fenster abwarten
        return;
      }
      _lastClick={idx, t:now};
      if(ev.shiftKey){
        // Bereich vom Anker (letzte Einzelauswahl) bis hier — Standard-Dateimanager-Verhalten
        const anchor = (t._anchor!=null && t.entries[t._anchor] && !t.entries[t._anchor].up) ? t._anchor : idx;
        _rangeSel(t, anchor, idx);   // Anker bleibt für weitere Shift-Klicks
      } else if(ev.ctrlKey||ev.metaKey){
        t.sel.has(idx)?t.sel.delete(idx):t.sel.add(idx); t._anchor=idx;   // einzeln toggeln, neuer Anker
      } else {
        t.sel=new Set([idx]); t._anchor=idx;   // nur dieses, Anker setzen
      }
      cmdRender(i); };
    row.ondblclick=()=>{ clearTimeout(_renameTimer); _lastClick={idx:-1,t:0}; CMD.active=i; cmdOpenEntry(i, e); };
    row.oncontextmenu=(ev)=>{ if(e.up) return; ev.preventDefault(); CMD.active=i; if(!t.sel.has(idx)){t.sel=new Set([idx]); t.cur=idx;} cmdRender(i); cmdMenu(ev, i, e); };
    // Pane-zu-Pane Drag: ausgewählte (oder die unter dem Cursor) Datei(en) als interne Nutzlast
    if(!e.up){ row.draggable=true;
      row.ondragstart=(ev)=>{ CMD.active=i;
        const rels = (t.sel.has(idx)&&t.sel.size) ? [...t.sel].map(ix=>t.entries[ix]?.rel).filter(Boolean) : [e.rel];
        ev.dataTransfer.setData('application/x-orko', JSON.stringify({root:t.root, rels, fromPane:i}));
        ev.dataTransfer.effectAllowed='copyMove'; row.classList.add('dragging'); };
      row.ondragend=()=>row.classList.remove('dragging');
    }
  });
}
function cmdSetRoot(i,root){ const t=tab(i); t.root=root; t.path=''; cmdLoad(i); }
function cmdGo(i,path,focusName){ const t=tab(i); t.path=path; cmdLoad(i,focusName); }
// Commander oeffnen + aktiven Pane direkt in einen Ordner navigieren (aus app.js-QuickLinks).
function cmdGoToFolder(root, path){
  if(typeof cmdOpen==='function') cmdOpen();
  const go=()=>{ const i=CMD.active|0; const t=tab(i); t.root=root; t.path=path||''; cmdLoad(i); };
  if(CMD && CMD.roots && CMD.roots.length) go(); else cmdInit().then(go);
}
// Hoch ins Eltern-Verzeichnis, Cursor auf den Ordner setzen, aus dem man kam (kein Reset auf 0)
function cmdGoUp(i){ const t=tab(i); if(!t.path) return; const cameFrom=t.path.split('/').pop(); cmdGo(i, t.parent||'', cameFrom); }
// Klickbare Breadcrumb: jedes Segment springt zu seiner Ebene, ▾ = Geschwister-Ordner-Dropdown.
// Bei Überlauf werden mittlere Segmente zu einem "…"-Dropdown kollabiert (vorne kürzen, hinten wichtig).
function cmdBreadcrumb(t){
  const rootLbl=((CMD.roots.find(r=>r[0]===t.root)||[])[1]||t.root).replace(/^\S+\s/,'');
  const segs=(t.path||'').split('/').filter(Boolean);
  // Segment-Objekte: {label, path(acc), parent}
  const items=[{label:rootLbl, path:'', parent:null, root:true}];
  let acc='';
  segs.forEach(s=>{ const parent=acc; acc = acc ? acc+'/'+s : s; items.push({label:s, path:acc, parent}); });
  // Überlauf-Heuristik: ab >4 Segmenten die mittleren zu "…" kollabieren (Root + letzte 2 bleiben)
  const KEEP_TAIL=2;
  let render=items, collapsed=null;
  if(items.length > KEEP_TAIL+2){
    collapsed = items.slice(1, items.length-KEEP_TAIL);          // mittlere
    render = [items[0], {ellipsis:true, items:collapsed}, ...items.slice(items.length-KEEP_TAIL)];
  }
  const seg = (it)=>{
    if(it.ellipsis) return `<span class="bc-sep">/</span><a class="bc-seg bc-ellipsis" data-bc-more="1" title="Zwischenebenen">…<span class="bc-dd">▾</span></a>`;
    const sep = it.root ? '' : '<span class="bc-sep">/</span>';
    return `${sep}<span class="bc-wrap"><a class="bc-seg${it.root?' bc-root':''}" data-bc="${esc(it.path)}">${esc(it.label)}</a><a class="bc-dd-btn" data-bc-sib="${esc(it.parent==null?' ':it.parent)}" data-bc-self="${esc(it.path)}" title="Ordner dieser Ebene">▾</a></span>`;
  };
  // Ellipsis-Inhalt + Sibling-Lookup als data am Container (für Klick-Handler)
  cmdBC = {items, collapsed};
  return render.map(seg).join('');
}
let cmdBC=null;
// Dropdown unter einem Breadcrumb-Segment: Liste von {label,path}, Klick → dorthin navigieren
function cmdBcDropdown(i, anchor, dirs, current){
  document.querySelectorAll('.bc-pop').forEach(p=>p.remove());
  if(!dirs.length){ toast('ℹ️','Keine Unterordner', '', null,null,true); return; }
  const pop=document.createElement('div'); pop.className='cmd-menu bc-pop';
  pop.innerHTML=dirs.map((d,di)=>`<div class="cmd-mi${d.path===current?' cur':''}" data-di="${di}">📁 ${esc(d.label)}</div>`).join('');
  document.body.appendChild(pop);
  const r=anchor.getBoundingClientRect();
  cmdPlaceMenu(pop, r.left, r.bottom+2);   // randsicher (clampt/flippt anhand echter Maße)
  pop.querySelectorAll('.cmd-mi').forEach(mi=>mi.onclick=(ev)=>{ ev.stopPropagation(); const d=dirs[+mi.dataset.di]; pop.remove(); cmdGo(i, d.path); });
  setTimeout(()=>document.addEventListener('click', ()=>{ document.querySelectorAll('.bc-pop').forEach(p=>p.remove()); }, {once:true}), 0);
}
// Strg+G — Gehe zu Pfad (tippen → springen)
// C3: Gehe-zu-Pfad mit Live-Ordner-Autocomplete (statt nacktem prompt()).
// Tippen filtert die Unterordner des aktuell getippten Pfad-Präfix; Tab/Enter vervollständigt/springt.
function cmdGotoPath(i){
  const t=tab(i);
  document.querySelector('#cmd-goto')?.remove();
  const m=document.createElement('div'); m.id='cmd-goto'; m.className='cmd-pal-ov';
  m.innerHTML=`<div class="cp-box goto-box">
    <div class="goto-head"><span class="goto-root">${esc(((CMD.roots.find(r=>r[0]===t.root)||[])[1]||t.root))}</span> /
      <input id="goto-in" placeholder="Pfad tippen — Tab vervollständigt" autocomplete="off" spellcheck="false"></div>
    <div class="goto-list" id="goto-list"></div></div>`;
  document.body.appendChild(m);
  overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  const inp=$('#goto-in'); inp.value=t.path||''; inp.focus(); inp.select();
  const list=$('#goto-list'); let sel=0, dirs=[];
  // Vorschläge: Unterordner des Eltern-Präfix des aktuell getippten Pfads
  async function refresh(){
    const v=inp.value.replace(/^\/+/,''); const slash=v.lastIndexOf('/');
    const base=slash>=0?v.slice(0,slash):''; const frag=(slash>=0?v.slice(slash+1):v).toLowerCase();
    let entries=[];
    try{ const d=await (await fetch(`${ROOT}/api/fs/list?root=${t.root}&path=${encodeURIComponent(base)}`)).json();
      entries=(d.entries||[]).filter(e=>e.dir && e.name.toLowerCase().includes(frag)); }catch(e){}
    dirs=entries.map(e=>({name:e.name, full:(base?base+'/':'')+e.name}));
    sel=0;
    list.innerHTML = dirs.length ? dirs.map((g,n)=>`<div class="goto-row${n===0?' on':''}" data-n="${n}">📁 ${esc(g.name)}</div>`).join('')
      : '<div class="goto-empty">— keine Unterordner —</div>';
    list.querySelectorAll('.goto-row').forEach(r=>{ r.onclick=()=>{ inp.value=dirs[+r.dataset.n].full+'/'; refresh(); inp.focus(); }; });
  }
  const mark=()=>list.querySelectorAll('.goto-row').forEach((r,n)=>r.classList.toggle('on',n===sel));
  const go=()=>{ m.remove(); cmdGo(i, inp.value.replace(/^\/+|\/+$/g,'')); };
  inp.oninput=refresh;
  inp.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='ArrowDown'){ ev.preventDefault(); sel=Math.min(sel+1,dirs.length-1); mark(); }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); sel=Math.max(sel-1,0); mark(); }
    else if(ev.key==='Tab'){ ev.preventDefault(); if(dirs[sel]){ inp.value=dirs[sel].full+'/'; refresh(); } }
    else if(ev.key==='Enter'){ ev.preventDefault(); go(); }
    else if(ev.key==='Escape'){ ev.preventDefault(); m.remove(); } };
  refresh();
}
// Strg+D — aktuellen Ordner als Lesezeichen (nutzt die vorhandene Favoriten-Infrastruktur)
// Auto-Label: bei Wurzel der Mount-Name, sonst letzter Ordner; bei Namensgleichheit Eltern-Kontext.
function _favLabel(root, path){
  if(!path){ const m=(CMD.roots.find(r=>r[0]===root)||[])[1]||root; return m.replace(/^\S+\s/,''); }
  const segs=path.split('/').filter(Boolean); const last=segs[segs.length-1];
  const existing=favs().map(f=>f.label);
  if(existing.includes(last) && segs.length>1) return segs[segs.length-2]+'/'+last;
  return last;
}
function cmdFavAdd(root, path){
  const f=favs();
  if(f.some(x=>x.root===root && x.path===path)){ toast('★','Schon gemerkt', path||root, null,null,true); return false; }
  f.push({root, path, label:_favLabel(root, path)}); setFavs(f);
  toast('★','Favorit gemerkt', path||root, null,null,false); return true;
}
function cmdBookmarkAdd(i){   // direktes Merken (Bar-Button / programmatisch)
  const t=tab(i); if(cmdFavAdd(t.root, t.path) && TREE.open) renderTree();
}
// OneTimeSecret: Datei-Inhalt als einmal-lesbaren Link teilen → ins Clipboard. Confirm-Dialog vorab.
async function cmdShareSecret(i, e){
  const t=tab(i);
  document.querySelector('#ots-dlg')?.remove();
  const m=document.createElement('div'); m.id='ots-dlg'; m.className='orko-ask';
  m.innerHTML=`<div class="oa-box" style="width:min(480px,92vw)">
    <div class="oa-h"><span>🔐 Per OneTimeSecret teilen</span></div>
    <div style="padding:6px 4px 4px">
      <div style="font-size:13px;color:var(--parch);margin-bottom:8px">📄 ${esc(e.name)} <span id="ots-size" style="color:var(--ash);font-size:11px"></span></div>
      <div class="oa-ask-block"><label class="oa-ask-lbl">Passwort (optional)<span>schützt den Link zusätzlich</span></label>
        <input id="ots-pass" type="text" autocomplete="off" placeholder="leer = ohne Passwort"
          style="width:100%;box-sizing:border-box;background:#06100f;border:1px solid var(--bd);border-radius:6px;color:var(--parch);font-family:'JetBrains Mono',monospace;padding:9px 11px;outline:none"></div>
      <div class="oa-ask-block" style="margin-top:10px"><label class="oa-ask-lbl">Gültig (Tage)</label>
        <select id="ots-ttl" style="background:#06100f;border:1px solid var(--bd);border-radius:6px;color:var(--parch);font-family:'JetBrains Mono',monospace;padding:8px 11px;outline:none">
          <option value="7">7 Tage</option><option value="1">1 Tag</option><option value="3">3 Tage</option><option value="14">14 Tage</option><option value="30">30 Tage</option></select></div>
      <div id="ots-warn" class="oa-hint" style="margin-top:10px">⚠ Der Inhalt wird an <b>${esc((window.OTS_SERVICE||'den OTS-Dienst'))}</b> gesendet. Bei onetimesecret.com verlässt der Klartext diesen Rechner.</div>
      <div id="ots-result"></div>
    </div>
    <div class="oa-bar"><button class="oa-x" id="ots-cancel">Abbrechen</button><span class="oa-sp"></span>
      <button class="oa-send" id="ots-go">🔐 Link erstellen</button></div></div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); }; $('#ots-cancel').onclick=()=>m.remove();
  $('#ots-pass').focus();
  // Zeichenzahl anzeigen
  try{ const d=await (await fetch(`${ROOT}/api/fs/text?root=${t.root}&path=${encodeURIComponent(e.rel)}`)).json();
    const n=(d.text||d.content||'').length; const sz=$('#ots-size'); if(sz) sz.textContent=`· ${n} Zeichen`;
  }catch(err){}
  $('#ots-go').onclick=async()=>{
    $('#ots-go').disabled=true; $('#ots-result').innerHTML='<div class="casting"><div class="ring"></div>erstelle Link…</div>';
    try{
      const fd=new FormData(); fd.append('root',t.root); fd.append('path',e.rel);
      fd.append('passphrase',$('#ots-pass').value); fd.append('ttl_days',$('#ots-ttl').value);
      const r=await fetch(`${ROOT}/api/secret/share`,{method:'POST',body:fd});
      const d=await r.json(); if(!r.ok) throw new Error(d.detail||r.status);
      window.OTS_SERVICE=d.service;
      try{ await navigator.clipboard.writeText(d.link); }catch(ce){}   // direkt ins Clipboard
      $('#ots-result').innerHTML=`<div class="ots-link">✓ Link im Clipboard${d.has_passphrase?' (passwortgeschützt)':''} · ${d.expires_days} Tage<br>
        <input readonly value="${esc(d.link)}" onclick="this.select()" style="width:100%;box-sizing:border-box;margin-top:6px;background:#06100f;border:1px solid var(--cyan);border-radius:6px;color:var(--cyan);font-family:'JetBrains Mono',monospace;font-size:11px;padding:7px 9px"></div>`;
      $('#ots-go').textContent='✓ kopiert'; toast('🔐','OneTimeSecret-Link im Clipboard', e.name, null,null,false);
    }catch(err){ $('#ots-result').innerHTML=`<div class="errbox">${esc(''+err)}</div>`; $('#ots-go').disabled=false; }
  };
}
// Killer-Feature: Datei → Handy ohne Cloud. QR-Code zeigt einen 10-Min-Token-Link (LAN).
async function cmdShareQR(i, e){
  const t=tab(i);
  document.querySelector('#qr-share')?.remove();
  const m=document.createElement('div'); m.id='qr-share'; m.className='orko-ask';
  m.innerHTML=`<div class="oa-box" style="width:min(420px,92vw);text-align:center">
    <div class="oa-h" style="justify-content:center"><span>📲 Ans Handy senden</span></div>
    <div id="qr-body" style="padding:18px"><div class="casting"><div class="ring"></div>QR wird erzeugt…</div></div>
    <div class="oa-bar" style="justify-content:center"><button class="oa-x" id="qr-x">Schließen</button></div></div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  $('#qr-x').onclick=()=>m.remove();
  try{
    const d=await (await fetch(`${ROOT}/api/share/qr?root=${t.root}&path=${encodeURIComponent(e.rel)}`)).json();
    if(d.detail) throw new Error(d.detail);
    $('#qr-body').innerHTML=`
      <img src="${d.qr}" alt="QR" style="width:240px;height:240px;border-radius:8px;background:#fff;padding:8px">
      <div style="margin-top:12px;font-size:13px;color:var(--parch)">📄 ${esc(d.name)}</div>
      <div style="margin-top:6px;font-size:11px;color:var(--ash)">Handy-Kamera scannen · Link gilt 10 Min · kein Upload, direkt aus dem LAN</div>
      <a href="${d.url}" target="_blank" style="display:inline-block;margin-top:10px;font-size:11px;color:var(--cyan)">${esc(d.url)}</a>`;
  }catch(err){ $('#qr-body').innerHTML=`<div class="errbox">QR fehlgeschlagen: ${esc(''+err)}</div>`; }
}
// ════════════════════════════════════════════════════════════════════════════
// Strg+D — Navigations-COCKPIT. Geschichtet (von oben): FAVORITEN (offen, mit
// auf-/zuklappbaren Favoriten-ORDNERN + inline-CRUD) · VERLAUF (eingeklappt) ·
// MOUNTPOINTS (eingeklappt, nested Ordner via lazy /api/fs/tree). Unten Convenience
// („hier merken" / „Ordner anlegen + merken"). Sofort-Tippen filtert ALLES quer,
// klappt Treffer-Schichten/Ordner auf; ↑↓ wählen, →/← Schicht auf/zu, Enter springt,
// F2 umbenennen, Entf löschen, Esc schließt. Tastatur-First, kein Maus-Zwang.
//   Persistenz: orkoFavs (flach +`folder`) · orkoFavFolders · orkoFmLayers (Schicht-Zustand).
function _fmLayers(){ try{ const o=JSON.parse(localStorage.getItem('orkoFmLayers')); return (o&&typeof o==='object')?o:null; }catch(e){ return null; } }
function _fmLayersSet(o){ localStorage.setItem('orkoFmLayers', JSON.stringify(o)); }
function cmdFavMenu(i){
  document.querySelector('#fav-menu')?.remove();
  const t=tab(i);
  const hereLeaf=(t.path? t.path.split('/').pop() : '') || t.root;
  // Schicht-Zustand: Favoriten IMMER offen beim Öffnen (Owner-Vision) — sonst überspringt die
  // Pfeiltasten-Navigation die Favoriten-Zeilen unsichtbar, sobald „fav" mal zugeklappt+persistiert
  // wurde, und der Cursor landet beim nächsten Header (Verlauf/Mounts) statt beim Ziel-Favoriten.
  // Verlauf + Mounts bleiben wie gewohnt persistiert (default eingeklappt).
  const layers = Object.assign({fav:true, rec:false, mnt:false}, _fmLayers()||{}, {fav:true});
  const m=document.createElement('div'); m.id='fav-menu'; m.className='cmd-pal-ov';
  m.innerHTML=`<div class="cp-box fm-box fm-cockpit">
    <div class="fm-head"><span class="fm-q-ic">⌖</span><input id="fm-q" placeholder="Tippen filtert alles — Favorit · Verlauf · Mount…" autocomplete="off" spellcheck="false"></div>
    <div class="fm-list" id="fm-list"><div class="fm-loading">⟳ lädt …</div></div>
    <div class="fm-actions">
      <div class="fm-row fm-act fm-nav" data-act="add"><span class="fm-ic">＋</span><span class="fm-nm">„${esc(hereLeaf)}" als Favorit merken</span><span class="fm-key">★</span></div>
      <div class="fm-row fm-act fm-nav" data-act="newfolderfs"><span class="fm-ic">📂</span><span class="fm-nm">Ordner anlegen (im Dateisystem) + merken…</span></div>
      <div class="fm-row fm-act fm-nav" data-act="newgroup"><span class="fm-ic">🗂</span><span class="fm-nm">Favoriten-Ordner anlegen (Gruppe)…</span></div>
    </div></div>`;
  document.body.appendChild(m);
  overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  const q=$('#fm-q'); q.focus();
  const list=$('#fm-list');

  let cur=0;                                  // Cursor über die SICHTBAREN, navigierbaren Zeilen
  // Navigierbar ist jede sichtbare .fm-nav-Zeile, deren INHALT erreichbar ist:
  //   • Schicht-/Ordner-Header sind IMMER erreichbar (über sie klappt man auf) —
  //     der „col"-Zustand der eigenen Schicht/Gruppe zählt für den Header NICHT.
  //   • normale Zeilen + Tree-Knoten sind tabu, sobald ein VORFAHRE eingeklappt ist
  //     (zu-Schicht, zu-Ordner oder eine nicht-offene .fm-tree).
  //   • die Convenience-Aktionen unten (.fm-actions, außerhalb von #fm-list) sind IMMER
  //     erreichbar — Abbruch-Anker der Vorfahren-Prüfung ist deshalb `m` (Dialog-Wurzel),
  //     nicht `list`, sonst überspringt ↑↓ sie und sie sind nur per Maus erreichbar.
  const navRows=()=>[...m.querySelectorAll('.fm-nav:not([hidden])')].filter(r=>{
    const isLayerH=r.classList.contains('fm-layer-h');
    const isGrpH=r.classList.contains('fm-grp-h');
    // Header: nur der EIGENE Container darf „col" sein — Vorfahren darüber dennoch prüfen.
    let p=isLayerH ? r.closest('.fm-layer')?.parentElement
        : isGrpH  ? r.closest('.fm-grp')?.parentElement
        : r.parentElement;
    for(; p && p!==m; p=p.parentElement){
      // Bei aktivem Filter klappt fm-filterhit eine col-Schicht/-Gruppe faktisch auf → erreichbar.
      const openByFilter=p.classList.contains('fm-filterhit');
      if(p.classList.contains('fm-layer') && p.classList.contains('col') && !openByFilter) return false;
      if(p.classList.contains('fm-grp') && p.classList.contains('col') && !openByFilter) return false;
      if(p.classList.contains('fm-tree') && !p.classList.contains('open')) return false;
    }
    return true;
  });
  const mark=()=>{ const rs=navRows(); cur=Math.max(0,Math.min(cur, rs.length-1));
    // ALLE (auch Layer-/Ordner-Header, nicht nur .fm-row) — Suchraum wie navRows() auf `m`,
    // sonst bleibt die .on-Klasse auf .fm-actions-Zeilen (außerhalb von list) haengen.
    m.querySelectorAll('.on').forEach(r=>r.classList.remove('on'));
    rs[cur]?.classList.add('on'); rs[cur]?.scrollIntoView({block:'nearest'}); };
  // Stabile Identität einer Nav-Zeile (überlebt render()) → Cursor danach wiederfinden.
  const rowKey=(r)=> r ? (r.dataset.laytoggle? 'L:'+r.dataset.laytoggle
      : r.dataset.grptoggle? 'G:'+r.dataset.grptoggle
      : r.classList.contains('fm-fav')? 'F:'+r.dataset.froot+'|'+r.dataset.fpath
      : r.dataset.jump!=null? 'J:'+r.dataset.jump : '') : '';
  // Nach einem render(): Cursor auf die Zeile mit gegebenem Key setzen (oder Index halten).
  const markTo=(key)=>{ if(key){ const rs=navRows(); const ix=rs.findIndex(r=>rowKey(r)===key); if(ix>=0) cur=ix; } mark(); };

  const persist=()=>_fmLayersSet(layers);
  const jump=(root,path)=>{ m.remove(); sideGo(root, path||''); };
  let _focusKey='';   // welche Zeile nach dem nächsten render() den Cursor tragen soll
  // Mutieren + neu zeichnen, Cursor auf der angegebenen Zeile (Key) halten.
  const rerender=(key)=>{ _focusKey=key||''; render(); };

  // ── Renderer: zeichnet die ganze geschichtete Liste neu (nach jeder CRUD-Mutation) ──────
  async function render(){
    const roots=await loadRoots();
    if(!list || !m.isConnected) return;
    const here={root:t.root, path:t.path||''};

    // — Schicht FAVORITEN: Ordner (auf/zu, Drop-Ziel) + lose Favoriten ————————————
    const allFavs=favs();
    const folders=favFolders();
    const favLine=(f)=>{
      const sub=`${f.root}${f.path?'/'+f.path:''}`;
      return `<div class="fm-row fm-nav fm-fav" data-jump="${esc(f.root)}|${esc(f.path||'')}"
          data-froot="${esc(f.root)}" data-fpath="${esc(f.path||'')}" draggable="true" title="${esc(sub)}">
        <span class="fm-ic">★</span><span class="fm-nm">${esc(f.label)}</span>
        <span class="fm-sub">${esc(sub)}</span>
        <span class="fm-tools">
          <button class="fm-tool" data-favmove title="In Ordner verschieben">⤳</button>
          <button class="fm-tool" data-favren title="Umbenennen (F2)">✎</button>
          <button class="fm-tool fm-tool-del" data-favdel title="Entfernen (Entf)">✕</button>
        </span></div>`;
    };
    const inFolder=(id)=>allFavs.filter(f=>f.folder===id).map(favLine).join('');
    const loose=allFavs.filter(f=>!f.folder || !folders.some(g=>g.id===f.folder));
    let favBody=folders.map(g=>{
      const open=g.open!==false; const kids=inFolder(g.id);
      const cnt=allFavs.filter(f=>f.folder===g.id).length;
      return `<div class="fm-grp${open?'':' col'}" data-grp="${esc(g.id)}">
        <div class="fm-row fm-grp-h fm-nav" data-grptoggle="${esc(g.id)}">
          <span class="fm-chev"></span><span class="fm-ic">🗂</span>
          <span class="fm-nm" data-grplabel>${esc(g.label)}</span>
          <span class="fm-grp-n">${cnt}</span>
          <span class="fm-tools">
            <button class="fm-tool" data-grpren title="Ordner umbenennen">✎</button>
            <button class="fm-tool fm-tool-del" data-grpdel title="Ordner auflösen">✕</button>
          </span></div>
        <div class="fm-grp-body"><div class="fm-grp-inner">${kids || '<div class="fm-empty fm-grp-empty">— leer · Favorit hierher ziehen —</div>'}</div></div>
      </div>`;
    }).join('');
    favBody += loose.map(favLine).join('');
    if(!allFavs.length && !folders.length) favBody='<div class="fm-empty">— noch keine Favoriten —</div>';

    // — Schicht VERLAUF: zuletzt besuchte Orte (aktuellen nicht doppelt) ———————————
    const rec=recents().filter(e=> !(e.root===here.root && e.path===here.path)).slice(0,12);
    const recBody=rec.length? rec.map(e=>{
      const leaf=(e.path? e.path.split('/').pop() : '') || (({orko_data:'Heimat'}[e.root])||e.root);
      return `<div class="fm-row fm-nav" data-jump="${esc(e.root)}|${esc(e.path||'')}" title="${esc(e.root)}/${esc(e.path||'')}">
        <span class="fm-ic fm-ic-rec">🕘</span><span class="fm-nm">${esc(leaf)}</span>
        <span class="fm-sub">${esc(e.root)}${e.path?'/'+esc(e.path):''}</span></div>`;
    }).join('') : '<div class="fm-empty">— noch nichts besucht —</div>';

    // — Schicht MOUNTPOINTS: alle Roots (nested folders lazy beim Aufklappen) ————————
    const mntBody=(roots||[]).map(r=>{
      const lbl=r.label || ({orko_data:'🏠 Heimat', orko:'📦 Orko'}[r.key] || r.key);
      const isHere=(r.key===here.root && !here.path);
      return `<div class="fm-mount" data-mroot="${esc(r.key)}">
        <div class="fm-row fm-nav fm-mount-h${isHere?' fm-here':''}" data-jump="${esc(r.key)}|" data-mtoggle="${esc(r.key)}" title="${esc(r.path||r.key)}">
          <span class="fm-chev fm-chev-sub"></span><span class="fm-ic">${esc(_mountGlyph(r))}</span>
          <span class="fm-nm">${esc(lbl)}</span>
          <span class="fm-sub">${esc(r.path||'')}</span>${isHere?'<span class="fm-badge">hier</span>':''}</div>
        <div class="fm-tree" data-mtree="${esc(r.key)}"></div></div>`;
    }).join('') || '<div class="fm-empty">— keine Mountpoints —</div>';

    const layer=(key, title, glyph, body)=>{
      const col = layers[key]===false ? ' col' : '';
      return `<div class="fm-layer${col}" data-layer="${key}">
        <div class="fm-layer-h fm-nav" data-laytoggle="${key}">
          <span class="fm-chev"></span><span class="fm-layer-g">${glyph}</span>
          <span class="fm-layer-t">${title}</span></div>
        <div class="fm-layer-body"><div class="fm-layer-inner">${body}</div></div></div>`;
    };
    list.innerHTML =
      layer('fav','Favoriten','★', favBody) +
      layer('rec','Verlauf','🕘', recBody) +
      layer('mnt','Mountpoints','🧭', mntBody);
    wire();
    if(q.value.trim()) applyFilter();      // Re-Render mitten im Filter → Filter neu anwenden
    markTo(_focusKey);                       // Cursor nach Re-Render auf der gemerkten Zeile halten
  }

  // ── Verdrahtung aller interaktiven Zeilen nach jedem Render ────────────────────────────
  function wire(){
    // Schicht-Header: auf/zu (Klick & Chevron)
    list.querySelectorAll('[data-laytoggle]').forEach(h=>h.onclick=(ev)=>{
      ev.stopPropagation(); const k=h.dataset.laytoggle;
      layers[k]=!(layers[k]!==false); persist();
      h.closest('.fm-layer').classList.toggle('col', layers[k]===false); mark();
    });
    // Favoriten-Ordner-Header: auf/zu, umbenennen, auflösen
    list.querySelectorAll('[data-grptoggle]').forEach(h=>h.onclick=(ev)=>{
      if(ev.target.closest('.fm-tool')) return;
      ev.stopPropagation(); favFolderToggle(h.dataset.grptoggle); rerender('G:'+h.dataset.grptoggle);
    });
    list.querySelectorAll('[data-grpren]').forEach(b=>b.onclick=(ev)=>{ ev.stopPropagation();
      const g=b.closest('.fm-grp'); _inlineEdit(g.querySelector('[data-grplabel]'), (val)=>{ if(val){ favFolderRename(g.dataset.grp, val); } render(); }); });
    list.querySelectorAll('[data-grpdel]').forEach(b=>b.onclick=(ev)=>{ ev.stopPropagation();
      favFolderDelete(b.closest('.fm-grp').dataset.grp); toast('🗂','Ordner aufgelöst','Favoriten bleiben erhalten',null,null,false); render(); });
    // Favoriten-Zeilen: springen + inline-CRUD + Drag
    list.querySelectorAll('.fm-fav').forEach(r=>{
      const root=r.dataset.froot, path=r.dataset.fpath;
      r.onclick=(ev)=>{ if(ev.target.closest('.fm-tool')) return; jump(root, path); };
      r.querySelector('[data-favren]').onclick=(ev)=>{ ev.stopPropagation();
        _inlineEdit(r.querySelector('.fm-nm'), (val)=>{ if(val){ favRenameByKey(root,path,val); } rerender('F:'+root+'|'+path); }); };
      r.querySelector('[data-favdel]').onclick=(ev)=>{ ev.stopPropagation();
        favDeleteByKey(root,path); render(); };
      r.querySelector('[data-favmove]').onclick=(ev)=>{ ev.stopPropagation(); _moveMenu(r, root, path); };
      // Drag&Drop: Favorit in einen Ordner (oder heraus auf die lose Liste)
      r.ondragstart=(ev)=>{ ev.dataTransfer.setData('text/x-orko-favkey', root+'\n'+path); r.classList.add('fm-dragging'); ev.stopPropagation(); };
      r.ondragend=()=>r.classList.remove('fm-dragging');
    });
    // Drop-Ziele: Ordner-Body (→ in Ordner) und Favoriten-Schicht-Body (→ heraus/Wurzel)
    list.querySelectorAll('.fm-grp').forEach(g=>{
      g.ondragover=(ev)=>{ if(ev.dataTransfer.types.includes('text/x-orko-favkey')){ ev.preventDefault(); g.classList.add('fm-drop'); } };
      g.ondragleave=(ev)=>{ if(!g.contains(ev.relatedTarget)) g.classList.remove('fm-drop'); };
      g.ondrop=(ev)=>{ g.classList.remove('fm-drop'); const d=ev.dataTransfer.getData('text/x-orko-favkey'); if(!d) return;
        ev.preventDefault(); ev.stopPropagation(); const [r,...p]=d.split('\n'); favSetFolder(r, p.join('\n'), g.dataset.grp); render(); };
    });
    const favLayerBody=list.querySelector('.fm-layer[data-layer="fav"] .fm-layer-body');
    if(favLayerBody){
      favLayerBody.ondragover=(ev)=>{ if(ev.dataTransfer.types.includes('text/x-orko-favkey') && !ev.target.closest('.fm-grp')){ ev.preventDefault(); favLayerBody.classList.add('fm-drop-root'); } };
      favLayerBody.ondragleave=(ev)=>{ if(!favLayerBody.contains(ev.relatedTarget)) favLayerBody.classList.remove('fm-drop-root'); };
      favLayerBody.ondrop=(ev)=>{ favLayerBody.classList.remove('fm-drop-root'); if(ev.target.closest('.fm-grp')) return;
        const d=ev.dataTransfer.getData('text/x-orko-favkey'); if(!d) return; ev.preventDefault();
        const [r,...p]=d.split('\n'); favSetFolder(r, p.join('\n'), null); render(); };
    }
    // Verlaufs- + reine Sprung-Zeilen
    list.querySelectorAll('.fm-row[data-jump]:not(.fm-fav):not(.fm-mount-h)').forEach(r=>{
      r.onclick=()=>{ const [root,...p]=r.dataset.jump.split('|'); jump(root, p.join('|')); };
    });
    // Mountpoint-Header: Klick auf Name = springen; Chevron = nested Tree lazy auf/zu
    list.querySelectorAll('.fm-mount-h').forEach(r=>{
      r.onclick=(ev)=>{ if(ev.target.closest('.fm-chev')){ ev.stopPropagation(); _toggleMtree(r); return; }
        const [root,...p]=r.dataset.jump.split('|'); jump(root, p.join('|')); };
    });
  }

  // Nested-Tree eines Mounts (oder Unterordners) lazy laden/auf-zuklappen ─────────────────
  async function _toggleMtree(headerRow, treeEl){
    const tree = treeEl || headerRow.parentElement.querySelector(':scope > .fm-tree');
    if(!tree) return;
    const open = tree.classList.toggle('open');
    headerRow.classList.toggle('fm-exp', open);
    if(open && !tree.dataset.loaded){
      tree.dataset.loaded='1';
      // root: Mount-Header trägt data-mtoggle, Tree-Knoten data-troot, sonst aus .fm-mount-Container
      const root=headerRow.dataset.troot || headerRow.dataset.mtoggle || headerRow.closest('.fm-mount')?.dataset.mroot;
      const base=headerRow.dataset.tpath || '';
      tree.innerHTML='<div class="fm-tree-load">⟳ …</div>';
      const dirs=await treeChildren(root, base);
      tree.innerHTML = dirs.length ? dirs.map(d=>{
        const full=(base?base+'/':'')+d.name;
        return `<div class="fm-tnode">
          <div class="fm-row fm-nav fm-tdir" data-jump="${esc(root)}|${esc(full)}"
               data-troot="${esc(root)}" data-tpath="${esc(full)}" title="${esc(full)}">
            <span class="fm-chev fm-chev-sub${d.has_sub?'':' fm-chev-none'}"></span>
            <span class="fm-ic">📁</span><span class="fm-nm">${esc(d.name)}</span></div>
          <div class="fm-tree" data-loaded2></div></div>`;
      }).join('') : '<div class="fm-empty fm-tree-empty">— keine Unterordner —</div>';
      // Verdrahtung der frisch geladenen Tree-Zeilen
      tree.querySelectorAll('.fm-tdir').forEach(r=>{
        r.onclick=(ev)=>{ if(ev.target.closest('.fm-chev') && !ev.target.closest('.fm-chev-none')){ ev.stopPropagation();
            _toggleMtree(r, r.parentElement.querySelector(':scope > .fm-tree')); return; }
          jump(r.dataset.troot, r.dataset.tpath); };
      });
      mark();
    } else { mark(); }
  }

  // Inline-Editor: ersetzt ein Label-Element kurzzeitig durch ein <input> (kein prompt!) ───
  function _inlineEdit(labelEl, done){
    if(!labelEl || labelEl.querySelector('input')) return;
    const old=labelEl.textContent;
    const inp=document.createElement('input'); inp.className='fm-inline-in'; inp.value=old; inp.spellcheck=false;
    labelEl.textContent=''; labelEl.appendChild(inp); inp.focus(); inp.select();
    let settled=false;
    const finish=(commit)=>{ if(settled) return; settled=true; const v=inp.value.trim(); done(commit? v : null); };
    inp.onkeydown=(ev)=>{ ev.stopPropagation();
      if(ev.key==='Enter'){ ev.preventDefault(); finish(true); }
      else if(ev.key==='Escape'){ ev.preventDefault(); finish(false); } };
    inp.onblur=()=>finish(true);
  }

  // „In Ordner verschieben"-Popover an einer Favoriten-Zeile (Tastatur + Maus) ────────────
  function _moveMenu(rowEl, root, path){
    rowEl.querySelector('.fm-pop')?.remove();
    const cur=favs().find(f=>f.root===root && (f.path||'')===(path||''))?.folder||'';
    const opts=[{id:'', label:'— ohne Ordner —'}].concat(favFolders().map(g=>({id:g.id, label:g.label})));
    const pop=document.createElement('div'); pop.className='fm-pop';
    pop.innerHTML=opts.map(o=>`<div class="fm-pop-i${o.id===cur?' on':''}" data-fid="${esc(o.id)}">${o.id?'🗂 ':''}${esc(o.label)}</div>`).join('')
      + `<div class="fm-pop-i fm-pop-new" data-newgrp>＋ neuer Ordner…</div>`;
    rowEl.appendChild(pop);
    const close=()=>pop.remove();
    pop.querySelectorAll('.fm-pop-i').forEach(it=>it.onclick=(ev)=>{ ev.stopPropagation();
      if(it.dataset.newgrp!=null){ const id=favFolderAdd('Neuer Ordner'); favSetFolder(root,path,id); close(); render(); return; }
      favSetFolder(root, path, it.dataset.fid||null); close(); render(); });
    setTimeout(()=>document.addEventListener('click', close, {once:true}), 0);
  }

  // ── Cross-Sektion-Live-Filter ─────────────────────────────────────────────────────────
  function applyFilter(){
    const v=q.value.toLowerCase().trim();
    list.querySelectorAll('.fm-row').forEach(r=>{
      if(r.classList.contains('fm-layer-h')||r.classList.contains('fm-grp-h')) return;  // Header gesondert
      const txt=(r.querySelector('.fm-nm')?.textContent+' '+(r.querySelector('.fm-sub')?.textContent||'')).toLowerCase();
      r.hidden = v && !txt.includes(v);
    });
    // Ordner: Header sichtbar lassen wenn Treffer drin; bei aktivem Filter automatisch aufklappen
    list.querySelectorAll('.fm-grp').forEach(g=>{
      const any=[...g.querySelectorAll('.fm-fav')].some(r=>!r.hidden);
      g.classList.toggle('fm-filterhit', !!v && any);
      g.querySelector('.fm-grp-h').hidden = v && !any;
    });
    // Schichten: Header sichtbar lassen wenn Treffer drin; bei Treffer aufklappen (col entfernen)
    list.querySelectorAll('.fm-layer').forEach(s=>{
      const any=[...s.querySelectorAll('.fm-row.fm-nav:not(.fm-layer-h):not(.fm-grp-h)')].some(r=>!r.hidden);
      if(v){ s.classList.toggle('fm-filterhit', any); s.querySelector('.fm-layer-h').hidden=!any; }
      else { s.classList.remove('fm-filterhit'); s.querySelector('.fm-layer-h').hidden=false; }
    });
  }

  q.oninput=()=>{ applyFilter(); cur=0; mark(); };

  // Cursor auf eine bestimmte Zeile (per Key) setzen, ohne neu zu rendern.
  const moveTo=(key)=>{ const rs=navRows(); const ix=rs.findIndex(r=>rowKey(r)===key); if(ix>=0){ cur=ix; mark(); } };

  q.onkeydown=(ev)=>{
    ev.stopPropagation();   // sonst bubbelt z.B. Enter zum globalen Pane-Handler hoch und cmdOpenEntry()
    // springt zusätzlich auf den im Hintergrund-Pane markierten Cursor-Eintrag — Race mit dem
    // hier ausgelösten sideGo(), wer zuletzt lädt gewinnt → Owner landet am falschen Ziel.
    const rs=navRows();
    const r=rs[cur];
    const k=ev.key;

    if(k==='ArrowDown'){ ev.preventDefault(); cur=Math.min(cur+1, rs.length-1); mark(); return; }
    if(k==='ArrowUp'){ ev.preventDefault(); cur=Math.max(cur-1, 0); mark(); return; }

    // ── → : aufklappen ODER ins erste Kind absteigen ─────────────────────────────────────
    if(k==='ArrowRight'){
      if(!r) return;
      // Schicht-Header
      if(r.dataset.laytoggle){ const lay=r.closest('.fm-layer'); ev.preventDefault();
        if(lay.classList.contains('col')){ layers[r.dataset.laytoggle]=true; persist(); lay.classList.remove('col'); mark(); }
        else { const i2=rs.indexOf(r); const kid=rs.slice(i2+1).find(x=>lay.contains(x)); if(kid){ cur=rs.indexOf(kid); mark(); } }
        return; }
      // Favoriten-Ordner-Header
      if(r.dataset.grptoggle){ const g=r.closest('.fm-grp'); ev.preventDefault();
        if(g.classList.contains('col')){ favFolderToggle(r.dataset.grptoggle); rerender('G:'+r.dataset.grptoggle); }
        else { const i2=rs.indexOf(r); const kid=rs.slice(i2+1).find(x=>g.contains(x)); if(kid){ cur=rs.indexOf(kid); mark(); } }
        return; }
      // Mount-Header: Tree laden/auf, sonst ins erste Kind
      if(r.classList.contains('fm-mount-h')){ ev.preventDefault();
        if(!r.classList.contains('fm-exp')){ const key=rowKey(r); _toggleMtree(r).then(()=>moveTo(key)); }
        else { const mn=r.closest('.fm-mount'); const i2=rs.indexOf(r); const kid=rs.slice(i2+1).find(x=>mn.contains(x)); if(kid){ cur=rs.indexOf(kid); mark(); } }
        return; }
      // Tree-Unterordner mit has_sub
      if(r.classList.contains('fm-tdir')){ const sub=r.parentElement.querySelector(':scope > .fm-tree');
        const hasSub=!r.querySelector('.fm-chev').classList.contains('fm-chev-none');
        if(hasSub){ ev.preventDefault();
          if(!sub.classList.contains('open')){ const key=rowKey(r); _toggleMtree(r, sub).then(()=>moveTo(key)); }
          else { const i2=rs.indexOf(r); const kid=rs.slice(i2+1).find(x=>sub.contains(x)); if(kid){ cur=rs.indexOf(kid); mark(); } }
        }
        return; }
      return;
    }

    // ── ← : zuklappen ODER zum Eltern-Header aufsteigen ──────────────────────────────────
    if(k==='ArrowLeft'){
      if(!r) return;
      if(r.dataset.laytoggle){ const lay=r.closest('.fm-layer');
        if(!lay.classList.contains('col')){ ev.preventDefault(); layers[r.dataset.laytoggle]=false; persist(); lay.classList.add('col'); mark(); }
        return; }
      if(r.dataset.grptoggle){ const g=r.closest('.fm-grp');
        if(!g.classList.contains('col')){ ev.preventDefault(); favFolderToggle(r.dataset.grptoggle); rerender('G:'+r.dataset.grptoggle); }
        else { ev.preventDefault(); const lay=g.closest('.fm-layer'); const h=lay.querySelector(':scope > .fm-layer-h'); cur=rs.indexOf(h); mark(); }   // Ordner zu → hoch zur Schicht
        return; }
      if(r.classList.contains('fm-mount-h')){ const mn=r.closest('.fm-mount');
        if(r.classList.contains('fm-exp')){ ev.preventDefault(); _toggleMtree(r); moveTo(rowKey(r)); }
        else { ev.preventDefault(); const lay=mn.closest('.fm-layer'); cur=rs.indexOf(lay.querySelector(':scope > .fm-layer-h')); mark(); }   // hoch zur Mount-Schicht
        return; }
      // Tree-Knoten oder normale Kind-Zeile → zum nächsthöheren Header/Eltern springen
      ev.preventDefault();
      const sub=r.classList.contains('fm-tdir') ? r.parentElement.querySelector(':scope > .fm-tree') : null;
      if(sub && sub.classList.contains('open')){ _toggleMtree(r, sub); moveTo(rowKey(r)); return; }
      const parentHeader = r.closest('.fm-tnode')?.parentElement?.closest('.fm-tnode')?.querySelector(':scope > .fm-tdir')
        || r.closest('.fm-mount')?.querySelector(':scope > .fm-mount-h')
        || r.closest('.fm-grp')?.querySelector(':scope > .fm-grp-h')
        || r.closest('.fm-layer')?.querySelector(':scope > .fm-layer-h');
      const pix=rs.indexOf(parentHeader); if(pix>=0){ cur=pix; mark(); }
      return;
    }

    // ── Enter : Header togglen · Sprung-Zeile anspringen · Convenience-Aktion ausführen ──
    if(k==='Enter'){ ev.preventDefault(); if(!r) return;
      if(r.dataset.laytoggle){ const lay=r.closest('.fm-layer'); layers[r.dataset.laytoggle]=!(layers[r.dataset.laytoggle]!==false); persist(); lay.classList.toggle('col', layers[r.dataset.laytoggle]===false); mark(); }
      else if(r.dataset.grptoggle){ favFolderToggle(r.dataset.grptoggle); rerender('G:'+r.dataset.grptoggle); }
      else if(r.dataset.jump!=null){ const [root,...p]=r.dataset.jump.split('|'); jump(root, p.join('|')); }
      else if(r.dataset.act){ runFmAction(r.dataset.act); }
      return; }

    // ── F2 umbenennen · Entf löschen (Favorit/Ordner) ───────────────────────────────────
    if(k==='F2'){ if(!r) return;
      if(r.classList.contains('fm-fav')){ ev.preventDefault(); r.querySelector('[data-favren]').click(); }
      else if(r.dataset.grptoggle){ ev.preventDefault(); r.querySelector('[data-grpren]')?.click(); }
      return; }
    if(k==='Delete'){ if(!r) return;
      if(r.classList.contains('fm-fav')){ ev.preventDefault(); r.querySelector('[data-favdel]').click(); }
      else if(r.dataset.grptoggle){ ev.preventDefault(); r.querySelector('[data-grpdel]')?.click(); }
      return; }
  };

  // Convenience-Aktionen unten — per Maus-Klick UND Tastatur (Enter auf der fokussierten
  // Zeile, siehe q.onkeydown oben) erreichbar; eine Funktion für beide Wege (DRY).
  async function runFmAction(a){
    if(a==='add'){ if(cmdFavAdd(t.root, t.path)){ layers.fav=true; persist(); } render(); if(typeof TREE!=='undefined'&&TREE.open) renderTree(); }
    else if(a==='newfolderfs'){ await _newFolderFavInline(); }
    else if(a==='newgroup'){ const id=favFolderAdd('Neuer Ordner'); layers.fav=true; persist(); await render();
      const lbl=list.querySelector(`.fm-grp[data-grp="${id}"] [data-grplabel]`); if(lbl) _inlineEdit(lbl, (val)=>{ if(val) favFolderRename(id, val); render(); }); }
  }
  m.querySelectorAll('.fm-actions .fm-row').forEach(r=>r.onclick=()=>{
    runFmAction(r.dataset.act);
  });
  // Neuen FS-Ordner anlegen + merken — inline (kein blockierendes prompt)
  async function _newFolderFavInline(){
    const nm=await _askInline('Name des neuen Ordners (wird angelegt + gemerkt):'); if(!nm) return;
    const rel=(t.path?t.path+'/':'')+nm;
    try{ await _fsPost('mkdir', {root:t.root, path:rel}); }
    catch(err){ return toast('⚠️','Ordner fehlgeschlagen', ''+err, null,null,true); }
    cmdFavAdd(t.root, rel); cmdLoad(i); if(typeof TREE!=='undefined'&&TREE.open) renderTree();
    layers.fav=true; persist(); render(); toast('📂','Angelegt + gemerkt', nm, null,null,false);
  }

  render();
}
// Kleiner Inline-Prompt im Strg+D-Cockpit (statt blockierendem window.prompt). Promise<string|null>.
function _askInline(label){
  return new Promise(res=>{
    const box=document.querySelector('#fav-menu .fm-actions'); if(!box){ res(prompt(label)); return; }
    const row=document.createElement('div'); row.className='fm-ask';
    row.innerHTML=`<span class="fm-ic">✎</span><input class="fm-ask-in" placeholder="${esc(label)}" spellcheck="false">`;
    box.prepend(row); const inp=row.querySelector('input'); inp.focus();
    let done=false; const fin=(v)=>{ if(done) return; done=true; row.remove(); res(v); };
    inp.onkeydown=(ev)=>{ ev.stopPropagation();
      if(ev.key==='Enter'){ ev.preventDefault(); fin(inp.value.trim()||null); }
      else if(ev.key==='Escape'){ ev.preventDefault(); fin(null); } };
    inp.onblur=()=>fin(inp.value.trim()||null);
  });
}
// Glyph für einen Mount-Root: Cloud/USB/Provider/Heimat — visuell unterscheidbar.
function _mountGlyph(r){
  if(r.label){ const g=r.label.trim()[0]; if(g && g.codePointAt(0)>0x2000) return g; }  // Label trägt schon ein Emoji
  return ({orko_data:'🏠', orko:'📦', inbox:'☁', outbox:'☁', tmp:'🗂', nextcloud:'☁'}[r.key]) || '📂';
}
// Favorit per Index entfernen (aus dem Strg+D-Menü).
function cmdFavDelete(idx){
  const f=favs(); if(idx<0||idx>=f.length) return;
  f.splice(idx,1); setFavs(f);
  if(typeof TREE!=='undefined' && TREE.open) renderTree();
}
async function cmdNewFolderFav(i){
  const t=tab(i); const n=prompt('Name des neuen Ordners (wird angelegt + als Favorit gemerkt):'); if(!n) return;
  const rel=(t.path?t.path+'/':'')+n;
  try{ await _fsPost('mkdir', {root:t.root, path:rel}); }
  catch(err){ return toast('⚠️','Ordner fehlgeschlagen', ''+err, null,null,true); }
  cmdFavAdd(t.root, rel); cmdLoad(i); if(TREE.open) renderTree();
  toast('📁','Angelegt + gemerkt', n, null,null,false);
}
// Undo letzte Datei-Operation (Strg+Z) — Delete aus Trash, Move/Rename zurück
async function cmdUndo(){
  const r=await fetch(`${ROOT}/api/fs/undo`,{method:'POST'});
  if(!r.ok){ let m='HTTP '+r.status; try{ m=(await r.json()).detail||m; }catch(e){}
    toast('↩️','Nichts rückgängig', ''+m, null,null,true); return; }
  const d=await r.json();
  cmdLoad(0); cmdLoad(1);
  toast('↩️','Rückgängig', d.desc||'', null,null,false);
}
// KI-Zusammenfassung einer Provider-Entität (Rechtsklick → Orko: zusammenfassen)
async function cmdProvSummarize(i, e){
  const t=tab(i);
  const scrim=$('#scrim'), body=$('#panel-body');
  if(!scrim||!body){ toast('⚠️','Panel fehlt','',null,null,true); return; }
  scrim.classList.add('open');
  body.innerHTML=`<h2>🔮 Orko fasst zusammen…</h2><div class="pst">${esc(e.name)}</div>
    <div class="casting"><div class="ring"></div>liest die CRM-Daten…</div>`;
  try{
    const fd=new FormData(); fd.append('root',t.root); fd.append('path',e.rel);
    const r=await fetch(`${ROOT}/api/provider/summarize`,{method:'POST',body:fd});
    if(!r.ok) throw new Error((await r.json()).detail||r.status);
    const d=await r.json();
    const html=(typeof mdToHtml==='function')?mdToHtml(d.summary):esc(d.summary).replace(/\n/g,'<br>');
    body.innerHTML=`<h2>🔮 ${esc(e.name)}</h2>
      <div class="md-render">${html}</div>
      <button class="cast" onclick="$('#scrim').classList.remove('open')">Schließen</button>`;
  }catch(err){
    body.innerHTML=`<h2>⚠️ Fehlgeschlagen</h2><div class="errbox">${esc(''+err)}</div>
      <button class="cast" onclick="$('#scrim').classList.remove('open')">Schließen</button>`;
  }
}
// Killer-Feature A: Natursprache → Tool-Kette. „Beschreib was du willst" → KI plant, du gibst frei.
async function cmdPipelineAsk(i, e){
  const t=tab(i);
  document.querySelector('#pipe-ask')?.remove();
  const m=document.createElement('div'); m.id='pipe-ask'; m.className='orko-ask';
  m.innerHTML=`<div class="oa-box" style="width:min(560px,94vw)">
    <div class="oa-h"><span>🪄 Orko-Pipeline</span><small>${esc(e?e.name:t.path||t.root)}</small></div>
    <div id="pipe-body" style="padding:4px 2px">
      <div class="oa-ask-block">
        <label class="oa-ask-lbl">Was soll mit ${e?'der Datei':'dem Ordner'} passieren? <span>Orko baut die Tool-Kette</span></label>
        <textarea class="oa-ask" id="pipe-in" placeholder="z.B. 'mach das PDF durchsuchbar und dann kleiner' · 'Bild als WebP unter 200KB' · 'Video komprimieren und Audio extrahieren'"></textarea>
      </div>
      <div id="pipe-plan"></div>
    </div>
    <div class="oa-bar"><button class="oa-x" id="pipe-x">Schließen</button><span class="oa-sp"></span>
      <button class="oa-send" id="pipe-go">🪄 Plan erstellen</button></div></div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); }; $('#pipe-x').onclick=()=>m.remove();
  const inp=$('#pipe-in'); inp.focus();
  attachVoiceToField(inp, ()=>({root:t.root, path:e?e.rel:t.path}));
  let curPlan=null;
  const plan=async()=>{
    const q=inp.value.trim(); if(!q) return;
    $('#pipe-plan').innerHTML='<div class="casting"><div class="ring"></div>Orko plant die Tool-Kette…</div>';
    try{
      const fd=new FormData(); fd.append('root',t.root); fd.append('path',e?e.rel:t.path); fd.append('instruction',q);
      const d=await (await fetch(`${ROOT}/api/pipeline/plan`,{method:'POST',body:fd})).json();
      curPlan=d;
      if(!d.steps||!d.steps.length){ $('#pipe-plan').innerHTML=`<div class="oa-hint">${esc(d.summary||'Kein passender Plan.')}</div>`; return; }
      $('#pipe-plan').innerHTML=`<div class="pipe-sum">${esc(d.summary||'')}</div>
        <div class="pipe-steps">${d.steps.map((s,n)=>`<div class="pipe-step"><span class="pipe-n">${n+1}</span><span class="pipe-ic">${s.icon}</span><span class="pipe-t">${esc(s.title)}<small>${esc(s.why||'')}</small></span></div>`).join('<div class="pipe-arrow">↓</div>')}</div>`;
      $('#pipe-go').textContent='▶ Ausführen'; $('#pipe-go').onclick=run;
    }catch(err){ $('#pipe-plan').innerHTML=`<div class="errbox">${esc(''+err)}</div>`; }
  };
  const run=async()=>{
    if(!curPlan||!curPlan.steps.length || !e) return;
    m.remove();
    toast('🪄','Pipeline läuft', `${curPlan.steps.length} Schritte`, null,null,true);
    // Schrittweise auf der Datei ausführen (jeder Schritt = sein Ergebnis; echtes Output→Input-Chaining = Backlog)
    for(const s of curPlan.steps){ cmdToTool(s.tool, i, e); await new Promise(r=>setTimeout(r,400)); }
  };
  $('#pipe-go').onclick=plan;
  inp.onkeydown=(ev)=>{ ev.stopPropagation(); if(ev.key==='Enter'&&(ev.ctrlKey||ev.metaKey)){ ev.preventDefault(); plan(); } };
}
// Ordner-Tool: arbeitet auf dem Ordner-Pfad (kein Upload). Felder (außer Ordner) per Modal abfragen.
async function cmdDirTool(toolId, i, e){
  const t=tab(i); const tool=TOOLS.find(x=>x.id===toolId);
  if(!tool){ toast('ℹ️','Nicht verfügbar', toolId, null,null,true); return; }
  if(t.root.startsWith('prov_')){ toast('🔗','Nicht für externe Quellen','',null,null,true); return; }
  const dirRel = e ? e.rel : t.path;
  window.cmdOutTarget = {root:t.root, path:dirRel};
  // Extra-Felder (ohne das 'image'/Datei-Feld)? → Modal; sonst direkt ausführen.
  const extra=(tool.fields||[]).filter(f=>f.type!=='file');
  if(extra.length){
    openTool(tool, {});
    // Ordner-Pfad als verstecktes src_root/src_path mitgeben (Modal sendet es mit)
    window.cmdDirInput = {root:t.root, path:dirRel};
    return;
  }
  // kein Feld → direkt mit Progress-Toast
  const prog=toast('⏳', tool.title+'…', dirRel.split('/').pop()||t.root, null,null,false);
  try{
    const fd=new FormData(); fd.append('tool',toolId);
    fd.append('src_root',t.root); fd.append('src_path',dirRel);
    fd.append('out_root',t.root); fd.append('out_path',dirRel);
    const r=await fetch(`${ROOT}/api/render`,{method:'POST',body:fd});
    const d=await r.json(); prog?.remove();
    if(d.job_id){ if(typeof trackJob==='function') trackJob(d.job_id, tool.title, null);
      if(typeof addDockJob==='function') addDockJob(d.job_id, tool.icon||'🛠️', tool.title); }
    else throw new Error(d.detail||'kein Job');
  }catch(err){ prog?.remove(); toast('⚠️', tool.title+' fehlgeschlagen', ''+err, null,null,true); }
}
// Zwei Dateien vergleichen (TC-Idiom): {other} mit der Cursor-Datei des ANDEREN Panes vorbefüllen.
async function cmdFileDiff(i, e){
  const t=tab(i), other=tab(1-i);
  const tool=TOOLS.find(x=>x.id==='file_diff');
  if(!tool){ toast('ℹ️','Nicht verfügbar','file_diff',null,null,true); return; }
  // Cursor-Datei im anderen Pane als Default (root:relpath); falls Ordner/leer → user wählt im Modal
  let pre='';
  const oe = other && other.entries && other.entries[other.cur];
  if(oe && !oe.dir && !oe.up && other.root && !other.root.startsWith('prov_')) pre = other.root+':'+oe.rel;
  window.cmdOutTarget = {root:t.root, path:t.path};
  const file=await cmdFetchFile(t.root, e);
  openTool(tool, {other: pre});
  const inp=$('#panel-body input[type=file]');
  if(inp && file){ const dt=new DataTransfer(); dt.items.add(file); inp.files=dt.files;
    const z=inp.closest('.dz'); if(z){ z.classList.add('has'); showFiles(z, inp.files, '📎 '); } }
}
// Killer-Feature: Ordner-Steckbrief (Magic-Bytes + KI). Rechtsklick Ordner → Orko analysiert.
async function cmdFolderSteckbrief(i, e){
  const t=tab(i);
  const scrim=$('#scrim'), body=$('#panel-body');
  if(!scrim||!body){ toast('⚠️','Panel fehlt','',null,null,true); return; }
  scrim.classList.add('open');
  body.innerHTML=`<h2>🔮 Ordner-Steckbrief</h2><div class="pst">${esc(e.name)}</div>
    <div class="casting"><div class="ring"></div>Orko liest die echten Dateitypen (Magic-Bytes)…</div>`;
  try{
    const fd=new FormData(); fd.append('root',t.root); fd.append('path',e.rel);
    const r=await fetch(`${ROOT}/api/folder/steckbrief`,{method:'POST',body:fd});
    if(!r.ok) throw new Error((await r.json()).detail||r.status);
    const d=await r.json();
    const f=d.facts||{};
    const typen=Object.entries(f.typen||{}).map(([k,v])=>`${v}× ${k}`).join(' · ');
    const md=(typeof mdToHtml==='function')?mdToHtml(d.steckbrief):esc(d.steckbrief).replace(/\n/g,'<br>');
    body.innerHTML=`<h2>🔮 ${esc(e.name)}</h2>
      <div class="oa-facts" style="margin-bottom:12px">📂 ${f.datei_anzahl||0} Dateien · ${esc(typen||'leer')}${f.typ_diskrepanzen&&f.typ_diskrepanzen.length?` · ⚠ ${f.typ_diskrepanzen.length} Typ-Diskrepanz(en)`:''}</div>
      <div class="md-render">${md}</div>
      <button class="cast" onclick="$('#scrim').classList.remove('open')">Schließen</button>`;
  }catch(err){
    body.innerHTML=`<h2>⚠️ Fehlgeschlagen</h2><div class="errbox">${esc(''+err)}</div>
      <button class="cast" onclick="$('#scrim').classList.remove('open')">Schließen</button>`;
  }
}
// Ordnergröße rekursiv berechnen (Total-Commander Strg+Space)
async function cmdFolderSize(i, e){
  const t=tab(i);
  if(t.root.startsWith('prov_')){
    return toast('🔗','Nicht verfügbar','Ordnergröße gibt es nur im echten Dateisystem, nicht in externen Quellen.',null,null,true);
  }
  toast('📐','Berechne…', e.name, null,null,true);
  try{
    const d=await (await fetch(`${ROOT}/api/fs/du?root=${t.root}&path=${encodeURIComponent(e.rel)}`)).json();
    toast('📐', fmtSize(d.bytes), `${e.name} · ${d.files} Datei(en)${d.capped?' (Limit erreicht)':''}`, null,null,false);
  }catch(err){ toast('⚠️','Fehler', ''+err, null,null,true); }
}
// Multi-Rename-Tool (Total-Commander-Stil): Muster [N]=Name [C]/[C3]=Zähler [E]=Endung + Suchen/Ersetzen, Live-Vorschau
function cmdMultiRename(i){
  const t=tab(i);
  let items=[...t.sel].map(ix=>t.entries[ix]).filter(e=>e&&!e.up&&!e.dir);
  if(!items.length && t.cur!=null && t.entries[t.cur] && !t.entries[t.cur].dir) items=[t.entries[t.cur]];
  if(!items.length){ toast('ℹ️','Nichts gewählt', 'Dateien markieren (Strg+Klick / Strg++)', null,null,true); return; }
  if($('#mr-modal')) $('#mr-modal').remove();
  const hasImg=items.some(e=>e.kind==='image');
  const el=document.createElement('div'); el.id='mr-modal'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box mr-box">
    <div class="oa-h"><span>✎ Mehrfach umbenennen</span><small>${items.length} Datei(en)</small></div>
    <div class="mr-tabs">
      <button class="mr-tab on" data-mode="pattern">⚙ Muster / RegEx</button>
      <button class="mr-tab" data-mode="ai"${hasImg?'':' disabled title="nur für Bilder"'}>✨ Orko (nach Inhalt)</button>
    </div>
    <div class="mr-form" id="mr-pane-pattern">
      <label>Muster <input id="mr-pat" value="[N]" placeholder="[N] [C2] [E]"></label>
      <label>Suchen <input id="mr-find" placeholder="(Text)"></label>
      <label>Ersetzen <input id="mr-repl" placeholder="(durch)"></label>
      <label>Zähler ab <input id="mr-start" type="number" value="1" style="width:64px"></label>
    </div>
    <div class="mr-ai" id="mr-pane-ai" hidden>
      <label class="mr-ai-l">Orkos Auftrag
        <input id="mr-instr" placeholder="z.B. 'benenne nach Motiv' · 'Hunde als hund_NN, Rest unverändert' · 'Ort + Datum'"></label>
      <button class="oa-x" id="mr-ask">✨ Orko schauen lassen</button>
      <span class="mr-ai-hint">Orko sieht jedes Bild an und schlägt Namen vor — du prüfst unten, bevor umbenannt wird.</span>
    </div>
    <div class="mr-legend" id="mr-legend">[N]=Name · [C]/[C3]=Zähler · [E]=Endung · Suchen/Ersetzen wirkt auf [N]</div>
    <div class="mr-preview" id="mr-prev"></div>
    <div class="oa-bar"><button class="oa-x" id="mr-x">Abbrechen</button><button class="oa-send" id="mr-do">▸ Umbenennen</button></div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  overlayEsc(el, ()=>el.remove());
  $('#mr-x').onclick=()=>el.remove();
  let mode='pattern', aiRows=null;
  el.querySelectorAll('.mr-tab').forEach(b=>b.onclick=()=>{ if(b.disabled) return;
    mode=b.dataset.mode; el.querySelectorAll('.mr-tab').forEach(x=>x.classList.toggle('on',x===b));
    $('#mr-pane-pattern').hidden=mode!=='pattern'; $('#mr-pane-ai').hidden=mode!=='ai';
    $('#mr-legend').hidden=mode!=='pattern'; renderPrev(); });
  $('#mr-instr')&&($('#mr-instr').onkeydown=e=>{ e.stopPropagation(); if(e.key==='Enter') $('#mr-ask').click(); });
  $('#mr-ask')&&($('#mr-ask').onclick=async()=>{
    const imgs=items.filter(e=>e.kind==='image');
    $('#mr-prev').innerHTML='<div class="casting"><div class="ring"></div>Orko schaut sich '+imgs.length+' Bild(er) an…</div>';
    const fd=new FormData(); fd.append('root',t.root); fd.append('instruction',$('#mr-instr').value);
    fd.append('paths', JSON.stringify(imgs.map(e=>e.rel)));
    try{ const r=await fetch(`${ROOT}/api/fs/ai-rename`,{method:'POST',body:fd});
      if(!r.ok){ const er=await r.json().catch(()=>({})); throw new Error(er.detail||er.error||('HTTP '+r.status)); }
      const d=await r.json();
      aiRows=d.suggestions.filter(s=>s.newname).map(s=>({path:s.path, old:s.old, newname:s.newname}));
      renderPrev();
      if(!aiRows.length) $('#mr-prev').innerHTML='<div class="mr-empty">Orko hat keine passenden Bilder gefunden.</div>';
    }catch(e){ $('#mr-prev').innerHTML=`<div class="errbox">KI-Benennung fehlgeschlagen: ${esc(''+(e.message||e))}</div>`; }
  });
  const calc=()=>{
    const pat=$('#mr-pat').value, find=$('#mr-find').value, repl=$('#mr-repl').value, start=parseInt($('#mr-start').value)||1;
    return items.map((e,n)=>{
      const dot=e.name.lastIndexOf('.'); const base=dot>0?e.name.slice(0,dot):e.name; const ext=dot>0?e.name.slice(dot+1):'';
      let nm = find ? base.split(find).join(repl) : base;
      let out = pat.replace(/\[N\]/g, nm).replace(/\[E\]/g, ext)
        .replace(/\[C(\d*)\]/g, (_,d)=>String(start+n).padStart(d?+d:0,'0'));
      if(/\[E\]/.test(pat)===false && ext) out += '.'+ext;   // Endung erhalten, wenn nicht explizit gesetzt
      return {path:e.rel, old:e.name, newname:out};
    });
  };
  const curRows=()=> mode==='ai' ? (aiRows||[]) : calc();
  const renderPrev=()=>{ const rows=curRows();
    if(mode==='ai' && !rows.length){ $('#mr-prev').innerHTML='<div class="mr-empty">Noch keine KI-Vorschläge — Auftrag eingeben + „Orko schauen lassen".</div>'; return; }
    $('#mr-prev').innerHTML=rows.map(r=>`<div class="mr-row"><span class="mr-o">${esc(r.old)}</span><span class="mr-arr">→</span><span class="mr-n">${esc(r.newname)}</span></div>`).join(''); };
  el.querySelectorAll('.mr-form input').forEach(inp=>{ inp.oninput=renderPrev; inp.onkeydown=e=>e.stopPropagation(); });
  renderPrev();
  $('#mr-do').onclick=async()=>{
    const rows=curRows().map(r=>({path:r.path, newname:r.newname}));
    if(!rows.length){ toast('ℹ️','Nichts zu tun', mode==='ai'?'Erst Orko schauen lassen':'', null,null,true); return; }
    const fd=new FormData(); fd.append('root',t.root); fd.append('pairs',JSON.stringify(rows));
    const r=await fetch(`${ROOT}/api/fs/batch-rename`,{method:'POST',body:fd});
    if(!r.ok){ let m='HTTP '+r.status; try{ m=(await r.json()).detail||m; }catch(e){} toast('⚠️','Fehlgeschlagen', ''+m, null,null,true); return; }
    const d=await r.json(); el.remove(); cmdLoad(i);
    toast('✎','Umbenannt', d.renamed+' Datei(en)', null,null,false);
  };
}
// Strg++ / Strg+- — Selektion per Glob-Muster (*.png …)
function cmdSelectPattern(i, add){
  const t=tab(i);
  const pat=prompt((add?'Markieren':'Demarkieren')+' — Muster (z.B. *.png, foto*, *):', '*.png');
  if(pat==null) return;
  // Glob → RegExp (nur * und ? unterstützt, injection-frei da kein eval)
  const rx=new RegExp('^'+pat.trim().replace(/[.+^${}()|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.')+'$','i');
  let n=0;
  t.entries.forEach((e,ix)=>{ if(e.up||e.dir) return; if(rx.test(e.name)){ add?t.sel.add(ix):t.sel.delete(ix); n++; } });
  cmdRender(i);
  toast(add?'✓':'○', (add?'Markiert':'Demarkiert'), n+' Datei(en) · '+pat, null,null,false);
}
// Esc-Schließen für Custom-Overlays (orko-ask/agent-spawn/up-modal) — fokus-unabhängig, selbst-aufräumend
function overlayEsc(el, closeFn){
  const h=(ev)=>{ if(ev.key==='Escape'){ ev.stopImmediatePropagation();
    if(closeFn()!==false){ document.removeEventListener('keydown', h, true); } } };
  document.addEventListener('keydown', h, true);
  // wenn das Overlay anderweitig entfernt wird, Listener auch lösen
  const obs=new MutationObserver(()=>{ if(!document.body.contains(el)){ document.removeEventListener('keydown', h, true); obs.disconnect(); } });
  obs.observe(document.body, {childList:true});
}
// Externer Sprung (z.B. aus der Render-Queue): aktiven Pane in root/path öffnen
function cmdGoTo(root, path){
  const t=tab(CMD.active); t.root=root; t.path=path||''; t.cur=0; t.sel=new Set();
  cmdLoad(CMD.active);
}
// Alle Bilder des Pane (in Anzeige-Reihenfolge) für die Diashow → [{root,rel}]
function cmdImageList(i){
  const t=tab(i);
  return (t.entries||[]).filter(e=>!e.up && e.kind==='image').map(e=>({root:t.root, rel:e.rel}));
}
function cmdOpenEntry(i,e){
  const t=tab(i);
  if(e.up){ cmdGoUp(i); return; }     // ".." = eine Ebene hoch, Cursor auf den Herkunfts-Ordner
  if(e.dir){ cmdGo(i, e.rel); return; }
  // Bild → photo-Viewer (Foto-Cockpit W1, SSOT): Pixel-Viewer/EXIF/Histogramm/Rating/KI.
  // Auch Provider-Bilder (prov_, read-only): der Viewer lädt Meta defensiv, schreibt nur auf Aktion.
  if(e.kind==='image'){ cmdOpenPhotoTab(i, t.root, e.rel, cmdImageList(i)); }
  // Markdown → editor-Tab IM Pane (Default, weiterarbeiten im anderen Pane). Provider=read-only→Modal.
  else if(e.name.toLowerCase().endsWith('.md') && !t.root.startsWith('prov_')){ cmdOpenEditorTab(i, t.root, e.rel); }
  else if(e.kind==='text'||e.kind==='pdf'){ cmdView(i, e); }    // anderer Text/PDF: Viewer-Modal
  else { window.open(`${ROOT}/api/fs/raw?root=${t.root}&path=${encodeURIComponent(e.rel)}`,'_blank'); }
}

// ── Commander-eigener Viewer/Editor (Tron-Terminal) — ersetzt das alte "Dateien"-Modal ──
// ═══════════ SPLIT-EDITOR + ORKO-COMPANION (W1-W3) ═══════════
let cmdViewMDE=null, cvDirty=false, _cvRt=0;
function cvSchedule(fn){ if(_cvRt) return; _cvRt=requestAnimationFrame(()=>{ _cvRt=0; fn(); }); }
function mdeCM(){ return cmdViewMDE?cmdViewMDE.codemirror:null; }
function cvVal(){ return cmdViewMDE?cmdViewMDE.value():($('#cv-edit')?$('#cv-edit').value:''); }

// ══════════ Voice → Text (Whisper OVH + Orko-Veredelung), wiederverwendbar ══════════
// attachVoice(btn, opts): btn = Mic-Button-Element. opts:
//   getCtx()    -> {root, path, selection}   (Folder-Kontext + markierter Text)
//   insert(txt) -> fügt den fertigen Text ein (an Cursor / über Selektion)
// Aufnahme via MediaRecorder; Popup mit Veredeln-Toggle + optionaler Anweisung; wiederholbar.
const VOICE={rec:null, chunks:[], stream:null, btn:null, opts:null, active:false};

async function voiceToggle(btn, opts){
  if(VOICE.active){ voiceStop(); return; }
  if(!navigator.mediaDevices?.getUserMedia){ toast('🎙','Kein Mikrofon','Browser erlaubt keine Audio-Aufnahme.',null,null,true); return; }
  try{ VOICE.stream=await navigator.mediaDevices.getUserMedia({audio:true}); }
  catch(e){ toast('🎙','Mikrofon verweigert','Bitte Mikrofon-Zugriff erlauben.',null,null,true); return; }
  VOICE.chunks=[]; VOICE.btn=btn; VOICE.opts=opts; VOICE.active=true;
  btn.classList.add('rec');
  const mime=MediaRecorder.isTypeSupported('audio/webm;codecs=opus')?'audio/webm;codecs=opus':'audio/webm';
  VOICE.rec=new MediaRecorder(VOICE.stream, {mimeType:mime});
  VOICE.rec.ondataavailable=(e)=>{ if(e.data.size) VOICE.chunks.push(e.data); };
  VOICE.rec.onstop=()=>voiceProcess();
  VOICE.rec.start();
  voicePopup(btn);   // Live-Popup mit Stop + Optionen
}
function voiceStop(){
  if(VOICE.rec && VOICE.rec.state!=='inactive') VOICE.rec.stop();
  VOICE.stream?.getTracks().forEach(t=>t.stop());
  VOICE.active=false; VOICE.btn?.classList.remove('rec');
}
function voicePopup(btn){
  document.querySelector('.voice-pop')?.remove();
  const refine=localStorage.getItem('voiceRefine')!=='0';
  const p=document.createElement('div'); p.className='voice-pop';
  p.innerHTML=`
    <div class="vp-rec"><span class="vp-dot"></span>Aufnahme läuft… <button class="vp-stop" id="vp-stop">■ Fertig</button></div>
    <label class="vp-tog"><input type="checkbox" id="vp-refine" ${refine?'checked':''}> von Orko glätten/formulieren</label>
    <input class="vp-instr" id="vp-instr" placeholder="optionale Anweisung (z.B. als Stichpunkte, förmlich)…">
    <div class="vp-status" id="vp-status"></div>`;
  document.body.appendChild(p);
  const r=btn.getBoundingClientRect();
  p.style.top=(r.bottom+6)+'px'; p.style.left=Math.max(8, Math.min(r.left, innerWidth-p.offsetWidth-8))+'px';
  $('#vp-stop').onclick=()=>voiceStop();
  $('#vp-refine').onchange=(e)=>localStorage.setItem('voiceRefine', e.target.checked?'1':'0');
}
async function voiceProcess(){
  const pop=document.querySelector('.voice-pop'); const st=$('#vp-status');
  if(st) st.innerHTML='<span class="vp-spin"></span>transkribiere…';
  const refine=$('#vp-refine')?$('#vp-refine').checked:true;
  const instr=$('#vp-instr')?$('#vp-instr').value.trim():'';
  const ctx=VOICE.opts?.getCtx?.()||{};
  const blob=new Blob(VOICE.chunks, {type:'audio/webm'});
  const fd=new FormData();
  fd.append('audio', blob, 'voice.webm');
  fd.append('refine', refine?'1':'0');
  if(instr) fd.append('instruction', instr);
  if(ctx.selection) fd.append('selection', ctx.selection);
  if(ctx.root) fd.append('root', ctx.root);
  if(ctx.path) fd.append('path', ctx.path||'');
  try{
    const r=await fetch(`${ROOT}/api/voice/transcribe`, {method:'POST', body:fd});
    if(!r.ok) throw new Error((await r.json()).detail||r.status);
    const d=await r.json();
    if(!d.text){ if(st) st.textContent='(nichts erkannt)'; return; }
    VOICE.opts.insert(d.text);
    pop?.remove();
    toast('🎙','Eingefügt', d.refined?'von Orko formuliert':'Roh-Transkript', null,null,false);
  }catch(err){ if(st) st.textContent='Fehler: '+err; }
}

// Generisch: Mic-Button an eine <textarea> heften (große Freitext-Felder). ctxFn()->{root,path}.
// insert schreibt an die Cursor-Position (oder über Selektion) der Textarea. DRY auf voiceToggle.
function attachVoiceToField(ta, ctxFn){
  if(!ta || ta.dataset.voiceWired) return; ta.dataset.voiceWired='1';
  let wrap=ta.parentElement;
  if(!wrap.classList.contains('voice-field')){
    wrap=document.createElement('div'); wrap.className='voice-field';
    ta.parentNode.insertBefore(wrap, ta); wrap.appendChild(ta);
  }
  const btn=document.createElement('button');
  btn.type='button'; btn.className='voice-mic'; btn.title='Diktieren (Whisper + Orko formuliert)';
  btn.textContent='🎙'; wrap.appendChild(btn);
  btn.onclick=(ev)=>{ ev.preventDefault(); voiceToggle(btn, {
    getCtx:()=>{ const c=(ctxFn&&ctxFn())||{}; const s=ta.selectionStart, e=ta.selectionEnd;
      return {root:c.root, path:c.path||'', selection:(s!=null&&e!=null&&e>s)?ta.value.slice(s,e):''}; },
    insert:(txt)=>{ const s=ta.selectionStart??ta.value.length, e=ta.selectionEnd??s;
      ta.value=ta.value.slice(0,s)+txt+ta.value.slice(e);
      ta.dispatchEvent(new Event('input',{bubbles:true})); ta.focus();
      ta.selectionStart=ta.selectionEnd=s+txt.length; }
  }); };
}

async function cmdView(i, e, mode){
  const t=tab(i);
  const raw=`${ROOT}/api/fs/raw?root=${t.root}&path=${encodeURIComponent(e.rel)}`;
  let ov=$('#cmd-view'); if(ov) cmdViewClose();
  ov=document.createElement('div'); ov.id='cmd-view'; ov.className='cmd-view'; document.body.appendChild(ov);
  // PDF: eingebettet
  if(e.kind==='pdf'){ ov.dataset.layout='view';
    ov.innerHTML=`<div class="cv-bar"><span class="cv-title">📕 ${esc(e.name)}</span><span class="cv-sp"></span>
      <button class="cv-btn" data-act="ext">↗ Tab</button><button class="cv-btn cv-x" data-act="close">✕</button></div>
      <div class="cv-frame-wrap">
        <div class="cv-loading" id="cv-loading"><div class="ring"></div><span>PDF wird geladen…</span></div>
        <iframe class="cv-frame" id="cv-frame"></iframe>
      </div>`;
    ov._ctx={i,e,raw}; cmdViewWire();
    const ifr=$('#cv-frame');
    ifr.onload=()=>{ const l=$('#cv-loading'); if(l) l.style.display='none'; };
    ifr.src=raw;   // erst onload-Handler, dann src setzen (sonst Race bei Cache-Hit)
    return;
  }
  let content='';
  try{ content=await (await fetch(`${ROOT}/api/fs/text?root=${t.root}&path=${encodeURIComponent(e.rel)}`)).json().then(d=>d.text||d.content||''); }
  catch(err){ content='(konnte Datei nicht laden: '+err+')'; }
  const isMd=e.name.toLowerCase().endsWith('.md');
  const isProv=t.root.startsWith('prov_');   // Provider-Dateien sind read-only Projektionen
  // mode==='edit' (F4/Kontextmenü "Editieren") erzwingt reinen Edit; sonst Auto-Split bei breiter MD
  // Provider: IMMER reine Vorschau (kein Editor, kein Speichern)
  ov.dataset.layout = isProv ? 'view' : (mode==='edit' ? 'edit' : ((isMd && innerWidth>720) ? 'split' : 'edit'));
  ov.dataset.readonly = isProv ? '1' : '';
  ov.innerHTML=`
    <div class="cv-bar">
      <span class="cv-title">${isProv?'🔗':(isMd?'📝':'📄')} ${esc(e.name)}${isProv?' <small class="cv-ro">· Nur-Lesen (externe Quelle)</small>':''}</span>
      <span class="cv-dirty" id="cv-dirty" title="ungespeichert"></span>
      ${(isMd&&!isProv)?`<span class="cv-mode">
        <button class="cv-seg" data-layout="split">⫼ Geteilt</button>
        <button class="cv-seg" data-layout="edit">✏ Edit</button>
        <button class="cv-seg" data-layout="view">👁 Vorschau</button></span>`:''}
      <span class="cv-sp"></span>
      ${!isProv?`<button class="cv-btn cv-voice" data-act="voice" title="Diktieren (Whisper + Orko formuliert) — an Cursor / markierten Text">🎙 Diktieren</button>`:''}
      ${(isMd&&!isProv)?`<button class="cv-btn" data-act="img" title="Bild generieren + einfügen">🖼 Bild</button>
      <button class="cv-btn" data-act="table" title="Tabelle einfügen">▦ Tabelle</button>
      <button class="cv-btn" data-act="text" title="Text generieren">✍ Text</button>
      <button class="cv-btn" data-act="pdf" title="als PDF">📕 PDF</button>`:''}
      ${isProv?`<button class="cv-btn" data-act="ext" title="herunterladen">⬇ Download</button>`
              :`<button class="cv-btn cv-save" data-act="save">💾 Speichern</button>`}
      <button class="cv-btn cv-x" data-act="close">✕</button>
    </div>
    <div class="cv-prompt" id="cv-prompt" hidden><input id="cv-prompt-in" placeholder="Prompt… (Enter)"><span class="cv-prompt-k" id="cv-prompt-k"></span></div>
    <div class="cv-body cv-split">
      <div class="cv-pane cv-edit-pane"><textarea id="cv-edit"></textarea></div>
      <div class="cv-pane cv-prev-pane"><div class="cv-md markdown" id="cv-prev"></div></div>
    </div>
    <div class="cv-fab" id="cv-fab" hidden>
      <button class="cv-fab-b" data-comp="rewrite">✦ Umformulieren</button>
      <button class="cv-fab-b" data-comp="extend">✦ Erweitern</button>
      <button class="cv-fab-b" data-comp="shorten">✦ Kürzen</button>
      <span class="cv-fab-sep"></span>
      <button class="cv-fab-b cv-fab-mic" data-act="voice-sel" title="Diktieren: was soll mit der Auswahl passieren?">🎙</button>
      <input class="cv-fab-in" id="cv-fab-in" placeholder="⌨ frag Orko…">
    </div>
    <div class="cv-pop" id="cv-pop" hidden></div>`;
  ov._ctx={i,e,content};
  cvDirty=false;
  cmdViewWire();
  cmdViewInitEditor(isMd);
}
function cmdViewInitEditor(isMd){
  const ov=$('#cmd-view'); const ta=$('#cv-edit'); if(!ta||!ov) return;
  ta.value = ov._ctx.content;
  // Provider/read-only: KEIN Editor — nur gerendertes Markdown in der Vorschau
  if(ov.dataset.readonly){
    const prev=$('#cv-prev');
    if(prev) prev.innerHTML = (window.marked? marked.parse(ov._ctx.content||'') : esc(ov._ctx.content||''));
    cmdViewMDE=null; return;
  }
  if(isMd && window.EasyMDE){
    cmdViewMDE=new EasyMDE({element:ta, spellChecker:false, autofocus:true, status:false,
      autoDownloadFontAwesome:false,
      toolbar:["heading-1","heading-2","heading-3","|","bold","italic","strikethrough","|",
               "quote","unordered-list","ordered-list","|","link","image","table","|",
               "code","horizontal-rule","|","preview","side-by-side"],
      shortcuts:{toggleSideBySide:null,togglePreview:null,toggleFullScreen:null}, minHeight:"100%"});
    const cm=cmdViewMDE.codemirror, prev=$('#cv-prev');
    const sync=()=>{ prev.innerHTML=marked.parse(cmdViewMDE.value()); };
    cm.on('change', ()=>{ cvDirty=true; $('#cv-dirty').classList.add('on'); cvSchedule(sync); });
    cm.setOption('extraKeys',{'Cmd-S':cvSave,'Ctrl-S':cvSave});
    cm.on('cursorActivity', cvCompanionMaybe);
    // Zuverlässig verstecken: Editor verliert Fokus (außer Klick in die Bar selbst)
    cm.on('blur', ()=>setTimeout(()=>{
      const a=document.activeElement;
      if(a && a.closest && a.closest('#cv-fab')) return;   // Fokus ging in die Bar → bleiben
      if(!mdeCM()?.somethingSelected()) cvCompanionHide();
    }, 120));
    cm.on('scroll', cvScrollSync);
    sync();
  } else { cmdViewMDE=null; ta.focus();
    ta.oninput=()=>{ cvDirty=true; $('#cv-dirty')&&$('#cv-dirty').classList.add('on'); }; }
}
let _cvSyncLock=false;
function cvScrollSync(){ const cm=mdeCM(); if(!cm||_cvSyncLock) return; _cvSyncLock=true;
  requestAnimationFrame(()=>{ const si=cm.getScrollInfo(), p=si.top/Math.max(1,si.height-si.clientHeight);
    const pv=$('#cv-prev'); if(pv) pv.scrollTop=p*(pv.scrollHeight-pv.clientHeight); _cvSyncLock=false; }); }
async function cvSave(){
  const c=$('#cmd-view')._ctx, t=tab(c.i);
  try{ await _fsPost('save', {root:t.root, path:c.e.rel, content:cvVal()}); }
  catch(err){ return toast('⚠️','Speichern fehlgeschlagen', ''+err, null,null,true); }
  cvDirty=false; $('#cv-dirty')&&$('#cv-dirty').classList.remove('on');
  toast('💾','Gespeichert', c.e.name, null,null,false); cmdLoad(c.i);
}
function cmdViewWire(){
  const ov=$('#cmd-view'); if(!ov) return;
  // Layout-Umschalter (NUR CSS-Klasse, kein Re-Init → kein FOUC)
  ov.querySelectorAll('[data-layout]').forEach(b=>b.onclick=()=>{
    ov.dataset.layout=b.dataset.layout;
    ov.querySelectorAll('.cv-seg').forEach(s=>s.classList.toggle('on', s===b));
    if(b.dataset.layout!=='view' && cmdViewMDE) cmdViewMDE.codemirror.refresh();
  });
  ov.querySelector(`.cv-seg[data-layout="${ov.dataset.layout}"]`)?.classList.add('on');
  ov.querySelectorAll('[data-act]').forEach(b=>b.onclick=()=>{
    const c=ov._ctx, act=b.dataset.act;
    if(act==='close') return cmdViewGuardClose();
    if(act==='ext') return window.open(c.raw + (ov.dataset.readonly?'&download=1':''),'_blank');
    if(act==='pdf') return cmdToTool('md2pdf', c.i, c.e);
    if(act==='save') return cvSave();
    if(act==='img') return cvPromptOpen('img');
    if(act==='table') return cvPromptOpen('table');
    if(act==='text') return cvPromptOpen('text');
    if(act==='voice') return voiceToggle(b, {
      getCtx:()=>{ const cm=mdeCM(); const tt=tab(c.i);
        return {root:tt.root, path:(c.e?c.e.rel:tt.path), selection: cm?cm.getSelection():''}; },
      insert:(txt)=>{ const cm=mdeCM();
        if(cm){ cm.replaceSelection(txt); cm.focus(); cvDirty=true; $('#cv-dirty')?.classList.add('on'); cvSchedule(()=>{ const p=$('#cv-prev'); if(p&&window.marked) p.innerHTML=marked.parse(cmdViewMDE.value()); }); }
        else { const ta=$('#cv-edit'); if(ta){ const s=ta.selectionStart||ta.value.length;
          ta.value=ta.value.slice(0,s)+txt+ta.value.slice(ta.selectionEnd||s); cvDirty=true; } } }
    });
  });
  // Companion: Quick-Buttons + freies Feld
  ov.querySelectorAll('.cv-fab-b[data-comp]').forEach(b=>b.onclick=()=>cvCompanion(b.dataset.comp));
  // Mic in der Companion-Bar: diktiere, was mit der Auswahl passieren soll → ersetzt die Selektion
  const fmic=ov.querySelector('.cv-fab-mic'); if(fmic) fmic.onclick=(ev)=>{ ev.preventDefault();
    const cm=mdeCM(), c=$('#cmd-view')._ctx, tt=tab(c.i);
    voiceToggle(fmic, {
      getCtx:()=>({root:tt.root, path:(c.e?c.e.rel:tt.path), selection: cm?cm.getSelection():''}),
      insert:(txt)=>{ if(cm){ cm.replaceSelection(txt); cm.focus(); cvDirty=true; $('#cv-dirty')?.classList.add('on');
        cvSchedule(()=>{ const p=$('#cv-prev'); if(p&&window.marked) p.innerHTML=marked.parse(cmdViewMDE.value()); }); cvCompanionHide(); } }
    }); };
  const fin=$('#cv-fab-in'); if(fin) fin.onkeydown=ev=>{ if(ev.key==='Enter'){ ev.preventDefault(); const v=ev.target.value.trim(); if(v){ cvCompanion('prompt', v); ev.target.value=''; } } };
  // Inline-Gen Prompt-Feld (Toolbar-Pfad)
  const pin=$('#cv-prompt-in'); if(pin) pin.onkeydown=ev=>{
    if(ev.key==='Escape'){ $('#cv-prompt').hidden=true; mdeCM()&&mdeCM().focus(); }
    if(ev.key==='Enter'){ ev.preventDefault(); const v=ev.target.value.trim(); const kind=$('#cv-prompt').dataset.kind;
      $('#cv-prompt').hidden=true; ev.target.value=''; if(v){ if(kind==='img') inlineImage(v); else if(kind==='table') inlineTable(v); else inlineText(v); } mdeCM()&&mdeCM().focus(); }
  };
  document.addEventListener('keydown', cmdViewEsc);
}
function cvPromptOpen(kind){
  const p=$('#cv-prompt'); p.dataset.kind=kind; p.hidden=false;
  $('#cv-prompt-k').textContent = kind==='img'?'🖼 Bild':kind==='table'?'▦ Tabelle (z.B. "3x4" oder Beschreibung)':'✍ Text';
  $('#cv-prompt-in').focus();
}
function cmdViewEsc(ev){
  if(ev.key!=='Escape') return;
  const a=document.activeElement;
  if(a && (a.tagName==='INPUT'||a.tagName==='TEXTAREA'||a.isContentEditable||a.closest('.CodeMirror'))){ ev.stopPropagation(); a.blur(); return; }
  cmdViewGuardClose();
}
// Save-Guard: bei ungespeicherten Änderungen 3 Optionen (Speichern / Verwerfen / Abbrechen)
async function cmdViewGuardClose(){
  if(!cvDirty){ cmdViewClose(); return; }
  const ans=confirm('Ungespeicherte Änderungen.\n\nOK = Speichern & Schließen · Abbrechen = offen lassen');
  if(!ans) return;                 // Abbrechen: Editor bleibt offen
  await cvSave(); cmdViewClose();   // Speichern, dann schließen
}
function cmdViewClose(){ const ov=$('#cmd-view'); if(ov) ov.remove(); cmdViewMDE=null; cvDirty=false;
  document.removeEventListener('keydown', cmdViewEsc); }
// Browser-Tab/Reload-Schutz bei ungespeicherten Editor-Änderungen
window.addEventListener('beforeunload', (ev)=>{ if(cvDirty){ ev.preventDefault(); ev.returnValue=''; } });

// ── W2: Orko-Companion (Selektion → Floating-Toolbar → agent/edit → Diff → replaceSelection) ──
function cvCompanionHide(){ const f=$('#cv-fab'); if(f) f.hidden=true; const p=$('#cv-pop'); if(p) p.hidden=true; }
function cvCompanionMaybe(){
  const cm=mdeCM(), fab=$('#cv-fab'), ov=$('#cmd-view'); if(!cm||!fab||!ov) return;
  // Nur zeigen bei echter, nicht-leerer Selektion — sonst zuverlässig weg.
  if(!cm.somethingSelected() || !cm.getSelection().trim()){ cvCompanionHide(); return; }
  const ovr=ov.getBoundingClientRect();
  // Über dem Selektions-ANFANG schweben (stabiler als Cursor-Ende), randsicher geclampt.
  const a=cm.cursorCoords(cm.getCursor('from'),'page');
  fab.hidden=false;   // erst zeigen, dann messen (für offsetWidth)
  const fw=fab.offsetWidth||320, fh=fab.offsetHeight||40;
  let left=a.left-ovr.left, top=a.top-ovr.top-fh-8;     // bevorzugt OBERHALB der Selektion
  if(top<6) top=(a.bottom-ovr.top+8);                    // kein Platz oben → darunter
  left=Math.max(8, Math.min(left, ovr.width-fw-8));
  fab.style.left=left+'px'; fab.style.top=top+'px';
}
async function cvCompanion(action, hint){
  const cm=mdeCM(), sel=cm.getSelection(), c=$('#cmd-view')._ctx, t=tab(c.i);
  const pop=$('#cv-pop'); pop.hidden=false;
  const fab=$('#cv-fab').getBoundingClientRect(), ovr=$('#cmd-view').getBoundingClientRect();
  pop.style.left=Math.max(8,fab.left-ovr.left)+'px'; pop.style.top=(fab.bottom-ovr.top+4)+'px';
  pop.innerHTML='<div class="casting"><div class="ring"></div>Orko…</div>';
  const fd=new FormData(); fd.append('root',t.root); fd.append('path',c.e.rel);
  fd.append('action', action); fd.append('selection', sel); if(hint) fd.append('hint', hint);
  let d; try{ const r=await fetch(`${ROOT}/api/agent/edit`,{method:'POST',body:fd});
    if(!r.ok) throw new Error((await r.json()).detail||r.status); d=await r.json();
  }catch(err){ pop.innerHTML=`<div class="errbox">⚠️ ${esc(''+err)}</div><div class="diffbtns"><button class="mini" id="cp-x">✕</button></div>`;
    $('#cp-x').onclick=()=>pop.hidden=true; return; }
  pop.innerHTML=`<div class="pst">${d.context_layers||0} Kontext-Schicht(en) · ${esc(d.tier_used||'')}</div>
    <div class="diffbox">${lineDiff(d.original||sel, d.proposal||'')}</div>
    <div class="diffbtns"><button class="cast" id="cp-ok">✓ Ersetzen</button>
    <button class="mini" id="cp-rt">↻</button><button class="mini" id="cp-x">✕</button></div>`;
  $('#cp-ok').onclick=()=>{ cm.replaceSelection(d.proposal); pop.hidden=true; $('#cv-fab').hidden=true; cm.focus(); };
  $('#cp-rt').onclick=()=>cvCompanion(action, hint);
  $('#cp-x').onclick=()=>pop.hidden=true;
}

// ── W3: Inline-Generierung (Bild/Tabelle/Text an Cursor) ──
function mdeInsert(text){ const cm=mdeCM(); if(!cm) return null;
  const from=cm.getCursor(); cm.replaceSelection(text); const to=cm.getCursor(); cm.focus();
  return cm.markText(from,to,{clearWhenEmpty:false}); }
function mdeReplaceMark(mark,text){ const cm=mdeCM(); if(!cm||!mark) return;
  const r=mark.find(); if(!r) return; cm.replaceRange(text,r.from,r.to); mark.clear(); }
async function inlineImage(prompt){
  const c=$('#cmd-view')._ctx, t=tab(c.i);
  const mark=mdeInsert(`![⏳ rendert: ${prompt.slice(0,40)}…](rendering)\n`);
  const fd=new FormData(); fd.append('tool','flux_txt2img'); fd.append('prompt',prompt);
  fd.append('out_root',t.root); fd.append('out_path', c.e.rel.replace(/[^/]*$/,'').replace(/\/$/,''));
  let s; try{ s=await (await fetch(`${ROOT}/api/render`,{method:'POST',body:fd})).json(); }
  catch(e){ mdeReplaceMark(mark,'> ⚠️ Render-Start fehlgeschlagen\n'); return; }
  if(!s.job_id){ mdeReplaceMark(mark,'> ⚠️ kein Job\n'); return; }
  if(typeof addDockJob==='function') addDockJob(s.job_id,'🖼',prompt.slice(0,40));
  trackJob(s.job_id,'flux_txt2img',null,{
    done:j=>{ const n=(j.result_names&&j.result_names[0]);
      mdeReplaceMark(mark, n?`![${esc(prompt.slice(0,60))}](${n})\n`:'> ⚠️ kein Ergebnis\n'); },
    err:j=>mdeReplaceMark(mark,`> ⚠️ Bild fehlgeschlagen: ${esc((j.error||'').slice(0,80))}\n`)});
  toast('🖼','Bild rendert','wird eingefügt wenn fertig',null,null,false);
}
function tableSkeleton(cols,rows){ cols=Math.max(1,Math.min(12,cols)); rows=Math.max(1,Math.min(50,rows));
  const head='| '+Array.from({length:cols},(_,i)=>`Spalte ${i+1}`).join(' | ')+' |';
  const sep='| '+Array.from({length:cols},()=>'---').join(' | ')+' |';
  const body=Array.from({length:rows},()=>'| '+Array.from({length:cols},()=>' ').join(' | ')+' |').join('\n');
  return `\n${head}\n${sep}\n${body}\n`; }
function inlineTable(spec){ const m=/^(\d+)\s*[x×]\s*(\d+)/.exec(spec.trim());
  if(m){ mdeInsert(tableSkeleton(+m[1],+m[2])); return; } inlineCompose('table', spec); }
async function inlineText(prompt){ inlineCompose('text', prompt); }
async function inlineCompose(kind, prompt){
  const c=$('#cmd-view')._ctx, t=tab(c.i), cm=mdeCM();
  const sel=cm&&cm.somethingSelected()?cm.getSelection():'';
  const mark=mdeInsert(`> ⏳ ${kind==='table'?'Tabelle':'Text'} wird erstellt…\n`);
  const fd=new FormData(); fd.append('root',t.root); fd.append('path',c.e.rel);
  fd.append('kind',kind); fd.append('prompt',prompt); if(sel) fd.append('selection',sel);
  try{ const r=await fetch(`${ROOT}/api/agent/compose`,{method:'POST',body:fd});
    if(!r.ok) throw new Error(r.status); const d=await r.json();
    mdeReplaceMark(mark,'\n'+(d.markdown||'').trim()+'\n'); }
  catch(e){ mdeReplaceMark(mark,'> ⚠️ fehlgeschlagen\n'); }
}

// ---- Kontextmenü ----
function cmdMenu(ev, i, e){
  const t=tab(i), other=CMD.panes[1-i].tabs[CMD.panes[1-i].at];
  const raw=`${ROOT}/api/fs/raw?root=${t.root}&path=${encodeURIComponent(e.rel)}`;
  const items=[];
  if(e.dir){
    items.push(['📂 Öffnen', ()=>cmdGo(i, e.rel)]);
    // Provider-Entität (z.B. ein Kontakt) → KI-Aktion auf die CRM-Daten
    const provEntity = t.root.startsWith('prov_') && e.rel.split('/').filter(Boolean).length===2;
    if(provEntity){
      items.push(['🔮 Orko: zusammenfassen', ()=>cmdProvSummarize(i, e)]);
      items.push(['—', null]);
    } else {
      items.push(['🔮 Ordner-Steckbrief (Orko)', ()=>cmdFolderSteckbrief(i, e)]);
      items.push(['🌲 Ordnerbaum', ()=>cmdDirTool('folder_tree', i, e)]);
      items.push(['📊 Größen-Report', ()=>cmdDirTool('dir_size_report', i, e)]);
      items.push(['📐 Größe berechnen', ()=>cmdFolderSize(i, e)]);
      items.push(['👯 Duplikate finden', ()=>cmdDirTool('dupes_find', i, e)]);
      items.push(['🧼 Dateinamen säubern', ()=>cmdDirTool('names_clean', i, e)]);
      items.push(['—', null]);
    }
  } else if(e.kind==='image'){
    // 3 häufigste direkt, Rest in zwei thematischen Submenüs (Audit-Konsolidierung 17→3+2)
    items.push(['👁 Ansehen', ()=> cmdOpenPhotoTab(i, t.root, e.rel, cmdImageList(i))]);
    items.push(['🪄 Bearbeiten (Anweisung)', ()=>cmdToTool('kontext', i, e)]);
    items.push(['🔍 Hochskalieren', ()=>cmdToTool('upscale', i, e)]);
    items.push(['—', null]);
    items.push(['🎨 KI-Bild', [
      ['🖼️ Bild aus Bild', ()=>cmdToTool('flux_img2img', i, e)],
      ['🩹 Inpaint (Maske)', ()=>cmdToTool('inpaint', i, e)],
      ['🖼️ Erweitern (Outpaint)', ()=>cmdToTool('outpaint', i, e)],
      ['🎛️ Komposition (ControlNet)', ()=>cmdToTool('controlnet', i, e)],
      ['🧑 Gesicht einsetzen', ()=>cmdToTool('face_swap', i, e)],
      ['💎 Foto restaurieren (SUPIR)', ()=>cmdToTool('supir', i, e)],
    ]]);
    items.push(['🔧 Umwandeln', [
      ['✂️ Hintergrund weg', ()=>cmdToTool('rembg', i, e)],
      ['🔤 Text auslesen (OCR)', ()=>cmdToTool('ocr', i, e)],
      ['🔁 Format / verkleinern', ()=>cmdToTool('img_convert', i, e)],
      ['🌐 Als WebP (web-klein)', ()=>cmdToTool('img_webp', i, e)],
      ['🪶 Verlustfrei optimieren', ()=>cmdToTool('img_optimize', i, e)],
      ['📄 Als PDF', ()=>cmdToTool('images_to_pdf', i, e)],
      ['—', null],
      ['🔳 QR/Barcode lesen', ()=>cmdToTool('qr_read', i, e)],
      ['🏷️ Metadaten anzeigen', ()=>cmdToTool('exif_info', i, e)],
      ['🧹 Metadaten entfernen', ()=>cmdToTool('exif_strip', i, e)],
    ]]);
  } else if(!e.dir && (e.kind==='video'||e.kind==='audio')){
    items.push(['🎤 Transkribieren', ()=>cmdToTool('transcribe', i, e)]);
    items.push(['🗣️ Diarisierung', ()=>cmdToTool('diarize', i, e)]);
    items.push(['🎬 Medien-Info', ()=>cmdToTool('media_info', i, e)]);
    if(e.kind==='audio') items.push(['🔊 Audio umwandeln', ()=>cmdToTool('audio_convert', i, e)]);
    if(e.kind==='video'){
      items.push(['🎞️ Komprimieren (HandBrake)', ()=>cmdToTool('video_transcode', i, e)]);
      items.push(['—', null]);
      items.push(['🎞️ Als GIF', ()=>cmdToTool('video_to_gif', i, e)]);
      items.push(['🎬 Einzelbilder extrahieren', ()=>cmdToTool('video_extract_frames', i, e)]);
      items.push(['✂️ Schneiden', ()=>cmdToTool('video_trim', i, e)]);
      items.push(['📹 In MP4 wandeln', ()=>cmdToTool('video_convert', i, e)]);
    }
    items.push(['▶ Abspielen', ()=>window.open(raw,'_blank')]);
  } else if(!e.dir && e.name.toLowerCase().endsWith('.pdf')){
    items.push(['👁 Ansehen', ()=>cmdView(i, e)]);
    items.push(['🔤 Text auslesen', ()=>cmdToTool('pdf_text', i, e)]);
    items.push(['—', null]);
    items.push(['📄 PDF-Werkzeuge', [
      ['🖼️ In Bilder umwandeln', ()=>cmdToTool('pdf_to_images', i, e)],
      ['👁 Durchsuchbar machen (OCR)', ()=>cmdToTool('pdf_ocr', i, e)],
      ['🗜️ Verkleinern', ()=>cmdToTool('pdf_compress', i, e)],
      ['✂️ Seiten extrahieren', ()=>cmdToTool('pdf_pages', i, e)],
      ['🔄 Drehen', ()=>cmdToTool('pdf_rotate', i, e)],
      ['🎞️ Bilder extrahieren', ()=>cmdToTool('pdf_extract_images', i, e)],
      ['ℹ️ Info / Metadaten', ()=>cmdToTool('pdf_info', i, e)],
    ]]);
  } else if(!e.dir && (e.name.toLowerCase().endsWith('.md') || e.kind==='text')){
    if(t.root.startsWith('prov_')){
      items.push(['👁 Ansehen', ()=>cmdView(i, e)]);   // Provider-Text: read-only
    } else {
      items.push(['🪄 Umformulieren (Orko)', ()=>agentEdit(i, e, 'rewrite')]);
      items.push(['🪄 Erweitern (Orko)', ()=>agentEdit(i, e, 'extend')]);
      items.push(['🪄 Zusammenfassen (Orko)', ()=>agentEdit(i, e, 'summarize')]);
      if(e.name.toLowerCase().endsWith('.md')) items.push(['📕 Als PDF', ()=>cmdToTool('md2pdf', i, e)]);
      items.push(['✏️ Editieren', ()=>cmdView(i, e, 'edit')]);
    }
  } else if(!e.dir && e.kind==='pdf'){ items.push(['📖 Öffnen', ()=>window.open(raw,'_blank')]); }
  const isProv=t.root.startsWith('prov_');
  const lname=(e.name||'').toLowerCase();
  // ── Konvertieren/Packen/Entpacken (echtes Dateisystem) ──
  if(!isProv){
    if(/\.(zip|rar|7z|tar|gz|bz2|xz|tgz|tbz)$/.test(lname)) items.push(['📦 Hier entpacken', ()=>cmdToTool('archive_extract', i, e)]);
    if(/\.he?ic$/.test(lname)) items.push(['📱 HEIC → JPG', ()=>cmdToTool('heic_to_jpg', i, e)]);
    if(/\.svg$/.test(lname)) items.push(['🖌️ SVG → PNG', ()=>cmdToTool('svg_to_png', i, e)]);
    if(/\.(md|docx|html|odt|rst|epub|txt)$/.test(lname)) items.push(['📑 Dokument umwandeln', ()=>cmdToTool('doc_convert', i, e)]);
    if(/\.(md|txt|json|csv|log|ini|conf|cfg|yaml|yml|env)$/.test(lname)) items.push(['🔐 Per OneTimeSecret teilen', ()=>cmdShareSecret(i, e)]);
    items.push(['🗜️ Als ZIP packen', ()=> e.dir ? cmdDirTool('zip_file', i, e) : cmdToTool('zip_file', i, e)]);
    items.push(['📚 Als TAR packen', ()=> e.dir ? cmdDirTool('tar_compress', i, e) : cmdToTool('tar_compress', i, e)]);
    if(/\.enc$/.test(lname)) items.push(['🔓 Entschlüsseln', ()=>cmdToTool('decrypt_file', i, e)]);
    else if(!e.dir) items.push(['🔒 Verschlüsseln', ()=>cmdToTool('encrypt_file', i, e)]);
    if(!e.dir){
      items.push(['🔑 Prüfsumme', ()=>cmdToTool('checksum_make', i, e)]);
      items.push(['🔀 Vergleichen mit…', ()=>cmdFileDiff(i, e)]);
      items.push(['🔢 Hex-Ansicht', ()=>cmdToTool('hex_dump', i, e)]);
      if(/\.json$/.test(lname)) items.push(['📋 JSON formatieren', ()=>cmdToTool('json_pretty', i, e)]);
      if(/\.(txt|md|csv|log|ini|conf|cfg)$/.test(lname)) items.push(['🔤 Zeichensatz → UTF-8', ()=>cmdToTool('encoding_convert', i, e)]);
      if(/\.(py|js|ts|sh|c|cpp|java|go|rs|rb|php|html|css|json|yaml|yml|sql|md)$/.test(lname)) items.push(['🌈 Code → HTML', ()=>cmdToTool('code_highlight', i, e)]);
      if(/\.gif$/.test(lname)) items.push(['🎞️ GIF optimieren', ()=>cmdToTool('gif_optimize', i, e)]);
    } else {
      items.push(['🔧 Git-Status', ()=>cmdDirTool('git_status', i, e)]);
    }
  }
  // ── Zwischenablage + Transfer (NUR echtes Dateisystem — Provider sind keine Dateien) ──
  items.push(['—', null]);
  if(!e.dir){ items.push(['⬇ Download', ()=>window.open(raw+'&download=1','_blank')]);
    if(!isProv){ items.push(['📲 Ans Handy (QR)', ()=>cmdShareQR(i, e)]);
      items.push(['🪄 Orko-Pipeline (beschreiben)', ()=>cmdPipelineAsk(i, e)]); } }
  if(!isProv){
    items.push(['📋 Kopieren', ()=>cmdClipboard(i,'copy'), 'Strg+C']);
    items.push(['✂ Ausschneiden', ()=>cmdClipboard(i,'cut'), 'Strg+X']);
    items.push([`➡ In anderen Pane (${other.root})`, ()=>cmdTransferSel(i, true), 'F5']);
    // ── Umbenennen ──
    items.push(['—', null]);
    items.push(['✎ Umbenennen', ()=>cmdRename(i, e), 'F2']);
    if(t.sel.size>1) items.push(['✎ Mehrfach umbenennen…', ()=>cmdMultiRename(i), 'Shift+F2']);
  }
  // ── Pfad/Name/Eigenschaften (Convenience) ──
  if(!isProv){
    items.push(['—', null]);
    items.push(['📋 Pfad kopieren', ()=>cmdCopyPath(i, e, 'abspath')]);
    items.push(['🔤 Namen kopieren', ()=>cmdCopyPath(i, e, 'name')]);
    items.push(['ℹ Eigenschaften', ()=>cmdProps(i, e), 'Alt+Enter']);
  }
  // ── Destruktiv: abgetrennt + rot (Konsequenz-Framing) ──
  items.push(['—', null]);
  items.push(['🗑 Löschen', ()=>cmdDeleteSel(i), 'Entf', 'danger']);
  showMenu(ev.clientX, ev.clientY, items);
}
// Randsichere Menü-Platzierung: misst echte Maße, klappt nach oben/links wenn der Rand sonst abschneidet
function cmdPlaceMenu(m, x, y){
  const PAD=8; const r=m.getBoundingClientRect();
  let left=x, top=y;
  if(x + r.width > innerWidth - PAD)  left = Math.max(PAD, x - r.width);   // rechts kein Platz → nach links
  if(y + r.height > innerHeight - PAD) top  = Math.max(PAD, y - r.height);  // unten kein Platz → nach oben
  // falls das Menü höher als der Viewport ist: oben anpinnen + scrollen lassen
  if(r.height > innerHeight - 2*PAD){ top=PAD; m.style.maxHeight=(innerHeight-2*PAD)+'px'; m.style.overflowY='auto'; }
  m.style.left=Math.max(PAD,left)+'px'; m.style.top=top+'px';
}
function showMenu(x,y,items){
  let m=$('#cmd-menu'); if(m) m.remove();
  m=document.createElement('div'); m.id='cmd-menu'; m.className='cmd-menu'; m.tabIndex=-1;
  // Item-Formate: ['—',null]=Separator · [label, fn, hint?, 'danger'?]=Aktion · [label+' ▸', [subitems]]=Submenu
  const isSub = it => Array.isArray(it[1]);
  m.innerHTML=items.map((it,i)=>{
    if(it[0]==='—') return '<div class="cmd-sep"></div>';
    const sub=isSub(it), hint=(!sub && it[2])?`<span class="cmd-mi-key">${esc(it[2])}</span>`:'';
    const danger=(!sub && it[3]==='danger')?' danger':'';
    const arr=sub?'<span class="cmd-mi-arr"></span>':'';   // Chevron = reines CSS-Dreieck (kein Text)
    return `<div class="cmd-mi${sub?' has-sub':''}${danger}" data-i="${i}"><span class="cmd-mi-lbl">${it[0]}</span>${hint}${arr}</div>`;
  }).join('');
  document.body.appendChild(m);
  // Randsicher positionieren: ECHTE Maße messen, dann clampen/flippen (statt Höhe zu raten).
  // So ist das Menü an JEDEM Punkt voll benutzbar — auch unten-rechts in Galerie/Liste.
  cmdPlaceMenu(m, x, y);
  const openSub=(mi, it)=>{
    m.querySelectorAll('.cmd-submenu').forEach(s=>s.remove());
    m.querySelectorAll('.cmd-mi.sub-open').forEach(s=>s.classList.remove('sub-open'));
    mi.classList.add('sub-open');   // Träger bleibt hervorgehoben, solange Submenu offen
    const sub=document.createElement('div'); sub.className='cmd-menu cmd-submenu';
    sub.innerHTML=it[1].map((s,si)=> s[0]==='—'?'<div class="cmd-sep"></div>':`<div class="cmd-mi" data-si="${si}">${s[0]}</div>`).join('');
    mi.appendChild(sub);
    // Submenu randsicher: horizontal UND vertikal flippen anhand echter Maße
    const mr=mi.getBoundingClientRect(), sr=sub.getBoundingClientRect();
    if(mr.right+sr.width>innerWidth-8) sub.classList.add('flip-left');
    if(mr.top+sr.height>innerHeight-8) sub.style.top=(innerHeight-8-sr.height-mr.top)+'px';
    sub.querySelectorAll('.cmd-mi').forEach(si2=>si2.onclick=(ev)=>{ ev.stopPropagation(); const fn=it[1][+si2.dataset.si][1]; m.remove(); if(fn)fn(); });
    return sub;
  };
  m.querySelectorAll(':scope > .cmd-mi').forEach(mi=>{
    const it=items[+mi.dataset.i];
    if(isSub(it)){
      mi.onmouseenter=()=>openSub(mi, it);
      mi.onclick=(ev)=>ev.stopPropagation();   // Klick auf Submenu-Träger selbst tut nichts
    } else {
      mi.onclick=()=>{ const fn=it[1]; m.remove(); if(fn)fn(); };
    }
  });
  setTimeout(()=>document.addEventListener('click', ()=>{ const x=$('#cmd-menu'); if(x)x.remove(); }, {once:true}), 0);
  // ── Tastatur: ArrowUp/Down wandert über Top-Level-Items (Separatoren übersprungen),
  //   ArrowRight öffnet ein Submenu (statt nur onmouseenter), ArrowLeft schließt es wieder,
  //   Enter aktiviert, Escape schließt (overlayEsc) — analog zum Strg+D-Cockpit-Pattern.
  overlayEsc(m, ()=>{ m.remove(); return true; });
  const topRows=()=>[...m.querySelectorAll(':scope > .cmd-mi')];
  let cur=-1, subCur=-1, subEl=null;
  const markTop=()=>{ topRows().forEach((r,n)=>r.classList.toggle('on', n===cur && subEl===null)); };
  const markSub=()=>{ if(!subEl) return; [...subEl.querySelectorAll('.cmd-mi')].forEach((r,n)=>r.classList.toggle('on', n===subCur)); };
  m.onkeydown=(ev)=>{ ev.stopPropagation();
    const rows=topRows();
    if(ev.key==='ArrowDown'){ ev.preventDefault();
      if(subEl){ const sr=[...subEl.querySelectorAll('.cmd-mi')]; subCur=Math.min(subCur+1, sr.length-1); markSub(); }
      else { cur=Math.min(cur+1, rows.length-1); markTop(); }
      return; }
    if(ev.key==='ArrowUp'){ ev.preventDefault();
      if(subEl){ const sr=[...subEl.querySelectorAll('.cmd-mi')]; subCur=Math.max(subCur-1, 0); markSub(); }
      else { cur=Math.max(cur-1, 0); markTop(); }
      return; }
    if(ev.key==='ArrowRight'){ ev.preventDefault(); if(subEl || cur<0) return;
      const mi=rows[cur], it=items[+mi.dataset.i];
      if(isSub(it)){ subEl=openSub(mi, it); subCur=0; markSub(); } return; }
    if(ev.key==='ArrowLeft'){ ev.preventDefault(); if(!subEl) return;
      subEl.remove(); m.querySelectorAll('.cmd-mi.sub-open').forEach(s=>s.classList.remove('sub-open'));
      subEl=null; subCur=-1; markTop(); return; }
    if(ev.key==='Enter'){ ev.preventDefault();
      if(subEl){ const sr=[...subEl.querySelectorAll('.cmd-mi')]; sr[subCur]?.click(); return; }
      if(cur>=0) rows[cur]?.click(); return; }
  };
  m.focus();
}

// ---- Tool-Aktionen (Bild/Datei als Input, In-Place-Ziel mitgeben) ----
async function cmdFetchFile(root, e){
  const blob=await (await fetch(`${ROOT}/api/fs/raw?root=${root}&path=${encodeURIComponent(e.rel)}`)).blob();
  return new File([blob], e.name, {type:blob.type||'application/octet-stream'});
}
async function cmdToTool(toolId, i, e){
  const t=tab(i); const tool=TOOLS.find(x=>x.id===toolId);
  if(!tool){ toast('ℹ️','Nicht verfügbar', toolId, null,null,true); return; }
  if(tool.ready===false){ toast('🔌','Werkzeug nicht bereit', tool.hint || (tool.title+' — Modell lädt'), null,null,true); return; }
  // KI-Werkzeuge verarbeiten nur EINE Datei (das Tool-Panel ist ein Single-File-Formular) —
  // bei Mehrfachauswahl vorher transparent machen, statt die restlichen markierten Dateien
  // stillschweigend zu ignorieren.
  if(t.sel.size>1){
    const ok=confirm(`${t.sel.size} Dateien markiert — "${tool.title}" bearbeitet nur "${e.name}".\nDie restlichen ${t.sel.size-1} markierten Dateien werden NICHT bearbeitet.\n\nTrotzdem mit "${e.name}" fortfahren?`);
    if(!ok) return;
  }
  // Quelle bevorzugt aus dem Eintrag (e.root, z.B. Viewer-Bild aus anderem Root), sonst aktiver Tab.
  const srcRoot = e.root || t.root;
  const srcDir = e.rel ? e.rel.split('/').slice(0,-1).join('/') : t.path;
  const file=await cmdFetchFile(srcRoot, e);
  // In-Place: Ergebnis neben die Quelldatei (gleicher Ordner)
  window.cmdOutTarget = {root:srcRoot, path:srcDir};
  if(toolId==='inpaint'){ openInpaint(tool); ipLoad(file); return; }
  openTool(tool);
  const inp=$('#panel-body input[type=file]');
  if(inp){ const dt=new DataTransfer(); dt.items.add(file); inp.files=dt.files;
    const z=inp.closest('.dz'); if(z){ z.classList.add('has'); showFiles(z, inp.files, '📎 '); } }
  toast('🗂️','Aus Commander', e.name+' → Ergebnis landet hier', null,null,false);
}

// ---- Clipboard (Cut/Copy/Paste) ----
function cmdClipboard(i, mode){
  const t=tab(i); const items=[...t.sel].map(idx=>t.entries[idx].rel);
  if(!items.length) return;
  CMD.clip={root:t.root, items, mode};
  cmdRender(0); cmdRender(1);            // Cut/Copy-Markierung sofort sichtbar
  toast('📋', mode==='cut'?'Ausgeschnitten':'Kopiert', items.length+' Element(e)', null,null,false);
}
// Zentraler FS-POST-Helfer: prüft r.ok, gibt JSON ODER wirft mit Server-Meldung.
// Behebt das "stiller Erfolg trotz Server-Fehler"-Loch (Audit SOLLTE-2).
async function _fsPost(route, fields){
  const fd=new FormData(); for(const [k,v] of Object.entries(fields)) fd.append(k, v);
  const r=await fetch(`${ROOT}/api/fs/${route}`,{method:'POST',body:fd});
  if(!r.ok){ let m='HTTP '+r.status;
    try{ const d=(await r.json()).detail;
      if(typeof d==='string') m=d;
      else if(Array.isArray(d)) m=d.map(x=>x.msg||JSON.stringify(x)).join('; ');
      else if(d) m=JSON.stringify(d);
    }catch(e){}
    throw new Error(m); }
  try{ return await r.json(); }catch(e){ return {}; }
}
async function cmdPaste(i){
  if(!CMD.clip) return;
  const t=tab(i); const wasCut = CMD.clip.mode==='cut';
  try{
    for(const rel of CMD.clip.items)
      await _fsPost('move', {src_root:CMD.clip.root, src_path:rel, dst_root:t.root, dst_dir:t.path, copy:wasCut?'0':'1'});
  }catch(err){ return toast('⚠️','Einfügen fehlgeschlagen', ''+err, null,null,true); }
  if(wasCut) CMD.clip=null;
  cmdLoad(i); cmdLoad(1-i);
  toast('📋', wasCut?'Verschoben':'Eingefügt', t.root+'/'+t.path, null,null,false);
}
// Kollisions-Check vor einem Transfer: welche der zu übertragenden Namen existieren am Ziel
// bereits? Fragt EINMAL (Überschreiben/Überspringen/Umbenennen als Kopie), gilt für ALLE
// Kollisionen dieses Transfers — vorher wich der Server bei jeder Kollision still auf ein
// _copy-Suffix aus, ohne den Nutzer zu informieren.
async function _transferConflictMode(dstRoot, dstDir, items){
  let existing;
  try{ existing=new Set((await (await fetch(`${ROOT}/api/fs/list?root=${dstRoot}&path=${encodeURIComponent(dstDir||'')}`)).json()).entries.map(e=>e.name)); }
  catch(e){ return 'rename'; }   // Ziel nicht listbar (z.B. neu) → keine Kollision möglich
  const names=items.map(rel=>rel.split('/').pop());
  if(!names.some(n=>existing.has(n))) return 'rename';   // keine Kollision → Server-Default reicht
  return new Promise(res=>{
    document.querySelector('#conflict-dlg')?.remove();
    const m=document.createElement('div'); m.id='conflict-dlg'; m.className='orko-ask';
    const collisions=names.filter(n=>existing.has(n));
    const list=collisions.slice(0,6).map(n=>'• '+esc(n)).join('<br>') + (collisions.length>6?`<br>… +${collisions.length-6} weitere`:'');
    m.innerHTML=`<div class="oa-box" style="width:min(460px,92vw)">
      <div class="oa-h"><span>⚠ Namenskonflikt</span></div>
      <div style="padding:6px 4px 10px">
        <div style="font-size:13px;color:var(--parch);margin-bottom:8px">${collisions.length} Datei(en) existieren am Ziel bereits:</div>
        <div class="xfer-list">${list}</div>
      </div>
      <div class="oa-bar"><button class="oa-x" id="cf-skip">Überspringen</button>
        <button class="oa-x" id="cf-rename">Als Kopie</button>
        <button class="oa-send" id="cf-overwrite">Überschreiben</button></div></div>`;
    document.body.appendChild(m); overlayEsc(m, ()=>{ m.remove(); res('skip'); return true; });
    m.onclick=(ev)=>{ if(ev.target===m){ m.remove(); res('skip'); } };
    const done=(v)=>{ m.remove(); res(v); };
    $('#cf-skip').onclick=()=>done('skip');
    $('#cf-rename').onclick=()=>done('rename');
    $('#cf-overwrite').onclick=()=>done('overwrite');
    $('#cf-overwrite').focus();
    m.addEventListener('keydown',(ev)=>{ ev.stopPropagation(); if(ev.key==='Enter'){ ev.preventDefault(); done('overwrite'); } }, true);
  });
}
// Pane-zu-Pane Drag-Drop: Nutzlast {root,rels,fromPane} in Ziel-Pane i (copy bei Strg/Alt)
async function cmdDropTransfer(payload, i, copy){
  const dst=tab(i); const rels=(payload.rels||[]).filter(Boolean);
  if(!rels.length) return;
  if(payload.fromPane===i && payload.root===dst.root){ return; }   // Drop auf sich selbst = no-op
  // Provider-Ziel: kein FS-Move möglich (externe Quelle). Ehrlicher Hinweis statt 400.
  if(dst.root.startsWith('prov_')){
    return toast('🔗','Upload in externe Quelle','Datei-Upload zu diesem Dienst ist mit dem aktuellen Zugang nicht aktiv (Scope/Endpunkt fehlt).',null,null,true);
  }
  if(payload.root.startsWith('prov_')){
    return toast('🔗','Aus externer Quelle','Einträge externer Dienste lassen sich nicht ins Dateisystem verschieben/kopieren.',null,null,true);
  }
  const onConflict=await _transferConflictMode(dst.root, dst.path, rels);
  toast('⏳', copy?'Kopiere…':'Verschiebe…', rels.length+' Element(e)', null,null,true);
  try{
    for(const rel of rels)
      await _fsPost('move', {src_root:payload.root, src_path:rel, dst_root:dst.root, dst_dir:dst.path, copy:copy?'1':'0', on_conflict:onConflict});
  }catch(err){ return toast('⚠️',(copy?'Kopieren':'Verschieben')+' fehlgeschlagen', ''+err, null,null,true); }
  cmdLoad(0); cmdLoad(1);
  toast('🗂️', copy?'Kopiert':'Verschoben', `${rels.length} → ${dst.root}:/${dst.path}`, null,null,false);
}
async function cmdTransferSel(i, copy){
  const t=tab(i), other=CMD.panes[1-i].tabs[CMD.panes[1-i].at];
  // markierte ODER (wenn nichts markiert) die Cursor-Datei (Total-Commander-Verhalten)
  let items=[...t.sel].map(idx=>t.entries[idx]?.rel).filter(Boolean);
  if(!items.length && t.entries[t.cur] && !t.entries[t.cur].up) items=[t.entries[t.cur].rel];
  if(!items.length) return;
  if(other.root && other.root.startsWith('prov_')){ toast('🔗','Ziel ist eine externe Quelle','Dorthin kann nicht kopiert werden.',null,null,true); return; }
  // TC-Bestätigungsdialog: Ziel zeigen, bestätigen vor dem Transfer
  const verb = copy?'Kopieren':'Verschieben';
  cmdConfirmTransfer(verb, items, other, async ()=>{
    const onConflict=await _transferConflictMode(other.root, other.path, items);
    const prog=toast('⏳', copy?'Kopiere…':'Verschiebe…', `${items.length} → ${other.root}:/${other.path||''}`, null,null,false);
    try{
      for(const rel of items)
        await _fsPost('move', {src_root:t.root, src_path:rel, dst_root:other.root, dst_dir:other.path, copy:copy?'1':'0', on_conflict:onConflict});
    }catch(err){ prog?.remove(); toast('⚠️', verb+' fehlgeschlagen', ''+err, null,null,true); return; }
    prog?.remove();
    cmdLoad(i); cmdLoad(1-i);
    toast('🗂️', copy?'Kopiert':'Verschoben', `${items.length} → ${other.root}`, null,null,false);
  });
}
// TC-Kopier-/Verschiebe-Dialog: zeigt Ziel + Anzahl, Enter=OK / Esc=Abbruch.
function cmdConfirmTransfer(verb, items, other, onOk){
  document.querySelector('#xfer-dlg')?.remove();
  const m=document.createElement('div'); m.id='xfer-dlg'; m.className='orko-ask';
  const list = items.slice(0,8).map(r=>'• '+esc(r.split('/').pop())).join('<br>') + (items.length>8?`<br>… +${items.length-8} weitere`:'');
  m.innerHTML=`<div class="oa-box" style="width:min(460px,92vw)">
    <div class="oa-h"><span>${verb==='Kopieren'?'📋':'➡'} ${verb}</span></div>
    <div style="padding:6px 4px 10px">
      <div style="font-size:13px;color:var(--parch);margin-bottom:8px">${items.length} Element(e) ${verb.toLowerCase()} nach:</div>
      <div class="xfer-tgt">📁 ${esc(other.root)}:/${esc(other.path||'')}</div>
      <div class="xfer-list">${list}</div>
    </div>
    <div class="oa-bar"><button class="oa-x" id="xfer-cancel">Abbrechen</button><span class="oa-sp"></span>
      <button class="oa-send" id="xfer-ok">${verb}</button></div></div>`;
  document.body.appendChild(m); overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  $('#xfer-cancel').onclick=()=>m.remove();
  const go=()=>{ m.remove(); onOk(); };
  $('#xfer-ok').onclick=go;
  $('#xfer-ok').focus();
  // stopPropagation: sonst bubbelt jede Taste (nicht nur Enter) zum globalen Pane-Handler
  // hoch, waehrend der Dialog offen ist — der Fokus-Guard in cmdKeys erkennt einen fokussierten
  // <button> nicht (prueft nur INPUT/TEXTAREA/contentEditable/.CodeMirror).
  m.addEventListener('keydown',(ev)=>{ ev.stopPropagation(); if(ev.key==='Enter'){ ev.preventDefault(); go(); } }, true);
}
async function cmdRename(i, e){
  if(tab(i).root.startsWith('prov_')){
    return toast('🔗','Nicht umbenennbar','Einträge externer Quellen lassen sich hier nicht umbenennen.',null,null,true);
  }
  const nn=prompt('Neuer Name:', e.name); if(!nn || nn===e.name) return;
  try{ await _fsPost('rename', {root:tab(i).root, path:e.rel, newname:nn}); }
  catch(err){ return toast('⚠️','Umbenennen fehlgeschlagen', ''+err, null,null,true); }
  cmdLoad(i); toast('✎','Umbenannt', nn, null,null,false);
}
// Gestylter Löschen-Bestätigungsdialog (statt rohem confirm()) — analog zu cmdConfirmTransfer,
// weist auf den Papierkorb hin (Strg+Z macht rückgängig). Promise<boolean>.
function cmdConfirmDelete(names){
  return new Promise(res=>{
    document.querySelector('#del-dlg')?.remove();
    const m=document.createElement('div'); m.id='del-dlg'; m.className='orko-ask';
    const list=names.slice(0,8).map(n=>'• '+esc(n)).join('<br>') + (names.length>8?`<br>… +${names.length-8} weitere`:'');
    m.innerHTML=`<div class="oa-box" style="width:min(460px,92vw)">
      <div class="oa-h"><span>🗑 Löschen</span></div>
      <div style="padding:6px 4px 10px">
        <div style="font-size:13px;color:var(--parch);margin-bottom:8px">${names.length} Element(e) löschen:</div>
        <div class="xfer-list">${list}</div>
        <div style="font-size:11px;color:var(--ash);margin-top:8px">Landet im Papierkorb — Strg+Z macht es rückgängig.</div>
      </div>
      <div class="oa-bar"><button class="oa-x" id="del-cancel">Abbrechen</button><span class="oa-sp"></span>
        <button class="oa-send" id="del-ok">🗑 Löschen</button></div></div>`;
    document.body.appendChild(m); overlayEsc(m, ()=>{ m.remove(); res(false); return true; });
    m.onclick=(ev)=>{ if(ev.target===m){ m.remove(); res(false); } };
    const done=(v)=>{ m.remove(); res(v); };
    $('#del-cancel').onclick=()=>done(false);
    $('#del-ok').onclick=()=>done(true);
    $('#del-ok').focus();
    m.addEventListener('keydown',(ev)=>{ ev.stopPropagation(); if(ev.key==='Enter'){ ev.preventDefault(); done(true); } }, true);
  });
}
async function cmdDeleteSel(i){
  const t=tab(i); const sel=[...t.sel].map(idx=>t.entries[idx]); if(!sel.length) return;
  const items=sel.map(e=>e.rel);
  const isProv=t.root.startsWith('prov_');
  // Provider-Entitäten: KEIN Papierkorb → unwiderruflich, harter Confirm mit Tippen
  if(isProv){
    const names=sel.map(e=>e.name).join(', ');
    const ok=prompt(`⚠ UNWIDERRUFLICH in der externen Quelle löschen:\n${names}\n\nKein Papierkorb, kein Undo! Zum Bestätigen LÖSCHEN eintippen:`);
    if(ok!=='LÖSCHEN') return toast('✋','Abgebrochen','Nicht bestätigt',null,null,false);
  } else if(!await cmdConfirmDelete(sel.map(e=>e.name))) return;
  try{ for(const rel of items) await _fsPost('delete', {root:t.root, path:rel}); }
  catch(err){ return toast('⚠️','Löschen fehlgeschlagen', ''+err, null,null,true); }
  cmdLoad(i); toast('🗑', isProv?'In Quelle gelöscht':'Gelöscht', `${items.length} Element(e)`, null,null,false);
}
async function cmdMkdir(i){
  const t=tab(i);
  // Provider: neuer „Ordner" = neue Entität (Sektion bestimmt was)
  const isProv=t.root.startsWith('prov_');
  const sect=isProv?(t.path.split('/')[0]||''):'';
  const label=isProv ? (sect==='Aufgaben'?'Titel der neuen Aufgabe:'
                       : sect==='Kontakte'?'Name des neuen Kontakts:'
                       : `Neuer Eintrag in ${sect||'…'}:`)
                     : 'Ordnername:';
  const n=prompt(label); if(!n) return;
  try{ await _fsPost('mkdir', {root:t.root, path:(t.path?t.path+'/':'')+n}); }
  catch(err){ return toast('⚠️','Anlegen fehlgeschlagen', ''+err, null,null,true); }
  cmdLoad(i); toast(isProv?'✨':'📁', isProv?'In Quelle angelegt':'Ordner erstellt', n, null,null,false);
}
async function cmdNewFile(i){
  const n=prompt('Name der neuen Datei (Standard .md):'); if(!n) return;
  const t=tab(i); let res;
  try{ res=await _fsPost('newfile', {root:t.root, dir:t.path, name:n}); }
  catch(err){ return toast('⚠️','Datei fehlgeschlagen', ''+err, null,null,true); }
  cmdLoad(i); toast('📝','Datei erstellt', res.name||n, null,null,false);
}
// Deeplink zum aktuellen Ordner in die Zwischenablage (teilbar im LAN, z.B. an Melanie)
async function cmdCopyLink(i){
  // Vollen Zustand spiegeln (beide Panes + aktiver Pane + markierte Datei), dann den Hash teilen.
  cmdUpdateHash();
  // Host-URL ohne 127.0.0.1 (sonst für andere im LAN nutzlos) — aktuelle Origin nehmen
  const url=`${location.origin}${location.pathname}${location.hash}`;
  try{ await navigator.clipboard.writeText(url); toast('🔗','Link kopiert', location.hash, null,null,false); }
  catch(e){ prompt('Link kopieren:', url); }
}
// C1: absoluten Server-Pfad oder Dateinamen in die Zwischenablage (vom /api/fs/stat).
async function cmdCopyPath(i, e, kind){
  const t=tab(i);
  let val = (kind==='name') ? e.name : null;
  if(val==null){
    try{ const d=await (await fetch(`${ROOT}/api/fs/stat?root=${t.root}&path=${encodeURIComponent(e.rel)}`)).json();
      val=d.abspath||e.rel; }
    catch(err){ return toast('⚠️','Pfad nicht ermittelbar', ''+err, null,null,true); }
  }
  try{ await navigator.clipboard.writeText(val); toast('📋', kind==='name'?'Name kopiert':'Pfad kopiert', val, null,null,false); }
  catch(err){ prompt('Kopieren:', val); }
}
// C2: Eigenschaften-Dialog (read-only) — Groesse, Datum, Rechte, MIME, absoluter Pfad.
async function cmdProps(i, e){
  const t=tab(i);
  let d; try{ d=await (await fetch(`${ROOT}/api/fs/stat?root=${t.root}&path=${encodeURIComponent(e.rel)}`)).json(); }
  catch(err){ return toast('⚠️','Eigenschaften nicht abrufbar', ''+err, null,null,true); }
  document.querySelector('#cmd-props')?.remove();
  const rows=[
    ['Name', d.name],
    ['Typ', d.is_dir ? 'Ordner'+(d.child_count!=null?` (${d.child_count} Einträge)`:'') : (d.mime||'Datei')],
    ['Größe', d.is_dir?null:fmtSize(d.size)],
    ['Geändert', fmtDate(d.mtime)],
    ['Rechte', `${d.mode_rwx}  (${d.mode_octal})`],
    ['Pfad', d.abspath],
  ].filter(r=>r[1]!=null);
  const m=document.createElement('div'); m.id='cmd-props'; m.className='cmd-pal-ov';
  m.innerHTML=`<div class="cp-box props-box">
    <div class="props-head">${e.dir?'📁':'📄'} <b>${esc(d.name)}</b></div>
    <table class="props-tbl">${rows.map(r=>`<tr><td>${esc(r[0])}</td><td>${esc(''+r[1])}</td></tr>`).join('')}</table>
    <div class="props-actions"><button class="mini" id="props-copy">📋 Pfad kopieren</button>
      <button class="mini" id="props-close">Schließen</button></div></div>`;
  document.body.appendChild(m);
  overlayEsc(m, ()=>m.remove());
  m.onclick=(ev)=>{ if(ev.target===m) m.remove(); };
  $('#props-close').onclick=()=>m.remove();
  $('#props-copy').onclick=async()=>{ try{ await navigator.clipboard.writeText(d.abspath);
    toast('📋','Pfad kopiert', d.abspath, null,null,false); }catch(e){ prompt('Pfad:', d.abspath); } m.remove(); };
}
// Rechtsklick im Leerraum: Ordner-Aktionen. Ordner-KI-Aktionen (Steckbrief/Größen-Report/
// Duplikate/Namen säubern) gelten fuer den AKTUELLEN Ordner selbst — dieselben Werkzeuge,
// die bei Rechtsklick auf einen Unterordner (cmdMenu) verfuegbar sind, fehlten hier bislang.
function cmdEmptyMenu(ev, i){
  const t=tab(i);
  const items=[
    ['📝 Neue Markdown-Datei', ()=>cmdNewFile(i)],
    ['📁 Neuer Ordner', ()=>cmdMkdir(i)],
  ];
  if(CMD.clip) items.push([`📋 Einfügen (${CMD.clip.items.length})`, ()=>cmdPaste(i)]);
  items.push(['—', null]);
  if(!t.root.startsWith('prov_')){
    const hereName = t.path ? (t.path.split('/').pop()||t.path) : (({orko_data:'Heimat'}[t.root])||t.root);
    const hereE = {name: hereName, rel: t.path||'', dir:true};
    items.push(['🔮 Ordner-Steckbrief (Orko)', ()=>cmdFolderSteckbrief(i, hereE)]);
    items.push(['📊 Größen-Report', ()=>cmdDirTool('dir_size_report', i, null)]);
    items.push(['📐 Größe berechnen', ()=>cmdFolderSize(i, hereE)]);
    items.push(['👯 Duplikate finden', ()=>cmdDirTool('dupes_find', i, null)]);
    items.push(['🧼 Dateinamen säubern', ()=>cmdDirTool('names_clean', i, null)]);
    items.push(['—', null]);
  }
  items.push(['↻ Neu laden', ()=>cmdLoad(i)]);
  showMenu(ev.clientX, ev.clientY, items);
}

// ---- Tastatur ----
let _taBuf='', _taT=0;   // Type-ahead-Puffer (Asana/Finder: tippen springt zur Datei)
function cmdKeys(ev){
  // ── Foto-Vollbild-Viewer (Loupe) hat ABSOLUTEN Tastatur-Vorrang, solange offen ──
  // Eigenes Overlay über der ganzen App: ←→/0-5/X/Z/Tab/Esc gehören ihm. Nur in
  // einem echten Texteingabefeld (Such-Input) NICHT abfangen.
  if(PV.open){
    const af=document.activeElement;
    const inField = af && (af.tagName==='INPUT' || af.tagName==='TEXTAREA' || af.isContentEditable);
    if(!inField && cmdPhotoViewerKeys(ev)) return;
    if(inField) return;   // Such-Input im Viewer: Tasten dem Feld lassen
  }
  if(!$('#commander') || !$('#commander').classList.contains('open')) return;
  if($('#cmd-help')){ if(ev.key==='Escape'||ev.key==='?'){ $('#cmd-help').remove(); } return; }  // Hilfe offen
  if($('#scrim').classList.contains('open')) return;
  if($('#cmd-view')) return;        // Viewer/Editor offen -> Commander-Tasten aus
  // Upload-Modal offen -> Commander-Tasten aus. Nötig weil #up-drop (die Drop-Zone) ein
  // fokussierbares div mit tabindex ist, kein INPUT/TEXTAREA — der Fokus-Guard weiter unten
  // (Tag-Name-Check) erkennt es NICHT, sonst würde z.B. Backspace/F2/Pfeiltasten gleichzeitig
  // im Hintergrund-Pane UND im Modal wirken (Race analog zum gefixten Strg+D-Bubbling-Bug).
  if($('#up-modal')) return;
  // Fokus-Guard: in Eingabefeldern (input/textarea/CodeMirror/contenteditable) NICHT abfangen
  const a=document.activeElement;
  if(a && (a.tagName==='INPUT' || a.tagName==='TEXTAREA' || a.isContentEditable || a.closest('.CodeMirror'))) return;
  const i=CMD.active, t=tab(i), e=(t.cur!=null)?t.entries[t.cur]:null;
  const k=ev.key, mod=ev.ctrlKey||ev.metaKey;
  if(k==='Tab'){ ev.preventDefault(); CMD.active=1-CMD.active; cmdRender(0); cmdRender(1); cmdSyncTree(); cmdUpdateHashSoon(); return; }
  // Verzeichnis-Historie (Browser-Reflex): Alt+← zurück, Alt+→ vorwärts
  if(ev.altKey && k==='ArrowLeft'){ ev.preventDefault(); histGo(i, -1); return; }
  if(ev.altKey && k==='ArrowRight'){ ev.preventDefault(); histGo(i, +1); return; }
  // ── Tab-Steuerung (browser-sicher, Total-Commander-Stil) ──
  // Strg+T/Strg+W fängt der BROWSER ab (geschützt) — JS sieht sie nie, außer als
  // installierte PWA. Darum browser-freie Alt-Familie als Hauptweg, Strg-Varianten
  // zusätzlich (greifen als PWA, im Browser harmloser No-Op).
  if(mod && !ev.shiftKey && k==='Enter'){ ev.preventDefault(); cmdNewTab(i); return; }   // Strg+Enter = neuer Tab
  if(ev.altKey && !ev.shiftKey && (k==='w'||k==='W')){ ev.preventDefault(); cmdCloseTab(i); return; }   // Alt+W = Tab schließen
  if(ev.altKey && k==='.'){ ev.preventDefault(); cmdCycleTab(i, +1); return; }            // Alt+. = nächster Tab
  if(ev.altKey && k===','){ ev.preventDefault(); cmdCycleTab(i, -1); return; }            // Alt+, = voriger Tab
  if(ev.altKey && ev.shiftKey && (k==='t'||k==='T')){ ev.preventDefault(); cmdReopenTab(); return; }    // Alt+Shift+T = wiederherstellen
  // Strg+W / Strg+Shift+T: NUR als installierte PWA (standalone) — dort reicht der Browser sie
  // durch. Im normalen Tab fängt sie der Browser ab; KEIN preventDefault/No-op hier, sonst würde
  // Strg+W BEIDES tun (Cockpit-Tab + Browser-Tab). Im Tab also gar nicht anfassen.
  if(mod && !ev.shiftKey && (k==='w'||k==='W') && cmdIsStandalone()){ ev.preventDefault(); cmdCloseTab(i); return; }
  if(mod && ev.shiftKey && (k==='t'||k==='T') && cmdIsStandalone()){ ev.preventDefault(); cmdReopenTab(); return; }
  if(mod && ev.shiftKey && (k==='f'||k==='F')){ ev.preventDefault(); cmdSearch(i); return; }   // rekursive Suche
  if(mod && ev.shiftKey && (k==='i'||k==='I')){ ev.preventDefault(); cmdPhotoSearchPane(i); return; }  // semantische Foto-Suche
  if(mod && !ev.shiftKey && (k==='b'||k==='B')){ ev.preventDefault(); cmdBranchView(i); return; }  // Strg+B = rekursive Bild-Ansicht (Branch-View)
  if(mod && !ev.shiftKey && (k==='h'||k==='H')){ ev.preventDefault(); cmdToggleHidden(i); return; }  // Strg+H = versteckte Dateien
  if(mod && ev.shiftKey && (k==='c'||k==='C')){ ev.preventDefault(); cmdCompare(); return; }   // Panes vergleichen
  if(mod && (k==='p'||k==='P')){ ev.preventDefault(); cmdPalette(); return; }           // Command-Palette
  if(mod && (k==='z'||k==='Z')){ ev.preventDefault(); cmdUndo(); return; }             // Undo letzte Datei-Op
  if(mod && (k==='g'||k==='G')){ ev.preventDefault(); cmdGotoPath(i); return; }       // Gehe zu Pfad
  if(mod && (k==='d'||k==='D')){ ev.preventDefault(); cmdFavMenu(i); return; }     // Favoriten-Quickselect-Popup
  if(mod && (k==='+'||k==='=')){ ev.preventDefault(); cmdSelectPattern(i, true); return; }   // Muster markieren
  if(mod && (k==='a'||k==='A')){ ev.preventDefault();   // Strg+A = alles markieren / Strg+Shift+A = abwählen
    if(ev.shiftKey){ t.sel=new Set(); }
    else { t.sel=new Set(); t.entries.forEach((en,ix)=>{ if(!en.up) t.sel.add(ix); }); }
    cmdRender(i); return; }
  if(mod && k==='-'){ ev.preventDefault(); cmdSelectPattern(i, false); return; }              //Muster demarkieren
  // Esc im Hauptfenster: NICHT den Commander schließen (er IST die App → sonst schwarzer Screen).
  // Overlays (Lightbox/Modal/Filter/Hilfe) haben eigene Esc-Handler; hier nur ein offenes Filter-Feld schließen.
  if(k==='Escape'){ if(t.filter!=null){ t.filter=null; cmdRender(i); return; }
    if(t.sel.size>1){ t.sel=new Set(t.cur!=null?[t.cur]:[]); cmdRender(i); } return; }   // Mehrfachauswahl aufheben
  if(k==='?'){ ev.preventDefault(); cmdHelpOverlay(); return; }
  if(k==='G' && !mod){ ev.preventDefault(); toolGallery(); return; }   // Werkzeug-Galerie (Shift+G; g bleibt Type-ahead frei)
  if(k==='F2' && ev.shiftKey){ ev.preventDefault(); cmdMultiRename(i); return; }   // Shift+F2 = Multi-Rename
  if(mod && k===' ' && e && e.dir && !e.up){ ev.preventDefault(); cmdFolderSize(i, e); return; }  // Strg+Space = Ordnergröße
  if(ev.altKey && k==='Enter' && e && !e.up){ ev.preventDefault(); cmdProps(i, e); return; }      // Alt+Enter = Eigenschaften
  if(k==='F2' && e && !e.up){ ev.preventDefault(); cmdRenameInline(i, t.cur); return; }
  if(mod && (k==='f'||k==='F')){ ev.preventDefault(); cmdFilterOpen(i); return; }
  const grid = cmdView_(t)==='kacheln' || cmdView_(t)==='galerie';
  const cols = grid ? cmdCols(i) : 1;   // Spaltenzahl aus gerendertem Grid (Grid-aware Nav)
  // ArrowLeft = Ebene hoch NUR in Liste/Details (im Grid = Spalte links)
  if((k==='Backspace' || (k==='ArrowLeft' && !grid)) && t.path){ ev.preventDefault(); cmdGoUp(i); return; }
  if(mod && (k==='c'||k==='C')){ ev.preventDefault(); cmdClipboard(i,'copy'); return; }
  if(mod && (k==='x'||k==='X')){ ev.preventDefault(); cmdClipboard(i,'cut'); return; }
  if(mod && (k==='v'||k==='V')){ ev.preventDefault(); cmdPaste(i); return; }
  if(k==='Enter' && e){ ev.preventDefault(); cmdOpenEntry(i, e); return; }
  if(k===' ' && e && !e.up){ ev.preventDefault(); t.sel.has(t.cur)?t.sel.delete(t.cur):t.sel.add(t.cur);
    t._anchor=t.cur; t.cur=Math.min(t.entries.length-1, t.cur+1); cmdRender(i); cmdScrollToCur(i); return; }
  // Cursor-Bewegung: Pfeile (Grid-aware) / Home / End / PageUp/Down
  const moveTo=(idx)=>{ t.cur=Math.max(0,Math.min(t.entries.length-1,idx)); const ce=t.entries[t.cur];
    if(ev.shiftKey){
      // Bereich vom Anker bis zum neuen Cursor (ersetzt → Richtungswechsel verkleinert sauber, kein Kleben)
      if(t._anchor==null || !t.entries[t._anchor] || t.entries[t._anchor].up) t._anchor=t.cur;
      _rangeSel(t, t._anchor, t.cur);
    } else if(t.sel.size>1){
      // Mehrfachauswahl bleibt erhalten (Total-Commander): Pfeil bewegt NUR den Cursor, Esc deselektiert
      t._anchor=t.cur;
    } else {
      t.sel=(ce&&ce.up)?new Set():new Set([t.cur]); t._anchor=t.cur;   // Einzelauswahl folgt dem Cursor
    }
    cmdRender(i); cmdScrollToCur(i); cmdUpdateHashSoon(); };
  if(k==='ArrowDown' && t.entries.length){ ev.preventDefault(); moveTo((t.cur==null?-cols:t.cur)+cols); return; }
  if(k==='ArrowUp' && t.entries.length){ ev.preventDefault(); moveTo((t.cur==null?cols:t.cur)-cols); return; }
  if(k==='ArrowRight' && grid && t.entries.length){ ev.preventDefault(); moveTo((t.cur==null?-1:t.cur)+1); return; }
  if(k==='ArrowLeft' && grid && t.entries.length){ ev.preventDefault(); moveTo((t.cur==null?1:t.cur)-1); return; }
  if(k==='Home' && t.entries.length){ ev.preventDefault(); moveTo(t.entries.findIndex(x=>!x.up)); return; }
  if(k==='End' && t.entries.length){ ev.preventDefault(); moveTo(t.entries.length-1); return; }
  if(k==='PageDown' && t.entries.length){ ev.preventDefault(); moveTo((t.cur||0)+cols*4); return; }
  if(k==='PageUp' && t.entries.length){ ev.preventDefault(); moveTo((t.cur||0)-cols*4); return; }
  if((k==='t'||k==='T') && !mod){ ev.preventDefault(); treeToggle(); return; }
  if(k==='F3'){ ev.preventDefault(); if(e) cmdOpenEntry(i,e); return; }
  if(k==='F4'){ ev.preventDefault(); if(e && !e.dir) cmdView(i, e, 'edit'); return; }
  if(k==='F5'){ ev.preventDefault(); cmdTransferSel(i,true); return; }
  if(k==='F6'){ ev.preventDefault(); cmdTransferSel(i,false); return; }
  if(k==='F7'){ ev.preventDefault(); cmdMkdir(i); return; }
  if(k==='F11'){ ev.preventDefault(); cmdFullscreen(i); return; }   // aktiven Pane maximieren (Toggle)
  if(k==='F8'||k==='Delete'){ ev.preventDefault(); cmdDeleteSel(i); return; }
  // Type-ahead: druckbares Zeichen ohne Modifier → zur passenden Datei springen
  if(k.length===1 && !mod && !ev.altKey){
    if(performance.now()-_taT>900) _taBuf='';
    _taT=performance.now(); _taBuf+=k.toLowerCase();
    const idx=t.entries.findIndex(x=>!x.up && (x.name||'').toLowerCase().startsWith(_taBuf));
    if(idx>=0){ t.cur=idx; t.sel=new Set([idx]); cmdRender(i); cmdScrollToCur(i); }
  }
}
function cmdScrollToCur(i){ const box=$('#pane-'+CMD.panes[i].id); if(!box) return;
  const r=box.querySelector(`.cmd-row[data-idx="${tab(i).cur}"]`); if(r) r.scrollIntoView({block:'nearest'}); }
// Spaltenzahl im Grid (Kacheln/Galerie) aus dem gerenderten Layout: erste Reihe zählen
// (sichtbare Kacheln mit gleichem offsetTop wie die erste). Robust ggü. responsivem Umbruch.
function cmdCols(i){
  const box=$('#pane-'+CMD.panes[i].id); if(!box) return 1;
  const rows=[...box.querySelectorAll('.cmd-row')].filter(r=>r.offsetParent!==null && r.style.display!=='none');
  if(rows.length<2) return 1;
  const top0=rows[0].offsetTop; let n=0;
  for(const r of rows){ if(r.offsetTop===top0) n++; else break; }
  return Math.max(1, n);
}

// F2: Inline-Rename direkt in der Zeile (Asana-Style statt prompt)
function cmdRenameInline(i, idx){
  const t=tab(i), e=t.entries[idx]; if(!e || e.up) return;
  const box=$('#pane-'+CMD.panes[i].id); const row=box && box.querySelector(`.cmd-row[data-idx="${idx}"]`);
  const nameEl=row && row.querySelector('.cn'); if(!nameEl) return;
  const old=e.name;
  nameEl.innerHTML=`<input class="cn-edit" value="${esc(old)}">`;
  const inp=nameEl.querySelector('.cn-edit'); inp.focus();
  const dot=old.lastIndexOf('.'); inp.setSelectionRange(0, dot>0?dot:old.length);  // Name ohne Endung markiert
  const commit=async()=>{ const nv=inp.value.trim();
    if(!nv || nv===old){ cmdRender(i); return; }
    try{ await _fsPost('rename', {root:t.root, path:e.rel, newname:nv}); await cmdLoad(i); toast('✏️','Umbenannt', nv, null,null,false); }
    catch(err){ toast('⚠️','Fehler', ''+err, null,null,true); cmdRender(i); } };
  inp.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='Enter'){ ev.preventDefault(); commit(); }
    else if(ev.key==='Escape'){ ev.preventDefault(); cmdRender(i); } };
  inp.onblur=commit;
}

// ? : Tastatur-Hilfe-Overlay
function cmdHelpOverlay(){
  if($('#cmd-help')) { $('#cmd-help').remove(); return; }
  const rows=[
    ['↑ ↓','Cursor bewegen'],['Pos1 / Ende','erste / letzte Datei'],['Bild ↑/↓','seitenweise'],
    ['Enter','öffnen / betreten'],['Rücktaste / ←','Ebene hoch'],['Alt+← / Alt+→','Verzeichnis-Historie'],
    ['Tab','Pane wechseln'],
    ['Leertaste','markieren + weiter'],['⇧ + ↑↓','Auswahl erweitern'],['Strg+A','alles markieren'],
    ['Strg+ + / Strg+-','Muster (de)markieren'],
    ['Tippen','Schnellsprung zur Datei'],['Strg+F  /','filtern'],['Strg+⇧+F','Suche (Name + Inhalt, rekursiv)'],
    ['F2','umbenennen (inline)'],['⇧+F2','Mehrfach-Umbenennen'],
    ['Strg+C / X / V','kopieren / ausschneiden / einfügen'],['F3','ansehen'],['F4','bearbeiten'],
    ['F5 / F6','kopieren / verschieben in anderen Pane'],['F7','neuer Ordner'],['F8 / Entf','löschen'],
    ['Alt+Enter','Eigenschaften'],['Strg+Leertaste','Ordnergröße berechnen'],
    ['Strg+Enter','neuer Tab'],['Alt+W','Tab schließen'],['Alt+, / Alt+.','voriger / nächster Tab'],
    ['Alt+⇧+T','Tab wiederherstellen'],['Mittelklick','Tab schließen'],['Doppelklick','neuer Tab (Leiste)'],
    ['F11','Pane-Vollbild'],
    ['Strg+P','Command-Palette'],['Strg+D','Favoriten / Verzeichnis-Sprung'],['Strg+G','gehe zu Pfad'],
    ['Strg+Z','Undo letzte Datei-Operation'],['⇧+G','Werkzeug-Galerie'],['Strg+⇧+C','Panes vergleichen'],
    ['T','Baum ein/aus'],['Strg+H','versteckte Dateien'],['Strg+B','alle Bilder (rekursiv)'],
    ['Strg+⇧+I','semantische Foto-Suche'],['?','diese Hilfe'],['Esc','schließen'],
  ];
  const el=document.createElement('div'); el.id='cmd-help'; el.className='cmd-help-ov';
  el.innerHTML=`<div class="ch-box"><div class="ch-h">⌨ Tastatur — orkommander</div>
    <div class="ch-grid">${rows.map(([k,d])=>`<kbd>${esc(k)}</kbd><span>${esc(d)}</span>`).join('')}</div>
    <div class="ch-f">Esc oder ? schließt</div></div>`;
  el.onclick=(ev)=>{ if(ev.target===el || ev.target.closest('.ch-f')) el.remove(); };
  document.body.appendChild(el);
}

// Pane-Vergleich (Strg+Shift+C): markiert in BEIDEN Panes, was fehlt/neuer/unterschiedlich ist (TC-Stil)
function cmdCompare(){
  const A=tab(0), B=tab(1);
  const mapB=new Map(B.entries.filter(e=>!e.up&&!e.dir).map(e=>[e.name, e]));
  const mapA=new Map(A.entries.filter(e=>!e.up&&!e.dir).map(e=>[e.name, e]));
  let diff=0;
  A.sel=new Set(); B.sel=new Set();
  // Links markieren: fehlt rechts ODER neuer/größer als rechts
  A.entries.forEach((e,ix)=>{ if(e.up||e.dir) return; const b=mapB.get(e.name);
    if(!b || (e.mtime||0)>(b.mtime||0) || (e.size||0)!==(b.size||0)){ A.sel.add(ix); diff++; } });
  // Rechts markieren: fehlt links ODER neuer/größer als links
  B.entries.forEach((e,ix)=>{ if(e.up||e.dir) return; const a=mapA.get(e.name);
    if(!a || (e.mtime||0)>(a.mtime||0) || (e.size||0)!==(a.size||0)){ B.sel.add(ix); } });
  cmdRender(0); cmdRender(1);
  toast('⇄','Panes verglichen', `${diff} Unterschied(e) markiert · F5/F6 gleicht ab`, null,null,false);
}
// Rekursive Inhalts-Suche (Strg+Shift+F) — Dateiname + optional Inhalt, Treffer springt in den Ordner
function cmdSearch(i){
  if($('#cmd-search')){ $('#cmd-search').remove(); return; }
  const t=tab(i);
  if(t.root.startsWith('prov_')){
    return toast('🔗','Suche nicht verfügbar','In externen Quellen funktioniert die rekursive Suche nicht — nutze die Suche des Dienstes selbst.',null,null,true);
  }
  const el=document.createElement('div'); el.id='cmd-search'; el.className='cmd-pal-ov';
  el.innerHTML=`<div class="cp-box cs-box">
    <div class="cs-head"><input class="cp-in" id="cs-in" placeholder="Suche in ${esc(t.root)}:/${esc(t.path||'')} … (rekursiv)">
      <label class="cs-toggle"><input type="checkbox" id="cs-content"> Inhalt</label></div>
    <div class="cp-list" id="cs-list"><div class="cp-empty">Suchbegriff eingeben…</div></div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  const inp=$('#cs-in'), list=$('#cs-list'); let timer=0, hits=[], sel=0;
  const run=async()=>{
    const q=inp.value.trim(); if(!q){ list.innerHTML='<div class="cp-empty">Suchbegriff eingeben…</div>'; return; }
    list.innerHTML='<div class="cp-empty"><div class="ring"></div>sucht…</div>';
    const content=$('#cs-content').checked?1:0;
    try{ const d=await (await fetch(`${ROOT}/api/fs/search?root=${t.root}&path=${encodeURIComponent(t.path||'')}&q=${encodeURIComponent(q)}&content=${content}`)).json();
      hits=d.hits||[]; sel=0;
      if(!hits.length){ list.innerHTML=`<div class="cp-empty">— keine Treffer (${d.scanned} durchsucht) —</div>`; return; }
      list.innerHTML=hits.map((h,n)=>`<div class="cp-item cs-hit${n===0?' sel':''}" data-n="${n}">
        <span class="cp-l">${h.where==='inhalt'?'📄':fileIcon({kind:h.kind,name:h.name})} ${esc(h.name)}<small class="cs-dir"> · /${esc(h.dir)}</small>${h.line?`<small class="cs-line">${esc(h.line)}</small>`:''}</span>
        <span class="cp-h">${h.where}</span></div>`).join('')
        + (d.capped?'<div class="cp-empty">… Limit erreicht, verfeinere die Suche</div>':'');
    }catch(e){ list.innerHTML='<div class="cp-empty">Suche fehlgeschlagen</div>'; }
  };
  const go=(n)=>{ const h=hits[n]; if(!h) return; el.remove();
    cmdGo(i, h.dir); setTimeout(()=>{ const tt=tab(i); const ix=tt.entries.findIndex(e=>e.rel===h.rel); if(ix>=0){ tt.cur=ix; tt.sel=new Set([ix]); cmdRender(i); cmdScrollToCur(i); } }, 350); };
  inp.oninput=()=>{ clearTimeout(timer); timer=setTimeout(run, 250); };
  $('#cs-content').onchange=run;
  inp.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='ArrowDown'){ ev.preventDefault(); sel=Math.min(sel+1,hits.length-1); list.querySelectorAll('.cs-hit').forEach((e,n)=>e.classList.toggle('sel',n===sel)); list.querySelector('.cs-hit.sel')?.scrollIntoView({block:'nearest'}); }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); sel=Math.max(sel-1,0); list.querySelectorAll('.cs-hit').forEach((e,n)=>e.classList.toggle('sel',n===sel)); list.querySelector('.cs-hit.sel')?.scrollIntoView({block:'nearest'}); }
    else if(ev.key==='Enter'){ ev.preventDefault(); go(sel); }
    else if(ev.key==='Escape'){ el.remove(); } };
  list.onclick=(ev)=>{ const it=ev.target.closest('.cs-hit'); if(it) go(+it.dataset.n); };
  inp.focus();
}

// Command-Palette (Strg+P) — Fuzzy-Suche über alle Aktionen/Tools/Ordner. Multiplikator: alles ohne Shortcut-Lernen.
function cmdPalette(){
  if($('#cmd-pal')){ $('#cmd-pal').remove(); return; }
  const i=CMD.active, t=tab(i);
  const cmds=[];
  // statische Aktionen
  cmds.push(
    {label:'Neuer Ordner', hint:'F7', run:()=>cmdMkdir(i)},
    {label:'Neue Markdown-Datei', hint:'', run:()=>cmdNewFile(i)},
    {label:'Dateien hochladen', hint:'', run:()=>uploadOpen(t.root,t.path)},
    {label:'Gehe zu Pfad…', hint:'Strg+G', run:()=>cmdGotoPath(i)},
    {label:'Favoriten / Lesezeichen…', hint:'Strg+D', run:()=>cmdFavMenu(i)},
    {label:'💬 KI-Chat starten…', hint:'', run:()=>cmdChatPicker(i)},
    {label:'💬 Chat-Übersicht (alle Sessions)', hint:'', run:()=>cmdChatOverview()},
    {label:'💾 System & Speicher', hint:'', run:()=>cmdSystemPanel()},
    {label:'🖼️ Datei-Vorschauen umschalten (PDF/Video)', hint:'', run:()=>cmdTogglePreviews()},
    {label:'Mehrfach umbenennen…', hint:'Shift+F2', run:()=>cmdMultiRename(i)},
    {label:'Auswahl per Muster…', hint:'Strg++', run:()=>cmdSelectPattern(i,true)},
    {label:'Suchen (rekursiv, Inhalt)…', hint:'Strg+Shift+F', run:()=>cmdSearch(i)},
    {label:'Panes vergleichen', hint:'Strg+Shift+C', run:()=>cmdCompare()},
    {label:'Rückgängig (letzte Aktion)', hint:'Strg+Z', run:()=>cmdUndo()},
    {label:'Werkzeug-Galerie', hint:'G', run:()=>toolGallery()},
    {label:'Agent hier starten', hint:'', run:()=>agentSpawn(t.root,t.path)},
    {label:'Laufende Missionen', hint:'', run:()=>missionList()},
    {label:'Baum ein/aus', hint:'T', run:()=>treeToggle()},
    {label:'Tastatur-Hilfe', hint:'?', run:()=>cmdHelpOverlay()},
  );
  // Tools (render)
  (typeof TOOLS!=='undefined'?TOOLS:[]).filter(x=>x.kind==='render').forEach(x=>{
    cmds.push({label:'🛠 '+x.title, hint:x.subtitle||'', run:()=>{
      const c=(t.cur!=null)?t.entries[t.cur]:null; const needsFile=(x.fields||[]).some(f=>f.type==='file'||f.type==='multifile');
      if(needsFile && c && !c.up && c.kind==='image') cmdToTool(x.id,i,c); else { window.cmdOutTarget={root:t.root,path:t.path}; openTool(x); } }});
  });
  // Mounts + Favoriten → hinspringen
  CMD.roots.forEach(([k,l])=>cmds.push({label:'📂 '+l.replace(/^\S+\s/,''), hint:k, run:()=>sideGo(k,'')}));
  favs().forEach(f=>cmds.push({label:'★ '+f.label, hint:f.root, run:()=>sideGo(f.root,f.path)}));

  const el=document.createElement('div'); el.id='cmd-pal'; el.className='cmd-pal-ov';
  el.innerHTML=`<div class="cp-box"><input class="cp-in" id="cp-in" placeholder="Befehl, Werkzeug oder Ordner… (Tippen filtert, ↑↓ Enter)">
    <div class="cp-list" id="cp-list"></div></div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  const inp=$('#cp-in'), list=$('#cp-list'); let sel=0, shown=cmds;
  const fuzzy=(q,s)=>{ q=q.toLowerCase(); s=s.toLowerCase(); let j=0; for(const ch of q){ j=s.indexOf(ch,j); if(j<0) return false; j++; } return true; };
  const render=()=>{ list.innerHTML=shown.map((c,n)=>`<div class="cp-item${n===sel?' sel':''}" data-n="${n}"><span class="cp-l">${esc(c.label)}</span><span class="cp-h">${esc(c.hint||'')}</span></div>`).join('')||'<div class="cp-empty">— nichts gefunden —</div>';
    const s=list.querySelector('.cp-item.sel'); if(s) s.scrollIntoView({block:'nearest'}); };
  const filter=()=>{ const q=inp.value.trim(); shown=q?cmds.filter(c=>fuzzy(q,c.label+' '+c.hint)):cmds; sel=0; render(); };
  inp.oninput=filter;
  inp.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='ArrowDown'){ ev.preventDefault(); sel=Math.min(sel+1,shown.length-1); render(); }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); sel=Math.max(sel-1,0); render(); }
    else if(ev.key==='Enter'){ ev.preventDefault(); const c=shown[sel]; el.remove(); if(c) c.run(); }
    else if(ev.key==='Escape'){ el.remove(); } };
  list.onclick=(ev)=>{ const it=ev.target.closest('.cp-item'); if(it){ const c=shown[+it.dataset.n]; el.remove(); if(c) c.run(); } };
  filter(); inp.focus();
}

// Zentrale Tool-Galerie — alle Werkzeuge gruppiert entdeckbar (W5)
const TG_GROUPS=[['create','✦ Erschaffen'],['edit','🎨 Bild bearbeiten'],['media','🎬 Medien & Text']];
function toolGallery(){
  if($('#tool-gal')){ $('#tool-gal').remove(); return; }
  const tools=(typeof TOOLS!=='undefined'&&TOOLS)?TOOLS:[];
  const t=tab(CMD.active); const cur=(t.cur!=null)?t.entries[t.cur]:null;
  const curImg = cur && !cur.up && cur.kind==='image' ? cur : null;
  const sections=TG_GROUPS.map(([key,label])=>{
    const inG=tools.filter(x=>(x.group||'')===key && x.kind==='render');
    if(!inG.length) return '';
    return `<div class="tg-sec"><div class="tg-h">${label}</div><div class="tg-grid">`+
      inG.map(x=>`<button class="tg-tool${x.ready===false?' locked':''}" data-id="${x.id}" title="${esc(x.ready===false&&x.hint?x.hint:(x.subtitle||''))}">
        <span class="tg-ic">${x.icon||'🔧'}</span><span class="tg-nm">${esc(x.title)}</span>
        ${x.ready===false?'<span class="tg-lock">⏳</span>':''}</button>`).join('')+`</div></div>`;
  }).join('');
  const el=document.createElement('div'); el.id='tool-gal'; el.className='cmd-help-ov';
  el.innerHTML=`<div class="tg-box"><div class="tg-top"><span class="tg-title">⚒ Werkzeuge</span>
    <span class="tg-sub">${curImg?'für <b>'+esc(curImg.name)+'</b>':'Datei im Werkzeug wählen'}</span>
    <button class="tg-x" title="Schließen (Esc)">✕</button></div>${sections}</div>`;
  document.body.appendChild(el); el.tabIndex=-1;
  el.onclick=(ev)=>{ if(ev.target===el || ev.target.closest('.tg-x')) el.remove(); };
  overlayEsc(el, ()=>el.remove());
  el.querySelectorAll('.tg-tool').forEach(b=>b.onclick=()=>{
    const tool=tools.find(x=>x.id===b.dataset.id); if(!tool) return;
    if(tool.ready===false){ toast('🔌','Werkzeug nicht bereit', tool.hint || (tool.title+' — Modell lädt'), null,null,true); return; }
    el.remove();
    const i=CMD.active, t2=tab(i), c2=(t2.cur!=null)?t2.entries[t2.cur]:null;
    // Tool braucht Eingabebild + Cursor steht auf einem Bild → direkt mit dieser Datei starten
    const needsFile=(tool.fields||[]).some(f=>f.type==='file'||f.type==='multifile');
    if(needsFile && c2 && !c2.up && c2.kind==='image'){ cmdToTool(tool.id, i, c2); }
    else { window.cmdOutTarget={root:t2.root, path:t2.path}; openTool(tool); }
  });
  // Grid-Cursor: Buttons sind zwar nativ per Tab erreichbar, aber ohne sichtbaren Cursor
  // schwer zu ueberblicken bei vielen Werkzeugen — Pfeiltasten wandern spaltenweise wie im
  // Datei-Grid (cmdCols-Pattern), Enter aktiviert die aktuell markierte Kachel.
  const btns=()=>[...el.querySelectorAll('.tg-tool')];
  let gCur=0;
  const markT=()=>{ const bs=btns(); gCur=Math.max(0,Math.min(gCur,bs.length-1));
    bs.forEach((b,n)=>b.classList.toggle('on', n===gCur)); bs[gCur]?.scrollIntoView({block:'nearest'}); };
  const colsIn=(sec)=>{ const cs=getComputedStyle(sec); const n=(cs.gridTemplateColumns.match(/\S+/g)||[]).length; return n||1; };
  markT();
  el.onkeydown=(ev)=>{ ev.stopPropagation();
    const bs=btns(); if(!bs.length) return;
    const sec=bs[gCur]?.closest('.tg-grid'); const cols=sec?colsIn(sec):1;
    if(ev.key==='ArrowRight'){ ev.preventDefault(); gCur=Math.min(gCur+1,bs.length-1); markT(); }
    else if(ev.key==='ArrowLeft'){ ev.preventDefault(); gCur=Math.max(gCur-1,0); markT(); }
    else if(ev.key==='ArrowDown'){ ev.preventDefault(); gCur=Math.min(gCur+cols,bs.length-1); markT(); }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); gCur=Math.max(gCur-cols,0); markT(); }
    else if(ev.key==='Enter'){ ev.preventDefault(); bs[gCur]?.click(); }
  };
  el.focus();
}

// Strg+F / / : Quick-Filter öffnen (non-destruktiv)
function cmdFilterOpen(i){
  const t=tab(i); if(t.filter==null) t.filter=''; cmdRender(i);
  const box=$('#pane-'+CMD.panes[i].id); const inp=box && box.querySelector('.cf-in');
  if(inp){ inp.focus(); inp.oninput=()=>{ t.filter=inp.value; const ae=document.activeElement; cmdRender(i);
      const ni=$('#pane-'+CMD.panes[i].id).querySelector('.cf-in'); if(ni){ ni.focus(); ni.setSelectionRange(inp.value.length,inp.value.length);} };
    inp.onkeydown=(ev)=>{ ev.stopPropagation(); if(ev.key==='Escape'){ t.filter=null; cmdRender(i); } };
    box.querySelector('.cf-x').onclick=()=>{ t.filter=null; cmdRender(i); };
  }
}

// ---- Agent-Edit: Datei im Ordner-Kontext bearbeiten, Diff vor Schreiben ----
async function agentEdit(i, e, action){
  const t=tab(i);
  const scrim=$('#scrim'), body=$('#panel-body');
  scrim.classList.add('open');
  body.innerHTML=`<h2>🪄 Orko arbeitet…</h2><div class="pst">${esc(e.name)} · Kontext aus /${esc(t.path)}</div>
    <div class="casting"><div class="ring"></div>Orko bearbeitet im Ordner-Kontext…</div>`;
  let d;
  try{
    const fd=new FormData(); fd.append('root',t.root); fd.append('path',e.rel); fd.append('action',action);
    const r=await fetch(`${ROOT}/api/agent/edit`,{method:'POST',body:fd});
    if(!r.ok) throw new Error((await r.json()).detail||r.status);
    d=await r.json();
  }catch(err){ body.innerHTML=`<h2>⚠️ Fehlgeschlagen</h2><div class="errbox">${esc(''+err)}</div>
    <button class="cast" onclick="$('#scrim').classList.remove('open')">Schließen</button>`; return; }
  // Diff-Ansicht (einfacher Zeilen-Diff: alt rot / neu grün)
  const diff = lineDiff(d.original||'', d.proposal||'');
  const layers = d.context_layers||0;
  body.innerHTML=`<h2>🪄 ${esc(AGENT_LABEL[action]||action)}</h2>
    <div class="pst">${esc(e.name)} · ${layers} Kontext-Schicht(en) · Modell: ${esc(d.tier_used)}
      · Ziel: ${d.output==='newfile'?'neue Datei daneben':'ersetzt Original (Undo möglich)'}</div>
    <div class="diffbox">${diff}</div>
    <div class="diffbtns">
      <button class="cast" id="ag-apply">✓ Übernehmen</button>
      <button class="mini" id="ag-retry">↻ Nochmal</button>
      <button class="mini" id="ag-cancel">✕ Verwerfen</button>
    </div>`;
  $('#ag-cancel').onclick=()=>scrim.classList.remove('open');
  $('#ag-retry').onclick=()=>agentEdit(i, e, action);
  $('#ag-apply').onclick=async()=>{
    const fd=new FormData(); fd.append('root',t.root); fd.append('path',e.rel);
    fd.append('content',d.proposal); fd.append('output',d.output); fd.append('suffix',d.suffix||'.md');
    const r=await fetch(`${ROOT}/api/agent/apply`,{method:'POST',body:fd});
    if(!r.ok){ let m='HTTP '+r.status; try{ const d2=(await r.json()).detail; if(d2) m=typeof d2==='string'?d2:JSON.stringify(d2); }catch(e2){}
      toast('⚠️','Übernehmen fehlgeschlagen', ''+m, null,null,true); return; }   // KEIN Erfolgs-Toast bei Fehler
    const res=await r.json();
    scrim.classList.remove('open'); cmdLoad(i);
    toast('🪄','Orko fertig', res.written||e.name, null,null,false);
  };
}
const AGENT_LABEL={rewrite:'Umformuliert',extend:'Erweitert',summarize:'Zusammengefasst',newfile:'Neue Datei'};
// Minimaler Zeilen-Diff (kein npm): gleiche Zeilen grau, geänderte alt rot / neu grün
function lineDiff(a, b){
  const A=a.split('\n'), B=b.split('\n'); const out=[];
  const setB=new Set(B);
  A.forEach(l=>{ if(!setB.has(l) && l.trim()) out.push(`<div class="dl del">- ${esc(l)}</div>`); });
  const setA=new Set(A);
  B.forEach(l=>{ out.push(setA.has(l)?`<div class="dl">  ${esc(l)}</div>`:`<div class="dl add">+ ${esc(l)}</div>`); });
  return out.join('')||'<div class="dl">(kein Unterschied)</div>';
}

// ── Baum-Navigation (lazy, ausklappbar) — togglebar, navigiert linken Pane ──
// Baum-State persistent: welche Äste offen sind, überlebt Reload (Multi-Expand erlaubt).
function _treeLoadExpanded(){ try{ return new Set(JSON.parse(localStorage.getItem('orkoTreeExp')||'[]')); }catch(e){ return new Set(); } }
function _treeSaveExpanded(){ try{ localStorage.setItem('orkoTreeExp', JSON.stringify([...TREE.expanded])); }catch(e){} }
const TREE = { open:false, expanded:_treeLoadExpanded(), root:'orko_data' };
function treeToggle(){ TREE.open=!TREE.open; localStorage.setItem('orkoTree', TREE.open?'1':'0'); renderTree();
  const b=$('#act-tree'); if(b) b.classList.toggle('on', TREE.open);
  sbScrimSync(); }
// Pane-Vollbild (F11): aktiven Pane maximieren, anderen ausblenden. Toggle.
function cmdFullscreen(paneIdx){
  const i = (paneIdx==null) ? CMD.active : paneIdx;
  const cls='fs-pane-'+i, other='fs-pane-'+(1-i);
  const on=document.body.classList.contains(cls);
  document.body.classList.remove('fs-pane-0','fs-pane-1');
  let badge=$('#cmd-fsbadge');
  if(!on){ document.body.classList.add(cls);
    if(!badge){ badge=document.createElement('div'); badge.id='cmd-fsbadge'; badge.className='cmd-fsbadge';
      badge.onclick=()=>cmdFullscreen(i); document.body.appendChild(badge); }
    badge.textContent='⛶ Vollbild verlassen (F11)'; badge.style.display='block';
  } else if(badge){ badge.style.display='none'; }
}
// Mobiler Drawer-Backdrop: erscheint mit offener Sidebar, Tap schließt (Touch-tauglich)
function sbScrimSync(){
  let sc=$('#sb-scrim');
  if(!sc){ sc=document.createElement('div'); sc.id='sb-scrim'; sc.className='sb-scrim';
    sc.onclick=()=>{ if(TREE.open) treeToggle(); }; document.body.appendChild(sc); }
  sc.classList.toggle('on', TREE.open);
}
async function treeChildren(root, path){
  try{ return (await (await fetch(`${ROOT}/api/fs/tree?root=${root}&path=${encodeURIComponent(path)}`)).json()).dirs||[]; }
  catch(e){ return []; }
}
// Sidebar navigiert den AKTIVEN Pane (egal ob links/rechts)
function sideGo(root, path){ const t=tab(CMD.active); t.root=root; t.path=path||''; cmdLoad(CMD.active); }
let ROOTS_CACHE=null;
async function loadRoots(){ if(ROOTS_CACHE) return ROOTS_CACHE;
  try{ ROOTS_CACHE=await (await fetch(`${ROOT}/api/fs/roots`)).json(); }catch(e){ ROOTS_CACHE=[]; }
  return ROOTS_CACHE; }
const ROOT_ICON={orko_data:'🏠', orko:'📦', inbox:'☁', outbox:'☁'};

async function renderTree(){
  const tgl=$('#act-tree'); if(tgl) tgl.classList.toggle('on', TREE.open);   // Toggle spiegelt Sidebar-Zustand
  // Mobile: Klick in den Pane-Bereich schließt den Sidebar-Drawer (Backdrop-Konvention)
  if(TREE.open && innerWidth<=720 && !window._treeBackdropWired){
    window._treeBackdropWired=true;
    document.addEventListener('pointerdown', (ev)=>{
      if(innerWidth>720 || !TREE.open) return;
      if(ev.target.closest('.cmd-tree') || ev.target.closest('#act-tree')) return;
      if(ev.target.closest('.cmd-panes')) treeToggle();
    });
  }
  let el=$('#cmd-tree');
  if(!el){
    const panes=$('.cmd-panes');
    let wrap=$('#cmd-main');
    if(panes && !wrap){ wrap=document.createElement('div'); wrap.id='cmd-main'; wrap.className='cmd-main';
      panes.parentNode.insertBefore(wrap, panes); wrap.appendChild(panes); }
    el=document.createElement('div'); el.id='cmd-tree'; el.className='cmd-tree';
    if(wrap) wrap.insertBefore(el, wrap.firstChild);
  }
  el.classList.toggle('open', TREE.open);
  if(!TREE.open){ el.innerHTML=''; return; }
  const roots=await loadRoots(); const favList=favs();
  const at=tab(CMD.active);
  // SEKTION 1: Mountpoints (mit Pfad, .env-CRUD-Hinweis)
  const mounts=roots.map(r=>{
    const lbl=CMD.roots.find(x=>x[0]===r.key); const nm=r.label || (lbl?lbl[1]:r.key);
    const active=at.root===r.key?'on':'';
    if(r.mount) return `<div class="sb-row mount ${active}" data-mr="${r.key}" title="${esc(r.path)}">
      <span class="sb-ic">${r.key.startsWith('mnt_rc_')?'☁':'🔌'}</span><span class="sb-nm">${esc(nm.replace(/^\S+\s/,''))}</span>
      <span class="sb-act"><i data-umount="${esc(r.key)}" title="Aushängen">⏏</i></span></div>`;
    return `<div class="sb-row mount ${active}" data-mr="${r.key}" title="${esc(r.path)}">
      <span class="sb-ic">${ROOT_ICON[r.key]||'📁'}</span><span class="sb-nm">${esc(nm.replace(/^\S+\s/,''))}</span>
      <span class="sb-path">${esc(r.path)}</span></div>`;
  }).join('');
  // SEKTION 2: Favoriten (CRUD)
  const favs_html=favList.length? favList.map((f,idx)=>
    `<div class="sb-row fav-row" data-fav="${idx}" draggable="true" title="${esc(f.root)}/${esc(f.path)}">
      <span class="sb-ic">★</span><span class="sb-nm">${esc(f.label)}</span>
      <span class="sb-act"><i data-favren="${idx}" title="Umbenennen">✎</i><i data-favdel="${idx}" title="Entfernen">×</i></span>
    </div>`).join('')
    : `<div class="sb-empty">Ordner hierher ziehen<br><span class="sb-empty-sub">oder ＋ für den aktuellen</span></div>`;
  // SEKTION 3: Baum (für aktive Wurzel)
  TREE.root = at.root;
  // Multi-Open-Akkordeon: jede Sektion unabhängig auf/zu, persistiert pro User.
  // Default (erster Start): nur Baum offen.
  let sbState; try{ sbState=JSON.parse(localStorage.getItem('sbOpen2')); }catch(e){}
  if(!sbState || typeof sbState!=='object') sbState={mnt:false, fav:false, tree:true};
  const sec=(k)=>sbState[k]?'':' col';
  el.innerHTML=`
    <div class="sb-sec${sec('mnt')}" data-sec="mnt">
      <div class="sb-h" data-sectoggle="mnt"><span class="sb-chev"></span><span class="sb-ti">Mountpoints</span>
        <button class="sb-add" id="sb-mount" title="Cloud / USB / Netzwerk einbinden">＋</button></div>
      <div class="sb-body"><div class="sb-inner">${mounts}</div></div></div>
    <div class="sb-sec${sec('fav')}" data-sec="fav">
      <div class="sb-h" data-sectoggle="fav"><span class="sb-chev"></span><span class="sb-ti">Favoriten</span>
        <button class="sb-add" id="sb-favadd" title="aktuellen Ordner merken">＋</button></div>
      <div class="sb-body"><div class="sb-inner">${favs_html}</div></div></div>
    <div class="sb-sec sb-treesec${sec('tree')}" data-sec="tree">
      <div class="sb-h" data-sectoggle="tree"><span class="sb-chev"></span><span class="sb-ti">Baum</span>
        <span class="sb-h-tag">${esc(TREE.root)}</span></div>
      <div class="sb-body"><div class="tree-body" id="tree-body"></div></div></div>`;
  // Multi-Open-Toggle: jede Sektion unabhängig auf/zu, Zustand persistiert (Header-Klick, NICHT ＋)
  el.querySelectorAll('.sb-h[data-sectoggle]').forEach(h=>h.onclick=(ev)=>{
    if(ev.target.closest('.sb-add')) return;
    const k=h.dataset.sectoggle, sc=h.closest('.sb-sec');
    const open=sc.classList.toggle('col');           // toggle gibt true zurück wenn JETZT col(=zu)
    sbState[k]=!open;
    localStorage.setItem('sbOpen2', JSON.stringify(sbState));
  });
  // Mountpoint-Klick = aktiver Pane dorthin
  el.querySelectorAll('.sb-row.mount').forEach(r=>r.onclick=async(ev)=>{
    if(ev.target.dataset.umount!=null){ ev.stopPropagation();   // ⏏ = aushängen statt navigieren
      await fetch(`${ROOT}/api/mounts/unmount`,{method:'POST',body:new URLSearchParams({root_key:ev.target.dataset.umount})});
      toast('⏏','Ausgehängt','',null,null,false); ROOTS_CACHE=null; renderTree(); return; }
    sideGo(r.dataset.mr,''); });
  // Favoriten: navigieren + CRUD
  el.querySelectorAll('.fav-row').forEach(r=>{
    r.onclick=(ev)=>{
      const idx=+r.dataset.fav;
      if(ev.target.dataset.favdel!=null){ const f=favs(); f.splice(+ev.target.dataset.favdel,1); setFavs(f); renderTree(); return; }
      if(ev.target.dataset.favren!=null){ const f=favs(); const nn=prompt('Favorit umbenennen:', f[idx].label); if(nn){ f[idx].label=nn; setFavs(f); renderTree(); } return; }
      const f=favs()[idx]; sideGo(f.root, f.path);
    };
    // Favoriten untereinander per Drag sortieren
    r.ondragstart=(ev)=>{ ev.dataTransfer.setData('text/x-orko-fav', r.dataset.fav); r.classList.add('dragging'); };
    r.ondragend=()=>r.classList.remove('dragging');
    r.ondragover=(ev)=>{ if(ev.dataTransfer.types.includes('text/x-orko-fav')){ ev.preventDefault(); r.classList.add('drop-into'); } };
    r.ondragleave=()=>r.classList.remove('drop-into');
    r.ondrop=(ev)=>{ r.classList.remove('drop-into');
      const from=ev.dataTransfer.getData('text/x-orko-fav'); if(from==='') return;
      ev.preventDefault(); const f=favs(); const [moved]=f.splice(+from,1); f.splice(+r.dataset.fav,0,moved); setFavs(f); renderTree(); };
  });
  // Favoriten-Sektion als Drop-Zone: Ordner aus einem Pane hierher ziehen = merken
  const favSec=el.querySelector('.sb-sec[data-sec="fav"]');
  if(favSec){
    favSec.ondragover=(ev)=>{ if(ev.dataTransfer.types.includes('application/x-orko')){ ev.preventDefault(); favSec.classList.add('fav-drop'); } };
    favSec.ondragleave=(ev)=>{ if(!favSec.contains(ev.relatedTarget)) favSec.classList.remove('fav-drop'); };
    favSec.ondrop=(ev)=>{ favSec.classList.remove('fav-drop');
      const raw=ev.dataTransfer.getData('application/x-orko'); if(!raw) return; ev.preventDefault();
      try{ const p=JSON.parse(raw); let added=0;
        for(const rel of (p.rels||[])){ if(cmdFavAdd(p.root, rel)) added++; }
        if(added) renderTree();
      }catch(e){}
    };
  }
  $('#sb-favadd').onclick=(ev)=>{ ev.stopPropagation(); cmdFavAdd(tab(CMD.active).root, tab(CMD.active).path); renderTree(); };
  const mb=$('#sb-mount'); if(mb) mb.onclick=(ev)=>{ ev.stopPropagation(); cmdMountManager(); };
  treeRenderLevel($('#tree-body'), '', 0);
}
// Mount-Manager: Cloud (rclone) + USB einbinden — orkommander orchestriert die Linux-Tools
async function cmdMountManager(){
  if($('#mnt-modal')) $('#mnt-modal').remove();
  const el=document.createElement('div'); el.id='mnt-modal'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box mnt-box">
    <div class="oa-h"><span>🔌 Dateisystem einbinden</span><small>Cloud · USB · via Linux</small></div>
    <div id="mnt-body"><div class="casting"><div class="ring"></div>lädt…</div></div>
    <div class="oa-bar"><button class="oa-x" id="mnt-x">Schließen</button></div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  overlayEsc(el, ()=>el.remove()); $('#mnt-x').onclick=()=>el.remove();
  const refresh=async()=>{
    let d; try{ d=await (await fetch(`${ROOT}/api/mounts/list`)).json(); }catch(e){ $('#mnt-body').innerHTML='<div class="errbox">Mount-Liste nicht ladbar</div>'; return; }
    const body=$('#mnt-body'); if(!body) return;
    const cloud=(d.remotes||[]).map(r=>`<div class="mnt-row">
      <span class="mnt-ic">☁</span><span class="mnt-nm">${esc(r.name)}<small> · ${esc(r.type)}</small></span>
      ${r.mounted?`<button class="mnt-btn umount" data-umount="${esc(r.root_key)}" title="Aushängen">⏏ aushängen</button>`
                 :`<button class="mnt-btn" data-mount-rc="${esc(r.name)}">einbinden</button>`}</div>`).join('')
      || '<div class="mnt-empty">Keine rclone-Remotes. Per CLI einrichten: <code>rclone config</code> (GDrive/Dropbox/OneDrive/S3/SFTP/…).</div>';
    const usb=(d.usb||[]).map(u=>`<div class="mnt-row">
      <span class="mnt-ic">🔌</span><span class="mnt-nm">${esc(u.label)}<small> · ${esc(u.size||'')}</small></span>
      ${u.mounted?'<small class="mnt-on">aktiv</small>':`<button class="mnt-btn" data-mount-usb="${esc(u.dev)}">einbinden</button>`}</div>`).join('')
      || '<div class="mnt-empty">Kein Wechseldatenträger erkannt.</div>';
    // SaaS-Provider (generalistisch: Leitivo + später weitere) — eigene Kategorie
    let provHtml='';
    try{
      const pd=await (await fetch(`${ROOT}/api/providers`)).json();
      provHtml=(pd.providers||[]).map(p=>`<div class="mnt-row">
        <span class="mnt-ic">${p.icon||'🔗'}</span>
        <span class="mnt-nm">${esc(p.name)}<small> · ${esc(p.desc)}</small></span>
        ${p.active?`<button class="mnt-btn" data-prov-open="${esc(p.key)}">öffnen</button>`
                  :`<small class="mnt-off">inaktiv · .env: ${esc((p.env||[]).join(', '))}</small>`}</div>`).join('');
    }catch(e){ /* Provider-Endpoint optional */ }
    const provSec=provHtml?`<div class="mnt-sec"><div class="mnt-h">🔗 SaaS / Provider</div>${provHtml}
      <div class="mnt-empty">API-Adapter (kein Mount) — zeigt externe Dienste als Dateibaum. Aktiv via Key in <code>.env</code>.</div></div>`:'';
    body.innerHTML=`${provSec}<div class="mnt-sec"><div class="mnt-h">☁ Cloud / Netzwerk (rclone)</div>${cloud}
        <button class="mnt-btn mnt-cloud-add" id="cloud-wizard">＋ Nextcloud / Cloud verbinden (geführt)</button></div>
      <div class="mnt-sec"><div class="mnt-h">🔌 Wechseldatenträger</div>${usb}</div>
      <div class="mnt-sec"><div class="mnt-h">🖧 Netzwerk-Freigabe (SMB)</div>
        <div class="mnt-smb">
          <input id="smb-url" placeholder="smb://nas.local/share">
          <div class="mnt-smb-cred"><input id="smb-user" placeholder="Benutzer (leer = anonym)"><input id="smb-pass" type="password" placeholder="Passwort"></div>
          <button class="mnt-btn" id="smb-go">einbinden</button>
        </div></div>
      <div class="mnt-hint">Neue Cloud per CLI: <code>rclone config</code> → erscheint hier (GDrive/Dropbox/OneDrive/S3/SFTP/Nextcloud). OAuth einmalig im Browser, danach Klick.</div>`;
    const smbGo=$('#smb-go'); if(smbGo) smbGo.onclick=async()=>{
      const url=$('#smb-url').value.trim(); if(!url.startsWith('smb://')){ toast('ℹ️','SMB-Adresse','Format: smb://host/share', null,null,true); return; }
      smbGo.textContent='…'; smbGo.disabled=true;
      const fd=new FormData(); fd.append('kind','smb'); fd.append('name',url);
      fd.append('mount_user',$('#smb-user').value); fd.append('mount_pass',$('#smb-pass').value);
      const r=await fetch(`${ROOT}/api/mounts/mount`,{method:'POST',body:fd});
      if(!r.ok){ let m='HTTP '+r.status; try{ m=(await r.json()).detail||m; }catch(e){} toast('⚠️','SMB-Mount fehlgeschlagen',''+m,null,null,true); smbGo.textContent='▸ einbinden'; smbGo.disabled=false; return; }
      const d=await r.json(); toast('🖧','Eingebunden', d.label||url, null,null,false); ROOTS_CACHE=null; renderTree(); if(d.root_key) sideGo(d.root_key,''); refresh();
    };
    $('#smb-pass')&&($('#smb-pass').onkeydown=e=>{ e.stopPropagation(); if(e.key==='Enter') smbGo.click(); });
    $('#smb-url')&&($('#smb-url').onkeydown=e=>e.stopPropagation());
    $('#smb-user')&&($('#smb-user').onkeydown=e=>e.stopPropagation());
    const cw=$('#cloud-wizard'); if(cw) cw.onclick=()=>cmdCloudWizard(refresh);
    body.querySelectorAll('[data-mount-rc]').forEach(b=>b.onclick=()=>doMount('rclone', b.dataset.mountRc, b));
    body.querySelectorAll('[data-mount-usb]').forEach(b=>b.onclick=()=>doMount('usb', b.dataset.mountUsb, b));
    body.querySelectorAll('[data-prov-open]').forEach(b=>b.onclick=()=>{   // SaaS-Provider in aktivem Pane öffnen
      if(!CMD.roots.some(r=>r[0]===b.dataset.provOpen)) CMD.roots.push([b.dataset.provOpen, b.closest('.mnt-row').querySelector('.mnt-nm').textContent.trim()]);
      sideGo(b.dataset.provOpen, ''); el.remove();
    });
    body.querySelectorAll('[data-umount]').forEach(b=>b.onclick=async()=>{
      await fetch(`${ROOT}/api/mounts/unmount`,{method:'POST',body:new URLSearchParams({root_key:b.dataset.umount})});
      toast('⏏','Ausgehängt','',null,null,false); refresh(); cmdLoad(0); cmdLoad(1); });
  };
  const doMount=async(kind,name,btn)=>{
    btn.textContent='…'; btn.disabled=true;
    const fd=new FormData(); fd.append('kind',kind); fd.append('name',name);
    const r=await fetch(`${ROOT}/api/mounts/mount`,{method:'POST',body:fd});
    if(!r.ok){ let m='HTTP '+r.status; try{ m=(await r.json()).detail||m; }catch(e){} toast('⚠️','Mount fehlgeschlagen',''+m,null,null,true); refresh(); return; }
    const d=await r.json();
    toast('🔌','Eingebunden', (d.label||name)+(d.pending?' (erscheint gleich)':''), null,null,false);
    refresh(); ROOTS_CACHE=null; renderTree();   // neuer Mountpoint in Sidebar
    if(d.root_key) sideGo(d.root_key, '');        // direkt hinspringen
  };
  refresh();
}

// ── Geführter Cloud-Mount-Assistent (Nextcloud/WebDAV) ──
// Legt ein rclone-WebDAV-Remote an + mountet live (FUSE, KEIN Voll-Sync). Begleitet
// Schritt für Schritt; erklärt App-Passwort; Orko-Hilfe-Knopf. onDone() = Liste neu laden.
function cmdCloudWizard(onDone){
  $('#mnt-modal')?.remove();   // Mount-Manager schließen — sonst liegt der Wizard dahinter
  let el=$('#cloud-wiz'); if(el) el.remove();
  el=document.createElement('div'); el.id='cloud-wiz'; el.className='scrim open cw-scrim';
  // Default-Name aus Host ableiten, sobald URL getippt wird.
  el.innerHTML=`
    <div class="cw-box">
      <div class="cw-head"><span class="cw-ic">☁</span><h2>Cloud verbinden</h2>
        <button class="cw-help" id="cw-help" title="Orko erklärt's">✨ Hilfe</button>
        <button class="cw-x" id="cw-x" title="Schließen">✕</button></div>
      <div class="cw-intro">Bindet einen Cloud-Ordner <b>live</b> ein — die Dateien bleiben in der Cloud,
        nichts wird komplett heruntergeladen (nur Geöffnetes wird kurz zwischengespeichert).</div>
      <div class="cw-field">
        <label>Anbieter</label>
        <div class="cw-providers">
          <button class="cw-prov on" data-prov="nextcloud">☁ Nextcloud</button>
          <button class="cw-prov" data-prov="owncloud">☁ ownCloud</button>
          <button class="cw-prov" data-prov="webdav">🌐 WebDAV (allgemein)</button>
        </div>
      </div>
      <div class="cw-field">
        <label for="cw-host">Server-Adresse</label>
        <input id="cw-host" placeholder="https://cloud.example.com" autocomplete="off">
        <small class="cw-hint" id="cw-urlhint">Nextcloud: nur die Basis-Adresse — den WebDAV-Pfad ergänze ich automatisch.</small>
      </div>
      <div class="cw-row2">
        <div class="cw-field"><label for="cw-user">Benutzername</label>
          <input id="cw-user" placeholder="dein-login" autocomplete="off"></div>
        <div class="cw-field"><label for="cw-pass">App-Passwort</label>
          <input id="cw-pass" type="password" placeholder="App-Passwort" autocomplete="new-password"></div>
      </div>
      <div class="cw-apphint">🔐 <b>Nicht dein normales Passwort!</b> Erstelle in Nextcloud ein App-Passwort:
        <i>Einstellungen → Sicherheit → „App-Passwort/Token erstellen"</i>. Das kannst du jederzeit einzeln widerrufen.</div>
      <div class="cw-field"><label for="cw-name">Name in orkommander</label>
        <input id="cw-name" placeholder="meine-cloud" autocomplete="off">
        <small class="cw-hint">Erscheint als Mountpoint in der Seitenleiste.</small></div>
      <div class="cw-err" id="cw-err"></div>
      <div class="cw-bar">
        <button class="cw-cancel" id="cw-cancel">Abbrechen</button>
        <button class="cw-go" id="cw-go">▸ Einbinden</button>
      </div>
    </div>`;
  document.body.appendChild(el);
  const close=()=>el.remove();
  el.onclick=(ev)=>{ if(ev.target===el) close(); };
  $('#cw-x').onclick=close; $('#cw-cancel').onclick=close;
  overlayEsc&&overlayEsc(el, close);
  ['cw-host','cw-user','cw-pass','cw-name'].forEach(id=>{ const e=$('#'+id); if(e) e.onkeydown=ev=>ev.stopPropagation(); });
  let prov='nextcloud';
  el.querySelectorAll('.cw-prov').forEach(b=> b.onclick=()=>{ prov=b.dataset.prov;
    el.querySelectorAll('.cw-prov').forEach(x=>x.classList.toggle('on', x===b));
    $('#cw-urlhint').textContent = prov==='webdav'
      ? 'Volle WebDAV-URL inkl. Pfad eingeben.'
      : 'Nur die Basis-Adresse — den WebDAV-Pfad ergänze ich automatisch.'; });
  // Name aus Host vorschlagen
  $('#cw-host').oninput=()=>{ const n=$('#cw-name'); if(n.dataset.touched) return;
    try{ const h=new URL($('#cw-host').value).hostname.split('.')[0]; if(h) n.value=h.toLowerCase().replace(/[^a-z0-9_-]/g,''); }catch(e){} };
  $('#cw-name').oninput=function(){ this.dataset.touched='1'; };
  // Orko-Hilfe
  $('#cw-help').onclick=()=>toast('✨','Cloud verbinden',
    'Server-Adresse = Login-URL deiner Cloud. Benutzer = dein Login. App-Passwort in der Cloud unter Sicherheit erstellen (nie das Hauptpasswort). Dann „Verbinden".', null,null,false);

  $('#cw-go').onclick=async()=>{
    const host=$('#cw-host').value.trim(), user=$('#cw-user').value.trim(),
          pass=$('#cw-pass').value, name=$('#cw-name').value.trim();
    const err=$('#cw-err'); err.textContent='';
    if(!host||!user||!pass||!name){ err.textContent='Bitte alle Felder ausfüllen.'; return; }
    if(!/^[a-z0-9_-]+$/i.test(name)){ err.textContent='Name nur Buchstaben/Zahlen/_/-.'; return; }
    // Nextcloud/ownCloud: WebDAV-Pfad automatisch ergänzen, wenn nur Basis-URL.
    let url=host.replace(/\/+$/,'');
    if((prov==='nextcloud'||prov==='owncloud') && !/remote\.php/.test(url)){
      url=`${url}/remote.php/dav/files/${encodeURIComponent(user)}/`;
    }
    const go=$('#cw-go'); go.disabled=true; go.textContent='⟳ verbinde …';
    try{
      const fd=new FormData();
      fd.append('provider',prov); fd.append('name',name); fd.append('url',url);
      fd.append('user',user); fd.append('password',pass);
      const r=await fetch(`${ROOT}/api/mounts/cloud-setup`,{method:'POST',body:fd});
      if(!r.ok){ let m='HTTP '+r.status; try{ m=(await r.json()).detail||m; }catch(e){}
        err.textContent=m; go.disabled=false; go.textContent='▸ Einbinden'; return; }
      const d=await r.json();
      toast('☁','Cloud eingebunden', (d.label||name)+(d.pending?' (erscheint gleich)':''), null,null,false);
      ROOTS_CACHE=null; renderTree(); if(d.root_key) sideGo(d.root_key,'');
      close(); if(onDone) onDone();
    }catch(e){ err.textContent='Verbindung fehlgeschlagen.'; go.disabled=false; go.textContent='▸ Einbinden'; }
  };
  $('#cw-host').focus();
}
async function treeRenderLevel(container, path, depth){
  if(!container) return;
  const dirs=await treeChildren(TREE.root, path);
  for(const d of dirs){
    const row=document.createElement('div'); row.style.paddingLeft=(12+depth*15)+'px'; row.dataset.rel=d.rel;   // 12px Basis-Polster + Tiefe (sonst kleben Top-Level am Rand)
    const isCur = tab(CMD.active).root===TREE.root && tab(CMD.active).path===d.rel;
    const exp=TREE.expanded.has(TREE.root+':'+d.rel);
    row.className='tree-row'+(isCur?' cur':'')+(d.has_sub?'':' leaf')+(exp?' open':'');
    // Ordner-Icon führt · Name · Chevron rechts (prominente, separate Klapp-Geste)
    row.innerHTML=`<span class="tree-fi">${exp?TREE_ICO.open:TREE_ICO.closed}</span>`
      +`<span class="tree-nm">${esc(d.name)}</span>`
      +(d.has_sub?`<button class="tree-tw" aria-label="auf-/zuklappen"></button>`:'');
    container.appendChild(row);
    const kids=document.createElement('div'); kids.className='tree-kids'; container.appendChild(kids);
    const toggle=async()=>{
      if(!d.has_sub) return;
      const key=TREE.root+':'+d.rel;
      if(TREE.expanded.has(key)){ TREE.expanded.delete(key); kids.innerHTML=''; row.classList.remove('open');
        row.querySelector('.tree-fi').innerHTML=TREE_ICO.closed; }
      else { TREE.expanded.add(key); row.classList.add('open');
        row.querySelector('.tree-fi').innerHTML=TREE_ICO.open; await treeRenderLevel(kids, d.rel, depth+1); }
      _treeSaveExpanded();   // State merken (überlebt Reload)
    };
    const tw=row.querySelector('.tree-tw');     // null bei Blatt-Ordnern (kein Chevron)
    if(tw) tw.onclick=(ev)=>{ ev.stopPropagation(); toggle(); };
    // Klick auf Name/Icon: navigieren + (falls Unterordner) gleich aufklappen — ein Klick, beides
    const go=()=>{ sideGo(TREE.root, d.rel); if(d.has_sub && !TREE.expanded.has(TREE.root+':'+d.rel)) toggle(); };
    row.querySelector('.tree-nm').onclick=go;
    row.querySelector('.tree-fi').onclick=go;
    row.oncontextmenu=(ev)=>{ ev.preventDefault(); ev.stopPropagation(); cmdTreeMenu(ev, TREE.root, d.rel, d.name); };
    if(exp) await treeRenderLevel(kids, d.rel, depth+1);
  }
}
// Rechtsklick-Menü für Baum-Zeilen: Total-Commander-Erwartung (Umbenennen/Löschen/Neuer
// Ordner/Als Favorit), bislang nur bei Pane-Listenzeilen verfügbar. Arbeitet auf root/rel
// (nicht auf tab(i)), da der Baum unabhängig vom aktiven Pane navigierbar ist.
function cmdTreeMenu(ev, root, rel, name){
  const items=[
    ['✎ Umbenennen', async()=>{
      const nn=prompt('Neuer Name:', name); if(!nn || nn===name) return;
      try{ await _fsPost('rename', {root, path:rel, newname:nn}); }
      catch(err){ return toast('⚠️','Umbenennen fehlgeschlagen', ''+err, null,null,true); }
      toast('✎','Umbenannt', nn, null,null,false); renderTree();
    }],
    ['📁 Neuer Unterordner', async()=>{
      const n=prompt('Ordnername:'); if(!n) return;
      try{ await _fsPost('mkdir', {root, path:(rel?rel+'/':'')+n}); }
      catch(err){ return toast('⚠️','Anlegen fehlgeschlagen', ''+err, null,null,true); }
      toast('📁','Ordner erstellt', n, null,null,false);
      TREE.expanded.add(root+':'+rel); _treeSaveExpanded(); renderTree();
    }],
    ['★ Als Favorit merken', ()=>{ cmdFavAdd(root, rel); if(TREE.open) renderTree(); }],
    ['—', null],
    ['🗑 Löschen', async()=>{
      if(!confirm('Ordner löschen?\n'+rel)) return;
      try{ await _fsPost('delete', {root, path:rel}); }
      catch(err){ return toast('⚠️','Löschen fehlgeschlagen', ''+err, null,null,true); }
      toast('🗑','Gelöscht', name, null,null,false); renderTree();
    }, null, 'danger'],
  ];
  showMenu(ev.clientX, ev.clientY, items);
}
// Ordner-Icons für den Baum (offen/geschlossen) — klar als Ordner erkennbar
const TREE_ICO={
  closed: _svg('<path d="M3 7a1.5 1.5 0 0 1 1.5-1.5h4L10 7h7.5A1.5 1.5 0 0 1 19 8.5v8A1.5 1.5 0 0 1 17.5 18h-13A1.5 1.5 0 0 1 3 16.5z"/>'),
  open: _svg('<path d="M3 7a1.5 1.5 0 0 1 1.5-1.5h4L10 7h7.5A1.5 1.5 0 0 1 19 8.5"/><path d="M3 9h16.5l-1.8 7.2a1.5 1.5 0 0 1-1.45 1.3H4.4A1.5 1.5 0 0 1 3 16.5z"/>'),
};

// Settings-Dialog (nur ungefährliche Werte aus Server-Allowlist, editierbar)
async function openSettings(){
  const scrim=$('#scrim'), body=$('#panel-body'); $('#panel').classList.remove('wide');
  scrim.classList.add('open');
  body.innerHTML=`<h2>⚙ Einstellungen</h2><div class="pst">Ungefährliche Werte · Secrets/Pfade nur via .env</div>
    <div id="set-list"><div class="casting"><div class="ring"></div>lädt…</div></div>`;
  let d; try{ d=await (await fetch(`${ROOT}/api/settings`)).json(); }
  catch(e){ $('#set-list').innerHTML='<div class="errbox">Konnte Einstellungen nicht laden</div>'; return; }
  $('#set-list').innerHTML = d.schema.map(s=>`
    <div class="field"><label>${esc(s.label)}</label>
      <select data-skey="${s.key}">${s.options.map(o=>`<option ${o===s.value?'selected':''}>${esc(o)}</option>`).join('')}</select>
    </div>`).join('') + `<div class="pst">Änderungen werden sofort gespeichert.</div>`;
  $('#set-list').querySelectorAll('select[data-skey]').forEach(sel=>sel.onchange=async()=>{
    const fd=new FormData(); fd.append('key',sel.dataset.skey); fd.append('value',sel.value);
    try{ await fetch(`${ROOT}/api/settings`,{method:'POST',body:fd}); toast('⚙','Gespeichert', sel.value, null,null,false); }
    catch(e){ toast('⚠️','Fehler', ''+e, null,null,true); }
  });
}

// „Orko hier" — Ordner-Profil: FAKTEN ohne LLM + kontextabhängige Aktionen (Orko-Ordner via _orko.md)
async function orkoAsk(){
  if($('#orko-ask')){ $('#orko-ask').remove(); return; }
  const t=tab(CMD.active);
  const here = t.path ? t.path.split('/').pop() : (CMD.roots.find(r=>r[0]===t.root)?.[1]||t.root);
  const el=document.createElement('div'); el.id='orko-ask'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box">
    <div class="oa-h"><span class="oa-orb"></span><span>Orko · ${esc(here)}</span><small>${esc(t.root)}:/${esc(t.path||'')}</small></div>
    <div id="oa-body"><div class="casting"><div class="ring"></div>lädt…</div></div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  overlayEsc(el, ()=>el.remove());
  let prof; try{ prof=await (await fetch(`${ROOT}/api/folder/profile?root=${t.root}&path=${encodeURIComponent(t.path||'')}`)).json(); }
  catch(e){ $('#oa-body').innerHTML='<div class="errbox">Profil nicht ladbar</div>'; return; }
  // FAKTEN (deterministisch, kein LLM)
  const c=prof.counts||{}; const fact=[];
  const lbl={dir:'Ordner',image:'Bilder',video:'Videos',audio:'Audio',pdf:'PDFs',text:'Dokumente',other:'Dateien'};
  for(const k of ['dir','image','video','audio','pdf','text','other']) if(c[k]) fact.push(`${c[k]} ${lbl[k]}`);
  const factLine = fact.length?fact.join(' · '):'leer';
  const size = prof.total_bytes?` · ${typeof fmtSize!=='undefined'?fmtSize(prof.total_bytes):prof.total_bytes+' B'}`:'';
  // AKTIONEN je nach Orko-Status
  const actsHtml = prof.is_orko
    ? `<div class="oa-orko-badge">✦ Orko-Ordner${prof.purpose?` — ${esc(prof.purpose)}`:''}</div>
       <div class="oa-chips">${(prof.actions.length?prof.actions:[{id:'qa',label:'Fragen beantworten'}]).map(a=>`<button class="oa-chip" data-act="${a.id}">${esc(a.label)}</button>`).join('')}</div>`
    : `<div class="oa-hint">Dieser Ordner ist (noch) kein <b>Orko-Ordner</b>. Erstelle eine <code>_orko.md</code>-Projektdatei — Orko schaut sich die Struktur (inkl. Unterordner) an und schlägt vor, <b>was dieser Ordner soll</b>. Du verfeinerst, dann weiß Orko hier Bescheid.</div>
       ${(prof.subdirs&&prof.subdirs.length)?`<div class="oa-subs">📁 Unterordner: ${prof.subdirs.map(s=>esc(s.name)+(s.is_orko?' ✦':'')).join(' · ')}</div>`:''}
       <button class="oa-make" id="oa-make">✦ Projektdatei mit Orko erstellen</button>`;
  $('#oa-body').innerHTML=`
    <div class="oa-facts">📂 <b>${factLine}</b>${size}${prof.newest?` · neueste: ${esc(prof.newest)}`:''}</div>
    ${actsHtml}
    <div class="oa-ask-block">
      <label class="oa-ask-lbl">💬 Frage an Orko <span>zu diesem Ordner${prof.is_orko?'':' (rät auch ohne _orko.md)'}</span></label>
      <textarea class="oa-ask" id="oa-ask" placeholder="Was möchtest du über diesen Ordner wissen oder hier tun lassen?  ·  Enter sendet, Shift+Enter = neue Zeile"></textarea>
    </div>
    <div class="oa-out" id="oa-out"></div>
    <div class="oa-bar"><button class="oa-x" id="oa-x">Schließen</button><span class="oa-sp"></span><button class="oa-send" id="oa-send">Orko fragen ▸</button></div>`;
  const inp=$('#oa-ask'); inp.focus();
  $('#oa-x').onclick=()=>el.remove();
  const ask=async(q)=>{
    if(!q || !q.trim()) return;
    const out=$('#oa-out'); out.innerHTML='<div class="casting"><div class="ring"></div>Orko denkt…</div>';
    try{
      const fd=new FormData(); fd.append('root',t.root); fd.append('path',t.path||''); fd.append('kind','text'); fd.append('prompt',q);
      const r=await (await fetch(`${ROOT}/api/agent/compose`,{method:'POST',body:fd})).json();
      const md=r.markdown||r.text||r.result||'(keine Antwort)';
      out.innerHTML=`<div class="oa-answer">${typeof marked!=='undefined'?marked.parse(md):esc(md)}</div>`;
    }catch(e){ out.innerHTML=`<div class="errbox">Fehler: ${esc(''+e)}</div>`; }
  };
  el.querySelectorAll('.oa-chip[data-act]').forEach(b=>b.onclick=()=>{
    const map={summarize:'Fasse die Inhalte dieses Ordners zusammen.',qa:'Beantworte: ',organize:'Gib einen konkreten Aufräum-/Struktur-Vorschlag für diesen Ordner.',draft:'Schreibe einen passenden neuen Entwurf für diesen Ordner.',review:'Prüfe die Inhalte und gib Feedback.'};
    const base=map[b.dataset.act]||''; if(b.dataset.act==='qa'){ inp.focus(); inp.value=''; } else ask(base);
  });
  const mk=$('#oa-make'); if(mk) mk.onclick=()=>orkoMakeFlow(t, el);
  $('#oa-send').onclick=()=>ask(inp.value);
  inp.onkeydown=(ev)=>{ ev.stopPropagation(); if(ev.key==='Enter'&&!ev.shiftKey){ ev.preventDefault(); ask(inp.value); } if(ev.key==='Escape') el.remove(); };
}

// Projektdatei-Beratung: Orko schlägt aus Ordner-Struktur (inkl. Unterordner) einen _orko.md-Entwurf vor
async function orkoMakeFlow(t, parentEl){
  const body=$('#oa-body');
  body.innerHTML=`<div class="oa-hint">Orko analysiert die Struktur (inkl. Unterordner)…</div>
    <div class="casting"><div class="ring"></div>Vorschlag wird erstellt…</div>`;
  let suggestion='';
  try{
    const fd=new FormData(); fd.append('root',t.root); fd.append('path',t.path||'');
    const r=await (await fetch(`${ROOT}/api/folder/suggest-orko`,{method:'POST',body:fd})).json();
    suggestion=r.suggestion||'';
  }catch(e){ suggestion='## Zweck\n\n(Beschreibe, wofür dieser Ordner da ist.)\n'; }
  body.innerHTML=`
    <div class="oa-hint">Orkos Vorschlag für die <code>_orko.md</code> — <b>prüfe + verfeinere</b>, dann speichern. Das ist danach Orkos Wissen über diesen Ordner.</div>
    <textarea class="oa-in oa-make-ta" rows="12">${esc(suggestion)}</textarea>
    <label class="oa-row"><span>Zweck (1 Satz):</span><input class="oa-purpose" placeholder="Wofür ist dieser Ordner da?"></label>
    <div class="oa-bar"><button class="oa-x" id="oa-cancel">Abbrechen</button><button class="oa-send" id="oa-save">✦ _orko.md speichern</button></div>`;
  body.querySelector('#oa-cancel').onclick=()=>parentEl.remove();
  body.querySelector('#oa-save').onclick=async()=>{
    const text=body.querySelector('.oa-make-ta').value;
    const purpose=body.querySelector('.oa-purpose').value;
    const fd=new FormData(); fd.append('root',t.root); fd.append('path',t.path||'');
    fd.append('purpose',purpose); fd.append('actions','qa,summarize,organize'); fd.append('body',text);
    try{ await fetch(`${ROOT}/api/folder/make-orko`,{method:'POST',body:fd});
      toast('✦','Orko-Ordner erstellt','_orko.md angelegt — Orko kennt diesen Ordner jetzt',null,null,false);
      parentEl.remove(); cmdLoad(CMD.active); }
    catch(e){ toast('⚠️','Fehler',''+e,null,null,true); }
  };
}

// ════════ BULK-UPLOAD: Queue (Concurrency 3) + Retry + Streaming + Abbrechen ════════
const UP={ items:[], running:0, MAX:3, target:null, paused:false };
function fmtB(n){ return typeof fmtSize!=='undefined'?fmtSize(n):(n>1e6?(n/1e6).toFixed(1)+' MB':(n/1e3).toFixed(0)+' KB'); }

// Öffnet das Upload-Modal für den Zielordner (root,path) + optionale vorausgewählte Dateien
function uploadOpen(root, path, files){
  UP.target={root, path: path||''};
  if($('#up-modal')) $('#up-modal').remove();
  const el=document.createElement('div'); el.id='up-modal'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box up-box">
    <div class="oa-h"><span class="oa-orb"></span><span>Dateien hochladen</span><small>→ ${esc(root)}:/${esc(path||'')}</small></div>
    <div class="up-drop" id="up-drop" tabindex="0">
      <div class="up-drop-i">⬆</div>
      <div class="up-drop-t">Dateien & Bilder hierher ziehen</div>
      <div class="up-drop-s">klicken zum Auswählen · oder <kbd>Strg</kbd>+<kbd>V</kbd> einfügen</div>
      <input type="file" id="up-file" multiple hidden></div>
    <div class="up-list" id="up-list"></div>
    <div class="up-note-block">
      <label class="up-note-lbl" for="up-note">📝 Notiz / Kontext <span>optional · landet als _upload_note.md</span></label>
      <textarea class="up-note" id="up-note" rows="4" placeholder="Wofür sind diese Dateien? Kontext, Quelle, was Orko damit tun soll…"></textarea>
      <div class="up-orko-hint" id="up-orko-hint"></div>
    </div>
    <div class="oa-bar">
      <button class="oa-x" id="up-close">Schließen</button>
      <span class="up-sum" id="up-sum"></span>
      <button class="oa-x" id="up-pause" style="display:none">⏸ Pause</button>
      <button class="oa-send" id="up-start">⬆ Hochladen</button>
    </div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el && !UP.running) el.remove(); };
  overlayEsc(el, ()=>{ if(UP.running){ if(!confirm('Upload läuft — wirklich schließen?')) return false; uploadCancelAll(); } el.remove(); });
  const drop=$('#up-drop'), inp=$('#up-file');
  setTimeout(()=>drop.focus(), 50);   // Drop-Zone fokussieren → Strg+V kommt hier an (nicht nur im Notizfeld)
  drop.onclick=()=>inp.click();
  inp.onchange=()=>{ uploadAdd([...inp.files]); inp.value=''; };
  drop.ondragover=(e)=>{ e.preventDefault(); drop.classList.add('drag'); };
  drop.ondragleave=()=>drop.classList.remove('drag');
  drop.ondrop=(e)=>{ e.preventDefault(); drop.classList.remove('drag'); uploadAdd([...e.dataTransfer.files]); };
  // Clipboard-Paste (Bilder/Dateien) wird ZENTRAL im globalen Handler (app.js) behandelt —
  // der erkennt das offene Upload-Modal und ruft uploadPasteFiles(). Kein zweiter Handler hier.
  $('#up-close').onclick=()=>{ if(UP.running && !confirm('Upload läuft — wirklich schließen?')) return; uploadCancelAll(); el.remove(); };
  $('#up-start').onclick=()=>uploadStart();
  $('#up-pause').onclick=()=>{ UP.paused=!UP.paused; $('#up-pause').textContent=UP.paused?'▶ Weiter':'⏸ Pause'; if(!UP.paused) uploadPump(); };
  attachVoiceToField($('#up-note'), ()=>({root, path}));   // Diktier-Mic im Notiz-Feld
  // Orko-Ordner-Hinweis fürs _orko.md-Angebot
  fetch(`${ROOT}/api/folder/profile?root=${root}&path=${encodeURIComponent(path||'')}`).then(r=>r.json()).then(p=>{
    if(!p.is_orko){ const h=$('#up-orko-hint'); if(h) h.innerHTML=`Dieser Ordner ist kein Orko-Ordner. <a href="#" id="up-mk">✦ Mit Orko eine _orko.md erstellen</a>`;
      const mk=$('#up-mk'); if(mk) mk.onclick=(e)=>{ e.preventDefault(); el.remove(); orkoAsk(); }; }
  }).catch(()=>{});
  if(files && files.length) uploadAdd(files);
  uploadRenderSummary();
}
function uploadAdd(files){
  for(const f of files){ UP.items.push({file:f, name:f.name, size:f.size, state:'queued', pct:0, tries:0, xhr:null}); }
  uploadRenderList(); uploadRenderSummary();
}
// Wird vom globalen Paste-Handler (app.js) gerufen, wenn das Upload-Modal offen ist.
// Generische Screenshot-Namen (image.png) → Zeitstempel-Namen. Gibt true wenn was eingefügt wurde.
function uploadPasteFiles(files){
  if(!files || !files.length) return false;
  const stamped=files.map(f=>{ if(/^image\.\w+$/i.test(f.name||'')){
    const ext=((f.type||'image/png').split('/')[1]||'png');
    const d=new Date(), p=n=>(''+n).padStart(2,'0');
    const ts=`${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    return new File([f], `einfügen_${ts}.${ext}`, {type:f.type}); } return f; });
  uploadAdd(stamped);
  const dr=$('#up-drop'); if(dr){ dr.classList.add('pasted'); setTimeout(()=>dr.classList.remove('pasted'), 500); }
  return true;
}
function uploadRenderList(){
  const box=$('#up-list'); if(!box) return;
  box.innerHTML = UP.items.map((it,ix)=>`
    <div class="up-item up-${it.state}" data-ix="${ix}">
      <span class="up-ic">${it.state==='done'?'✓':it.state==='error'?'✕':it.state==='uploading'?'⟳':'•'}</span>
      <span class="up-nm" title="${esc(it.name)}">${esc(it.name)}</span>
      <span class="up-sz">${fmtB(it.size)}</span>
      <span class="up-bar"><span class="up-fill" style="width:${it.pct}%"></span></span>
      <button class="up-rm" data-rm="${ix}" title="${it.state==='uploading'?'Abbrechen':'Entfernen'}">×</button>
    </div>`).join('') || '<div class="up-empty">Noch keine Dateien gewählt.</div>';
  box.querySelectorAll('.up-rm').forEach(b=>b.onclick=()=>{ const ix=+b.dataset.rm; const it=UP.items[ix];
    if(it.xhr){ it.xhr.abort(); } it.state='canceled'; UP.items.splice(ix,1); uploadRenderList(); uploadRenderSummary(); });
}
function uploadRenderSummary(){
  const done=UP.items.filter(i=>i.state==='done').length, err=UP.items.filter(i=>i.state==='error').length;
  const tot=UP.items.length; const s=$('#up-sum'); if(s) s.textContent=tot?`${done}/${tot} fertig${err?` · ${err} fehlgeschlagen`:''}`:'';
  const pause=$('#up-pause'); if(pause) pause.style.display=UP.running?'inline-block':'none';
}
function uploadStart(){
  // optionale Notiz speichern
  const note=$('#up-note'); if(note && note.value.trim()){
    const fd=new FormData(); fd.append('root',UP.target.root); fd.append('path',UP.target.path); fd.append('note',note.value);
    fetch(`${ROOT}/api/fs/upload-note`,{method:'POST',body:fd}).catch(()=>{});
  }
  UP.paused=false; uploadPump();
}
function uploadPump(){
  if(UP.paused) return;
  const next=UP.items.filter(i=>i.state==='queued');
  while(UP.running<UP.MAX && next.length){ uploadOne(next.shift()); }
  uploadRenderSummary();
  // fertig?
  if(UP.running===0 && !UP.items.some(i=>i.state==='queued')){
    const ok=UP.items.filter(i=>i.state==='done').length;
    const failed=UP.items.filter(i=>i.state==='error').length;
    if(ok){ cmdLoad(CMD.active); cmdLoad(1-CMD.active); }
    const el=$('#up-modal');
    if(el && !failed && ok){
      // Voll-Erfolg → kurze Bestätigung IM Modal, dann auto-schließen (Dateien sind oben sichtbar)
      const body=$('#up-list');
      if(body) body.innerHTML=`<div class="up-success">✓ ${ok} Datei(en) hochgeladen → ${esc(UP.target.path||UP.target.root)}</div>`;
      const note=$('#up-note')?.value?.trim();
      if(note){ const fd=new FormData(); fd.append('root',UP.target.root); fd.append('path',UP.target.path); fd.append('note',note);
        fetch(`${ROOT}/api/fs/upload-note`,{method:'POST',body:fd}).catch(()=>{}); }
      setTimeout(()=>{ $('#up-modal')?.remove(); toast('⬆','Upload fertig', `${ok} Datei(en) → ${UP.target.path||UP.target.root}`, null,null,false); }, 1100);
    } else if(failed){
      toast('⚠️','Upload teils fehlgeschlagen', `${ok} ok · ${failed} Fehler — Modal bleibt offen`, null,null,true);
    }
  }
}
function uploadOne(it){
  it.state='uploading'; it.tries++; UP.running++; uploadRenderList();
  const fd=new FormData(); fd.append('root',UP.target.root); fd.append('path',UP.target.path); fd.append('file',it.file);
  const xhr=new XMLHttpRequest(); it.xhr=xhr;
  xhr.open('POST',`${ROOT}/api/fs/upload-one`);
  xhr.upload.onprogress=(e)=>{ if(e.lengthComputable){ it.pct=Math.round(e.loaded/e.total*100); const el=$(`.up-item[data-ix="${UP.items.indexOf(it)}"] .up-fill`); if(el) el.style.width=it.pct+'%'; } };
  xhr.onload=()=>{ UP.running--; it.xhr=null;
    if(xhr.status>=200 && xhr.status<300){ it.state='done'; it.pct=100; }
    else uploadFail(it, 'HTTP '+xhr.status);
    uploadRenderList(); uploadPump(); };
  xhr.onerror=()=>{ UP.running--; it.xhr=null; uploadFail(it,'Netzwerkfehler'); uploadRenderList(); uploadPump(); };
  xhr.onabort=()=>{ UP.running--; it.xhr=null; };  // manueller Abbruch: kein Retry
  xhr.send(fd);
}
function uploadFail(it, msg){
  if(it.tries<3){ it.state='queued'; it.pct=0; }   // Auto-Retry bis 3×
  else { it.state='error'; it.err=msg; }
}
function uploadCancelAll(){ UP.items.forEach(i=>{ if(i.xhr) i.xhr.abort(); }); UP.items=[]; UP.running=0; }

// „Agent hier starten" (Stufe 1): Briefing → Copy-Befehl. Tool führt NICHTS aus.
async function agentSpawn(root, path){
  if($('#agent-spawn')) $('#agent-spawn').remove();
  let reg; try{ reg=await (await fetch(`${ROOT}/api/agents`)).json(); }catch(e){ toast('⚠️','Agenten nicht ladbar',''+e,null,null,true); return; }
  const here = path ? path.split('/').pop() : (CMD.roots.find(r=>r[0]===root)?.[1]||root);
  const el=document.createElement('div'); el.id='agent-spawn'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box">
    <div class="oa-h"><span class="oa-orb"></span><span>Agent hier starten</span><small>${esc(root)}:/${esc(path||'')}</small></div>
    <div class="oa-ctx">🤖 Agent-Mission für Ordner <b>${esc(here)}</b> — Orko baut dir den fertigen Terminal-Befehl. <b>Ausgeführt wird nichts</b>, du kopierst + startest selbst.</div>
    <div class="as-row">
      <label>Agent</label>
      <select class="lb-sel" id="as-agent">${reg.agents.map(a=>`<option value="${esc(a.id)}" data-yolo="${a.has_yolo?1:0}">${esc(a.label)}</option>`).join('')}</select>
      <label class="as-yolo"><input type="checkbox" id="as-yolo" ${reg.yolo_default?'checked':''}> YOLO <span class="as-warn" title="Agent arbeitet autonom ohne Rückfragen/Sicherheitsnetz — nur in vertrauten Ordnern">⚠</span></label>
    </div>
    <textarea class="oa-in" id="as-brief" rows="4" placeholder="Auftrag an den Agenten… (z.B. 'Sortiere die Bilder nach Motiv', 'Fasse die Notizen zu einem Bericht zusammen'). Ordner-Kontext (_orko.md) wird automatisch vorangestellt."></textarea>
    <div class="oa-out" id="as-out"></div>
    <div class="oa-bar"><button class="oa-x" id="as-x">Schließen</button>
      <button class="oa-x" id="as-mission" title="Als autonome tmux-Mission starten (nur wenn ENABLE_TMUX_SPAWN)">🚀 Als Mission</button>
      <button class="oa-send" id="as-make">▸ Befehl kopieren</button></div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  overlayEsc(el, ()=>el.remove());
  $('#as-x').onclick=()=>el.remove();
  attachVoiceToField($('#as-brief'), ()=>({root, path}));
  $('#as-mission').onclick=async()=>{
    const out=$('#as-out'); out.innerHTML='<div class="casting"><div class="ring"></div>starte Mission…</div>';
    const fd=new FormData(); fd.append('root',root); fd.append('path',path||''); fd.append('agent_id',$('#as-agent').value);
    fd.append('briefing',$('#as-brief').value);
    const r=await fetch(`${ROOT}/api/mission/spawn`,{method:'POST',body:fd});
    if(!r.ok){ let m='HTTP '+r.status; try{ m=(await r.json()).detail||m; }catch(e){}
      out.innerHTML=`<div class="errbox">${esc(''+m)}</div>`; return; }
    const d=await r.json(); el.remove();
    toast('🚀','Mission gestartet', d.session, null,null,false);
    missionTerminal(d.mission_id, d.session);    // Live-Terminal direkt öffnen
  };
  const yoloBox=$('#as-yolo'), agentSel=$('#as-agent');
  const syncYolo=()=>{ const has=agentSel.selectedOptions[0]?.dataset.yolo==='1'; yoloBox.disabled=!has; if(!has) yoloBox.checked=false; };
  agentSel.onchange=syncYolo; syncYolo();
  $('#as-make').onclick=async()=>{
    const out=$('#as-out'); out.innerHTML='<div class="casting"><div class="ring"></div>baue Befehl…</div>';
    const fd=new FormData(); fd.append('root',root); fd.append('path',path||''); fd.append('agent_id',agentSel.value);
    fd.append('briefing',$('#as-brief').value); fd.append('yolo', yoloBox.checked?'1':'0');
    try{ const r=await (await fetch(`${ROOT}/api/agent/spawn-cmd`,{method:'POST',body:fd})).json();
      out.innerHTML=`<div class="as-cmd-wrap"><div class="as-cmd-lbl">Im Terminal ausführen:</div>
        <pre class="as-cmd" id="as-cmd">${esc(r.cmd)}</pre>
        <button class="oa-send" id="as-copy">📋 Befehl kopieren</button>
        <div class="oa-hint">Briefing gespeichert: <code>${esc(r.briefing_path.split('/').slice(-2).join('/'))}</code></div></div>`;
      $('#as-copy').onclick=()=>{ navigator.clipboard.writeText(r.cmd).then(()=>toast('📋','Kopiert','In die Zwischenablage',null,null,false)); };
    }catch(e){ out.innerHTML=`<div class="errbox">Fehler: ${esc(''+e)}</div>`; }
  };
}

// ── Mission Control: Liste laufender tmux-Missionen + Live-Terminal (sehen + eingreifen) ──
function missionList(){
  if($('#mc-modal')) $('#mc-modal').remove();
  const el=document.createElement('div'); el.id='mc-modal'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box up-box">
    <div class="oa-h"><span class="oa-orb"></span><span>Missionen</span></div>
    <div id="mc-list"><div class="casting"><div class="ring"></div>lädt…</div></div>
    <div class="oa-bar"><button class="oa-x" id="mc-x">Schließen</button></div>
  </div>`;
  document.body.appendChild(el);
  el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  overlayEsc(el, ()=>el.remove());
  $('#mc-x').onclick=()=>el.remove();
  const refresh=async()=>{
    let d; try{ d=await (await fetch(`${ROOT}/api/missions`)).json(); }catch(e){ return; }
    const box=$('#mc-list'); if(!box) return;
    if(!d.enabled){ box.innerHTML='<div class="oa-hint">tmux-Spawn ist deaktiviert. Zum Aktivieren <code>ENABLE_TMUX_SPAWN=true</code> in <code>.env</code> setzen (RCE — nur in vertrautem Netz).</div>'; return; }
    if(!d.missions.length){ box.innerHTML='<div class="up-empty">Keine Missionen. Starte eine über 🤖 Agent → „Als Mission starten".</div>'; return; }
    box.innerHTML=d.missions.map(m=>`<div class="mc-row">
      <span class="mc-state mc-${m.state}">${m.state==='running'?'▶':m.state==='done'?'✓':m.state==='killed'?'✕':'•'}</span>
      <span class="mc-nm">${esc(m.agent)} · ${esc(m.root)}:/${esc(m.path||'')}</span>
      <button class="qa" data-term="${m.id}" data-sess="${esc(m.session)}" title="Terminal">⌨</button>
      <button class="qa" data-rep="${m.id}" title="Report">📄</button>
      ${m.state==='running'?`<button class="qa" data-kill="${m.id}" title="Abbrechen">✕</button>`:''}
    </div>`).join('');
    box.querySelectorAll('[data-term]').forEach(b=>b.onclick=()=>missionTerminal(b.dataset.term, b.dataset.sess));
    box.querySelectorAll('[data-rep]').forEach(b=>b.onclick=()=>missionReport(b.dataset.rep));
    box.querySelectorAll('[data-kill]').forEach(b=>b.onclick=async()=>{ if(!confirm('Mission abbrechen?'))return;
      await fetch(`${ROOT}/api/mission/${b.dataset.kill}/kill`,{method:'POST'}); refresh(); });
  };
  refresh(); el._mcTimer=setInterval(()=>{ if(document.body.contains(el)) refresh(); else clearInterval(el._mcTimer); }, 3000);
}
async function missionReport(mid){
  const r=await (await fetch(`${ROOT}/api/mission/${mid}/report`)).json();
  const el=document.createElement('div'); el.id='mc-report'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box"><div class="oa-h"><span>📄 Mission-Report</span><small>${esc(r.state)}</small></div>
    <div class="oa-answer">${typeof marked!=='undefined'?marked.parse(r.markdown||''):esc(r.markdown||'')}</div>
    <div class="oa-bar"><button class="oa-x" id="mr-x">Schließen</button></div></div>`;
  document.body.appendChild(el); el.onclick=(ev)=>{ if(ev.target===el) el.remove(); };
  overlayEsc(el, ()=>el.remove()); $('#mr-x').onclick=()=>el.remove();
}
// Minimaler ANSI→HTML (SGR-Farben), für das Live-Terminal — kein xterm.js (KISS, offline)
function ansiToHtml(s){
  const esc2=t=>t.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
  const COL={30:'#1a1a1a',31:'#e0734a',32:'#5fe3a0',33:'#e8c14a',34:'#5fb8e3',35:'#b07fe0',36:'#5fe3d8',37:'#cfe8e4',
             90:'#6a8a86',91:'#ff8a6a',92:'#7fffc0',93:'#ffd96a',94:'#7fd0ff',95:'#d0a0ff',96:'#9ffff0',97:'#fff'};
  let out='', open=false;
  s.split(/(\x1b\[[0-9;]*m)/).forEach(part=>{
    const m=part.match(/^\x1b\[([0-9;]*)m$/);
    if(m){ const codes=m[1].split(';').map(Number);
      if(codes.includes(0)||m[1]===''){ if(open){out+='</span>';open=false;} return; }
      const fg=codes.find(c=>COL[c]); if(fg!=null){ if(open)out+='</span>'; out+=`<span style="color:${COL[fg]}">`; open=true; }
    } else out+=esc2(part);
  });
  if(open) out+='</span>'; return out;
}
function missionTerminal(mid, sess){
  if($('#mc-term')) $('#mc-term').remove();
  const el=document.createElement('div'); el.id='mc-term'; el.className='orko-ask';
  el.innerHTML=`<div class="oa-box mc-term-box">
    <div class="oa-h"><span>⌨ ${esc(sess)}</span><small>live · sehen + eingreifen</small></div>
    <pre class="mc-screen" id="mc-screen">verbinde…</pre>
    <div class="mc-input-row"><input class="mc-input" id="mc-input" placeholder="Eingabe an den Agenten… (Enter sendet, ↑ History, Strg+C)"></div>
    <div class="oa-bar"><button class="oa-x" id="mt-x">Schließen</button></div>
  </div>`;
  document.body.appendChild(el);
  const scheme=location.protocol==='https:'?'wss':'ws';
  const ws=new WebSocket(`${scheme}://${location.host}${ROOT}/ws/terminal?session=${encodeURIComponent(sess)}`);
  const screen=$('#mc-screen'), inp=$('#mc-input');
  ws.onmessage=(e)=>{ const m=JSON.parse(e.data);
    if(m.type==='screen'){ screen.innerHTML=ansiToHtml(m.data); screen.scrollTop=screen.scrollHeight; }
    else if(m.type==='end'){ screen.innerHTML+='\n<span style="color:#6a8a86">— Session beendet —</span>'; } };
  ws.onclose=()=>{ const s=$('#mc-screen'); if(s && !s.innerHTML.includes('beendet')) s.innerHTML+='\n<span style="color:#6a8a86">— getrennt —</span>'; };
  inp.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='Enter'){ if(inp.value){ ws.send(JSON.stringify({type:'keys',data:inp.value})); } ws.send(JSON.stringify({type:'enter'})); inp.value=''; }
    else if(ev.key==='ArrowUp'){ ev.preventDefault(); ws.send(JSON.stringify({type:'key',data:'Up'})); }
    else if(ev.key==='ArrowDown'){ ev.preventDefault(); ws.send(JSON.stringify({type:'key',data:'Down'})); }
    else if(ev.ctrlKey&&ev.key==='c'){ ev.preventDefault(); ws.send(JSON.stringify({type:'key',data:'C-c'})); }
    else if(ev.key==='Escape'){ ev.preventDefault(); ws.close(); el.remove(); } };
  const close=()=>{ try{ws.close();}catch(_){} el.remove(); };
  el.onclick=(ev)=>{ if(ev.target===el) close(); };
  $('#mt-x').onclick=close;
  inp.focus();
}

// Dynamische Roots (Provider + Mounts) zu den 4 festen dazuladen — generalistisch:
// SaaS-Provider (🔗) + Cloud/USB/SMB-Mounts erscheinen so im Root-Dropdown, Tree, Palette.
async function cmdLoadRoots(){
  try{
    const rs=await (await fetch(`${ROOT}/api/fs/roots`)).json();
    const list=Array.isArray(rs)?rs:(rs.roots||[]);
    for(const r of list){
      if(CMD.roots.some(x=>x[0]===r.key)) continue;          // feste nicht doppeln
      if(r.key.startsWith('prov_')||r.key.startsWith('mnt_')){
        CMD.roots.push([r.key, r.label || r.key]);            // Label kommt schon mit Icon
      }
    }
  }catch(e){ /* Roots-Endpoint optional — App läuft mit den festen weiter */ }
}
// Pane-Splitter (TC-Stil): Mittellinie ziehen verschiebt das Pane-Verhältnis,
// Doppelklick setzt auf 50/50. Verhältnis persistent in localStorage.
function cmdWireSplit(){
  const split=$('#cmd-split'), panes=$('.cmd-panes'); if(!split||!panes) return;
  const apply=(ratio)=>{ ratio=Math.max(0.15, Math.min(0.85, ratio));
    panes.style.gridTemplateColumns=`${ratio}fr 6px ${1-ratio}fr`; };
  const saved=parseFloat(localStorage.getItem('orkoSplit')); if(saved>0&&saved<1) apply(saved);
  let drag=false;
  split.onpointerdown=(ev)=>{ ev.preventDefault(); drag=true; split.setPointerCapture(ev.pointerId);
    document.body.classList.add('splitting'); };
  split.onpointermove=(ev)=>{ if(!drag) return;
    const r=panes.getBoundingClientRect(); const ratio=(ev.clientX-r.left)/r.width;
    apply(ratio); localStorage.setItem('orkoSplit', ratio.toFixed(4)); };
  split.onpointerup=(ev)=>{ drag=false; document.body.classList.remove('splitting'); try{split.releasePointerCapture(ev.pointerId);}catch(_){} };
  split.ondblclick=()=>{ apply(0.5); localStorage.setItem('orkoSplit','0.5'); };
}
async function cmdInit(){
  cmdWireSplit();
  TREE.open = localStorage.getItem('orkoTree')==='1';
  CMD.previews = localStorage.getItem('orkoPreviews')==='1';   // Datei-Vorschauen (default AUS)
  sbScrimSync();
  await cmdLoadRoots();                                       // erst dynamische Roots, dann rendern
  if(!CMD._fromHash) cmdRestoreSession();                     // Reload-Wiederaufnahme — Deeplink-Hash hat Vorrang
  cmdLoad(0); cmdLoad(1); if(TREE.open) renderTree();
}


// ══════════════════════════════════════════════════════════════════════════
// FOTO-COCKPIT — Vollbild-Loupe-Viewer (Lightroom/Photo-Mechanic-Prinzipien)
// ──────────────────────────────────────────────────────────────────────────
// Bild öffnet als VOLLBILD-Overlay (#photo-viewer) über der ganzen App — NICHT
// als Pane-Tab. Das löst das Tab/Bild-Durchwechseln an der Wurzel: der Foto-
// Modus verlässt die Two-Pane-Welt komplett. Bild >80%, dunkler Grund, Chrome
// auto-hide (Tab). Cull-Loop: betrachten → bewerten/verwerfen → AUTO-ADVANCE.
// Bewertung schlank: Sterne 0–5 (Qualität, XMP) + Verwerfen (binär, Cull).
// Sekundär-Tools (Histogramm/Lupe/Geo/KI/Suche) im „Mehr"-Menü, nie als Icon-Wand.
// Zoom/Pan-Mechanik aus app.js lbApply portiert (NICHT importiert).
// ══════════════════════════════════════════════════════════════════════════

const PHOTO_EXT = new Set(['png','jpg','jpeg','webp','gif','bmp','tiff','tif','avif','heic']);
function isPhotoRel(rel){ const m=/\.([a-z0-9]+)$/i.exec(rel||''); return m && PHOTO_EXT.has(m[1].toLowerCase()); }

// PV = der eine Vollbild-Viewer-Zustand (Singleton — es gibt nie zwei zugleich).
const PV = {
  open:false, root:'', list:[], idx:0, filter:'all',  // filter: all|stars|reject
  scale:1, x:0, y:0, fit:'fit', natW:0, natH:0,
  showInfo:false, showHist:false, showPanel:null, loupe:false,   // panel: null|'hist'|'geo' · loupe = Cursor-Overlay
  chrome:true, mapView:false,                           // Topbar/Filmstrip sichtbar? · Karten-Vollansicht?
  filmMode: localStorage.getItem('pvFilmMode') || 'strip',   // strip | grid | off
  filmSize: localStorage.getItem('pvFilmSize') || 's',       // s | m | l  (default klein + starker Dock-Zoom)
  exif:null, hist:null, meta:null, _hideTimer:null, _drag:null, _mx:null, _my:null,
  toolboxOpen: localStorage.getItem('pvToolboxOpen')!=='0',
  toolboxCollapsed: localStorage.getItem('pvToolboxCollapsed')==='1', cropActive:false,
};
const PV_FILM_PX = { s:60, m:92, l:140 };   // Thumbnail-Höhe je Größenstufe

// Einstiegspunkt (von cmdOpenEntry, Galerie-Klick, Suche, Geo-Pin):
// öffnet den Vollbild-Viewer mit der Bilderliste des Ordners.
function cmdOpenPhotoTab(i, root, rel, list, idx){   // Signatur bleibt (Aufrufer unverändert)
  cmdPhotoViewerOpen(root, rel, list, idx);
}
function cmdPhotoViewerOpen(root, rel, list, idx){
  list = (list&&list.length)?list : [{root, rel}];
  if(idx==null){ idx=list.findIndex(x=>x.root===root&&x.rel===rel); if(idx<0) idx=0; }
  PV.open=true; PV.root=root; PV.list=list.slice(); PV.idx=idx; PV.filter='all';
  pvResetView(); PV.exif=PV.hist=PV.meta=null;
  document.body.classList.add('pv-active');
  cmdPhotoViewerRender();
}
function pvCur(){ return PV.list[PV.idx] || {root:PV.root, rel:''}; }
function pvRawUrl(){ const c=pvCur(); return `${ROOT}/api/fs/raw?root=${c.root}&path=${encodeURIComponent(c.rel)}`; }
// Anzeige-URL: standardmäßig eine schnelle, gecachte Vorschau (max 1280px) — entscheidend
// über Mounts/WebDAV (sonst zieht jedes Blättern die volle Datei). Die Vollauflösung wird
// erst beim Zoom nachgeladen (pvLoadFull). PV._full = aktuelles Bild schon in Voll geladen?
function pvPreviewUrl(){ const c=pvCur(); return `${ROOT}/api/fs/thumb?root=${c.root}&path=${encodeURIComponent(c.rel)}&s=1280`; }
// Vollauflösung im Hintergrund nachladen und ins <img> tauschen (für scharfes Zoomen).
// Nur einmal pro Bild; tut nichts, wenn schon voll. Behält die aktuelle Transform bei.
function pvLoadFull(){
  if(PV._full || PV._fullLoading) return;
  PV._fullLoading=true; const want=PV.idx;
  const full=new Image();
  full.onload=()=>{ PV._fullLoading=false;
    if(PV.idx!==want || !PV.open) return;           // weitergeblättert -> verwerfen
    const img=$('#photo-viewer [data-pv-img]'); if(img){ img.src=full.src; PV._full=true; } };
  full.onerror=()=>{ PV._fullLoading=false; };
  full.src=pvRawUrl();
}
// Nachbar-Vorschau vorausladen (flüssiges Blättern über Mounts).
function pvPreloadNeighbors(){
  const vis=pvVisibleIdxs(); const pos=vis.indexOf(PV.idx); if(pos<0) return;
  [vis[pos+1], vis[pos-1]].forEach(ix=>{ if(ix==null) return; const it=PV.list[ix]; if(!it) return;
    const im=new Image(); im.src=`${ROOT}/api/fs/thumb?root=${it.root}&path=${encodeURIComponent(it.rel)}&s=1280`; });
}
function pvThumbUrl(it, s){ return `${ROOT}/api/fs/thumb?root=${it.root}&path=${encodeURIComponent(it.rel)}&s=${s||140}`; }
function pvResetView(){ PV.scale=1; PV.x=0; PV.y=0; PV.fit='fit'; PV.natW=0; PV.natH=0; }

// ── Toolbox: pinbare Werkzeug-Gruppen (User stellt sich zusammen, was sichtbar ist) ──
// Default-Pins: die vier Kern-Gruppen. Rest landet in „Mehr". Pin/Unpin persistiert.
const PV_TB_DEFAULT_PINS = ['rate','zoom','edit','filter'];
function pvPinned(){ try{ const v=JSON.parse(localStorage.getItem('pvTbPins')); return Array.isArray(v)?v:PV_TB_DEFAULT_PINS.slice(); }catch(e){ return PV_TB_DEFAULT_PINS.slice(); } }
function pvTogglePin(key){
  let p=pvPinned();
  p = p.includes(key) ? p.filter(k=>k!==key) : [...p, key];
  localStorage.setItem('pvTbPins', JSON.stringify(p));
  cmdPhotoViewerRender();
}
// ════════════════════════════════════════════════════════════════════════
// SSOT IMAGE-TOOL-REGISTRY — EINE Quelle für alle Bild-Werkzeuge. Speist Toolbox UND
// (perspektivisch) das Rechtsklick-Menü. Jeder Eintrag: {id, label, icon, cat}. Die
// Ausführung läuft generisch über pvApplyTool(id) → /api/render (tools.d-Plugin auf das
// aktuelle Viewer-Bild). Neue Tools NUR hier eintragen — Toolbox-Gruppen entstehen daraus.
// ════════════════════════════════════════════════════════════════════════
// form:true → Tool braucht Eingaben (Prompt/Maske/Optionen) → öffnet das Tool-Modal (cmdToTool).
// Ohne form → parameterlos, läuft direkt über pvApplyTool (/api/render).
const PV_IMAGE_TOOLS = [
  // KI-Bild (generativ / Restaurierung) — die meisten brauchen einen PROMPT → form:true
  {id:'kontext',        label:'Bearbeiten (Anweisung)', icon:'🪄', cat:'ai-edit', form:true},
  {id:'upscale',        label:'Hochskalieren',          icon:'🔍', cat:'ai-edit', form:true},
  {id:'flux_img2img',   label:'Bild aus Bild',          icon:'🖼️', cat:'ai-edit', form:true},
  {id:'inpaint',        label:'Inpaint (Maske)',        icon:'🩹', cat:'ai-edit', form:true},
  {id:'outpaint',       label:'Erweitern (Outpaint)',   icon:'🪟', cat:'ai-edit', form:true},
  {id:'controlnet',     label:'Komposition (ControlNet)', icon:'🎛️', cat:'ai-edit', form:true},
  {id:'face_swap',      label:'Gesicht einsetzen',      icon:'🧑', cat:'ai-edit', form:true},
  {id:'supir',          label:'Restaurieren (SUPIR)',   icon:'💎', cat:'ai-edit', form:true},
  {id:'rembg',          label:'Hintergrund weg',        icon:'✂️', cat:'convert'},
  // Umwandeln / Werkzeuge (deterministisch, oft Optionen → form:true wo sinnvoll)
  {id:'img_convert',    label:'Format / verkleinern',   icon:'🔁', cat:'convert', form:true},
  {id:'img_webp',       label:'Als WebP',               icon:'🌐', cat:'convert'},
  {id:'img_optimize',   label:'Verlustfrei optimieren', icon:'🪶', cat:'convert'},
  {id:'img_grayscale',  label:'Graustufen',             icon:'◑', cat:'convert'},
  {id:'images_to_pdf',  label:'Als PDF',                icon:'📄', cat:'convert'},
  {id:'ocr',            label:'Text auslesen (OCR)',    icon:'🔤', cat:'extract'},
  {id:'qr_read',        label:'QR/Barcode lesen',       icon:'🔳', cat:'extract'},
  {id:'exif_info',      label:'Metadaten anzeigen',     icon:'🏷️', cat:'extract'},
  {id:'exif_strip',     label:'Metadaten entfernen',    icon:'🧹', cat:'extract'},
];
const PV_TOOL_FORM = new Set(PV_IMAGE_TOOLS.filter(t=>t.form).map(t=>t.id));
// Ein Registry-Tool ausführen: mit Eingaben → Tool-Modal (cmdToTool), sonst direkt (pvApplyTool).
// Welche prompt-/parameter-Tools bekommen ein INLINE-Panel im Viewer (User bleibt im Bild).
// prompt = Textarea-Label. Werte werden mit dem Bild an /api/render geschickt.
const PV_TOOL_PROMPT = {
  kontext:      {prompt:'Was soll geändert werden?'},
  flux_img2img: {prompt:'Was ändern?'},
  controlnet:   {prompt:'Was soll entstehen?'},
  outpaint:     {prompt:'Was kommt in den neuen Bereich?'},
  supir:        {prompt:'Beschreibung (hilft der Restaurierung)'},
  face_swap:    {prompt:'Neue Szene'},
};
function pvRunTool(id){
  const c=pvCur(); if(!c) return;
  if(PV_TOOL_PROMPT[id]){
    pvToolPanelOpen(id);          // Inline-Prompt-Panel IM Viewer (kein Fenster-Wechsel)
  } else if(PV_TOOL_FORM.has(id)){
    // Komplexere Tools (mehrere Felder, z.B. upscale-Select) → volles Tool-Modal.
    const e={root:c.root, rel:c.rel, name:String(c.rel).split('/').pop(), kind:'image'};
    cmdPhotoViewerClose(); cmdToTool(id, (typeof CMD!=='undefined')?CMD.active:0, e);
  } else {
    pvApplyTool(id);              // parameterlos — Hintergrund, Viewer bleibt
  }
}
// Inline-KI-Tool-Panel: Prompt-Eingabe + „Anwenden" + Live-Fortschritt — alles IM Viewer.
function pvToolPanelOpen(id){
  const c=pvCur(); if(!c) return;
  const meta=PV_TOOL_PROMPT[id]; const tool=PV_IMAGE_TOOLS.find(t=>t.id===id);
  let el=$('#pv-toolpanel');
  if(!el){ el=document.createElement('div'); el.id='pv-toolpanel'; el.className='pv-toolpanel pv-tile';
    // In die RECHTE Mosaik-Spalte (neben „Werkzeuge"), vorn. Fallbacks falls Struktur fehlt.
    ($('[data-pv-rest]')||$('[data-pv-lstack]')||$('[data-pv-rstack]')||$('#photo-viewer')).prepend(el); }
  el.className='pv-toolpanel pv-tile'+(pvTileCol('ki')?' collapsed':'');
  el.innerHTML=`<div class="pv-tile-h pv-tp-h" data-tilehead="ki">
      <span class="pv-tile-t">${tool?tool.icon:'✨'} ${esc(tool?tool.label:id)}</span>
      <span class="pv-tile-acts">
        <button class="pv-tile-min" data-pv="tilemin" data-tilekey="ki" title="Ein-/Ausklappen">▾</button>
        <button class="pv-tile-x pv-tp-x" title="Schließen (Esc)">✕</button>
      </span></div>
    <div class="pv-tile-body">
      <textarea class="pv-tp-prompt" rows="3" placeholder="${esc(meta.prompt)}"></textarea>
      <div class="pv-tp-bar">
        <span class="pv-tp-status"></span>
        <button class="pv-tp-go">✨ Anwenden</button>
      </div>
    </div>`;
  PV.toolPanel=id;
  const ta=el.querySelector('.pv-tp-prompt'); ta.focus();
  ta.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='Enter' && (ev.ctrlKey||ev.metaKey)){ ev.preventDefault(); run(); }
    if(ev.key==='Escape'){ pvToolPanelClose(); } };
  el.querySelector('.pv-tp-x').onclick=pvToolPanelClose;
  el.querySelector('.pv-tile-min').onclick=()=>{ const c2=!pvTileCol('ki'); pvTileSetCol('ki',c2); el.classList.toggle('collapsed',c2); };
  function run(){
    const prompt=ta.value.trim();
    if(!prompt){ ta.focus(); el.querySelector('.pv-tp-status').textContent='Bitte etwas eingeben.'; return; }
    pvToolPanelApply(id, {prompt}, el);
  }
  el.querySelector('.pv-tp-go').onclick=run;
}
function pvToolPanelClose(){ const el=$('#pv-toolpanel'); if(el) el.remove(); PV.toolPanel=null; }
// Tool anwenden: Bild + Prompt → /api/render, Job-Polling mit ECHTEM Live-Fortschritt im Panel.
// Power-Renders (FLUX-Kontext via ComfyUI) dauern bei Kaltstart mehrere Minuten — daher
// großzügiges Timeout (15 min), Phasen-Anzeige (note vom Backend) + elapsed-Uhr + Balken.
async function pvToolPanelApply(id, params, el){
  const c=pvCur(); const st=el.querySelector('.pv-tp-status'); const go=el.querySelector('.pv-tp-go');
  // Fortschritts-UI (Balken + Phasentext + Uhr) einmalig aufbauen
  let prog=el.querySelector('.pv-tp-prog');
  if(!prog){ prog=document.createElement('div'); prog.className='pv-tp-prog';
    prog.innerHTML=`<div class="pv-tp-track"><div class="pv-tp-fill"></div></div>
      <div class="pv-tp-meta"><span class="pv-tp-phase"></span><span class="pv-tp-clock"></span></div>`;
    el.querySelector('.pv-tp-bar').insertAdjacentElement('beforebegin', prog); }
  const fill=prog.querySelector('.pv-tp-fill'), phase=prog.querySelector('.pv-tp-phase'), clock=prog.querySelector('.pv-tp-clock');
  const setProg=(frac, indeterminate)=>{ prog.classList.toggle('indet', !!indeterminate);
    if(!indeterminate) fill.style.width=Math.round((frac||0)*100)+'%'; };
  const t0=Date.now();
  const fmtClock=()=>{ const s=Math.floor((Date.now()-t0)/1000); return Math.floor(s/60)+':'+String(s%60).padStart(2,'0'); };
  go.disabled=true; el.classList.add('busy');
  phase.textContent='Bild wird geladen …'; setProg(0, true);
  const tick=setInterval(()=>{ clock.textContent=fmtClock(); }, 1000); clock.textContent='0:00';
  st.textContent='';
  const cleanup=()=>{ clearInterval(tick); el.classList.remove('busy'); go.disabled=false; };
  try{
    const blob=await (await fetch(pvRawUrl())).blob();
    const name=String(c.rel).split('/').pop();
    const fd=new FormData(); fd.append('tool',id); fd.append('image',blob,name);
    Object.entries(params).forEach(([k,v])=>fd.append(k,v));
    // Ergebnis neben das Original
    const folder=c.rel.split('/').slice(0,-1).join('/');
    fd.append('out_root', c.root); fd.append('out_path', folder);
    phase.textContent='Auftrag wird übergeben …';
    const r=await (await fetch(`${ROOT}/api/render`,{method:'POST',body:fd})).json();
    if(r.error) throw new Error(r.error);
    const jobId=r.job_id||r.id;
    if(!jobId){ cleanup(); setProg(1); phase.textContent='✓ Fertig.';
      pvToolPanelDone(el, {url:(r.result&&r.result[0])||'', name:r.output, fallbackFolder:folder, fallbackRoot:c.root}); return; }
    // Live-Polling alle 2s, Timeout 15 min (Power-Render mit Kaltstart). Einzelne fehlgeschlagene
    // Abfragen tolerieren wir (Netzwerk-Hänger), erst nach mehreren Fehlern in Folge abbrechen.
    const MAX_TRIES=450, FAIL_LIMIT=6; let tries=0, fails=0;
    const poll=setInterval(async()=>{
      tries++;
      let jr;
      try{ jr=await (await fetch(`${ROOT}/api/job/${jobId}`)).json(); fails=0; }
      catch(e){ if(++fails>=FAIL_LIMIT){ clearInterval(poll); cleanup(); setProg(0,true); phase.textContent='⚠ Job-Abfrage unterbrochen'; } return; }
      // Phase aus Backend-note; Balken aus progress (sonst indeterminate solange < running-Sampling)
      if(jr.note) phase.textContent=jr.note;
      else if(jr.status==='queued') phase.textContent='In der Warteschlange …'+(jr.queue_pos?` (Pos. ${jr.queue_pos})`:'');
      else phase.textContent='KI arbeitet …';
      if(jr.progress!=null) setProg(jr.progress, false); else setProg(0, true);
      if(jr.status==='done' || jr.status==='error' || tries>MAX_TRIES){
        clearInterval(poll); cleanup();
        if(jr.status==='done'){ setProg(1, false); phase.textContent='✓ Fertig — Ergebnis im Ordner.';
          // Wahrheit = die echte Result-URL vom Backend (kennt den realen Ablageort: neben dem
          // Original ODER im renders/<job>-Ordner). NICHT den Pfad raten — sonst kaputtes Bild.
          const resUrl=(jr.result&&jr.result[0]) || '';
          const resName=(jr.result_names&&jr.result_names[0]) || jr.output_name;
          pvToolPanelDone(el, {url:resUrl, name:resName, fallbackFolder:folder, fallbackRoot:c.root});
        } else if(tries>MAX_TRIES){ setProg(0,true); phase.textContent='⚠ Zeitüberschreitung — der Render läuft evtl. noch (siehe Job-Dock).'; }
        else { setProg(0,true); phase.textContent='⚠ '+(jr.error||'Fehlgeschlagen'); }
      }
    }, 2000);
  }catch(e){ cleanup(); setProg(0,true); phase.textContent='⚠ '+e; }
}
// root+rel aus einer Backend-Result-URL (…/api/fs/raw?root=X&path=Y) ziehen — der reale Ablageort.
function _pvParseResultUrl(url){
  if(!url) return null;
  try{ const u=new URL(url, location.origin); const root=u.searchParams.get('root'); const rel=u.searchParams.get('path');
    if(root && rel!=null) return {root, rel}; }catch(e){}
  // Fallback: nackter Query-Parse (falls URL relativ/ungewöhnlich)
  const mr=url.match(/[?&]root=([^&]+)/), mp=url.match(/[?&]path=([^&]+)/);
  if(mr && mp){ try{ return {root:decodeURIComponent(mr[1]), rel:decodeURIComponent(mp[1])}; }catch(e){} }
  return null;
}
// Ergebnis fertig: anbieten, es im Viewer zu öffnen. `res` = {url, name, fallbackFolder, fallbackRoot}.
// Der Ziel-Eintrag kommt aus der ECHTEN Result-URL (realer Ablageort); nur wenn die fehlt,
// wird als letzter Ausweg aus Original-Ordner + Dateiname geraten.
function pvToolPanelDone(el, res){
  if(!res) return;
  const name=res.name || (res.url? res.url.split('/').pop().split('?')[0] : '');
  let target=_pvParseResultUrl(res.url);
  if(!target && name){ const rel=(res.fallbackFolder?res.fallbackFolder+'/':'')+String(name).split('/').pop();
    target={root:res.fallbackRoot, rel}; }
  const bar=el.querySelector('.pv-tp-bar');
  if(target && bar && !el.querySelector('.pv-tp-open')){
    const b=document.createElement('button'); b.className='pv-tp-open'; b.textContent='→ Ergebnis ansehen';
    b.onclick=()=>{ const ix=PV.list.findIndex(x=>x.root===target.root&&x.rel===target.rel);
      if(ix>=0){ PV.idx=ix; } else { PV.list.splice(PV.idx+1,0,{root:target.root, rel:target.rel}); PV.idx=PV.idx+1; }
      pvToolPanelClose(); pvResetView(); PV.exif=PV.hist=PV.meta=null; cmdPhotoViewerRender();
      if(typeof cmdLoad==='function'&&typeof CMD!=='undefined') cmdLoad(CMD.active); };
    bar.prepend(b);
  }
  toast('✓','KI-Bearbeitung fertig', name, null,null,false);
}
const PV_TOOL_CATS = [
  {cat:'ai-edit',  key:'tools-ai',      label:'KI-Bild'},
  {cat:'convert',  key:'tools-convert', label:'Umwandeln'},
  {cat:'extract',  key:'tools-extract', label:'Auslesen'},
];
// Tool-Gruppen aus der Registry generieren (eine Gruppe je Kategorie, 1-spaltige Liste —
// die Labels sind beschreibend und sollen NICHT abgeschnitten werden).
function pvToolGroups(){
  return PV_TOOL_CATS.map(c=>{
    const tools=PV_IMAGE_TOOLS.filter(t=>t.cat===c.cat);
    const body=`<div class="pv-tool-list">${tools.map(t=>
      `<button class="pv-tb-btn pv-tool-btn" data-tool="${esc(t.id)}" title="${esc(t.label)}"><span class="pv-tool-ic">${t.icon}</span><span class="pv-tool-lbl">${esc(t.label)}</span></button>`
    ).join('')}</div>`;
    return {key:c.key, label:c.label, body};
  });
}

// Liefert die Gruppen-Definitionen (key, label, body-HTML). Reine Daten — Pin-Status entscheidet Platzierung.
function pvToolboxGroups(rate, reject, rejectCount){
  return [
    {key:'rate', label:'Bewerten', body:
      `<div class="pv-grp-hint">0–5 · X verwirft${reject?' · <b>verworfen</b>':''}</div>
       <div class="pv-tb-rate-row"><span class="pv-rate${reject?' pv-rate-rej':''}" data-pv-rate title="Bewerten (0–5) · X verwirft">
         ${[1,2,3,4,5].map(n=>`<button class="pv-star${n<=rate?' on':''}" data-star="${n}" title="${n} Stern${n>1?'e':''} (${n})">★</button>`).join('')}
       </span></div>`},
    {key:'zoom', label:'Zoom', body:
      `<div class="pv-tb-seg">
        <button class="pv-seg-btn${PV.fit==='fit'?' on':''}" data-pv="zoom-fit" title="Einpassen (F)">Fit</button>
        <button class="pv-seg-btn${PV.fit==='100'?' on':''}" data-pv="zoom-100" title="100% (Z)">100</button>
        <button class="pv-seg-btn${PV.fit==='200'?' on':''}" data-pv="zoom-200" title="200%">200</button>
        <button class="pv-seg-btn${PV.fit==='400'?' on':''}" data-pv="zoom-400" title="400%">400</button></div>`},
    {key:'edit', label:'Bearbeiten', body:
      `<div class="pv-tb-iconrow">
        <button class="pv-tb-icon" data-pv="download" title="Herunterladen">⬇</button>
        <button class="pv-tb-icon${PV.cropActive?' on':''}" data-pv="crop" title="Zuschneiden">✂</button>
        <button class="pv-tb-icon" data-pv="rotate-l" title="90° links drehen">↺</button>
        <button class="pv-tb-icon" data-pv="rotate-r" title="90° rechts drehen">↻</button>
        <button class="pv-tb-icon" data-pv="flip-h" title="Horizontal spiegeln">⇋</button></div>`},
    {key:'filter', label:'Zeigen', body:
      `<div class="pv-tb-seg pv-tb-seg-3">
        <button class="pv-seg-btn${PV.filter==='all'?' on':''}" data-flt="all" title="Alle Bilder">Alle</button>
        <button class="pv-seg-btn${PV.filter==='stars'?' on':''}" data-flt="stars" title="Nur bewertete">★</button>
        <button class="pv-seg-btn${PV.filter==='reject'?' on':''}" data-flt="reject" title="Nur verworfene">✕${rejectCount?` ${rejectCount}`:''}</button></div>
        ${rejectCount?`<button class="pv-tb-btn pv-tb-danger" data-pv="purge" title="Verworfene in den Papierkorb">🗑 ${rejectCount} verworfene löschen</button>`:''}`},
    {key:'view', label:'Ansehen', body:
      `<div class="pv-tb-grid2">
        <button class="pv-tb-btn${PV.showInfo?' on':''}" data-pv="info" title="Aufnahme-Infos (I)">ⓘ Info<kbd>I</kbd></button>
        <button class="pv-tb-btn${PV.showPanel==='hist'?' on':''}" data-pv="hist" title="Histogramm (H)">▦ Hist<kbd>H</kbd></button>
        <button class="pv-tb-btn${PV.loupe?' on':''}" data-pv="loupe" title="Pixel-Lupe (L)">🔍 Lupe<kbd>L</kbd></button>
        <button class="pv-tb-btn pv-tb-play" data-pv="slideshow" title="Diashow (P)">▶ Diashow<kbd>P</kbd></button></div>`},
    {key:'ai', label:'KI', body:
      `<div class="pv-tb-grid2">
        <button class="pv-tb-btn" data-pv="tags" title="KI-Tags &amp; Caption (G)">✨ Tags<kbd>G</kbd></button>
        <button class="pv-tb-btn" data-pv="search" title="Semantische Suche (/)">🔎 Suche<kbd>/</kbd></button></div>`},
    ...pvToolGroups(),   // KI-Bild · Umwandeln · Auslesen aus der SSOT-Registry (pinbar)
    {key:'film', label:'Filmstreifen', cls:'pv-tb-film', body:
      `<div class="pv-film-row"><span class="pv-film-key">Ansicht</span><div class="pv-tb-seg pv-tb-seg-3">
        <button class="pv-seg-btn${PV.filmMode==='strip'?' on':''}" data-film="strip" title="Streifen unten">▬</button>
        <button class="pv-seg-btn${PV.filmMode==='grid'?' on':''}" data-film="grid" title="Raster">▦</button>
        <button class="pv-seg-btn${PV.filmMode==='off'?' on':''}" data-film="off" title="Aus">∅</button></div></div>
       <div class="pv-film-row"><span class="pv-film-key">Größe</span><div class="pv-tb-seg pv-tb-seg-3">
        <button class="pv-seg-btn${PV.filmSize==='s'?' on':''}" data-filmsize="s" title="Klein">S</button>
        <button class="pv-seg-btn${PV.filmSize==='m'?' on':''}" data-filmsize="m" title="Mittel">M</button>
        <button class="pv-seg-btn${PV.filmSize==='l'?' on':''}" data-filmsize="l" title="Groß">L</button></div></div>`},
  ];
}
// Eine Gruppe rendern (mit Pin-Toggle in der Kopfzeile, Matrix-Style-Glyph via CSS).
function pvTbGroupHtml(g, pinned){
  return `<div class="pv-tb-group${g.cls?' '+g.cls:''}" data-grp="${g.key}">
    <div class="pv-tb-grp-label">${esc(g.label)}
      <button class="pv-grp-pin${pinned?' on':''}" data-pin="${g.key}" aria-pressed="${pinned}" title="${pinned?'Aus der Toolbox lösen':'An die Toolbox heften'}"></button>
    </div>${g.body}</div>`;
}
// „Mehr"-Aufklappzustand wird PERSISTIERT (User steuert ihn selbst — Pin/Unpin lässt ihn in Ruhe).
function pvMoreOpen(){ return localStorage.getItem('pvTbMoreOpen')==='1'; }
// Body: gepinnte Gruppen oben, ungepinnte unter „Mehr Werkzeuge".
function pvToolboxBody(rate, reject, rejectCount){
  const groups=pvToolboxGroups(rate, reject, rejectCount);
  const pins=pvPinned();
  const pinned=groups.filter(g=>pins.includes(g.key));
  const rest=groups.filter(g=>!pins.includes(g.key));
  const pinnedHtml=pinned.map(g=>pvTbGroupHtml(g, true)).join('') || '<div class="pv-tb-emptyhint">Keine Gruppe angeheftet — unter „Mehr" anheften.</div>';
  const restHtml=rest.length?`<details class="pv-tb-more pv-tb-more-main"${pvMoreOpen()?' open':''} data-pv-more>
    <summary>Mehr Werkzeuge</summary><div class="pv-tb-scroll">${rest.map(g=>pvTbGroupHtml(g, false)).join('')}</div></details>`:'';
  return pinnedHtml + restHtml;
}

// ── Render des gesamten Vollbild-Overlays ──
function cmdPhotoViewerRender(){
  let el=$('#photo-viewer');
  if(!el){ el=document.createElement('div'); el.id='photo-viewer'; el.className='pv'; document.body.appendChild(el); }
  const c=pvCur(); const name=String(c.rel).split('/').pop();
  const rate=(PV.meta&&PV.meta.rating)||0;
  const reject=(PV.meta&&PV.meta.reject)?true:false;
  const total=PV.list.length;
  const stars=[1,2,3,4,5].map(n=>`<button class="pv-star${n<=rate?' on':''}" data-star="${n}" title="${n} Stern${n>1?'e':''} (${n})">★</button>`).join('');
  const rejectCount=PV.list.filter(x=>x._reject).length;
  el.className='pv'+(PV.chrome?'':' pv-nochrome')+(reject?' pv-rejected':'');
  el.innerHTML=`
    <div class="pv-slidebar" data-pv-slidebar></div>
    <div class="pv-stage" data-pv-stage>
      <img class="pv-img" data-pv-img src="${pvPreviewUrl()}" alt="${esc(name)}" draggable="false">
      <canvas class="pv-loupe" data-pv-loupe width="240" height="240" style="display:none"></canvas>
      ${reject?`<div class="pv-rejbadge">✕ Verworfen</div>`:''}
    </div>
    <!-- Diashow-Pille: nur im Diashow-Modus sichtbar, schlank — nur Pause + Position. -->
    <div class="pv-ssbar" data-pv-ssbar>
      <button class="pv-ss-btn" data-pv="slideshow" title="Pause / Weiter (Leertaste)">${PV.slideshow?'⏸':'▶'}</button>
      <span class="pv-ss-pos">${PV.idx+1} / ${total}</span>
    </div>
    <!-- Schlanke Mini-Leiste: nur im no-chrome-Modus (Tab) sichtbar. Nötigste Steuerung. -->
    <div class="pv-minibar" data-pv-minibar>
      <button class="pv-mini-btn" data-pv="prev" title="Zurück (←)">‹</button>
      <button class="pv-mini-btn" data-pv="slideshow" title="Diashow (P)">${PV.slideshow?'⏸':'▶'}</button>
      <span class="pv-mini-count">${PV.idx+1} / ${total}</span>
      <button class="pv-mini-btn" data-pv="next" title="Weiter (→)">›</button>
      <button class="pv-mini-btn pv-mini-x" data-pv="chrome" title="Bedienelemente zeigen (Tab)">⤢</button>
    </div>

    <header class="pv-top" data-pv-top>
      <div class="pv-titlebar">
        <span class="pv-title" title="${esc(c.rel)}">${esc(name)}</span>
        <span class="pv-count">${PV.idx+1}<i>/</i>${total}</span>
        <span class="pv-tb-div"></span>
        <div class="pv-tbtn-grp">
          <button class="pv-tbtn${PV.toolboxOpen?' on':''}" data-pv="tbtoggle" title="Werkzeuge (W)">⚙</button>
          <button class="pv-tbtn${PV.mapView?' on':''}" data-pv="map" title="Auf Karte zeigen (M)">🌍</button>
        </div>
        <button class="pv-tbtn pv-tbtn-x" data-pv="close" title="Schließen (Esc)">✕</button>
      </div>
    </header>

    <!-- LINKS: Werkzeuge (größte Box) IMMER eigene linke Spalte; rechts daneben stapeln sich die
         übrigen Glas-Kacheln als Mosaik (KI-Panel wird per pvToolPanelOpen in .pv-mcol-rest vorn
         eingefügt; Histogramm, Info zuletzt → kein Springen beim EXIF-Nachladen). -->
    <div class="pv-lstack pv-mosaic2" data-pv-lstack>
      <aside class="pv-tile pv-toolbox pv-mcol-tools${PV.toolboxOpen?' open':''}${pvTileCol('tools')?' collapsed':''}" data-pv-toolbox data-tile="tools">
        <div class="pv-tile-h" data-tilehead="tools">
          <span class="pv-tile-t">⚙ Werkzeuge</span>
          <span class="pv-tile-acts">
            <button class="pv-tile-min" data-pv="tbcollapse" title="Ein-/Ausklappen">▾</button>
            <button class="pv-tile-x" data-pv="tbtoggle" title="Ausblenden (W)">✕</button>
          </span>
        </div>
        <div class="pv-tb-body pv-tile-body">${pvToolboxBody(rate, reject, rejectCount)}</div>
      </aside>
      <div class="pv-mcol-rest" data-pv-rest>
        <aside class="pv-tile pv-panel${pvTileCol('hist')?' collapsed':''}" data-pv-panel data-tile="hist" style="display:${PV.showPanel?'flex':'none'}"></aside>
        <div class="pv-tile pv-info${pvTileCol('info')?' collapsed':''}" data-pv-info data-tile="info" style="display:${PV.showInfo?'block':'none'}"></div>
      </div>
    </div>

    <!-- RECHTS: das große Viewport-Widget (Karte; später Timeline/Places) — endet über dem Filmstrip. -->
    <div class="pv-rstack" data-pv-rstack>
      <div class="pv-mapview" data-pv-mapview style="display:${PV.mapView?'flex':'none'}"></div>
    </div>

    <footer class="pv-bottom${PV.filmMode==='off'?' pv-bottom-empty':''}" data-pv-bottom>
      <div class="pv-film pv-film-${PV.filmMode} pv-film-sz-${PV.filmSize}" data-pv-film style="${PV.filmMode==='off'?'display:none':''}"></div>
    </footer>`;
  cmdPhotoViewerWire(el);
  cmdPvFilmstrip();
  cmdPvLoadMeta();          // EXIF + Sidecar des aktuellen Bildes
  if(PV.mapView) cmdPvRenderMap();
  pvSyncZoomBtn();          // Zoom-Segment-Highlight nach Re-Render setzen
  // Diashow überlebt das Re-Render (pvGo rendert neu) — Klasse/Button/Tick wiederherstellen.
  if(PV.slideshow){ el.classList.add('pv-slideshow'); pvSyncSlideBtn(); }
}

function cmdPhotoViewerWire(el){
  const stage=el.querySelector('[data-pv-stage]'), img=el.querySelector('[data-pv-img]');
  img.onload=()=>{ PV.natW=img.naturalWidth; PV.natH=img.naturalHeight;
    if(PV.fit==='fit') pvFit(); else pvApply();
    if(PV.showPanel==='hist') cmdPvLoadHist();
  };
  if(img.complete && img.naturalWidth) img.onload();

  // Zoom am Cursor (Mausrad), Pan (Drag)
  stage.onwheel=(ev)=>{ ev.preventDefault(); pvZoomAt(ev.deltaY<0?1.15:1/1.15, ev.clientX, ev.clientY); };
  stage.onpointerdown=(ev)=>{ if(ev.button!==0) return; PV._drag={x:ev.clientX,y:ev.clientY,ox:PV.x,oy:PV.y};
    stage.setPointerCapture(ev.pointerId); stage.classList.add('grab'); };
  stage.onpointermove=(ev)=>{
    const r=stage.getBoundingClientRect(); PV._mx=ev.clientX-r.left; PV._my=ev.clientY-r.top;  // Mausposition für Z/Doppelklick
    if(PV._drag){ PV.x=PV._drag.ox+(ev.clientX-PV._drag.x); PV.y=PV._drag.oy+(ev.clientY-PV._drag.y); pvApply(); }
    if(PV.loupe) cmdPvLoupe(ev); };
  stage.onpointerup=(ev)=>{ if(PV._drag){ PV._drag=null; stage.classList.remove('grab'); try{stage.releasePointerCapture(ev.pointerId);}catch(_){}} };
  stage.onpointerleave=()=>{ PV._mx=PV._my=null; const lp=$('#photo-viewer [data-pv-loupe]'); if(lp) lp.style.display='none'; };
  stage.ondblclick=(ev)=>pvZoomCycle(ev.clientX, ev.clientY);   // Doppelklick zoomt auf den Klickpunkt

  el.querySelectorAll('[data-pv]').forEach(b=> b.onclick=(ev)=>{ ev.stopPropagation(); cmdPvAction(b.dataset.pv, b); });
  // Bewertungs-Sterne (Bottom-Bar): Klick setzt, Hover zeigt Vorschau (.hot bis zum Cursor).
  const rateBox=el.querySelector('.pv-rate');
  if(rateBox){
    const sts=[...rateBox.querySelectorAll('.pv-star')];
    sts.forEach(s=>{
      s.onclick=(ev)=>{ ev.stopPropagation(); cmdPvRate(+s.dataset.star); };
      s.onmouseenter=()=>{ const n=+s.dataset.star; sts.forEach(o=>o.classList.toggle('hot', +o.dataset.star<=n)); };
    });
    rateBox.onmouseleave=()=>sts.forEach(o=>o.classList.remove('hot'));
  }
  // Filter/Film-Buttons (jetzt in der Toolbox) — über die data-Attribute, klassenunabhängig.
  el.querySelectorAll('[data-flt]').forEach(b=> b.onclick=(ev)=>{ ev.stopPropagation(); cmdPvSetFilter(b.dataset.flt); });
  el.querySelectorAll('[data-film]').forEach(b=> b.onclick=(ev)=>{ ev.stopPropagation(); cmdPvFilmMode(b.dataset.film); });
  el.querySelectorAll('[data-filmsize]').forEach(b=> b.onclick=(ev)=>{ ev.stopPropagation(); cmdPvFilmSize(b.dataset.filmsize); });
  el.querySelectorAll('[data-pin]').forEach(b=> b.onclick=(ev)=>{ ev.stopPropagation(); pvTogglePin(b.dataset.pin); });
  el.querySelectorAll('[data-tool]').forEach(b=> b.onclick=(ev)=>{ ev.stopPropagation(); pvRunTool(b.dataset.tool); });  // SSOT-Registry-Tools (mit/ohne Eingabe-Modal)
  const moreEl=el.querySelector('[data-pv-more]');
  if(moreEl) moreEl.ontoggle=()=>{ localStorage.setItem('pvTbMoreOpen', moreEl.open?'1':'0'); };  // Aufklappzustand merken
  el.focus && el.setAttribute('tabindex','0');
  el.focus();
}

// ── Transform (translate+scale) ──
function pvApply(){ const img=$('#photo-viewer [data-pv-img]'); if(!img) return;
  img.style.transform=`translate(${PV.x}px,${PV.y}px) scale(${PV.scale})`;
  img.style.imageRendering = PV.scale>=2 ? 'pixelated' : 'auto'; }
function pvFit(){ const st=$('#photo-viewer [data-pv-stage]'); if(!st) return;
  // Naturmaße robust holen — falls noch nicht gecacht, direkt aus dem <img> (verhindert
  // dass Zoom/Fit blockiert, wenn onload den Wert noch nicht gesetzt hat).
  if(!PV.natW){ const im=$('#photo-viewer [data-pv-img]'); if(im && im.naturalWidth){ PV.natW=im.naturalWidth; PV.natH=im.naturalHeight; } }
  if(!PV.natW){ PV.scale=1; PV.x=0; PV.y=0; PV.fit='fit'; pvApply(); pvSyncZoomBtn(); return; }
  const r=st.getBoundingClientRect(); const s=Math.min(r.width/PV.natW, r.height/PV.natH, 1);
  PV.scale=s>0?s:1; PV.x=0; PV.y=0; PV.fit='fit'; pvApply(); pvSyncZoomBtn(); }
// Zoom-Stufe direkt setzen und dabei auf den Punkt unter dem Cursor zentrieren
// (oder Bildmitte, wenn keine Mausposition bekannt — z.B. per Tastatur).
function pvZoomTo(targetScale, fitTag, cx, cy){
  const st=$('#photo-viewer [data-pv-stage]'); if(!st){ PV.scale=targetScale; PV.x=0; PV.y=0; PV.fit=fitTag; return; }
  const r=st.getBoundingClientRect();
  let mx=0, my=0;
  if(cx!=null && cy!=null){ mx=cx-r.left-r.width/2; my=cy-r.top-r.height/2; }
  else if(PV._mx!=null){ mx=PV._mx-r.width/2; my=PV._my-r.height/2; }
  const k=targetScale/PV.scale;
  PV.x=mx-(mx-PV.x)*k; PV.y=my-(my-PV.y)*k; PV.scale=targetScale; PV.fit=fitTag;
  pvApply(); pvSyncZoomBtn();
  if(fitTag!=='fit') pvLoadFull();   // reingezoomt -> scharfe Vollauflösung nachladen
}
function pvFull(cx, cy){ pvZoomTo(1, '100', cx, cy); }
// Z rotiert durch Fit -> 100% -> 200% -> 400% -> (zurück zu) Fit. Jeder Schritt ist
// sichtbar (verdoppelt), bei jeder Bildgröße. Die Stufe steht im fit-Tag — robust,
// unabhängig von den Naturmaßen (die beim ersten Render noch 0 sein können).
const PV_ZOOM_STEPS=['fit','100','200','400'];
function pvZoomCycle(cx, cy){
  // Nach freiem Mausrad-Zoom (fit='free') startet der Cycle wieder bei 100%.
  let i=PV_ZOOM_STEPS.indexOf(PV.fit);
  const nextTag = (i<0) ? '100' : PV_ZOOM_STEPS[(i+1)%PV_ZOOM_STEPS.length];
  if(nextTag==='fit') return pvFit(cx, cy);
  pvZoomTo({'100':1,'200':2,'400':4}[nextTag], nextTag, cx, cy);
}
function pvZoomAt(f, cx, cy){ const st=$('#photo-viewer [data-pv-stage]'); if(!st) return;
  const r=st.getBoundingClientRect(); const mx=cx-r.left-r.width/2, my=cy-r.top-r.height/2;
  const ns=Math.max(0.05, Math.min(16, PV.scale*f)), k=ns/PV.scale;
  PV.x=mx-(mx-PV.x)*k; PV.y=my-(my-PV.y)*k; PV.scale=ns; PV.fit='free'; pvApply(); pvSyncZoomBtn();
  if(ns>1) pvLoadFull();   // über 100% -> scharfe Vollauflösung nachladen
}
function pvZoomLabel(){
  if(PV.fit==='fit') return '⊕ Fit';
  if(PV.fit==='100') return '100%';
  if(PV.fit==='200') return '200%';
  if(PV.fit==='400') return '400%';
  return Math.round(PV.scale*100)+'%';   // freier Zoom (Mausrad)
}
function pvSyncZoomBtn(){
  const b=$('#photo-viewer [data-pv="zoom"]'); if(b) b.textContent = pvZoomLabel();
  // Zoom-Segment in der Toolbox mitziehen (Taste Z/F + Mausrad spiegeln sofort).
  document.querySelectorAll('#photo-viewer .pv-tb-seg [data-pv^="zoom-"]').forEach(s=>{
    s.classList.toggle('on', s.dataset.pv === 'zoom-'+PV.fit);
  });
}

// ── Navigation (respektiert den aktiven Filter) ──
function pvVisibleIdxs(){
  if(PV.filter==='all') return PV.list.map((_,i)=>i);
  if(PV.filter==='stars') return PV.list.map((x,i)=>x._rating?i:-1).filter(i=>i>=0);
  if(PV.filter==='reject') return PV.list.map((x,i)=>x._reject?i:-1).filter(i=>i>=0);
  return PV.list.map((_,i)=>i);
}
function pvGo(delta){
  if(PV.mapLoading) return;   // Karte lädt im Vordergrund -> kein Durchblättern (sieht man nicht)
  const vis=pvVisibleIdxs(); if(!vis.length) return;
  let pos=vis.indexOf(PV.idx); if(pos<0) pos=0;
  pos=(pos+delta+vis.length)%vis.length; pvNavTo(vis[pos]);
}
// Zentrale Bild-Navigation. Bei OFFENER Karte NUR Bild+Status nachladen (Karte bleibt
// stehen — kein Leaflet-Neubau, kein Tile-Reload bei jedem Filmstrip-Klick). Sonst voll rendern.
function pvNavTo(idx){
  PV.idx=idx;
  pvResetView(); PV._full=false; PV._fullLoading=false; PV.exif=PV.hist=PV.meta=null;
  if(PV.mapView){
    const img=$('#photo-viewer [data-pv-img]'); if(img){ img.src=pvPreviewUrl(); }
    const c=pvCur(); const t=$('#photo-viewer .pv-title'); if(t){ t.textContent=String(c.rel).split('/').pop(); }
    const cnt=$('#photo-viewer .pv-count'); if(cnt){ cnt.innerHTML=`${PV.idx+1}<i>/</i>${PV.list.length}`; }
    cmdPvLoadMeta();          // EXIF/Sterne/Badge fürs neue Bild
    cmdPvFilmstrip();         // Filmstrip-Markierung mitziehen
    if(typeof photoGeoHighlight==='function'){ const cont=$('#photo-viewer [data-pv-mapview]');
      if(cont) photoGeoHighlight(cont, String(c.rel).split('/').pop()); }   // aktiven Pin umschalten, Karte bleibt
  } else {
    cmdPhotoViewerRender();
  }
  pvPreloadNeighbors();
}

// ── Diashow: Auto-Advance mit Ken-Burns-Zoom, Crossfade-Wechsel + Timer-Balken. ──
// Dauer persistiert (orkoSlideDur). Bild-Klick/Pfeile/Esc beenden sie sanft.
function pvSlideDur(){ const v=+localStorage.getItem('orkoSlideDur'); return (v>=2000&&v<=30000)?v:4500; }
function pvSlideshowToggle(){ PV.slideshow ? pvSlideshowStop() : pvSlideshowStart(); }
function pvSlideshowStart(){
  if(PV.list.length<2) { toast('🎞','Diashow','Nur ein Bild — nichts abzuspielen.',null,null,false); return; }
  PV.slideshow=true;
  const pv=$('#photo-viewer'); if(pv) pv.classList.add('pv-slideshow');
  document.body.classList.add('pv-sshow');   // für body-Ebene-Elemente (Hover-Popover aus)
  pvSlideshowTick();
  pvSyncSlideBtn();
  toast('🎬','Diashow läuft','Leertaste/Klick pausiert · Esc beendet',null,null,false);
}
function pvSlideshowStop(){
  PV.slideshow=false;
  if(PV._slideTimer){ clearTimeout(PV._slideTimer); PV._slideTimer=null; }
  const pv=$('#photo-viewer'); if(pv) pv.classList.remove('pv-slideshow');
  document.body.classList.remove('pv-sshow');
  const img=$('#photo-viewer [data-pv-img]'); if(img){ img.classList.remove('pv-kenburns'); }
  const bar=$('#photo-viewer [data-pv-slidebar]'); if(bar) bar.classList.remove('run');
  pvSyncSlideBtn();
}
function pvSlideshowTick(){
  if(!PV.slideshow) return;
  const dur=pvSlideDur();
  // Ken-Burns auf dem aktuellen Bild starten (langsamer Zoom-In/Pan über die Standzeit).
  const img=$('#photo-viewer [data-pv-img]');
  if(img){ img.classList.remove('pv-kenburns'); void img.offsetWidth;   // Reflow → Animation neu
    img.style.setProperty('--kb-dur', dur+'ms'); img.classList.add('pv-kenburns'); }
  // Timer-Balken synchron laufen lassen.
  const bar=$('#photo-viewer [data-pv-slidebar]');
  if(bar){ bar.classList.remove('run'); void bar.offsetWidth;
    bar.style.setProperty('--slide-dur', dur+'ms'); bar.classList.add('run'); }
  PV._slideTimer=setTimeout(()=>{
    if(!PV.slideshow) return;
    pvGo(+1);                       // nächstes Bild (Crossfade via pv-stage-Animation)
    pvSlideshowTick();              // re-arm
  }, dur);
}
function pvSyncSlideBtn(){
  const b=$('#photo-viewer [data-pv="slideshow"]');
  if(b){ b.classList.toggle('on', !!PV.slideshow); b.innerHTML = PV.slideshow?'⏸ Pause':'▶ Diashow'; }
}

// ── Aktionen ── (btn = das geklickte Element, für daten wie data-tilekey)
function cmdPvAction(act, btn){
  if(act==='close') return cmdPhotoViewerClose();
  if(act==='zoom'){ return pvZoomCycle(); }
  if(act==='info'){ PV.showInfo=!PV.showInfo; cmdPhotoViewerRender(); return; }
  if(act==='reject') return cmdPvReject();
  if(act==='more') return cmdPvMoreMenu();
  if(act==='purge') return cmdPvPurgeRejected();
  if(act==='hist'){ pvTogglePanel('hist'); return; }
  if(act==='loupe'){ pvTogglePanel('loupe'); return; }
  if(act==='map' || act==='geo'){ return cmdPvToggleMap(); }
  if(act==='tags') return cmdPvVisionTag();
  if(act==='search') return cmdPvSearch();
  if(act==='slideshow') return pvSlideshowToggle();
  if(act==='prev') return pvGo(-1);
  if(act==='next') return pvGo(+1);
  if(act==='chrome') return pvToggleChrome();
  if(act==='download'){ const a=document.createElement('a'); a.href=pvRawUrl()+'&download=1'; a.download=''; a.click(); return; }
  // ── Mosaik-Kacheln: generisches Ein-/Ausklappen (▾) + Ausblenden (✕) ──
  if(act==='tilemin'){ const key=btn&&btn.dataset.tilekey;
    const c2=!pvTileCol(key); pvTileSetCol(key, c2);
    const tile=(key==='ki') ? $('#pv-toolpanel') : $('#photo-viewer [data-tile="'+key+'"]');
    if(tile) tile.classList.toggle('collapsed', c2); return; }
  if(act==='tilehide'){ const key=btn&&btn.dataset.tilekey;
    if(key==='info'){ PV.showInfo=false; cmdPhotoViewerRender(); }
    else if(key==='hist'){ pvTogglePanel('hist'); }          // toggelt PV.showPanel → aus
    return; }
  // ── Toolbox ──
  if(act==='tbtoggle'){ pvToggleToolbox(); return; }
  if(act==='tbcollapse'){ const c2=!pvTileCol('tools'); pvTileSetCol('tools', c2);
    const tb=$('#photo-viewer [data-pv-toolbox]');
    if(tb) tb.classList.toggle('collapsed', c2); return; }
  // ── Zoom-Stufen direkt ──
  if(act==='zoom-fit'){ pvFit(); return; }
  if(act==='zoom-100'){ pvZoomTo(1,'100'); return; }
  if(act==='zoom-200'){ pvZoomTo(2,'200'); return; }
  if(act==='zoom-400'){ pvZoomTo(4,'400'); return; }
  // ── Filter ──
  if(act==='flt-all'){ cmdPvSetFilter('all'); return; }
  if(act==='flt-stars'){ cmdPvSetFilter('stars'); return; }
  if(act==='flt-reject'){ cmdPvSetFilter('reject'); return; }
  // ── Film-Modus/-Größe ──
  if(act==='film-strip'){ cmdPvFilmMode('strip'); return; }
  if(act==='film-grid'){ cmdPvFilmMode('grid'); return; }
  if(act==='film-off'){ cmdPvFilmMode('off'); return; }
  if(act==='filmsize-s'){ cmdPvFilmSize('s'); return; }
  if(act==='filmsize-m'){ cmdPvFilmSize('m'); return; }
  if(act==='filmsize-l'){ cmdPvFilmSize('l'); return; }
  // ── Bearbeiten ──
  if(act==='rotate-l'){ pvRotateAndSave(-90); return; }
  if(act==='rotate-r'){ pvRotateAndSave(90); return; }
  if(act==='flip-h'){ pvFlipAndSave(); return; }
  if(act==='crop'){ pvCropStart(); return; }
  // tools.d-Bild-Tools laufen jetzt über die SSOT-Registry (data-tool → pvApplyTool), nicht mehr hier.
}

function cmdPhotoViewerClose(){
  PV.open=false; document.body.classList.remove('pv-active');
  const el=$('#photo-viewer'); if(el) el.remove();
  const pk=$('#pv-film-peek'); if(pk) pk.remove();   // Filmstrip-Hover-Popover aufräumen
  if(PV._hideTimer){ clearTimeout(PV._hideTimer); PV._hideTimer=null; }
}

// ── Sterne + Verwerfen (Sidecar/XMP) — mit Auto-Advance (Cull-Loop) ──
async function cmdPvRate(rating){
  const c=pvCur(); rating=Math.max(0, Math.min(5, rating|0));
  PV.list[PV.idx]._rating=rating;
  const fd=new FormData(); fd.append('root',c.root); fd.append('path',c.rel); fd.append('rating',String(rating));
  try{ const r=await (await fetch(`${ROOT}/api/photo/rate`,{method:'POST',body:fd})).json(); PV.meta=r.meta||{}; }
  catch(e){ toast('⚠','Bewertung fehlgeschlagen','',null,null,true); }
  cmdPvRenderStatus(); cmdPvFilmstrip();
  toast('★', rating?`${rating} Stern${rating>1?'e':''}`:'Bewertung entfernt', String(c.rel).split('/').pop());
}
async function cmdPvReject(){
  const c=pvCur(); const next=!(PV.meta&&PV.meta.reject);
  PV.list[PV.idx]._reject=next;
  const fd=new FormData(); fd.append('root',c.root); fd.append('path',c.rel);
  fd.append('rating',String((PV.meta&&PV.meta.rating)||0)); fd.append('reject', next?'1':'');
  try{ const r=await (await fetch(`${ROOT}/api/photo/rate`,{method:'POST',body:fd})).json(); PV.meta=r.meta||{}; }
  catch(e){ toast('⚠','Aktion fehlgeschlagen','',null,null,true); }
  // Cull-Loop: nach dem Verwerfen automatisch weiter zum nächsten Bild.
  if(next){ cmdPvStamp('reject','✕ Verworfen'); setTimeout(()=>pvGo(+1), 240); }
  else { cmdPhotoViewerRender(); }
  cmdPvFilmstrip();
}
function cmdPvStamp(cls, text){
  const st=$('#photo-viewer [data-pv-stage]'); if(!st) return;
  const e=document.createElement('div'); e.className='pv-stamp pv-stamp-'+cls; e.textContent=text;
  st.appendChild(e); setTimeout(()=>e.remove(), 850);
}

// ── Verworfene löschen (Papierkorb, EIN Dialog, nie im Loop) ──
async function cmdPvPurgeRejected(){
  const rejects=PV.list.filter(x=>x._reject);
  if(!rejects.length){ toast('○','Keine verworfenen Bilder',''); return; }
  const ok=await cmdPvConfirm(`${rejects.length} verworfene Bild${rejects.length>1?'er':''} in den Papierkorb verschieben?`,
                              'Rückgängig mit Strg+Z möglich.');
  if(!ok) return;
  let done=0;
  for(const it of rejects){
    try{ const fd=new FormData(); fd.append('root',it.root); fd.append('path',it.rel);
      const r=await fetch(`${ROOT}/api/fs/delete`,{method:'POST',body:fd}); if(r.ok) done++; }
    catch(e){ /* einzelnes Bild übersprungen */ }
    // Sidecar (.orko.json) mit aufräumen, damit keine verwaiste Meta zurückbleibt.
    try{ const fs=new FormData(); fs.append('root',it.root); fs.append('path',it.rel+'.orko.json');
      await fetch(`${ROOT}/api/fs/delete`,{method:'POST',body:fs}); }catch(e){ /* kein Sidecar */ }
  }
  // Gelöschte aus der Liste nehmen, Index sauber halten.
  const gone=new Set(rejects.map(x=>x.rel));
  const curRel=pvCur().rel;
  PV.list=PV.list.filter(x=>!gone.has(x.rel));
  if(!PV.list.length){ toast('🗑',`${done} Bild${done>1?'er':''} im Papierkorb`,'Ordner leer'); cmdPhotoViewerClose(); cmdLoad(CMD.active); return; }
  PV.idx=Math.max(0, PV.list.findIndex(x=>x.rel===curRel)); if(PV.idx<0) PV.idx=0;
  PV.filter='all';
  toast('🗑',`${done} verworfene${done>1?'':'s'} Bild${done>1?'er':''} im Papierkorb`,'Strg+Z = zurück');
  cmdPhotoViewerRender(); cmdLoad(CMD.active);
}

// Schlanker Bestätigungsdialog im Viewer-Kontext (Promise<bool>).
function cmdPvConfirm(title, sub){
  return new Promise((resolve)=>{
    const ov=document.createElement('div'); ov.className='pv-confirm';
    ov.innerHTML=`<div class="pv-confirm-box">
      <div class="pv-confirm-t">${esc(title)}</div>
      ${sub?`<div class="pv-confirm-s">${esc(sub)}</div>`:''}
      <div class="pv-confirm-btns">
        <button class="pv-confirm-no">Abbrechen</button>
        <button class="pv-confirm-yes">In den Papierkorb</button>
      </div></div>`;
    document.body.appendChild(ov);
    const done=(v)=>{ ov.remove(); resolve(v); };
    ov.querySelector('.pv-confirm-no').onclick=()=>done(false);
    ov.querySelector('.pv-confirm-yes').onclick=()=>done(true);
    ov.onclick=(e)=>{ if(e.target===ov) done(false); };
    ov.querySelector('.pv-confirm-yes').focus();
  });
}

// ── Filter ──
function cmdPvSetFilter(flt){
  PV.filter=flt;
  const vis=pvVisibleIdxs();
  if(vis.length && vis.indexOf(PV.idx)<0){ PV.idx=vis[0]; pvResetView(); PV.exif=PV.hist=PV.meta=null; }
  cmdPhotoViewerRender();
}

// ── Filmstrip (unten) ──
function cmdPvFilmstrip(){
  const film=$('#photo-viewer [data-pv-film]'); if(!film || PV.filmMode==='off') return;
  const vis=pvVisibleIdxs();
  const px=PV_FILM_PX[PV.filmSize]||92;
  const thumbQ = PV.filmSize==='l'?220:(PV.filmSize==='m'?140:90);
  film.style.setProperty('--film-h', px+'px');
  film.innerHTML=vis.map(idx=>{
    const it=PV.list[idx]; const on=idx===PV.idx;
    const rating=it._rating||0; const rej=it._reject;
    return `<button class="pv-frame${on?' on':''}${rej?' rej':''}" data-fidx="${idx}" title="${esc(String(it.rel).split('/').pop())}">
      <img loading="lazy" src="${pvThumbUrl(it,thumbQ)}" alt="">
      ${rating?`<span class="pv-frate">${'★'.repeat(rating)}</span>`:''}
      ${rej?`<span class="pv-frej">✕</span>`:''}
    </button>`;
  }).join('');
  const frames=[...film.querySelectorAll('.pv-frame')];
  frames.forEach(f=>{
    f.onclick=()=>{ pvNavTo(+f.dataset.fidx); };   // zentrale Nav (Karte bleibt bei aktiver Map stehen)
    // Dicker Hover-Zoom als fixed-Popover ÜBER dem Strip — kein Clipping (außerhalb overflow).
    f.onmouseenter=()=>pvFilmPeek(f);
    f.onmouseleave=()=>pvFilmPeekHide();
  });
  // Kein transform:scale-Magnify mehr (clippte strukturell im overflow-Container). Der Hover-
  // Effekt ist jetzt rein in CSS (Helligkeit/Rahmen/leichter Lift), wächst NICHT über den Rand.
  film.onpointermove=null; film.onpointerleave=null;
  // Seitenweise Vor/Zurück-Buttons, wenn der Strip breiter als sichtbar ist (Scroll nervt).
  pvFilmstripPager(film);
  // Aktiven Frame zentrieren — INSTANT (kein Smooth), sonst scrollt die ganze Liste sichtbar
  // von der alten bis zur neuen Position durch (störend beim Blättern). Nur horizontal.
  const act=film.querySelector('.pv-frame.on');
  if(act){ const fr=film.getBoundingClientRect(), ar=act.getBoundingClientRect();
    film.scrollLeft += (ar.left + ar.width/2) - (fr.left + fr.width/2); }
}
// Dicker Hover-Zoom: große Vorschau als FIXED-Popover über dem gehoverten Frame. Kein
// Clipping (liegt außerhalb des overflow-Containers). Verschwindet beim Verlassen.
let _pvPeekTimer=null;
function pvFilmPeek(frame){
  clearTimeout(_pvPeekTimer);
  const idx=+frame.dataset.fidx; const it=PV.list[idx]; if(!it) return;
  let pk=$('#pv-film-peek');
  if(!pk){ pk=document.createElement('div'); pk.id='pv-film-peek'; pk.className='pv-film-peek';
    pk.innerHTML='<img alt=""><span class="pvk-name"></span>'; document.body.appendChild(pk); }
  const img=pk.querySelector('img'); img.src=pvThumbUrl(it, 480);
  pk.querySelector('.pvk-name').textContent=String(it.rel).split('/').pop();
  // über dem Frame zentrieren
  const r=frame.getBoundingClientRect();
  pk.style.left=Math.round(r.left + r.width/2)+'px';
  pk.style.bottom=Math.round(window.innerHeight - r.top + 12)+'px';
  pk.classList.add('show');
}
function pvFilmPeekHide(){
  _pvPeekTimer=setTimeout(()=>{ const pk=$('#pv-film-peek'); if(pk) pk.classList.remove('show'); }, 60);
}
// Vor/Zurück-Pager für den Filmstreifen: scrollt um die SICHTBARE Breite (alle Kacheln
// einmal austauschen). Buttons nur sichtbar, wenn überhaupt scrollbar.
function pvFilmstripPager(film){
  const wrap=film.closest('.pv-bottom'); if(!wrap) return;
  wrap.querySelectorAll('.pv-film-pg').forEach(b=>b.remove());   // alte raus (Re-Render)
  const scrollable = film.scrollWidth > film.clientWidth + 8;
  if(!scrollable || PV.filmMode!=='strip') return;
  const mk=(dir,glyph)=>{ const b=document.createElement('button');
    b.className='pv-film-pg pv-film-pg-'+(dir<0?'l':'r'); b.title=dir<0?'Eine Seite zurück':'Eine Seite weiter';
    b.textContent=glyph;
    b.onclick=(ev)=>{ ev.stopPropagation();
      const step=Math.max(120, film.clientWidth - 80);   // fast volle Breite (kleiner Überlapp)
      film.scrollBy({left:dir*step, behavior:'smooth'}); };
    return b; };
  wrap.appendChild(mk(-1,'‹'));
  wrap.appendChild(mk(1,'›'));
}
// Filmstrip-Modus (strip/grid/off) bzw. Größe (s/m/l) umschalten — persistent.
function cmdPvFilmMode(mode){ PV.filmMode=mode; localStorage.setItem('pvFilmMode', mode); cmdPhotoViewerRender(); }
function cmdPvFilmSize(sz){ PV.filmSize=sz; localStorage.setItem('pvFilmSize', sz); cmdPhotoViewerRender(); }

// ── EXIF + Sidecar laden ──
async function cmdPvLoadMeta(){
  const c=pvCur(); const myIdx=PV.idx;
  try{ const ex=await (await fetch(`${ROOT}/api/photo/exif?root=${c.root}&path=${encodeURIComponent(c.rel)}`)).json(); PV.exif=ex.exif||{}; }
  catch(e){ PV.exif={}; }
  try{ const sc=await (await fetch(`${ROOT}/api/sidecar/get?root=${c.root}&path=${encodeURIComponent(c.rel)}`)).json(); PV.meta=sc.meta||{}; }
  catch(e){ PV.meta={}; }
  if(PV.idx!==myIdx) return;   // weitergeblättert
  // Persistente Marker in die Liste spiegeln (für Filmstrip/Filter)
  PV.list[PV.idx]._rating=(PV.meta&&PV.meta.rating)||0;
  PV.list[PV.idx]._reject=!!(PV.meta&&(PV.meta.reject||PV.meta.pick==='reject'));
  cmdPvRenderStatus(); cmdPvRenderInfo();
  const el=$('#photo-viewer');
  if(el) el.classList.toggle('pv-rejected', PV.list[PV.idx]._reject);
  cmdPvFilmstrip();
}
// Bewertung (Sterne + Verworfen) live spiegeln — ohne Full-Render. Quelle: Bottom-Bar
// (Tastatur 0–5 / X). pv-rejected an .pv färbt den Rahmen, das Stage-Badge zeigt „Verworfen".
function cmdPvRenderStatus(){
  const rate=(PV.meta&&PV.meta.rating)||0; const rej=!!(PV.meta&&PV.meta.reject);
  document.querySelectorAll('#photo-viewer .pv-rate .pv-star').forEach(s=> s.classList.toggle('on', (+s.dataset.star)<=rate));
  const rb=$('#photo-viewer .pv-rej-btn'); if(rb) rb.classList.toggle('on', rej);
  const pv=$('#photo-viewer'); if(pv) pv.classList.toggle('pv-rejected', rej);
}
function cmdPvRenderInfo(){
  const el=$('#photo-viewer [data-pv-info]'); if(!el) return;
  const x=PV.exif||{};
  const rows=[
    ['Kamera',[x.Make,x.Model].filter(Boolean).join(' ')],
    ['Objektiv',x.LensModel||x.Lens||''],
    ['Blende',x.FNumber!=null?('ƒ/'+x.FNumber):''],
    ['Belichtung',x.ExposureTime||''],
    ['ISO',x.ISO!=null?String(x.ISO):''],
    ['Brennweite',x.FocalLength!=null?(x.FocalLength+' mm'):''],
    ['Aufnahme',x.DateTimeOriginal||x.CreateDate||''],
    ['Maße',(x.ImageWidth&&x.ImageHeight)?`${x.ImageWidth} × ${x.ImageHeight}`:''],
    ['Ort',(x.GPSLatitude!=null&&x.GPSLongitude!=null)?`${(+x.GPSLatitude).toFixed(4)}, ${(+x.GPSLongitude).toFixed(4)}`:''],
  ].filter(r=>r[1]!==''&&r[1]!=null);
  // KI-Caption/Tags (vision-tag) prominent oben — das war vorher unsichtbar (nur EXIF gezeigt).
  const m=PV.meta||{};
  let kiHtml='';
  if(m.caption || (m.tags&&m.tags.length)){
    kiHtml=`<div class="pv-info-ki">
      ${m.caption?`<div class="pv-info-cap">${esc(m.caption)}</div>`:''}
      ${(m.tags&&m.tags.length)?`<div class="pv-info-tags">${m.tags.map(t=>`<span class="pv-tag">${esc(t)}</span>`).join('')}</div>`:''}
      <div class="pv-info-aimark">✨ KI-generiert</div>
    </div>`;
  }
  const exifHtml = rows.length
    ? rows.map(r=>`<div class="pv-info-row"><span>${r[0]}</span><b>${esc(String(r[1]))}</b></div>`).join('')
    : (kiHtml?'':`<div class="pv-info-row"><span>Keine Aufnahme-Daten</span></div>`);
  // Einheitlicher Mosaik-Kopf (▾ einklappen · ✕ ausblenden) + Body als eigenes Element,
  // damit das Collapse nur den Inhalt faltet (Kopf bleibt sichtbar).
  el.innerHTML = pvTileHead('info','ⓘ Info') + `<div class="pv-tile-body">${kiHtml + exifHtml}</div>`;
  el.classList.toggle('collapsed', pvTileCol('info'));
  pvWireTileHead(el);
}
// Einheitlicher Glas-Kachel-Kopf: Titel + ▾ (einklappen) + ✕ (ausblenden). `key` steuert beides
// über den generischen data-pv="tile…"-Wire-Handler.
function pvTileHead(key, title){
  return `<div class="pv-tile-h" data-tilehead="${key}">
    <span class="pv-tile-t">${title}</span>
    <span class="pv-tile-acts">
      <button class="pv-tile-min" data-pv="tilemin" data-tilekey="${key}" title="Ein-/Ausklappen">▾</button>
      <button class="pv-tile-x" data-pv="tilehide" data-tilekey="${key}" title="Ausblenden">✕</button>
    </span></div>`;
}
// Eingeklappt-Zustand einer Kachel (pro Bild-Viewer-Sitzung, persistent in localStorage).
function pvTileCol(key){ return localStorage.getItem('pvTileCol_'+key)==='1'; }
function pvTileSetCol(key, v){ localStorage.setItem('pvTileCol_'+key, v?'1':'0'); }
// Tile-Kopf-Buttons (▾/✕) eines async nachgerenderten Containers verdrahten — diese Boxen
// entstehen NACH cmdPhotoViewerWire, müssen ihre data-pv-Klicks also selbst anschließen.
function pvWireTileHead(container){
  if(!container) return;
  container.querySelectorAll('.pv-tile-h [data-pv]').forEach(b=>{
    b.onclick=(ev)=>{ ev.stopPropagation(); cmdPvAction(b.dataset.pv, b); };
  });
}

// ── Sekundär-Panel (Histogramm / Geo / Lupe) ──
function pvTogglePanel(which){
  // Die Lupe ist KEIN Seitenpanel, sondern ein Cursor-Overlay (folgt der Maus über
  // dem Bild). Sie darf kein leeres .pv-panel öffnen.
  if(which==='loupe'){ return pvToggleLoupe(); }
  PV.showPanel = (PV.showPanel===which) ? null : which;
  cmdPhotoViewerRender();
  if(PV.showPanel==='hist') cmdPvLoadHist();
}
// Lupe ein/aus: Cursor-Overlay (vergrößerter Pixel-Ausschnitt beim Hovern). Kein Panel.
function pvToggleLoupe(){
  PV.loupe=!PV.loupe;
  const lp=$('#photo-viewer [data-pv-loupe]');
  if(lp && !PV.loupe) lp.style.display='none';
  const el=$('#photo-viewer'); if(el) el.classList.toggle('pv-loupe-on', PV.loupe);
  if(PV.loupe) toast('🔍','Lupe an','Maus über das Bild bewegen — nochmal L zum Ausschalten');
}
async function cmdPvLoadHist(){
  const c=pvCur();
  try{ PV.hist=await (await fetch(`${ROOT}/api/photo/histogram?root=${c.root}&path=${encodeURIComponent(c.rel)}&bins=128`)).json(); }
  catch(e){ PV.hist=null; }
  cmdPvDrawHist();
}
function cmdPvDrawHist(){
  const panel=$('#photo-viewer [data-pv-panel]'); if(!panel||PV.showPanel!=='hist') return;
  panel.innerHTML=pvTileHead('hist','▦ Histogramm')+`<div class="pv-tile-body"><canvas class="pv-hist-cv" width="300" height="150"></canvas></div>`;
  panel.classList.toggle('collapsed', pvTileCol('hist'));
  pvWireTileHead(panel);
  const cv=panel.querySelector('.pv-hist-cv'); if(!cv||!PV.hist) return;
  const ctx=cv.getContext('2d'), W=cv.width, H=cv.height; ctx.clearRect(0,0,W,H);
  const h=PV.hist, bins=(h.lum||[]).length||1;
  const chans=[['r','rgba(230,90,70,.7)'],['g','rgba(90,210,120,.7)'],['b','rgba(90,150,230,.72)']];
  const mx=Math.max(1,...chans.flatMap(([k])=>(h[k]||[])));
  ctx.globalCompositeOperation='lighter';
  for(const [k,col] of chans){ const a=h[k]||[]; ctx.beginPath(); ctx.moveTo(0,H);
    for(let b=0;b<bins;b++){ ctx.lineTo((b/(bins-1))*W, H-((a[b]||0)/mx)*(H-4)); }
    ctx.lineTo(W,H); ctx.closePath(); ctx.fillStyle=col; ctx.fill(); }
  ctx.globalCompositeOperation='source-over';
}
function cmdPvLoupe(ev){
  const img=$('#photo-viewer [data-pv-img]'), lp=$('#photo-viewer [data-pv-loupe]');
  if(!img||!lp||!PV.natW) return;
  const r=img.getBoundingClientRect(); const rx=(ev.clientX-r.left)/r.width, ry=(ev.clientY-r.top)/r.height;
  if(rx<0||rx>1||ry<0||ry>1){ lp.style.display='none'; return; }
  const sx=rx*PV.natW, sy=ry*PV.natH, zoom=4, span=lp.width/zoom;
  const ctx=lp.getContext('2d'); ctx.imageSmoothingEnabled=false; ctx.clearRect(0,0,lp.width,lp.height);
  try{ ctx.drawImage(img, sx-span/2, sy-span/2, span, span, 0,0, lp.width, lp.height); }catch(_){ return; }
  ctx.strokeStyle='rgba(95,227,216,.55)'; ctx.lineWidth=1;
  ctx.beginPath(); ctx.moveTo(lp.width/2,0); ctx.lineTo(lp.width/2,lp.height); ctx.moveTo(0,lp.height/2); ctx.lineTo(lp.width,lp.height/2); ctx.stroke();
  lp.style.display='block';
  const stage=$('#photo-viewer [data-pv-stage]').getBoundingClientRect();
  lp.style.left=Math.min(stage.width-lp.width-14, Math.max(14, ev.clientX-stage.left+20))+'px';
  lp.style.top=Math.min(stage.height-lp.height-14, Math.max(14, ev.clientY-stage.top+20))+'px';
}
// Karten-Vollansicht (M / 🌍 Karte): füllt die ganze Bühne, alle Geo-Fotos des Ordners
// als Pins, Klick springt zum Bild. Toggle gegen das Einzelbild.
function cmdPvToggleMap(){
  PV.mapView=!PV.mapView;
  if(PV.mapView){ PV.showPanel=null; PV.loupe=false; }   // andere Overlays aus
  cmdPhotoViewerRender();   // rendert die Karte selbst (if PV.mapView cmdPvRenderMap) — kein Doppel-Aufruf
}
function cmdPvRenderMap(){
  const cont=$('#photo-viewer [data-pv-mapview]'); if(!cont || !PV.mapView) return;
  if(typeof photoGeoRender!=='function'){ cont.innerHTML='<div class="pv-map-msg">Karten-Modul nicht geladen.</div>'; return; }
  const c=pvCur(); const dir=String(c.rel).split('/').slice(0,-1).join('/'); const curName=String(c.rel).split('/').pop();
  // Lade-Widget zeigen + Blättern blockieren, solange die Karte lädt (sieht man eh nicht).
  PV.mapLoading=true;
  cont.innerHTML=`<div class="pv-map-load"><div class="pv-map-spin"></div>
    <div class="pv-map-lt">Karte wird geladen …</div>
    <div class="pv-map-ls">Geo-Daten der Fotos werden gesammelt</div></div>`;
  const done=()=>{ PV.mapLoading=false; };
  const p=photoGeoRender(cont, { root:c.root, dirPath:dir, currentRel:curName,
    // Pin-Klick: Bild wechseln, KARTE BLEIBT OFFEN (Owner). Nur Bild+Status nachladen,
    // Karte nicht neu rendern -> kein Flackern, kein Verlust der Karten-Position.
    onPick:(rel)=>{ const full=dir?(dir+'/'+rel):rel; const ix=PV.list.findIndex(x=>x.rel===full);
      if(ix>=0) pvNavTo(ix);   // Bild wechseln, Karte bleibt stehen + Pin-Highlight (zentral)
    } });
  if(p&&p.then){ p.then(done).catch(done); } else { done(); }
}

// ── KI-Vision-Tags ──
async function cmdPvVisionTag(){
  const c=pvCur(); const tt=toast('✨','KI analysiert das Foto …','vision_x',null,null,false);
  const fd=new FormData(); fd.append('root',c.root); fd.append('path',c.rel);
  try{
    const r=await fetch(`${ROOT}/api/photo/vision-tag`,{method:'POST',body:fd});
    if(tt) tt.remove();
    if(!r.ok){ const e=await r.json().catch(()=>({})); toast('⚠','KI-Tagging fehlgeschlagen', e.error||('HTTP '+r.status),null,null,true); return; }
    const d=await r.json();
    PV.meta=PV.meta||{}; PV.meta.caption=d.caption; PV.meta.tags=d.tags; PV.meta.ai_caption=true;
    toast('✨','KI-Analyse fertig',d.caption||(d.tags||[]).slice(0,4).join(', '));
    // Info-Panel ÖFFNEN, damit man Caption + Tags SIEHT (vorher unsichtbar, wenn Panel zu war).
    PV.showInfo=true; cmdPhotoViewerRender();
  }catch(e){ if(tt) tt.remove(); toast('⚠','KI nicht erreichbar','',null,null,true); }
}

// ── „Mehr"-Menü (Sekundär-Tools, keine Icon-Wand) ──
function cmdPvMoreMenu(){
  let m=$('#pv-more'); if(m){ m.remove(); return; }
  m=document.createElement('div'); m.id='pv-more'; m.className='pv-more';
  const items=[
    ['▦','Histogramm','hist','H'],
    ['🔍','Lupe (Pixel-Detail)','loupe','L'],
    ['🌍','Auf Karte zeigen','geo','M'],
    ['✨','KI-Tags & Caption','tags','G'],
    ['🔎','Semantische Foto-Suche','search','/'],
    ['⬇','Herunterladen','download',''],
  ];
  m.innerHTML=items.map(([ic,lbl,act,key])=>`<button class="pv-mi" data-act="${act}"><span class="pv-mi-ic">${ic}</span>${lbl}${key?`<kbd>${key}</kbd>`:''}</button>`).join('');
  $('#photo-viewer').appendChild(m);
  m.querySelectorAll('.pv-mi').forEach(b=> b.onclick=()=>{ m.remove(); cmdPvAction(b.dataset.act); });
  setTimeout(()=>{ document.addEventListener('click', function close(ev){ if(!m.contains(ev.target)){ m.remove(); document.removeEventListener('click', close); } }); }, 0);
}

// Foto-Suche aus dem Datei-Pane (Strg+Shift+I): nutzt den Ordner des aktiven Tabs.
// Treffer öffnet den Vollbild-Viewer. Funktioniert ohne offenen Viewer.
function cmdPhotoSearchPane(i){
  const t=tab(i); const root=t.root, dir=t.path||'';
  cmdPvSearch({root, dir});
}

// ── Rekursive Bild-Ansicht / Branch-View (Strg+B): ALLE Bilder unter dem aktiven
// Ordner über alle Unterordner flach in einer Galerie. „Alle Fotos von 2025 auf
// einmal." PAGINIERT (offset/limit) → die ganze Galerie ist browsbar; Thumbnails
// lazy (fs/thumb gecacht); Infinite-Scroll lädt Seiten nach. Klick öffnet den Viewer. ──
function cmdBranchView(i){
  const t=tab(i); const root=t.root, dir=t.path||'', wantHidden=!!t.hidden;
  if(String(root).startsWith('prov_')){ toast('🚫','Branch-View','Nur auf echten Ordnern (kein Provider).',null,null,true); return; }
  let el=$('#photo-branch');
  if(!el){ el=document.createElement('div'); el.id='photo-branch'; el.className='photo-branch'; document.body.appendChild(el); }
  const hidName = dir ? dir.split('/').pop() : ((typeof ROOTS_LABEL!=='undefined' && ROOTS_LABEL[root]) || root);
  el.innerHTML=`<div class="pbv-box">
    <div class="pbv-head"><span class="pbv-ic">🌳</span>
      <div class="pbv-ttl">Alle Bilder unter <b>${esc(hidName||'/')}</b><span class="pbv-sub" id="pbv-sub">lädt …</span></div>
      <button class="pbv-x" id="pbv-x" title="Schließen (Esc)">✕</button></div>
    <div class="pbv-grid" id="pbv-grid"><div class="pbv-loading">⟳ durchsuche Unterordner …</div></div>
    <div class="pbv-foot" id="pbv-foot"></div></div>`;
  el.classList.add('open');
  const grid=$('#pbv-grid'), sub=$('#pbv-sub'), foot=$('#pbv-foot');
  const close=()=>{ if(io) io.disconnect(); el.classList.remove('open'); el.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey=(ev)=>{ if(ev.key==='Escape'){ ev.stopImmediatePropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  $('#pbv-x').onclick=close;

  const PAGE=500;                 // muss zur Server-Seitengröße (FS_RECURSIVE_PAGE) passen
  const all=[];                   // kumulativer {root,rel}-Satz für die Viewer-Navigation
  let offset=0, total=0, hasMore=true, loading=false, io=null;

  function openAt(ix){ close();
    PV.list=all.map(x=>({root, rel:x.rel})); PV.idx=ix;
    pvResetView(); PV.exif=PV.hist=PV.meta=null; cmdPhotoViewerRender(); }

  async function loadPage(){
    if(loading || !hasMore) return; loading=true;
    if(foot) foot.innerHTML='<span class="pbv-more">⟳ lade weitere …</span>';
    let d;
    try{ d=await (await fetch(`${ROOT}/api/fs/list?root=${root}&path=${encodeURIComponent(dir)}&recursive=1&offset=${offset}&limit=${PAGE}${wantHidden?'&hidden=1':''}`)).json(); }
    catch(e){ if(foot) foot.innerHTML=`<span class="pbv-err">Laden fehlgeschlagen (${esc(''+e)}).</span>`; loading=false; return; }
    if(!el.isConnected) return;
    const imgs=(d.entries||[]); total=d.total||0; hasMore=!!d.has_more;
    if(offset===0 && !imgs.length){ grid.innerHTML='<div class="pbv-empty">Keine Bilder in diesem Ordner-Baum.</div>'; sub.textContent='0 Bilder'; foot.innerHTML=''; loading=false; return; }
    if(offset===0) grid.innerHTML='';
    const startIx=all.length;
    imgs.forEach(e=>all.push(e));
    const html=imgs.map((e,j)=>{ const ix=startIx+j;
      return `<button class="pbv-cell" data-ix="${ix}" title="${esc(e.rel)}">
        <img loading="lazy" decoding="async" src="${ROOT}/api/fs/thumb?root=${root}&path=${encodeURIComponent(e.rel)}&s=240"
             onerror="this.closest('.pbv-cell').classList.add('pbv-broken')">
        <span class="pbv-name">${esc(e.name)}</span></button>`; }).join('');
    grid.insertAdjacentHTML('beforeend', html);
    // nur die NEUEN Zellen verdrahten (die alten haben schon ihren Handler)
    [...grid.querySelectorAll('.pbv-cell')].slice(startIx).forEach(c=> c.onclick=()=>openAt(+c.dataset.ix));
    offset+=imgs.length;
    sub.textContent=`${all.length} von ${total} Bild${total===1?'':'ern'}${d.scan_capped?` (Scan-Limit ${total})`:''}`;
    foot.innerHTML = hasMore
      ? '<button class="pbv-loadmore" id="pbv-loadmore">Mehr laden</button>'
      : (total>PAGE ? '<span class="pbv-done">— alle geladen —</span>' : '');
    const btn=$('#pbv-loadmore'); if(btn) btn.onclick=loadPage;
    loading=false;
  }
  // Infinite-Scroll: lade nach, sobald der Footer in Sicht kommt
  io=new IntersectionObserver((ents)=>{ if(ents.some(e=>e.isIntersecting)) loadPage(); }, {root:grid, rootMargin:'600px'});
  if(foot) io.observe(foot);
  loadPage();
}

// ── Semantische Foto-Suche (Overlay über dem Viewer ODER aus dem Pane) ──
function cmdPvSearch(ctx){
  const base = ctx || (()=>{ const c=pvCur(); return {root:c.root, dir:String(c.rel).split('/').slice(0,-1).join('/')}; })();
  const root=base.root, dir=base.dir;
  let el=$('#photo-search'); if(!el){ el=document.createElement('div'); el.id='photo-search'; el.className='photo-search'; document.body.appendChild(el); }
  el.innerHTML=`<div class="psr-box">
    <div class="psr-head"><span class="psr-ic">🔎</span>
      <input id="psr-q" class="psr-input" placeholder="Foto-Suche nach Bedeutung — z. B. „Strand bei Sonnenuntergang“" autocomplete="off">
      <button class="psr-idx" id="psr-idx" title="Index aus KI-Captions bauen">⟳ Index</button>
      <button class="psr-x" id="psr-x" title="Schließen (Esc)">✕</button></div>
    <div class="psr-hint">Bilder müssen KI-getaggt sein (✨). „⟳ Index“ baut die Suche über die Captions dieses Ordners.</div>
    <div class="psr-results" id="psr-results"></div></div>`;
  el.classList.add('open'); const q=$('#psr-q'); q.focus();
  // Tastatur-Cursor über die Trefferliste — Pattern aus cmdSearch (cs-hit/sel), hier auf
  // .psr-hit uebertragen (fehlte komplett: nur Maus-Klick, kein ArrowUp/Down/Enter-Open).
  let sel=0;
  const hitRows=()=>[...$('#psr-results').querySelectorAll('.psr-hit')];
  const markSel=()=>{ const rs=hitRows(); sel=Math.max(0,Math.min(sel, rs.length-1));
    rs.forEach((r,n)=>r.classList.toggle('sel', n===sel)); rs[sel]?.scrollIntoView({block:'nearest'}); };
  const run=async()=>{ const term=q.value.trim(); const box=$('#psr-results');
    if(!term){ box.innerHTML=''; return; }
    box.innerHTML='<div class="psr-load">Suche läuft …</div>';
    try{ const d=await (await fetch(`${ROOT}/api/photo/search?root=${root}&path=${encodeURIComponent(dir)}&q=${encodeURIComponent(term)}`)).json();
      const hits=d.hits||[];
      if(!hits.length){ box.innerHTML='<div class="psr-empty">Keine Treffer. Erst „⟳ Index“ über KI-getaggte Bilder bauen.</div>'; return; }
      box.innerHTML=hits.map(h=>{ const rel=dir?(dir+'/'+h.rel):h.rel;
        return `<div class="psr-hit" data-rel="${esc(rel)}" title="${esc(h.snippet||'')}">
          <img loading="lazy" src="${ROOT}/api/fs/thumb?root=${root}&path=${encodeURIComponent(rel)}&s=180" alt="">
          <div class="psr-meta"><span class="psr-score">${(h.score*100).toFixed(0)}%</span><span class="psr-snip">${esc((h.snippet||'').slice(0,60))}</span></div></div>`;
      }).join('');
      box.querySelectorAll('.psr-hit').forEach(hh=> hh.onclick=()=>{ const rel=hh.dataset.rel;
        cmdPhotoClose(); const ix=PV.list.findIndex(x=>x.rel===rel);
        if(ix>=0){ PV.idx=ix; } else { PV.list.push({root,rel}); PV.idx=PV.list.length-1; }
        pvResetView(); PV.exif=PV.hist=PV.meta=null; cmdPhotoViewerRender(); });
      sel=0; markSel();
    }catch(e){ box.innerHTML='<div class="psr-empty">Suche fehlgeschlagen (LLM konfiguriert?).</div>'; }
  };
  let deb=null; q.oninput=()=>{ clearTimeout(deb); deb=setTimeout(run,350); };
  q.onkeydown=(ev)=>{ ev.stopPropagation();
    if(ev.key==='Enter'){ clearTimeout(deb); if(hitRows().length){ hitRows()[sel]?.click(); } else run(); return; }
    if(ev.key==='Escape'){ cmdPhotoClose(); return; }
    if(ev.key==='ArrowDown'){ ev.preventDefault(); sel=Math.min(sel+1, hitRows().length-1); markSel(); return; }
    if(ev.key==='ArrowUp'){ ev.preventDefault(); sel=Math.max(sel-1, 0); markSel(); return; }
  };
  $('#psr-x').onclick=cmdPhotoClose;
  $('#psr-idx').onclick=async()=>{ const btn=$('#psr-idx'); btn.textContent='⟳ …'; btn.disabled=true;
    try{ const fd=new FormData(); fd.append('root',root); fd.append('path',dir);
      const r=await (await fetch(`${ROOT}/api/photo/index`,{method:'POST',body:fd})).json();
      toast('🔎','Foto-Index gebaut',`${r.indexed||0} neu · ${r.skipped||0} unverändert`); run();
    }catch(e){ toast('⚠','Index-Build fehlgeschlagen','',null,null,true); }
    btn.textContent='⟳ Index'; btn.disabled=false; };
  el.onclick=(ev)=>{ if(ev.target===el) cmdPhotoClose(); };
}
function cmdPhotoClose(){ const el=$('#photo-search'); if(el){ el.classList.remove('open'); el.remove(); } }

// ── Zentrales Speichern von Bild-Edits (Rotate/Crop/Flip/Tools) ──
// Low-Friction-UX: fragt EINMAL „Original überschreiben" vs. „Als Kopie", mit Merk-Option.
// Default-Präferenz in localStorage (orkoEditSave: 'ask'|'overwrite'|'copy'). „ask" zeigt den Dialog.
function pvEditPref(){ return localStorage.getItem('orkoEditSave') || 'ask'; }
function pvEditSuffix(kind){ return ({rotate_r:'_gedreht', rotate_l:'_gedreht', flip:'_gespiegelt', crop:'_zugeschnitten', tool:'_bearbeitet'})[kind] || '_bearbeitet'; }
// Speichert den Blob. mode: 'overwrite' | 'copy'. Lädt das Ergebnis sichtbar nach.
async function pvDoSaveEdit(c, blob, mime, kind, mode){
  const origName=c.rel.split('/').pop();
  const folder=c.rel.split('/').slice(0,-1).join('/');
  let name=origName;
  if(mode==='copy'){ const dot=origName.lastIndexOf('.'); const stem=dot>0?origName.slice(0,dot):origName;
    const ext=dot>0?origName.slice(dot):''; name=stem+pvEditSuffix(kind)+ext; }
  const fd=new FormData(); fd.append('root',c.root); fd.append('path',folder);
  fd.append('name',name); fd.append('image',blob,name);
  if(mode==='overwrite') fd.append('overwrite','1');
  const resp=await fetch(`${ROOT}/api/fs/save-image`,{method:'POST',body:fd});
  if(!resp.ok) throw new Error('HTTP '+resp.status);
  const r=await resp.json();
  toast('💾', mode==='overwrite'?'Gespeichert':'Als Kopie gespeichert', r.name||name, null,null,false);
  // Sichtbar nachladen: bei Kopie zur neuen Datei springen, bei Überschreiben dasselbe Bild neu.
  if(mode==='copy'){ const newRel=r.rel || (folder?folder+'/':'')+(r.name||name);
    const ex=PV.list.findIndex(x=>x.root===c.root && x.rel===newRel);
    if(ex>=0) PV.idx=ex; else { PV.list.splice(PV.idx+1,0,{root:c.root, rel:newRel}); PV.idx=PV.idx+1; } }
  PV._full=false; pvResetView(); PV.exif=PV.hist=PV.meta=null; cmdPhotoViewerRender();
  if(typeof cmdLoad==='function' && typeof CMD!=='undefined') cmdLoad(CMD.active);
}
// Einstieg: Präferenz prüfen, ggf. Dialog zeigen, dann speichern. resetFn() macht die Live-Animation
// rückgängig, falls der Nutzer abbricht.
async function pvSaveEdit(c, blob, mime, kind, resetFn){
  const pref=pvEditPref();
  if(pref!=='ask'){
    try{ await pvDoSaveEdit(c, blob, mime, kind, pref); }
    catch(e){ if(resetFn) resetFn(); toast('⚠','Speichern fehlgeschlagen',''+e,null,null,true); }
    return;
  }
  // Dialog
  const ov=document.createElement('div'); ov.className='pv-confirm pv-save-dlg';
  ov.innerHTML=`<div class="pv-cf-box">
    <div class="pv-cf-h">Bearbeitung speichern</div>
    <div class="pv-cf-t">„${esc(c.rel.split('/').pop())}" wurde verändert. Wie speichern?</div>
    <label class="pv-cf-remember"><input type="checkbox" id="pv-cf-rem"> Künftig nicht mehr fragen</label>
    <div class="pv-cf-bar">
      <button class="pv-cf-btn" id="pv-cf-cancel">Abbrechen</button>
      <button class="pv-cf-btn" id="pv-cf-copy">Als Kopie</button>
      <button class="pv-cf-btn pv-cf-primary" id="pv-cf-over">Überschreiben</button>
    </div></div>`;
  $('#photo-viewer').appendChild(ov);
  const finish=(mode)=>{ const rem=$('#pv-cf-rem')?.checked;
    if(rem && mode) localStorage.setItem('orkoEditSave', mode);
    ov.remove();
    if(!mode){ if(resetFn) resetFn(); return; }
    pvDoSaveEdit(c, blob, mime, kind, mode).catch(e=>{ if(resetFn) resetFn(); toast('⚠','Speichern fehlgeschlagen',''+e,null,null,true); });
  };
  $('#pv-cf-over').onclick=()=>finish('overwrite');
  $('#pv-cf-copy').onclick=()=>finish('copy');
  $('#pv-cf-cancel').onclick=()=>finish(null);
  ov.onclick=(ev)=>{ if(ev.target===ov) finish(null); };
}

// ── Bild-Rotation (90° einbrennen + speichern) ──
async function pvRotateAndSave(deg){
  const c=pvCur();
  // 1) LIVE: das sichtbare Bild dreht sich sofort animiert (sieht man, statt „nix passiert").
  const liveImg=$('#photo-viewer [data-pv-img]');
  if(liveImg){
    const prev=liveImg.style.transition;
    liveImg.style.transition='transform .4s cubic-bezier(.34,1.4,.5,1)';
    const base=PV.scale||1;
    liveImg.style.transform=`translate(${PV.x||0}px,${PV.y||0}px) scale(${base}) rotate(${deg}deg)`;
    setTimeout(()=>{ liveImg.style.transition=prev||''; }, 420);
  }
  // 2) Rendern + speichern (das gedrehte Pixel-Ergebnis, neue Datei).
  const src=new Image(); src.crossOrigin='anonymous';
  const t=toast('↻','Bild wird gedreht …','',null,null,false);
  src.onload=async()=>{
    const rad=deg*Math.PI/180; const swap=(Math.abs(deg)%180!==0);
    const cv=document.createElement('canvas');
    cv.width=swap?src.naturalHeight:src.naturalWidth;
    cv.height=swap?src.naturalWidth:src.naturalHeight;
    const ctx=cv.getContext('2d');
    ctx.translate(cv.width/2,cv.height/2); ctx.rotate(rad);
    ctx.drawImage(src,-src.naturalWidth/2,-src.naturalHeight/2);
    if(t) t.remove();
    const origName=c.rel.split('/').pop();
    const ext=(origName.split('.').pop()||'png').toLowerCase();
    const mime=(ext==='jpg'||ext==='jpeg')?'image/jpeg':(ext==='webp')?'image/webp':'image/png';
    const reset=()=>{ if(liveImg) liveImg.style.transform=`translate(${PV.x||0}px,${PV.y||0}px) scale(${PV.scale||1})`; };
    cv.toBlob((blob)=> pvSaveEdit(c, blob, mime, deg>0?'rotate_r':'rotate_l', reset), mime, 0.92);
  };
  src.onerror=()=>{ if(t) t.remove();
    if(liveImg) liveImg.style.transform=`translate(${PV.x||0}px,${PV.y||0}px) scale(${PV.scale||1})`;
    toast('⚠','Bild konnte nicht geladen werden','',null,null,true); };
  src.src=pvRawUrl();
}

// Horizontal spiegeln + in-place speichern (Original-Name/Format, keine Kopie).
async function pvFlipAndSave(){
  const c=pvCur();
  const liveImg=$('#photo-viewer [data-pv-img]');
  if(liveImg){ const prev=liveImg.style.transition;
    liveImg.style.transition='transform .35s ease';
    liveImg.style.transform=`translate(${PV.x||0}px,${PV.y||0}px) scale(${PV.scale||1}) scaleX(-1)`;
    setTimeout(()=>{ liveImg.style.transition=prev||''; }, 370); }
  const src=new Image(); src.crossOrigin='anonymous';
  const t=toast('⇋','Bild wird gespiegelt …','',null,null,false);
  const origName=c.rel.split('/').pop();
  const ext=(origName.split('.').pop()||'png').toLowerCase();
  const mime=(ext==='jpg'||ext==='jpeg')?'image/jpeg':(ext==='webp')?'image/webp':'image/png';
  src.onload=async()=>{
    const cv=document.createElement('canvas'); cv.width=src.naturalWidth; cv.height=src.naturalHeight;
    const ctx=cv.getContext('2d'); ctx.translate(cv.width,0); ctx.scale(-1,1); ctx.drawImage(src,0,0);
    if(t) t.remove();
    const reset=()=>{ if(liveImg) liveImg.style.transform=`translate(${PV.x||0}px,${PV.y||0}px) scale(${PV.scale||1})`; };
    cv.toBlob((blob)=> pvSaveEdit(c, blob, mime, 'flip', reset), mime, 0.92);
  };
  src.onerror=()=>{ if(t) t.remove();
    if(liveImg) liveImg.style.transform=`translate(${PV.x||0}px,${PV.y||0}px) scale(${PV.scale||1})`;
    toast('⚠','Bild konnte nicht geladen werden','',null,null,true); };
  src.src=pvRawUrl();
}

// ── Crop-Overlay (interaktives Zuschneiden) ──
function pvCropStart(){
  const c=pvCur(); if(!c) return;
  PV.cropActive=true;
  $('#pv-crop')?.remove();
  const stage=$('#photo-viewer [data-pv-stage]'); if(!stage) return;
  const img=$('#photo-viewer [data-pv-img]'); if(!img) return;
  const r=img.getBoundingClientRect(), sr=stage.getBoundingClientRect();
  const w=r.width*0.6, h=r.height*0.6,
    x=(r.left-sr.left)+(r.width-w)/2, y=(r.top-sr.top)+(r.height-h)/2;
  const ov=document.createElement('div'); ov.id='pv-crop'; ov.className='pv-crop';
  ov.innerHTML=`<div class="pv-crop-box" id="pv-cbox" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px">
    <span class="pv-ch" data-h="se"></span></div>
    <div class="pv-crop-bar">
      <button class="pv-tb-btn" id="pv-cdo">✂ Zuschneiden + speichern</button>
      <button class="pv-tb-btn" id="pv-cx">Abbrechen</button>
    </div>`;
  stage.appendChild(ov);
  const box=$('#pv-cbox'); let drag=null;
  box.addEventListener('pointerdown',e=>{ if(e.target.classList.contains('pv-ch')) return;
    drag={mode:'move',sx:e.clientX,sy:e.clientY,l:box.offsetLeft,t:box.offsetTop}; box.setPointerCapture(e.pointerId); });
  const handle=box.querySelector('.pv-ch');
  handle.addEventListener('pointerdown',e=>{ e.stopPropagation();
    drag={mode:'size',sx:e.clientX,sy:e.clientY,w:box.offsetWidth,h:box.offsetHeight}; handle.setPointerCapture(e.pointerId); });
  const movefn=e=>{ if(!drag) return;
    if(drag.mode==='move'){ box.style.left=Math.max(0,drag.l+(e.clientX-drag.sx))+'px'; box.style.top=Math.max(0,drag.t+(e.clientY-drag.sy))+'px'; }
    else { box.style.width=Math.max(30,drag.w+(e.clientX-drag.sx))+'px'; box.style.height=Math.max(30,drag.h+(e.clientY-drag.sy))+'px'; } };
  ov.addEventListener('pointermove',movefn);
  ov.addEventListener('pointerup',()=>drag=null);
  $('#pv-cx').onclick=()=>{ ov.remove(); PV.cropActive=false; };
  $('#pv-cdo').onclick=()=>pvCropApply(box,img);
}
function pvCropApply(box,img){
  const c=pvCur();
  const full=new Image(); full.crossOrigin='anonymous';
  full.onload=async()=>{
    const ir=img.getBoundingClientRect(), br=box.getBoundingClientRect();
    const scale=full.naturalWidth/ir.width;
    const sx=Math.max(0,(br.left-ir.left)*scale), sy=Math.max(0,(br.top-ir.top)*scale);
    const sw=Math.min(full.naturalWidth-sx,br.width*scale), sh=Math.min(full.naturalHeight-sy,br.height*scale);
    const cv=document.createElement('canvas'); cv.width=Math.round(sw); cv.height=Math.round(sh);
    cv.getContext('2d').drawImage(full,sx,sy,sw,sh,0,0,sw,sh);
    $('#pv-crop')?.remove(); PV.cropActive=false;
    const origName=c.rel.split('/').pop();
    const ext=(origName.split('.').pop()||'png').toLowerCase();
    const mime=(ext==='jpg'||ext==='jpeg')?'image/jpeg':(ext==='webp')?'image/webp':'image/png';
    cv.toBlob((blob)=> pvSaveEdit(c, blob, mime, 'crop', null), mime, 0.92);
  };
  full.onerror=()=>toast('⚠','Bild nicht ladbar','',null,null,true);
  full.src=pvRawUrl();
}

// ── tools.d-Plugin auf aktuelles Bild anwenden ──
async function pvApplyTool(toolId){
  const c=pvCur();
  const t=toast('⚙','Tool wird angewendet …',toolId,null,null,false);
  try{
    const resp=await fetch(pvRawUrl());
    if(!resp.ok) throw new Error('HTTP '+resp.status);
    const blob=await resp.blob();
    const name=String(c.rel).split('/').pop();
    const fd=new FormData(); fd.append('tool',toolId); fd.append('image',blob,name);
    const r=await (await fetch(`${ROOT}/api/render`,{method:'POST',body:fd})).json();
    if(t) t.remove();
    if(r.error) throw new Error(r.error);
    const jobId=r.job_id||r.id;
    if(!jobId){ toast('✓',toolId+' fertig',r.output||'',null,null,false); return; }
    const tp=toast('⚙',toolId+' läuft …','',null,null,false);
    let tries=0;
    const poll=setInterval(async()=>{
      tries++;
      try{ const jr=await (await fetch(`${ROOT}/api/job/${jobId}`)).json();
        if(jr.status==='done'||jr.status==='error'||tries>30){
          clearInterval(poll); if(tp) tp.remove();
          if(jr.status==='done'){ toast('✓',toolId+' erledigt',jr.output_name||jr.result||'',null,null,false); }
          else { toast('⚠',toolId+' fehlgeschlagen',jr.error||'',null,null,true); }
        }
      }catch(e){ clearInterval(poll); if(tp) tp.remove(); toast('⚠','Job-Abfrage fehlgeschlagen',''+e,null,null,true); }
    },2500);
  }catch(e){ if(t) t.remove(); toast('⚠','Tool fehlgeschlagen',''+e,null,null,true); }
}

// ── Toolbox ein-/ausblenden ──
function pvToggleToolbox(){
  PV.toolboxOpen=!PV.toolboxOpen;
  localStorage.setItem('pvToolboxOpen', PV.toolboxOpen?'1':'0');   // Zustand merken
  const tb=$('#photo-viewer [data-pv-toolbox]');
  if(tb) tb.classList.toggle('open', PV.toolboxOpen);
  const btn=$('#photo-viewer [data-pv="tbtoggle"]');
  if(btn) btn.classList.toggle('on', PV.toolboxOpen);
}

// ── Auto-Hide-Chrome ──
function pvChromeWake(){
  // Auto-Hide ENTFERNT (Owner): Chrome (Filmstrip+Toolbox) bleibt sichtbar, bis der
  // Nutzer Tab drückt — und bleibt dann aus, bis er erneut Tab drückt. Kein Einblenden
  // bei Mausbewegung -> störungsfreies Blättern. Diese Funktion ist jetzt ein No-Op.
}
// Tab: Chrome (Filmstrip + Toolbox) hart an/aus. Bleibt im gewählten Zustand.
function pvToggleChrome(){
  // PV.chrome ist die EINZIGE Wahrheit (cmdPhotoViewerRender liest sie) — sonst kommt die
  // UI beim nächsten Re-Render (Pfeil) zurück. Im schlanken Modus blendet Tab auch die
  // Karte aus; eine Mini-Leiste (Vor/Zurück/Diashow) bleibt für die nötigste Steuerung.
  if(PV.slideshow){ pvSlideshowStop(); return; }      // läuft die Diashow → Tab beendet sie (zurück zur Shell)
  PV.chrome=!PV.chrome;
  if(!PV.chrome && PV.mapView){ PV.mapView=false; }   // schlank = auch Karte weg (Owner)
  cmdPhotoViewerRender();
}
// Hilfe-Overlay (nur per ? — keine Dauer-Hilfezeile mehr).
function cmdPvHelp(){
  if($('#pv-help')){ $('#pv-help').remove(); return; }
  const rows=[
    ['← →','Bild blättern'],['Leertaste','nächstes'],['0–5','Sterne'],['X','verwerfen'],
    ['Z','Zoom Fit→100→200→400 %'],['Mausrad','Zoom am Cursor'],['F','einpassen'],
    ['I','Aufnahme-Infos'],['H','Histogramm'],['L','Lupe'],['M','Karte'],['G','KI-Tags'],
    ['W','Werkzeuge ein/aus'],['/','Foto-Suche'],['Tab','Bedienelemente aus'],['Esc','schließen'],['?','diese Hilfe'],
  ];
  const el=document.createElement('div'); el.id='pv-help'; el.className='pv-help';
  el.innerHTML=`<div class="pv-help-box"><div class="pv-help-h">⌨ Foto-Viewer</div>
    <div class="pv-help-grid">${rows.map(([k,d])=>`<kbd>${esc(k)}</kbd><span>${esc(d)}</span>`).join('')}</div>
    <div class="pv-help-f">Esc oder ? schließt</div></div>`;
  el.onclick=(ev)=>{ if(ev.target===el||ev.target.closest('.pv-help-f')) el.remove(); };
  $('#photo-viewer').appendChild(el);
}

// ── Tastatur (heilige Shortcuts, nicht umerfinden) ──
function cmdPhotoViewerKeys(ev){
  if(!PV.open) return false;
  // Sucht-Overlay offen? -> dessen Esc-Handler greift, hier nichts.
  if($('#photo-search') && $('#photo-search').classList.contains('open')) return false;
  if($('.pv-confirm')) { if(ev.key==='Escape'){
    // .pv-save-dlg braucht den finish(null)/resetFn()-Pfad (Klick auf Abbrechen), sonst bleibt
    // der Bearbeitungszustand inkonsistent stehen (Dialog weg, aber kein Reset) — identisches
    // Bubbling/Skip-Muster wie der gefixte Strg+D-Bug, hier als "Escape umgeht die Cancel-Logik".
    const cancelBtn=$('.pv-save-dlg #pv-cf-cancel'); if(cancelBtn){ cancelBtn.click(); } else { $('.pv-confirm').remove(); }
  } return true; }
  if($('#pv-help')){ if(ev.key==='Escape'||ev.key==='?'){ $('#pv-help').remove(); } return true; }   // Hilfe offen
  // Zuschneide-Modus: Pfeiltasten verschieben (Shift = Größe ändern), Enter = zuschneiden+
  // speichern, Escape = abbrechen — sonst war der Rahmen NUR per Maus-Pointerdown/-move
  // bedienbar (kein Tastatur-Pfad überhaupt, siehe pvCropStart).
  if(PV.cropActive){
    const box=$('#pv-cbox'); if(!box) return false;
    const step=ev.shiftKey?10:4;
    if(ev.key==='Escape'){ ev.preventDefault(); $('#pv-cx')?.click(); return true; }
    if(ev.key==='Enter'){ ev.preventDefault(); $('#pv-cdo')?.click(); return true; }
    if(ev.key==='ArrowLeft'){ ev.preventDefault();
      if(ev.altKey){ box.style.width=Math.max(30,box.offsetWidth-step)+'px'; } else { box.style.left=Math.max(0,box.offsetLeft-step)+'px'; } return true; }
    if(ev.key==='ArrowRight'){ ev.preventDefault();
      if(ev.altKey){ box.style.width=(box.offsetWidth+step)+'px'; } else { box.style.left=(box.offsetLeft+step)+'px'; } return true; }
    if(ev.key==='ArrowUp'){ ev.preventDefault();
      if(ev.altKey){ box.style.height=Math.max(30,box.offsetHeight-step)+'px'; } else { box.style.top=Math.max(0,box.offsetTop-step)+'px'; } return true; }
    if(ev.key==='ArrowDown'){ ev.preventDefault();
      if(ev.altKey){ box.style.height=(box.offsetHeight+step)+'px'; } else { box.style.top=(box.offsetTop+step)+'px'; } return true; }
    return true;   // sonstige Tasten im Crop-Modus schlucken (keine Bild-Navigation dahinter)
  }
  const k=ev.key, mod=ev.ctrlKey||ev.metaKey;
  if(mod) return false;   // Strg+... der App überlassen (Undo etc.)
  const P=(fn)=>{ ev.preventDefault(); fn(); return true; };
  switch(k){
    case '?': return P(()=>cmdPvHelp());
    case 'p': case 'P': return P(()=>pvSlideshowToggle());
    case ' ': return P(()=>{ if(PV.slideshow) pvSlideshowToggle(); else pvGo(+1); });   // Leertaste: Diashow pausieren, sonst weiter
    case 'ArrowRight': case 'PageDown': return P(()=>{ if(PV.slideshow) pvSlideshowStop(); pvGo(+1); });
    case 'ArrowLeft': case 'PageUp': return P(()=>{ if(PV.slideshow) pvSlideshowStop(); pvGo(-1); });
    case '+': case '=': return P(()=>{ const r=$('#photo-viewer [data-pv-stage]').getBoundingClientRect(); pvZoomAt(1.25, r.left+r.width/2, r.top+r.height/2); });
    case '-': case '_': return P(()=>{ const r=$('#photo-viewer [data-pv-stage]').getBoundingClientRect(); pvZoomAt(0.8, r.left+r.width/2, r.top+r.height/2); });
    case '0': case '1': case '2': case '3': case '4': case '5': return P(()=>cmdPvRate(+k));
    case 'x': case 'X': return P(()=>cmdPvReject());
    case 'z': case 'Z': return P(()=>pvZoomCycle());   // Fit -> 100% -> 200% -> 400% -> Fit
    case 'f': case 'F': return P(()=>pvFit());
    case 'i': case 'I': return P(()=>{ PV.showInfo=!PV.showInfo; cmdPhotoViewerRender(); });
    case 'h': case 'H': return P(()=>pvTogglePanel('hist'));
    case 'l': case 'L': return P(()=>pvTogglePanel('loupe'));
    case 'm': case 'M': return P(()=>cmdPvToggleMap());
    case 'g': case 'G': return P(()=>cmdPvVisionTag());
    case '/': return P(()=>cmdPvSearch());
    case 'w': case 'W': return P(()=>pvToggleToolbox());
    case 'Tab': return P(()=>pvToggleChrome());
    case 'Escape': return P(()=>{
      // Gestaffelt: erst das INNERSTE offene Werkzeug/Overlay schließen, erst ganz zuletzt
      // den Viewer. Reihenfolge = visuelle Verschachtelung (innen → außen).
      if(PV.slideshow){ pvSlideshowStop(); return; }                  // Diashow zuerst beenden
      if(PV.cropActive){ const ov=$('#pv-crop'); if(ov) ov.remove(); PV.cropActive=false; return; }  // Crop-Modus zuerst
      if($('#pv-toolpanel')){ pvToolPanelClose(); return; }          // KI-Tool-Panel
      if($('#pv-more')){ $('#pv-more').remove(); return; }            // „Mehr"-Menü
      if(PV.mapView){ cmdPvToggleMap(); return; }
      if(PV.showPanel){ pvTogglePanel(PV.showPanel); return; }
      if(PV.loupe){ pvToggleLoupe(); return; }
      if(PV.showInfo){ PV.showInfo=false; cmdPhotoViewerRender(); return; }
      cmdPhotoViewerClose();
    });
  }
  return false;
}
