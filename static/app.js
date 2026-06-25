// orkommander Frontend — app.js
// Hub-Logik: Tool-Registry rendern, Modals, Datei-Browser, Lightbox-Viewer,
// iterativer Bild-Workflow, Async-Job-Toasts. Reines Vanilla-JS, kein Build.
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
  if(t.kind==='browser'){ openBrowser(); return; }
  if(t.id==='inpaint'){ openInpaint(t); return; }
  const f = (t.fields||[]).map(fd=>fieldHtml(fd, prefill)).join('');
  const verb = t.kind==='basket' ? 'An Orko geben' : 'Magie wirken';
  $('#panel').classList.remove('wide');
  // Ziel-Pfad anzeigen: WO landet das Ergebnis? (cmdOutTarget = aktiver Commander-Ordner)
  const tgt = (t.kind==='render' && window.cmdOutTarget)
    ? `<div class="tgtpath">📁 Ergebnis → <b>${esc(window.cmdOutTarget.root)}</b>/${esc(window.cmdOutTarget.path||'')}</div>` : '';
  $('#panel-body').innerHTML = `
    <h2>${t.icon} ${esc(t.title)}</h2><div class="pst">${esc(t.subtitle)}</div>${tgt}
    <form id="spell" data-tool="${t.id}" data-kind="${t.kind}">${f}
      <button class="cast" type="submit">${verb}</button>
    </form>
    <div class="result" id="result"></div>`;
  $('#spell').onsubmit = cast;
  $('#scrim').classList.add('open');
  wireDropPaste();
  // Diktier-Mic in alle großen Freitext-Felder des Tools (Render-Prompts, Korb-Auftrag/Notizen)
  if(typeof attachVoiceToField==='function'){
    const ctx=window.cmdOutTarget||{};
    document.querySelectorAll('#panel-body textarea').forEach(ta=>attachVoiceToField(ta, ()=>ctx));
  }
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

