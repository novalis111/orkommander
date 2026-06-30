// orkommander Frontend — app.js
// Begleit-Logik zum Commander (commander.js = SSOT-Oberflaeche): Tool-Registry,
// Modals (openTool/openInpaint), iterativer Bild-Workflow,
// Async-Job-Toasts. Reines Vanilla-JS, kein Build.
'use strict';

const ROOT = location.pathname.replace(/\/$/,'').replace(/\/index\.html$/,'') || '/orko';
const $ = (s,r=document)=>r.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let TOOLS=[];

// ---- Status ----
async function health(){
  try{ const h=await (await fetch(`${ROOT}/api/health`)).json();
    setDot('d-comfy', h.comfyui==='up'); setDot('d-agy', h.agy); setDot('d-prox', h.orkoprox);
  }catch(e){ setDot('d-comfy',false); setDot('d-agy',false); setDot('d-prox',false); }
}
function setDot(id,up){ const el=$('#'+id); if(el){el.classList.toggle('up',up); el.classList.toggle('down',!up);} }

// ---- Tool-Kacheln aus Registry, nach Gruppen getrennt ----
async function loadTools(){
  const data = await (await fetch(`${ROOT}/api/tools`)).json();
  // Rueckwaerts-kompatibel: altes Format war ein Array
  TOOLS = Array.isArray(data) ? data : data.tools;
  const groups = Array.isArray(data) ? [{key:'',label:'Orkos Zauber'}] : data.groups;
  const box = $('#tools'); if(!box) return;   // Commander-Modus: nur TOOLS setzen, keine Kacheln
  box.innerHTML='';
  let idx=0;
  groups.forEach(g=>{
    const inGroup = TOOLS.map((t,i)=>({t,i})).filter(x=> (x.t.group||'')===g.key || !g.key);
    if(!inGroup.length) return;
    const sec=document.createElement('div'); sec.className='toolgroup';
    sec.innerHTML=`<div class="grp-title">${esc(g.label)}</div>
      <div class="grp-grid">`+inGroup.map(({t,i})=>`
        <div class="tool ${t.ready===false?'locked':''}" data-i="${i}" style="animation:fade .5s ${(idx++)*0.05}s both">
          <div class="ic">${t.icon}</div>
          <h3>${esc(t.title)}</h3>
          <div class="st">${t.ready===false?'⏳ Modell lädt noch…':esc(t.subtitle)}</div>
        </div>`).join('')+`</div>`;
    box.appendChild(sec);
  });
  document.querySelectorAll('#tools .tool').forEach(el=>{
    const t=TOOLS[el.dataset.i];
    el.onclick=()=>{ if(t.ready===false){ toast('⏳','Noch nicht bereit', t.title+' — Modell lädt', null,null,true); return; } openTool(t); };
  });
}

