/* Modular read-aloud: sentence-by-sentence native speech with exact progress. */
(()=>{
 'use strict';
 const state={rate:1,voiceURI:'',popup:null,current:null};
 try{
  const saved=JSON.parse(localStorage.getItem('reflatex-read-aloud')||'{}');
  if(Number.isFinite(Number(saved.rate)))state.rate=Math.max(.6,Math.min(2,Number(saved.rate)));
  if(typeof saved.voiceURI==='string')state.voiceURI=saved.voiceURI;
 }catch{}
 function savePrefs(){try{localStorage.setItem('reflatex-read-aloud',JSON.stringify({rate:state.rate,voiceURI:state.voiceURI}))}catch{}}

 // Strip LaTeX/Markdown while keeping a 1:1 map back to source character offsets.
 function cleanTextWithMap(source){
  const text=String(source||'').replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/,' ');
  const out=[],map=[];let i=0;
  const push=(str,pos)=>{for(let k=0;k<str.length;k++){out.push(str[k]);map.push(pos+k)}};
  while(i<text.length){
   if(text.startsWith('$$',i)){const end=text.indexOf('$$',i+2);i=end<0?text.length:end+2;continue}
   if(text.startsWith('\\[',i)){const end=text.indexOf('\\]',i+2);i=end<0?text.length:end+2;continue}
   if(text.startsWith('\\begin{',i)){const m=/\\end\{[^}]+\}/.exec(text.slice(i));i=m?i+m.index+m[0].length:text.length;continue}
   if(text.startsWith('\\(',i)){const end=text.indexOf('\\)',i+2);i=end<0?text.length:end+2;continue}
   if(text[i]==='$'&&text[i-1]!=='\\'){const end=text.indexOf('$',i+1);i=end<0?i+1:end+1;continue}
   if(text[i]==='\\'){
    const kept=/^\\(?:text|mathrm|mathbf|textbf|textit|operatorname|boxed)\{([^{}]*)\}/.exec(text.slice(i));
    if(kept){push(kept[1],i+kept[0].indexOf('{')+1);i+=kept[0].length;continue}
    const cmd=/^\\[a-zA-Z@]+\*?/.exec(text.slice(i));i+=cmd?cmd[0].length:1;continue;
   }
   const link=/^!?\[([^\]]*)\]\([^)]*\)/.exec(text.slice(i));
   if(link){push(link[1],i+1);i+=link[0].length;continue}
   const url=/^https?:\/\/\S+/.exec(text.slice(i));
   if(url){i+=url[0].length;continue}
   const tag=/^<[^>]+>/.exec(text.slice(i));
   if(tag){i+=tag[0].length;continue}
   const fence=/^```[\s\S]*?```/.exec(text.slice(i));
   if(fence){i+=fence[0].length;continue}
   if(/\s/.test(text[i])){
    let j=i;while(j<text.length&&/\s/.test(text[j]))j++;
    if(out.length&&out.at(-1)!==' '){out.push(' ');map.push(i)}
    i=j;continue;
   }
   if(/[{}[\]\\^_~&|`*#>]/g.test(text[i])){i++;continue}
   out.push(text[i]);map.push(i);i++;
  }
  while(out.length&&out[0]===' '){out.shift();map.shift()}
  while(out.length&&out.at(-1)===' '){out.pop();map.pop()}
  return {text:out.join(''),map};
 }
 function readableSpeechText(md){return cleanTextWithMap(md).text}
 function sentences(spoken){
  const list=[];
  if(typeof Intl!=='undefined'&&Intl.Segmenter){
   for(const part of new Intl.Segmenter(undefined,{granularity:'sentence'}).segment(spoken)){
    const raw=part.segment,trim=raw.trim();if(!trim)continue;
    const start=part.index+raw.indexOf(trim),end=start+trim.length;
    list.push({text:trim,start,end});
   }
  }else{
   const re=/[^.!?]+[.!?]*/g;let m;
   while((m=re.exec(spoken))){const trim=m[0].trim();if(trim)list.push({text:trim,start:m.index+m[0].indexOf(trim),end:m.index+m[0].indexOf(trim)+trim.length})}
  }
  return list;
 }

 // Sentence highlight overlay inside the card (no DOM text mutation, works in every engine).
 function clearOverlay(){
  document.querySelectorAll('.ra-sentence-overlay').forEach(el=>el.remove());
 }
 function drawSentence(card,sentence,map){
  clearOverlay();
  const body=card?.el?.querySelector('.cardbody');if(!body||!sentence)return;
  const model=window.ConceptTextHighlights?.project(body);if(!model)return;
  const domPos=pos=>{
   const orig=map[Math.max(0,Math.min(map.length-1,pos))];if(orig===undefined)return null;
   const entry=model.entries.find(item=>item.decorate!==false&&!item.math&&item.start<=orig&&item.end>orig);
   return entry?{node:entry.node,offset:orig-entry.start}:null;
  };
  const a=domPos(sentence.start),b=domPos(sentence.end-1);if(!a||!b)return;
  const range=document.createRange();
  try{range.setStart(a.node,a.offset);range.setEnd(b.node,b.offset)}catch{return}
  if(range.collapsed)return;
  // Derive the live rendered scale from the card itself so highlights stay
  // aligned through focus animations, zoom, and without needing a refocus.
  const cardRect=card.el.getBoundingClientRect();
  const scale=cardRect.width/Math.max(1,card.el.offsetWidth)||1;
  const overlay=document.createElement('div');overlay.className='ra-sentence-overlay';
  const seen=[];
  for(const rect of range.getClientRects()){
   if(rect.width<1||rect.height<1)continue;
   const left=(rect.left-cardRect.left)/scale-1,top=(rect.top-cardRect.top)/scale-1;
   const width=rect.width/scale,height=Math.max(1,rect.height/scale-.5);
   // Merge/skip rects that substantially overlap an existing one (no double tint).
   if(seen.some(r=>Math.abs(r.top-top)<2&&Math.abs(r.left-left)<2))continue;
   seen.push({left,top,width,height});
   const line=document.createElement('div');line.className='ra-sentence-rect';
   line.style.left=left+'px';line.style.top=top+'px';
   line.style.width=width+'px';line.style.height=height+'px';
   overlay.appendChild(line);
  }
  if(overlay.childNodes.length)card.el.appendChild(overlay);
 }
 function refreshOverlay(){
  const cur=state.current;if(cur&&!cur.paused&&cur.sentences[cur.index])drawSentence(cur.card,cur.sentences[cur.index],cur.map);
 }

 function voices(){return ('speechSynthesis' in window)?(window.speechSynthesis.getVoices?.()||[]):[]}
 function refreshVoices(){
  const popup=state.popup;if(!popup)return;
  const select=popup.querySelector('[data-ra-voice]');
  if(document.activeElement===select)return;
  const list=voices(),signature=list.map(v=>v.voiceURI+'|'+v.name+'|'+v.lang).join(',');
  if(select.dataset.signature===signature)return;
  select.dataset.signature=signature;
  const current=select.value||state.voiceURI;
  select.replaceChildren(new Option('Default voice',''),...list.map(v=>new Option(v.name+' ('+v.lang+')',v.voiceURI)));
  select.value=list.some(v=>v.voiceURI===current)?current:'';
 }
 function popup(){
  if(state.popup)return state.popup;
  const el=document.createElement('section');
  el.id='readAloudPopup';el.className='read-aloud-popup';el.setAttribute('role','dialog');el.setAttribute('aria-label','Read aloud');el.hidden=true;
  el.innerHTML='<button type="button" data-ra-toggle aria-label="Pause or play"></button><label>Speed<input type="range" min="0.6" max="2" step="0.1" data-ra-rate><output data-ra-rate-value></output></label><label>Voice<select data-ra-voice></select></label><button type="button" data-ra-close aria-label="Close read aloud">×</button>';
  document.body.appendChild(el);state.popup=el;
  const toggle=el.querySelector('[data-ra-toggle]'),rate=el.querySelector('[data-ra-rate]'),voice=el.querySelector('[data-ra-voice]');
  toggle.onclick=()=>togglePause();
  rate.oninput=()=>{state.rate=Number(rate.value);el.querySelector('[data-ra-rate-value]').textContent=state.rate.toFixed(1)+'×';savePrefs()};
  voice.onchange=()=>{state.voiceURI=voice.value;savePrefs()};
  el.querySelector('[data-ra-close]').onclick=()=>stop();
  el.addEventListener('pointerdown',e=>e.stopPropagation());
  el.addEventListener('keydown',e=>{if(e.key==='Escape'&&document.activeElement===voice){e.preventDefault();e.stopPropagation();voice.blur()}});
  if('speechSynthesis' in window)window.speechSynthesis.addEventListener?.('voiceschanged',refreshVoices);
  rate.value=state.rate;el.querySelector('[data-ra-rate-value]').textContent=state.rate.toFixed(1)+'×';
  refreshVoices();return el;
 }
 function showPopup(card,show){
  const el=popup(),wasHidden=el.hidden;el.hidden=!show;
  if(show){
   refreshVoices();
   if(wasHidden){
    const rect=card?.el?.querySelector('.cardactions')?.getBoundingClientRect()||card?.el?.getBoundingClientRect();
    if(rect){
     el.style.left=Math.max(8,Math.min(innerWidth-el.offsetWidth-8,rect.left))+'px';
     el.style.top=Math.max(8,Math.min(innerHeight-el.offsetHeight-8,rect.bottom+8))+'px';
    }
   }
  }
 }
 function syncUI(){
  const el=state.popup,btn=el?.querySelector('[data-ra-toggle]');
  if(btn)btn.innerHTML=window.ConceptCardIcons?.[state.current?.paused?'play':'pause']||(state.current?.paused?'▶':'⏸');
  document.querySelectorAll('[data-read-aloud]').forEach(b=>{
   const active=Boolean(state.current&&b.closest('.card')===state.current.card.el);
   b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active));
  });
  document.querySelectorAll('.card.reading-aloud').forEach(c=>{if(!state.current||c!==state.current.card.el)c.classList.remove('reading-aloud')});
  if(state.current)state.current.card.el?.classList.add('reading-aloud');
 }
 function supported(){return 'speechSynthesis' in window&&typeof SpeechSynthesisUtterance==='function'}
 function stop(){
  clearOverlay();
  if(supported()){try{window.speechSynthesis.cancel()}catch{}}
  const prev=state.current;state.current=null;syncUI();
  if(prev)showPopup(prev.card,false);
 }
 function finish(){
  if(!state.current)return;
  const prev=state.current;
  clearOverlay();state.current=null;syncUI();
  if(document.activeElement!==state.popup?.querySelector('[data-ra-voice]'))showPopup(prev.card,false);
 }
 function speakSentence(index){
  const cur=state.current;if(!cur)return;
  if(cur.index>=cur.sentences.length){finish();return}
  const sentence=cur.sentences[index];
  drawSentence(cur.card,sentence,cur.map);
  const utter=new SpeechSynthesisUtterance(sentence.text);
  utter.rate=state.rate;
  const voice=voices().find(v=>v.voiceURI===state.voiceURI);
  if(voice){try{utter.voice=voice}catch{}}
  utter.onend=()=>{if(state.current===cur){cur.index++;speakSentence(cur.index)}};
  utter.onerror=utter.onend;
  cur.utterance=utter;syncUI();
  try{window.speechSynthesis.speak(utter)}catch{finish()}
 }
 function speak(card,startOffset=0){
  if(!card?.el)return false;
  if(state.current?.card===card&&!startOffset){togglePause();return true}
  stop();
  if(!supported())return false;
  const body=card.el.querySelector('.cardbody');
  const source=body?window.ConceptTextHighlights?.project(body).text:card.md;
  const {text,map}=cleanTextWithMap(source||card.md);
  if(!text)return false;
  const list=sentences(text);
  const index=Math.max(0,list.findIndex(s=>s.end>startOffset));
  state.current={card,text,map,sentences:list,index,paused:false,utterance:null,scale:1};
  syncUI();speakSentence(index);return true;
 }
 function togglePause(){
  const cur=state.current;if(!cur)return;
  if(cur.paused){try{window.speechSynthesis.resume()}catch{}cur.paused=false}
  else{try{window.speechSynthesis.pause()}catch{}cur.paused=true}
  syncUI();
 }
 function toggleCard(card,withPopup=false,startOffset=0){
  if(!card)return;
  if(state.current?.card===card&&!startOffset){togglePause();if(withPopup)showPopup(card,true);return}
  if(!speak(card,startOffset)){
   const hint=document.querySelector('#hint');if(hint){hint.textContent='Read aloud is not supported in this browser';setTimeout(()=>{if(hint.textContent==='Read aloud is not supported in this browser')hint.textContent=''},2200)}
   return;
  }
  showPopup(card,withPopup);
 }
 function setScale(scale){if(state.current&&Number.isFinite(scale)){state.current.scale=scale;refreshOverlay()}}
 window.ConceptReadAloud={speak,stop,togglePause,toggleCard,showPopup,setScale,refreshOverlay,readableSpeechText,cleanTextWithMap,supported,isSpeaking:()=>Boolean(state.current),currentCard:()=>state.current?.card||null,isPaused:()=>Boolean(state.current?.paused),getPopup:()=>state.popup};
 window.addEventListener('scroll',refreshOverlay,true);
 window.addEventListener('resize',refreshOverlay);
})();