// ---- Datei-Browser ----
let fsState={root:'nextcloud',path:'inbox'};
function openBrowser(){
  $('#panel').classList.add('wide');
  $('#panel-body').innerHTML=`
    <h2>🗂️ Dateien</h2><div class="pst">Nextcloud-Ordner (Inbox &amp; Outbox)</div>
    <div class="fsbar">
      <div class="seg">
        <button id="r-inbox" class="segb">📥 Inbox</button>
        <button id="r-outbox" class="segb">📤 Outbox</button>
      </div>
      <label class="upbtn">⬆ Hochladen<input type="file" id="fsup" multiple hidden></label>
    </div>
    <div class="crumb" id="crumb"></div>
    <div class="fslist" id="fslist"></div>
    <div class="fsview" id="fsview"></div>`;
  $('#r-inbox').onclick=()=>{fsState={root:'nextcloud',path:'inbox'};fsLoad();};
  $('#r-outbox').onclick=()=>{fsState={root:'nextcloud',path:'outbox'};fsLoad();};
  $('#fsup').onchange=fsUpload;
  $('#scrim').classList.add('open');
  fsLoad();
}
async function fsLoad(){
  document.querySelectorAll('.segb').forEach(b=>b.classList.remove('on'));
  const rb=$('#r-'+fsState.root); if(rb) rb.classList.add('on');
  $('#fsview').innerHTML='';
  let d; try{ d=await (await fetch(`${ROOT}/api/fs/list?root=${fsState.root}&path=${encodeURIComponent(fsState.path)}`)).json(); }
  catch(e){ $('#fslist').innerHTML=`<div class="errbox">${esc(e)}</div>`; return; }
  const parts=fsState.path?fsState.path.split('/'):[];
  let acc='', crumb=`<a onclick="fsGo('')">${fsState.root}</a>`;
  parts.forEach(p=>{acc=acc?acc+'/'+p:p; crumb+=` / <a onclick="fsGo('${esc(acc)}')">${esc(p)}</a>`;});
  $('#crumb').innerHTML=crumb;
  const imgs = d.entries.filter(e=>e.kind==='image');
  const useGrid = imgs.length>=4 && imgs.length===d.entries.filter(e=>!e.dir).length;
  const up = fsState.path? `<div class="fsrow" onclick="fsGo('${esc(d.parent)}')"><span class="fi">↩</span> ..</div>`:'';
  if(useGrid){
    $('#fslist').innerHTML = up + `<div class="fsgrid">`+d.entries.map(e=>fsCard(e)).join('')+`</div>`;
  } else {
    $('#fslist').innerHTML = up + (d.entries.length? d.entries.map(e=>fsRow(e)).join(''):'<div class="fsempty">— leer —</div>');
  }
  document.querySelectorAll('[data-rel]').forEach(row=>row.onclick=(ev)=>{
    if(ev.target.closest('.fsact')) return;
    if(row.dataset.dir==='true') fsGo(row.dataset.rel);
    else fsOpen(row.dataset.rel,row.dataset.kind);
  });
}
function fsRow(e){
  const thumb = e.kind==='image'
    ? `<img class="thumb" src="${ROOT}/api/fs/raw?root=${fsState.root}&path=${encodeURIComponent(e.rel)}" loading="lazy">`
    : `<span class="fi">${e.dir?'📁':e.kind==='text'?'📄':'📦'}</span>`;
  const sz = e.dir?'':` <small>${fmtSize(e.size)}</small>`;
  return `<div class="fsrow" data-rel="${esc(e.rel)}" data-dir="${e.dir}" data-kind="${e.kind}">
    ${thumb}<span class="fn">${esc(e.name)}</span>${sz}
    <span class="fsact">
      ${e.dir?'':`<a title="Download" href="${ROOT}/api/fs/raw?root=${fsState.root}&path=${encodeURIComponent(e.rel)}&download=1">⬇</a>`}
      <a title="Löschen" onclick="fsDel('${esc(e.rel).replace(/'/g,"\\'")}')">🗑</a>
    </span></div>`;
}
function fsCard(e){
  if(e.dir) return `<div class="fscard" data-rel="${esc(e.rel)}" data-dir="true" data-kind="dir">
    <div style="height:90px;display:flex;align-items:center;justify-content:center;font-size:34px">📁</div>
    <div class="cap">${esc(e.name)}</div></div>`;
  return `<div class="fscard" data-rel="${esc(e.rel)}" data-dir="false" data-kind="${e.kind}">
    <img src="${ROOT}/api/fs/raw?root=${fsState.root}&path=${encodeURIComponent(e.rel)}" loading="lazy">
    <div class="cap">${esc(e.name)}</div></div>`;
}
function fsGo(p){ fsState.path=p; fsLoad(); }
async function fsOpen(rel,kind){
  if(kind==='image'){ openLightbox(fsState.root, rel); return; }
  const view=$('#fsview');
  if(kind==='text'){
    let d; try{ d=await (await fetch(`${ROOT}/api/fs/text?root=${fsState.root}&path=${encodeURIComponent(rel)}`)).json(); }
    catch(e){ view.innerHTML=`<div class="errbox">${esc(e)}</div>`; return; }
    view.innerHTML=`<div class="vhdr"><b>${esc(rel.split('/').pop())}</b>
      <span><button class="mini" onclick="fsSave('${esc(rel).replace(/'/g,"\\'")}')">💾 Speichern</button>
      <a href="${ROOT}/api/fs/raw?root=${fsState.root}&path=${encodeURIComponent(rel)}&download=1">⬇</a></span></div>
      <textarea class="vedit" id="vedit"></textarea><div id="vmsg" class="vmsg"></div>`;
    $('#vedit').value=d.content;
  } else {
    view.innerHTML=`<div class="vhdr"><b>${esc(rel.split('/').pop())}</b>
      <a href="${ROOT}/api/fs/raw?root=${fsState.root}&path=${encodeURIComponent(rel)}&download=1">⬇ Download</a></div>
      <div class="okbox">Binärdatei — nur Download.</div>`;
  }
}
async function fsSave(rel){
  const fd=new FormData(); fd.append('root',fsState.root); fd.append('path',rel); fd.append('content',$('#vedit').value);
  try{ await fetch(`${ROOT}/api/fs/save`,{method:'POST',body:fd}); $('#vmsg').innerHTML='<span class="ok">gespeichert ✓</span>'; }
  catch(e){ $('#vmsg').innerHTML=`<span class="err">${esc(e)}</span>`; }
}
async function fsDel(rel){
  if(!confirm('Wirklich löschen?\n'+rel)) return;
  const fd=new FormData(); fd.append('root',fsState.root); fd.append('path',rel);
  await fetch(`${ROOT}/api/fs/delete`,{method:'POST',body:fd}); fsLoad();
}
async function fsUpload(e){
  const fd=new FormData(); fd.append('root',fsState.root); fd.append('path',fsState.path);
  for(const f of e.target.files) fd.append('files',f);
  await fetch(`${ROOT}/api/fs/upload`,{method:'POST',body:fd}); fsLoad();
}
function fmtSize(b){
  if(b==null) return '';
  if(b<1024) return b+' B';
  const u=['KB','MB','GB','TB']; let i=-1, v=b;
  do { v/=1024; i++; } while(v>=1024 && i<u.length-1);
  return (v>=100?v.toFixed(0):v.toFixed(1))+' '+u[i];   // 1.5 MB · 234 KB · 12.0 GB — bündig
}