// ---- Modal: Felder aus Tool-Definition ----
function openTool(t, prefill){
  if(t.kind==='browser'){ if(typeof cmdOpen==='function'){ cmdOpen(); cmdInit(); } return; }
  if(t.id==='inpaint'){ openInpaint(t); return; }
  const f = (t.fields||[]).map(fd=>fieldHtml(fd, prefill)).join('');
  const verb = t.kind==='basket' ? 'An Orko geben' : 'Magie wirken';
  $('#panel').classList.remove('wide');
  // Ziel-Pfad: WO landet das Ergebnis? Klickbar → Picker (aktueller Ordner ODER ein Favorit).
  const tgt = (t.kind==='render' && window.cmdOutTarget)
    ? `<div class="tgtpath" id="tgtpath" title="Klicken: Ziel-Ordner wählen">📁 Ergebnis → <b id="tgt-root">${esc(window.cmdOutTarget.root)}</b><span id="tgt-path">/${esc(window.cmdOutTarget.path||'')}</span> <span class="tgt-edit">▾ ändern</span></div>` : '';
  $('#panel-body').innerHTML = `
    <h2>${t.icon} ${esc(t.title)}</h2><div class="pst">${esc(t.subtitle)}</div>${tgt}
    <form id="spell" data-tool="${t.id}" data-kind="${t.kind}">${f}
      <button class="cast" type="submit">${verb}</button>
    </form>
    <div class="result" id="result"></div>`;
  $('#spell').onsubmit = cast;
  $('#scrim').classList.add('open');
  if($('#tgtpath')) $('#tgtpath').onclick = openTargetPicker;
  wireDropPaste();
  // Diktier-Mic in alle großen Freitext-Felder des Tools (Render-Prompts, Korb-Auftrag/Notizen)
  if(typeof attachVoiceToField==='function'){
    const ctx=window.cmdOutTarget||{};
    document.querySelectorAll('#panel-body textarea').forEach(ta=>attachVoiceToField(ta, ()=>ctx));
  }
}
// Ziel-Ordner-Picker für gerenderte Bilder: „aktueller Ordner" ODER ein Favorit.
// Setzt window.cmdOutTarget {root,path}; aktualisiert die angezeigte Ziel-Zeile.
function openTargetPicker(ev){
  if(ev) ev.stopPropagation();
  document.querySelector('#tgt-pop')?.remove();
  const host=$('#tgtpath'); if(!host) return;
  const cur = (typeof tab==='function' && typeof CMD!=='undefined') ? tab(CMD.active) : null;
  const favList = (typeof favs==='function') ? favs() : [];
  const opt=(root,path,label,glyph)=>`<div class="tgt-opt" data-root="${esc(root)}" data-path="${esc(path||'')}">
    <span class="tgt-opt-ic">${glyph}</span><span class="tgt-opt-nm">${esc(label)}</span>
    <span class="tgt-opt-sub">${esc(root)}${path?'/'+esc(path):''}</span></div>`;
  let html='';
  if(cur) html+=opt(cur.root, cur.path, 'Aktueller Ordner', '📂');
  if(favList.length){
    html+='<div class="tgt-sec">Favoriten</div>';
    html+=favList.map(fv=>opt(fv.root, fv.path, fv.label, '★')).join('');
  }
  if(!html) html='<div class="tgt-empty">— kein Ziel verfügbar —</div>';
  const pop=document.createElement('div'); pop.id='tgt-pop'; pop.className='tgt-pop'; pop.innerHTML=html;
  host.appendChild(pop);
  pop.querySelectorAll('.tgt-opt').forEach(o=>o.onclick=(e)=>{ e.stopPropagation();
    window.cmdOutTarget={root:o.dataset.root, path:o.dataset.path};
    const r=$('#tgt-root'), p=$('#tgt-path');
    if(r) r.textContent=o.dataset.root; if(p) p.textContent='/'+(o.dataset.path||'');
    pop.remove();
  });
  setTimeout(()=>document.addEventListener('click', ()=>pop.remove(), {once:true}), 0);
}
// ---- Inpaint mit Pinsel-Masken-Editor ----
let inpaintState=null;
function openInpaint(t){
  $('#panel').classList.add('wide');
  $('#panel-body').innerHTML=`
    <h2>${t.icon} ${esc(t.title)}</h2>
    <div class="pst">Bild laden, Stelle übermalen, Prompt → nur dort wird neu gerendert</div>
    <div class="dz" id="ip-dz">
      <input type="file" id="ip-file" accept="image/*" hidden>
      <div class="dz-icon">⬆</div>
      <div class="dz-text">Bild hierher ziehen<br><span>oder klicken · einfügen (Strg+V)</span></div>
    </div>
    <div id="ip-editor" style="display:none">
      <div class="ip-tools">
        <label>Pinsel <input type="range" id="ip-brush" min="8" max="160" value="60"></label>
        <label>Stärke <input type="range" id="ip-strength" min="0.5" max="1" step="0.05" value="0.95"><span id="ip-sv">0.95</span></label>
        <button class="mini" id="ip-clear">Maske löschen</button>
      </div>
      <div class="ip-tip">💡 Für ein NEUES Objekt: großzügig maskieren (nicht nur das kleine Loch) + Stärke hoch. Kleine Masken → FLUX passt nur die Ränder an.</div>
      <div class="ip-stage" id="ip-stage">
        <canvas id="ip-img"></canvas><canvas id="ip-mask"></canvas>
      </div>
      <div class="field"><label>Was soll dort hin?</label>
        <textarea id="ip-prompt" placeholder="z.B. a tiny wizard"></textarea></div>
      <button class="cast" id="ip-cast">Magie wirken</button>
      <div class="result" id="result"></div>
    </div>`;
  $('#scrim').classList.add('open');
  const dz=$('#ip-dz'), file=$('#ip-file');
  dz.onclick=()=>file.click();
  dz.addEventListener('dragover',e=>{e.preventDefault();dz.classList.add('drag');});
  dz.addEventListener('dragleave',()=>dz.classList.remove('drag'));
  dz.addEventListener('drop',e=>{e.preventDefault();dz.classList.remove('drag'); if(e.dataTransfer.files[0]) ipLoad(e.dataTransfer.files[0]);});
  file.onchange=()=>{ if(file.files[0]) ipLoad(file.files[0]); };
}
function ipLoad(fileObj){
  const img=new Image();
  img.onload=()=>{
    $('#ip-dz').style.display='none'; $('#ip-editor').style.display='block';
    // auf max 720px Breite skalieren fuers Editieren
    const maxW=720, scale=Math.min(1, maxW/img.naturalWidth);
    const w=Math.round(img.naturalWidth*scale), h=Math.round(img.naturalHeight*scale);
    const ic=$('#ip-img'), mc=$('#ip-mask');
    [ic,mc].forEach(c=>{c.width=w; c.height=h; c.style.width=w+'px'; c.style.height=h+'px';});
    ic.getContext('2d').drawImage(img,0,0,w,h);
    inpaintState={file:fileObj, img, w, h, scale, painting:false, mask:mc};
    wireBrush();
  };
  img.src=URL.createObjectURL(fileObj);
}
function wireBrush(){
  const mc=$('#ip-mask'), ctx=mc.getContext('2d');
  ctx.strokeStyle='rgba(255,80,80,0.85)'; ctx.lineCap='round'; ctx.lineJoin='round';
  const pos=e=>{const r=mc.getBoundingClientRect(); const t=e.touches?e.touches[0]:e; return {x:t.clientX-r.left, y:t.clientY-r.top};};
  let last=null;
  const start=e=>{e.preventDefault(); inpaintState.painting=true; last=pos(e);};
  const move=e=>{ if(!inpaintState.painting) return; e.preventDefault();
    const p=pos(e); ctx.lineWidth=+$('#ip-brush').value;
    ctx.beginPath(); ctx.moveTo(last.x,last.y); ctx.lineTo(p.x,p.y); ctx.stroke(); last=p; };
  const end=()=>{ inpaintState.painting=false; };
  mc.addEventListener('pointerdown',start); mc.addEventListener('pointermove',move);
  window.addEventListener('pointerup',end);
  $('#ip-clear').onclick=()=>ctx.clearRect(0,0,mc.width,mc.height);
  const sv=$('#ip-strength'); if(sv) sv.oninput=()=>{ $('#ip-sv').textContent=sv.value; };
  $('#ip-cast').onclick=ipCast;
}
async function ipCast(){
  const st=inpaintState; const btn=$('#ip-cast'); const res=$('#result');
  if(!st || !st.file){ res.innerHTML='<div class="errbox">Erst ein Bild laden (klicken / ziehen / Strg+V).</div>'; return; }
  const prompt=$('#ip-prompt').value.trim();
  if(!prompt){ res.innerHTML='<div class="errbox">Bitte beschreiben, was rein soll.</div>'; return; }
  // Maske auf Originalgroesse rendern: weiss = Bereich, schwarz = Rest
  const src=st.mask.getContext('2d').getImageData(0,0,st.w,st.h);
  // Pruefen ob ueberhaupt gemalt wurde
  let painted=false; for(let i=3;i<src.data.length;i+=4){ if(src.data[i]>10){painted=true;break;} }
  if(!painted){ res.innerHTML='<div class="errbox">Bitte erst die Stelle übermalen, die ersetzt werden soll.</div>'; return; }
  const full=document.createElement('canvas'); full.width=st.img.naturalWidth; full.height=st.img.naturalHeight;
  const fx=full.getContext('2d'); fx.fillStyle='#000'; fx.fillRect(0,0,full.width,full.height);
  const tmp=document.createElement('canvas'); tmp.width=st.w; tmp.height=st.h;
  const td=tmp.getContext('2d'); const out=td.createImageData(st.w,st.h);
  for(let i=0;i<src.data.length;i+=4){ const a=src.data[i+3]; const v=a>10?255:0;
    out.data[i]=out.data[i+1]=out.data[i+2]=v; out.data[i+3]=255; }
  td.putImageData(out,0,0);
  fx.imageSmoothingEnabled=false; fx.drawImage(tmp,0,0,full.width,full.height);
  const maskBlob=await new Promise(r=>full.toBlob(r,'image/png'));
  btn.disabled=true;
  const fd=new FormData();
  fd.append('tool','inpaint'); fd.append('prompt',prompt);
  fd.append('strength', ($('#ip-strength')&&$('#ip-strength').value)||'0.95');
  if(window.cmdOutTarget){ fd.append('out_root',window.cmdOutTarget.root); fd.append('out_path',window.cmdOutTarget.path); window.cmdOutTarget=null; }
  fd.append('image', st.file, st.file.name||'bild.png');
  fd.append('mask', maskBlob, 'mask.png');
  try{
    const start=await (await fetch(`${ROOT}/api/render`,{method:'POST',body:fd})).json();
    if(!start.job_id) throw new Error(JSON.stringify(start));
    closeModal(); addDockJob(start.job_id,'🩹',prompt.slice(0,40)); trackJob(start.job_id,'inpaint',null);
  }catch(e){ res.innerHTML=`<div class="errbox">${esc(e)}</div>`; }
  btn.disabled=false;
}

