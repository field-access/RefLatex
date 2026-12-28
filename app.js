(() => {
"use strict";

const $=s=>document.querySelector(s);
const canvas=$("#canvas"),world=$("#world"),editor=$("#editor"),source=$("#source"),context=$("#context");
const MIN_SCALE=.01;
let canvasFiles=null;
let recoveryLoading=true,recoveryIdle=0,recoveryWritePromise=null,recoverySaveFailed=false;
const recovery=window.createCanvasRecovery();
window.conceptcardsRecovery=recovery;
document.body.inert=true;
let savedCanvasContent='';
let canvasDocumentName='';
const MAX_SCALE=8;
const navigation={wheel:1,scroll:1,pinch:1,drag:1,step:1.2};
let customBackgroundColor="#d9d6cf";
try{const savedBackgroundColor=localStorage.getItem("reflatex-background-color");if(/^#[\da-f]{6}$/i.test(savedBackgroundColor||""))customBackgroundColor=savedBackgroundColor}catch{}
try{
 const saved=JSON.parse(localStorage.getItem("reflatex-navigation")||"{}");
 for(const key of ["wheel","scroll","drag"])if(Number.isFinite(saved[key]))navigation[key]=saved[key]>1.5?1:Math.max(.5,saved[key]);
 if(Number.isFinite(saved.pinch))navigation.pinch=Math.max(.25,Math.min(3,saved.pinch));
 if(Number.isFinite(saved.step))navigation.step=saved.step>1.35?1.2:Math.max(1.05,saved.step);
}catch{}
// Browsers also set ctrlKey on touchpad pinch events. Track the physical key
// once per window so Ctrl + wheel keeps the configured wheel sensitivity.
function createWheelInputState(){
 const input={ctrlHeld:false};
 const key=e=>{input.ctrlHeld=e.key==="Control"?e.type==="keydown":e.ctrlKey};
 window.addEventListener("keydown",key,true);
 window.addEventListener("keyup",key,true);
 window.addEventListener("blur",()=>{input.ctrlHeld=false});
 return input;
}
const wheelInput=createWheelInputState();
function isTouchpadPinch(e){return e.ctrlKey&&e.deltaMode===0&&!wheelInput.ctrlHeld}
function wheelZoomSensitivity(e,settings){
 const pinch=isTouchpadPinch(e),value=Number(settings[pinch?"pinch":"wheel"])||1;
 return Math.max(pinch?.25:.5,Math.min(pinch?3:1.5,value));
}
const zoomLabel=$("#zoomLabel");
let lastZoomLabel="";
let cameraInputFrame=0,indexFrame=0,wheelScrollTimer=0;
// Reading culls distant cards. Overview retains a composited board instead:
// observing every transformed card and toggling visibility invalidates that
// cache precisely when the user needs inexpensive navigation.
let cardVisibility=null,overviewRendering=false,overviewCullingPaused=false;
if(window.IntersectionObserver){
 cardVisibility=new IntersectionObserver(entries=>{
  if(overviewCullingPaused)return;
  for(const {target,isIntersecting} of entries)target.classList.toggle('offscreen',!isIntersecting&&!target.classList.contains('selected'));
 },{root:canvas,rootMargin:'400px'});
 new MutationObserver(records=>{
  for(const record of records){
   for(const el of record.addedNodes)if(el.nodeType===1&&!overviewCullingPaused)cardVisibility.observe(el);
   for(const el of record.removedNodes)if(el.nodeType===1)cardVisibility.unobserve(el);
  }
 }).observe(world,{childList:true});
}
function cullCardsAtCamera(cameraX,cameraY,scale){
 const dimensions=new Map();
 for(const row of readingSession.rows)for(const card of row.cards)dimensions.set(card,row.dimensions.get(card));
 // Complete geometry reads before visibility writes, including uncached cards.
 const bounds=state.notes.map(n=>{
  const d=dimensions.get(n);
  return {n,w:d?.w??n.el.offsetWidth,h:d?.h??cardNaturalHeight(n)};
 });
 for(const {n,w,h} of bounds){
  const x=cameraX+n.x*scale,y=cameraY+n.y*scale;
  const visible=n===state.selected||(x+w*scale>=-400&&x<=innerWidth+400&&y+h*scale>=-400&&y<=innerHeight+400);
  n.el.classList.toggle('offscreen',!visible);
 }
}
function updateOverviewRendering(){
 // Hysteresis prevents toggling rendering modes around one zoom threshold.
 const animating=!!state.raf;
 const next=state.overviewActive||(animating?overviewRendering:state.scale<(overviewRendering?.6:.45));
 if(state.overviewActive&&world.dataset.overviewRender!=='true'){
  world.dataset.overviewRender='true';
  for(const n of state.notes)n.el.classList.remove('offscreen');
 }
 // Free-form zoom still needs culling for distant cards. Only a fitted
 // overview suspends geometry observation, since it shows the whole board.
 const pauseCulling=state.overviewActive||animating;
 if(pauseCulling!==overviewCullingPaused){
  overviewCullingPaused=pauseCulling;
  if(pauseCulling){
   cardVisibility?.disconnect();
   if(state.overviewActive)world.dataset.overviewRender='true';
  }
  else{
   // Cull at the final camera BEFORE releasing cached rasters. Waiting for
   // the observer's next delivery first repainted the entire large canvas.
   cullCardsAtCamera(state.x,state.y,state.scale);
   for(const n of state.notes)cardVisibility?.observe(n.el);
   world.dataset.overviewRender='false';
  }
 }
 if(next!==overviewRendering){overviewRendering=next;world.dataset.bitmapCache=String(next);world.style.willChange=next?'transform':'auto'}
}
if(window.marked?.setOptions) marked.setOptions({gfm:true,breaks:true});

const state={
 x:innerWidth/2,y:innerHeight/2,scale:1,
 targetX:innerWidth/2,targetY:innerHeight/2,targetScale:1,
 notes:[],selected:null,nextId:1,
 hand:false,controlsVisible:true,pan:null,rightPan:null,resize:null,editId:null,editorMode:"note",
 spaceFocusStep:0,navFocusLevel:2,layoutMode:'compact',overviewActive:false,
 undo:[],redo:[],historyLock:false,raf:0,saveTimer:0,hideTimer:0,
};
const readingSession={cards:new Map(),rows:[]};
const cardVisits=new Set();
const readingProgress=$('#readingProgress'),readingProgressThumb=readingProgress.querySelector('.reading-progress-thumb');
let readingProgressPointer=null,readingScrollCard=null,readingScrollNatural=0;
function readingFocusEligible(n=state.selected){
 return Boolean(n&&n.type!=='map'&&state.spaceFocusStep===2&&!state.overviewActive&&!state.hand);
}
function readingScrollContext(n=state.selected){
 if(!readingFocusEligible(n)||!readingScrollCard||readingScrollCard!==n.el)return null;
 const body=n.el.querySelector('.cardbody');if(!body)return null;
 return {n,body,bar:n.el.querySelector('.cardbar')};
}
function cardNaturalHeight(n){
 const el=n?.el;if(!el)return 0;
 const body=el.querySelector('.cardbody');
 if(readingScrollCard===el&&body?.classList.contains('reading-scroll'))return readingScrollNatural||el.offsetHeight;
 return el.offsetHeight;
}
function clearReadingScroll(){
 const el=readingScrollCard;if(!el)return;
 readingScrollCard=null;readingScrollNatural=0;
 const body=el.querySelector('.cardbody');
 body?.classList.remove('reading-scroll');
 el.style.removeProperty('--reading-natural-height');
 el.style.removeProperty('--reading-body-max-height');
 el.style.removeProperty('--reading-card-height');
}
function syncReadingScroll(scaleOverride){
 if(!readingScrollCard)return null;
 const ctx=readingScrollContext();if(!ctx){clearReadingScroll();return null}
 const {n,body,bar}=ctx,el=n.el;
 const scale=Math.max(MIN_SCALE,Number.isFinite(scaleOverride)?scaleOverride:(state.raf?state.targetScale:state.scale));
 const borders=Math.max(0,el.offsetHeight-el.clientHeight);
 const barHeight=bar?.offsetHeight||0;
 const viewHeight=Math.max(1,innerHeight-16);
 const maxHeight=Math.max(1,viewHeight/scale-barHeight-borders);
 const needsScroll=body.scrollHeight>maxHeight+0.5;
 if(needsScroll){
  const natural=`${readingScrollNatural||el.offsetHeight}px`,max=`${maxHeight}px`,cardHeight=`${maxHeight+barHeight+borders}px`;
  if(el.style.getPropertyValue('--reading-natural-height')!==natural)el.style.setProperty('--reading-natural-height',natural);
  if(el.style.getPropertyValue('--reading-body-max-height')!==max)el.style.setProperty('--reading-body-max-height',max);
  if(el.style.getPropertyValue('--reading-card-height')!==cardHeight)el.style.setProperty('--reading-card-height',cardHeight);
  if(!body.classList.contains('reading-scroll'))body.classList.add('reading-scroll');
 }else{
  if(body.classList.contains('reading-scroll'))body.classList.remove('reading-scroll');
  if(el.style.getPropertyValue('--reading-natural-height'))el.style.removeProperty('--reading-natural-height');
  if(el.style.getPropertyValue('--reading-body-max-height'))el.style.removeProperty('--reading-body-max-height');
  if(el.style.getPropertyValue('--reading-card-height'))el.style.removeProperty('--reading-card-height');
 }
 return ctx;
}
function ensureReadingScroll(n=state.selected,scaleOverride){
 if(!readingFocusEligible(n)){clearReadingScroll();return null}
 if(readingScrollCard&&readingScrollCard!==n.el)clearReadingScroll();
 if(readingScrollCard!==n.el){
  clearReadingScroll();
  readingScrollCard=n.el;readingScrollNatural=n.el.offsetHeight;
   }
 return syncReadingScroll(scaleOverride);
}
function refreshReadingScroll(n=state.selected){
 const el=readingScrollCard;
 if(!el||n?.el!==el||!readingFocusEligible(n)){clearReadingScroll();return null}
 const body=el.querySelector('.cardbody'),scrollTop=body?.scrollTop||0,scrollLeft=body?.scrollLeft||0;
 // Re-measure the full card while its transient viewport-sized body cap is off.
 if(body?.classList.contains('reading-scroll'))body.classList.remove('reading-scroll');
 el.style.removeProperty('--reading-natural-height');
 el.style.removeProperty('--reading-body-max-height');
 el.style.removeProperty('--reading-card-height');
 readingScrollNatural=el.offsetHeight;
 syncReadingScroll();
 if(body){body.scrollTop=scrollTop;body.scrollLeft=scrollLeft}
 updateReadingProgress();
 return readingScrollContext(n);
}
function refreshActiveReadingScroll(){
 if(!readingScrollCard)return null;
 return refreshReadingScroll(state.selected);
}
function releaseReadingScrollForZoom(scaleOverride){
 // Keep internal reading scroll active at the new zoom so wheel scrolling stops
 // gracefully at the card end instead of panning the canvas into blank space.
 if(readingScrollCard)syncReadingScroll(scaleOverride);
 updateReadingProgress();
}
function setReadingProgress(fraction){
 const n=state.selected;if(!n)return;
 if(n.type==='map')return;
 const scroll=readingScrollContext(n);
 if(scroll){
  const range=Math.max(0,scroll.body.scrollHeight-scroll.body.clientHeight);
  scroll.body.scrollTop=Math.max(0,Math.min(1,fraction))*range;
  updateReadingProgress();return;
 }
 const scale=state.scale,viewHeight=Math.max(1,innerHeight-48),cardHeight=cardNaturalHeight(n)*scale,range=cardHeight-viewHeight;
 if(range<=0)return;
 const y=24-n.y*scale-Math.max(0,Math.min(1,fraction))*range;
 queueCamera(state.x,y,scale);
}
function focusedCardVerticalBounds(n=state.selected,scale=state.targetScale){
 if(!n||n.type==='map'||state.overviewActive||state.spaceFocusStep!==2||state.hand||!readingScrollCard)return null;
 const top=8-n.y*scale,bottom=innerHeight-8-(n.y+cardNaturalHeight(n))*scale;
 return [Math.min(top,bottom),Math.max(top,bottom)];
}
function limitFocusedCardVertical(y){
 const bounds=focusedCardVerticalBounds();
 return bounds?Math.max(bounds[0],Math.min(bounds[1],y)):y;
}
let chromeHideTimer=0;
function showOnlyCardTemporarily(hideScrollbar=false){
 document.body.classList.add('canvas-moving');
 document.body.classList.toggle('hide-card-scrollbar',hideScrollbar);
 clearTimeout(chromeHideTimer);
 chromeHideTimer=setTimeout(()=>{
  document.body.classList.remove('canvas-moving','hide-card-scrollbar');
 },380);
}
function syncCardScrollbar(n=state.selected){
 const el=n?.el,body=el?.querySelector('.cardbody'),v=el?.querySelector('.card-scrollbar'),h=el?.querySelector('.card-scrollbar-h');
 if(!body||!v||!h)return;
 const active=n===state.selected&&!state.hand&&!state.pan&&!state.resize&&!state.overviewActive&&!document.body.classList.contains('card-traveling');
 const vThumb=v.querySelector('.card-scrollbar-thumb'),hThumb=h.querySelector('.card-scrollbar-thumb');
 const vr=body.scrollHeight-body.clientHeight,hr=body.scrollWidth-body.clientWidth;
 const vt=Math.max(24,v.clientHeight-4),ht=Math.max(24,h.clientWidth-4);
 if(active&&vr>1){
  const size=Math.max(28,vt*body.clientHeight/body.scrollHeight),pos=(body.scrollTop/vr)*(vt-size);
  v.classList.add('active');vThumb.style.height=size+'px';vThumb.style.top=pos+'px';
 }else v.classList.remove('active');
 if(active&&hr>1){
  const size=Math.max(28,ht*body.clientWidth/body.scrollWidth),pos=(body.scrollLeft/hr)*(ht-size);
  h.classList.add('active');hThumb.style.width=size+'px';hThumb.style.left=pos+'px';
 }else h.classList.remove('active');
}
// Zoom around the focus viewport center so a centered card stays centered.
function focusZoomAnchor(){
 const n=state.selected;
 if(!n||state.overviewActive)return null;
 const view=focusViewport(n);
 return {cx:view.left+view.width/2,cy:view.top+view.height/2};
}
function updateReadingProgress(){
 syncCardScrollbar();
 readingProgress.hidden=true;return;
 const n=state.selected;
 if(!n||n.type==='map'||state.overviewActive||state.spaceFocusStep!==2||state.hand||state.scale>0.6){readingProgress.hidden=true;return}
 const viewTop=24,viewHeight=Math.max(1,innerHeight-48),scale=state.scale;
 const scroll=readingScrollContext(n);
 if(scroll){
  const {body}=scroll,scrollHeight=body.scrollHeight,clientHeight=body.clientHeight;
  if(scrollHeight<=clientHeight+1){readingProgress.hidden=true;return}
  readingProgress.hidden=false;
  const trackHeight=viewHeight,thumbHeight=Math.min(trackHeight,Math.max(28,trackHeight*clientHeight/scrollHeight));
  const range=Math.max(1,scrollHeight-clientHeight),progress=Math.max(0,Math.min(1,body.scrollTop/range));
  const right=Math.max(8,Math.min(innerWidth-18,state.x+(n.x+n.el.offsetWidth)*scale+2));
  readingProgress.style.left=`${right}px`;readingProgress.style.top=`${viewTop}px`;readingProgress.style.height=`${trackHeight}px`;
  readingProgressThumb.style.height=`${thumbHeight}px`;readingProgressThumb.style.top=`${progress*(trackHeight-thumbHeight)}px`;
  const value=Math.round(progress*100);
  readingProgress.setAttribute('aria-label','Reading position in current card');
  readingProgress.setAttribute('aria-valuemin','0');readingProgress.setAttribute('aria-valuemax','100');
  if(readingProgress.getAttribute('aria-valuenow')!==String(value)){
   readingProgress.setAttribute('aria-valuenow',String(value));
   readingProgress.setAttribute('aria-valuetext',`Reading position ${value}%`);
  }
  return;
 }
 const cardWidth=n.el.offsetWidth,naturalHeight=cardNaturalHeight(n),cardHeight=naturalHeight*scale;
 if(cardHeight<=viewHeight+36){readingProgress.hidden=true;return}
 readingProgress.hidden=false;
 const trackHeight=viewHeight,thumbHeight=Math.min(trackHeight,Math.max(28,trackHeight*viewHeight/cardHeight));
 const cardTop=state.y+n.y*scale,range=cardHeight-viewHeight;
 const progress=Math.max(0,Math.min(1,(viewTop-cardTop)/range));
 const right=Math.max(8,Math.min(innerWidth-18,state.x+(n.x+n.el.offsetWidth)*scale+2));
 readingProgress.style.left=`${right}px`;readingProgress.style.top=`${viewTop}px`;readingProgress.style.height=`${trackHeight}px`;
 readingProgressThumb.style.height=`${thumbHeight}px`;readingProgressThumb.style.top=`${progress*(trackHeight-thumbHeight)}px`;
 const value=Math.round(progress*100);
 readingProgress.setAttribute('aria-label','Reading position in current card');
 readingProgress.setAttribute('aria-valuemin','0');readingProgress.setAttribute('aria-valuemax','100');
 if(readingProgress.getAttribute('aria-valuenow')!==String(value)){
  readingProgress.setAttribute('aria-valuenow',String(value));
  readingProgress.setAttribute('aria-valuetext',`Reading position ${value}%`);
 }

}
function readingProgressAt(clientY){
 const track=readingProgress.getBoundingClientRect(),thumbHeight=readingProgressThumb.offsetHeight;
 setReadingProgress((clientY-track.top-thumbHeight/2)/Math.max(1,track.height-thumbHeight));
}
readingProgress.addEventListener('pointerdown',event=>{
 if(event.button!==0)return;event.preventDefault();readingProgressPointer=event.pointerId;
 try{readingProgress.setPointerCapture(event.pointerId)}catch{}readingProgressAt(event.clientY);
});
window.addEventListener('pointermove',event=>{
 if(readingProgressPointer!==event.pointerId)return;event.preventDefault();readingProgressAt(event.clientY);
},{passive:false});
window.addEventListener('pointerup',event=>{if(readingProgressPointer===event.pointerId)readingProgressPointer=null});
window.addEventListener('pointercancel',event=>{if(readingProgressPointer===event.pointerId)readingProgressPointer=null});
readingProgress.addEventListener('keydown',event=>{
 if(!['ArrowUp','ArrowDown','PageUp','PageDown','Home','End'].includes(event.key))return;
 event.preventDefault();event.stopPropagation();
 const progress=Number(readingProgress.getAttribute('aria-valuenow'))/100;
 setReadingProgress(event.key==='Home'?0:event.key==='End'?1:Math.max(0,Math.min(1,progress+(event.key==='ArrowUp'?-.02:event.key==='ArrowDown'?.02:event.key==='PageUp'?-.12:.12))));
});
world.addEventListener('scroll',event=>{
 window.ConceptReadAloud?.refreshOverlay();
 const scroll=readingScrollContext();
 if(scroll&&event.target===scroll.body){updateReadingProgress();syncCardScrollbar(scroll.n)}
},true);
world.addEventListener('pointerdown',e=>{
 const bar=e.target.closest?.('.card-scrollbar,.card-scrollbar-h');if(!bar||e.button!==0)return;
 const card=bar.closest('.card'),n=state.notes.find(item=>item.el===card);if(!n)return;
 e.preventDefault();e.stopPropagation();
 const body=card.querySelector('.cardbody'),vertical=bar.classList.contains('card-scrollbar');
 const applyBar=client=>{
  const rect=bar.getBoundingClientRect(),thumb=bar.querySelector('.card-scrollbar-thumb');
  if(vertical){
   const size=thumb.offsetHeight,range=Math.max(1,rect.height-4-size);
   body.scrollTop=Math.max(0,Math.min(1,(client-rect.top-2-size/2)/range))*(body.scrollHeight-body.clientHeight);
  }else{
   const size=thumb.offsetWidth,range=Math.max(1,rect.width-4-size);
   body.scrollLeft=Math.max(0,Math.min(1,(client-rect.left-2-size/2)/range))*(body.scrollWidth-body.clientWidth);
  }
  syncCardScrollbar(n);updateReadingProgress();
 };
 bar.classList.add('dragging');try{bar.setPointerCapture(e.pointerId)}catch{}
 applyBar(vertical?e.clientY:e.clientX);
 const move=ev=>{if(ev.pointerId!==e.pointerId)return;applyBar(vertical?ev.clientY:ev.clientX)};
 const up=ev=>{if(ev.pointerId!==e.pointerId)return;bar.classList.remove('dragging');bar.removeEventListener('pointermove',move);bar.removeEventListener('pointerup',up);bar.removeEventListener('pointercancel',up)};
 bar.addEventListener('pointermove',move);bar.addEventListener('pointerup',up);bar.addEventListener('pointercancel',up);
},true);
world.addEventListener('load',event=>{
 if(event.target?.tagName==='IMG')refreshActiveReadingScroll();
},true);
world.addEventListener('error',event=>{
 const image=event.target;
 if(image?.tagName!=='IMG'||!image.closest('.cardbody')||image.dataset.imageFailed)return;
 const src=image.getAttribute('src');if(!src)return;
 image.dataset.imageFailed='1';
 const link=document.createElement('a');link.href=src;link.textContent=src;link.target='_blank';link.rel='noopener noreferrer';
 image.replaceWith(link);
 if(readingScrollCard?.contains(link))refreshActiveReadingScroll();
},true);
function resetReadingSession(){readingSession.cards.clear();readingSession.rows=[];state.layoutMode='compact'}
function restoreReadingSession(ids=[]){
 readingSession.cards.clear();readingSession.rows=[];
 const notes=new Map(state.notes.map(n=>[n.id,n]));
 for(const id of Array.isArray(ids)?ids:[]){const n=notes.get(id);if(n)readingSession.cards.set(id,n)}
 state.layoutMode=readingSession.cards.size?'reading':'compact';
}
function readingPadding(w,h,view){
 const scale=clampScale(Math.min(1.2,view.width/w,view.height/h));
 return {x:Math.max(24,(view.width/scale-w)/2)+64/scale,y:Math.max(24,(view.height/scale-h)/2)+64/scale};
}
function cacheReadingRows(rows,dimensions){
 readingSession.rows=rows.map(row=>({cards:row.cards,dimensions,height:Math.max(...row.cards.map(n=>dimensions.get(n).h)),padding:Math.max(0,...row.cards.map(n=>dimensions.get(n).beforeY||0))}));
}
function ensureReadingRows(){
 if(readingSession.rows.length)return;
 const groups=new Map(),dimensions=new Map(),view=focusViewport();
 for(const n of state.notes){
  if(!groups.has(n.y))groups.set(n.y,[]);groups.get(n.y).push(n);
  const w=n.el.offsetWidth,h=cardNaturalHeight(n),p=readingSession.cards.has(n.id)?readingPadding(w,h,view):{x:0,y:0};
  dimensions.set(n,{w,h,beforeX:p.x,afterX:p.x,beforeY:p.y,afterY:p.y});
 }
 cacheReadingRows([...groups.entries()].sort((a,b)=>a[0]-b[0]).map(([,cards])=>({cards})),dimensions);
}
function addReadingCard(n){
 ensureReadingRows();
 const rows=readingSession.rows,index=rows.findIndex(row=>row.cards.includes(n));
 if(index<0)return;
 const row=rows[index],dimensions=row.dimensions,d=dimensions.get(n),w=n.el.offsetWidth,h=cardNaturalHeight(n),p=readingPadding(w,h,focusViewport());
 if(readingSession.cards.has(n.id)&&d.w===w&&d.h===h&&d.beforeX===p.x&&d.beforeY===p.y)return;
 d.w=w;d.h=h;d.beforeX=d.afterX=p.x;d.beforeY=d.afterY=p.y;
 // Insert gaps in the existing row. Only its necessary suffix moves; cards
 // keep their index order and every earlier row stays in place.
 let right=row.cards[0].x;
 for(let i=0;i<row.cards.length;i++){
  const card=row.cards[i];
  if(i){const previous=row.cards[i-1];right+=Math.max(24,dimensions.get(previous).afterX,dimensions.get(card).beforeX)}
  const x=Math.max(card.x,right);
  if(x!==card.x){card.x=x;card.el.style.left=x+'px'}
  right=card.x+dimensions.get(card).w;
 }
 row.height=Math.max(...row.cards.map(card=>dimensions.get(card).h));
 row.padding=Math.max(row.padding,p.y);
 for(let i=Math.max(1,index);i<rows.length;i++){
  const previous=rows[i-1],current=rows[i],gap=Math.max(24,previous.padding,current.padding);
  const top=previous.cards[0].y+previous.height+gap,delta=Math.max(0,top-current.cards[0].y);
  if(delta)for(const card of current.cards){card.y+=delta;card.el.style.top=card.y+'px'}
 }
 readingSession.cards.set(n.id,n);state.layoutMode='reading';
}
const MAP_COLORS=["default","purple","warm","ocean","forest","sunset","slate"];
function validCardColor(color){return MAP_COLORS.includes(color)||/^#[0-9a-f]{6}$/i.test(color)}
function cardColorValue(color){return /^#[0-9a-f]{6}$/i.test(color)?color:(MAP_PALETTES[color]||MAP_PALETTES.default)[0]}
function cardPalette(color){return /^#[0-9a-f]{6}$/i.test(color)?[color,...[15,30,45,60].map(p=>`color-mix(in srgb, ${color}, white ${p}%)`)]:MAP_PALETTES[color]||MAP_PALETTES.default}
let defaultMapLayout='tree',defaultMapNodeTheme='classic',mapBranchEffectPreference='markmap',defaultMapSpacing=14;
try{const layout=localStorage.getItem('reflatex-map-layout'),style=localStorage.getItem('reflatex-map-node-theme');if(['tree','two-sided','org-chart'].includes(layout))defaultMapLayout=layout;if(['classic','cards','minimal'].includes(style))defaultMapNodeTheme=style;const effect=localStorage.getItem('reflatex-map-branch-effect');if(['balanced','soft','vivid','mono'].includes(effect))mapBranchEffectPreference=effect==='balanced'?'markmap':effect;const spacing=localStorage.getItem('reflatex-map-spacing');if(spacing!==null&&Number.isFinite(Number(spacing)))defaultMapSpacing=Math.max(8,Math.min(48,Number(spacing)))}catch{}
// Cheerful, widely separated hues; shuffled per map so neighbouring branches
// get distinct colors without repeating the same hue across the map.
const HAPPY_MAP_HUES=[12,38,152,190,230,330,268,88,350,172,48,210];
const HAPPY_MAP_PALETTE=[...HAPPY_MAP_HUES,...HAPPY_MAP_HUES.map((_,i)=>Math.round((HAPPY_MAP_HUES[i]+137.508)%360))];
function mapPaletteSeed(n){
 if(!n)return 1;
 if(!Number.isFinite(n.mapPaletteSeed))n.mapPaletteSeed=1+Math.floor(Math.random()*0x7fffffff);
 return n.mapPaletteSeed;
}
function shuffledHappyHues(seed){
 const hues=[...HAPPY_MAP_PALETTE];let s=(seed||1)>>>0;
 for(let i=hues.length-1;i>0;i--){s=(Math.imul(s,1664525)+1013904223)>>>0;const j=s%(i+1);[hues[i],hues[j]]=[hues[j],hues[i]]}
 return hues;
}
function mapBranchPalette(color,effect=mapBranchEffectPreference,seed=1){
 color=color||'default';
 const hex=cardColorValue(color),rgb=[1,3,5].map(offset=>parseInt(hex.slice(offset,offset+2),16)/255);
 const [r,g,b]=rgb,max=Math.max(...rgb),min=Math.min(...rgb),delta=max-min;
 let baseHue=240;
 if(delta){baseHue=max===r?60*((g-b)/delta%6):max===g?60*((b-r)/delta+2):60*((r-g)/delta+4);baseHue=(baseHue+360)%360}
 const hues=effect==='mono'?Array(24).fill(Math.round(baseHue)):shuffledHappyHues(seed);
 const depthLightness=[0,7,-4,11,3,14];
 const saturation=effect==='soft'?58:effect==='vivid'?88:effect==='mono'?26:76;
 return hues.flatMap(hue=>depthLightness.map(lightness=>`hsl(${Math.round((hue+360)%360)} ${saturation}% calc(var(--map-branch-lightness, 48%) + ${lightness}%))`));
}
function mapBranchIndex(node){
 const state=node?.state??node?.data?.state;
 const path=state?.path;
 const segments=Array.isArray(path)?path:typeof path==='string'?path.match(/\d+/g):null;
 if(segments?.length){
  const last=Number(segments[segments.length-1]);
  if(Number.isFinite(last))return (Math.max(0,Math.round(last/2)-1)+Math.max(0,(Number(state.depth)||1)-1)*7)%24;
 }
 const id=state?.id??node?.data?.state?.id;
 return Number.isFinite(Number(id))?Math.abs(Number(id))%24:0;
}
function mapBranchColor(node,colors){
 const branch=mapBranchIndex(node)%24,depth=Number(node?.state?.depth??node?.data?.state?.depth)||0;
 return colors[branch*6+(Math.max(0,depth)%6)];
}
function customColorStyle(color){return /^#[0-9a-f]{6}$/i.test(color)?`--custom-card-color:${color};--card-accent:${color};--card-accent-dark:color-mix(in srgb,${color},white 35%);`:''}
function applyCardColor(el,color){
 if(!el)return;el.dataset.customColor=String(/^#[0-9a-f]{6}$/i.test(color));
 if(el.dataset.customColor==='true'){el.style.setProperty('--custom-card-color',color);el.style.setProperty('--card-accent',color);el.style.setProperty('--card-accent-dark',`color-mix(in srgb,${color},white 35%)`)}
 else for(const key of ['--custom-card-color','--card-accent','--card-accent-dark'])el.style.removeProperty(key);
}
function setColorPreset(select,color){
 if(!select)return;
 let custom=select.querySelector('option[data-custom-color]');
 if(/^#[0-9a-f]{6}$/i.test(color)){if(!custom){custom=document.createElement('option');custom.dataset.customColor='true';select.append(custom)}custom.value=color;custom.textContent='Custom'}
 select.value=color;syncCardSelect(select);
}
let cardColorDialog=null;
function openCardColorPicker(n,anchor){
 cardColorDialog?.closePicker(false);closeCardMenu();
 const originalColor=n?.mapColor,color=cardColorValue(originalColor||$('#mapColor').value),panel=document.createElement('section');panel.className='card-color-dialog';panel.setAttribute('role','dialog');panel.setAttribute('aria-label','Custom card color');
 panel.innerHTML='<header><b>Custom color</b><button type="button" aria-label="Close color picker">×</button></header><label>Pick a color<input type="color" aria-label="Choose custom color"></label><label>Hex color<input type="text" aria-label="Hex color" maxlength="7" spellcheck="false"></label><p role="status" hidden>Enter a six-digit hex color, such as #8b5cf6.</p><button type="button" class="color-apply">Apply color</button>';
 const wheel=panel.querySelector('input[type="color"]'),hex=panel.querySelector('input[type="text"]');wheel.value=hex.value=color;
 let accepted=false;
 const close=(restoreFocus=true)=>{
  if(!accepted&&n&&n.previewMapColor){n.previewMapColor=null;paintCardColor(n,originalColor);if(n.type==='map')syncMapAppearance(n)}
  panel.remove();if(cardColorDialog===panel)cardColorDialog=null;if(restoreFocus)anchor?.focus({preventScroll:true});
 };
 panel.closePicker=close;
 wheel.oninput=()=>{hex.value=wheel.value;if(n)previewCardColorTheme(n,wheel.value)};
 hex.oninput=()=>{if(/^#[0-9a-f]{6}$/i.test(hex.value)){wheel.value=hex.value;if(n)previewCardColorTheme(n,hex.value)}};
 const apply=()=>{const value=hex.value.trim().toLowerCase();if(!/^#[0-9a-f]{6}$/i.test(value)){panel.querySelector('p').hidden=false;return}if(n)setCardColorTheme(n,value);else{setColorPreset($('#mapColor'),value);$('#editorCardColor').value=value}accepted=true;close()};
 panel.querySelector('.color-apply').onclick=apply;panel.querySelector('header button').onclick=close;
 panel.onkeydown=e=>{e.stopPropagation();if(e.key==='Escape'){e.preventDefault();close()}else if(e.key==='Enter'){e.preventDefault();apply()}};
 document.body.append(panel);cardColorDialog=panel;
 const box=anchor?.getBoundingClientRect(),left=box?.left??innerWidth/2-125,top=box?.bottom??innerHeight/2-100;
 panel.style.left=Math.max(8,Math.min(innerWidth-258,left))+'px';panel.style.top=Math.max(8,Math.min(innerHeight-panel.offsetHeight-8,top+6))+'px';hex.focus();hex.select();
}
document.addEventListener('pointerdown',e=>{if(cardColorDialog&&!cardColorDialog.contains(e.target)&&!e.target.closest('[data-card-color-button]'))cardColorDialog.closePicker(false)});
function randomCardTheme(){return MAP_COLORS[1+Math.floor(Math.random()*(MAP_COLORS.length-1))]}
const ICON_PATHS={
 flip:'<path d="M4 7h15m-4-4 4 4-4 4M20 17H5m4-4-4 4 4 4"/>',
 highlight:'<path d="m14 4 6 6-8 8-6-6 8-8Zm-8 8-2 7 7-2M3 22h12"/>',
 zoom:'<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5M8 10.5h5m-2.5-2.5v5"/>',
 pan:'<path d="M12 4v16M4 12h16m-11-5 3-3 3 3m-6 10 3 3 3-3M7 9l-3 3 3 3m10-6 3 3-3 3"/>',
 plus:'<path d="M12 5v14M5 12h14"/>',
 minus:'<path d="M5 12h14"/>',
 center:'<path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3M9 9l-3-3m9 9 3 3m-9-3-3 3m9-9 3-3"/>',
 arrange:'<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
 background:'<rect x="4" y="4" width="16" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 3-3 4 4"/>',
 moon:'<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5Z"/>',
 sun:'<circle cx="12" cy="12" r="3.5"/><path d="M12 3v2m0 14v2M3 12h2m14 0h2M5.6 5.6 7 7m10 10 1.4 1.4M5.6 18.4 7 17m10-10 1.4-1.4"/>',
 save:'<path d="M12 4v11m-4-4 4 4 4-4M5 16v4h14v-4"/>',
 open:'<path d="M4 8V5h6l2 3h7a1 1 0 0 1 1 1v2M4 20l2-9h15l-2 9H4Z"/>',
 fullscreen:'<path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/>',
 close:'<path d="m6 6 12 12M18 6 6 18"/>',
 readAloud:'<path d="M11 5 6 9H3v6h3l5 4V5ZM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/>',
 play:'<path d="M7 4l13 8-13 8V4Z"/>',
 pause:'<path d="M8 4v16M16 4v16"/>',
 map:'<rect x="4" y="9" width="5" height="6" rx="1"/><path d="M9 12h4M13 6v12m0-12h3m-3 12h3"/><rect x="16" y="4" width="4" height="4" rx="1"/><rect x="16" y="16" width="4" height="4" rx="1"/>',
 file:'<path d="M14 4H6v16h12V8l-4-4Zm0 0v4h4M9 12h6m-6 4h6"/>',
 mapOpen:'<path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15"/><path d="M17 4h4v4m0-4-5 5"/>',
 cardOpen:'<path d="M15 3h6v6M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
 externalLink:'<path d="M15 3h6v6M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
 fileDown:'<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M12 12v6m-3-3 3 3 3-3"/>',
 pencilLine:'<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z"/>',
 trash2:'<path d="M3 6h18M8 6V4h8v2m3 0-1 14H6L5 6m4 4v6m6-6v6"/>',
 foldVertical:'<path d="M12 22v-6M12 8V2M4 12H2m8 0H8m8 0h-2m8 0h-2"/><path d="m15 19-3-3-3 3m6-14-3 3-3-3"/>',
 unfoldVertical:'<path d="M12 22v-6M12 8V2M4 12H2m8 0H8m8 0h-2m8 0h-2"/><path d="m9 19 3 3 3-3m-6-14 3-3 3 3"/>',
 layoutDashboard:'<rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/>',
 rows3:'<path d="M3 6h18M3 12h18M3 18h18"/>',
 wrapText:'<path d="M3 7h13a5 5 0 0 1 0 10h-2"/><path d="m7 3-4 4 4 4m10 2 4 5-4 5M3 17h7"/>',
 edit:'<path d="m15 5 4 4M5 15l-1 5 5-1L20 8a2.8 2.8 0 0 0-4-4L5 15Z"/>',
 duplicate:'<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V4H4v12h4"/>',
 copy:'<rect x="8" y="8" width="12" height="12" rx="1.5"/><path d="M16 8V4H4v12h4"/>',
 delete:'<path d="M5 7h14M9 7V4h6v3M7 7v13h10V7m-7 4v5m4-5v5"/>',
 sidebar:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 4v16m4-11h3m-3 6h3"/>',
 collapse:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M9 4v16m7-11-3 3 3 3"/>',
 help:'<circle cx="12" cy="12" r="8"/><path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4m0 3h.01"/>',
 settings:'<path d="M4 7h3m4 0h9M4 17h9m4 0h3"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>',
 chevron:'<path d="m9 6 6 6-6 6"/>',
 grip:'<path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01"/>'
};
const ICONS=Object.fromEntries(Object.entries(ICON_PATHS).map(([name,paths])=>[name,`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`]));
window.ConceptCardIcons={play:ICONS.play,pause:ICONS.pause};
// Static controls and generated card controls use the same local icon set.
for(const [id,name] of Object.entries({new:'plus',hand:'zoom',center:'center',arrange:'arrange',background:'background',theme:'moon',saveCanvas:'save',openCanvas:'open',full:'fullscreen',toggleIndex:'sidebar',help:'help',settings:'settings',closeIndex:'collapse',minus:'minus',plus:'plus',close:'close',edit:'edit',duplicate:'duplicate',copy:'copy',remove:'delete',edge:'sidebar'})){
 const svg=document.getElementById(id)?.querySelector('svg');
 if(svg)svg.outerHTML=ICONS[name];
}
function setButtonIcon(button,name,label){
 if(!button)return;
 button.innerHTML=ICONS[name];
 if(label){button.title=label;button.setAttribute("aria-label",label)}
}
// Native hover help stays local to the hovered control; no canvas scans or repaint work.
const BUTTON_HELP={
 settings:'Global settings (Ctrl/⌘+,)',closeGlobalSettings:'Close settings (Esc)',actualSize:'Reset canvas zoom to 100%',fitView:'Fit layout overview (C)',
 newBlankCanvas:'Start a new blank canvas',openCanvasFile:'Choose a canvas JSON file',
 cancel:'Cancel editing (Esc)',applyCard:'Place or apply Markdown card (Ctrl/⌘+Enter)',applyMap:'Place or apply Markmap (Ctrl/⌘+Enter)',
 edit:'Edit card (E)',duplicate:'Duplicate card (Ctrl/⌘+D)',copy:'Copy Markdown source',remove:'Delete card (Delete)',
 defaultCardFont:'Default font for new cards',mapFont:'Font for this card',mapColor:'Card color presets',editorCardColor:'Choose card color',
 canvasSearch:'Search titles and content (Ctrl/⌘+F)',edge:'Show navigation tray (B)',
 'nav-wheel':'Wheel zoom sensitivity','nav-scroll':'Vertical and horizontal scroll sensitivity',
 'nav-drag':'Canvas drag sensitivity','nav-pinch':'Touchpad pinch zoom sensitivity','nav-step':'Zoom step for + / − buttons',
 clearHighlight:'Remove selected highlight (Backspace)'
};
for(const [id,label] of Object.entries(BUTTON_HELP)){
 const control=document.getElementById(id);if(control)control.title=label;
}
function ensureHoverHelp(e){
 const control=e.target.closest?.('button,summary,select,input[type="range"],input[type="color"],.custom-select-trigger');
 if(!control||control.title)return;
 const label=control.getAttribute('aria-label')||control.textContent.trim();
 if(label)control.title=label;
}
document.addEventListener('pointerover',ensureHoverHelp);
document.addEventListener('focusin',ensureHoverHelp);
document.querySelectorAll('button,summary,select').forEach(control=>ensureHoverHelp({target:control}));
function updateViewButton(el,type){
 const button=el.querySelector("[data-view]");
 setButtonIcon(button,"flip",type==="map"?"Switch to Markdown (K)":"Switch to Markmap (K)");
 if(button)button.dataset.view=type;
}
async function setAllMapBranches(n,collapsed){
 if(n?.type!=='map')return;
 await n.mapReady;
 const map=n.mapInstance,root=n.mapIndexRoot;
 if(!map||!root||n.type!=='map')return;
 history();
 // Update hidden descendants too, without rebuilding the map or its camera.
 const stack=[root];
 while(stack.length){
  const node=stack.pop();
  if(node.children?.length){node.payload ||= {};node.payload.fold=collapsed?1:0;stack.push(...node.children)}
 }
 n.mapReady=(async()=>{
  await map.setData();rememberMapFolds(n);ConceptTextHighlights.paint(n.el.querySelector('.cardbody'),n.highlights);save();
 })();
 await n.mapReady;
}
function setCardActionIcons(el,type){
 updateViewButton(el,type);
 if(!el.querySelector('.map-branch-controls')){
  const controls=document.createElement('span');controls.className='map-branch-controls';controls.setAttribute('role','group');controls.setAttribute('aria-label','Markmap branches');
  for(const collapsed of [true,false]){
   const button=document.createElement('button');button.type='button';button.dataset.mapFold=collapsed?'collapse':'expand';
   button.innerHTML=collapsed?ICONS.foldVertical:ICONS.unfoldVertical;
   button.title=collapsed?'Collapse all branches (Alt+↑)':'Expand all branches (Alt+↓)';button.setAttribute('aria-label',button.title);
   button.onclick=async()=>{const n=state.notes.find(n=>n.el===el);button.disabled=true;try{await setAllMapBranches(n,collapsed)}catch(error){console.error('Could not update map branches',error)}finally{button.disabled=false}};
   controls.append(button);
  }
  const depth=document.createElement('select');depth.dataset.mapDepth='';depth.setAttribute('aria-label','Fold from level');depth.title='Fold from level (Alt+0–6)';
  depth.append(new Option('Fold from level…',''),new Option('Root only','0'),...Array.from({length:6},(_,i)=>new Option('Level '+(i+1),String(i+1))),new Option('Show all levels','all'));
  depth.onchange=()=>{const n=state.notes.find(n=>n.el===el);if(depth.value!=='')setMapFoldDepth(n,depth.value).catch(error=>console.warn('Map depth',error))};
  controls.append(depth);
  el.querySelector('[data-map-open]').before(controls);
 }
 if(!el.querySelector('[data-map-wrap]')){
  const width=document.createElement('button');width.type='button';width.dataset.mapWrap='';
  width.innerHTML=ICONS.wrapText+'<span>240</span>';
  width.title='Change Markmap label width';width.setAttribute('aria-label','Change Markmap label width');
  width.onclick=event=>changeMapWidth(state.notes.find(n=>n.el===el),event.shiftKey?-1:1,event.ctrlKey||event.metaKey);
  const style=document.createElement('button');style.type='button';style.dataset.mapStyle='';
  style.innerHTML=ICONS.rows3;
  style.title='Change map label style';style.setAttribute('aria-label','Change map label style');
  style.onclick=()=>cycleMapStyle(state.notes.find(n=>n.el===el));
  const layout=document.createElement('button');layout.type='button';layout.dataset.mapLayout='';
  layout.innerHTML=ICONS.layoutDashboard;
  layout.title='Change map layout';layout.setAttribute('aria-label','Change map layout');
  layout.onclick=event=>cycleMapLayout(state.notes.find(n=>n.el===el),event.shiftKey?-1:1);
  el.querySelector('.map-branch-controls').append(layout,width,style);
 }
 const mapOpen=el.querySelector("[data-map-open]");
 setButtonIcon(mapOpen,"mapOpen","Open Markmap in new window (M)");
 mapOpen?.classList.remove("map-only");
 setButtonIcon(el.querySelector("[data-card-open]"),"cardOpen","Open card in new window (O)");
 let pdfButton=el.querySelector("[data-card-pdf]");
 if(!pdfButton){
  pdfButton=document.createElement("button");pdfButton.type="button";pdfButton.dataset.cardPdf="";
  el.querySelector("[data-edit]").before(pdfButton);
  pdfButton.onclick=()=>downloadCardPdf(state.notes.find(n=>n.el===el));
 }
 setButtonIcon(pdfButton,"fileDown","Save card as PDF");
 setButtonIcon(el.querySelector("[data-read-aloud]"),"readAloud","Read aloud (L)");
 el.querySelector("[data-read-aloud]").onclick=()=>readCardAloud(state.notes.find(n=>n.el===el),true);
 setButtonIcon(el.querySelector("[data-edit]"),"pencilLine","Edit card (E)");
 setButtonIcon(el.querySelector("[data-delete]"),"trash2",type==="map"?"Delete map (Delete)":"Delete card (Delete)");
 el.querySelector('[data-map-color]').title='Color presets (Shift+C cycles presets)';
 el.querySelector('[data-font]').title='Card font (V / Shift+V)';
 el.querySelector('[data-size]').title='Text size (1–9, 0); 3 sets the 70% default';
 el.querySelector('.resize.right').title='Drag to resize width ([ / ] also resize)';
}
const LEGACY_MAP_FONTS={modern:"dm-sans",editorial:"lora",geometric:"poppins",humanist:"nunito",mono:"mono",rounded:"nunito",handwritten:"hand-patrick"};
const MAP_PALETTES={
 default:["#747b83","#858d95","#9da5ad","#b7bec5","#d1d6db"],
 purple:["#6846b5","#825fca","#a07fdb","#bca4e8","#d9c9f3"],
 warm:["#b86b32","#d18a45","#dfa76a","#ecc697","#f3dec0"],
 ocean:["#087e8b","#159a9c","#38b2ac","#73c8bd","#a8ddd2"],
 forest:["#39734f","#4e9360","#73aa70","#9bc48a","#c1d9ac"],
 sunset:["#bf4d68","#dc6b66","#eb8e68","#f1b070","#f5d08b"],
 slate:["#475569","#5c6b7d","#788697","#9ba7b2","#c1c8ce"]
};
const CARD_FONT_GROUPS=[
 ["Sans serif",[["dm-sans","DM Sans"],["poppins","Poppins"],["nunito","Nunito"]]],
 ["Serif",[["lora","Lora"],["alegreya","Alegreya"],["slab","Roboto Slab"]]],
 ["Monospace",[["mono","System Mono"],["mono-code","JetBrains Mono"],["mono-fira","Fira Code"],["mono-cascadia-code","Cascadia Code"]]],
 ["Handwritten",[["comic-sans","Comic Sans"],["comic-neue","Comic Neue"],["coming-soon","Coming Soon"],["itim","Itim"],["hand-kalam","Kalam"],["hand-patrick","Patrick Hand"]]]
];
const CARD_FONTS=CARD_FONT_GROUPS.flatMap(([,fonts])=>fonts);
const MAP_FONTS=CARD_FONTS.map(([value])=>value);
let defaultFontPreference="poppins";
function newCardFont(){return defaultFontPreference}
// New and pasted cards use the Global settings default (70%, shortcut 3).
const DEFAULT_CARD_SIZE="70";
const CARD_SIZES=['50','60','70','80','90','100','110','125','140','160'];
let defaultSizePreference=DEFAULT_CARD_SIZE;
function newCardSize(){return defaultSizePreference}
try{const saved=localStorage.getItem('reflatex-default-size');if(CARD_SIZES.includes(saved))defaultSizePreference=saved}catch{}
let defaultThemePreference='slate';
function newCardTheme(){return validCardColor(defaultThemePreference)?defaultThemePreference:randomCardTheme()}
const CODE_FONTS=[
 ['mono','System Mono','ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace'],
 ['mono-code','JetBrains Mono','"JetBrains Mono",Consolas,ui-monospace,monospace'],
 ['mono-fira','Fira Code','"Fira Code",Consolas,ui-monospace,monospace'],
 ['mono-cascadia-code','Cascadia Code','"Cascadia Code",Consolas,ui-monospace,monospace'],
 ['code-roboto','Roboto Mono','"Roboto Mono",Consolas,ui-monospace,monospace'],
 ['code-source','Source Code Pro','"Source Code Pro",Consolas,ui-monospace,monospace'],
 ['code-ibm','IBM Plex Mono','"IBM Plex Mono",Consolas,ui-monospace,monospace']
];
function normalizeCodeFont(font){const value=font==='mono-cascadia'?'mono-cascadia-code':font;return CODE_FONTS.some(([key])=>key===value)?value:'mono'}
function codeFontStack(font=codeFontPreference){return CODE_FONTS.find(([key])=>key===normalizeCodeFont(font))[2]}
let codeFontPreference='mono';
try{codeFontPreference=normalizeCodeFont(localStorage.getItem('reflatex-code-font'))}catch{}
const READING_RULES={
 fontWeight:{value:400,min:300,max:600,step:100,css:'--reading-font-weight',unit:''},
 headingWeight:{value:700,min:500,max:700,step:100,css:'--reading-heading-weight',unit:''},
 letterSpacing:{value:0,min:-.03,max:.08,step:.005,css:'--reading-letter-spacing',unit:'em'},
 lineHeight:{value:1.5,min:1.25,max:1.9,step:.05,css:'--reading-line-height',unit:''},
 paragraphGap:{value:.6,min:.25,max:1.2,step:.05,css:'--reading-paragraph-gap',unit:'em'},
 sectionGap:{value:.95,min:.5,max:1.5,step:.05,css:'--reading-section-gap',unit:''},
 codeLineHeight:{value:1.5,min:1.25,max:1.9,step:.05,css:'--reading-code-line-height',unit:''},
 mapLineWeight:{value:1,min:.5,max:1.8,step:.1,css:'--map-line-weight',unit:''}
};
const readingStyle=Object.fromEntries(Object.entries(READING_RULES).map(([key,rule])=>[key,rule.value]));
function normalizeReadingValue(key,value){
 const rule=READING_RULES[key],number=Number(value);
 if(!Number.isFinite(number))return rule.value;
 const bounded=Math.max(rule.min,Math.min(rule.max,number));
 return Number((rule.min+Math.round((bounded-rule.min)/rule.step)*rule.step).toFixed(3));
}
try{
 const saved=JSON.parse(localStorage.getItem('reflatex-reading')||'{}');
 for(const key of Object.keys(READING_RULES))if(saved[key]!=null)readingStyle[key]=normalizeReadingValue(key,saved[key]);
}catch{}
function readingStyleText(){return Object.entries(READING_RULES).map(([key,rule])=>`${rule.css}:${readingStyle[key]}${rule.unit}`).join(';')+`;--code-font-family:${codeFontStack()}`}
function applyReadingStyles(){
 for(const [key,rule] of Object.entries(READING_RULES)){
  const value=readingStyle[key]+rule.unit;
  if(document.documentElement.style.getPropertyValue(rule.css)!==value)document.documentElement.style.setProperty(rule.css,value);
 }
}
applyReadingStyles();
// Old canvases keep a readable equivalent when a decorative font is retired.
const LEGACY_CARD_FONTS={
 "mono-cascadia":"mono-cascadia-code",
 cinzel:"poppins","mono-typewriter":"mono","mono-azeret":"mono",
 sans:"dm-sans","josefin-sans":"nunito","editorial-serif":"lora","bebas-neue":"poppins",
 "dancing-script":"hand-patrick",sacramento:"hand-patrick",satisfy:"comic-sans","marck-script":"hand-patrick",
 hand:"hand-patrick",caveat:"hand-patrick","hand-caveat":"hand-patrick","hand-script":"hand-patrick",
 "hand-soft":"hand-patrick","hand-bold":"hand-kalam","hand-marker":"hand-kalam",
 "mono-terminal":"mono","mono-inconsolata":"mono-fira","mono-roboto":"mono-code","mono-source":"mono-code","mono-ubuntu":"mono",
 "mono-courier":"mono","mono-dm":"mono","mono-victor":"mono-fira",
 serif:"lora",editorial:"lora",humanist:"nunito",maiandra:"nunito",inter:"dm-sans",
 "nunito-sans":"nunito",manrope:"dm-sans","space-grotesk":"dm-sans",outfit:"poppins",rubik:"dm-sans",archivo:"dm-sans",rounded:"nunito",
 raleway:"dm-sans",quicksand:"nunito","league-spartan":"dm-sans",comfortaa:"nunito",fredoka:"nunito","varela-round":"nunito",
 cormorant:"lora",fraunces:"lora",bodoni:"lora",montserrat:"dm-sans",playfair:"lora",merriweather:"lora",
 oswald:"dm-sans","dm-serif-display":"lora",anton:"poppins",shrikhand:"poppins","abril-fatface":"poppins"
};
const GOOGLE_FONT_SPECS={
 "mono-cascadia-code":["Cascadia+Code","wght@300;400;500;600;700"],
 "code-roboto":["Roboto+Mono","wght@400"],"code-source":["Source+Code+Pro","wght@400"],"code-ibm":["IBM+Plex+Mono","wght@400"],
 "mono-code":["JetBrains+Mono","wght@300;400;500;600;700"],"mono-fira":["Fira+Code","wght@300;400;500;600;700"],
 "dm-sans":["DM+Sans","wght@300;400;500;600;700"],poppins:["Poppins","wght@300;400;500;600;700"],nunito:["Nunito","wght@300;400;500;600;700"],
 slab:["Roboto+Slab","wght@300;400;500;600;700"],lora:["Lora","wght@400;500;600;700"],alegreya:["Alegreya","wght@400;500;600;700"],
 "comic-neue":["Comic+Neue","wght@300;400;700"],"coming-soon":["Coming+Soon","wght@400"],itim:["Itim","wght@400"],
 "hand-kalam":["Kalam","wght@300;400;700"],"hand-patrick":["Patrick+Hand","wght@400"]
};
function googleFontStylesheetUrl(font){
 const key=fontResourceKey(font),spec=GOOGLE_FONT_SPECS[key];
 return spec?`https://fonts.googleapis.com/css2?family=${spec[0]}:${spec[1]}&display=swap`:"";
}
function fontResourceKey(font){return CODE_FONTS.some(([key])=>key===font)?font:normalizeCardFont(font)}
const cardFontLoads=new Map();
function ensureFontLoaded(font){
 const key=fontResourceKey(font),href=googleFontStylesheetUrl(key);
 if(!href)return Promise.resolve();
 if(cardFontLoads.has(key))return cardFontLoads.get(key);
 const link=document.createElement("link");
 link.id=`card-font-${key}`;link.rel="stylesheet";link.dataset.cardFont=key;link.href=href;
 const loaded=new Promise(resolve=>{
  link.onload=async()=>{
   try{
    const family=(CODE_FONTS.some(([value])=>value===key)?codeFontStack(key):mapFontStack(key)).split(",")[0];
    await Promise.all([document.fonts.load(`400 18px ${family}`),document.fonts.load(`700 28px ${family}`)]);
   }catch{}
   resolve();
  };
  link.onerror=()=>resolve();
 });
 cardFontLoads.set(key,loaded);
 document.head.appendChild(link);
 return loaded;
}

function normalizeCardFont(font){
 const value=LEGACY_CARD_FONTS[font]||LEGACY_MAP_FONTS[font]||font;
 return CARD_FONTS.some(([key])=>key===value)?value:"mono";
}

function normalizeMapFont(font){
 return normalizeCardFont(font);
}
function createCardFontGroups(){
 return CARD_FONT_GROUPS.map(([label,fonts])=>{
  const group=document.createElement("optgroup");group.label=label;
  group.append(...fonts.map(([value,name])=>new Option(name,value)));
  return group;
 });
}
function mapFontStack(font){
 const stacks={
  mono:'ui-monospace,SFMono-Regular,Consolas,monospace',
  "mono-code":'"JetBrains Mono","Cascadia Code","Fira Code",Consolas,ui-monospace,monospace',
  "mono-fira":'"Fira Code",ui-monospace,Consolas,monospace',
  "mono-cascadia-code":'"Cascadia Code",Consolas,ui-monospace,monospace',
  "dm-sans":'"DM Sans",ui-sans-serif,system-ui,sans-serif',poppins:'"Poppins",ui-sans-serif,system-ui,sans-serif',
  nunito:'"Nunito",ui-sans-serif,system-ui,sans-serif',
  slab:'"Roboto Slab",Georgia,serif',lora:'"Lora",Georgia,serif',alegreya:'"Alegreya",Georgia,serif',
  "comic-sans":'"Comic Sans MS","Comic Sans",cursive',"comic-neue":'"Comic Neue","Comic Sans MS",cursive',
  "coming-soon":'"Coming Soon","Comic Sans MS",cursive',itim:'"Itim","Comic Sans MS",cursive',
  "hand-kalam":'"Kalam",cursive',"hand-patrick":'"Patrick Hand",cursive'
 };
 return stacks[normalizeMapFont(font)]||stacks["dm-sans"];
}
function applyMapFont(n,font=n.mapFont){
 const value=normalizeCardFont(font);
 n.font=value;n.mapFont=value;
 ensureFontLoaded(value);
 if(n.el){
  n.el.dataset.font=value;n.el.dataset.mapFont=value;
  n.el.style.setProperty("--card-font-family",mapFontStack(value));
  n.el.style.setProperty("--map-font-family",mapFontStack(value));
 }
}

function populateCardFontSelect(el,font){
 const selectEl=el.querySelector("[data-font]");
 selectEl.replaceChildren(...createCardFontGroups());
 selectEl.value=normalizeCardFont(font);
 syncCardSelect(selectEl);
 ensureFontLoaded(selectEl.value);
}
function applyCardFont(n,font=n.font){
 n.font=normalizeCardFont(font);
 n.mapFont=n.font;
 ensureFontLoaded(n.font);
 if(n.el){
  n.el.dataset.font=n.font;
  n.el.dataset.mapFont=n.font;
  n.el.style.setProperty("--card-font-family",mapFontStack(n.font));
  n.el.style.setProperty("--map-font-family",mapFontStack(n.font));
 }
 if(n.mapInstance)syncMapAppearance(n);
 if(readingScrollCard===n.el)refreshReadingScroll(n);
 ensureFontLoaded(n.font).then(()=>{if(readingScrollCard===n.el)refreshReadingScroll(n)});
}

let activeCardMenu=null;
let cardMenuId=0;
function syncCardSelect(select){
 if(select?.matches('[data-map-color],#mapColor')){
  const neutral=select.querySelector('option[value="default"]');
  if(neutral)neutral.textContent=document.body.classList.contains('dark')?'Midnight':'White';
 }

 const wrap=select?.closest(".custom-select");
 if(!wrap)return;
 const option=select.selectedOptions[0];
 const trigger=wrap.querySelector(".custom-select-trigger");
 if(trigger){
  const label=option?.textContent||select.value||select.getAttribute("aria-label")||"Select";
  trigger.querySelector(".custom-select-label").textContent=label;
  trigger.setAttribute("aria-label",`${select.getAttribute("aria-label")||"Option"}: ${label}`);
 }
 wrap.querySelectorAll(".custom-select-option").forEach(item=>{
  const selected=item.dataset.value===select.value;
  item.setAttribute("aria-selected",String(selected));
  item.classList.toggle("is-selected",selected);
 });
}
function closeCardMenu(restoreFocus=false){
 if(!activeCardMenu)return;
 const {wrap,trigger}=activeCardMenu;
 activeCardMenu.fontObserver?.disconnect();
 activeCardMenu.menu.remove();
 trigger.setAttribute("aria-expanded","false");
 wrap.classList.remove("menu-open");
 activeCardMenu=null;
 if(restoreFocus)trigger.focus();
}
function placeCardMenu(menu,trigger){
 const rect=trigger.getBoundingClientRect();
 const gap=6,margin=8;
 const below=innerHeight-rect.bottom-margin;
 const above=rect.top-margin;
 const placeAbove=below<210&&above>below;
 const available=placeAbove?above:below;
 const height=Math.min(menu.scrollHeight,280,Math.max(100,available-gap));
 menu.style.maxHeight=`${height}px`;
 menu.style.minWidth=`${Math.max(154,rect.width)}px`;
 menu.style.left=`${Math.max(margin,Math.min(rect.left,innerWidth-margin-menu.offsetWidth))}px`;
 menu.style.top=placeAbove?`${Math.max(margin,rect.top-gap-height)}px`:`${Math.min(innerHeight-margin-height,rect.bottom+gap)}px`;
}
function openCardMenu(wrap){
 if(activeCardMenu?.wrap===wrap){closeCardMenu();return}
 closeCardMenu();
 const select=wrap.querySelector("select"),trigger=wrap.querySelector(".custom-select-trigger");
 const menu=document.createElement("div");
 menu.className="custom-select-menu";menu.id=`card-select-menu-${++cardMenuId}`;
 menu.setAttribute("role","listbox");menu.setAttribute("aria-label",select.getAttribute("aria-label")||"Choose an option");
 const card=wrap.closest(".card");
 if(card){
  const styles=getComputedStyle(card);
  menu.style.setProperty("--menu-accent",styles.getPropertyValue(document.body.classList.contains("dark")?"--card-accent-dark":"--card-accent").trim()||"#3e7c77");
 }
 let previousGroup="";
 for(const option of select.options){
  const group=option.parentElement?.tagName==="OPTGROUP"?option.parentElement.label:"";
  if(group&&group!==previousGroup){
   const heading=document.createElement("div");heading.className="custom-select-group";
   heading.setAttribute("role","presentation");heading.textContent=group;menu.appendChild(heading);
  }
  previousGroup=group;
  const item=document.createElement("button");
  item.type="button";item.className="custom-select-option";item.setAttribute("role","option");
  item.dataset.value=option.value;item.textContent=option.textContent;
  if(select.matches("[data-font],#mapFont")){
   const warm=()=>ensureFontLoaded(option.value);
   item.addEventListener("pointerenter",warm,{once:true});
   item.addEventListener("focus",warm,{once:true});
  }
  item.setAttribute("aria-selected",String(option.value===select.value));
  item.classList.toggle("is-selected",option.value===select.value);
  item.addEventListener("click",()=>{
   select.value=option.value;
   select.dispatchEvent(new Event("change",{bubbles:true}));
   syncCardSelect(select);closeCardMenu();trigger.focus();
  });
  menu.appendChild(item);
 }
 if(select.matches('[data-map-color],#mapColor')){
  const custom=document.createElement('button');custom.type='button';custom.className='custom-select-option';custom.dataset.value='custom';custom.textContent='Custom color…';custom.setAttribute('role','option');custom.onclick=()=>openCardColorPicker(state.notes.find(n=>n.el===card)||null,trigger);menu.append(custom);
 }
 document.body.appendChild(menu);
 trigger.setAttribute("aria-expanded","true");trigger.setAttribute("aria-controls",menu.id);
 wrap.classList.add("menu-open");
 activeCardMenu={wrap,trigger,menu};
 placeCardMenu(menu,trigger);
 const current=menu.querySelector('[aria-selected="true"]')||menu.firstElementChild;
 current?.focus({preventScroll:true});
 current?.scrollIntoView({block:"nearest"});
 if(select.matches("[data-font],#mapFont")&&window.IntersectionObserver){
  const observer=new IntersectionObserver(entries=>{
   for(const entry of entries)if(entry.isIntersecting){ensureFontLoaded(entry.target.dataset.value);observer.unobserve(entry.target)}
  },{root:menu});
  for(const item of menu.querySelectorAll(".custom-select-option"))observer.observe(item);
  activeCardMenu.fontObserver=observer;
 }
 menu.addEventListener("keydown",e=>{
  const options=[...menu.querySelectorAll(".custom-select-option")];
  const index=options.indexOf(document.activeElement);
  let next=null;
  if(e.key==="ArrowDown")next=options[(index+1)%options.length];
  else if(e.key==="ArrowUp")next=options[(index-1+options.length)%options.length];
  else if(e.key==="Home")next=options[0];
  else if(e.key==="End")next=options.at(-1);
  else if(e.key==="Escape"){e.preventDefault();closeCardMenu(true);return}
  else if(e.key==="Tab"){closeCardMenu();return}
  if(next){e.preventDefault();next.focus();next.scrollIntoView({block:"nearest"})}
 });
}
function enhanceCustomSelect(select){
  if(select.closest(".custom-select"))return;
  const wrap=document.createElement("div");
  wrap.className=`custom-select ${select.className}`;
  wrap.dataset.control=select.hasAttribute('data-map-depth')?'map-depth':select.hasAttribute("data-view")?"view":(select.hasAttribute("data-map-color")||select.id==="mapColor")?"theme":(select.hasAttribute("data-map-font")||select.id==="mapFont")?"map-font":select.hasAttribute("data-font")?"font":"size";
  const trigger=document.createElement("button");
  trigger.type="button";trigger.className="custom-select-trigger";
  trigger.setAttribute("aria-haspopup","listbox");trigger.setAttribute("aria-expanded","false");
  trigger.title=select.title||select.getAttribute("aria-label")||"Choose an option";
  trigger.innerHTML='<span class="custom-select-label"></span><svg class="custom-select-chevron" viewBox="0 0 12 12" aria-hidden="true"><path d="m3 4.5 3 3 3-3"/></svg>';
  trigger.addEventListener("click",()=>openCardMenu(wrap));
  trigger.addEventListener("keydown",e=>{
   if(["ArrowDown","ArrowUp","Enter"," "].includes(e.key)){
    e.preventDefault();openCardMenu(wrap);
   }
  });
  select.classList.add("native-card-select");select.tabIndex=-1;select.setAttribute("aria-hidden","true");
  select.addEventListener("change",()=>syncCardSelect(select));
  select.before(wrap);wrap.append(trigger,select);
  syncCardSelect(select);
}
function enhanceCardSelects(card){
 card.querySelectorAll(".cardactions select").forEach(enhanceCustomSelect);
}
document.addEventListener("click",e=>{
 if(activeCardMenu&&!activeCardMenu.menu.contains(e.target)&&!activeCardMenu.wrap.contains(e.target))closeCardMenu();
});
window.addEventListener("resize",()=>{if(activeCardMenu)placeCardMenu(activeCardMenu.menu,activeCardMenu.trigger)});
$('#editorCardColor').onchange=e=>setColorPreset($('#mapColor'),e.target.value);
$('#mapColor').addEventListener('change',()=>{$('#editorCardColor').value=cardColorValue($('#mapColor').value)});
const editorMapFont=$("#mapFont");
editorMapFont.replaceChildren(...createCardFontGroups());
const globalSettings=$("#globalSettings"),settingsButton=$("#settings"),defaultCardFont=$("#defaultCardFont");
try{const saved=localStorage.getItem("reflatex-default-font");if(saved)defaultFontPreference=normalizeCardFont(saved)}catch{}
defaultCardFont.replaceChildren(...createCardFontGroups());
defaultCardFont.value=defaultFontPreference;
ensureFontLoaded(defaultFontPreference);
defaultCardFont.addEventListener("change",()=>{
 defaultFontPreference=normalizeCardFont(defaultCardFont.value);
 try{localStorage.setItem("reflatex-default-font",defaultFontPreference)}catch{}
 ensureFontLoaded(defaultFontPreference);
});
const defaultCardSize=$("#defaultCardSize");
defaultCardSize.value=defaultSizePreference;
defaultCardSize.addEventListener("change",()=>{
 defaultSizePreference=CARD_SIZES.includes(defaultCardSize.value)?defaultCardSize.value:DEFAULT_CARD_SIZE;
 try{localStorage.setItem("reflatex-default-size",defaultSizePreference)}catch{}
});
const defaultCardTheme=$("#defaultCardTheme"),defaultCardThemeColor=$("#defaultCardThemeColor");
try{const saved=localStorage.getItem('reflatex-default-theme');if(validCardColor(saved))defaultThemePreference=saved==='default'?'slate':saved;else if(saved==='random')defaultThemePreference='slate'}catch{}
function refreshDefaultTheme(){
 const custom=/^#[0-9a-f]{6}$/i.test(defaultThemePreference);
 defaultCardTheme.value=custom?'custom':defaultThemePreference;
 defaultCardThemeColor.closest('label').hidden=!custom;
 if(custom)defaultCardThemeColor.value=defaultThemePreference;
}
function saveDefaultTheme(){
 refreshDefaultTheme();
 try{localStorage.setItem('reflatex-default-theme',defaultThemePreference)}catch{}
}
refreshDefaultTheme();
defaultCardTheme.addEventListener('change',()=>{
 defaultThemePreference=defaultCardTheme.value==='custom'?defaultCardThemeColor.value:defaultCardTheme.value;saveDefaultTheme();
});
defaultCardThemeColor.addEventListener('input',()=>{defaultThemePreference=defaultCardThemeColor.value;saveDefaultTheme()});
const defaultMapLayoutControl=$('#defaultMapLayout'),defaultMapNodeThemeControl=$('#defaultMapNodeTheme'),mapBranchEffect=$('#mapBranchEffect'),defaultMapWeight=$('#defaultMapWeight'),defaultMapSpacingControl=$('#defaultMapSpacing');
defaultMapLayoutControl.value=defaultMapLayout;defaultMapNodeThemeControl.value=defaultMapNodeTheme;mapBranchEffect.value=mapBranchEffectPreference;
defaultMapWeight.value=readingStyle.mapLineWeight;defaultMapSpacingControl.value=defaultMapSpacing;
const updateRangeFill=control=>{const min=Number(control.min)||0,max=Number(control.max)||100,value=Number(control.value)||0;control.style.setProperty('--range-fill',`${Math.max(0,Math.min(100,(value-min)/(max-min)*100))}%`)};
const refreshMapDefaultValues=()=>{$('#defaultMapWeightValue').textContent=`${readingStyle.mapLineWeight.toFixed(1)}×`;$('#defaultMapSpacingValue').textContent=`${defaultMapSpacing}px`;updateRangeFill(defaultMapWeight);updateRangeFill(defaultMapSpacingControl)};refreshMapDefaultValues();
defaultMapLayoutControl.addEventListener('change',()=>{defaultMapLayout=defaultMapLayoutControl.value;try{localStorage.setItem('reflatex-map-layout',defaultMapLayout)}catch{}});
defaultMapNodeThemeControl.addEventListener('change',()=>{defaultMapNodeTheme=defaultMapNodeThemeControl.value;try{localStorage.setItem('reflatex-map-node-theme',defaultMapNodeTheme)}catch{}});
mapBranchEffect.addEventListener('change',()=>{mapBranchEffectPreference=mapBranchEffect.value;try{localStorage.setItem('reflatex-map-branch-effect',mapBranchEffectPreference)}catch{}state.notes.filter(n=>n.type==='map').forEach(syncMapAppearance)});
defaultMapWeight.addEventListener('input',()=>{readingStyle.mapLineWeight=normalizeReadingValue('mapLineWeight',defaultMapWeight.value);document.documentElement.style.setProperty('--map-line-weight',readingStyle.mapLineWeight);refreshMapDefaultValues()});
defaultMapWeight.addEventListener('change',saveReadingStyle);
defaultMapSpacingControl.addEventListener('input',()=>{defaultMapSpacing=Number(defaultMapSpacingControl.value);refreshMapDefaultValues();state.notes.filter(n=>n.type==='map').forEach(n=>queueMapAppearance(n))});
defaultMapSpacingControl.addEventListener('change',()=>{try{localStorage.setItem('reflatex-map-spacing',String(defaultMapSpacing))}catch{}});
const codeBlockFont=$("#codeBlockFont");
codeBlockFont.replaceChildren(...CODE_FONTS.map(([value,name])=>new Option(name,value)));
codeBlockFont.value=codeFontPreference;
function applyCodeFont(){
 document.documentElement.style.setProperty('--code-font-family',codeFontStack());
 ensureFontLoaded(codeFontPreference);
}
applyCodeFont();
codeBlockFont.addEventListener('change',()=>{
 codeFontPreference=normalizeCodeFont(codeBlockFont.value);applyCodeFont();syncMapAppearance();readingSession.rows=[];refreshActiveReadingScroll();
 try{localStorage.setItem('reflatex-code-font',codeFontPreference)}catch{}
});
let readingStyleFrame=0;
const readingControls=new Map();
function queueReadingStyle(){
 if(readingStyleFrame)return;
 readingStyleFrame=requestAnimationFrame(()=>{
  readingStyleFrame=0;applyReadingStyles();syncMapAppearance();readingSession.rows=[];refreshActiveReadingScroll();
 });
}
function saveReadingStyle(){try{localStorage.setItem('reflatex-reading',JSON.stringify(readingStyle))}catch{}}
const READING_PRESETS={
 balanced:{font:'poppins',codeFont:'mono',fontWeight:400,headingWeight:700,letterSpacing:0,lineHeight:1.5,paragraphGap:.6,sectionGap:.95,codeLineHeight:1.5},
 airy:{font:'nunito',codeFont:'mono-fira',fontWeight:300,headingWeight:600,letterSpacing:.015,lineHeight:1.75,paragraphGap:1,sectionGap:1.35,codeLineHeight:1.65},
 editorial:{font:'lora',codeFont:'mono-code',fontWeight:500,headingWeight:700,letterSpacing:.025,lineHeight:1.6,paragraphGap:.8,sectionGap:1.2,codeLineHeight:1.55},
 compact:{font:'dm-sans',codeFont:'mono',fontWeight:400,headingWeight:700,letterSpacing:-.01,lineHeight:1.35,paragraphGap:.35,sectionGap:.65,codeLineHeight:1.35},
 poetic:{font:'alegreya',codeFont:'mono-fira',fontWeight:300,headingWeight:600,letterSpacing:.03,lineHeight:1.85,paragraphGap:1.1,sectionGap:1.45,codeLineHeight:1.7},
 studio:{font:'mono-code',codeFont:'mono-code',fontWeight:400,headingWeight:700,letterSpacing:-.005,lineHeight:1.45,paragraphGap:.55,sectionGap:.9,codeLineHeight:1.45},
 slab:{font:'slab',codeFont:'mono-cascadia-code',fontWeight:400,headingWeight:700,letterSpacing:0,lineHeight:1.5,paragraphGap:.65,sectionGap:1,codeLineHeight:1.5},
 playful:{font:'comic-neue',codeFont:'mono',fontWeight:400,headingWeight:700,letterSpacing:.005,lineHeight:1.6,paragraphGap:.7,sectionGap:1.05,codeLineHeight:1.55},
 handwritten:{font:'hand-kalam',codeFont:'mono-fira',fontWeight:400,headingWeight:700,letterSpacing:.01,lineHeight:1.65,paragraphGap:.75,sectionGap:1.1,codeLineHeight:1.6},
 codebook:{font:'mono-fira',codeFont:'mono-cascadia-code',fontWeight:400,headingWeight:700,letterSpacing:-.01,lineHeight:1.4,paragraphGap:.45,sectionGap:.8,codeLineHeight:1.4}
};
function activeReadingPreset(){
 for(const [name,preset] of Object.entries(READING_PRESETS)){
  const styles=Object.entries(preset).filter(([key])=>READING_RULES[key]).every(([key,value])=>readingStyle[key]===normalizeReadingValue(key,value));
  if(styles&&defaultFontPreference===preset.font&&codeFontPreference===preset.codeFont)return name;
 }
 return null;
}
function refreshReadingPresetUI(){
 const active=activeReadingPreset();
 for(const button of document.querySelectorAll('#readingPresets [data-preset]'))button.setAttribute('aria-pressed',String(button.dataset.preset===active));
}
function applyReadingPreset(name){
 const preset=READING_PRESETS[name];if(!preset)return;
 for(const [key,value] of Object.entries(preset))if(READING_RULES[key])readingStyle[key]=normalizeReadingValue(key,value);
 if(preset.font){
  defaultFontPreference=normalizeCardFont(preset.font);
  defaultCardFont.value=defaultFontPreference;ensureFontLoaded(defaultFontPreference);
  try{localStorage.setItem('reflatex-default-font',defaultFontPreference)}catch{}
  for(const note of state.notes)if(note.type!=='map'){
   note.font=defaultFontPreference;applyCardFont(note,defaultFontPreference);
   const select=note.el?.querySelector('[data-font]');if(select)select.value=defaultFontPreference;
  }
 }
 if(preset.codeFont){
  codeFontPreference=normalizeCodeFont(preset.codeFont);codeBlockFont.value=codeFontPreference;applyCodeFont();
  try{localStorage.setItem('reflatex-code-font',codeFontPreference)}catch{}
 }
 refreshReadingControls();refreshReadingPresetUI();queueReadingStyle();saveReadingStyle();save();
}
for(const button of document.querySelectorAll('#readingPresets [data-preset]')){
 const preset=READING_PRESETS[button.dataset.preset];
 if(preset)button.style.setProperty('--preset-font',mapFontStack(preset.font));
 button.addEventListener('click',()=>applyReadingPreset(button.dataset.preset));
}
function refreshReadingControls(){
 for(const [key,{control,output}] of readingControls){
  control.value=readingStyle[key];
  if(output)output.textContent=key==='letterSpacing'?`${readingStyle[key]>0?'+':''}${readingStyle[key]}em`:key==='paragraphGap'||key==='sectionGap'?readingStyle[key]+'em':key==='mapLineWeight'?readingStyle[key]+'×':String(readingStyle[key]);
 }
 refreshReadingPresetUI();
}
for(const control of globalSettings.querySelectorAll('[data-reading]')){
 const key=control.dataset.reading,output=globalSettings.querySelector(`[data-reading-value="${key}"]`);
 readingControls.set(key,{control,output});
 const update=e=>{
  readingStyle[key]=normalizeReadingValue(key,control.value);control.value=readingStyle[key];updateRangeFill(control);refreshReadingControls();queueReadingStyle();
  if(e.type==='change')saveReadingStyle();
 };
 control.addEventListener('input',update);control.addEventListener('change',update);
}
 refreshReadingControls();for(const {control} of readingControls.values())updateRangeFill(control);
$('#resetReadingStyle').onclick=()=>{
 for(const [key,rule] of Object.entries(READING_RULES))readingStyle[key]=rule.value;
 codeFontPreference='mono';codeBlockFont.value=codeFontPreference;applyCodeFont();
 defaultFontPreference='poppins';defaultCardFont.value=defaultFontPreference;ensureFontLoaded(defaultFontPreference);
 try{localStorage.removeItem('reflatex-code-font')}catch{}
 refreshReadingControls();queueReadingStyle();saveReadingStyle();
};
function closeGlobalSettings(){
 globalSettings.hidden=true;settingsButton.setAttribute("aria-expanded","false");
 settingsButton.focus({preventScroll:true});showControls();
}
function toggleGlobalSettings(){
 if(!globalSettings.hidden){closeGlobalSettings();return}
 globalSettings.querySelectorAll('details.settings-section').forEach(section=>{section.open=false});
 closeCardMenu();globalSettings.hidden=false;settingsButton.setAttribute("aria-expanded","true");
 showControls();($("#defaultSettings").open?defaultCardFont:$("#defaultSettings summary")).focus({preventScroll:true});
}
settingsButton.onclick=toggleGlobalSettings;
$("#closeGlobalSettings").onclick=closeGlobalSettings;
document.addEventListener("pointerdown",e=>{
 if(!globalSettings.hidden&&!globalSettings.contains(e.target)&&!settingsButton.contains(e.target))closeGlobalSettings();
});

editor.querySelectorAll(".map-options select").forEach(enhanceCustomSelect);

function showControls(){
 document.body.classList.remove("controls-hidden");
 state.controlsVisible=true;
 clearTimeout(state.hideTimer);state.hideTimer=0;
}
function wakeControls(){showControls()}
document.querySelectorAll(".toolbar,.zoom,.editor,#globalSettings").forEach(panel=>{
 panel.addEventListener("pointerenter",showControls);
 panel.addEventListener("focusin",showControls);
});
function safeMarkdown(md){
 let out;
 try{
   out=window.marked?marked.parse(md):`<p>${escapeHtml(md)}</p>`;
 }catch{out=`<p>${escapeHtml(md)}</p>`}
 try{if(window.DOMPurify)out=DOMPurify.sanitize(out)}catch{}
 const content=document.createElement('template');content.innerHTML=out;
 content.content.querySelectorAll('a[href]').forEach(link=>{link.target='_blank';link.rel='noopener noreferrer'});
 content.content.querySelectorAll('img').forEach(image=>{image.referrerPolicy='no-referrer-when-downgrade'});
 return content.innerHTML;
}
world.addEventListener('click',e=>{
 const link=e.target.closest('a[href]');
 if(link){link.setAttribute('target','_blank');link.setAttribute('rel','noopener noreferrer')}
},true);
function publicImageUrl(value){
 try{
  const url=new URL(value);
  if(!["http:","https:"].includes(url.protocol))return "";
  if(/\.(?:html?|php|aspx?|jsp)$/i.test(url.pathname)&&!/(?:image|photo|pic|thumb|img|media|file)/i.test(url.search))return "";
  const imageExt=/\.(?:avif|bmp|gif|jpe?g|png|svg|webp|tiff?|ico)$/i;
  const imageHosts=['images.unsplash.com','images.pexels.com','cdn.pixabay.com','i.imgur.com','i.redd.it','upload.wikimedia.org','raw.githubusercontent.com','media.githubusercontent.com','res.cloudinary.com','images.ctfassets.net','cdn.jsdelivr.net','drive.google.com','lh3.googleusercontent.com','firebasestorage.googleapis.com'];
  const direct=imageExt.test(url.pathname)||imageExt.test(url.search)||imageHosts.some(host=>url.hostname===host||url.hostname.endsWith('.'+host))
   ||/(?:^|\/)(?:image|images|photo|photos|img|pics|media|thumb|thumbnail|assets?)(?:\/|$)/i.test(url.pathname);
  return direct?url.href:"";
 }catch{return ""}
}
function escapeHtml(s){
 return String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function showRuntimeError(message){
 const emptyMessage=$("#empty");
 if(emptyMessage){
  emptyMessage.innerHTML=`<div><b>ConceptCards could not start</b><span>${escapeHtml(message)}</span></div>`;
  emptyMessage.style.display="grid";
 }
 console.error("ConceptCards:",message);
}
function normalizeEscapedLatex(s){
  let text=String(s);

  /*
   * AI/chat exports sometimes escape LaTeX delimiters:
   *   \\( ... \\)  -> \( ... \)
   *   \\[ ... \\]  -> \[ ... \]
   *
   * They may also escape commands:
   *   \\frac -> \frac
   *   \\lambda -> \lambda
   *
   * Only collapse a DOUBLE backslash when it is clearly LaTeX syntax.
   * Genuine LaTeX line breaks `\\` are preserved.
   */
  text=text
    .replace(/\\\\(?=\(|\))/g,"\\")
    .replace(/\\\\(?=\[|\])/g,"\\");

  // Inside probable LaTeX regions, normalize doubled command slashes.
  // This deliberately excludes a bare `\\` so matrix/line-break syntax survives.
  text=text.replace(
    /(?:\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]|\$\$[\s\S]*?\$\$)/g,
    region=>region.replace(/\\\\(?=[A-Za-z])/g,"\\")
  );

  // Also support common AI output where a whole math command was escaped
  // but delimiters are already correct, e.g. \(\\frac{a}{b}\).
  text=text.replace(
    /\\\(([\s\S]*?)\\\)/g,
    (_,body)=>`\\(${body.replace(/\\\\(?=[A-Za-z])/g,"\\")}\\)`
  );
  text=text.replace(
    /\\\[([\s\S]*?)\\\]/g,
    (_,body)=>`\\[${body.replace(/\\\\(?=[A-Za-z])/g,"\\")}\\]`
  );
  text=text.replace(
    /\$\$([\s\S]*?)\$\$/g,
    (_,body)=>`$$${body.replace(/\\\\(?=[A-Za-z])/g,"\\")}$$`
  );

  return text;
}

function normalizeBareMath(s){
  const atom=String.raw`(?:`+
    String.raw`[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9{}]+)?(?:\([^()\n]*\))?`+
    String.raw`|\[[A-Za-z0-9_,\s]+\]`+
    String.raw`|[⟨⟩α-ωΑ-ΩλμσΣπ∞√]`+
  String.raw`)`;

  const operator=String.raw`(?:=|≈|≃|≅|≥|≤|≠|∝|:=|→|←)`;

  const mathCue=/(?:\^|_[A-Za-z0-9{]|\\(?:frac|dfrac|tfrac|sqrt|sum|prod|log|ln|sin|cos|tan|lim|infty|alpha|beta|gamma|lambda|mu|sigma|pi)|[×÷±∑∫√∞≈≤≥≠∝]|[A-Za-z]\([^)\n]+\)|\[[A-Za-z0-9_,\s]+\])/;

  function symbols(expr){
    return expr
      .replace(/×/g,"\\times ")
      .replace(/÷/g,"\\div ")
      .replace(/±/g,"\\pm ")
      .replace(/≈/g,"\\approx ")
      .replace(/≃/g,"\\simeq ")
      .replace(/≅/g,"\\cong ")
      .replace(/≥/g,"\\ge ")
      .replace(/≤/g,"\\le ")
      .replace(/≠/g,"\\ne ")
      .replace(/∝/g,"\\propto ")
      .replace(/∞/g,"\\infty ")
      .replace(/√\s*\(([^()\n]+)\)/g,"\\sqrt{$1}")
      .replace(/Σ/g,"\\Sigma ")
      .replace(/∑/g,"\\sum ")
      .replace(/∫/g,"\\int ")
      .replace(/α/g,"\\alpha ")
      .replace(/β/g,"\\beta ")
      .replace(/γ/g,"\\gamma ")
      .replace(/δ/g,"\\delta ")
      .replace(/λ/g,"\\lambda ")
      .replace(/μ/g,"\\mu ")
      .replace(/σ/g,"\\sigma ")
      .replace(/π/g,"\\pi ")
      .replace(/⟨/g,"\\langle ")
      .replace(/⟩/g,"\\rangle ");
  }

  function transformLine(line){
    if(!line.trim())return line;

    // Exceptions: Markdown structure, URLs, code-ish lines and table rows.
    if(/^\s*(?:#{1,6}\s|>|```|~~~|\|)/.test(line))return line;
    if(/^\s*(?:https?:\/\/|www\.)/.test(line))return line;
    if(/^\s{4,}\S/.test(line))return line;

    const prefixMatch=/^(\s*(?:[-*+]\s+|\d+[.)]\s+))/.exec(line);
    const prefix=prefixMatch?prefixMatch[1]:"";
    const body=prefix?line.slice(prefix.length):line;

    const rx=new RegExp(`(${atom}\\s*${operator}\\s*)`,"g");
    let out="",pos=0,match;

    while((match=rx.exec(body))){
      const start=match.index;
      const before=body.slice(0,start);

      // Don't touch an expression already inside explicit math.
      const dollarCount=(before.match(/(?<!\\)\$/g)||[]).length;
      if(dollarCount%2===1)continue;

      let rest=body.slice(start+match[0].length);
      let depth=0,end=rest.length;

      for(let i=0;i<rest.length;i++){
        const c=rest[i];
        if(c==="("||c==="["||c==="{")depth++;
        else if(c===")"||c==="]"||c==="}")depth=Math.max(0,depth-1);

        if(depth===0){
          if(/[.!?]/.test(c)&&/\s/.test(rest[i+1]||"")){
            end=i;break;
          }
          if(i>5 && /^\s+(?:for|where|with|which|that|this|the|is|are|means|represents|denotes|and|or|but)\b/i.test(rest.slice(i))){
            end=i;break;
          }
        }
      }

      let expr=(match[0]+rest.slice(0,end)).trim();
      if(expr.length<4||expr.length>260||!mathCue.test(expr))continue;

      expr=expr.replace(/[,:;]\s*$/,"").trim();
      out+=body.slice(pos,start);
      out+=`\\(${symbols(expr)}\\)`;
      pos=start+expr.length;
      rx.lastIndex=pos;
    }

    return prefix+out+body.slice(pos);
  }

  return s.split("\n").map(transformLine).join("\n");
}

function looksLikeMathBlock(code){
  const s=String(code).trim();
  if(/^\s*(?:\/\/|\/\*|(?:const|let|var|function|return|import|export|class|def|print|if|for|while)\b)/m.test(s))return false;

  // A fenced block is treated as mathematical content when it contains
  // explicit LaTeX display/inline delimiters or several strong LaTeX cues.
  // Ordinary programming blocks remain untouched.
  const hasDelimiter =
    /(?:\\\\)?\\\[[\s\S]*?(?:\\\\)?\\\]/.test(s) ||
    /(?:\\\\)?\\\([\s\S]*?(?:\\\\)?\\\)/.test(s) ||
    /\$\$[\s\S]*?\$\$/.test(s);

  const latexCommands =
    /\\(?:frac|dfrac|tfrac|begin|end|text|mathbf|mathrm|operatorname|sum|prod|int|infty|alpha|beta|gamma|lambda|mu|sigma|pi|deg|quad|left|right|cdot|times|cases)\b/.test(s);

  const matrixCues =
    /\\begin\s*\{(?:cases|matrix|pmatrix|bmatrix|aligned|array)\}/.test(s);

  if(hasDelimiter && (latexCommands || matrixCues)) return true;

  // Also catch AI output where a complete equation was accidentally put
  // between triple backticks without explicit $ delimiters.
  const equationLines=s.split(/\n+/).filter(Boolean);
  const equationCount=equationLines.filter(line=>
    /(?:=|≈|≤|≥|≠|∝)/.test(line) &&
    /(?:\^|_|\\[A-Za-z]+|[A-Za-z]\([^)]*\)|[×÷∑∫√∞])/.test(line)
  ).length;

  return equationLines.length>0 &&
         equationCount/equationLines.length>=0.7 &&
         /\\[A-Za-z]+/.test(s);
}

function renderMathBlockSource(code){
  let s=normalizeEscapedLatex(String(code).trim());

  // If the whole accidental code block is a LaTeX display, use its source.
  // If it contains a mix of explanatory text and LaTeX, wrap the complete
  // block as display math only when it is clearly equation-oriented.
  if(!/(?:\$\$|\\\[|\\\(|\\\\\[|\\\\\()/.test(s)){
    s=`$$${s}$$`;
  }
  return s;
}

// Split highlighted content into logical lines without losing nested token
// styles. Each line owns its number, so wrapped lines keep the gutter aligned.
function wrapCodeLines(code){
 const source=code.textContent;
 const fragment=document.createDocumentFragment();
 let line,clones;
 const nextLine=()=>{
  line=document.createElement("span");line.className="code-line";
  fragment.appendChild(line);clones=new Map();
 };
 nextLine();
 function visit(node,ancestors){
  if(node.nodeType===3){
   node.textContent.split("\n").forEach((part,index)=>{
    if(index)nextLine();
    let parent=line;
    for(const ancestor of ancestors){
     if(!clones.has(ancestor)){
      const clone=ancestor.cloneNode(false);parent.appendChild(clone);clones.set(ancestor,clone);
     }
     parent=clones.get(ancestor);
    }
    parent.appendChild(document.createTextNode(part));
   });
  }else if(node.nodeType===1){
   for(const child of node.childNodes)visit(child,[...ancestors,node]);
  }
 }
 for(const child of code.childNodes)visit(child,[]);
 code.dataset.source=source;
 code.replaceChildren(fragment);
}
function makeCodeCopyButton(){
 const button=document.createElement('button');button.type='button';button.className='code-copy-button';button.dataset.copyCode='';
 button.title='Copy code';button.setAttribute('aria-label','Copy code');button.innerHTML=ICONS.copy;return button;
}
async function copyCodeBlock(button){
 const code=button.closest('pre')?.querySelector('code');if(!code)return;
 const source=code?.dataset.source??code?.textContent??'';
 try{
  try{if(!navigator.clipboard?.writeText)throw new Error('Clipboard API unavailable');await navigator.clipboard.writeText(source)}
  catch{
   const field=document.createElement('textarea');field.value=source;field.setAttribute('readonly','');field.style.cssText='position:fixed;left:-10000px;top:0;opacity:0';document.body.append(field);field.select();
   const copied=document.execCommand('copy');field.remove();if(!copied)throw new Error('Clipboard copy failed');
  }
  button.classList.add('copied');button.title='Copied';button.setAttribute('aria-label','Copied');
  clearTimeout(button.copyResetTimer);button.copyResetTimer=setTimeout(()=>{if(!button.isConnected)return;button.classList.remove('copied');button.title='Copy code';button.setAttribute('aria-label','Copy code')},1400);
 }catch(error){button.title='Could not copy code';button.setAttribute('aria-label','Could not copy code');console.warn('Could not copy code block',error)}
}
document.addEventListener('click',event=>{
 const button=event.target.closest?.('[data-copy-code]');if(!button)return;
 event.preventDefault();event.stopPropagation();copyCodeBlock(button);
},true);
function textHighlightSpans(md){
 const stack=[],spans=[];
 if(!String(md).includes('card-text-highlight'))return spans;
 // Ignore literal examples inside code while keeping source offsets intact.
 const source=String(md)
  .replace(/(^|\n)([ \t]*)(```+|~~~+)([^\n]*)\n([\s\S]*?)(?:\n[ \t]*\3[ \t]*\r?)(?=\n|$)/g,block=>block.replace(/[^\n]/g,' '))
  .replace(/(^|\n)((?:[ \t]{4}.*(?:\n|$))+)/g,block=>block.replace(/[^\n]/g,' '))
  .replace(/(`+)[\s\S]*?\1/g,code=>code.replace(/[^\n]/g,' '));
 for(const match of source.matchAll(/<mark\b[^>]*>|<\/mark\s*>/gi)){
  if(/^<mark/i.test(match[0])){
   const color=/data-highlight=["'](theme|yellow|green|blue|pink)["']/i.exec(match[0]);
   stack.push({start:match.index,contentStart:match.index+match[0].length,color:color?.[1],ours:/card-text-highlight/.test(match[0])});
  }else{
   const opening=stack.pop();if(opening?.ours&&opening.color)spans.push({...opening,contentEnd:match.index,end:match.index+match[0].length});
  }
 }
 return spans.sort((a,b)=>a.start-b.start);
}

function render(md){
  // Normalize line endings for rendering only. Windows clipboard text must
  // enter the same protected code path without changing the stored Markdown.
  let text=String(md).replace(/\r\n?/g,"\n");
  const blockCodes=[];
  const inlineCodes=[];
  const math=[];
  const highlightTokens=[];

  function listContentIndentBefore(offset,source){
    const indentWidth=value=>[...value].reduce((width,char)=>
      char==="\t"?width+(4-width%4):width+1,0);
    const stack=[];
    for(const line of source.slice(0,offset).split("\n")){
      if(!line.trim())continue;
      const item=/^([ \t]*)(?:[-+*]|\d+[.)])([ \t]+)/.exec(line);
      if(item){
        const indent=indentWidth(item[1]);
        while(stack.length&&stack.at(-1).indent>=indent)stack.pop();
        stack.push({indent,content:indentWidth(item[0])});
        continue;
      }
      const lineIndent=indentWidth(/^[ \t]*/.exec(line)[0]);
      while(stack.length&&lineIndent<stack.at(-1).content)stack.pop();
    }
    return stack.at(-1)?.content||0;
  }

  // Protect fenced code blocks first. Some AI responses accidentally fence
  // LaTeX equations; those are classified after extraction.
  text=text.replace(
    /(^|\n)([ \t]*)(```+|~~~+)([^\n]*)\n([\s\S]*?)(?:\n[ \t]*\3[ \t]*)(?=\n|$)/g,
    (whole,lead,indent,fence,info,code)=>{
      const id=blockCodes.length;
      const language=(info||"").trim().split(/\s+/)[0]||"";
      blockCodes.push({code,language,math:(!language||/^(?:math|latex|tex|katex)$/i.test(language))&&looksLikeMathBlock(code)});
      return `${lead}@@REFLATEX_BLOCK_${id}@@`;
    }
  );

  // Raw HTML code examples also bypass Markdown and equation cleanup.
  text=text.replace(/(^|\n)([ \t]{0,3})(<pre\b[^>]*>[\s\S]*?<\/pre\s*>)/gi,(_,lead,indent,html)=>{
    const id=blockCodes.length;blockCodes.push({html});
    return `${lead}${indent}@@REFLATEX_BLOCK_${id}@@\n`;
  });

  // Protect indented code blocks.
  text=text.replace(
    /(^|\n)((?:[ \t]{4}.*(?:\n|$))+)/g,
    (whole,lead,block,offset,source)=>{
      const listIndent=listContentIndentBefore(offset,source);
      const threshold=listIndent?listIndent+4:4;
      const lines=block.split("\n").filter(line=>line.trim());
      const minimumIndent=line=>{
        const prefix=/^[ \t]*/.exec(line)[0];
        return [...prefix].reduce((width,char)=>char==="\t"?width+(4-width%4):width+1,0);
      };
      if(listIndent&&lines.some(line=>minimumIndent(line)<threshold))return whole;
      const id=blockCodes.length;
      const code=block.replace(/^[ \t]{4}/gm,"").replace(/\n$/,"");
      blockCodes.push({code,language:"",math:looksLikeMathBlock(code)});
      return `${lead}@@REFLATEX_BLOCK_${id}@@${block.endsWith('\n')?'\n':''}`;
    }
  );

  // Protect inline code.
  text=text.replace(/`([^`\n]+)`/g,(whole,code,offset,source)=>{
    const lineStart=source.lastIndexOf("\n",offset-1)+1;
    if(/^[ \t]{4,}$/.test(source.slice(lineStart,offset)))return whole;
    const id=inlineCodes.length;
    inlineCodes.push(code);
    return `@@REFLATEX_INLINE_${id}@@`;
  });

  // Normalize prose equations only after literal code is protected.
  text=normalizeEscapedLatex(text);

  const highlights=textHighlightSpans(text);
  const outerHighlights=highlights.filter(span=>!highlights.some(parent=>parent.start<span.start&&parent.end>span.end));
  for(const span of outerHighlights.reverse()){
   let content=text.slice(span.contentStart,span.contentEnd);
   inlineCodes.forEach((code,i)=>{content=content.split('@@REFLATEX_INLINE_'+i+'@@').join(String.fromCharCode(96)+code+String.fromCharCode(96))});
   const html=render(content).replace(/^<p>([\s\S]*)<\/p>\s*$/,(_,inner)=>inner);
   const token='@@REFLATEX_HIGHLIGHT_'+highlightTokens.length+'@@';
   highlightTokens.push('<mark class="card-text-highlight" data-highlight="'+span.color+'">'+html+'</mark>');
   text=text.slice(0,span.start)+token+text.slice(span.end);
  }

  // Explicit LaTeX delimiters. Long/display forms first.
  const mathPatterns=[
    /\$\$[\s\S]*?\$\$/g,
    /\\\[[\s\S]*?\\\]/g,
    /\\\([\s\S]*?\\\)/g,
    /(?<!\$)\$(?!\$)(?=\S)(?:\\.|[^$\\\n])+(?<=\S)\$(?!\$)/g
  ];

  for(const rx of mathPatterns){
    text=text.replace(rx,match=>{
      const id=math.length;
      math.push(match);
      return `@@REFLATEX_MATH_${id}@@`;
    });
  }

  // Bare AI equations.
  text=normalizeBareMath(text);

  // Treat a standalone direct image URL as Markdown image syntax. This keeps
  // ordinary links as links and avoids rewriting fenced or inline code, which
  // has already been replaced with protected tokens above.
  text=text.replace(/(^|\n)([ \t]*)(https?:\/\/[^\s<>]+)([ \t]*)(?=\n|$)/g,(whole,lead,before,rawUrl,after)=>{
    const url=publicImageUrl(rawUrl.replace(/[.,!?;:]+$/,""));
    if(!url)return whole;
    const trailing=rawUrl.slice(rawUrl.replace(/[.,!?;:]+$/," ").trimEnd().length);
    return `${lead}${before}![Public image](<${url}>)${trailing||after}`;
  });

  // Markdown image URLs with parentheses (common on Wikimedia) need angle brackets.
  text=text.replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()]*\))*)\)/g,(match,alt,url)=>
   /[()]/.test(url)?`![${alt}](<${url}>)`:match);

  let out=safeMarkdown(text);

  // Restore fenced blocks. Math-like blocks become actual KaTeX display
  // instead of literal dark code blocks.
  blockCodes.forEach((item,i)=>{
    const token=`@@REFLATEX_BLOCK_${i}@@`;

    if(item.html){
      const html=safeMarkdown(item.html);
      out=out.replace(`<p>${token}</p>`,()=>html).split(token).join(html);
      return;
    }

    if(item.math){
      const mathSource=renderMathBlockSource(item.code);
      out=out.replace(
        `<p>${token}</p>`,
        ()=>`<div class="ref-math-block">${mathSource}</div>`
      );
      out=out.split(token).join(
        `<div class="ref-math-block">${mathSource}</div>`
      );
    }else{
      const escaped=escapeHtml(item.code);
      const lang=item.language
        ? ` class="language-${escapeHtml(item.language)}"`:"";
      const lineCount=item.code.split("\n").length;
      const codeHtml=`<pre class="line-numbered" data-line-count="${lineCount}"><code${lang}>${escaped}</code></pre>`;
      out=out.replace(`<p>${token}</p>`,()=>codeHtml);
      out=out.split(token).join(codeHtml);
    }
  });

  inlineCodes.forEach((code,i)=>{
    out=out.split(`@@REFLATEX_INLINE_${i}@@`)
      .join(`<code>${escapeHtml(code)}</code>`);
  });

  math.forEach((value,i)=>{
    out=out.split(`@@REFLATEX_MATH_${i}@@`).join(value);
  });

  highlightTokens.forEach((html,i)=>{out=out.split('@@REFLATEX_HIGHLIGHT_'+i+'@@').join(html)});
  const box=document.createElement("div");
  box.innerHTML=out;
  const sourceHighlights=textHighlightSpans(md);
  box.querySelectorAll('mark.card-text-highlight').forEach((mark,i)=>{
   const span=sourceHighlights[i];if(span){mark.dataset.highlightStart=span.start;mark.dataset.highlightEnd=span.end}
  });

  box.querySelectorAll("pre").forEach(pre=>{
    let code=pre.querySelector("code");
    if(!code){code=document.createElement("code");code.append(...pre.childNodes);pre.append(code)}
    pre.classList.add("line-numbered");pre.dataset.lineCount=code.textContent.split("\n").length;
    if(window.hljs){
      const languageClass=[...code.classList].find(name=>name.startsWith("language-"));
      const language=languageClass?.slice("language-".length);
      if(language&&!hljs.getLanguage(language))code.classList.remove(languageClass);
      try{hljs.highlightElement(code)}catch{}
    }
    wrapCodeLines(code);
    if(!pre.querySelector('[data-copy-code]'))pre.append(makeCodeCopyButton());
  });

  try{
    if(window.renderMathInElement){
      renderMathInElement(box,{
        delimiters:[
          {left:"$$",right:"$$",display:true},
          {left:"\\[",right:"\\]",display:true},
          {left:"\\(",right:"\\)",display:false},
          {left:"$",right:"$",display:false}
        ],
        throwOnError:false,
        strict:"ignore",
        trust:false,
        ignoredTags:["script","noscript","style","textarea","pre","code"]
      });
    }
  }catch(err){
    console.warn("KaTeX rendering:",err);
  }

  box.querySelectorAll("img").forEach(image=>{
    image.loading="eager";
    image.decoding="async";
    image.draggable=false;
    image.classList.add("card-image");
  });

  box.querySelectorAll("table").forEach(table=>{
   const scroll=document.createElement("div");scroll.className="table-scroll";
   scroll.tabIndex=0;scroll.setAttribute("role","region");scroll.setAttribute("aria-label","Scrollable table");
   table.replaceWith(scroll);scroll.appendChild(table);
  });
  return box.innerHTML;
}
function markdownDocumentBody(md){return String(md).replace(/^\uFEFF/,"").replace(/^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/,"")}
function cardMarkdownParts(md){
 const source=markdownDocumentBody(md);
 if(window.marked?.lexer){
  const heading=marked.lexer(source).find(token=>token.type==="heading"&&token.text.trim());
  return {title:heading?.text.trim()||"",body:source};
 }
 const match=/^(?:[ \t]*\r?\n)*[ \t]*#{1,6}\s+([^\r\n]+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(source);
 return match
  ? {title:match[1].trim(),body:source.slice(match[0].length)}
  : {title:"",body:source};
}
function sourceTitle(n){return typeof n.sourceName==='string'?n.sourceName.replace(/\.(?:md|markdown)$/i,''):''}
function updateCardHeading(n){
 applyCardColor(n.el,n.mapColor);
 const title=n.el?.querySelector(".map-title");
 if(!title)return;
 const stamp=n.el.querySelector('.card-timestamp');
 if(stamp){stamp.hidden=!n.createdAt;if(n.createdAt){const date=new Date(n.createdAt);stamp.dateTime=n.createdAt;stamp.textContent=date.toLocaleDateString(undefined,{day:'numeric',month:'short'})+' · '+date.toLocaleTimeString(undefined,{hour:'2-digit',minute:'2-digit'});stamp.title='Created '+date.toLocaleString()}}
 const heading=cardMarkdownParts(n.md).title;
 if(heading){
  const parsed=document.createElement("div");
  parsed.innerHTML=render(`# ${heading}`);
  title.innerHTML=parsed.querySelector("h1")?.innerHTML||escapeHtml(heading);
 }else title.textContent=sourceTitle(n);
 n.el.classList.toggle("has-title",Boolean(heading||sourceTitle(n)));
 scheduleCardIndex();
}
function renderCardMarkdown(md,highlights=[]){
 const html=render(markdownDocumentBody(md));if(!highlights?.length)return html;
 const root=document.createElement('div');root.innerHTML=html;ConceptTextHighlights.paint(root,highlights);return root.innerHTML;
}
function migrateCardHighlights(n){
 n.highlights=ConceptTextHighlights.normalize(n.highlights);
 if(!n.md.includes('card-text-highlight'))return;
 const root=document.createElement('div');root.innerHTML=render(n.md);
 for(const mark of root.querySelectorAll('mark.card-text-highlight')){
  const range=document.createRange();range.selectNodeContents(mark);
  const selected=ConceptTextHighlights.selection(root,range);if(selected)n.highlights.push(ConceptTextHighlights.create(selected,mark.dataset.highlight||'theme'));
 }
 const edits=textHighlightSpans(n.md).flatMap(span=>[{start:span.start,end:span.contentStart},{start:span.contentEnd,end:span.end}]);
 for(const edit of edits.sort((a,b)=>b.start-a.start))n.md=n.md.slice(0,edit.start)+n.md.slice(edit.end);
}
function markmapOptions(n){
 const colors=mapBranchPalette(n.previewMapColor||n.mapColor,mapBranchEffectPreference,mapPaletteSeed(n));
 const depth=node=>node.state?.depth||0;
 return {
  ...(colors?{color:node=>mapBranchColor(node,colors)}:{}),
  // Separate adjacent branches while keeping the main limbs legible.
  lineWidth:node=>depth(node)===1?3:depth(node)===2?2:1.5,
  style:id=>`#${id} .markmap-link{stroke-linecap:round;stroke-linejoin:round}`,
  duration:350,maxWidth:n.mapSettings?.wrapWidth||240,spacingVertical:defaultMapSpacing,spacingHorizontal:80
 };
}
function normalizeMapSettings(value){
 if(!value||typeof value!=='object')return null;
 const settings={};
 if(Number.isFinite(value.wrapWidth))settings.wrapWidth=Math.round(Math.max(160,Math.min(480,value.wrapWidth))/20)*20;
 const style=value.style||value.theme;if(['classic','cards','minimal'].includes(style))settings.style=style;
 if(['tree','two-sided','org-chart'].includes(value.layout))settings.layout=value.layout;
 if(value.foldDepth==='all'||Number.isInteger(value.foldDepth)&&value.foldDepth>=0&&value.foldDepth<=6)settings.foldDepth=value.foldDepth;
 if(Array.isArray(value.foldedPaths))settings.foldedPaths=[...new Set(value.foldedPaths.filter(path=>typeof path==='string'&&/^0(?:\/\d+)*$/.test(path)))].slice(0,10000);
 return Object.keys(settings).length?settings:null;
}
function syncMapHeader(n){
 if(!n?.el)return;
 const width=n.mapSettings?.wrapWidth??240,style=n.mapSettings?.style||'classic';
 n.el.dataset.mapStyle=style;
 const wrap=n.el.querySelector('[data-map-wrap]');
 if(wrap){wrap.querySelector('span').textContent=width;wrap.title='Label width: '+width+' px (Alt+[ / Alt+]); click to widen, Shift-click to narrow, Ctrl-click to reset';wrap.setAttribute('aria-label',wrap.title)}
 const button=n.el.querySelector('[data-map-style]');
 if(button){button.title='Node theme: '+style+' (Ctrl+Alt+M); click to cycle';button.setAttribute('aria-label',button.title)}
 const layout=n.el.querySelector('[data-map-layout]'),name={'tree':'Tree','two-sided':'Two-sided','org-chart':'Org chart'}[n.mapSettings?.layout||'tree'];
 if(layout){
  layout.title='Layout: '+name+' (Alt+L); click to cycle, Shift-click to reverse';layout.setAttribute('aria-label',layout.title);
  const paths={'tree':'M3 4v16M3 8h8M3 16h8M11 8h10M11 16h10','two-sided':'M12 3v18M3 8h18M3 16h18','org-chart':'M12 3v7M4 20v-10h16v10M8 3h8M1 20h6M17 20h6'};
  layout.querySelector('svg').innerHTML='<path d="'+paths[n.mapSettings?.layout||'tree']+'"/>';
 }
 n.el.dataset.mapLayout=n.mapSettings?.layout||'tree';
 const depth=n.el.querySelector('[data-map-depth]');
 if(depth){depth.value=n.mapSettings?.foldDepth??'';syncCardSelect(depth);const label=depth.closest('.custom-select')?.querySelector('.custom-select-label');if(label)label.textContent=depth.value==='all'?'∞':depth.value||'L'}
}
function rememberMapFolds(n,depth){
 if(!n.mapIndexRoot)return;
 const paths=[];
 const visit=(node,path)=>{if(node.payload?.fold)paths.push(path);(node.children||[]).forEach((child,i)=>visit(child,path+'/'+i))};
 visit(n.mapIndexRoot,'0');n.mapSettings={...n.mapSettings,foldedPaths:paths};
 if(depth===undefined)delete n.mapSettings.foldDepth;else n.mapSettings.foldDepth=depth;
 syncMapHeader(n);
}
function applyMapFoldDepth(root,level){
 const visit=(node,depth)=>{node.payload={...node.payload,fold:level!=='all'&&depth>=level&&node.children?.length?1:0};for(const child of node.children||[])visit(child,depth+1)};
 visit(root,0);
}
async function setMapFoldDepth(n,value){
 const level=value==='all'?'all':Number(value);
 if(n?.type!=='map'||level!=='all'&&(!Number.isInteger(level)||level<0||level>6))return;
 await n.mapReady;const map=n.mapInstance;if(!map||!n.mapIndexRoot||n.type!=='map')return;
 history();applyMapFoldDepth(n.mapIndexRoot,level);
 const duration=map.options?.duration??350;map.setOptions?.({duration:0});
 n.mapReady=(async()=>{
  try{await map.setData()}finally{map.setOptions?.({duration})}
  rememberMapFolds(n,level);ConceptTextHighlights.paint(n.el.querySelector('.cardbody'),n.highlights);save();
 })();
 await n.mapReady;
}
function restoreMapFolds(n,root){
 if(!Array.isArray(n.mapSettings?.foldedPaths)){if(n.mapSettings?.foldDepth!=null)applyMapFoldDepth(root,n.mapSettings.foldDepth);return}
 const paths=new Set(n.mapSettings.foldedPaths);
 const visit=(node,path)=>{node.payload={...node.payload,fold:paths.has(path)?1:0};(node.children||[]).forEach((child,i)=>visit(child,path+'/'+i))};
 visit(root,'0');
}
function syncMapAppearance(n){
 for(const card of n?[n]:state.notes)if(card.mapInstance)queueMapAppearance(card);
}
function queueMapAppearance(n){
 n.mapSettingsRevision=(n.mapSettingsRevision||0)+1;
 if(n.mapSettingsFrame)return n.mapReady;
 const ready=n.mapReady,renderId=n.mapRenderId;
 n.mapReady=new Promise(resolve=>{
  n.mapSettingsFrame=requestAnimationFrame(async()=>{
   try{
    await ready;let applied;
    do{
     if(n.mapRenderId!==renderId||!n.mapInstance)break;
     applied=n.mapSettingsRevision;const map=n.mapInstance;
     if(map.setOptions){
      map.setOptions({...markmapOptions(n),autoFit:false,duration:0});
      await map.setData();map.setOptions({duration:350});
      const body=n.viewBodies?.map||n.el.querySelector('.cardbody');ConceptTextHighlights.paint(body,n.highlights);
     }
    }while(applied!==n.mapSettingsRevision);
   }catch(error){console.warn('Map appearance',error)}
   finally{n.mapSettingsFrame=0;resolve()}
  });
 });
 return n.mapReady;
}
function changeMapWidth(n,direction,reset=false){
 if(n?.type!=='map')return;
 history();const settings={...n.mapSettings};
 if(reset)delete settings.wrapWidth;else settings.wrapWidth=Math.max(160,Math.min(480,(settings.wrapWidth??240)+direction*20));
 n.mapSettings=normalizeMapSettings(settings);syncMapHeader(n);queueMapAppearance(n);save();
}
function cycleMapStyle(n){
 if(n?.type!=='map')return;
 history();const styles=['classic','cards','minimal'];
 n.mapSettings={...n.mapSettings,style:styles[(styles.indexOf(n.mapSettings?.style||'classic')+1)%styles.length]};
 syncMapHeader(n);queueMapAppearance(n);save();
}
function cycleMapLayout(n,direction=1){
 if(n?.type!=='map')return;
 history();const layouts=['tree','two-sided','org-chart'];
 n.mapSettings={...n.mapSettings,layout:layouts[(layouts.indexOf(n.mapSettings?.layout||'tree')+direction+layouts.length)%layouts.length]};
 syncMapHeader(n);queueMapAppearance(n);save();
}
function handleMapShortcut(event){
 const n=state.selected,key=event.key.toLowerCase();
 if(n?.type==='map'&&event.ctrlKey&&event.altKey&&!event.metaKey&&!event.shiftKey&&key==='m'){
  event.preventDefault();closeCardMenu();if(!event.repeat)cycleMapStyle(n);return true;
 }
 if(n?.type!=='map'||!event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||!['arrowup','arrowdown','l','[',']','0','1','2','3','4','5','6'].includes(key))return false;
 event.preventDefault();closeCardMenu();if(event.repeat&&!['[',']'].includes(key))return true;
 if(/^[0-6]$/.test(key))setMapFoldDepth(n,key).catch(error=>console.warn('Map depth',error));
 else if(key==='arrowup'||key==='arrowdown')setAllMapBranches(n,key==='arrowup').catch(error=>console.warn('Map folding',error));
 else if(key==='l')cycleMapLayout(n);else changeMapWidth(n,key==='['?-1:1);
 return true;
}
function mapViewportSize(){
 const view=focusViewport({type:'map'});
 const scale=Math.max(1,view.width/1600,view.height/1200);
 return {
  // Match the usable viewport's aspect ratio, including the index and tray.
  // Scale both dimensions together when the card size limit is reached.
  width:Math.max(Math.min(300,Math.max(200,innerWidth-24)),Math.min(1600,Math.round(view.width/scale))),
  height:Math.max(320,Math.min(1200,Math.round(view.height/scale)))
 };
}
const PEN_PAN_GAIN=1.7;
function enableMapLineWeights(svg,map){
 const setData=map.setData;
 if(!setData)return;
 map.setData=async function(...args){
  const result=await setData.apply(this,args);
  for(const line of svg.querySelectorAll('.markmap-link,.markmap-node line')){
   const node=line.__data__?.target||line.__data__,depth=node?.state?.depth||0;
   line.style.setProperty('--branch-stroke',(depth===1?3.6:depth===2?2.25:1.55)+'px');
  }
  return result;
 };
}
function enableMapLocalFit(svg,map){
 if(!map.zoom||!window.d3?.zoomIdentity)return;
 map.fit=async(maxScale=map.options?.maxInitialScale??2)=>{
  let rendered;
  do{rendered=map.renderReady;await rendered}while(rendered!==map.renderReady);
  if(!svg.isConnected)return;
  const layout=map.state?.rect,style=svg.closest('.map-card')?.dataset.mapStyle||'classic';
  // Use the renderer's final layout bounds, rather than nodes mid-transition.
  const bounds=style!=='classic'?svg.querySelector('g')?.getBBox():layout?{x:layout.x1,y:layout.y1,width:layout.x2-layout.x1,height:layout.y2-layout.y1}:svg.querySelector('g')?.getBBox();
  const width=svg.clientWidth,height=svg.clientHeight,padding=8;
  if(!bounds||!width||!height||!bounds.width||!bounds.height)return;
  // The outer canvas scales client rects. SVG zoom needs local viewport units.
  const scale=Math.min((width-padding*2)/bounds.width,(height-padding*2)/bounds.height,maxScale);
  const transform=d3.zoomIdentity.translate(width/2-(bounds.x+bounds.width/2)*scale,height/2-(bounds.y+bounds.height/2)*scale).scale(scale);
  const selection=d3.select(svg),duration=map.options?.duration??350;
  selection.interrupt();
  if(duration){try{await selection.transition().duration(duration).call(map.zoom.transform,transform).end()}catch{}}
  else selection.call(map.zoom.transform,transform);
  // The camera batches SVG transforms; finish the final paint before focus returns.
  map.flushCamera?.();
 };
}
// Keep D3 gesture bookkeeping immediate, but paint the latest SVG transform
// once per frame instead of redrawing rich map content for every input event.
function enableMapCameraFrames(svg,map,settings={drag:1}){
 const zoom=map.zoom,paint=zoom?.on("zoom");
 if(!paint)return;
 zoom.wheelDelta?.(e=>{
  const unit=e.deltaMode===1?.05:e.deltaMode===2?1:.002;
  const sensitivity=wheelZoomSensitivity(e,settings);
  return Math.max(-4,Math.min(4,-e.deltaY*unit*2.2*sensitivity));
 });
 let frame=0,pending=null,dragOrigin=null;
 zoom.on("start.drag-sensitivity",e=>{
  dragOrigin=e.sourceEvent?.type==="mousedown"?{transform:window.d3.zoomTransform(svg),gain:Math.max(.5,Math.min(1.5,Number(settings.drag)||1))}:null;
 });
 const flush=()=>{
  frame=0;
  const next=pending;pending=null;
  if(next&&svg.isConnected)paint.apply(next.context,next.args);
 };
 map.flushCamera=()=>{if(frame)cancelAnimationFrame(frame);flush()};
 // D3 can dispatch the final zoom and end events in the same input task.
 // Flush the coalesced transform at gesture end so the SVG cannot retain a
 // partially painted camera frame after the pointer has been released.
 zoom.on("end.drag-sensitivity",()=>{dragOrigin=null;map.flushCamera()});
 zoom.on("zoom",function(...args){
  const event=args[0];
  if(dragOrigin&&event.sourceEvent?.type==="mousemove"){
   const t=event.transform,origin=dragOrigin.transform,gain=dragOrigin.gain;
   const transform=t.translate((t.x-origin.x)*(gain-1)/t.k,(t.y-origin.y)*(gain-1)/t.k);
   svg.__zoom=transform;args[0]={...event,transform};
  }
  pending={context:this,args};
  if(!frame)frame=requestAnimationFrame(flush);
 });
 return()=>{if(frame)cancelAnimationFrame(frame);frame=0;pending=null};
}
function enablePenMapWheel(pane,svg,map){
 let lastPointer=null;
 const rememberPointer=e=>{
  if(!Number.isFinite(e.clientX)||!Number.isFinite(e.clientY))return;
  // Pointer events identify the active device; compatibility mouse wheel
  // events may need this recent position when a tablet driver omits it.
  lastPointer={x:e.clientX,y:e.clientY,type:e.pointerType||"mouse",time:e.timeStamp};
 };
 pane.addEventListener("pointermove",rememberPointer,true);
 pane.addEventListener("pointerdown",rememberPointer,true);
 pane.addEventListener("wheel",e=>{
  const card=pane.closest(".map-card");
  if(!card?.classList.contains("selected")){
   e.preventDefault();e.stopImmediatePropagation();return;
  }
  // Pen-tablet wheel events can carry a stale (often 0,0) client position.
  // Use their valid event position when available, otherwise the latest pen
  // hover point, and finally the map center instead of a stale mouse point.
  e.preventDefault();e.stopImmediatePropagation();
  const rect=svg.getBoundingClientRect();
  const inside=(x,y)=>x>=rect.left&&x<=rect.right&&y>=rect.top&&y<=rect.bottom;
  let clientX=e.clientX,clientY=e.clientY;
  // Tablet drivers often expose wheel as a compatibility MouseEvent, so its
  // coordinates can be stale even when they are nonzero and inside the map.
  // Pen pointermove is the reliable source of the current stylus position.
  const recentPointer=lastPointer&&e.timeStamp-lastPointer.time>=0&&e.timeStamp-lastPointer.time<500;
  if(!e.ctrlKey&&recentPointer&&lastPointer.type==="pen"&&inside(lastPointer.x,lastPointer.y)){
   clientX=lastPointer.x;clientY=lastPointer.y;
  }else if((clientX===0&&clientY===0)||!inside(clientX,clientY)){
   clientX=recentPointer&&inside(lastPointer.x,lastPointer.y)?lastPointer.x:rect.left+rect.width/2;
   clientY=recentPointer&&inside(lastPointer.x,lastPointer.y)?lastPointer.y:rect.top+rect.height/2;
  }
  const point=window.d3?.pointer?.({clientX,clientY},svg)||[rect.width/2,rect.height/2];
  const unit=e.deltaMode===1?0.05:e.deltaMode===2?1:0.002;
  const exponent=-e.deltaY*unit*wheelZoomSensitivity(e,navigation)*2.2;
  if(!Number.isFinite(exponent)||!window.d3||!map.zoom?.scaleBy)return;
  window.d3.select(svg).call(map.zoom.scaleBy,2**Math.max(-4,Math.min(4,exponent)),point);
 },{capture:true,passive:false});
}
function enablePenMapPan(pane,svg,map){
 let drag=null,suppressClickUntil=0,compatMouseUntil=0,panFrame=0,glideFrame=0;
 let pendingX=0,pendingY=0,velocityX=0,velocityY=0;
 const translate=(dx,dy)=>{
  const scale=window.d3?.zoomTransform?.(svg)?.k||1;
  if(window.d3&&map.zoom?.translateBy)window.d3.select(svg).call(map.zoom.translateBy,dx*PEN_PAN_GAIN*navigation.drag/scale,dy*PEN_PAN_GAIN*navigation.drag/scale);
 };
 const flush=()=>{
  panFrame=0;
  if(!pendingX&&!pendingY)return;
  const dx=pendingX,dy=pendingY;pendingX=pendingY=0;translate(dx,dy);
 };
 const queuePan=(dx,dy)=>{
  pendingX+=dx;pendingY+=dy;
  if(!panFrame)panFrame=requestAnimationFrame(flush);
 };
 const glide=()=>{
  if(glideFrame)cancelAnimationFrame(glideFrame);
  let previous=performance.now();
  const step=now=>{
   const elapsed=Math.min(32,Math.max(1,now-previous));previous=now;
   translate(velocityX*elapsed,velocityY*elapsed);
   const friction=Math.exp(-elapsed/105);
   velocityX*=friction;velocityY*=friction;
   if(Math.hypot(velocityX,velocityY)>.012)glideFrame=requestAnimationFrame(step);
   else glideFrame=0;
  };
  glideFrame=requestAnimationFrame(step);
 };
 pane.addEventListener("pointerdown",e=>{
  if(e.pointerType!=="pen"||e.button!==0||!pane.closest(".map-card")?.classList.contains("selected")||e.target.closest(".cardactions,.resize"))return;
  if(glideFrame){cancelAnimationFrame(glideFrame);glideFrame=0}
  velocityX=velocityY=0;
  drag={id:e.pointerId,x:e.clientX,y:e.clientY,lastX:e.clientX,lastY:e.clientY,lastTime:e.timeStamp,moved:false};
  compatMouseUntil=performance.now()+140;
  try{pane.setPointerCapture(e.pointerId)}catch{}
 },true);
 pane.addEventListener("mousedown",e=>{
  if(performance.now()>compatMouseUntil)return;
  e.preventDefault();e.stopImmediatePropagation();
 },true);
 pane.addEventListener("pointermove",e=>{
  if(!drag||drag.id!==e.pointerId)return;
  const coalesced=e.getCoalescedEvents?.();
  const events=coalesced?.length?coalesced:[e];
  for(const point of events){
   if(!drag.moved&&Math.hypot(point.clientX-drag.x,point.clientY-drag.y)<4)continue;
   drag.moved=true;
   const dx=point.clientX-drag.lastX,dy=point.clientY-drag.lastY;
   const elapsed=Math.max(1,point.timeStamp-drag.lastTime);
   const blend=1-Math.exp(-elapsed/42);
   velocityX+=(dx/elapsed-velocityX)*blend;velocityY+=(dy/elapsed-velocityY)*blend;
   queuePan(dx,dy);drag.lastX=point.clientX;drag.lastY=point.clientY;drag.lastTime=point.timeStamp;
  }
  if(drag.moved){e.preventDefault();pane.classList.add("pen-panning")}
 },{passive:false});
 const finish=e=>{
  if(!drag||drag.id!==e.pointerId)return;
  const moved=drag.moved;
  if(panFrame){cancelAnimationFrame(panFrame);flush()}
  if(moved){
   suppressClickUntil=performance.now()+400;
   if(e.type==="pointerup"){
    const speed=Math.hypot(velocityX,velocityY),limit=.32;
    if(speed>limit){velocityX*=limit/speed;velocityY*=limit/speed}
    if(speed>.035)glide();
   }
  }
  drag=null;pane.classList.remove("pen-panning");
 };
 pane.addEventListener("pointerup",finish,true);
 pane.addEventListener("pointercancel",finish,true);
 pane.addEventListener("click",e=>{
  if(performance.now()>suppressClickUntil)return;
  e.preventDefault();e.stopImmediatePropagation();
 },true);
}
function prepareMarkmapMarkdown(markdown){
 const code=[];
 let source=String(markdown).replace(/(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)/g,match=>{
  const id=code.length;code.push(match);return `@@REFLATEX_MARKMAP_CODE_${id}@@`;
 });
 source=normalizeEscapedLatex(source)
  .replace(/\\\[([\s\S]*?)\\\]/g,(_,math)=>`$$\n${math}\n$$`)
  .replace(/\\\(([\s\S]*?)\\\)/g,(_,math)=>`$${math}$`);
 code.forEach((value,id)=>{source=source.replace(`@@REFLATEX_MARKMAP_CODE_${id}@@`,value)});
 return source;
}
let markmapLoadPromise=null;
function loadExternalScript(src){return new Promise((resolve,reject)=>{
 const script=document.createElement('script');script.src=src;script.async=true;
 script.onload=()=>resolve();script.onerror=()=>{script.remove();reject(new Error('Could not load mind-map support. Check your connection and try again.'))};
 document.head.appendChild(script);
})}
function ensureMarkmapLoaded(){
 if(window.d3&&window.markmap?.Transformer&&window.markmap?.Markmap)return Promise.resolve();
 if(!markmapLoadPromise)markmapLoadPromise=(async()=>{
  await loadExternalScript('https://cdn.jsdelivr.net/npm/d3@7');
  await loadExternalScript('https://cdn.jsdelivr.net/npm/markmap-lib@0.18.12');
  await loadExternalScript('https://cdn.jsdelivr.net/npm/markmap-view@0.18.12');
 })().catch(error=>{markmapLoadPromise=null;throw error});
 return markmapLoadPromise;
}
async function renderMap(n){
 const body=n.el?.querySelector(".cardbody");
 if(!body)return;
 n.renderedMapMd=n.md;
 const renderId=(n.mapRenderId||0)+1;
 n.mapRenderId=renderId;
 n.mapCameraCleanup?.();n.mapCameraCleanup=null;
 try{n.mapInstance?.destroy?.()}catch{}
 n.mapInstance=null;
 applyMapFont(n);
 syncMapHeader(n);
 try{
  await ensureMarkmapLoaded();
  if(n.mapRenderId!==renderId)return;
  if(!window.markmap?.Transformer||!window.markmap?.Markmap)throw new Error('Mind-map support did not initialize.');
  const transformer=new window.markmap.Transformer();
  const {root}=transformer.transform(prepareMarkmapMarkdown(n.md));
  restoreMapFolds(n,root);
  body.innerHTML='<div class="map-pane"></div>';
  const pane=body.querySelector(".map-pane");
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  pane.appendChild(svg);
  const options=markmapOptions(n);
  // renderMap performs one explicit fit after the SVG has finished laying out.
  // Disable Markmap's implicit setData fit so there is only one initial transform.
  options.autoFit=false;
  const map=window.markmap.Markmap.create(svg,options);
  window.ConceptMarkmapLayouts?.install(map,()=>n.mapSettings||{});
  enableMapLineWeights(svg,map);
  n.mapCameraCleanup=enableMapCameraFrames(svg,map,navigation);
  enableMapLocalFit(svg,map);
  const defaultZoomFilter=map.zoom?.filter?.();
  if(defaultZoomFilter)map.zoom.filter(function(event){
   return n.el.classList.contains("selected")&&defaultZoomFilter.call(this,event);
  });
  // Handle wheel zoom ourselves so pen-tablet events use a reliable anchor.
  enablePenMapWheel(pane,svg,map);
  n.mapInstance=map;
  const toggleNode=map.toggleNode;
  if(toggleNode)map.toggleNode=function(...args){
   history();const operation=Promise.resolve(toggleNode.apply(this,args)).then(result=>{
    if(n.mapInstance===map){rememberMapFolds(n);save()}
    return result;
   });
   n.mapReady=operation;return operation;
  };
  await map.setData(root);
  if(n.mapRenderId!==renderId)return;
  n.mapIndexRoot=root;scheduleCardIndex();
  const spans=textHighlightSpans(n.md);
  pane.querySelectorAll('mark.card-text-highlight').forEach((mark,i)=>{const span=spans[i];if(span){mark.dataset.highlightStart=span.start;mark.dataset.highlightEnd=span.end}});
  pane.querySelectorAll(".markmap-node pre").forEach(pre=>{
   pre.classList.add("map-codeblock");
   const code=pre.querySelector("code");
   if(!code||!window.hljs)return;
   const languageClass=[...code.classList].find(name=>name.startsWith("language-"));
   const language=languageClass?.slice("language-".length);
   if(language&&!hljs.getLanguage(language))code.classList.remove(languageClass);
   try{hljs.highlightElement(code)}catch{}
  });
  ConceptTextHighlights.paint(pane,n.highlights);
  enablePenMapPan(pane,svg,map);
  await map.fit();
 }catch(err){
  if(n.mapRenderId!==renderId)return;
  n.mapDeferred=true;
  body.innerHTML=`<div class="map-loading map-deferred"><span>${escapeHtml(err.message||"Could not render this map.")}</span><button type="button" data-load-map>Retry</button></div>`;
  body.querySelector('[data-load-map]').onclick=event=>{event.stopPropagation();ensureMapRendered(n)};
 }
}
function ensureMapRendered(n){
 if(!n?.mapDeferred)return n?.mapReady||Promise.resolve();
 n.mapDeferred=false;
 n.mapReady=renderMap(n);
 return n.mapReady;
}
function updateMarkdownBody(n){
 const body=n.el.querySelector('.cardbody');
 body.innerHTML=renderCardMarkdown(n.md,n.highlights);n.renderedNoteMd=n.md;
  if(readingScrollCard===n.el)refreshReadingScroll(n);
}
function restoreCardNavigation(n,remembered){
 state.overviewActive=false;
 const view=focusViewport(n),scale=clampScale(remembered.scale),body=n.el.querySelector('.cardbody');
 state.spaceFocusStep=remembered.focusStep||0;
 if(state.spaceFocusStep===2&&n.type!=='map')ensureReadingScroll(n,scale);
 else clearReadingScroll();
 if(body){body.scrollTop=remembered.scrollTop||0;body.scrollLeft=remembered.scrollLeft||0}
 moveTo(view.left+view.width/2-(n.x+remembered.localX)*scale,view.top+view.height/2-(n.y+remembered.localY)*scale,scale);
 updateReadingProgress();
}
function setCardType(n,type,record=true){
 if(n.type===type)return;
 if(record)history();

 if(state.selected===n)rememberCardView(n);
 n.modeViews||={};
 if(n.navigationView)n.modeViews[n.type]={...n.navigationView};
 // Keep cached surfaces connected so each mode retains its rendering and camera.
 n.viewBodies||={};
 const previous=n.el.querySelector('.cardbody');
 n.viewBodies[n.type]=previous;
 previous.hidden=true;previous.classList.remove('cardbody');previous.classList.add('card-view-cache');

 n.type=type;
 if(readingScrollCard===n.el)clearReadingScroll();
 n.navigationView=n.modeViews[type]||null;state.spaceFocusStep=n.navigationView?.focusStep||0;
 n.el.classList.toggle("map-card",type==="map");
 if(type==="map"){
  n.mapColor=validCardColor(n.mapColor)?n.mapColor:"default";
  applyMapFont(n);
  const size=mapViewportSize();
  n.mapWidth||=size.width;
  n.mapHeight||=size.height;
  n.el.style.width=n.mapWidth+"px";
  n.el.style.height=n.mapHeight+"px";
  applyMapFont(n);
 }else{
  n.el.style.width=(n.width||n.el.offsetWidth)+"px";
  n.el.style.height="";
 }
 n.el.dataset.mapColor=n.mapColor||"default";
 updateCardHeading(n);
 updateViewButton(n.el,type);
 let body=n.viewBodies[type];
 if(!body){body=document.createElement('div');n.viewBodies[type]=body;n.el.append(body)}
 body.classList.remove('card-view-cache');body.classList.add('cardbody');body.hidden=false;
 body.style.setProperty('--card-font-scale',String(Number(n.size)/100));
 if(type==="map"){
  if(!n.mapInstance||n.renderedMapMd!==n.md)n.mapReady=renderMap(n);

 }else{
  if(n.renderedNoteMd!==n.md||!body.childNodes.length)updateMarkdownBody(n);
  else ConceptTextHighlights.paint(body,n.highlights);
 }
 layoutCards();
 save();
 const change=n.viewChangeId=(n.viewChangeId||0)+1;
 n.viewReady=(async()=>{
  if(type==='map')await n.mapReady;
  await new Promise(resolve=>requestAnimationFrame(resolve));
  if(state.selected!==n||n.type!==type||n.viewChangeId!==change)return;

  if(n.navigationView)restoreCardNavigation(n,n.navigationView);
  else{await focusSelected('readable');if(state.selected===n&&n.type===type){clearReadingScroll();state.spaceFocusStep=0}}
 })().catch(error=>console.warn('Could not restore card view',error));
 return n.viewReady;
}
function apply(){
 updateOverviewRendering();
 if(state.pan){paintCanvasDrag();updateReadingProgress();return}
 if(!Number.isFinite(state.x)||!Number.isFinite(state.y)||!Number.isFinite(state.scale)){
  state.x=innerWidth/2;state.y=innerHeight/2;state.scale=1;
  state.targetX=state.x;state.targetY=state.y;state.targetScale=state.scale;
 }
 world.style.transform=`translate(${state.x}px,${state.y}px) scale(${state.scale})`;
 const uiScale=String(Math.max(.35,Math.min(2.5,1/state.scale)));
 if(document.documentElement.style.getPropertyValue('--ui-inverse-scale')!==uiScale)document.documentElement.style.setProperty('--ui-inverse-scale',uiScale);
 window.ConceptReadAloud?.setScale(state.scale);
 updateReadingProgress();
 const label=String(Math.round(state.scale*1000)/10);
 if(label!==lastZoomLabel){
  if(document.activeElement!==zoomLabel)zoomLabel.value=label;
  lastZoomLabel=label;
 }
}
function clampScale(scale){return Math.max(MIN_SCALE,Math.min(MAX_SCALE,scale))}
function worldPointAt(x,y,cameraX=state.x,cameraY=state.y,cameraScale=state.scale){
 return{x:(x-cameraX)/cameraScale,y:(y-cameraY)/cameraScale}
}
function worldPoint(x,y){return worldPointAt(x,y)}
function setCameraImmediate(x,y,s){
 const scaleChanged=s!==state.scale;
 state.x=x;state.y=y;state.scale=s;
 state.targetX=x;state.targetY=y;state.targetScale=s;
 if(scaleChanged)releaseReadingScrollForZoom(s);
 else if(readingScrollCard)syncReadingScroll(s);
 apply();
}

function interruptCamera(){
 clearTimeout(wheelScrollTimer);wheelScrollTimer=0;
 clearTimeout(fallbackWheelTimer);fallbackWheelTimer=0;wheelZoomKind=null;
 if(wheelFrame){cancelAnimationFrame(wheelFrame);wheelFrame=0}
 panWheelX=panWheelY=0;
 if(cameraInputFrame){cancelAnimationFrame(cameraInputFrame);cameraInputFrame=0}
 if(state.raf){cancelAnimationFrame(state.raf);state.raf=0}
 sync();
}
function zoomPrecise(f,cx,cy){
 interruptCamera();showOnlyCardTemporarily(state.hand);
 if(!Number.isFinite(f)||!Number.isFinite(state.scale)||state.scale<=0){
  setCameraImmediate(innerWidth/2,innerHeight/2,1);
  return;
 }
 const focusAnchor=state.spaceFocusStep>=1?focusZoomAnchor():null;
 if(focusAnchor){cx=focusAnchor.cx;cy=focusAnchor.cy}
 else{if(cx===undefined)cx=innerWidth/2;if(cy===undefined)cy=innerHeight/2}
 // Anchor to the transform actually rendered beneath the pointer. Using a
 // pending animation target here makes zoom drift away from pen/tablet input.
 const currentScale=state.scale;
 const wx=(cx-state.x)/currentScale;
 const wy=(cy-state.y)/currentScale;
 const ns=clampScale(currentScale*f);
 state.targetX=cx-wx*ns;
 state.targetY=cy-wy*ns;
 state.targetScale=ns;
 state.x=state.targetX;
 state.y=state.targetY;
 state.scale=ns;
 if(ns!==currentScale){
  releaseReadingScrollForZoom(ns);
  // capped card height changes with scale; recenter vertically around the zoom anchor
  const n=state.selected;
  if(readingScrollCard===n?.el){
   const delta=cy-(state.y+(n.y+n.el.offsetHeight/2)*ns);
   state.y+=delta;state.targetY+=delta;
  }
 }
 markCameraMoving();
 apply();
}

function cardBounds(){
 if(!state.notes.length)return null;
 let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
 state.notes.forEach(n=>{
  const w=n.el.offsetWidth;
  const h=cardNaturalHeight(n);
  left=Math.min(left,n.x);
  top=Math.min(top,n.y);
  right=Math.max(right,n.x+w);
  bottom=Math.max(bottom,n.y+h);
 });
 return {minX:left,minY:top,maxX:right,maxY:bottom};
}

function sync(){state.targetX=state.x;state.targetY=state.y;state.targetScale=state.scale}
let motionHintTimer=0;
const motionRasterCards=new Set();
// Keep overview bitmaps cached, including after navigation settles. Reading
// releases the cache so HTML/SVG text can rasterize at its final reading scale.
function beginCameraMotion(){
 const hint=overviewRendering||state.overviewActive?'transform':state.pan?'translate':'transform';
 if(world.style.willChange!==hint)world.style.willChange=hint;
 if(!document.body.classList.contains("camera-moving")){
  document.body.classList.add("camera-moving");
  // Cache only the visible reading cards. A world-wide cache selector
  // invalidates every card subtree each time Space switches reading views.
  if(!overviewRendering&&!state.overviewActive)for(const n of state.notes){
   if(n.el.classList.contains('offscreen'))continue;
   n.el.style.willChange='transform';motionRasterCards.add(n.el);
  }
  hideTextHighlighter();
 }
}
function markCameraMoving(){
 beginCameraMotion();
 clearTimeout(motionHintTimer);
 motionHintTimer=setTimeout(()=>{
  motionHintTimer=0;
  if(!state.raf&&!cameraInputFrame)finishCameraMotion();
 },120);
}
function finishCameraMotion(){
 if(state.pan||state.raf||cameraInputFrame||fallbackWheelTimer)return;
 clearTimeout(motionHintTimer);motionHintTimer=0;
 document.body.classList.remove("camera-moving","card-traveling");
 syncCardScrollbar();
 for(const el of motionRasterCards)el.style.willChange='';
 motionRasterCards.clear();
 if(!overviewRendering&&!state.overviewActive&&world.style.willChange)world.style.willChange="";
 save();
}
function animate(responseMs=32){
 beginCameraMotion();
 clearTimeout(motionHintTimer);motionHintTimer=0;
 if(state.raf)return;
 let lastFrame=0;
 const tick=()=>{
  const now=performance.now();
  const elapsed=lastFrame?Math.min(50,now-lastFrame):1000/60;
  lastFrame=now;
  const response=1-Math.exp(-elapsed/responseMs);
  state.x+=(state.targetX-state.x)*response;
  state.y+=(state.targetY-state.y)*response;
  state.scale+=(state.targetScale-state.scale)*response;
  apply();
  if(Math.abs(state.x-state.targetX)<.08&&Math.abs(state.y-state.targetY)<.08&&Math.abs(state.scale-state.targetScale)<.0005){
   state.x=state.targetX;state.y=state.targetY;state.scale=state.targetScale;state.raf=0;apply();finishCameraMotion();return;
  }
  state.raf=requestAnimationFrame(tick);
 };
 state.raf=requestAnimationFrame(tick);
}
function queueCamera(x,y,scale,smooth=false){
 state.targetX=x;state.targetY=y;state.targetScale=clampScale(scale);
 if(smooth){
  if(cameraInputFrame){cancelAnimationFrame(cameraInputFrame);cameraInputFrame=0}
  animate(typeof smooth==="number"?smooth:32);return
 }
 if(state.raf){cancelAnimationFrame(state.raf);state.raf=0}
 if(cameraInputFrame)return;
 cameraInputFrame=requestAnimationFrame(()=>{
  cameraInputFrame=0;
  state.x=state.targetX;state.y=state.targetY;state.scale=state.targetScale;
  markCameraMoving();apply();
 });
}
function queueWheelZoom(exponent,cx,cy,smooth){
 showOnlyCardTemporarily(state.hand);
 const focusAnchor=state.spaceFocusStep>=1?focusZoomAnchor():null;
 if(focusAnchor){cx=focusAnchor.cx;cy=focusAnchor.cy}
 const s=state.targetScale,scale=clampScale(s*2**exponent);
 const wx=(cx-state.targetX)/s,wy=(cy-state.targetY)/s;
 if(scale!==s){
  releaseReadingScrollForZoom(scale);
  const n=state.selected;
  if(readingScrollCard===n?.el){
   const targetY=cy-wy*scale;
   const delta=cy-(targetY+(n.y+n.el.offsetHeight/2)*scale);
   smooth=false;
   queueCamera(cx-wx*scale,targetY+delta,scale,false);
   return;
  }
 }
 queueCamera(cx-wx*scale,cy-wy*scale,scale,smooth);
}
function canvasWheelExponent(e){
 // Same logarithmic mapping as D3, with twice its default mouse gain.
 const unit=e.deltaMode===1?.05:e.deltaMode===2?1:.002;
 return Math.max(-2,Math.min(2,-e.deltaY*unit*2*wheelZoomSensitivity(e,navigation)));
}
function moveTo(x,y,s=state.targetScale,readingFocus=false){
 if(!Number.isFinite(x)||!Number.isFinite(y)||!Number.isFinite(s))return;
 interruptCamera();
 state.targetX=x;state.targetY=y;state.targetScale=clampScale(s);
 if(!state.overviewActive&&overviewRendering&&state.scale<.6&&s>=.6){
  // Focus leaves the overview behind. Do not carry hundreds of distant
  // card rasters through the zoom while reading gaps are being inserted.
  cardVisibility?.disconnect();overviewCullingPaused=true;
  cullCardsAtCamera(x,y,state.targetScale);world.dataset.overviewRender='false';
 }
 animate(readingFocus&&state.notes.length>=150?20:32)
}
function zoom(f,cx,cy){
 zoomPrecise(f,cx,cy);
 clearTimeout(state.saveTimer);state.saveTimer=setTimeout(save,180);
}
function snapshotData(){return {x:state.x,y:state.y,scale:state.scale,nextId:state.nextId,layoutMode:state.layoutMode,overviewActive:state.overviewActive,groups:indexGroups.map(group=>({...group,cards:[...group.cards]})),readingCards:[...readingSession.cards.keys()],notes:state.notes.map(n=>({id:n.id,md:n.md,x:n.x,y:n.y,w:n.type==="map"?(n.mapWidth||n.width||n.el.offsetWidth):(n.width||n.el.offsetWidth),h:n.mapHeight,mapWidth:n.mapWidth,mapHeight:n.mapHeight,font:n.font||"mono",size:n.size||newCardSize(),type:n.type||"note",mapColor:n.mapColor||"default",highlights:(n.highlights||[]).map(item=>({...item,...(Array.isArray(item.mathSources)?{mathSources:[...item.mathSources]}:{})})),mapFont:n.mapFont||"modern",sourceName:n.sourceName||undefined,createdAt:n.createdAt,mapSettings:n.mapSettings||undefined,mapPaletteSeed:n.mapPaletteSeed||undefined}))}}
function snapshot(){return JSON.stringify(snapshotData())}
function history(){
 if(state.historyLock)return;
 const s=snapshot();
 if(state.undo.at(-1)!==s){state.undo.push(s);if(state.undo.length>80)state.undo.shift();state.redo=[]}
}
function restore(s){
 const d=JSON.parse(s);state.historyLock=true;restoreIndexGroups(d.groups);
 state.layoutMode=d.layoutMode==='reading'?'reading':'compact';state.overviewActive=d.overviewActive===true;
 state.notes.forEach(disposeCard);state.notes=[];state.selected=null;
 (d.notes||[]).forEach(n=>{
  const created=n.type==="map"
   ? makeMap(n.md,n.x,n.y,n.w,n.h,false,n.id,n.mapColor??"default",n.mapFont,n.size,n.highlights,n.sourceName,n.createdAt??null,n.mapSettings??n.experimentalMap,true)
   : makeNote(n.md,n.x,n.y,n.w,false,n.id,n.font,n.size,n.mapColor??"default",n.mapFont,n.mapWidth,n.mapHeight,n.highlights,n.sourceName,n.createdAt??null,n.mapSettings??n.experimentalMap);
  if(created&&Number.isFinite(n.mapPaletteSeed))created.mapPaletteSeed=n.mapPaletteSeed;
 });
 state.x=Number.isFinite(d.x)?d.x:innerWidth/2;
 state.y=Number.isFinite(d.y)?d.y:innerHeight/2;
 state.scale=clampScale(Number.isFinite(d.scale)?d.scale:1);
 restoreReadingSession(d.readingCards);
 state.nextId=d.nextId||state.nextId;sync();apply();world.style.willChange=overviewRendering?'transform':'';
 state.historyLock=false;save();empty();
}
function undo(){if(!state.undo.length)return;state.redo.push(snapshot());restore(state.undo.pop())}
function redo(){if(!state.redo.length)return;state.undo.push(snapshot());restore(state.redo.pop())}
function cancelRecoveryIdle(){
 if(recoveryIdle){cancelIdleCallback(recoveryIdle);recoveryIdle=0}
}
function persistRecovery(data=snapshotData()){
 if(recoveryLoading)return Promise.resolve(false);
 const write=recovery.save(data).then(success=>{
  const hint=$('#hint');
  recoverySaveFailed=!success;
  if(!success){hint.dataset.recoveryError='true';hint.style.opacity='1';hint.textContent='Local recovery could not be saved. Download your canvas with Ctrl/⌘+S.'}
  else if(hint.dataset.recoveryError){delete hint.dataset.recoveryError;hint.style.opacity='';hint.textContent=''}
  return success;
 });
 recoveryWritePromise=write;
 write.then(()=>{if(recoveryWritePromise===write)recoveryWritePromise=null},()=>{if(recoveryWritePromise===write)recoveryWritePromise=null});
 return write;
}
function save(){
 if(recoveryLoading)return;
 clearTimeout(state.saveTimer);cancelRecoveryIdle();
 state.saveTimer=setTimeout(()=>{
  state.saveTimer=0;
  const write=()=>{
   recoveryIdle=0;
   if(state.raf||state.pan||state.resize||cameraInputFrame||motionHintTimer){save();return}
   persistRecovery();
  };
  if(window.requestIdleCallback)recoveryIdle=requestIdleCallback(write,{timeout:1000});else write();
 },200);
}
function flushSave(){
 clearTimeout(state.saveTimer);state.saveTimer=0;cancelRecoveryIdle();
 return persistRecovery();
}
async function flushPendingCanvasSave(){
 if(recoverySaveFailed||state.saveTimer||recoveryIdle)return flushSave();
 return recoveryWritePromise||true;
}

function positionEmptyIntro(){
 if(state.notes.length)return;
 $('#empty').style.inset='0';
}
function empty(){$("#empty").style.display=state.notes.length?"none":"grid";if(!state.notes.length)positionEmptyIntro();scheduleCardIndex()}


function indexHeading(md,id,fallback=''){
 md=markdownDocumentBody(md);
 // Use the same Markdown parser as the cards, including Setext headings.
 // A template keeps images and other embedded content inert during indexing.
 if(window.marked){
  const content=document.createElement("template");
  content.innerHTML=safeMarkdown(String(md));
  for(const heading of content.content.querySelectorAll("h1,h2,h3,h4,h5,h6")){
   const label=heading.textContent.trim();
   if(label)return label;
  }
  return fallback||`Card ${id}`;
 }
 let fence=null;
 for(const line of String(md).split(/\r?\n/)){
  const delimiter=/^ {0,3}(`{3,}|~{3,})/.exec(line);
  if(delimiter){
   const run=delimiter[1];
   if(!fence)fence=run;
   else if(run[0]===fence[0]&&run.length>=fence.length)fence=null;
   continue;
  }
  if(fence)continue;
  const heading=/^ {0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/.exec(line);
  if(heading){
   const text=document.createElement("div");text.innerHTML=safeMarkdown(heading[1]);
   return text.textContent.trim()||`Card ${id}`;
  }
 }
 return fallback||`Card ${id}`;
}
function scheduleCardIndex(){
 if(indexFrame)return;
 indexFrame=requestAnimationFrame(()=>{indexFrame=0;renderCardIndex()});
}
function editIndexHeading(n){
 const row=[...$("#indexEntries").children].find(row=>row.querySelector("[data-card-id]")?.dataset.cardId===String(n.id));
 if(!row)return;
 const documentSource=markdownDocumentBody(n.md),tokens=window.marked?.lexer(documentSource)||[];
 let offset=n.md.length-documentSource.length,range=null;
 for(const token of tokens){
  if(token.type==="heading"&&token.text.trim()){
   range={start:offset,end:offset+token.raw.length,depth:token.depth,ending:token.raw.match(/(?:\r?\n)+$/)?.[0]||""};break;
  }
  offset+=token.raw.length;
 }
 // Nested or HTML headings are best edited with their surrounding source.
 if(!range&&indexHeading(n.md,n.id)!==`Card ${n.id}`){editNote(n);return}
 const input=document.createElement("input");input.type="text";
 input.setAttribute("aria-label","Edit card heading");
 input.value=range?n.indexTitle:"";input.placeholder="Card heading";
 const form=document.createElement("form");form.className="index-edit";
 const saveButton=document.createElement("button");saveButton.type="submit";saveButton.textContent="Save";
 const cancel=document.createElement("button");cancel.type="button";cancel.textContent="Cancel";
 const finish=()=>{
  renderCardIndex();
  [...$("#indexEntries [data-card-id]")].find(button=>button.dataset.cardId===String(n.id))?.focus();
 };
 cancel.onclick=finish;
 form.onkeydown=e=>{e.stopPropagation();if(e.key==="Escape"){e.preventDefault();finish()}};
 form.onsubmit=e=>{
  e.preventDefault();const title=input.value.trim();
  if(!title){input.setCustomValidity("Enter a heading.");input.reportValidity();return}
  if(!range||title!==n.indexTitle){
   history();
   const heading=`${"#".repeat(range?.depth||1)} ${title}${range?range.ending:"\n"}`;
   n.md=range?n.md.slice(0,range.start)+heading+n.md.slice(range.end):heading+"\n"+n.md;
   if(n.type==="map")n.mapReady=renderMap(n);
   else updateMarkdownBody(n);
   updateCardHeading(n);layoutCards();save();
  }
  if(indexFrame){cancelAnimationFrame(indexFrame);indexFrame=0}
  finish();
 };
 input.oninput=()=>input.setCustomValidity("");
 form.append(input,saveButton,cancel);row.replaceChildren(form);input.focus();input.select();
}
function indexSubtopics(n){
 if(n.type!=="map"){
  const headings=[...n.el.querySelectorAll(".cardbody h1,.cardbody h2,.cardbody h3,.cardbody h4,.cardbody h5,.cardbody h6")];
  const title=headings.find(el=>el.textContent.trim());
  return headings.filter(el=>el!==title&&el.textContent.trim()).map(el=>({label:el.textContent.trim(),depth:Number(el.tagName.slice(1))-1,el}));
 }
 if(!n.mapInstance||!n.mapIndexRoot)return [];
 if(n.readingTopicsRoot===n.mapIndexRoot)return n.readingTopics||[];
 const topics=[];
 const visit=(node,ancestors)=>{
  const text=document.createElement("div");text.innerHTML=node.content||"";
  if(ancestors.length&&text.textContent.trim())topics.push({label:text.textContent.trim(),depth:ancestors.length-1,node,ancestors});
  for(const child of node.children||[])visit(child,[...ancestors,node]);
 };
 visit(n.mapIndexRoot,[]);n.readingTopicsRoot=n.mapIndexRoot;n.readingTopics=topics;return topics;
}
async function focusIndexSubtopic(n,topic,expandSubtree=false){
 select(n);
 if(n.type==="map"){
  const map=n.mapInstance;
  if(!map)return;
  for(const ancestor of topic.ancestors)if(ancestor.payload)ancestor.payload.fold=0;
  if(expandSubtree){
   const unfold=node=>{if(node.payload)node.payload.fold=0;for(const child of node.children||[])unfold(child)};
   unfold(topic.node);
  }
  await map.setData();
  if(state.selected!==n||n.mapInstance!==map)return;
  const svg=n.el.querySelector(".map-pane svg");
  const target=[...svg.querySelectorAll(".markmap-node")].find(el=>el.__data__===topic.node||(topic.node.state?.id!==undefined&&el.__data__?.state?.id===topic.node.state.id));
  if(!target)return;
  const transform=d3.zoomTransform(svg);
  const paneWidth=svg.clientWidth,paneHeight=svg.clientHeight;
  const rect=topic.node.state.rect,center=[rect.x+rect.width/2,rect.y+rect.height/2];
  const focused=d3.zoomIdentity.translate(paneWidth/2,paneHeight/2).scale(transform.k).translate(-center[0],-center[1]);
  d3.select(svg).transition().duration(320).ease(d3.easeCubicOut).call(map.zoom.transform,focused);
  return;
 }
 const el=topic.el;if(!el?.isConnected)return;
 const body=n.el.querySelector('.cardbody');
 const markTarget=()=>{
  el.classList.remove("index-target");void el.offsetWidth;el.classList.add("index-target");
  setTimeout(()=>el.classList.remove("index-target"),1800);
 };
 if(readingScrollContext(n)){
  // In reading focus, keep the camera still and scroll the card body to the heading.
  const bodyRect=body.getBoundingClientRect(),elRect=el.getBoundingClientRect(),scale=state.scale;
  body.scrollTop+=(elRect.top-bodyRect.top-56)/scale;
  updateReadingProgress();markTarget();return;
 }
 clearReadingScroll();
 const rect=el.getBoundingClientRect();
 const point=worldPoint(rect.left,rect.top);
 const viewportWidth=innerWidth-($("#cardIndex").hidden?0:$("#cardIndex").offsetWidth+28);
 const scale=clampScale(Math.max(.5,Math.min(1.5,(viewportWidth-80)/n.el.offsetWidth)));
 moveTo(innerWidth-viewportWidth/2-(n.x+n.el.offsetWidth/2)*scale,110-point.y*scale,scale);
 markTarget();
}
function renderIndexTopics(n,topics,container){
 const roots=[],stack=[];
 for(const [i,topic] of topics.entries()){
  const item={topic,key:String(topic.node?.state?.path||i),children:[]};
  while(stack.length&&stack.at(-1).topic.depth>=topic.depth)stack.pop();
  (stack.length?stack.at(-1).children:roots).push(item);stack.push(item);
 }
 n.indexTopicExpanded??=new Set();
 let count=0;
 const append=(items,parent)=>{
  for(const item of items){
   const {topic,key}=item;
   const group=document.createElement("div"),row=document.createElement("div");row.className="index-topic-row";
   const link=document.createElement("button");link.type="button";link.className="index-subtopic";link.textContent=topic.label;link.title=topic.label;
   link.onclick=event=>{
    const expandSubtree=event.ctrlKey||event.metaKey;
    if(expandSubtree&&item.children.length){
     n.indexTopicExpanded??=new Set();
     const expand=item=>{if(item.children.length)n.indexTopicExpanded.add(item.key);item.children.forEach(expand)};expand(item);
     renderCardIndex();
    }
    if(innerWidth<700)setIndexOpen(false);focusIndexSubtopic(n,topic,expandSubtree);
   };
   row.append(link);group.append(row);parent.append(group);
   if(item.children.length){
    const toggle=document.createElement("button");toggle.type="button";toggle.className="index-topic-expand";toggle.innerHTML=ICONS.chevron;
    toggle.setAttribute("aria-label",`Subtopics: ${topic.label}`);
    const children=document.createElement("div");children.className="index-topic-children";children.id=`index-topic-${n.id}-${count++}`;children.hidden=!n.indexTopicExpanded.has(key);
    toggle.setAttribute("aria-controls",children.id);toggle.setAttribute("aria-expanded",String(!children.hidden));
    toggle.onclick=()=>{const open=children.hidden;if(open)n.indexTopicExpanded.add(key);else n.indexTopicExpanded.delete(key);setIndexDisclosure(children,open);toggle.setAttribute("aria-expanded",String(open))};
    row.prepend(toggle);group.append(children);append(item.children,children);
   }else row.classList.add("index-topic-leaf");
  }
 };
 append(roots,container);
}
function setIndexDisclosure(panel,open){panel.hidden=!open}
const GROUP_COLORS=['#f97316','#ec4899','#8b5cf6','#3b82f6','#06b6d4','#22c55e','#eab308','#ef4444'];
function randomGroupColor(){const unused=GROUP_COLORS.filter(color=>!indexGroups.some(g=>g.color===color)),colors=unused.length?unused:GROUP_COLORS;return colors[Math.floor(Math.random()*colors.length)]}
let indexGroups=[],indexAnchor=null;
const indexSelection=new Set();
function restoreIndexGroups(groups){
 indexSelection.clear();indexAnchor=null;
 indexGroups=Array.isArray(groups)?groups.filter(g=>g&&typeof g.id==='string').map(g=>({id:g.id,name:String(g.name||'Group').slice(0,80),color:/^#[0-9a-f]{6}$/i.test(g.color)?g.color:'#8094ac',collapsed:g.collapsed===true,cards:Array.isArray(g.cards)?g.cards.map(Number).filter(Number.isFinite):[]})):[];
}
function syncIndexSelection(){
 const valid=new Set(state.notes.map(n=>n.id));
 for(const id of indexSelection)if(!valid.has(id))indexSelection.delete(id);
 for(const g of indexGroups)g.cards=g.cards.filter(id=>valid.has(id));
 indexGroups=indexGroups.filter(g=>g.cards.length);
}
// Canvas keeps natural creation order (state.notes); the index shows ungrouped
// cards as a LIFO stack (newest first) above groups.
function orderedIndexNotes(){
 syncIndexSelection();
 const membership=new Map();for(const group of indexGroups)for(const id of group.cards)membership.set(id,group);
 const buckets=new Map(indexGroups.map(group=>[group,[]])),ungrouped=[];
 for(const note of state.notes){const group=membership.get(note.id);(group?buckets.get(group):ungrouped).push(note)}
 for(const group of indexGroups)group.cards=buckets.get(group).map(n=>n.id);
 return [...ungrouped.reverse(),...indexGroups.flatMap(group=>buckets.get(group))];
}
function syncGroupOrder(){orderedIndexNotes()}
function groupChange(action){history();action();syncGroupOrder();save();renderCardIndex()}
function updateSelectionBar(){
 const bar=$('#indexSelectionBar'),count=indexSelection.size;
 bar.hidden=!count;
 if(count){
  $('#indexSelectionCount').textContent=`${count} selected`;
  const oneGroup=indexGroups.find(g=>[...indexSelection].every(id=>g.cards.includes(id)));
  const label=oneGroup?'Ungroup':'Group';
  $('#indexGroupSelected').textContent=label;
  $('#indexGroup').title=`${label} selected cards (Ctrl/⌘+G)`;
  $('#indexGroup').setAttribute('aria-label',`${label} selected cards`);
  $('#indexGroup').classList.toggle('active',Boolean(oneGroup));
 }else $('#indexGroup').classList.remove('active');
}
function paintIndexSelection(){
 syncIndexSelection();
 const notes=new Map(state.notes.map(n=>[String(n.id),n]));
 for(const entry of $('#indexEntries').querySelectorAll('.index-entry')){
  const n=notes.get(entry.dataset.indexCardId),picked=Boolean(n&&indexSelection.has(n.id));
  entry.classList.toggle('group-picked',picked);entry.querySelector('[data-card-id]')?.setAttribute('aria-pressed',String(picked));
 }
 for(const header of $('#indexEntries').querySelectorAll('.index-group-header[data-group-id]')){
  const g=indexGroups.find(g=>g.id===header.dataset.groupId),cards=state.notes.filter(n=>g?.cards.includes(n.id));
  header.classList.toggle('group-picked',cards.length>0&&cards.every(n=>indexSelection.has(n.id)));
 }
 updateSelectionBar();
}
function selectIndexCard(n,event){
 const add=event.ctrlKey||event.metaKey;
 const entries=[...$('#indexEntries').querySelectorAll('.index-entry:not([hidden])')].map(entry=>state.notes.find(n=>String(n.id)===entry.dataset.indexCardId)).filter(Boolean);
 if(event.shiftKey){
  const anchorId=indexAnchor??state.selected?.id??n.id;
  const anchor=entries.findIndex(card=>card.id===anchorId),end=entries.indexOf(n);
  if(!add)indexSelection.clear();
  if(anchor>=0&&end>=0){
   for(const card of entries.slice(Math.min(anchor,end),Math.max(anchor,end)+1))indexSelection.add(card.id);
   indexAnchor=anchorId;
  }else{indexSelection.add(n.id);indexAnchor=n.id}
 }else if(add){if(indexSelection.has(n.id))indexSelection.delete(n.id);else indexSelection.add(n.id);indexAnchor=n.id}
 else{indexSelection.clear();indexSelection.add(n.id);indexAnchor=n.id}
 paintIndexSelection();
}
function toggleIndexGrouping(){
 syncIndexSelection();
 const cards=state.notes.filter(n=>indexSelection.has(n.id));
 if(!cards.length&&state.selected){cards.push(state.selected);indexSelection.add(state.selected.id)}
 if(!cards.length){paintIndexSelection();return}
 const ids=new Set(cards.map(n=>n.id));
 const group=indexGroups.find(g=>g.cards.length>=ids.size&&[...ids].every(id=>g.cards.includes(id)));
 groupChange(()=>{
  for(const g of indexGroups)g.cards=g.cards.filter(id=>!ids.has(id));
  indexGroups=indexGroups.filter(g=>g.cards.length);
  if(!group)indexGroups.push({id:crypto.randomUUID(),name:`Group ${indexGroups.length+1}`,color:randomGroupColor(),collapsed:false,cards:cards.map(n=>n.id)});
 });
 paintIndexSelection();
 const hint=$("#hint");hint.textContent=group?`Ungrouped ${ids.size} cards`:`Grouped ${ids.size} cards`;
 setTimeout(()=>{if(hint.textContent.startsWith(group?'Ungrouped':'Grouped'))hint.textContent=''},1800);
}
function indexGroupingKey(e){
 if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='g'&&!e.altKey&&!e.shiftKey&&!editor.classList.contains('open')&&!e.target.closest?.('input,textarea,select,[contenteditable="true"]')&&e.target!==$('#canvasSearch')){
  e.preventDefault();e.stopPropagation();toggleIndexGrouping();return true;
 }
 return false;
}
function ungroupIndexGroup(group){groupChange(()=>{indexGroups=indexGroups.filter(g=>g.id!==group.id)})}
function indexGroupHeader(group){
 const header=document.createElement('div');header.className='index-group-header';header.dataset.groupId=group.id;header.style.setProperty('--group-color',group.color);header.tabIndex=0;header.title='Click the count to select the group · Ctrl/⌘+G to ungroup';
 header.addEventListener('keydown',e=>{if(e.target.matches('input'))e.stopPropagation()});
 header.onclick=e=>{
  if(e.target.closest('button,input:not([type="color"]),details'))return;
  const cards=state.notes.filter(n=>group.cards.includes(n.id));
  if(!e.ctrlKey&&!e.metaKey)indexSelection.clear();
  for(const n of cards)indexSelection.add(n.id);
  indexAnchor=cards[0]?.id??null;paintIndexSelection();
 };
 const toggle=document.createElement('button');toggle.type='button';toggle.className='index-group-toggle';toggle.innerHTML=ICONS.chevron;toggle.setAttribute('aria-label','Toggle group');toggle.setAttribute('aria-expanded',String(!group.collapsed));toggle.onclick=()=>groupChange(()=>{group.collapsed=!group.collapsed});
 const name=document.createElement('input');name.value=group.name;name.maxLength=80;name.setAttribute('aria-label','Group name');name.onchange=()=>groupChange(()=>{group.name=name.value.trim()||'Group'});
 const color=document.createElement('input');color.type='color';color.value=group.color;color.title='Group color';color.setAttribute('aria-label','Group color');color.onchange=()=>groupChange(()=>{group.color=color.value});
 const count=document.createElement('span'),totalCount=group.cards.length;count.className='index-group-count';count.textContent=totalCount;count.title=`${totalCount} card${totalCount===1?'':'s'} in this group · Click to select group`;
 const menu=document.createElement('details');menu.className='index-group-options';
 const summary=document.createElement('summary');summary.textContent='···';summary.title='Group options';summary.setAttribute('aria-label','Group options');
 const panel=document.createElement('div');panel.className='index-group-menu';
 const label=document.createElement('label');label.textContent='Accent';label.append(color);
 const ungroup=document.createElement('button');ungroup.type='button';ungroup.className='index-group-ungroup';ungroup.textContent='Ungroup';ungroup.onclick=()=>ungroupIndexGroup(group);
 panel.append(label,ungroup);menu.append(summary,panel);
 header.append(toggle,name,count,menu);return header;
}
// Reorder cards through the canonical stack so every other card reflows with them.
function commitIndexOrder(ordered,membershipOverrides=new Map()){
 history();
 syncIndexSelection();
 state.notes=[...ordered].reverse();
 if(membershipOverrides.size){
  for(const [id,groupId] of membershipOverrides){
   for(const g of indexGroups)g.cards=g.cards.filter(cardId=>cardId!==id);
   if(groupId){const g=indexGroups.find(group=>group.id===groupId);if(g)g.cards.push(id)}
  }
 }
 syncGroupOrder();
 layoutCards(true);
 fit(false);
 save();
 if(indexFrame){cancelAnimationFrame(indexFrame);indexFrame=0}
 renderCardIndex();
}
function reorderIndexCards(ids,targetId,after=false){
 const moving=new Set(ids.map(Number));
 const ordered=orderedIndexNotes();
 const block=ordered.filter(n=>moving.has(n.id));if(!block.length)return;
 const rest=ordered.filter(n=>!moving.has(n.id));
 const targetIndex=rest.findIndex(n=>String(n.id)===String(targetId));
 if(targetIndex<0)return;
 rest.splice(targetIndex+(after?1:0),0,...block);
 const targetGroup=indexGroups.find(g=>g.cards.includes(Number(targetId)));
 const overrides=new Map(block.map(n=>[n.id,targetGroup?.id??null]));
 commitIndexOrder(rest,overrides);
}
function reorderIndexCard(id,targetId,after=false){
 const ids=indexSelection.size>1&&indexSelection.has(Number(id))?[...indexSelection]:[Number(id)];
 reorderIndexCards(ids,targetId,after);
}
function moveIndexCardBy(id,delta){
 const ordered=orderedIndexNotes(),i=ordered.findIndex(n=>String(n.id)===String(id));
 const next=ordered[i+delta];if(!next)return;
 reorderIndexCard(id,next.id,delta>0);
 const button=$("#indexEntries").querySelector(`[data-card-id="${id}"]`);
 button?.focus({preventScroll:true});
 revealIndexSelection();
}
function moveIndexCardsToGroup(ids,groupId){
 const group=indexGroups.find(g=>g.id===groupId);if(!group)return;
 commitIndexOrder([...state.notes],new Map(ids.map(id=>[Number(id),group.id])));
}
function renderCardIndex(){
 hidePaletteTitle();
 const list=$("#indexEntries"),fragment=document.createDocumentFragment();
 const ordered=orderedIndexNotes();
 const membership=new Map();for(const group of indexGroups)for(const id of group.cards)membership.set(id,group);
 const positions=new Map(state.notes.map((n,i)=>[n.id,i]));
 let lastGroup=null;
 for(const n of ordered){
  const i=positions.get(n.id),group=membership.get(n.id);
  if(group!==lastGroup){if(group)fragment.append(indexGroupHeader(group));else if(lastGroup){const label=document.createElement('div');label.className='index-group-header index-ungrouped';label.textContent='Ungrouped';fragment.append(label)}lastGroup=group}
  if(n.indexSource!==n.md){n.indexSource=n.md;n.indexTitle=indexHeading(n.md,n.id,sourceTitle(n))}
  const button=document.createElement("button");button.type="button";button.dataset.cardId=n.id;button.draggable=true;
  button.dataset.indexNumber=String(i+1);
  const label=document.createElement("span");label.textContent=n.indexTitle;button.title=n.indexTitle;
  button.dataset.cardTitle=n.indexTitle;button.setAttribute("aria-label",`${i+1}: ${n.indexTitle}`);
  if($("#cardIndex").dataset.view==="palette")button.removeAttribute("title");
  button.append(label);button.setAttribute("aria-current",String(state.selected===n));
  const row=document.createElement("div");row.className="index-row";row.draggable=true;
  button.setAttribute("aria-keyshortcuts","F2");
  row.append(button);
  const entry=document.createElement("div");entry.className="index-entry";entry.dataset.indexCardId=n.id;entry.append(row);
  entry.dataset.mapColor=n.mapColor||"default";applyCardColor(entry,n.mapColor);
  if(group){entry.dataset.groupId=group.id;entry.style.setProperty('--group-color',group.color)}
  const grip=document.createElement("button");grip.type="button";grip.className="index-reorder";grip.draggable=true;grip.innerHTML=ICONS.grip;
  grip.setAttribute("aria-label",`Reorder: ${n.indexTitle}`);grip.title="Drag to reorder · Alt + ↑ / ↓";
  row.append(grip);
  const topics=indexSubtopics(n);
  if(topics.length){
   const toggle=document.createElement("button");toggle.type="button";toggle.className="index-expand";
   toggle.innerHTML=ICONS.chevron;toggle.setAttribute("aria-label",`Subtopics: ${n.indexTitle}`);
   const children=document.createElement("div");children.className="index-subtopics";children.id=`index-topics-${n.id}`;children.hidden=!n.indexExpanded;
   toggle.setAttribute("aria-controls",children.id);toggle.setAttribute("aria-expanded",String(Boolean(n.indexExpanded)));
   toggle.onclick=()=>{n.indexExpanded=!n.indexExpanded;setIndexDisclosure(children,n.indexExpanded);toggle.setAttribute("aria-expanded",String(n.indexExpanded))};
   renderIndexTopics(n,topics,children);
   row.prepend(toggle);entry.append(children);
  }
  fragment.appendChild(entry);
 }
 list.replaceChildren(fragment);paintIndexSelection();$("#indexCount").textContent=state.notes.length;
 $("#indexEmpty").hidden=state.notes.length>0;
 applyCanvasSearch();
 revealIndexSelection();
}

function highlightCanvasSearch(reveal=false){
 const previous=highlightCanvasSearch.card;
 if(previous){
  let restoreHighlights=false;
  for(const mark of previous.querySelectorAll('mark.canvas-search-match')){
   if(mark.querySelector('[data-highlight-id]'))restoreHighlights=true;
   const parent=mark.parentNode;mark.replaceWith(document.createTextNode(mark.textContent));parent.normalize();
  }
  for(const text of previous.querySelectorAll('.canvas-search-map-match'))text.classList.remove('canvas-search-map-match');
  const note=restoreHighlights&&state.notes.find(note=>note.el===previous);if(note?.highlights?.length)ConceptTextHighlights.paint(previous.querySelector('.cardbody'),note.highlights);
 }
 const n=state.selected,query=$("#canvasSearch").value.trim();
 highlightCanvasSearch.card=n?.el||null;
 if(!n||!query)return;
 const terms=[...new Set(query.split(/\s+/).filter(Boolean))].sort((a,b)=>b.length-a.length);
 const pattern=terms.map(term=>term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
 const expression=new RegExp(pattern,'gi');
 const root=n.el.querySelector('.cardbody');if(!root)return;
 const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode(node){
  return node.parentElement.closest('script,style,svg,.katex,.canvas-search-match')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT;
 }});
 const nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
 for(const node of nodes){
  const source=node.nodeValue;expression.lastIndex=0;
  const matches=[...source.matchAll(expression)];if(!matches.length)continue;
  const fragment=document.createDocumentFragment();let offset=0;
  for(const match of matches){
   fragment.append(document.createTextNode(source.slice(offset,match.index)));
   const mark=document.createElement('mark');mark.className='canvas-search-match';mark.textContent=match[0];fragment.append(mark);offset=match.index+match[0].length;
  }
  fragment.append(document.createTextNode(source.slice(offset)));node.replaceWith(fragment);
 }
 for(const text of root.querySelectorAll('svg text')){expression.lastIndex=0;if(expression.test(text.textContent))text.classList.add('canvas-search-map-match')}
 if(reveal&&n.type!=='map'){
  const first=root.querySelector('mark.canvas-search-match');
  if(first){const box=root.getBoundingClientRect(),hit=first.getBoundingClientRect();root.scrollTop+=(hit.top-box.top)/state.scale-root.clientHeight/3}
 }
}

function applyCanvasSearch(){
 const query=$("#canvasSearch").value.trim().toLocaleLowerCase();
 const terms=query.split(/\s+/).filter(Boolean);
 highlightCanvasSearch();
 const entries=$('#indexEntries').children,groups=new Map(indexGroups.map(g=>[g.id,g]));
 let matches=0;
 const notes=new Map(state.notes.map(n=>[String(n.id),n]));
 for(const entry of entries){
  const n=notes.get(entry.dataset.indexCardId);if(!n)continue;
  if(n.searchSource!==n.md){n.searchSource=n.md;n.searchText=String(n.md).toLocaleLowerCase()}
  const match=terms.every(term=>n.searchText.includes(term));
  entry.hidden=!match||(!terms.length&&groups.get(entry.dataset.groupId)?.collapsed===true);
  if(match)matches++;
 }
 for(const header of $('#indexEntries').querySelectorAll('.index-group-header')){
  let entry=header.nextElementSibling,matching=false;
  while(entry&&!entry.classList.contains('index-group-header')){if(!entry.hidden)matching=true;entry=entry.nextElementSibling}
  header.hidden=terms.length>0&&!matching;
 }
 if(!terms.length){$('#searchStatus').hidden=true;return}
 const status=$("#searchStatus");status.hidden=false;
 status.textContent=matches?matches+' of '+state.notes.length+' cards':'No matching cards';
 hidePaletteTitle();
}
$("#canvasSearch").addEventListener('input',applyCanvasSearch);
$("#canvasSearch").addEventListener('keydown',e=>{
 e.stopPropagation();
 if(e.key==='Escape'){e.preventDefault();e.target.value='';applyCanvasSearch();e.target.blur()}
 if(e.key==='Enter'){
  e.preventDefault();
  const button=$("#indexEntries .index-entry:not([hidden]) button[data-card-id]");
  if(button)button.click();
 }
});

let indexRevealFrame=0;
const paletteTitleTooltip=document.createElement("div");
paletteTitleTooltip.id="paletteTitleTooltip";paletteTitleTooltip.className="palette-title-tooltip";paletteTitleTooltip.role="tooltip";paletteTitleTooltip.hidden=true;document.body.append(paletteTitleTooltip);
let paletteTooltipButton=null;
function hidePaletteTitle(){
 paletteTitleTooltip.hidden=true;paletteTooltipButton?.removeAttribute("aria-describedby");paletteTooltipButton=null;
}
function showPaletteTitle(button){
 if($("#cardIndex").dataset.view!=="palette"||!button)return;
 hidePaletteTitle();paletteTooltipButton=button;
 paletteTitleTooltip.textContent=button.dataset.cardTitle;paletteTitleTooltip.hidden=false;
 button.setAttribute("aria-describedby",paletteTitleTooltip.id);
 const rect=button.getBoundingClientRect(),width=paletteTitleTooltip.offsetWidth,height=paletteTitleTooltip.offsetHeight;
 paletteTitleTooltip.style.left=Math.max(8,Math.min(innerWidth-width-8,rect.left+(rect.width-width)/2))+"px";
 paletteTitleTooltip.style.top=(rect.bottom+height+15<=innerHeight?rect.bottom+7:Math.max(8,rect.top-height-7))+"px";
}
$("#indexEntries").addEventListener("pointerover",e=>showPaletteTitle(e.target.closest("[data-card-id]")));
$("#indexEntries").addEventListener("pointerout",e=>{if(paletteTooltipButton&&!paletteTooltipButton.contains(e.relatedTarget))hidePaletteTitle()});
$("#indexEntries").addEventListener("focusin",e=>showPaletteTitle(e.target.closest("[data-card-id]")));
$("#indexEntries").addEventListener("focusout",hidePaletteTitle);
$("#indexEntries").addEventListener("scroll",hidePaletteTitle);
window.addEventListener("resize",hidePaletteTitle);
function setIndexView(view){
 hidePaletteTitle();
 const mode=view==="palette"?"palette":"list";
 $("#cardIndex").dataset.view=mode;
  const flip=$('#indexViewFlip');flip.dataset.indexView=mode==='palette'?'list':'palette';flip.title=mode==='palette'?'Switch to list view':'Switch to palette view';flip.setAttribute('aria-label',flip.title);flip.setAttribute('aria-pressed',String(mode==='palette'));flip.innerHTML=mode==='palette'?'<svg class="index-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/></svg>':ICONS.arrange;
 $("#indexEntries").querySelectorAll("[data-card-id]").forEach(button=>{if(mode==="palette")button.removeAttribute("title");else button.title=button.dataset.cardTitle});
 try{localStorage.setItem("reflatex-index-view",mode)}catch{}
 revealIndexSelection();
}
$('#indexViewFlip').onclick=()=>setIndexView($('#indexViewFlip').dataset.indexView);
$('#indexGroup').onclick=()=>toggleIndexGrouping();
$('#indexGroupSelected').onclick=()=>toggleIndexGrouping();
$('#indexClearSelection').onclick=()=>{indexSelection.clear();indexAnchor=null;paintIndexSelection()};
try{setIndexView(localStorage.getItem("reflatex-index-view"))}catch{setIndexView("list")}
let indexDragId=null,indexDragIds=[];
function clearIndexDrag(){
 indexDragId=null;indexDragIds=[];
 document.querySelectorAll("#indexEntries .index-dragging").forEach(el=>el.classList.remove("index-dragging"));
 document.querySelectorAll("#indexEntries .index-group-drop").forEach(el=>el.classList.remove("index-group-drop"));
}
function beginIndexDrag(entry){
 const id=Number(entry.dataset.indexCardId);
 indexDragId=id;
 indexDragIds=indexSelection.size>1&&indexSelection.has(id)?[...indexSelection]:[id];
 for(const cardId of indexDragIds)document.querySelector('#indexEntries .index-entry[data-index-card-id="'+cardId+'"]')?.classList.add("index-dragging");
}
function flipIndexEntries(before){
 for(const [entry,top] of before){
  if(!entry.isConnected)continue;
  const delta=top-entry.getBoundingClientRect().top;
  if(Math.abs(delta)>1)entry.animate([{transform:`translateY(${delta}px)`},{transform:'none'}],{duration:160,easing:'cubic-bezier(.2,.8,.2,1)'});
 }
}
// Live sortable stack: entries shift immediately as the dragged card moves,
// and the insertion position itself decides the final order.
function liveIndexDragOver(clientX,clientY){
 const list=$("#indexEntries"),el=document.elementFromPoint(clientX,clientY);
 if(!el||!list.contains(el)||!indexDragIds.length)return;
 const dragging=[...list.querySelectorAll(".index-entry.index-dragging")];
 if(!dragging.length)return;
 const header=el.closest(".index-group-header");
 list.querySelectorAll(".index-group-header.index-group-drop").forEach(h=>h.classList.remove("index-group-drop"));
 const before=new Map([...list.querySelectorAll(".index-entry")].map(entry=>[entry,entry.getBoundingClientRect().top]));
 if(header){
  header.classList.add("index-group-drop");
  let ref=header.nextElementSibling;
  for(const node of dragging){if(ref===node){ref=ref.nextElementSibling;continue}list.insertBefore(node,ref)}
 }else{
  const entry=el.closest(".index-entry");
  if(!entry||indexDragIds.includes(Number(entry.dataset.indexCardId))){flipIndexEntries(before);return}
  const rect=(entry.querySelector(".index-row")||entry).getBoundingClientRect();
  const after=$("#cardIndex").dataset.view==="palette"?clientX>rect.left+rect.width/2:clientY>rect.top+rect.height/2;
  let ref=after?entry.nextElementSibling:entry;
  while(ref&&indexDragIds.includes(Number(ref.dataset?.indexCardId)))ref=ref.nextElementSibling;
  for(const node of dragging)list.insertBefore(node,ref);
 }
 flipIndexEntries(before);
}
function commitIndexDrop(){
 const list=$("#indexEntries"),order=[],membership=new Map();
 let group=null;
 for(const child of list.children){
  if(child.classList.contains("index-group-header")){group=child.dataset.groupId||null;continue}
  if(child.classList.contains("index-entry")){
   const n=state.notes.find(x=>String(x.id)===child.dataset.indexCardId);
   if(n){order.push(n);membership.set(n.id,group)}
  }
 }
 clearIndexDrag();
 if(order.length!==state.notes.length){renderCardIndex();return}
 commitIndexOrder(order,new Map([...membership].map(([id,gid])=>[id,gid])));
}
$("#indexEntries").addEventListener("dragstart",e=>{
 const entry=e.target.closest(".index-entry");
 if(!entry||e.target.closest(".index-edit,.index-subtopics")){e.preventDefault();return}
 beginIndexDrag(entry);
 e.dataTransfer.effectAllowed="move";e.dataTransfer.setData("text/plain",indexDragIds.join(","));
});
$("#indexEntries").addEventListener("dragover",e=>{
 if(!indexDragIds.length)return;
 e.preventDefault();e.dataTransfer.dropEffect="move";liveIndexDragOver(e.clientX,e.clientY);
});
$("#indexEntries").addEventListener("drop",e=>{
 if(!indexDragIds.length)return;
 e.preventDefault();liveIndexDragOver(e.clientX,e.clientY);commitIndexDrop();
});
$("#indexEntries").addEventListener("dragend",()=>{if(indexDragIds.length){clearIndexDrag();renderCardIndex()}});
$("#indexEntries").addEventListener("dragleave",e=>{
 if(!e.currentTarget.contains(e.relatedTarget))document.querySelectorAll("#indexEntries .index-group-drop").forEach(h=>h.classList.remove("index-group-drop"));
});
// Touch / pen grip reordering (HTML5 drag-and-drop is unavailable on touch devices).
let indexTouchDrag=null;
$("#indexEntries").addEventListener("pointerdown",e=>{
 if(e.pointerType==="mouse"||e.button!==0)return;
 const grip=e.target.closest(".index-reorder");if(!grip)return;
 const entry=grip.closest(".index-entry");if(!entry)return;
 e.preventDefault();indexTouchDrag={id:e.pointerId,sx:e.clientX,sy:e.clientY,started:false};
 try{grip.setPointerCapture(e.pointerId)}catch{}
});
$("#indexEntries").addEventListener("pointermove",e=>{
 if(indexTouchDrag?.id!==e.pointerId)return;
 e.preventDefault();
 if(!indexTouchDrag.started){
  if(Math.hypot(e.clientX-indexTouchDrag.sx,e.clientY-indexTouchDrag.sy)<8)return;
  indexTouchDrag.started=true;
  beginIndexDrag(e.target.closest(".index-entry")||$("#indexEntries .index-entry:has(.index-reorder:focus)"));
 }
 if(indexDragIds.length)liveIndexDragOver(e.clientX,e.clientY);
});
function endIndexTouchDrag(e){
 if(indexTouchDrag?.id!==e.pointerId)return;
 const started=indexTouchDrag.started;indexTouchDrag=null;
 if(started)commitIndexDrop();else clearIndexDrag();
}
$("#indexEntries").addEventListener("pointerup",endIndexTouchDrag);
$("#indexEntries").addEventListener("pointercancel",endIndexTouchDrag);
function revealIndexSelection(){
 if(indexRevealFrame)cancelAnimationFrame(indexRevealFrame);
 if($("#cardIndex").hidden)return;
 indexRevealFrame=requestAnimationFrame(()=>{
  indexRevealFrame=0;
  const list=$("#indexEntries"),entry=list.querySelector("[aria-current='true']")?.closest(".index-entry");
  if(!entry||$("#cardIndex").hidden)return;
  const bounds=list.getBoundingClientRect(),tile=($("#cardIndex").dataset.view==="palette"?entry.querySelector("[aria-current='true']"):entry).getBoundingClientRect(),margin=8;
  // Scroll just the index, after its grid and selected-title area have settled.
  if(tile.top<bounds.top+margin)list.scrollTop+=tile.top-bounds.top-margin;
  else if(tile.bottom>bounds.bottom-margin)list.scrollTop+=tile.bottom-bounds.bottom+margin;
 });
}
function revealIndexHierarchy(entry,alignTop=true){
 if(indexRevealFrame)cancelAnimationFrame(indexRevealFrame);
 indexRevealFrame=requestAnimationFrame(()=>{
  indexRevealFrame=0;
  const list=$('#indexEntries');
  if($('#cardIndex').hidden||!list.contains(entry))return;
  const bounds=list.getBoundingClientRect(),rect=entry.getBoundingClientRect(),margin=8;
  let delta=rect.top-bounds.top-margin;
  if(!alignTop&&rect.height<=list.clientHeight-margin*2){
   if(rect.top>=bounds.top+margin)delta=Math.max(0,rect.bottom-bounds.bottom+margin);
  }
  // Scroll the index alone after expansion has settled its height.
  list.scrollTo({top:Math.max(0,list.scrollTop+delta),behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});
 });
}
function setIndexOpen(open){
 if(!open)hidePaletteTitle();
 $("#cardIndex").hidden=!open;$("#toggleIndex").setAttribute("aria-expanded",String(open));
 if(open)revealIndexSelection();
 positionEmptyIntro();
 try{localStorage.setItem("reflatex-index-open",String(open))}catch{}
}
const indexResize=$('#indexResize');
let indexResizeDrag=null,indexResizeFrame=0,indexWidth=260;
function indexWidthLimits(){const max=Math.max(120,Math.min(520,innerWidth-90));return {min:Math.min(200,max),max}}
function setIndexWidth(width,persist=false){
 const {min,max}=indexWidthLimits();indexWidth=Math.round(Math.max(min,Math.min(max,width)));
 $('#cardIndex').style.setProperty('--index-width',indexWidth+'px');
 indexResize.setAttribute('aria-valuemin',min);indexResize.setAttribute('aria-valuemax',max);indexResize.setAttribute('aria-valuenow',indexWidth);
 positionEmptyIntro();
 if(persist)try{localStorage.setItem('reflatex-index-width',String(indexWidth))}catch{}
}
try{const saved=Number(localStorage.getItem('reflatex-index-width')||260);setIndexWidth(Number.isFinite(saved)?saved:260)}catch{setIndexWidth(260)}
indexResize.addEventListener('pointerdown',e=>{
 if(e.button!==0)return;
 e.preventDefault();e.stopPropagation();hidePaletteTitle();
 indexResizeDrag={id:e.pointerId,start:e.clientX,width:indexWidth,next:indexWidth};
 indexResize.setPointerCapture(e.pointerId);document.body.classList.add('index-resizing');
});
indexResize.addEventListener('pointermove',e=>{
 if(indexResizeDrag?.id!==e.pointerId)return;
 indexResizeDrag.next=indexResizeDrag.width+e.clientX-indexResizeDrag.start;
 if(!indexResizeFrame)indexResizeFrame=requestAnimationFrame(()=>{indexResizeFrame=0;if(indexResizeDrag)setIndexWidth(indexResizeDrag.next)});
});
function finishIndexResize(){
 if(!indexResizeDrag)return;
 if(indexResizeFrame){cancelAnimationFrame(indexResizeFrame);indexResizeFrame=0}
 const drag=indexResizeDrag;indexResizeDrag=null;setIndexWidth(drag.next,true);
 document.body.classList.remove('index-resizing');
 if(indexResize.hasPointerCapture(drag.id))indexResize.releasePointerCapture(drag.id);
}
indexResize.addEventListener('pointerup',finishIndexResize);
indexResize.addEventListener('pointercancel',finishIndexResize);
indexResize.addEventListener('lostpointercapture',finishIndexResize);
window.addEventListener('blur',finishIndexResize);
window.addEventListener('resize',()=>setIndexWidth(indexWidth));
$("#toggleIndex").onclick=()=>setIndexOpen($("#cardIndex").hidden);
$("#closeIndex").onclick=()=>{setIndexOpen(false);$("#toggleIndex").focus()};
$('#cardIndex').addEventListener('keydown',e=>{
 if(e.key==='F2'&&e.target.matches('[data-card-id]')){e.preventDefault();e.stopPropagation();const n=state.notes.find(n=>String(n.id)===e.target.dataset.cardId);if(n)editIndexHeading(n);return}
 if(indexGroupingKey(e))return;
 if(e.code==="Space"&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.repeat){
  e.preventDefault();e.stopPropagation();document.activeElement?.blur();focusForReading();return;
 }
 e.stopPropagation();
 if($("#cardIndex").dataset.view==="palette"&&!e.altKey&&["ArrowLeft","ArrowRight","ArrowUp","ArrowDown"].includes(e.key)){
  const buttons=[...$("#indexEntries").querySelectorAll("button[data-card-id]")];
  const index=buttons.indexOf(document.activeElement);
  if(index>=0){
   e.preventDefault();const columns=getComputedStyle($("#indexEntries")).gridTemplateColumns.split(" ").length;
   const offset=e.key==="ArrowLeft"?-1:e.key==="ArrowRight"?1:e.key==="ArrowUp"?-columns:columns;
   buttons[Math.max(0,Math.min(buttons.length-1,index+offset))]?.focus();return;
  }
 }
 const reorderTarget=e.target.closest(".index-reorder,[data-card-id]");
 if(reorderTarget&&e.altKey&&(e.key==="ArrowUp"||e.key==="ArrowDown")){
  e.preventDefault();const id=reorderTarget.dataset.cardId||reorderTarget.closest(".index-entry")?.dataset.indexCardId;
  if(id)moveIndexCardBy(id,e.key==="ArrowUp"?-1:1);
  return;
 }
 if(!e.altKey&&(e.key==="ArrowRight"||e.key==="ArrowLeft")&&e.target.matches("[data-card-id],.index-subtopic")){
  e.preventDefault();
  const row=e.target.closest(".index-row,.index-topic-row"),toggle=row.querySelector(".index-expand,.index-topic-expand");
  if(toggle&&toggle.getAttribute("aria-expanded")!==(e.key==="ArrowRight"?"true":"false"))toggle.click();
  else if(e.key==="ArrowRight")row.parentElement.querySelector(".index-subtopics .index-subtopic,.index-topic-children .index-subtopic")?.focus();
  else{
   const parent=e.target.closest(".index-topic-children,.index-subtopics");
   parent?.parentElement.querySelector(":scope > .index-topic-row > .index-subtopic,:scope > .index-row > [data-card-id]")?.focus();
  }
  return;
 }
 if(e.key.toLowerCase()==="b"&&!e.ctrlKey&&!e.metaKey&&!e.altKey){
  e.preventDefault();if(!e.repeat)toggleToolbar();return;
 }
 if(e.key==="Escape"||(!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&e.key==="Tab")){
  e.preventDefault();if(!e.repeat)$("#closeIndex").click();return;
 }
 const entries=[...$("#indexEntries").querySelectorAll("button[data-card-id],.index-subtopic")].filter(button=>!button.closest("[hidden]")&&button.getClientRects().length);
 const current=entries.indexOf(document.activeElement);
 const next=e.key==="ArrowDown"?Math.min(entries.length-1,current+1):
  e.key==="ArrowUp"?Math.max(0,current-1):e.key==="Home"?0:e.key==="End"?entries.length-1:null;
 if(next!==null){e.preventDefault();entries[next]?.focus()}
});
let indexTap=null,indexTapTimer=0,indexTouchAt=0;
$('#indexEntries').addEventListener('pointerup',e=>{if(e.pointerType==='touch'&&e.target.closest('[data-card-id]'))indexTouchAt=performance.now()});
$('#indexEntries').addEventListener('dblclick',e=>{
 const button=e.target.closest('button[data-card-id]');if(!button||e.ctrlKey||e.metaKey||e.shiftKey)return;
 e.preventDefault();clearTimeout(indexTapTimer);indexTap=null;
 const n=state.notes.find(n=>String(n.id)===button.dataset.cardId);if(n)editIndexHeading(n);
});
$('#indexEntries').addEventListener('click',e=>{
 const button=e.target.closest('button[data-card-id]');if(!button)return;
 const n=state.notes.find(note=>String(note.id)===button.dataset.cardId);if(!n)return;
 const activate=()=>{
  if(!state.notes.includes(n))return;
  selectIndexCard(n,e);if(e.ctrlKey||e.metaKey||e.shiftKey){e.preventDefault();return}
  if(innerWidth<700)setIndexOpen(false);
  select(n);clearReadingScroll();
  const body=n.el.querySelector('.cardbody');if(body){body.scrollTop=0;body.scrollLeft=0}
  focusSelected('readable').then(()=>{
   if(state.selected!==n)return;
   const focusedBody=n.el.querySelector('.cardbody');
   if(focusedBody){focusedBody.scrollTop=0;focusedBody.scrollLeft=0;updateReadingProgress()}
   highlightCanvasSearch(true);
  });
 };
 if((e.pointerType==='touch'||performance.now()-indexTouchAt<100)&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey){
  e.preventDefault();
  if(indexTap?.id===n.id&&performance.now()-indexTap.time<350){clearTimeout(indexTapTimer);indexTap=null;editIndexHeading(n);return}
  clearTimeout(indexTapTimer);indexTap={id:n.id,time:performance.now()};
  // Keep the mobile index open long enough to recognize the second tap.
  indexTapTimer=setTimeout(()=>{indexTap=null;activate()},350);return;
 }
 clearTimeout(indexTapTimer);indexTap=null;
 if(e.detail>1&&!e.ctrlKey&&!e.metaKey&&!e.shiftKey)return;
 activate();
});
try{$("#cardIndex").hidden=localStorage.getItem("reflatex-index-open")==="false"}catch{}
$("#toggleIndex").setAttribute("aria-expanded",String(!$("#cardIndex").hidden));

function rememberCardView(n){
 if(!n||state.overviewActive)return;
 const view=focusViewport(n),moving=Boolean(state.raf||cameraInputFrame);
 const scale=moving?state.targetScale:state.scale;
 const x=moving?state.targetX:state.x,y=moving?state.targetY:state.y;
 if(!Number.isFinite(scale)||scale<=0)return;
 const body=n.el.querySelector('.cardbody');
 n.navigationView={scale,localX:(view.left+view.width/2-x)/scale-n.x,localY:(view.top+view.height/2-y)/scale-n.y,scrollTop:body?.scrollTop||0,scrollLeft:body?.scrollLeft||0,focusStep:state.spaceFocusStep,layoutMode:state.layoutMode};
 (n.modeViews||={})[n.type]={...n.navigationView};
}
function select(n){
 if(state.selected===n&&(!n||n.el.classList.contains("selected"))){if(n?.type==='map'&&n.mapDeferred)ensureMapRendered(n);return}
 if(state.selected!==n)rememberCardView(state.selected);
 if(state.selected!==n){state.spaceFocusStep=0;clearReadingScroll();if(window.ConceptReadAloud?.currentCard()&&window.ConceptReadAloud?.currentCard()!==n)stopReadingAloud()}

 state.selected?.el.classList.remove("selected");
 state.selected=n;if(n){
  cardVisits.delete(n);cardVisits.add(n);
  // Reveal existing content before selection makes the controls visible.
  n.el.classList.remove("offscreen");
  n.el.classList.add("selected");
  n.el.querySelector('.cardbody')?.querySelectorAll('img').forEach(image=>{if(image.loading==='lazy')image.loading='eager'});
  if(n.type==='map'&&n.mapDeferred)ensureMapRendered(n);
 }
 highlightCanvasSearch();
 const current=$("#indexEntries [aria-current='true']");current?.setAttribute("aria-current","false");
 if(n)for(const button of $("#indexEntries").querySelectorAll("[data-card-id]")){if(button.dataset.cardId===String(n.id)){button.setAttribute("aria-current","true");break}}
 revealIndexSelection();
 context.classList.remove("open");
 updateReadingProgress();

}

function hydrateRecoveryCards(records=[]){
 for(const n of records){
  if(typeof n.md!=="string")continue;
  const created=n.type==="map"
   ? makeMap(n.md,n.x||0,n.y||0,n.mapWidth||n.w||960,n.mapHeight||n.h||640,false,n.id,n.mapColor??"default",n.mapFont,n.size,n.highlights,n.sourceName,n.createdAt??null,n.mapSettings??n.experimentalMap,true)
   : makeNote(n.md,n.x||0,n.y||0,n.w||600,false,n.id,typeof n.font==="string"?n.font:"mono",n.size,n.mapColor??"default",n.mapFont,n.mapWidth,n.mapHeight,n.highlights,n.sourceName,n.createdAt??null,n.mapSettings??n.experimentalMap);
  if(created&&Number.isFinite(n.mapPaletteSeed))created.mapPaletteSeed=n.mapPaletteSeed;
 }
}
function noteToRecoveryRecord(note){
 const map=note.type==="map",markdown=typeof note.md==="string"?note.md:note.markdown;
 return {id:note.id,md:markdown,x:Number.isFinite(note.x)?note.x:0,y:Number.isFinite(note.y)?note.y:0,w:map?(note.mapWidth||note.width||note.w||960):(note.width||note.w||600),h:map?(note.mapHeight||note.height||note.h||640):undefined,mapWidth:note.mapWidth,mapHeight:note.mapHeight,font:note.font||"mono",size:note.size||newCardSize(),type:map?"map":"note",mapColor:note.mapColor||"default",highlights:note.highlights||[],mapFont:note.mapFont||"modern",sourceName:note.sourceName||undefined,createdAt:note.createdAt,mapSettings:note.mapSettings||note.experimentalMap||undefined,mapPaletteSeed:note.mapPaletteSeed||undefined};
}
function applyStoredCanvasMetadata(data){
 clearReadingScroll();
 const maxId=(data.notes||[]).reduce((max,note)=>Math.max(max,Number(note.id)||0),0);
 state.nextId=data.nextId||maxId+1;
 state.layoutMode=data.layoutMode==='reading'?'reading':'compact';state.overviewActive=true;state.spaceFocusStep=0;
 state.x=Number.isFinite(data.x)?data.x:innerWidth/2;state.y=Number.isFinite(data.y)?data.y:innerHeight/2;state.scale=clampScale(Number.isFinite(data.scale)?data.scale:1);
 restoreIndexGroups(data.groups);
}
function canvasPayload(notes=state.notes,metadata=null){
 const readNotes=notes.map(noteToRecoveryRecord);
 const meta=metadata||snapshotData();
 return {
  format:"RefLatex Canvas",
  version:1,
  createdWith:"refLatex PureRef-style canvas",
  savedAt:new Date().toISOString(),
  camera:{
   x:Number.isFinite(meta.x)?meta.x:state.x,y:Number.isFinite(meta.y)?meta.y:state.y,scale:Number.isFinite(meta.scale)?meta.scale:state.scale
  },
  nextId:meta.nextId||state.nextId,
  layoutMode:meta.layoutMode||state.layoutMode,
  overviewActive:meta.overviewActive===true,
  groups:meta.groups||indexGroups,readingCards:meta.readingCards||[...readingSession.cards.keys()],
  notes:readNotes.map(n=>({id:n.id,markdown:n.md,type:n.type,x:n.x,y:n.y,width:n.w,height:n.type==="map"?n.h:undefined,mapWidth:n.mapWidth,mapHeight:n.mapHeight,font:n.font,size:n.size,mapColor:n.mapColor,highlights:n.highlights,mapFont:n.mapFont,sourceName:n.sourceName,createdAt:n.createdAt,mapSettings:n.mapSettings,mapPaletteSeed:n.mapPaletteSeed}))
 };
}
function canvasContentSignature(data=canvasPayload()){
 // Navigation alone does not make a saved canvas dirty.
 const content=JSON.stringify({notes:data.notes,groups:data.groups||[],readingCards:data.readingCards});
 // Store a compact fingerprint instead of duplicating large canvases in
 // localStorage. This runs only when saving, opening or leaving the page.
 let a=2166136261,b=2654435761;
 for(let i=0;i<content.length;i++){const code=content.charCodeAt(i);a=Math.imul(a^code,16777619);b=Math.imul(b^code,2246822519)}
 return content.length+':'+(a>>>0).toString(16)+':'+(b>>>0).toString(16);
}
function markCanvasSaved(data=canvasPayload()){
 savedCanvasContent=canvasContentSignature(data);
 try{localStorage.setItem('reflatex-saved-content',savedCanvasContent)}catch{}
}
function hasUnsavedCanvasWork(){
 if(editor.classList.contains('open')){
  const original=state.editId===null?'':state.notes.find(n=>n.id===state.editId)?.md||'';
  if(source.value!==original)return true;
 }
 return canvasContentSignature()!==savedCanvasContent;
}

async function downloadCanvas(){
 await flushSave();
 const stored=await recovery.read(),data=canvasPayload(stored?.notes||state.notes,stored||snapshotData());
 const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"});
 const url=URL.createObjectURL(blob);
 const a=document.createElement("a");
 const stamp=new Date().toISOString().slice(0,10);
 a.href=url;
 const base=canvasDocumentName||`reflatex-canvas-${stamp}`;
 a.download=`${base}.json`;
 document.body.appendChild(a);
 a.click();
 a.remove();
 markCanvasSaved(canvasPayload());await flushSave();
 setTimeout(()=>URL.revokeObjectURL(url),1000);

 $("#hint").textContent="Canvas saved";
 setTimeout(()=>$("#hint").textContent="",1800);
}

function openCanvasFile(file){
 if(!file)return;
 return new Promise(resolve=>{

 const reader=new FileReader();

 reader.onload=async()=>{
  try{
   const data=JSON.parse(reader.result);

   if(!data || !Array.isArray(data.notes)){
    throw new Error("Invalid ConceptCards canvas file");
   }
   const used=new Set();let generatedId=Math.max(1,Number(data.nextId)||1);
   for(const note of data.notes){
    if(typeof note.markdown!=="string")continue;
    if(!Number.isFinite(Number(note.id))||used.has(Number(note.id)))note.id=generatedId++;
    else{note.id=Number(note.id);generatedId=Math.max(generatedId,note.id+1)}
    used.add(note.id);
   }
   const validNotes=data.notes.filter(note=>typeof note.markdown==="string");
   const fullRecords=validNotes.map(noteToRecoveryRecord);
   canvasDocumentName=String(file.name||'').replace(/\.json$/i,'').trim()||'ConceptCards';
   document.title=`${canvasDocumentName} — ConceptCards`;
   restoreIndexGroups(data.groups);
   state.layoutMode=data.layoutMode==='reading'?'reading':'compact';state.overviewActive=data.overviewActive===true;

   state.historyLock=true;
   state.notes.forEach(disposeCard);
   state.notes=[];
   state.selected=null;
   for(const n of fullRecords){
    const x=n.x,y=n.y,width=n.w;
    n.type==="map"
      ? makeMap(n.md,x,y,width,n.h,false,n.id,n.mapColor,n.mapFont,n.size,n.highlights,n.sourceName,n.createdAt,n.mapSettings,true)
      : makeNote(n.md,x,y,width,false,n.id,n.font,n.size,n.mapColor,n.mapFont,n.mapWidth,n.mapHeight,n.highlights,n.sourceName,n.createdAt,n.mapSettings);
   }

   state.nextId=Math.max(Number.isFinite(data.nextId)?data.nextId:1,generatedId);
   restoreReadingSession(data.readingCards);

   if(data.camera){
    state.x=Number.isFinite(data.camera.x)?data.camera.x:innerWidth/2;
    state.y=Number.isFinite(data.camera.y)?data.camera.y:innerHeight/2;
    state.scale=Number.isFinite(data.camera.scale)?data.camera.scale:1;
   }else{
    state.x=innerWidth/2;
    state.y=innerHeight/2;
    state.scale=1;
   }

   state.undo=[];
   state.redo=[];
   state.historyLock=false;

   sync();
   apply();
   world.style.willChange=overviewRendering?'transform':'';
   empty();
   markCanvasSaved();
   const recoveryData={...snapshotData(),notes:fullRecords};
   const persisted=await persistRecovery(recoveryData);
   if(!persisted)throw new Error('The canvas could not be saved to local recovery storage.');
   save();

   $("#hint").textContent=`Opened ${file.name}`;
   setTimeout(()=>$("#hint").textContent="",2200);
   resolve(true);

  }catch(err){
   state.historyLock=false;
   alert("Could not open this canvas file.\\n\\n"+err.message);
   resolve(false);
  }
 };

 reader.onerror=()=>{alert("Could not read the selected canvas file.");resolve(false)};
 reader.readAsText(file);
 });
}
function newBlankCanvas(){
 canvasDocumentName='';document.title='ConceptCards — Markdown & Mind Map Board';
 restoreIndexGroups([]);
 interruptCamera();clearTimeout(state.saveTimer);closeEditor();
 state.notes.forEach(disposeCard);state.notes=[];state.selected=null;clearReadingScroll();
 state.nextId=1;state.undo=[];state.redo=[];state.historyLock=false;state.spaceFocusStep=0;
 state.layoutMode='compact';state.overviewActive=false;
 resetReadingSession();
 state.x=innerWidth/2;state.y=innerHeight/2;state.scale=1;
 sync();apply();empty();markCanvasSaved();finishCameraMotion();flushSave();
}

let importingMarkdown=false;
async function readMarkdownFile(file){
 const buffer=await file.arrayBuffer(),bytes=new Uint8Array(buffer);
 const encoding=bytes[0]===0xff&&bytes[1]===0xfe?'utf-16le':bytes[0]===0xfe&&bytes[1]===0xff?'utf-16be':'utf-8';
 return new TextDecoder(encoding,{ignoreBOM:true}).decode(buffer);
}
async function importMarkdownFiles(fileList){
 if(importingMarkdown)return;
 const files=Array.from(fileList||[]).filter(file=>/\.(md|markdown)$/i.test(file.name));
 if(!files.length)return;
 const button=$("#importMarkdownFiles");
 importingMarkdown=true;button.disabled=true;button.setAttribute('aria-busy','true');
 $("#hint").textContent=`Reading ${files.length} Markdown file${files.length===1?'':'s'}…`;
 try{
  const contents=[];
  // Keep disk reads bounded and arrange the completed batch only once.
  for(let i=0;i<files.length;i+=8)contents.push(...await Promise.allSettled(files.slice(i,i+8).map(readMarkdownFile)));
  const readable=contents.some(result=>result.status==='fulfilled');
  if(readable){
   history();
   const font=newCardFont();
   const imported=contents.map((result,i)=>result.status==='fulfilled'?{md:result.value,name:files[i].name}:null).filter(Boolean);
   for(const item of imported)makeNote(item.md,0,0,600,false,null,font,newCardSize(),newCardTheme(),'modern',null,null,[],item.name);
   clearReadingScroll();layoutCards();state.overviewActive=true;state.spaceFocusStep=0;
   select(state.notes.at(-1));sync();apply();empty();fit(false);save();
  }
  const failures=contents.flatMap((result,i)=>result.status==='rejected'?[files[i].name]:[]);
  const count=files.length-failures.length;
  $("#hint").textContent=`Imported ${count} Markdown file${count===1?'':'s'}`;
  setTimeout(()=>$("#hint").textContent='',2600);
  if(failures.length)alert(`Could not read: ${failures.join(', ')}`);
 }catch(error){
  state.historyLock=false;
  if(state.notes.length){sync();apply();empty();fit(false);save()}
  alert(`Could not import Markdown files: ${error.message}`)
 }
 finally{importingMarkdown=false;button.disabled=false;button.removeAttribute('aria-busy')}
}

function normalizeCardSize(size){
 const value=String(size??DEFAULT_CARD_SIZE);
 if(value==='180')return DEFAULT_CARD_SIZE;
 return CARD_SIZES.includes(value)?value:DEFAULT_CARD_SIZE;
}
function makeNote(md,x,y,w=600,record=true,id=null,font=newCardFont(),size=newCardSize(),mapColor=newCardTheme(),mapFont="modern",mapWidth=null,mapHeight=null,highlights=[],sourceName='',createdAt=new Date().toISOString(),mapSettings=null){
 if(record)history();
 const minWidth=Math.min(300,Math.max(200,innerWidth-24));
 const width=Math.max(minWidth,Math.min(1200,w||600));
const n={id:id??state.nextId++,md,x,y,font:normalizeCardFont(font),size:normalizeCardSize(size),width,type:"note",mapColor:validCardColor(mapColor)?mapColor:"default",mapFont:normalizeCardFont(font),mapWidth:Number.isFinite(mapWidth)?Math.max(minWidth,Math.min(1600,mapWidth)):null,mapHeight:Number.isFinite(mapHeight)?Math.max(320,Math.min(1200,mapHeight)):null,createdAt:typeof createdAt==='string'&&Number.isFinite(Date.parse(createdAt))?createdAt:null,mapSettings:normalizeMapSettings(mapSettings),highlights,sourceName:typeof sourceName==='string'?sourceName:'',el:null};
 migrateCardHighlights(n);
 state.nextId=Math.max(state.nextId,n.id+1);
 const el=document.createElement("article");
 el.className="card";el.style.left=x+"px";el.style.top=y+"px";el.style.width=width+"px";
 el.innerHTML=`<div class="cardbar"><div class="map-title"></div><time class="card-timestamp"></time></div><div class="cardactions"><button type="button" data-view></button><button type="button" data-card-color-button aria-label="Choose card color" title="Custom card color"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16Z"/></svg></button><input type="color" data-card-color hidden aria-label="Card color"><select data-map-color aria-label="Color presets" title="Color presets"><option value="default">Default</option><option value="purple">Amethyst</option><option value="warm">Terracotta</option><option value="ocean">Ocean</option><option value="forest">Forest</option><option value="sunset">Sunset</option><option value="slate">Slate</option></select><select data-font aria-label="Font" title="Font (V)"><option value="serif">Serif</option><option value="sans">Sans</option><option value="mono">Mono</option><option value="slab">Slab</option><option value="humanist">Humanist</option><option value="rounded">Rounded</option><option value="editorial">Editorial</option><option value="hand">Handwritten</option><option value="hand-soft">Hand Soft</option><option value="hand-bold">Hand Bold</option><option value="hand-marker">Hand Marker</option><option value="hand-script">Hand Script</option></select><select data-size aria-label="Card font size" title="Card font size"><option value="50">50%</option><option value="60">60%</option><option value="70">70%</option><option value="80">80%</option><option value="90">90%</option><option value="100">100%</option><option value="110">110%</option><option value="125">125%</option><option value="140">140%</option><option value="160">160%</option></select><button data-map-open class="map-only"></button><button data-card-open></button><button data-read-aloud aria-label="Read aloud (L)" title="Read aloud (L)"></button><button data-edit></button><button data-delete></button></div>
 <div class="resize right" data-side="right"></div><div class="resize bottom" data-side="bottom" title="Resize map height"></div>
 <div class="cardbody">${renderCardMarkdown(n.md,n.highlights)}</div><div class="card-scrollbar" aria-hidden="true"><div class="card-scrollbar-thumb"></div></div><div class="card-scrollbar-h" aria-hidden="true"><div class="card-scrollbar-thumb"></div></div>`;
 setCardActionIcons(el,"note");
 el.dataset.font=n.font;
 el.style.setProperty("--card-font-family",mapFontStack(n.font));
 el.dataset.mapColor=n.mapColor||"default";
 applyMapFont(n);
 setColorPreset(el.querySelector("[data-map-color]"),n.mapColor||"default");el.querySelector("[data-card-color]").value=cardColorValue(n.mapColor);el.querySelector("[data-card-color]").onchange=e=>setCardColorTheme(n,e.target.value);el.querySelector("[data-card-color-button]").onclick=e=>openCardColorPicker(n,e.currentTarget);
 populateCardFontSelect(el,font);
 el.dataset.fontSize=normalizeCardSize(size);
 el.querySelector("[data-size]").value=el.dataset.fontSize;
 n.el=el;n.renderedNoteMd=n.md;applyCardFont(n,n.font);updateCardHeading(n);
 enhanceCardSelects(el);world.appendChild(el);state.notes.push(n);readingSession.rows=[];

 el.addEventListener("pointerdown",e=>{
  if(e.target.closest(".cardactions"))return;
  if(e.button===0&&!e.target.closest(".resize"))select(n);
 });
 el.addEventListener("mousedown",e=>{
  if(e.button!==0||e.target.closest(".cardactions,.resize,a,button"))return;
  select(n);
 });
 el.addEventListener("dblclick",e=>{
  if(e.target.closest(".cardactions,.resize"))return;
  e.preventDefault();e.stopPropagation();
  const body=el.querySelector('.cardbody'),word=wordRangeAtPoint(e.clientX,e.clientY,body);
  if(word)captureRangeSelection(body,word);
  editNote(n);
 });
 el.querySelector("[data-edit]").onclick=()=>editNote(n);
 el.querySelector("[data-delete]").onclick=()=>deleteNote(n);
 el.querySelector("[data-map-open]").onclick=()=>openMapTab(n);
 el.querySelector("[data-card-open]").onclick=()=>openCardTab(n);
 el.querySelector("[data-view]").onclick=()=>setCardType(n,n.type==="map"?"note":"map");
 el.querySelector("[data-map-color]").onchange=e=>{
  setCardColorTheme(n,e.target.value);
 };
 el.querySelector("[data-font]").onchange=e=>{
  history();applyCardFont(n,e.target.value);save();
 };
 el.querySelector("[data-font]").onfocus=()=>select(n);
 el.querySelector("[data-size]").onchange=e=>{
  history();n.size=normalizeCardSize(e.target.value);el.dataset.fontSize=n.size;
  el.querySelector(".cardbody").style.setProperty("--card-font-scale",String(Number(n.size)/100));
  syncMapAppearance(n);
  if(readingScrollCard===n.el)refreshReadingScroll(n);
  save();
 };
 el.querySelector("[data-size]").onfocus=()=>select(n);
 el.querySelectorAll(".resize").forEach(r=>r.onpointerdown=e=>{
  if(e.button!==0)return;
  startResize(e,n,r.dataset.side);
 });
 empty();
 return n;
}
function makeMap(md,x,y,w=null,h=null,record=true,id=null,mapColor=newCardTheme(),mapFont=newCardFont(),size=newCardSize(),highlights=[],sourceName='',createdAt=new Date().toISOString(),mapSettings=null,deferRender=false){
 if(record)history();
 const viewport=mapViewportSize();
 const width=Math.max(Math.min(300,Math.max(200,innerWidth-24)),Math.min(1600,w||viewport.width));
 const height=Math.max(320,h||viewport.height);
const n={id:id??state.nextId++,md,x,y,width,mapWidth:width,mapHeight:height,type:"map",mapColor:validCardColor(mapColor)?mapColor:"default",mapFont:normalizeCardFont(mapFont),font:normalizeCardFont(mapFont),size:normalizeCardSize(size),createdAt:typeof createdAt==='string'&&Number.isFinite(Date.parse(createdAt))?createdAt:null,mapSettings:{layout:defaultMapLayout,style:defaultMapNodeTheme,...(normalizeMapSettings(mapSettings)||{})},mapPaletteSeed:1+Math.floor(Math.random()*0x7fffffff),highlights,sourceName:typeof sourceName==='string'?sourceName:'',el:null,mapInstance:null};
 migrateCardHighlights(n);
 state.nextId=Math.max(state.nextId,n.id+1);
 const el=document.createElement("article");
 el.className="card map-card";el.style.left=x+"px";el.style.top=y+"px";el.style.width=width+"px";el.style.height=height+"px";
 el.dataset.mapColor=n.mapColor;
 applyMapFont(n);
 el.dataset.font=n.font;
 el.innerHTML=`<div class="cardbar"><div class="map-title"></div><time class="card-timestamp"></time></div><div class="cardactions"><button type="button" data-view></button><button type="button" data-card-color-button aria-label="Choose card color" title="Custom card color"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16Z"/></svg></button><input type="color" data-card-color hidden aria-label="Card color"><select data-map-color aria-label="Color presets" title="Color presets"><option value="default">Default</option><option value="purple">Amethyst</option><option value="warm">Terracotta</option><option value="ocean">Ocean</option><option value="forest">Forest</option><option value="sunset">Sunset</option><option value="slate">Slate</option></select><select data-font aria-label="Font" title="Font (V)"><option value="serif">Serif</option><option value="sans">Sans</option><option value="mono">Mono</option></select><select data-size aria-label="Card font size" title="Card font size (1–9, 0)"><option value="50">50%</option><option value="60">60%</option><option value="70">70%</option><option value="80">80%</option><option value="90">90%</option><option value="100">100%</option><option value="110">110%</option><option value="125">125%</option><option value="140">140%</option><option value="160">160%</option></select><button data-map-open></button><button data-card-open></button><button data-read-aloud aria-label="Read aloud (L)" title="Read aloud (L)"></button><button data-edit></button><button data-delete></button></div><div class="resize right" data-side="right"></div><div class="resize bottom" data-side="bottom" title="Resize map height"></div><div class="cardbody"><div class="map-loading">Rendering mind map…</div></div>`;
 setCardActionIcons(el,"map");
 n.el=el;applyCardFont(n,n.font);updateCardHeading(n);world.appendChild(el);state.notes.push(n);readingSession.rows=[];
 setColorPreset(el.querySelector("[data-map-color]"),n.mapColor);el.querySelector("[data-card-color]").value=cardColorValue(n.mapColor);el.querySelector("[data-card-color]").onchange=e=>setCardColorTheme(n,e.target.value);el.querySelector("[data-card-color-button]").onclick=e=>openCardColorPicker(n,e.currentTarget);
 populateCardFontSelect(el,n.font);
 el.querySelector("[data-size]").value=n.size;
 el.dataset.fontSize=n.size;
 enhanceCardSelects(el);
 el.querySelector(".cardbody").style.setProperty("--card-font-scale",String(Number(n.size)/100));
 el.addEventListener("pointerdown",e=>{
  if(e.target.closest(".cardactions"))return;
  if(e.button===0&&!e.target.closest(".resize"))select(n);
 });
 el.addEventListener("mousedown",e=>{
  if(e.button!==0||e.target.closest(".cardactions,.resize,a,button"))return;
  select(n);
 });
 el.addEventListener("dblclick",e=>{
  if(e.target.closest(".cardactions,.resize"))return;
  e.preventDefault();e.stopPropagation();
  const body=el.querySelector('.cardbody'),word=wordRangeAtPoint(e.clientX,e.clientY,body);
  if(word)captureRangeSelection(body,word);
  editNote(n);
 });
 el.querySelector("[data-map-open]").onclick=()=>openMapTab(n);
 el.querySelector("[data-card-open]").onclick=()=>openCardTab(n);
 el.querySelector("[data-edit]").onclick=()=>editNote(n);
 el.querySelector("[data-delete]").onclick=()=>deleteNote(n);
 el.querySelector("[data-view]").onclick=()=>setCardType(n,n.type==="map"?"note":"map");
 el.querySelector("[data-map-color]").onchange=e=>{
  setCardColorTheme(n,e.target.value);
 };
 el.querySelector("[data-font]").onchange=e=>{history();applyCardFont(n,e.target.value);save()};
 el.querySelector("[data-size]").onchange=e=>{history();n.size=normalizeCardSize(e.target.value);el.dataset.fontSize=n.size;el.querySelector(".cardbody").style.setProperty("--card-font-scale",String(Number(n.size)/100));syncMapAppearance(n);if(readingScrollCard===n.el)refreshReadingScroll(n);save()};
 el.querySelectorAll(".resize").forEach(r=>r.onpointerdown=e=>{if(e.button===0)startResize(e,n,r.dataset.side)});
 if(deferRender){
  n.mapDeferred=true;
  const body=el.querySelector('.cardbody');body.innerHTML='<div class="map-loading map-deferred"><span>Mind map paused to keep the canvas fast</span><button type="button" data-load-map>Load map</button></div>';
  body.querySelector('[data-load-map]').onclick=event=>{event.stopPropagation();select(n);ensureMapRendered(n)};
 }else n.mapReady=renderMap(n);
 empty();return n;
}
let panApplyFrame=0,pendingPenCanvasPan=null,pendingPenCardScroll=null,suppressCanvasClickUntil=0;
window.addEventListener("pointermove",e=>{
 if(state.resize){
  const r=state.resize,dx=(e.clientX-r.sx)/state.scale;
  if(r.side==="bottom"){
   const h=Math.max(320,r.h+(e.clientY-r.sy)/state.scale);
   r.n.el.style.height=h+"px";
   r.n.mapHeight=h;
  }else{
   const minWidth=Math.min(300,Math.max(200,innerWidth-24));
   const w=Math.max(minWidth,Math.min(1600,r.w+dx));
   r.n.el.style.width=w+"px";
   if(r.n.type==="map")r.n.mapWidth=w;
   else r.n.width=w;
  }
  // Reflow the board once on release; resize only this card during the drag.
 }

});
// During a drag the scale/base transform stays fixed. Only this independent
// The same cached transform handles pan and zoom, avoiding a second
// independent translation property that Chromium composites less efficiently.
function paintCanvasDrag(){
 panApplyFrame=0;
 const pan=state.pan;
 if(pan){world.style.transform=`translate(${state.x}px,${state.y}px) scale(${state.scale})`;updateReadingProgress()}
}
function updateCanvasDrag(e){
 const pan=state.pan;
 if(!pan||pan.pointerId!==e.pointerId)return;
 const gain=pan.gain||1;
 state.x=pan.x+(e.clientX-pan.sx)*gain;
 state.y=pan.y+(e.clientY-pan.sy)*gain;
 if(!pan.moved&&Math.hypot(e.clientX-pan.sx,e.clientY-pan.sy)>=5){
  pan.moved=true;suppressCanvasClickUntil=performance.now()+500;
 }
 showOnlyCardTemporarily();
 if(!panApplyFrame)panApplyFrame=requestAnimationFrame(paintCanvasDrag);
}
function finishCanvasDrag(pointerId=null){
 if(pointerId!==null&&(state.pan||state.resize)?.pointerId!==pointerId)return;
 const resized=state.resize,panned=state.pan;
 if(!resized&&!panned)return;
 if(resized?.n.type==="map")resized.n.mapInstance?.fit();
 if(panApplyFrame){cancelAnimationFrame(panApplyFrame);panApplyFrame=0}
 if(panned){
  // Commit the final position and remove the temporary translation atomically.
  state.pan=null;sync();apply();world.style.translate="";
  if(panned.moved)suppressCanvasClickUntil=performance.now()+500;
 }
 state.resize=null;state.pan=null;
 if(panned&&canvas.hasPointerCapture?.(panned.pointerId))canvas.releasePointerCapture(panned.pointerId);
 if(resized&&canvas.hasPointerCapture?.(resized.pointerId))canvas.releasePointerCapture(resized.pointerId);
 canvas.style.cursor=state.hand?"grab":"default";
 document.body.classList.remove("canvas-panning");
 if(resized){
  suppressCanvasClickUntil=performance.now()+500;
  const wasReading=readingScrollCard===resized.n.el&&resized.n.type==='note';
  const body=resized.n.el.querySelector('.cardbody'),scrollTop=body?.scrollTop||0,scrollLeft=body?.scrollLeft||0;
  if(wasReading)clearReadingScroll();
  const x=resized.n.x,y=resized.n.y;
  layoutCards();
  state.x+=(x-resized.n.x)*state.scale;state.y+=(y-resized.n.y)*state.scale;
  sync();apply();
  if(wasReading&&state.selected===resized.n){
   ensureReadingScroll(resized.n);
   if(body){body.scrollTop=scrollTop;body.scrollLeft=scrollLeft}
   updateReadingProgress();
  }
  save();
 }
 else finishCameraMotion();
}
window.addEventListener("mouseup",()=>{if(state.resize)finishCanvasDrag()});
window.addEventListener("pointerup",e=>{
 if(state.resize?.pointerId===e.pointerId){finishCanvasDrag(e.pointerId);return}
 if(state.pan?.pointerId!==e.pointerId)return;
 updateCanvasDrag(e);finishCanvasDrag(e.pointerId);
});
window.addEventListener("pointercancel",e=>finishCanvasDrag(e.pointerId));
canvas.addEventListener("lostpointercapture",e=>finishCanvasDrag(e.pointerId));
window.addEventListener("blur",()=>{
 pendingPenCanvasPan=null;pendingPenCardScroll=null;
 finishCanvasDrag();
});
function startResize(e,n,side){
 if(side!=="right"&&side!=="bottom")return;
 e.preventDefault();e.stopPropagation();select(n);history();
 interruptCamera();
 state.resize={n,side,sx:e.clientX,sy:e.clientY,w:n.el.offsetWidth,h:n.el.offsetHeight,x:n.x,pointerId:e.pointerId};
 try{canvas.setPointerCapture(e.pointerId)}catch{}
 canvas.style.cursor=side==="bottom"?"ns-resize":"ew-resize";
}
function startPan(e){
 const background=e.target===canvas||e.target===world;
 const interactive=e.target.closest?.(".card,.toolbar,.zoom,.card-index,.hint,.edge,.editor,.global-settings,.text-highlighter,.card-color-dialog,.help-backdrop,.reading-progress,button,input,select,textarea,a");
 if(e.button!==1&&e.button!==2&&!(e.button===0&&(background||!interactive)))return;
 e.preventDefault();
 e.stopPropagation();
 interruptCamera();
 showOnlyCardTemporarily(true);
 state.pan={sx:e.clientX,sy:e.clientY,x:state.x,y:state.y,pointerId:e.pointerId,gain:navigation.drag};
 clearTimeout(motionHintTimer);motionHintTimer=0;
 clearTimeout(state.saveTimer);state.saveTimer=0;
 if(wheelFrame){cancelAnimationFrame(wheelFrame);wheelFrame=0;panWheelX=panWheelY=0}
 beginCameraMotion();document.body.classList.add("canvas-panning");
 canvas.style.cursor="grabbing";
 try{canvas.setPointerCapture(e.pointerId)}catch{}
}
canvas.addEventListener("pointerdown",e=>{
 if(e.pointerType==="mouse"){startPan(e);return}
 if(e.pointerType!=="pen")return;
 const rightButton=e.button===2||(e.buttons&2);
 const leftCanvasBackground=e.button===0&&e.target===canvas;
 const mapPane=e.target.closest?.(".map-pane");
 const mapIsUnselected=mapPane&&!mapPane.closest(".map-card")?.classList.contains("selected");
 const leftCardSurface=e.button===0&&e.target.closest?.(".card")&&
  (!mapPane||mapIsUnselected)&&
  !e.target.closest(".cardactions,.resize,button,a,select,input,textarea,[contenteditable='true']");
 if(leftCardSurface){
  const ctx=readingScrollContext(),card=e.target.closest('.card');
  // Pen drag on a focused card scrolls its content, never the card itself.
  if(ctx&&card===ctx.n.el){
   pendingPenCardScroll={pointerId:e.pointerId,x:e.clientX,y:e.clientY,body:ctx.body,n:ctx.n};
   try{canvas.setPointerCapture(e.pointerId)}catch{}
   return;
  }
  pendingPenCanvasPan={pointerId:e.pointerId,x:e.clientX,y:e.clientY};
  try{canvas.setPointerCapture(e.pointerId)}catch{}
  return;
 }
 if(!rightButton&&!leftCanvasBackground)return;
 if(leftCanvasBackground)select(null);
 e.preventDefault();e.stopPropagation();
 interruptCamera();
 state.pan={sx:e.clientX,sy:e.clientY,x:state.x,y:state.y,pointerId:e.pointerId,gain:PEN_PAN_GAIN*navigation.drag};
 clearTimeout(motionHintTimer);motionHintTimer=0;
 clearTimeout(state.saveTimer);state.saveTimer=0;
 if(wheelFrame){cancelAnimationFrame(wheelFrame);wheelFrame=0;panWheelX=panWheelY=0}
 beginCameraMotion();document.body.classList.add("canvas-panning");
 canvas.style.cursor="grabbing";
 try{canvas.setPointerCapture(e.pointerId)}catch{}
},true);
window.addEventListener("pointermove",e=>{
 const scroll=pendingPenCardScroll;
 if(scroll&&e.pointerType==="pen"&&scroll.pointerId===e.pointerId){
  e.preventDefault();
  const dx=e.clientX-scroll.x,dy=e.clientY-scroll.y;
  scroll.x=e.clientX;scroll.y=e.clientY;
  scroll.body.scrollTop-=dy*PEN_PAN_GAIN*navigation.drag;
  scroll.body.scrollLeft-=dx*PEN_PAN_GAIN*navigation.drag;
  syncCardScrollbar(scroll.n);updateReadingProgress();
  return;
 }
 const pending=pendingPenCanvasPan;
 if(!pending||e.pointerType!=="pen"||pending.pointerId!==e.pointerId)return;
 if(Math.hypot(e.clientX-pending.x,e.clientY-pending.y)<6)return;
 e.preventDefault();
 pendingPenCanvasPan=null;
 window.getSelection()?.removeAllRanges();
 interruptCamera();
 state.pan={sx:pending.x,sy:pending.y,x:state.x,y:state.y,pointerId:e.pointerId,gain:PEN_PAN_GAIN*navigation.drag,moved:true};
 suppressCanvasClickUntil=performance.now()+500;
 clearTimeout(motionHintTimer);motionHintTimer=0;
 clearTimeout(state.saveTimer);state.saveTimer=0;
 if(wheelFrame){cancelAnimationFrame(wheelFrame);wheelFrame=0;panWheelX=panWheelY=0}
 beginCameraMotion();document.body.classList.add("canvas-panning");
 canvas.style.cursor="grabbing";
},{capture:true,passive:false});
window.addEventListener("pointerup",e=>{
 if(pendingPenCanvasPan?.pointerId===e.pointerId)pendingPenCanvasPan=null;
 if(pendingPenCardScroll?.pointerId===e.pointerId)pendingPenCardScroll=null;
},true);
window.addEventListener("pointercancel",e=>{
 if(pendingPenCanvasPan?.pointerId===e.pointerId)pendingPenCanvasPan=null;
 if(pendingPenCardScroll?.pointerId===e.pointerId)pendingPenCardScroll=null;
},true);
window.addEventListener("pointermove",e=>{
 if(state.pan?.pointerId!==e.pointerId)return;
 e.preventDefault();
 updateCanvasDrag(e);
},{passive:false});
canvas.addEventListener("click",e=>{
 if(e.target!==canvas&&e.target!==world)return;
 if(performance.now()<suppressCanvasClickUntil)return;
 select(null);
});

canvas.addEventListener("contextmenu",e=>e.preventDefault());
canvas.addEventListener("pointermove",wakeControls,{passive:true});
canvas.addEventListener("wheel",wakeControls,{passive:true});
canvas.addEventListener("mousedown",wakeControls);
window.addEventListener("keydown",wakeControls);


/*
 * Trackpad / wheel navigation
 * HAND ON  -> wheel/trackpad zoom, anchored to the pointer.
 * HAND OFF -> two-axis canvas scrolling/panning.
 *
 * Trackpads emit many small WheelEvents. Accumulate them per animation frame
 * and use the existing camera interpolator for smooth motion.
 */
let wheelFrame=0,panWheelX=0,panWheelY=0,fallbackWheelTimer=0,wheelZoomKind=null;
function wheelUnitDelta(e){
 const unit=e.deltaMode===1?16:e.deltaMode===2?innerHeight:1;
 return {x:e.deltaX*unit,y:e.deltaY*unit};
}
function scheduleWheelFrame(){
 if(wheelFrame)return;
 wheelFrame=requestAnimationFrame(()=>{
  wheelFrame=0;
  const x=state.targetX-panWheelX,y=limitFocusedCardVertical(state.targetY-panWheelY);
  panWheelX=panWheelY=0;
  queueCamera(x,y,state.targetScale,48);
 });
}

// A wheel over an unselected Markmap must not fall through to either
// Markmap's own zoom behavior or the canvas camera. Selected maps keep their
// local wheel zoom; the canvas wheel handler below ignores them.
canvas.addEventListener("wheel",e=>{
 if(state.pan){e.preventDefault();return}
 const mapCard=e.target.closest?.(".map-card");
 if(!mapCard||mapCard.classList.contains("selected"))return;
 e.preventDefault();
 e.stopImmediatePropagation();
},{capture:true,passive:false});

// One frame-batched camera owns canvas scrolling and pinch zoom, so switching
// input types cannot leave D3's gesture transform ahead of the rendered view.

canvas.addEventListener("wheel",e=>{
 if(state.pan){e.preventDefault();return}
 const mapCard=e.target.closest?.(".map-card");
 if(mapCard?.classList.contains("selected"))return;
 e.preventDefault();

 const pinch=isTouchpadPinch(e);
 if(e.ctrlKey||state.hand){
  const kind=pinch?"pinch":"wheel";
  if(!fallbackWheelTimer||wheelZoomKind!==kind||(pinch&&state.raf))interruptCamera();
  wheelZoomKind=kind;
  clearTimeout(fallbackWheelTimer);
  fallbackWheelTimer=setTimeout(()=>{fallbackWheelTimer=0;wheelZoomKind=null;finishCameraMotion()},160);
  queueWheelZoom(canvasWheelExponent(e),e.clientX,e.clientY,!pinch&&(e.deltaMode!==0||Math.abs(e.deltaY)>=40));
  return;
 }
 const scroll=readingScrollContext();
 if(scroll){
  const d=wheelUnitDelta(e);
  let dx=d.x,dy=d.y;
  if(e.shiftKey&&Math.abs(dx)<Math.abs(dy)){dx+=dy;dy=0}
  // Horizontal reading gestures release internal scroll so the canvas can pan sideways freely.
  if(Math.abs(dx)>Math.abs(dy)*0.5){
   if(scroll.body.scrollWidth>scroll.body.clientWidth+1){scroll.body.scrollLeft+=dx*navigation.scroll;updateReadingProgress();return}
   clearReadingScroll();updateReadingProgress()
  }
  else{
   scroll.body.scrollTop+=dy*navigation.scroll;
   updateReadingProgress();
   return;
  }
 }
 const d=wheelUnitDelta(e);
 if(!wheelScrollTimer)interruptCamera();
 clearTimeout(wheelScrollTimer);
 wheelScrollTimer=setTimeout(()=>{wheelScrollTimer=0},240);
 let dx=d.x,dy=d.y;
 if(e.shiftKey&&Math.abs(dx)<Math.abs(dy)){dx+=dy;dy=0}
 panWheelX+=dx*navigation.scroll;panWheelY+=dy*navigation.scroll;

 scheduleWheelFrame();
},{passive:false});

function updateHandUI(){
 showControls();
 const button=$("#hand");
 button.classList.toggle("active",state.hand);
 document.body.classList.toggle("hand-mode",state.hand);
 button.innerHTML=state.hand?ICONS.zoom:ICONS.pan;
 button.title=state.hand?"Wheel zoom mode (H switches to scrolling)":"Wheel scroll mode (H switches to zooming)";
 button.setAttribute('aria-label',button.title);
 canvas.style.cursor=state.hand?"grab":"default";
 if(state.hand)clearReadingScroll();
 else if(state.selected&&state.spaceFocusStep===2)ensureReadingScroll(state.selected);
 updateReadingProgress();
}

const touches=new Map();let gesture=null,touchFrame=0;
function beginTouchGesture(){
 const points=[...touches.values()];
 if(points.length===1){const p=points[0];gesture={type:"pan",x:p.x,y:p.y,ox:state.x,oy:state.y}}
 else if(points.length>=2){
  const[a,b]=points,cx=(a.x+b.x)/2,cy=(a.y+b.y)/2;
  gesture={type:"pinch",d:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y)),s:state.scale,w:worldPoint(cx,cy)};
 }else gesture=null;
}
function flushTouch(){
 touchFrame=0;
 const points=[...touches.values()];
 if(points.length===1&&gesture?.type==="pan"){
  state.x=gesture.ox+(points[0].x-gesture.x)*navigation.drag;state.y=gesture.oy+(points[0].y-gesture.y)*navigation.drag;
 }else if(points.length>=2&&gesture?.type==="pinch"){
  const[a,b]=points,cx=(a.x+b.x)/2,cy=(a.y+b.y)/2;
  const ns=clampScale(gesture.s*(Math.hypot(a.x-b.x,a.y-b.y)/gesture.d)**navigation.pinch);
  state.scale=ns;
  if(ns!==gesture.s){showOnlyCardTemporarily(state.hand);releaseReadingScrollForZoom(ns)}
  state.x=cx-gesture.w.x*state.scale;state.y=cy-gesture.w.y*state.scale;
 }
 sync();markCameraMoving();apply();
}
function flushPendingTouch(){if(touchFrame){cancelAnimationFrame(touchFrame);flushTouch()}}
canvas.addEventListener("pointerdown",e=>{
 if(e.pointerType!=="touch"||e.target.closest(".cardactions,.resize,button,input,select,textarea"))return;
 interruptCamera();flushPendingTouch();
 touches.set(e.pointerId,{x:e.clientX,y:e.clientY});
 try{canvas.setPointerCapture(e.pointerId)}catch{}
 beginTouchGesture();
});
canvas.addEventListener("pointermove",e=>{
 if(e.pointerType!=="touch"||!touches.has(e.pointerId))return;
 touches.set(e.pointerId,{x:e.clientX,y:e.clientY});
 if(!touchFrame)touchFrame=requestAnimationFrame(flushTouch);
});
function touchEnd(e){
 if(e.pointerType!=="touch"||!touches.has(e.pointerId))return;
 flushPendingTouch();touches.delete(e.pointerId);beginTouchGesture();
 if(!touches.size){save();finishCameraMotion()}
}
canvas.addEventListener("pointerup",touchEnd);canvas.addEventListener("pointercancel",touchEnd);
canvas.addEventListener("lostpointercapture",touchEnd);

const textHighlighter=document.createElement('div');
textHighlighter.id='textHighlighter';textHighlighter.className='text-highlighter';textHighlighter.hidden=true;
textHighlighter.setAttribute('role','toolbar');textHighlighter.setAttribute('aria-label','Highlight selected text');
const highlightColors={theme:'Theme',yellow:'Yellow',green:'Green',blue:'Blue',pink:'Pink'};
for(const [color,label] of Object.entries(highlightColors)){
 const button=document.createElement('button');button.type='button';button.dataset.highlightColor=color;
 button.className='highlight-swatch';button.title=label+' highlight';button.setAttribute('aria-label',label+' highlight');
 textHighlighter.append(button);
}
const speakSelection=document.createElement('button');speakSelection.type='button';speakSelection.className='highlight-speak';speakSelection.innerHTML=ICONS.readAloud;speakSelection.title='Read aloud from this selection (L)';speakSelection.setAttribute('aria-label','Read aloud from selection');
speakSelection.onclick=()=>{
 const n=textHighlighter.card;if(!n)return;
 const offset=textHighlighter.sourceRange?.start||0;
 hideTextHighlighter();getSelection()?.removeAllRanges();
 window.ConceptReadAloud?.toggleCard(n,true,offset);
};
textHighlighter.append(speakSelection);
const clearHighlight=document.createElement('button');clearHighlight.type='button';clearHighlight.className='highlight-clear';clearHighlight.innerHTML=ICONS.close;clearHighlight.title='Remove highlight (Backspace)';clearHighlight.setAttribute('aria-label','Remove highlight');textHighlighter.append(clearHighlight);
document.body.append(textHighlighter);
textHighlighter.addEventListener('pointerdown',e=>e.preventDefault());
function hideTextHighlighter(){textHighlighter.hidden=true}
function clearSelectedTextHighlight(){
 showTextHighlighter(false);
 if(!textHighlighter.sourceRange||!textHighlighter.existing?.length)return false;
 clearHighlight.click();return true;
}
function showTextHighlighter(reveal=true){
 textHighlighter.card=null;textHighlighter.sourceRange=null;textHighlighter.existing=[];
 const selection=getSelection();
 if(!selection?.rangeCount||state.pan){hideTextHighlighter();return}
 let range=selection.getRangeAt(0);
 const element=range.startContainer.nodeType===1?range.startContainer:range.startContainer.parentElement;
 if(selection.isCollapsed){
  const mark=element?.closest('[data-highlight-id],.katex,math,mjx-container');if(!mark){hideTextHighlighter();return}
  range=document.createRange();range.selectNodeContents(mark);selection.removeAllRanges();selection.addRange(range);
 }
 const card=element?.closest('.card'),body=card?.querySelector('.cardbody');
 if(!body||!body.contains(range.endContainer)||element.closest('.code-gutter,script,style')||!range.toString().trim()){hideTextHighlighter();return}
 rememberCardTextSelection();
 const n=state.notes.find(note=>note.el===card);if(!n)return;
 textHighlighter.card=n;
 textHighlighter.source=n.md;
 textHighlighter.sourceRange=ConceptTextHighlights.selection(body,range);
 textHighlighter.range=range.cloneRange();
 if(!textHighlighter.sourceRange){hideTextHighlighter();return}
 textHighlighter.existing=[...new Set([...body.querySelectorAll("[data-highlight-id]")].filter(mark=>range.intersectsNode(mark)).map(mark=>mark.dataset.highlightId))];
 if(!reveal){hideTextHighlighter();return}
 const style=getComputedStyle(card);
 textHighlighter.style.setProperty('--highlight-theme',style.getPropertyValue(document.body.classList.contains('dark')?'--card-accent-dark':'--card-accent'));
 const bounds=range.getBoundingClientRect();textHighlighter.hidden=false;
 const width=textHighlighter.offsetWidth,height=textHighlighter.offsetHeight;
 textHighlighter.style.left=Math.max(8,Math.min(innerWidth-width-8,bounds.left+(bounds.width-width)/2))+'px';
 textHighlighter.style.top=(bounds.top-height-6>=8?bounds.top-height-6:Math.min(innerHeight-height-8,bounds.bottom+6))+'px';
}
world.addEventListener('pointerup',()=>{if(!state.pan)setTimeout(showTextHighlighter,0)});
world.addEventListener('keyup',()=>showTextHighlighter());
document.addEventListener('pointerdown',e=>{if(!textHighlighter.contains(e.target))hideTextHighlighter()});
document.addEventListener('selectionchange',()=>{
 if(textHighlighter.hidden)return;
 const selection=getSelection(),saved=textHighlighter.range,current=selection?.rangeCount?selection.getRangeAt(0):null;
 if(!saved||!current||saved.startContainer!==current.startContainer||saved.startOffset!==current.startOffset||saved.endContainer!==current.endContainer||saved.endOffset!==current.endOffset)hideTextHighlighter();
});
textHighlighter.addEventListener('keydown',e=>{
 e.stopPropagation();
 if(e.key==='Escape'){
  hideTextHighlighter();
  if(window.ConceptReadAloud?.currentCard())stopReadingAloud();
  if(editor.classList.contains('open')){e.preventDefault();closeEditor();return}
 }
 if(e.key==='Backspace'&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&clearSelectedTextHighlight())e.preventDefault();
});
// Map node text is reordered and whitespace-collapsed relative to Markdown,
// so translate map-mode selections into canonical rendered-Markdown coordinates.
function canonicalHighlight(n,selected){
 if(n.type!=='map'||!selected)return selected;
 const mdRoot=document.createElement('div');mdRoot.innerHTML=renderCardMarkdown(n.md,[]);
 const mdModel=ConceptTextHighlights.project(mdRoot),mapBody=n.el.querySelector('.cardbody');
 const mapModel=ConceptTextHighlights.project(mapBody);
 const norm=value=>String(value||'').replace(/\s+/g,' ').trim();
 let compact='';const index=[];
 for(let i=0;i<mdModel.text.length;i++){
  const ch=mdModel.text[i];
  if(/\s/.test(ch)){if(compact&&!compact.endsWith(' ')){compact+=' ';index.push(i)}}
  else{compact+=ch;index.push(i)}
 }
 const all=[...mapBody.querySelectorAll('.markmap-node')];
 // mapModel.text follows visual DOM order; locate each node's map span there.
 const mapSpans=new Map();let mapCursor=0;
 for(const el of all){
  const text=ConceptTextHighlights.project(el).text;if(!text)continue;
  const mapStart=mapModel.text.indexOf(text,mapCursor);if(mapStart<0)continue;
  const mapEnd=mapStart+text.length;mapSpans.set(el,{mapStart,mapEnd});mapCursor=mapEnd;
 }
 // state.path preserves source document order even when layouts reorder nodes.
 const ordered=all.filter(el=>el.__data__?.state?.path&&mapSpans.has(el)).sort((a,b)=>{
  const pa=a.__data__.state.path.split('.').map(Number),pb=b.__data__.state.path.split('.').map(Number);
  for(let i=0;i<Math.max(pa.length,pb.length);i++)if((pa[i]||0)!==(pb[i]||0))return (pa[i]||0)-(pb[i]||0);
  return 0;
 });
 const segments=[];let mdCursor=0;
 for(const el of ordered){
  const q=norm(ConceptTextHighlights.project(el).text),pos=compact.indexOf(q,mdCursor);if(pos<0)continue;
  const mdStart=index[pos],mdEnd=index[pos+q.length-1]+1;
  segments.push({...mapSpans.get(el),mdStart,mdEnd});mdCursor=pos+q.length;
 }
 const seg=segments.find(s=>selected.start>=s.mapStart&&selected.end<=s.mapEnd)||segments.find(s=>selected.start<s.mapEnd&&selected.end>s.mapStart);
 const mapContext=mapModel.text.slice(Math.max(0,selected.start-40),Math.min(mapModel.text.length,selected.end+40));
 if(seg){
  const span=Math.max(1,seg.mapEnd-seg.mapStart),mdSpan=Math.max(1,seg.mdEnd-seg.mdStart);
  const start=seg.mdStart+Math.round((selected.start-seg.mapStart)/span*mdSpan);
  const end=Math.min(seg.mdEnd,start+Math.max(1,Math.round((selected.end-selected.start)/span*mdSpan)));
  const quote=mdModel.text.slice(start,end);
  if(quote.trim())return {...selected,start,end,quote,mapStart:selected.start,mapEnd:selected.end,mapContext,canonicalContext:mdModel.text.slice(Math.max(0,start-40),Math.min(mdModel.text.length,end+40))};
 }
 const q=norm(selected.quote),positions=[];
 for(let i=compact.indexOf(q);i>=0;i=compact.indexOf(q,i+1))positions.push(i);
 let hit=positions.length===1?positions[0]:null;
 if(hit===null){
  for(const pad of [24,64,128]){
   const ctx=norm(mapModel.text.slice(Math.max(0,selected.start-pad),Math.min(mapModel.text.length,selected.end+pad)));
   const parts=ctx.split(q);
   if(parts.length===2){const pos=compact.indexOf(ctx);if(pos>=0){hit=pos+parts[0].length;break}}
  }
 }
 if(hit!==null){
  const start=index[hit],end=index[hit+q.length-1]+1,quote=mdModel.text.slice(start,end);
  if(quote.trim())return {...selected,start,end,quote,mapStart:selected.start,mapEnd:selected.end,mapContext,canonicalContext:mdModel.text.slice(Math.max(0,start-40),Math.min(mdModel.text.length,end+40))};
 }
 return {...selected,mapStart:selected.start,mapEnd:selected.end,context:mapContext};
}
textHighlighter.addEventListener('click',e=>{
 const button=e.target.closest('button'),n=textHighlighter.card;if(!button||!n)return;
 if(textHighlighter.source!==n.md){hideTextHighlighter();return}
 const selected=canonicalHighlight(n,textHighlighter.sourceRange),ids=textHighlighter.existing,color=button.dataset.highlightColor;
 if(!selected||(!color&&!ids.length)){hideTextHighlighter();return}
 history();
 if(color){
  if(ids.length)n.highlights=n.highlights.map(item=>ids.includes(item.id)?{...item,color}:item);
  else n.highlights.push(ConceptTextHighlights.create(selected,color));
 }else n.highlights=n.highlights.filter(item=>!ids.includes(item.id));
 ConceptTextHighlights.paint(n.el.querySelector('.cardbody'),n.highlights);
 for(const body of Object.values(n.viewBodies||{}))if(body&&body!==n.el.querySelector('.cardbody'))ConceptTextHighlights.paint(body,n.highlights);
 if(readingScrollCard===n.el)refreshReadingScroll(n);
 save();hideTextHighlighter();getSelection()?.removeAllRanges();rememberCardTextSelection.current=null;
});

function rememberCardTextSelection(){
 const selection=window.getSelection();
 if(!selection?.rangeCount||selection.isCollapsed)return;
 const range=selection.getRangeAt(0),element=range.startContainer.nodeType===1?range.startContainer:range.startContainer.parentElement;
 const card=element?.closest('.card'),body=card?.querySelector('.cardbody');
 if(!body||!body.contains(range.startContainer)||!body.contains(range.endContainer))return;
 const prefix=range.cloneRange();prefix.selectNodeContents(body);prefix.setEnd(range.startContainer,range.startOffset);
 const text=range.toString().trim();if(!text)return;
 rememberCardTextSelection.current={card,text,before:prefix.toString()};
}
// Capture before clicking Edit transfers focus away from the rendered selection.
world.addEventListener('pointerdown',e=>{
 if(!window.getSelection()?.toString().trim())rememberCardTextSelection.current=null;
 rememberCardTextSelection();
},true);
document.addEventListener('selectionchange',rememberCardTextSelection);
function wordRangeAtPoint(x,y,body){
 const range=document.caretRangeFromPoint?document.caretRangeFromPoint(x,y):null;
 if(!range||range.startContainer?.nodeType!==3||!body.contains(range.startContainer))return null;
 const node=range.startContainer,text=node.nodeValue,offset=range.startOffset;
 const wordChar=char=>/[\p{L}\p{N}_]/u.test(char);
 let start=offset,end=offset;
 while(start>0&&wordChar(text[start-1]))start--;
 while(end<text.length&&wordChar(text[end]))end++;
 if(start===end){
  start=offset;end=offset;
  while(start>0&&!/\s/.test(text[start-1]))start--;
  while(end<text.length&&!/\s/.test(text[end]))end++;
 }
 if(end<=start)return null;
 const result=document.createRange();result.setStart(node,start);result.setEnd(node,end);return result;
}
function captureRangeSelection(body,range){
 const prefix=range.cloneRange();prefix.selectNodeContents(body);prefix.setEnd(range.startContainer,range.startOffset);
 rememberCardTextSelection.current={card:body.closest('.card'),text:range.toString(),before:prefix.toString()};
}
function editorSelectionRange(n){
 if(!rememberCardTextSelection.current)rememberCardTextSelection();
 const selection=rememberCardTextSelection.current;
 if(!selection||selection.card!==n.el||!selection.text)return {start:0,end:0};
 const text=selection.text,md=n.md;
 const occurrence=selection.before.split(text).length-1;
 const escape=char=>char.replace(/[.*+?^$\{\}()|[\]\\]/g,'\\$&');
 const separator='(?:[*_~'+String.fromCharCode(96)+']|<[^>]+>|\\]\\([^\\n)]*\\)|\\[)*';
 const pattern=[...text].map(char=>/\s/.test(char)?'\\s+':escape(char)).join(separator);
 const hidden=[];
 for(const tag of md.matchAll(/<\/?[a-z][^>]*>/gi))hidden.push([tag.index,tag.index+tag[0].length]);
 for(const link of md.matchAll(/\[[^\]\n]*\]\(([^)]*)\)/g)){const start=link.index+link[0].lastIndexOf('](')+2;hidden.push([start,link.index+link[0].length])}
 const matches=[...md.matchAll(new RegExp(pattern,'g'))].filter(match=>!hidden.some(([start,end])=>match.index>=start&&match.index<end));
 const match=matches[occurrence];
 if(match)return {start:match.index,end:match.index+match[0].length};
 const lowered=md.toLowerCase(),needle=text.toLowerCase(),exact=[];
 for(let i=lowered.indexOf(needle);i>=0;i=lowered.indexOf(needle,i+1))exact.push(i);
 if(exact[occurrence]!==undefined)return {start:exact[occurrence],end:exact[occurrence]+text.length};
 return {start:0,end:0};
}
function revealEditorSelection(start){
 const styles=getComputedStyle(source),mirror=document.createElement('div');
 for(const key of ['fontFamily','fontSize','fontWeight','fontStyle','lineHeight','letterSpacing','padding','boxSizing','tabSize'])mirror.style[key]=styles[key];
 Object.assign(mirror.style,{position:'fixed',left:'-10000px',top:'0',width:source.clientWidth+'px',whiteSpace:'pre-wrap',overflowWrap:'break-word',visibility:'hidden'});
 mirror.append(document.createTextNode(source.value.slice(0,start)));
 const marker=document.createElement('span');marker.textContent='\u200b';mirror.append(marker);document.body.append(mirror);
 const top=marker.getBoundingClientRect().top-mirror.getBoundingClientRect().top;
 source.scrollTop=Math.max(0,top-source.clientHeight/3);mirror.remove();
}

function openEditor(mode="note",n=null){

 state.editId=n?.id??null;
 state.editorMode=mode;
 source.value=n?.md||"";
 setColorPreset($("#mapColor"),n?.mapColor||newCardTheme());$("#editorCardColor").value=cardColorValue($("#mapColor").value);
 $("#mapFont").value=normalizeCardFont(n?.font||n?.mapFont||newCardFont());
 syncCardSelect($("#mapColor"));
 syncCardSelect($("#mapFont"));
 $("#applyCard").textContent=n?"Update card":"Place card";
 $("#applyMap").textContent=n?"Update map":"Place map";
 editor.dataset.mode=mode;
 editor.classList.add("open");
 source.focus();
}
function editNote(n){
 const range=editorSelectionRange(n);
 openEditor(n.type==="map"?"map":"note",n);
 source.setSelectionRange(range.start,range.end);
 revealEditorSelection(range.start);
 rememberCardTextSelection.current=null;
}
function closeEditor(){
 editor.classList.remove("open");
 state.editId=null;
 state.editorMode="note";
 editor.dataset.mode="note";
}
function applyEditor(type=state.editorMode){
 const md=source.value.trim();if(!md)return;
 let inserted=false;
 if(state.editId!==null){
  const n=state.notes.find(x=>x.id===state.editId);if(!n)return;
  history();n.md=md;n.mapColor=$("#mapColor").value;applyMapFont(n,$("#mapFont").value);
  if(n.type!==type)setCardType(n,type,false);
  else if(type==="map")n.mapReady=renderMap(n);
  else updateMarkdownBody(n);
  updateCardHeading(n);
  n.el.dataset.mapColor=n.mapColor;applyCardColor(n.el,n.mapColor);setColorPreset(n.el.querySelector("[data-map-color]"),n.mapColor);n.el.querySelector("[data-card-color]").value=cardColorValue(n.mapColor);
  applyMapFont(n);

  select(n);
 }else{
  const p=worldPoint(innerWidth/2,innerHeight/2);
  const size=mapViewportSize();
  const n=type==="map"
   ? makeMap(md,p.x-size.width/2,p.y-size.height/2,size.width,size.height,true,null,$("#mapColor").value,$("#mapFont").value)
   : makeNote(md,p.x-300,p.y-150,600,true,null,$("#mapFont").value,newCardSize(),$("#mapColor").value,$("#mapFont").value);
  select(n);inserted=true;
 }
 closeEditor();
 if(inserted)scheduleArrange();
 save()
}
function windowBackgroundHtml(){
 const bg=canvas.dataset.background||"light";
 const url=file=>escapeHtml(new URL(file,location.href).href);
 const css=bg==="custom"?`body{background:${customBackgroundColor}}`
  :bg==="sun"?`body{background:#eee5dc url("${url('./assets/backgrounds/sun.webp')}") center/cover no-repeat}body.dark{background:#0c1423 url("${url('./assets/backgrounds/moon.webp')}") center/cover no-repeat}`
  :bg==="ocean"?`body{background:#132935 url("${url('./assets/backgrounds/ocean.webp')}") center/cover no-repeat}`
  :bg==="village"?`body{background:#e8dfc9 url("${url('./assets/backgrounds/village-paper.webp')}") repeat}`
  :"";
 return {attr:`data-background="${escapeHtml(bg)}"`,css:`<style>${css}</style>`};
}
function openMapTab(n){
  const payload=JSON.stringify(prepareMarkmapMarkdown(n.md)).replace(/</g,"\\u003c");
  const title=escapeHtml((n.md.match(/^#\s+(.+)$/m)||[])[1]||sourceTitle(n)||"ConceptCards mind map");
  const fontStack=mapFontStack(n.mapFont);
  const stylesheet=escapeHtml(new URL("styles.css",location.href).href);
  const size=normalizeCardSize(n.size);
  const darkMode=document.body.classList.contains("dark");
  const theme=validCardColor(n.mapColor)?n.mapColor:"default";
  const fontStylesheet=googleFontStylesheetUrl(n.mapFont);
  const fontLink=[fontStylesheet,googleFontStylesheetUrl(codeFontPreference)].filter((url,i,urls)=>url&&urls.indexOf(url)===i).map(url=>`<link rel="stylesheet" href="${escapeHtml(url)}">`).join("");
  const colors=mapBranchPalette(theme,mapBranchEffectPreference,mapPaletteSeed(n));
  const colorPayload=JSON.stringify(colors);
  const highlightPayload=JSON.stringify(n.highlights||[]).replace(/</g,"\\u003c");
  const highlightScript=escapeHtml(new URL("text-highlights.js",location.href).href);
  const winBg=windowBackgroundHtml();
  const dataPayload=n.mapInstance?.state?.data?JSON.stringify(n.mapInstance.state.data).replace(/</g,"\\u003c"):"null";
  const cam=window.d3&&n.mapInstance?.svg?.node()?d3.zoomTransform(n.mapInstance.svg.node()):null;
  const initialTransform=cam&&cam.k>0?JSON.stringify({x:cam.x,y:cam.y,k:cam.k}):"null";
  const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>${fontLink}<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.css"><link rel="stylesheet" href="${stylesheet}">${winBg.css}<style>:root{${readingStyleText()}}html,body{height:100%;margin:0}.card.map-window{position:fixed;inset:0;width:100%;height:100%;min-width:0;max-width:none;min-height:0;border:0;border-radius:0}.map-window .cardbody{height:100%;padding:0}.map-window .map-pane{height:100%;background:transparent}.map-window .map-pane>svg{width:100%;height:100%}</style></head><body class="${darkMode?"dark":""}" ${winBg.attr}><article class="card map-card map-window" data-map-color="${theme}" data-custom-color="${/^#[0-9a-f]{6}$/i.test(theme)}" data-font="${normalizeCardFont(n.mapFont)}" data-map-style="${n.mapSettings?.style||'classic'}" data-font-size="${size}" style="${customColorStyle(theme)}--card-font-family:${escapeHtml(fontStack)};--map-font-family:${escapeHtml(fontStack)}"><div class="cardbody"><div class="map-pane"><svg id="map"></svg></div></div></article><script src="https://cdn.jsdelivr.net/npm/d3@7"><\/script><script src="https://cdn.jsdelivr.net/npm/katex@0.16.22/dist/katex.min.js"><\/script><script src="https://cdn.jsdelivr.net/npm/markmap-lib@0.18.12"><\/script><script src="https://cdn.jsdelivr.net/npm/markmap-view@0.18.12"><\/script><script src="https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.12.0/highlight.min.js"><\/script><script src="${highlightScript}"><\/script><script src="${escapeHtml(new URL('markmap-layouts.js',location.href).href)}"><\/script><script>const md=${payload};const colors=${colorPayload};${mapBranchIndex.toString()};${mapBranchColor.toString()};const highlights=${highlightPayload};const root=${dataPayload}||new markmap.Transformer().transform(md).root;const initialTransform=${initialTransform};const depth=node=>node.state?.depth||0;const svg=document.querySelector("#map");const map=markmap.Markmap.create(svg,{autoFit:false,duration:350,maxWidth:${n.mapSettings?.wrapWidth||240},spacingHorizontal:80,spacingVertical:${defaultMapSpacing},...(colors?{color:node=>mapBranchColor(node,colors)}:{}),lineWidth:node=>depth(node)===1?3:depth(node)===2?2:1.5,style:id=>"#"+id+" .markmap-link{stroke-linecap:round;stroke-linejoin:round}"});${enableMapLineWeights.toString()};enableMapLineWeights(svg,map);ConceptMarkmapLayouts.install(map,()=>(${JSON.stringify(n.mapSettings||{})}));${createWheelInputState.toString()};const wheelInput=createWheelInputState();${isTouchpadPinch.toString()};${wheelZoomSensitivity.toString()};${enableMapCameraFrames.toString()};let mapNavigation={drag:1};try{mapNavigation=JSON.parse(localStorage.getItem("reflatex-navigation")||"{}")}catch{}enableMapCameraFrames(svg,map,mapNavigation);${enableMapLocalFit.toString()};enableMapLocalFit(svg,map);(async()=>{await document.fonts.ready;await map.setData(root);svg.querySelectorAll("pre code").forEach(code=>{if(window.hljs){try{hljs.highlightElement(code)}catch{}}});ConceptTextHighlights.paint(document.querySelector(".map-pane"),highlights);if(initialTransform){const t=d3.zoomIdentity.translate(initialTransform.x,initialTransform.y).scale(initialTransform.k);d3.select(svg).call(map.zoom.transform,t)}else await map.fit()})().catch(error=>{document.querySelector(".map-pane").textContent="Could not render this map: "+error.message});<\/script></body></html>`;
  const tab=window.open();if(!tab){alert("Allow pop-ups to open this mind map.");return}
  tab.document.write(html);tab.document.close();
}
async function quickPaste(){
 if(document.activeElement===source){return}
 try{
  const md=await navigator.clipboard.readText();
  if(!md.trim())return;
  source.value=md;
  editor.classList.add("open");
  source.focus();
 }catch{
  editor.classList.add("open");source.value="";source.focus();
 }
}
function disposeCard(n){
 cardVisits.delete(n);
 if(readingScrollCard===n.el)clearReadingScroll();
 readingSession.cards.delete(n.id);
 readingSession.rows=[];
 n.mapCameraCleanup?.();n.mapCameraCleanup=null;
 n.mapRenderId=(n.mapRenderId||0)+1;
 try{n.mapInstance?.destroy?.()}catch{}
 n.mapInstance=null;n.el.remove();
}
function deleteNote(n){
 history();
 const wasSelected=state.selected===n;
 if(wasSelected)select(null);
 disposeCard(n);state.notes=state.notes.filter(x=>x!==n);
 for(const group of indexGroups)group.cards=group.cards.filter(id=>id!==n.id);
 indexGroups=indexGroups.filter(group=>group.cards.length);
 if(wasSelected)select([...cardVisits].at(-1)||null);
 empty();save();
}
async function copyNote(){
 if(!state.selected)return;
 try{await navigator.clipboard.writeText(state.selected.md)}catch{}
}
// Read aloud lives in read-aloud.js; app.js exposes thin shortcuts.
function readableSpeechText(md){return window.ConceptReadAloud?.readableSpeechText(md)||""}
function stopReadingAloud(){window.ConceptReadAloud?.stop()}
function readCardAloud(n=state.selected,showPopup=false){window.ConceptReadAloud?.toggleCard(n,showPopup)}
function duplicate(){
 if(!state.selected)return;
 const n=state.selected;
 const c=n.type==="map"
  ? makeMap(n.md,n.x+45,n.y+45,n.mapWidth||n.el.offsetWidth,n.mapHeight||n.el.offsetHeight,true,null,n.mapColor,n.mapFont,n.size,n.highlights,n.sourceName,new Date().toISOString(),n.mapSettings??n.experimentalMap)
  : makeNote(n.md,n.x+45,n.y+45,n.el.offsetWidth,true,null,n.font,n.size,n.mapColor,n.mapFont,n.mapWidth,n.mapHeight,n.highlights,n.sourceName,new Date().toISOString(),n.mapSettings??n.experimentalMap);
 if(n.mapPaletteSeed)c.mapPaletteSeed=n.mapPaletteSeed;
 select(c);save()
}
function fit(widthOnly=false){
 clearReadingScroll();
 const b=cardBounds();
 if(!b){moveTo(innerWidth/2,innerHeight/2,1);return}
 const w=Math.max(1,b.maxX-b.minX),h=Math.max(1,b.maxY-b.minY),p=12,view=focusViewport();
 const s=Math.max(MIN_SCALE,Math.min(1.5,widthOnly
  ? Math.max(1,view.width-2*p)/w
  : Math.min(Math.max(1,view.width-2*p)/w,Math.max(1,view.height-2*p)/h)));
 const cx=b.minX+w/2,cy=b.minY+h/2;
 const x=view.left+view.width/2-cx*s,y=widthOnly?state.targetY:view.top+view.height/2-cy*s;
 if(state.overviewActive){
  // Establish the overview at its small scale before caching it. Caching a
  // reading-scale bitmap first makes a large overview unnecessarily costly.
  interruptCamera();setCameraImmediate(x,y,s);beginCameraMotion();finishCameraMotion();
 }else moveTo(x,y,s);
}
function showOverview(){
 rememberCardView(state.selected);
 state.overviewActive=true;state.spaceFocusStep=0;
 clearReadingScroll();
 fit(false);save();
}
let layoutMoveTimer=0;
function layoutCards(animate=false){
 if(!state.notes.length)return;
 const notes=state.notes;
 const minimumGap=24,extraGap=0;
 const move=animate&&notes.length<=48&&!matchMedia('(prefers-reduced-motion: reduce)').matches;
 if(move){clearTimeout(layoutMoveTimer);for(const n of notes)n.el.classList.add('layout-moving')}

 notes.forEach(n=>{
  const width=n.type==="map"?(n.mapWidth||n.width||n.el.offsetWidth):(n.width||n.el.offsetWidth);
  if(n.el.style.width!==width+'px')n.el.style.width=width+'px';
  if(n.type==="map"&&n.mapHeight&&n.el.style.height!==n.mapHeight+'px')n.el.style.height=n.mapHeight+'px';
 });

 const dimensions=new Map(notes.map(n=>[n,{w:n.el.offsetWidth,h:cardNaturalHeight(n)}]));
 for(const [n,d] of dimensions){if(n.type==='map')n.mapWidth=d.w;else n.width=d.w}
 const count=notes.length,viewport=focusViewport();
 for(const [n,d] of dimensions){const p=readingSession.cards.has(n.id)?readingPadding(d.w,d.h,viewport):{x:0,y:0};d.beforeX=d.afterX=p.x;d.beforeY=d.afterY=p.y}
 // Evaluate actual row bounds against the usable screen, including panels.
 // Tall outliers make average-height estimates unreliable: measure each
 // candidate using its tallest card per row, with no fixed column ceiling.
 const availableWidth=Math.max(1,viewport.width-48),availableHeight=Math.max(1,viewport.height-48);
 const totalHeight=[...dimensions.values()].reduce((sum,d)=>sum+d.h,0);
 let best=null;
 const candidates=new Set();
 if(count<=3){for(let rows=1;rows<=count;rows++)candidates.add(rows)}
 else{
  const averageWidth=[...dimensions.values()].reduce((sum,d)=>sum+d.w,0)/count,averageHeight=totalHeight/count;
  const target=Math.round(Math.sqrt(count*(averageWidth+minimumGap)*availableHeight/((averageHeight+minimumGap)*availableWidth)));
  for(let offset=-4;offset<=4;offset++)candidates.add(Math.max(2,Math.min(count,target+offset)));
  candidates.add(2);candidates.add(count);
 }
 for(const rowCount of candidates){
  // Every row must accommodate its tallest card. This cheap lower bound
  // skips layouts that cannot beat the best fit before allocating any rows.
  const minimumHeight=totalHeight/Math.ceil(count/rowCount)+(rowCount-1)*minimumGap;
  if(best&&minimumHeight/availableHeight>best.score+1e-6)continue;
  const base=Math.floor(count/rowCount),extra=count%rowCount;
  let start=0;
  const rows=Array.from({length:rowCount},(_,i)=>{
   const cards=notes.slice(start,start+base+(i<extra?1:0));start+=cards.length;
   const gaps=cards.map((n,j)=>j===cards.length-1?0:Math.max(minimumGap,dimensions.get(n).afterX,dimensions.get(cards[j+1]).beforeX)+extraGap);
   return {cards,gaps,width:cards.reduce((w,n,j)=>w+dimensions.get(n).w+gaps[j],0),height:Math.max(...cards.map(n=>dimensions.get(n).h))};
  });
  for(const [i,row] of rows.entries())row.gap=i===rows.length-1?0:Math.max(minimumGap,...row.cards.map(n=>dimensions.get(n).afterY),...rows[i+1].cards.map(n=>dimensions.get(n).beforeY))+extraGap;
  const width=Math.max(...rows.map(row=>row.width)),height=rows.reduce((h,row)=>h+row.height+row.gap,0);
  // Minimize the limiting fit dimension to keep overview cards as large as
  // possible. Prefer fuller screen coverage when fit scales are equal.
  const score=Math.max(width/availableWidth,height/availableHeight);
  const coverage=(width/availableWidth)*(height/availableHeight)/(score*score);
  if(!best||score<best.score-1e-6||(Math.abs(score-best.score)<1e-6&&coverage>best.coverage))best={rows,height,score,coverage};
 }
 let rowTop=-best.height/2;
 for(const row of best.rows){
  let columnLeft=-row.width/2;
  for(const [i,n] of row.cards.entries()){
   n.x=columnLeft;
   n.y=rowTop;
   if(n.el.style.left!==n.x+'px')n.el.style.left=n.x+'px';
   if(n.el.style.top!==n.y+'px')n.el.style.top=n.y+'px';
   columnLeft+=dimensions.get(n).w+row.gaps[i];
  }

  rowTop+=row.height+row.gap;
 }
 cacheReadingRows(best.rows,dimensions);
 if(move)layoutMoveTimer=setTimeout(()=>{for(const n of notes)n.el.classList.remove('layout-moving')},320);
}
function arrange(record=true,reset=true){
 if(!state.notes.length)return;
 if(record)history();
 if(state.spaceFocusStep)rememberCardView(state.selected);
 if(reset)resetReadingSession();
 state.overviewActive=true;state.spaceFocusStep=0;
 clearReadingScroll();
 layoutCards(true);
 requestAnimationFrame(()=>{
  // Arrange changes canvas card positions, not the map's internal viewport.
  // Re-fitting every Markmap here resets its zoom transform and can make the
  // content jump toward a corner. Each map is fitted once when it renders;
  // preserve that view while arranging the cards around it.
  fit(false);
  save();
 });
}
function scheduleArrange(){
 requestAnimationFrame(()=>arrange(false,false));
}
const backgrounds=["light","custom","sun","ocean","village"];
const backgroundLabels={
 light:"Light",custom:"Custom color",
 sun:"Sun",
 ocean:"Ocean",
 village:"Village"
};
// CSS handles motion; hidden tabs retain their position without animating.
document.addEventListener("visibilitychange",()=>{
 canvas.classList.toggle("background-paused",document.hidden);
});
function setBackground(name,color){
 const background=backgrounds.includes(name)?name:"light";
 if(background==="custom"&&/^#[\da-f]{6}$/i.test(color||""))customBackgroundColor=color;
 canvas.style.setProperty("--custom-background",customBackgroundColor);
 canvas.dataset.background=background;
 localStorage.setItem("reflatex-background",background);
 if(background==="custom")localStorage.setItem("reflatex-background-color",customBackgroundColor);
 $("#background").title=`Background: ${backgroundLabels[background]} (S cycles backgrounds)`;
 $("#customBackgroundSwatch").setAttribute("fill",customBackgroundColor);
 document.querySelectorAll("[data-background-choice]").forEach(button=>{
  button.classList.toggle("active",button.dataset.backgroundChoice===background);
 });
}
function cycleBackground(){
 const current=backgrounds.indexOf(canvas.dataset.background||"light");
 setBackground(backgrounds[(current+1)%backgrounds.length]);
 showControls();
}
function toggleToolbar(force){
 const hidden=force===undefined
  ? !document.body.classList.contains("toolbar-hidden")
  : !force;
 document.body.classList.toggle("toolbar-hidden",hidden);
 localStorage.setItem("reflatex-toolbar-hidden",hidden?"1":"0");
 $("#toolbar").setAttribute("aria-hidden",String(hidden));
 if(hidden){
  closeCardMenu();toggleBackgroundMenu(false);
  if(document.activeElement?.closest(".toolbar,.zoom,.card-index,.cardactions"))document.activeElement.blur();
 }
 refreshActiveReadingScroll();
 updateReadingProgress();
}
function toggleBackgroundMenu(force){
 const menu=$("#backgroundMenu");
 const open=force===undefined?!menu.classList.contains("open"):force;
 menu.classList.toggle("open",open);
 $("#background").setAttribute("aria-expanded",String(open));
}
function updateThemeIcon(){
 const dark=document.body.classList.contains("dark");
 closeCardMenu();
 document.querySelectorAll('select[data-map-color],select#mapColor').forEach(syncCardSelect);
 setButtonIcon($("#theme"),dark?"sun":"moon",dark?"Switch to light mode (T)":"Switch to dark mode (T)");
}
function toggleTheme(){document.body.classList.toggle("dark");localStorage.setItem("reflatex-theme",document.body.classList.contains("dark")?"dark":"light");updateThemeIcon();syncMapAppearance()}
function revealControls(){
 showControls();clearTimeout(state.hideTimer);
 state.hideTimer=setTimeout(()=>{if(!editor.classList.contains("open"))document.body.classList.remove("controls")},2200)
}
async function toggleFull(){
 try{
  if(document.fullscreenElement)await document.exitFullscreen();
  else await document.documentElement.requestFullscreen();
 }catch{}
}
document.addEventListener("mousemove",e=>{if(document.body.classList.contains("fullscreen")&&(e.clientY<80||e.clientX>innerWidth-25))revealControls()});
document.addEventListener("fullscreenchange",()=>{
 const active=!!document.fullscreenElement;
 document.body.classList.toggle("fullscreen",active);
});

const helpBackdrop=$("#helpBackdrop");
function openHelp(){
 helpBackdrop.hidden=false;
 $("#closeHelp").focus();
}
function closeHelp(){
 if(helpBackdrop.hidden)return;
 helpBackdrop.hidden=true;
 $("#help").focus();
}
$("#help").onclick=openHelp;
$("#closeHelp").onclick=closeHelp;
helpBackdrop.addEventListener("click",e=>{if(e.target===helpBackdrop)closeHelp()});

$("#hand").onclick=()=>{
 state.hand=!state.hand;
 updateHandUI();
showControls();
}
$("#new").onclick=()=>openEditor("note")
$("#emptyCreate").onclick=()=>$("#new").click();
$("#emptyImport").onclick=()=>$("#importMarkdownFiles").click();
$("#center").onclick=showOverview;
$("#arrange").onclick=arrange
$("#background").onclick=e=>{e.stopPropagation();toggleBackgroundMenu()}
document.querySelectorAll("[data-background-choice]").forEach(button=>{
 button.onclick=e=>{
  e.stopPropagation();
  if(button.dataset.backgroundChoice==="custom"){
   toggleBackgroundMenu(false);
   const picker=$("#backgroundColorPicker");picker.value=customBackgroundColor;
   try{picker.showPicker()}catch{picker.click()}
   showControls();return;
  }
  setBackground(button.dataset.backgroundChoice);
  toggleBackgroundMenu(false);
  showControls();
 };
});
$("#backgroundColorPicker").addEventListener("input",e=>setBackground("custom",e.target.value));
$("#theme").onclick=toggleTheme
$("#saveCanvas").onclick=downloadCanvas;
let pdfExportLoader;
async function downloadCardPdf(n){
 if(!n)return;
 const pdfWindow=window.open("","_blank");
 if(!pdfWindow){alert("Allow pop-ups to save this card as PDF.");return}
 pdfWindow.document.title="Preparing PDF…";
 const button=n.el.querySelector("[data-card-pdf]");button.disabled=true;
 try{
  pdfExportLoader ||= new Promise((resolve,reject)=>{
   const script=document.createElement("script");script.src="./card-pdf.js?v=3";
   script.onload=resolve;script.onerror=()=>{pdfExportLoader=null;reject(new Error("Could not load PDF export"))};document.head.append(script);
  });
  await pdfExportLoader;
  await window.downloadConceptCardPdf({
   window:pdfWindow,baseURL:location.href,
   css:[...document.styleSheets].flatMap(sheet=>{try{return [...sheet.cssRules].map(rule=>rule.cssText)}catch{return []}}).join("\n")+`\n:root{${readingStyleText()}}`,
   stylesheets:[...new Set([
    new URL("styles.css",location.href).href,
    ...[...document.querySelectorAll('link[rel="stylesheet"]')].filter(link=>link.hasAttribute("data-ui-fonts")||link.href.includes("katex.min.css")).map(link=>link.href),
    googleFontStylesheetUrl(n.type==="map"?n.mapFont:n.font)
   ].filter(Boolean))],
   title:cardMarkdownParts(n.md).title||sourceTitle(n)||"ConceptCards card",html:renderCardMarkdown(n.md,n.highlights),
   width:Math.max(300,Math.min(1600,n.el.offsetWidth||600)),
   font:normalizeCardFont(n.type==="map"?n.mapFont:n.font),fontStack:mapFontStack(n.type==="map"?n.mapFont:n.font),
   size:String(n.size||newCardSize()),theme:n.mapColor||"default",dark:document.body.classList.contains("dark")
  });
 }catch(error){pdfWindow.close();alert("Could not export this card: "+error.message)}
 finally{button.disabled=false}
}
$("#openCanvas").onclick=()=>canvasFiles?canvasFiles.toggleOpenMenu():$("#canvasFile").click()
$("#canvasFile").addEventListener("change",e=>{
 const file=e.target.files?.[0];
 if(canvasFiles)canvasFiles.importFile(file);else openCanvasFile(file);
 e.target.value="";
})
$("#markdownFiles").addEventListener('change',e=>{
 const files=Array.from(e.target.files||[]);e.target.value='';
 importMarkdownFiles(files);
});
$("#full").onclick=toggleFull
$("#edge").onclick=()=>{toggleToolbar(true);revealControls()}
$("#minus").onclick=()=>zoom(1/navigation.step);$("#plus").onclick=()=>zoom(navigation.step);
zoomLabel.addEventListener("change",()=>{
 const percent=Number(zoomLabel.value);
 if(Number.isFinite(percent)&&percent>0)zoom(clampScale(percent/100)/state.scale);
 zoomLabel.value=String(Math.round(state.scale*1000)/10);
});
zoomLabel.addEventListener("blur",()=>{zoomLabel.value=String(Math.round(state.scale*1000)/10)});
zoomLabel.addEventListener("keydown",e=>{if(e.key==="Enter")zoomLabel.blur();e.stopPropagation()});
$("#actualSize").onclick=()=>zoom(1/state.scale);
$("#fitView").onclick=showOverview;
$("#focusCard").onclick=focusForReading;
const NAV_PRESETS={
 gentle:{wheel:.7,scroll:.75,pinch:.75,drag:.8,step:1.1},
 balanced:{wheel:1,scroll:1,pinch:1,drag:1,step:1.2},
 brisk:{wheel:1.3,scroll:1.3,pinch:1.3,drag:1.25,step:1.3}
};
const navInputs=new Map();
for(const key of ["wheel","scroll","pinch","drag","step"]){
 const input=$("#nav-"+key),output=$("#nav-"+key+"-value");
 navInputs.set(key,{input,output});
 input.value=navigation[key];
 const refresh=()=>{output.textContent=key==="step"?Math.round((navigation[key]-1)*100)+"%":navigation[key]+"×"};
 refresh();
 input.addEventListener("input",()=>{
  navigation[key]=Number(input.value);refresh();refreshNavPresetUI();
  try{localStorage.setItem("reflatex-navigation",JSON.stringify(navigation))}catch{}
 });
}
function activeNavPreset(){
 for(const [name,preset] of Object.entries(NAV_PRESETS)){
  if(Object.entries(preset).every(([key,value])=>Math.abs(navigation[key]-value)<1e-6))return name;
 }
 return null;
}
function refreshNavPresetUI(){
 const active=activeNavPreset();
 for(const button of document.querySelectorAll('#navPresets [data-nav-preset]'))button.setAttribute('aria-pressed',String(button.dataset.navPreset===active));
}
function applyNavPreset(name){
 const preset=NAV_PRESETS[name];if(!preset)return;
 for(const [key,value] of Object.entries(preset)){
  navigation[key]=value;
  const {input,output}=navInputs.get(key);
  input.value=value;output.textContent=key==="step"?Math.round((value-1)*100)+"%":value+"×";
 }
 refreshNavPresetUI();
 try{localStorage.setItem("reflatex-navigation",JSON.stringify(navigation))}catch{}
}
for(const button of document.querySelectorAll('#navPresets [data-nav-preset]'))button.addEventListener('click',()=>applyNavPreset(button.dataset.navPreset));
refreshNavPresetUI();
$("#close").onclick=closeEditor;$("#cancel").onclick=closeEditor;$("#applyCard").onclick=()=>applyEditor("note");$("#applyMap").onclick=()=>applyEditor("map")
$("#edit").onclick=()=>state.selected&&editNote(state.selected)
$("#duplicate").onclick=duplicate
$("#copy").onclick=copyNote
$("#remove").onclick=()=>state.selected&&deleteNote(state.selected)
document.addEventListener("click",e=>{
 if(!context.contains(e.target))context.classList.remove("open");
 if(!e.target.closest(".background-picker"))toggleBackgroundMenu(false);
})
document.addEventListener("paste",async e=>{
 if(document.activeElement===source)return;
 const md=e.clipboardData?.getData("text/plain");if(!md?.trim())return;
 e.preventDefault();
 if(recoveryLoading)await window.conceptcardsReady;
 const p=worldPoint(innerWidth/2,innerHeight/2);
 const n=makeNote(md,p.x-300,p.y-150,600,true,null,newCardFont(),newCardSize());
 select(n);layoutCards(true);
 focusSelected('readable');
});

function focusViewport(card){
 const margin=8;
 const index=$("#cardIndex"),tray=$(".toolbar");
 // The floating index overlays focused maps; reading cards reserve its space.
 const left=card?.type==='map'||index.hidden?margin:index.getBoundingClientRect().right+margin;
 const trayVisible=!document.body.classList.contains("toolbar-hidden")&&!document.body.classList.contains("controls-hidden");
 const trayInset=parseFloat(getComputedStyle(tray).right)||0;
 const right=trayVisible?innerWidth-trayInset-tray.offsetWidth-margin:innerWidth-margin;
 return {left,top:margin,width:Math.max(1,right-left),height:Math.max(1,innerHeight-margin*2)};
}
async function focusSelected(mode="readable",options={}){
  const n=state.selected;
  if(!n)return;
  if(n.type==="map")mode="fit";
  state.overviewActive=false;
  state.spaceFocusStep=mode==="fit"?1:2;
  state.navFocusLevel=state.spaceFocusStep;
  if(mode!=="readable"||n.type==="map")clearReadingScroll();
  const fitMap=n.type==="map"&&mode==="fit";

  if(n.type==="map"){
   interruptCamera();
   // Wait for the initial render before measuring or centering this map.
   try{await n.mapReady}catch{}
   if(state.selected!==n||n.type!=="map")return;
  }

  if(fitMap&&!options.preserveSize){
   const size=mapViewportSize();
   const dimensionsChanged=n.mapWidth!==size.width||n.mapHeight!==size.height;
   if(dimensionsChanged){
    history();
    n.mapWidth=size.width;n.mapHeight=size.height;
    n.el.style.width=size.width+"px";n.el.style.height=size.height+"px";
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    if(state.selected!==n)return;
   }
  }
  if(options.readingSession)addReadingCard(n);

  // Fit Markdown cards to the available width; Markmaps also fit vertically.
  const r={
    x:n.x,
    y:n.y,
    w:n.el.offsetWidth,
    h:cardNaturalHeight(n)
  };
  // n.x/n.y are the canonical canvas coordinates. Using the transformed
  // client rect made focus depend on the camera's current animation frame.
  const worldLeft=n.x;
  const worldTop=n.y;
  const worldCenterX=worldLeft+r.w/2;
  const worldCenterY=worldTop+r.h/2;
  const viewport=focusViewport(n);
  const availableWidth=viewport.width;
  const availableHeight=viewport.height;
  const centerX=viewport.left+availableWidth/2;
  const centerY=viewport.top+availableHeight/2;
  const widthScale=availableWidth/r.w;
  if(mode==="fit"){
    const fitScale=clampScale(Math.min(widthScale,availableHeight/r.h));
    state.navFocusScale=fitScale;
    const cameraX=centerX-worldCenterX*fitScale;
    const cameraY=centerY-worldCenterY*fitScale;
    if(fitMap){
      // Markmap.fit() measures the SVG's client rect. Center and size the
      // card first so that measurement uses the final canvas zoom; fitting
      // before this camera change made one Space press appear to need a second.
      interruptCamera();
      setCameraImmediate(cameraX,cameraY,fitScale);
      finishCameraMotion();
      try{
        await n.mapInstance?.fit();
      }catch{}
      if(state.selected!==n)return;
      save();
    }else{
      moveTo(cameraX,cameraY,fitScale,true);
    }
    return;
  }
  const fitScale=n.type==="map"?Math.min(widthScale,availableHeight/r.h):widthScale;
  const targetScale=clampScale(Math.min(2,fitScale));
  state.navFocusScale=targetScale;

  moveTo(
    centerX-worldCenterX*targetScale,
    r.h*targetScale<=availableHeight?centerY-worldCenterY*targetScale:viewport.top-worldTop*targetScale,
    targetScale,true
  );
  ensureReadingScroll(n,targetScale);
  updateReadingProgress();
}

function focusForReading(){
 if(!state.selected){showOverview();return}
 const mode=state.selected.type==="map"?"fit":state.spaceFocusStep===2?"fit":"readable";
 // Update the cycle step synchronously so rapid Space presses always alternate.
 state.spaceFocusStep=mode==="fit"?1:2;
 focusSelected(mode,{readingSession:true});
}

function openCardTab(n){
 const heading=cardMarkdownParts(n.md).title||sourceTitle(n);
 const title=escapeHtml(heading||"ConceptCards card");
 const titleHtml=heading?`<div class="cardbar"><div class="map-title">${escapeHtml(heading)}</div></div>`:`<div class="cardbar"><div class="map-title"></div><time class="card-timestamp"></time></div>`;
 const theme=validCardColor(n.mapColor)?n.mapColor:"default";
 const font=normalizeCardFont(n.type==="map"?n.mapFont:n.font);
 const fontStack=mapFontStack(font);
 const fontStylesheet=googleFontStylesheetUrl(font);
 const fontLink=[fontStylesheet,googleFontStylesheetUrl(codeFontPreference)].filter((url,i,urls)=>url&&urls.indexOf(url)===i).map(url=>`<link rel="stylesheet" href="${escapeHtml(url)}">`).join("");
 const size=normalizeCardSize(n.size);
 const stylesheet=escapeHtml(new URL("styles.css",location.href).href);
 const supportingStyles=[...document.querySelectorAll('link[rel="stylesheet"]')]
  .filter(link=>link.hasAttribute("data-ui-fonts")||link.href.includes("katex.min.css"))
  .map(link=>`<link rel="stylesheet" href="${escapeHtml(link.href)}">`).join("");
 const dark=document.body.classList.contains("dark");
 const width=Math.max(300,Math.min(1600,n.el.offsetWidth||600));
 const winBg=windowBackgroundHtml(),body=n.el.querySelector(".cardbody");
 const scrollTop=Math.round(body?.scrollTop||0),scrollLeft=Math.round(body?.scrollLeft||0);
 const html=`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><link rel="stylesheet" href="${stylesheet}">${supportingStyles}${fontLink}${winBg.css}<style>:root{${readingStyleText()}}html,body{height:auto;min-height:100%;margin:0}html{overflow-x:hidden;overflow-y:auto}body{min-height:100vh;display:grid;align-items:start;justify-items:center;padding:24px;box-sizing:border-box;overflow:visible;background:var(--canvas);color:var(--ink)}.card.card-window{min-width:0;position:relative;left:auto;top:auto;width:min(${width}px,calc(100vw - 48px));max-width:100%;max-height:none;overflow:visible;box-sizing:border-box}.card-window .cardbar{cursor:default}.card-window .cardactions,.card-window .resize{display:none!important}.card-window .cardbody{height:auto;max-height:none;overflow:visible}@media(max-width:600px){body{padding:12px}.card.card-window{width:100%}}</style></head><body class="${dark?"dark":""}" ${winBg.attr}><article class="card card-window${heading?" has-title":""}" data-map-color="${theme}" data-custom-color="${/^#[0-9a-f]{6}$/i.test(theme)}" data-font="${font}" data-font-size="${size}" style="${customColorStyle(theme)}--card-font-family:${escapeHtml(fontStack)}">${titleHtml}<div class="cardbody">${renderCardMarkdown(n.md,n.highlights)}</div></article><script>const b=document.querySelector(".cardbody");b.scrollTop=${scrollTop};b.scrollLeft=${scrollLeft};</script></body></html>`;
 const tab=window.open();
 if(!tab){alert("Allow pop-ups to open this card.");return}
 tab.document.write(html);tab.document.close();
}

function cycleSelected(direction){
  if(!state.notes.length)return;

  let index=state.notes.indexOf(state.selected);

  if(index<0){
    index=direction>0?0:state.notes.length-1;
  }else{
    index=Math.max(0,Math.min(state.notes.length-1,index+direction));
  }

  const n=state.notes[index];
  if(n===state.selected)return;
  const level=state.navFocusLevel||(state.spaceFocusStep===1?1:2);
  const scale=state.navFocusScale||state.scale;
  const view=focusViewport(n),w=n.el.offsetWidth,h=cardNaturalHeight(n);
  const x=view.left+view.width/2-(n.x+w/2)*scale;
  const y=level===1||h*scale<=view.height
   ? view.top+view.height/2-(n.y+h/2)*scale
   : view.top-n.y*scale;
  const remembered=n.navigationView;
  select(n);
  state.spaceFocusStep=level;state.navFocusLevel=level;
  // Keep the exact Space-selected zoom level and focus geometry across cards.
  document.body.classList.add('card-traveling');
  moveTo(x,y,scale,true);
  if(!state.raf)document.body.classList.remove('card-traveling');
  if(level===2&&n.type!=="map")ensureReadingScroll(n,scale);else clearReadingScroll();
  const body=n.el.querySelector(".cardbody");
  if(body){
   body.scrollTop=Number.isFinite(remembered?.scrollTop)?remembered.scrollTop:0;
   body.scrollLeft=remembered?.scrollLeft||0;
  }
  syncCardScrollbar(n);updateReadingProgress();
}

function cycleFont(direction=1){
 const activeCard=document.activeElement?.closest(".card");
 const n=state.selected||state.notes.find(note=>note.el===activeCard);
 if(!n)return;
 select(n);
 const fontSelect=n.el.querySelector("[data-font]");
 const options=[...fontSelect.options];
 const index=options.findIndex(option=>option.value===fontSelect.value);
 const next=(index+direction+options.length)%options.length;
 fontSelect.value=options[next].value;
 fontSelect.dispatchEvent(new Event("change",{bubbles:true}));
}

function cycleCardTheme(){
 const n=state.selected;if(!n)return;
 const current=Math.max(0,MAP_COLORS.indexOf(n.mapColor||"default"));
 setCardColorTheme(n,MAP_COLORS[(current+1)%MAP_COLORS.length]);
}

function paintCardColor(n,color){
 const next=validCardColor(color)?color:"default";
 n.el.dataset.mapColor=next;applyCardColor(n.el,next);n.el.querySelector("[data-card-color]").value=cardColorValue(next);
 const indexEntry=$("#indexEntries").querySelector(`[data-index-card-id="${CSS.escape(String(n.id))}"]`);
 if(indexEntry){indexEntry.dataset.mapColor=next;applyCardColor(indexEntry,next)}
 const selectEl=n.el.querySelector("[data-map-color]");
 if(selectEl)setColorPreset(selectEl,next)
}
function previewCardColorTheme(n,color){
 if(!n?.el)return;
 n.previewMapColor=validCardColor(color)?color:"default";
 paintCardColor(n,n.previewMapColor);
 if(n.type==="map"&&n.mapInstance)syncMapAppearance(n);
}
function setCardColorTheme(n,color,record=true){
 if(!n?.el)return;
 const next=validCardColor(color)?color:"default";
 if(n.mapColor===next&&!n.previewMapColor)return;
 if(record&&n.mapColor!==next)history();
 n.previewMapColor=null;n.mapColor=next;paintCardColor(n,next);
 if(n.type==="map"){if(n.mapInstance)syncMapAppearance(n);else n.mapReady=renderMap(n)}
 save();
}

// Width shortcuts resize only the selected card around its current screen center.
function resizeSelectedWidth(direction){
 const n=state.selected;if(!n)return;
 const minWidth=Math.min(300,Math.max(200,innerWidth-24)),maxWidth=n.type==="map"?1600:1200;
 const oldWidth=n.type==="map"?(n.mapWidth||n.el.offsetWidth):(n.width||n.el.offsetWidth);
 const width=Math.max(minWidth,Math.min(maxWidth,oldWidth+direction*40));
 if(width===oldWidth)return;
 history();
 const centerScreenX=state.x+(n.x+oldWidth/2)*state.scale;
 n.x=(centerScreenX-state.x)/state.scale-width/2;
 n.el.style.left=n.x+'px';
 n.el.style.width=width+'px';
 if(n.type==="map")n.mapWidth=width;else n.width=width;
 for(const row of readingSession.rows){const d=row.dimensions?.get(n);if(d){d.w=width;d.h=cardNaturalHeight(n)}}
 if(readingScrollCard===n.el)refreshActiveReadingScroll();
 syncCardScrollbar(n);updateReadingProgress();
 rememberCardView(n);save();
}

window.addEventListener("keydown",e=>{
 if(recoveryLoading){if(!((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='v'))e.preventDefault();return}
 if(e.key==='Escape'&&window.ConceptReadAloud?.getPopup()&&!window.ConceptReadAloud.getPopup().hidden&&document.activeElement===window.ConceptReadAloud.getPopup().querySelector('[data-ra-voice]'))return;
 if(e.key==='Escape'){
  hideTextHighlighter();
  if(window.ConceptReadAloud?.currentCard())stopReadingAloud();
  if(editor.classList.contains('open')){e.preventDefault();closeEditor();return}
 }
 if(!helpBackdrop.hidden){
   e.stopImmediatePropagation();
   if(e.key==="Escape"){e.preventDefault();closeHelp()}
   return;
 }
 if(e.key==="Escape"&&!globalSettings.hidden){
  e.preventDefault();closeGlobalSettings();return;
 }
 if(indexGroupingKey(e))return;
 const mod=e.ctrlKey||e.metaKey;
 if(mod&&!e.altKey&&!e.shiftKey&&(e.key===','||e.code==='Comma')){
  e.preventDefault();if(!e.repeat)toggleGlobalSettings();return;
 }
 if(mod&&!e.shiftKey&&e.key.toLowerCase()==='f'&&!editor.classList.contains('open')){
  e.preventDefault();setIndexOpen(true);$("#canvasSearch").focus();$("#canvasSearch").select();return;
 }
 const editing=document.activeElement===source ||
   document.activeElement?.tagName==="INPUT" ||
   document.activeElement?.tagName==="TEXTAREA" ||
   document.activeElement?.tagName==="SELECT";
 const customSelectFocused=document.activeElement?.closest?.(".custom-select-trigger,.custom-select-menu");
 const customSelectTriggerFocused=document.activeElement?.matches?.(".custom-select-trigger")&&document.activeElement.getAttribute("aria-expanded")!=="true";

 showControls();

 /*
  * SPACE
  * - selected card -> focus it
  * - no selected card -> center the canvas
  * - canvas panning is available with middle or right mouse button
  */
 if(e.code==="Space"&&!editing&&!customSelectFocused){
   e.preventDefault();
   if(e.repeat)return;
   focusForReading();
   return;
 }

 if(editing){
   if(mod&&e.key==="Enter"){
     e.preventDefault();
     applyEditor(state.editorMode);
     return;
   }
   if(e.key==="Escape"){
     e.preventDefault();
     closeEditor();
   }
   return;
 }
 if(handleMapShortcut(e))return;

 /*
  * TOOLBAR AND ZOOM SHORTCUTS
  * These mirror the visible buttons without interfering with card text input.
 */
 const key=e.key.toLowerCase();
 if(!mod&&!e.altKey&&!e.shiftKey&&key==="l"&&!document.activeElement?.matches?.('input,textarea,select,[contenteditable="true"]')){
  e.preventDefault();if(!e.repeat)readCardAloud(state.selected,true);return;
 }
 if(mod&&e.shiftKey&&!e.altKey&&key==='h'){
  e.preventDefault();if(!e.repeat)showTextHighlighter();return;
 }
 if(key==="backspace"&&!mod&&!e.altKey&&!e.shiftKey&&!document.activeElement?.isContentEditable&&document.activeElement?.tagName!=="SELECT"){
  if(clearSelectedTextHighlight())e.preventDefault();
  return;
 }
 if(key==="p"&&!mod&&!e.altKey&&!document.activeElement?.isContentEditable&&document.activeElement?.tagName!=="SELECT"){
  const pauseButton=$("#pauseBackground");
  if(pauseButton&&!pauseButton.disabled){
   e.preventDefault();if(!e.repeat)pauseButton.click();
  }
  return;
 }
 if(key==="tab"&&!mod&&!e.altKey&&!e.shiftKey&&!document.activeElement?.isContentEditable){
  e.preventDefault();
  if(!e.repeat){
   const open=$("#cardIndex").hidden;setIndexOpen(open);
   if(open)($("#indexEntries [aria-current='true']")||$("#indexEntries button")||$("#closeIndex")).focus({preventScroll:true});
   else $("#toggleIndex").focus();
  }
  return;
 }
 if(/^[0-9]$/.test(key)&&!mod&&!e.altKey&&!e.shiftKey&&state.selected&&(!customSelectFocused||customSelectTriggerFocused)){
   const sizeSelect=state.selected.el.querySelector("[data-size]");
   const active=document.activeElement;
   const focusedControl=active?.matches?.("input,textarea,select,[contenteditable='true']");
   const sizeIndex=key==="0"?9:Number(key)-1;
   const option=sizeSelect?.options[sizeIndex];
   if(option&&(!focusedControl||active===sizeSelect)){
     e.preventDefault();
     if(sizeSelect.value!==option.value){
       sizeSelect.value=option.value;
       sizeSelect.dispatchEvent(new Event("change",{bubbles:true}));
     }
     return;
   }
 }
 if(customSelectFocused)return;
 if(!mod&&!e.altKey&&e.shiftKey&&key==="c"){
   e.preventDefault();cycleCardTheme();return;
 }
 if(!mod&&!e.altKey&&!e.shiftKey&&(key==="n"||key==="k"||key==="m"||key==="o")){
   e.preventDefault();
   if(key==="n")$("#new").click();
   else if(key==="k"&&state.selected){
     setCardType(state.selected,state.selected.type==="map"?"note":"map");
   }else if(key==="m"&&state.selected)openMapTab(state.selected);
   else if(key==="o"&&state.selected)openCardTab(state.selected);
   return;
 }
 if(!mod&&!e.altKey){
   const actions={
     h:()=>$("#hand").click(),
     e:()=>state.selected&&editNote(state.selected),
     c:()=>$("#center").click(),
     a:()=>$("#arrange").click(),
     b:()=>toggleToolbar(),
     f:()=>$("#full").click(),
     t:()=>$("#theme").click(),
     s:()=>cycleBackground(),
     "-":()=>$("#minus").click(),
     "=":()=>$("#plus").click(),
     "+":()=>$("#plus").click(),
     "[":()=>resizeSelectedWidth(-1),
     "]":()=>resizeSelectedWidth(1)
   };
   if(actions[key]){
     e.preventDefault();
     actions[key]();
     return;
   }
 }
 if(key==="v"&&!mod&&!e.altKey){
   e.preventDefault();
   cycleFont(e.shiftKey?-1:1);
   return;
 }

 if(mod&&e.key==="ArrowLeft"){
   e.preventDefault();
   state.targetX+=innerWidth*.72;
   animate();
   return;
 }
 if(mod&&e.key==="ArrowRight"){
   e.preventDefault();
   state.targetX-=innerWidth*.72;
   animate();
   return;
 }

 /*
  * CARD NAVIGATION
  *
  * Arrow Left:
  *   previous card
  *
  * Arrow Right:
  *   next card
  *
  * PageUp/PageDown:
  *   scroll one page without changing the selected card
  *
  * Home/End:
  *   first / last card
  *
  * Arrow Up/Down:
  *   page-style canvas movement without changing card selection.
  */
 if(e.key==="PageUp"||e.key==="PageDown"){
   if(mod||e.altKey||e.shiftKey||e.target.closest?.('#indexEntries,.custom-select-menu,.help'))return;
   e.preventDefault();
   const direction=e.key==="PageDown"?1:-1;
   const readingScroll=readingScrollContext();
   if(readingScroll){
    const body=readingScroll.body;
    body.scrollBy({top:direction*body.clientHeight*.9,behavior:'auto'});
    updateReadingProgress();
    return;
   }
   const body=e.target.closest?.('.cardbody')||state.selected?.el.querySelector('.cardbody');
   if(body&&body.scrollHeight>body.clientHeight+1){
    body.scrollBy({top:direction*body.clientHeight*.9,behavior:'auto'});
   }else{
    state.targetY=limitFocusedCardVertical(state.targetY-direction*innerHeight*.9);animate();
   }
   return;
 }
 if(e.key==="ArrowRight"&&!mod){
   e.preventDefault();
   cycleSelected(1);
   return;
 }
 if(e.key==="ArrowLeft"&&!mod){
   e.preventDefault();
   cycleSelected(-1);
   return;
 }
 if(e.key==="ArrowUp"||e.key==="ArrowDown"){
   e.preventDefault();
   const distance=innerHeight*.36;
   const readingScroll=readingScrollContext();
   if(readingScroll){
    const body=readingScroll.body;
    body.scrollTop+=e.key==="ArrowUp"?-distance:distance;
    updateReadingProgress();
    return;
   }
   if(e.key==="ArrowUp")state.targetY+=distance;
   else state.targetY-=distance;
   state.targetY=limitFocusedCardVertical(state.targetY);
   animate();
   return;
 }

 if(e.key==="Home"){
   e.preventDefault();
   if(state.notes.length){
     select(state.notes[0]);
     focusSelected();
   }else{
     fit();
   }
   return;
 }
 if(e.key==="End"){
   e.preventDefault();
   if(state.notes.length){
     select(state.notes[state.notes.length-1]);
     focusSelected();
   }else{
     fit();
   }
   return;
 }

 /* Canvas/file/edit shortcuts */
 if(mod&&e.key.toLowerCase()==="s"){
   e.preventDefault();
   downloadCanvas();
   return;
 }
 if(mod&&e.key.toLowerCase()==="o"){
   e.preventDefault();
   if(canvasFiles)canvasFiles.toggleOpenMenu();else $("#canvasFile").click();
   return;
 }
 if(mod&&e.key==="Enter"){
   e.preventDefault();
   quickPaste();
   return;
 }
 if(mod&&e.key.toLowerCase()==="z"){
   e.preventDefault();
   e.shiftKey?redo():undo();
   return;
 }
 if(mod&&e.key.toLowerCase()==="y"){
   e.preventDefault();
   redo();
   return;
 }
 if(mod&&e.key.toLowerCase()==="d"){
   e.preventDefault();
   duplicate();
   return;
 }
 if(mod&&e.shiftKey&&e.key.toLowerCase()==="f"){
   e.preventDefault();
   toggleFull();
   return;
 }

 if(e.key==="Delete"&&state.selected){
   e.preventDefault();
   deleteNote(state.selected);
   return;
 }

 if(e.key==="Escape"){
   if(editor.classList.contains("open"))closeEditor();
   else{context.classList.remove("open");toggleBackgroundMenu(false)}
   return;
 }

});
async function load(){
 const dark=localStorage.getItem("reflatex-theme")==="dark";
 if(dark)document.body.classList.add("dark");
 updateThemeIcon();
 const savedBackground=localStorage.getItem("reflatex-background");
 setBackground(!savedBackground||savedBackground==="light"?"village":savedBackground);
 toggleToolbar(localStorage.getItem("reflatex-toolbar-hidden")!=="1");
 state.hand=false;updateHandUI();
 try{
  const d=await recovery.load();
  if(d){
   const allRecords=(d.notes||[]).filter(note=>typeof note.md==='string');
   state.historyLock=true;applyStoredCanvasMetadata(d);hydrateRecoveryCards(allRecords);restoreReadingSession(d.readingCards);state.historyLock=false;
   markCanvasSaved();
  }
 }catch(error){state.historyLock=false;console.error('Canvas recovery load failed:',error)}
 sync();apply();empty();world.style.willChange=overviewRendering?'transform':'';
}
let resizeFrame=0;
window.addEventListener("resize",()=>{
 if(resizeFrame)return;
 resizeFrame=requestAnimationFrame(()=>{resizeFrame=0;refreshActiveReadingScroll();apply();updateReadingProgress()});
});
window.addEventListener("pagehide",flushSave);
document.addEventListener("visibilitychange",()=>{if(document.hidden)flushSave()});
window.addEventListener('beforeunload',event=>{
 if(recoveryLoading||!hasUnsavedCanvasWork())return;
 flushSave();event.preventDefault();event.returnValue='You have unsaved changes.';
});
if(window.createCanvasFileManager)canvasFiles=window.createCanvasFileManager({openFile:openCanvasFile,newCanvas:newBlankCanvas});
window.conceptcardsReady=(async()=>{
 try{
  await load();
  try{savedCanvasContent=localStorage.getItem('reflatex-saved-content')||canvasContentSignature({notes:[],readingCards:[]})}catch{savedCanvasContent=canvasContentSignature({notes:[],readingCards:[]})}
 }catch(err){
  showRuntimeError(err?.message||"Refresh the page and try again.");
 }finally{
  recoveryLoading=false;document.body.inert=false;
  document.documentElement.dataset.recoveryReady='true';
 }
})();
document.addEventListener('conceptcards-open-native',async event=>{
 await window.conceptcardsReady;
 if(canvasFiles)canvasFiles.importFile(event.detail.file,event.detail.handle);
});
})();