// ---- Lightbox / Bild-Viewer mit Zoom/Pan/Rotate + Diashow + iterativen Aktionen ----
let lb={root:'',rel:'',url:'',scale:1,rot:0,x:0,y:0,drag:null,list:[],idx:0,autoplay:null};
function openLightboxUrl(url){ lb={root:'',rel:'',url,scale:1,rot:0,x:0,y:0,drag:null,list:[],idx:0,autoplay:null}; showLightbox(url, url.split('/').pop().split('?')[0]); }
// list = optionale Bildliste [{root,rel}] desselben Ordners → ermöglicht prev/next/Diashow
function openLightbox(root, rel, list){
  const url=`${ROOT}/api/fs/raw?root=${root}&path=${encodeURIComponent(rel)}`;
  const imgs=(list&&list.length)?list:[{root,rel}];
  const idx=Math.max(0, imgs.findIndex(x=>x.root===root && x.rel===rel));
  lb={root,rel,url,scale:1,rot:0,x:0,y:0,drag:null,list:imgs,idx,autoplay:null};
  showLightbox(url, rel.split('/').pop());
}
function lbGo(delta){
  if(!lb.list || lb.list.length<2) return;
  if(delta==='rnd'){ let n; do{ n=Math.floor(Math.random()*lb.list.length); }while(n===lb.idx && lb.list.length>1); lb.idx=n; }
  else lb.idx=(lb.idx+delta+lb.list.length)%lb.list.length;
  const it=lb.list[lb.idx];
  lb.root=it.root; lb.rel=it.rel; lb.url=`${ROOT}/api/fs/raw?root=${it.root}&path=${encodeURIComponent(it.rel)}`;
  lb.scale=1; lb.rot=0; lb.x=0; lb.y=0;
  lbCrossfade(lb.url, it.rel.split('/').pop());
  if(lb.autoplay) lbTimerRestart();        // Timer-Balken bei jedem Wechsel neu (auch manuell)
}
function lbCrossfade(url, name){
  const stage=$('#lb-stage'); if(!stage) return;
  const layer=document.createElement('div'); layer.className='lb-layer lb-enter';
  const img=document.createElement('img'); img.src=url; layer.appendChild(img);
  const reveal=()=>{
    // ALLE bisherigen Layer ausblenden + nach dem Fade entfernen (stapel-sicher bei schnellem Klick)
    stage.querySelectorAll('.lb-layer').forEach(old=>{ old.style.opacity='0'; old.classList.add('lb-gone'); setTimeout(()=>old.remove(), 600); });
    stage.appendChild(layer);
    requestAnimationFrame(()=>requestAnimationFrame(()=>{ layer.classList.remove('lb-enter'); }));  // Fade+Zoom-In
    // ID-Hoheit: nur das neue Bild ist #lb-img (für lbApply/Pan)
    const prev=document.getElementById('lb-img'); if(prev) prev.removeAttribute('id');
    img.id='lb-img'; lbApply();
    const nm=$('.lb-name'); if(nm) nm.textContent=name;
    const pg=$('#lb-page'); if(pg) pg.textContent=`${lb.idx+1} / ${lb.list.length}`;
    const nx=lb.list[lb.idx+1]; if(nx){ const pre=new Image(); pre.src=`${ROOT}/api/fs/raw?root=${nx.root}&path=${encodeURIComponent(nx.rel)}`; }
  };
  if(img.complete) reveal(); else img.onload=reveal;
}
// Diashow-Optionen (persistiert)
const LB_OPT={ get dur(){return +(localStorage.getItem('lbDur')||5000);}, set dur(v){localStorage.setItem('lbDur',v); lbTimerRestart();},
  get fx(){return localStorage.getItem('lbFx')||'fade';}, set fx(v){localStorage.setItem('lbFx',v); const s=$('#lb-stage'); if(s) s.dataset.fx=v;},
  get rnd(){return localStorage.getItem('lbRnd')==='1';}, set rnd(v){localStorage.setItem('lbRnd', v?'1':'0');} };