function fieldHtml(fd, prefill){
  const pv = prefill && prefill[fd.name]!=null ? prefill[fd.name] : null;
  if(fd.type==='textarea') return field(fd,`<textarea name="${fd.name}" placeholder="${esc(fd.placeholder||'')}">${pv!=null?esc(pv):''}</textarea>`);
  if(fd.type==='file') return field(fd, dropzoneHtml(fd.name, false));
  if(fd.type==='multifile') return field(fd, dropzoneHtml(fd.name, true));
  if(fd.type==='select') return field(fd,`<select name="${fd.name}">${(fd.options||[]).map(o=>`<option value="${esc(o)}">${esc(o)}</option>`).join('')}</select>`);
  if(fd.type==='range'){ const d=pv??fd.default??0.5;
    return field(fd,`<span class="rangeval" id="rv-${fd.name}">${d}</span><input type="range" name="${fd.name}" min="${fd.min}" max="${fd.max}" step="${fd.step}" value="${d}" oninput="document.getElementById('rv-${fd.name}').textContent=this.value">`);}
  if(fd.type==='number') return field(fd,`<input type="number" name="${fd.name}" value="${pv??fd.default??1}">`);
  return field(fd,`<input type="text" name="${fd.name}" value="${pv!=null?esc(pv):''}" placeholder="${esc(fd.placeholder||'')}">`);
}
function field(fd,inner){ return `<div class="field"><label>${esc(fd.label||fd.name)}</label>${inner}</div>`; }