function lbPlay(){
  if(lb.autoplay){ lbStop(); return; }
  lb.autoplay=setInterval(()=>lbGo(LB_OPT.rnd?'rnd':1), LB_OPT.dur);
  const b=$('#lb-play'); if(b){ b.textContent='⏸'; b.title='Diashow pausieren'; }
  lbTimerRestart();
}
function lbStop(){ if(lb.autoplay){ clearInterval(lb.autoplay); lb.autoplay=null; }
  const b=$('#lb-play'); if(b){ b.textContent='▶'; b.title='Diashow starten'; }
  const t=$('#lb-timer'); if(t) t.classList.remove('run'); }
// CSS-getriebener Timer-Balken: Klasse neu setzen (Reflow-Trick) → Animation läuft frisch
function lbTimerRestart(){
  const t=$('#lb-timer'); if(!t) return;
  t.classList.remove('run'); void t.offsetWidth;          // Reflow erzwingen
  t.style.setProperty('--lb-dur', LB_OPT.dur+'ms');
  if(lb.autoplay) t.classList.add('run');
}
async function lbFullscreen(){
  const el=$('#lightbox'); if(!el) return;
  try{ if(!document.fullscreenElement) await el.requestFullscreen(); else await document.exitFullscreen(); }catch(e){}
}
function showLightbox(url, name){
  let el=$('#lightbox');
  if(!el){ el=document.createElement('div'); el.id='lightbox'; el.className='lightbox'; document.body.appendChild(el); }
  const canEdit = !!lb.rel; // nur Dateien (mit rel) koennen iteriert/geloescht werden
  const multi = lb.list && lb.list.length>1;
  el.innerHTML=`
    <div class="lb-bar">
      <span class="lb-name">${esc(name)}</span>
      ${multi?`<span class="lb-page" id="lb-page">${lb.idx+1} / ${lb.list.length}</span>`:''}
      <span class="lb-spacer"></span>
      <button class="lb-btn" id="lb-tools-btn" onclick="lbTogglePanel()" title="Werkzeuge">🛠</button>
      <button class="lb-btn" onclick="lbFullscreen()" title="Vollbild (F)">⛶</button>
      <a class="lb-btn" href="${url}${url.includes('?')?'&':'?'}download=1" download title="Herunterladen">⬇</a>
      <button class="lb-btn lb-close" onclick="closeLightbox()" title="Schließen (Esc)">✕</button>
    </div>
    <div class="lb-timer" id="lb-timer"></div>
    ${multi?`<button class="lb-nav lb-nav-prev" onclick="lbGo(-1)" title="Vorheriges (←)">‹</button>
      <button class="lb-nav lb-nav-next" onclick="lbGo(1)" title="Nächstes (→)">›</button>`:''}
    <div class="lb-stage" id="lb-stage"><div class="lb-layer"><img id="lb-img" src="${url}"></div></div>
    <div class="lb-foot">${multi?'← → blättern · Leertaste = Diashow · ':''}Mausrad = Zoom · Ziehen = verschieben · Rechtsklick = kopieren · 🛠 = Werkzeuge</div>
    <div id="lb-panel" class="lb-panel">
      <div class="lb-pg"><div class="lb-pg-h">Ansicht</div>
        <button class="lb-pi" onclick="lbZoom(1.25)">＋ Vergrößern</button>
        <button class="lb-pi" onclick="lbZoom(0.8)">－ Verkleinern</button>
        <button class="lb-pi" onclick="lbRotate()">⟳ Drehen</button>
        <button class="lb-pi" onclick="lbReset()">⟲ Zurücksetzen</button>
      </div>
      ${canEdit?`<div class="lb-pg"><div class="lb-pg-h">Bearbeiten</div>
        <button class="lb-pi" onclick="lbCropStart()">✂ Zuschneiden</button>
        <button class="lb-pi" id="lb-saverot" onclick="lbSaveRotated()" style="display:none">💾 Gedreht speichern</button>
      </div>
      <div class="lb-pg"><div class="lb-pg-h">KI-Werkzeuge</div>
        <button class="lb-pi" onclick="lbIterate()">🪄 Mit KI verändern</button>
        <button class="lb-pi" onclick="lbUpscale()">🔍 Hochskalieren</button>
      </div>`:''}
      ${multi?`<div class="lb-pg"><div class="lb-pg-h">Diashow</div>
        <button class="lb-pi" id="lb-play" onclick="lbPlay()">▶ Starten / Pause</button>
        <label class="lb-pl">Bildzeit
          <select class="lb-sel" id="lb-dur" onchange="LB_OPT.dur=+this.value; if(lb.autoplay){lbStop();lbPlay();}">
            <option value="2000">2s</option><option value="3000">3s</option><option value="5000">5s</option><option value="8000">8s</option><option value="12000">12s</option></select></label>
        <label class="lb-pl">Übergang
          <select class="lb-sel" id="lb-fx" onchange="LB_OPT.fx=this.value">
            <option value="fade">Crossfade</option><option value="zoom">Zoom</option><option value="slide">Slide</option><option value="none">Hart</option></select></label>
        <button class="lb-pi" id="lb-rnd" onclick="LB_OPT.rnd=!LB_OPT.rnd; this.classList.toggle('on',LB_OPT.rnd)">🔀 Zufällige Reihenfolge</button>
      </div>`:''}
      ${canEdit?`<div class="lb-pg lb-pg-danger"><button class="lb-pi danger" onclick="lbDelete()">🗑 Löschen</button></div>`:''}
    </div>`;
  el.classList.add('open');
  // Diashow-Optionen aus localStorage in die Controls + Stage spiegeln
  const stage=$('#lb-stage'); if(stage) stage.dataset.fx=LB_OPT.fx;
  const dsel=$('#lb-dur'); if(dsel) dsel.value=String(LB_OPT.dur);
  const fsel=$('#lb-fx'); if(fsel) fsel.value=LB_OPT.fx;
  const rb=$('#lb-rnd'); if(rb) rb.classList.toggle('on', LB_OPT.rnd);
  wireLightbox();
}
function lbApply(){ const i=$('#lb-img'); if(i) i.style.transform=`translate(${lb.x}px,${lb.y}px) scale(${lb.scale}) rotate(${lb.rot}deg)`; }
function lbZoom(f){ lb.scale=Math.max(0.2,Math.min(8,lb.scale*f)); lbApply(); }
function lbRotate(){ lb.rot=(lb.rot+90)%360; lbApply();
  const b=$('#lb-saverot'); if(b && lb.rel) b.style.display=lb.rot?'inline-flex':'none'; }
// Gedrehtes Bild als neue Datei speichern (Canvas brennt Rotation ein)
async function lbSaveRotated(){
  if(!lb.rel || !lb.rot) return;
  const src=$('#lb-img'); if(!src) return;
  const full=new Image();
  full.onload=async()=>{
    const rad=lb.rot*Math.PI/180, swap=(lb.rot%180!==0);
    const cv=document.createElement('canvas');
    cv.width=swap?full.naturalHeight:full.naturalWidth; cv.height=swap?full.naturalWidth:full.naturalHeight;
    const ctx=cv.getContext('2d'); ctx.translate(cv.width/2,cv.height/2); ctx.rotate(rad);
    ctx.drawImage(full,-full.naturalWidth/2,-full.naturalHeight/2);
    cv.toBlob(b=>lbSaveBlob(b,'gedreht'),'image/png');
  };
  full.src=lb.url;
}
// Crop: Auswahl-Rechteck über dem Bild, Apply schneidet zu + speichert
function lbCropStart(){
  if(!lb.rel) return;
  lbStop();
  const stage=$('#lb-stage'); const img=$('#lb-img'); if(!stage||!img) return;
  if($('#lb-crop')) return;
  const r=img.getBoundingClientRect(), sr=stage.getBoundingClientRect();
  const ov=document.createElement('div'); ov.id='lb-crop'; ov.className='lb-crop';
  // Startauswahl: mittlere 60%
  const w=r.width*0.6, h=r.height*0.6, x=(r.left-sr.left)+(r.width-w)/2, y=(r.top-sr.top)+(r.height-h)/2;
  ov.innerHTML=`<div class="lb-crop-box" id="lb-cbox" style="left:${x}px;top:${y}px;width:${w}px;height:${h}px">
    <span class="lb-ch" data-h="se"></span></div>
    <div class="lb-crop-bar"><button class="lb-btn" id="lb-cdo">✂ Zuschneiden + speichern</button><button class="lb-btn" id="lb-cx">Abbrechen</button></div>`;
  stage.appendChild(ov);
  const box=$('#lb-cbox'); let drag=null;
  box.addEventListener('pointerdown',e=>{ if(e.target.classList.contains('lb-ch')) return;
    drag={mode:'move', sx:e.clientX, sy:e.clientY, l:box.offsetLeft, t:box.offsetTop}; box.setPointerCapture(e.pointerId); });
  const handle=box.querySelector('.lb-ch');
  handle.addEventListener('pointerdown',e=>{ e.stopPropagation(); drag={mode:'size', sx:e.clientX, sy:e.clientY, w:box.offsetWidth, h:box.offsetHeight}; handle.setPointerCapture(e.pointerId); });
  const move=e=>{ if(!drag) return;
    if(drag.mode==='move'){ box.style.left=Math.max(0,drag.l+(e.clientX-drag.sx))+'px'; box.style.top=Math.max(0,drag.t+(e.clientY-drag.sy))+'px'; }
    else { box.style.width=Math.max(30,drag.w+(e.clientX-drag.sx))+'px'; box.style.height=Math.max(30,drag.h+(e.clientY-drag.sy))+'px'; } };
  ov.addEventListener('pointermove',move);
  ov.addEventListener('pointerup',()=>drag=null);
  $('#lb-cx').onclick=()=>ov.remove();
  $('#lb-cdo').onclick=()=>lbCropApply(box, img);
}
function lbCropApply(box, img){
  const full=new Image();
  full.onload=()=>{
    const ir=img.getBoundingClientRect(), br=box.getBoundingClientRect();
    const scale=full.naturalWidth/ir.width;             // Display-px → natural-px
    const sx=Math.max(0,(br.left-ir.left)*scale), sy=Math.max(0,(br.top-ir.top)*scale);
    const sw=Math.min(full.naturalWidth-sx, br.width*scale), sh=Math.min(full.naturalHeight-sy, br.height*scale);
    const cv=document.createElement('canvas'); cv.width=Math.round(sw); cv.height=Math.round(sh);
    cv.getContext('2d').drawImage(full, sx,sy,sw,sh, 0,0,sw,sh);
    cv.toBlob(b=>lbSaveBlob(b,'crop'),'image/png');
    $('#lb-crop')?.remove();
  };
  full.src=lb.url;
}
async function lbSaveBlob(blob, suffix){
  if(!blob) return;
  const folder=lb.rel.split('/').slice(0,-1).join('/');
  const base=lb.rel.split('/').pop().replace(/\.[^.]+$/,'');
  const fd=new FormData(); fd.append('root',lb.root); fd.append('path',folder);
  fd.append('name', `${base}_${suffix}.png`); fd.append('image', blob, `${base}_${suffix}.png`);
  try{ const r=await (await fetch(`${ROOT}/api/fs/save-image`,{method:'POST',body:fd})).json();
    toast('💾','Gespeichert', r.name||'', null,null,false);
    if(typeof cmdLoad==='function' && typeof CMD!=='undefined'){ cmdLoad(0); cmdLoad(1); }
  }catch(e){ toast('⚠️','Speichern fehlgeschlagen', ''+e, null,null,true); }
}
function lbReset(){ lb.scale=1; lb.rot=0; lb.x=0; lb.y=0; lbApply(); }
function lbTogglePanel(){ const p=$('#lb-panel'); const b=$('#lb-tools-btn');
  if(p){ const open=p.classList.toggle('open'); if(b) b.classList.toggle('on', open); } }