// Schoene Dropzone statt nacktem <input type=file>
function dropzoneHtml(name, multi){
  return `<div class="dz" data-for="${name}">
    <input type="file" name="${name}" ${multi?'multiple':'accept="image/*"'} hidden>
    <div class="dz-icon">⬆</div>
    <div class="dz-text">Datei${multi?'en':''} hierher ziehen<br><span>oder klicken · einfügen (Strg+V)</span></div>
    <div class="dz-files"></div>
  </div>`;
}

// ---- Auftrag absenden ----
async function cast(e){
  e.preventDefault();
  const form=e.target, tool=form.dataset.tool, kind=form.dataset.kind;
  const btn=$('.cast',form); btn.disabled=true; const res=$('#result');
  const fd=new FormData(form); fd.append('tool',tool);
  // In-Place-Edit aus dem Commander: Ergebnis neben die Quelldatei
  if(window.cmdOutTarget){ fd.append('out_root',window.cmdOutTarget.root); fd.append('out_path',window.cmdOutTarget.path); window.cmdOutTarget=null; }
  // Ordner-Tool (kein Upload): Ordner-Pfad als {input} mitgeben
  if(window.cmdDirInput){ fd.append('src_root',window.cmdDirInput.root); fd.append('src_path',window.cmdDirInput.path); window.cmdDirInput=null; }

  if(kind==='basket'){
    res.innerHTML=`<div class="casting"><div class="ring"></div>Paket wird gepackt…</div>`;
    try{ const r=await (await fetch(`${ROOT}/api/basket`,{method:'POST',body:fd})).json();
      res.innerHTML=`<div class="okbox">Korb an Orko übergeben ✓<br>${r.files} Datei(en)`+
        (r.has_instruction?` · Auftrag notiert`:``)+`<br><small>${esc(r.package)}</small></div>`;
      form.reset(); loadBaskets();
    }catch(err){ res.innerHTML=`<div class="errbox">${esc(err)}</div>`; }
    btn.disabled=false; return;
  }

  // render — async: Modal schliesst sofort, Job(s) wandern ins Job-Dock.
  // Mehrere Bilder im image-Feld -> EIN Job pro Bild (GPU-schonend, seriell).
  const toolDef = TOOLS.find(t=>t.id===tool) || {};
  const baseLabel = (fd.get('prompt')||toolDef.title||'Bild').toString().slice(0,40);
  const imgInput = form.querySelector('input[type=file]');
  const images = imgInput ? [...imgInput.files] : [];
  try{
    if(images.length > 1){
      // Batch: pro Bild eigene FormData (nur dieses eine Bild)
      closeModal();
      for(let i=0;i<images.length;i++){
        const one=new FormData(form); one.set('tool',tool);
        const dt=new DataTransfer(); dt.items.add(images[i]); one.set(imgInput.name, dt.files[0]);
        const start=await (await fetch(`${ROOT}/api/render`,{method:'POST',body:one})).json();
        if(start.job_id){ addDockJob(start.job_id, toolDef.icon||'✨', `${baseLabel} (${i+1}/${images.length})`); trackJob(start.job_id, tool, null); }
      }
      btn.disabled=false; return;
    }
    const start=await (await fetch(`${ROOT}/api/render`,{method:'POST',body:fd})).json();
    if(!start.job_id) throw new Error(JSON.stringify(start));
    btn.disabled=false;
    closeModal();
    addDockJob(start.job_id, toolDef.icon||'✨', baseLabel);
    trackJob(start.job_id, tool, null);
  }catch(err){ res.innerHTML=`<div class="errbox">${esc(err)}</div>`; btn.disabled=false; }
}