function wireLightbox(){
  const stage=$('#lb-stage');
  stage.onwheel=e=>{ e.preventDefault(); lbZoom(e.deltaY<0?1.12:0.9); };
  // Pointer Events + setPointerCapture: kein "klebender" Drag mehr, + Touch.
  stage.addEventListener('pointerdown', e=>{
    if(e.button!==0) return;   // nur Linksklick pannt — Rechtsklick fällt durch zum nativen "Bild kopieren"
    e.preventDefault();
    lb.drag={sx:e.clientX-lb.x, sy:e.clientY-lb.y, id:e.pointerId};
    stage.classList.add('panning');
    stage.setPointerCapture(e.pointerId);
  });
  stage.addEventListener('pointermove', e=>{
    if(!lb.drag || lb.drag.id!==e.pointerId) return;
    lb.x=e.clientX-lb.drag.sx; lb.y=e.clientY-lb.drag.sy; lbApply();
  });
  const endDrag = e=>{
    if(!lb.drag) return;
    try{ stage.releasePointerCapture(lb.drag.id); }catch(_){}
    lb.drag=null; stage.classList.remove('panning');
  };
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('pointerleave', endDrag);
  // Doppelklick = Zoom-Reset (Convenience)
  stage.addEventListener('dblclick', ()=>lbReset());
}
function closeLightbox(){ lbStop(); if(document.fullscreenElement) document.exitFullscreen().catch(()=>{});
  const el=$('#lightbox'); if(el) el.classList.remove('open'); }
async function lbDelete(){
  if(!lb.rel || !confirm('Bild löschen?\n'+lb.rel)) return;
  const fd=new FormData(); fd.append('root',lb.root); fd.append('path',lb.rel);
  const r=await fetch(`${ROOT}/api/fs/delete`,{method:'POST',body:fd});
  if(!r.ok){ toast('⚠️','Löschen fehlgeschlagen','HTTP '+r.status, null,null,true); return; }
  closeLightbox();
  // Commander (= die App) aktualisieren, nicht den toten openBrowser
  if(typeof cmdLoad==='function' && typeof CMD!=='undefined'){ cmdLoad(0); cmdLoad(1); }
  else if(typeof fsLoad==='function') fsLoad();
}
// iterativer Workflow: aktuelles Bild als img2img-Input in ein Tool laden
function lbIterate(){
  openImageAction('flux_img2img', 'Dieses Bild verändern');
}
function lbUpscale(){
  openImageAction('upscale', 'Bild hochskalieren');
}
// generisch: Tool mit dem aktuellen Lightbox-Bild als Eingabe oeffnen
async function openImageAction(toolId, titleHint){
  const tool = TOOLS.find(t=>t.id===toolId);
  if(!tool){ toast('ℹ️','Noch nicht verfügbar', toolId+' — Modell lädt evtl. noch', null,null,true); return; }
  // Bild vom Server holen und als File ins erste file/Input-Feld setzen
  const blob = await (await fetch(lb.url)).blob();
  const fileName = (lb.rel||'bild').split('/').pop().split('?')[0] || 'bild.png';
  closeLightbox();
  openTool(tool);
  // Datei in das (erste) file-Input injizieren
  const inp = $('#panel-body input[type=file]');
  if(inp){ const dt=new DataTransfer(); dt.items.add(new File([blob], fileName, {type:blob.type||'image/png'})); inp.files=dt.files;
    const z=inp.closest('.dz'); if(z){ z.classList.add('has'); showFiles(z, inp.files, '🖼️ '); } }
}