// ---- Job-Tracking (global, non-blocking) ----
const tracked = {};
function trackJob(id, tool, resEl, hooks){          // hooks (optional): {done,err} für Inline-Gen
  tracked[id] = {tool, resEl, hooks};
  const iv=setInterval(async()=>{
    let j; try{ j=await (await fetch(`${ROOT}/api/job/${id}`)).json(); }catch(e){ return; }
    if(j.status==='done'){ clearInterval(iv); onJobDone(id, j);
    } else if(j.status==='error'){ clearInterval(iv); onJobError(id, j); }
  },2500);
}
function onJobDone(id, j){
  const t=tracked[id]; const imgs=j.result||[];
  if(t && t.hooks && t.hooks.done){ try{ t.hooks.done(j); }catch(e){} }
  if(t && t.resEl && document.body.contains(t.resEl)){
    t.resEl.innerHTML=`<div class="gallery">`+imgs.map(u=>
      `<a onclick="openLightboxUrl('${u}')"><img src="${u}" loading="lazy"></a>`).join('')+`</div>`;
  }
  dockDone(id, imgs);
  if(j.seed){ window.lastSeed=j.seed; }
  const sub = j.seed ? `Seed ${j.seed} · klick zum Ansehen` : 'klick zum Ansehen';
  toast('✨','Bild fertig', sub, imgs[0], ()=>openLightboxUrl(imgs[0]), false);
  delete tracked[id];
}
function onJobError(id, j){
  const t=tracked[id];
  if(t && t.hooks && t.hooks.err){ try{ t.hooks.err(j); }catch(e){} }
  if(t && t.resEl && document.body.contains(t.resEl))
    t.resEl.innerHTML=`<div class="errbox">Orkos Zauber misslang:\n${esc(j.error)}</div>`;
  dockError(id, j.error);
  toast('⚠️','Fehlgeschlagen', (j.error||'').slice(0,80), null, null, true);
  delete tracked[id];
}

// ---- Job-Dock (persistente Fortschritts-/Quick-Access-Leiste) ----
function dock(){ let d=$('#jobdock'); if(!d){ d=document.createElement('div'); d.id='jobdock'; d.className='jobdock'; document.body.appendChild(d);} return d; }
function addDockJob(id, icon, label){
  const card=document.createElement('div'); card.className='jd-card running'; card.id='jd-'+id;
  card.innerHTML=`<div class="jd-spin"></div>
    <div class="jd-info"><div class="jd-t">${icon} ${esc(label)}</div><div class="jd-s">läuft…</div></div>`;
  dock().prepend(card);
  updateDockVisibility();
}
function dockDone(id, imgs){
  const card=$('#jd-'+id); if(!card) return;
  card.className='jd-card done';
  const thumb = imgs[0] ? `<img class="jd-thumb" src="${imgs[0]}">` : '✓';
  card.innerHTML=`${thumb}<div class="jd-info"><div class="jd-t">✓ fertig</div>
    <div class="jd-s">${imgs.length} Bild(er) · ansehen</div></div>
    <button class="jd-x" title="schließen">×</button>`;
  card.onclick=e=>{ if(e.target.classList.contains('jd-x')){ card.remove(); updateDockVisibility(); return; }
    if(imgs[0]) openLightboxUrl(imgs[0]); };
}
function dockError(id, err){
  const card=$('#jd-'+id); if(!card) return;
  card.className='jd-card err';
  card.innerHTML=`<span class="jd-ic">⚠️</span><div class="jd-info"><div class="jd-t">Fehler</div>
    <div class="jd-s">${esc((err||'').slice(0,50))}</div></div><button class="jd-x">×</button>`;
  card.onclick=e=>{ card.remove(); updateDockVisibility(); };
}
function updateDockVisibility(){ const d=$('#jobdock'); if(d) d.style.display = d.children.length ? 'flex':'none'; }