// ---- Quick-Links ----
function renderQuickLinks(){
  const links=[
    {t:'🗂️ Commander', fn:()=>{ if(typeof cmdOpen==='function'){ cmdOpen(); cmdInit(); } }},
    {t:'🖼️ Letzte Bilder', fn:()=>{fsState={root:'nextcloud',path:'outbox/flux_renders'};openBrowser();}},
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
    el.onclick=()=>{ fsState={root:'nextcloud',path:'inbox/'+el.dataset.rel}; openBrowser(); });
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
// Escape: NUR wenn Lightbox/Modal offen → schließen + Event STOPPEN (sonst läuft cmdKeys nach
// und schließt den ganzen Commander). stopImmediatePropagation = Event-Ownership.
document.addEventListener('keydown',e=>{
  const lbOpen=$('#lightbox')&&$('#lightbox').classList.contains('open');
  // Lightbox-Navigation: Pfeile blättern, Leertaste = Diashow, F = Vollbild
  if(lbOpen && (e.key==='ArrowRight'||e.key==='ArrowLeft'||e.key===' '||e.key==='f'||e.key==='F')){
    e.stopImmediatePropagation(); e.preventDefault();
    if(e.key==='ArrowRight') lbGo(1);
    else if(e.key==='ArrowLeft') lbGo(-1);
    else if(e.key===' ') lbPlay();
    else lbFullscreen();
    return;
  }
  if(e.key!=='Escape') return;
  if(lbOpen){ e.stopImmediatePropagation(); closeLightbox(); }
  else if($('#scrim')&&$('#scrim').classList.contains('open')){ e.stopImmediatePropagation(); closeModal(); }
}, true);   // capture-phase: läuft VOR cmdKeys, kann es bei Modal-offen stoppen

// ---- Init ----
// Commander ist SSOT-Oberflaeche. app.js liefert nur noch: TOOLS-Registry (fuers
// Kontextmenue), Modals (openTool/openInpaint/openBrowser), Lightbox, Job-Queue.
// Hub-Kachel-Reste (hero/quicklinks/tools-grid) nur ausfuehren wenn DOM vorhanden.
const hero=$('#hero');
if(hero){ hero.src=`${ROOT}/static/img/orko_avatar.png`;
  hero.onerror=()=>{ hero.onerror=null; hero.src=`${ROOT}/static/img/orko_hero.png`; }; }
if($('#quicklinks')) renderQuickLinks();
loadTools();                                   // TOOLS IMMER laden (Commander braucht sie)
setInterval(loadTools,30000);                  // gated Tools schalten frei wenn Modell da