// ---- Queue-Ansicht (jederzeit aufrufbar: laeuft/wartet/fertig + Laufzeit) ----
let queueTimer=null;
function openQueue(){
  $('#panel').classList.add('wide');
  $('#panel-body').innerHTML=`<h2>⚙ Render-Aufträge</h2>
    <div class="pst">Deine Bild-Aufträge — laufend, wartend, fertig.</div>
    <div class="qlist" id="qlist">lädt…</div>`;
  $('#scrim').classList.add('open');
  refreshQueue();
  clearInterval(queueTimer); queueTimer=setInterval(()=>{ if($('#scrim').classList.contains('open')&&$('#qlist')) refreshQueue(); else clearInterval(queueTimer); },2000);
}
async function refreshQueue(){
  let jobs; try{ jobs=await (await fetch(`${ROOT}/api/jobs`)).json(); }catch(e){ return; }
  const box=$('#qlist'); if(!box) return;
  if(!jobs.length){ box.innerHTML='<div class="fsempty">Noch keine Renders.</div>'; return; }
  const now=Date.now()/1000;
  box.innerHTML=jobs.map(j=>{
    const st=j.status;
    let badge, info='';
    if(st==='running'){ badge='<span class="qb run">▶ läuft</span>';
      info=j.started?`${Math.round(now-j.started)}s`:''; }
    else if(st==='queued'){ badge='<span class="qb wait">⏳ wartet</span>'; }
    else if(st==='done'){ badge='<span class="qb ok">✓ fertig</span>';
      info=(j.started&&j.finished)?`${Math.round(j.finished-j.started)}s`:''; }
    else { badge='<span class="qb err">✕ Fehler</span>'; info=(j.error||'').slice(0,40); }
    const thumb=(st==='done'&&j.result&&j.result[0])?`<img class="q-thumb" src="${j.result[0]}" onclick="openLightboxUrl('${j.result[0]}')">`:`<span class="q-ic">${j.icon||'✨'}</span>`;
    const goFolder=(j.out_root)?`<button class="q-go" data-go="${esc(j.out_root)}|${esc(j.out_path||'')}" title="Ordner im Commander öffnen">📂 Ordner</button>`:'';
    return `<div class="qrow ${st}">${thumb}
      <div class="q-info"><div class="q-label">${esc(j.label||'Bild')}</div>
      <div class="q-meta">${badge} <small>${esc(info)}</small></div></div>${goFolder}</div>`;
  }).join('');
  // „📂 Ordner" → Commander im Ziel-Ordner öffnen (aktiver Pane), Queue schließen
  box.querySelectorAll('.q-go[data-go]').forEach(b=>b.onclick=()=>{
    const [root, path]=b.dataset.go.split('|');
    closeModal();
    if(typeof cmdGoTo==='function'){ cmdGoTo(root, path); }
    else if(typeof cmdOpen==='function'){ cmdOpen(); cmdInit();
      const t=tab(CMD.active); t.root=root; t.path=path; cmdLoad(CMD.active); }
  });
}

// Job-Dock beim Laden aus dem Server rekonstruieren (ueberlebt Reload)
async function restoreJobs(){
  let jobs; try{ jobs=await (await fetch(`${ROOT}/api/jobs`)).json(); }catch(e){ return; }
  jobs.slice().reverse().forEach(j=>{           // aelteste zuerst einfuegen -> neueste oben
    if($('#jd-'+j.id)) return;
    addDockJob(j.id, j.icon||'✨', j.label||'Bild');
    if(j.status==='done') dockDone(j.id, j.result||[]);
    else if(j.status==='error') dockError(j.id, j.error);
    else { trackJob(j.id, j.tool, null); }      // laufende wieder pollen
  });
}

// ---- Toasts ----
function toast(icon,title,sub,img,onclick,isErr){
  let box=$('#toasts'); if(!box){box=document.createElement('div');box.id='toasts';box.className='toasts';document.body.appendChild(box);}
  const el=document.createElement('div'); el.className='toast'+(isErr?' err':'');
  el.innerHTML=(img?`<img src="${img}">`:`<span class="ti">${icon}</span>`)+
    `<div class="tt">${esc(title)}<small>${esc(sub)}</small></div>`;
  el.onclick=()=>{ if(onclick)onclick(); el.remove(); };
  box.appendChild(el);
  if(!isErr) setTimeout(()=>el.remove(), 12000);
  return el;   // Referenz für gezieltes Schließen (z.B. Progress-Toast nach Abschluss)
}

function fmtSize(b){
  if(b==null) return '';
  if(b<1024) return b+' B';
  const u=['KB','MB','GB','TB']; let i=-1, v=b;
  do { v/=1024; i++; } while(v>=1024 && i<u.length-1);
  return (v>=100?v.toFixed(0):v.toFixed(1))+' '+u[i];   // 1.5 MB · 234 KB · 12.0 GB — bündig
}

// ---- Bild-Ansicht: delegiert an den photo-Viewer (commander.js, SSOT). ----
// Die alte Lightbox wurde entfernt (W1 HARD CUT). Diese Brücke hält die Tool-Ergebnis-
// Einsprungpunkte (Gallery/Toast/Job-Dock/Queue) am neuen Vollbild-Viewer.
function _pvOpenFromUrl(url){
  if (typeof cmdPhotoViewerOpen !== 'function') { window.open(url, '_blank'); return; }
  try {
    const u = new URL(url, location.origin);
    // fs/raw?root=X&path=Y  -> direkt root/rel
    const m = u.pathname.match(/\/api\/fs\/raw$/);
    if (m && u.searchParams.get('root')) {
      cmdPhotoViewerOpen(u.searchParams.get('root'), u.searchParams.get('path') || '');
      return;
    }
    // .../files/<rel>  -> OUT_DIR liegt unter orko_data/.orko_web
    const f = u.pathname.match(/\/files\/(.+)$/);
    if (f) {
      cmdPhotoViewerOpen('orko_data', '.orko_web/' + decodeURIComponent(f[1]));
      return;
    }
  } catch (e) { /* fällt unten durch */ }
  window.open(url, '_blank');   // unbekanntes Format: neuer Tab als Fallback
}
function openLightboxUrl(url){ _pvOpenFromUrl(url); }
// list = optionale Bildliste [{root,rel}] desselben Ordners
function openLightbox(root, rel, list){
  if (typeof cmdPhotoViewerOpen === 'function') cmdPhotoViewerOpen(root, rel, list);
  else _pvOpenFromUrl(`${ROOT}/api/fs/raw?root=${root}&path=${encodeURIComponent(rel)}`);
}

// ---- Quick-Links ----
function renderQuickLinks(){
  const links=[
    {t:'🗂️ Commander', fn:()=>{ if(typeof cmdOpen==='function'){ cmdOpen(); cmdInit(); } }},
    {t:'🖼️ Letzte Bilder', fn:()=>cmdGoToFolder('nextcloud','outbox/flux_renders')},
    {t:'⚙ Queue', fn:()=>openQueue()},
  ];
  const box=$('#quicklinks'); box.innerHTML='';
  links.forEach(l=>{ const b=document.createElement('button'); b.className='ql'; b.textContent=l.t; b.onclick=l.fn; box.appendChild(b); });
}

// ---- Koerbe-Rueckkanal ----
async function loadBaskets(){
  let d; try{ d=await (await fetch(`${ROOT}/api/baskets`)).json(); }catch(e){ return; }
  if(!d.baskets || !d.baskets.length){ $('#baskets-wrap').style.display='none'; return; }
  $('#baskets-wrap').style.display='block';
  $('#baskets').innerHTML = d.baskets.map(b=>`
    <div class="basket ${b.status}" data-rel="${esc(b.rel)}">
      <div class="bk-st">${b.status==='beantwortet'?'✓ beantwortet':'⏳ offen'}</div>
      <div class="bk-t">${esc(b.title)}</div>
      <div class="bk-n">${b.files} Datei(en)</div>
    </div>`).join('');
  document.querySelectorAll('#baskets .basket').forEach(el=>
    el.onclick=()=>cmdGoToFolder('nextcloud','inbox/'+el.dataset.rel));
}

// ---- Dropzone: Klick + Drag&Drop + Clipboard-Paste ----
function wireDropPaste(){
  document.querySelectorAll('#panel-body .dz').forEach(zone=>{
    const inp = zone.querySelector('input[type=file]');
    zone.onclick = ()=> inp.click();
    inp.onchange = ()=> showFiles(zone, inp.files);
    zone.addEventListener('dragover',e=>{e.preventDefault();zone.classList.add('drag');});
    zone.addEventListener('dragleave',()=>zone.classList.remove('drag'));
    zone.addEventListener('drop',e=>{e.preventDefault();zone.classList.remove('drag');
      inp.files=e.dataTransfer.files; showFiles(zone, inp.files);});
  });
}

// ---- GLOBALER Clipboard-Paste (Strg+V geht IMMER, kein Reinklick noetig) ----
// 1) offene Dropzone -> Bild dort einfuegen.  2) sonst -> img2img direkt oeffnen.
function clipboardImages(e){
  const items = e.clipboardData ? [...e.clipboardData.items] : [];
  const files = items.filter(i=>i.type && i.type.startsWith('image/'))
                     .map(i=>i.getAsFile()).filter(Boolean);
  return files;
}
function filesToInput(inp, files, zone){
  const dt=new DataTransfer(); files.forEach(f=>dt.items.add(f)); inp.files=dt.files;
  if(zone) showFiles(zone, inp.files, '📋 ');
}
document.addEventListener('paste', e=>{
  // HÖCHSTE PRIORITÄT: Upload-Modal offen → Bilder/Dateien dorthin (auch aus Notizfeld-Fokus),
  // NICHT img2img öffnen. Text-Paste im Notizfeld bleibt unberührt (clipboardImages leer).
  if(document.getElementById('up-modal') && typeof uploadPasteFiles==='function'){
    const imgs=clipboardImages(e);
    if(imgs.length){ e.preventDefault(); uploadPasteFiles(imgs); return; }
    return;   // kein Bild → Text-Paste normal (z.B. ins Notizfeld) durchlassen
  }
  // in echten Textfeldern normal pasten lassen
  const t=e.target;
  if(t && (t.tagName==='TEXTAREA' || (t.tagName==='INPUT' && t.type==='text'))){
    if(!clipboardImages(e).length) return;  // Text-Paste -> durchlassen
  }
  const files = clipboardImages(e);
  if(!files.length) return;
  e.preventDefault();
  // a0) Inpaint-Editor offen -> Bild direkt auf den Canvas
  if($('#scrim').classList.contains('open') && ($('#ip-dz') || $('#ip-editor'))){
    ipLoad(files[0]);
    toast('📋','Eingefügt','Stelle übermalen, dann Magie wirken', null, null, false);
    return;
  }
  // a) Dropzone im offenen Modal?
  const zone = $('#scrim.open .dz') || $('#panel-body .dz');
  if(zone && $('#scrim').classList.contains('open')){
    filesToInput(zone.querySelector('input[type=file]'), files, zone);
    toast('📋','Eingefügt', files[0].name||'Bild', null, null, false);
    return;
  }
  // b) nichts offen -> img2img direkt mit dem Bild starten
  const t2i = TOOLS.find(x=>x.id==='flux_img2img');
  if(t2i){
    openTool(t2i);
    const inp=$('#panel-body input[type=file]');
    const zone2=$('#panel-body .dz');
    if(inp){ filesToInput(inp, files, zone2); }
    toast('📋','Bild eingefügt','img2img bereit — Prompt eingeben', null, null, false);
  }
});
function showFiles(zone, files, pre){
  const box=zone.querySelector('.dz-files'); if(!box) return;
  if(!files || !files.length){ box.innerHTML=''; zone.classList.remove('has'); return; }
  zone.classList.add('has');
  box.innerHTML=[...files].map(f=>{
    if(f.type && f.type.startsWith('image/')){
      const url=URL.createObjectURL(f);
      return `<span class="dz-thumb" title="${esc(f.name)}"><img src="${url}"><em>${esc(f.name)}</em></span>`;
    }
    return `<span class="dz-file">${pre||'📎 '}${esc(f.name)}</span>`;
  }).join('');
}

// ---- Modal schliessen ----
function closeModal(){ $('#scrim').classList.remove('open'); $('#panel').classList.remove('wide'); }
$('#close').onclick=closeModal;
$('#scrim').onclick=e=>{ if(e.target.id==='scrim') closeModal(); };
// Escape: NUR wenn das Tool-Modal (#scrim) offen → schließen + Event STOPPEN (sonst läuft
// cmdKeys nach und schließt den ganzen Commander). Der Foto-Viewer hat eine eigene Esc-Kette.
document.addEventListener('keydown',e=>{
  if(e.key!=='Escape') return;
  if($('#scrim')&&$('#scrim').classList.contains('open')){ e.stopImmediatePropagation(); closeModal(); }
}, true);   // capture-phase: läuft VOR cmdKeys, kann es bei Modal-offen stoppen

// ---- Init ----
// Commander ist SSOT-Oberflaeche. app.js liefert nur noch: TOOLS-Registry (fuers
// Kontextmenue), Modals (openTool/openInpaint), Job-Queue. Bild-Ansicht = photo-Viewer (commander.js).
// Hub-Kachel-Reste (hero/quicklinks/tools-grid) nur ausfuehren wenn DOM vorhanden.
const hero=$('#hero');
if(hero){ hero.src=`${ROOT}/static/img/orko_avatar.png`;
  hero.onerror=()=>{ hero.onerror=null; hero.src=`${ROOT}/static/img/orko_hero.png`; }; }
if($('#quicklinks')) renderQuickLinks();
loadTools();                                   // TOOLS IMMER laden (Commander braucht sie)
setInterval(loadTools,30000);                  // gated Tools schalten frei wenn Modell da
