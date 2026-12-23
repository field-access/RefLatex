/* Local recovery stores card records separately from canvas metadata so
   camera-only saves write no card records. */
window.createCanvasRecovery=()=>{
 let database=null,previous=new Map(),cardCache=new Map(),revision=null,pending=null,writing=false,initialized=false;
 const waiters=[];
 const fingerprint=note=>({...note,highlights:JSON.stringify(note.highlights||[])});
 const same=(a,b)=>a&&Object.keys(b).every(key=>a[key]===b[key])&&Object.keys(a).length===Object.keys(b).length;
 function legacy(){try{return JSON.parse(localStorage.getItem('reflatex')||'null')}catch{return null}}
 function fallback(data){
  try{
   const {notes,paging,...value}=data;
   localStorage.setItem('reflatex',JSON.stringify({...value,notes}));return true;
  }catch{return false}
 }
 function open(){return new Promise(resolve=>{
  let settled=false;
  const finish=value=>{if(!settled){settled=true;resolve(value)}else value?.close()};
  try{
   const request=indexedDB.open('conceptcards-recovery',1);
   request.onupgradeneeded=()=>{
    request.result.createObjectStore('canvas');
    request.result.createObjectStore('cards',{keyPath:'id'});
   };
   request.onsuccess=()=>finish(request.result);
   request.onerror=()=>finish(null);request.onblocked=()=>finish(null);
  }catch{finish(null)}
 })}
 function getMeta(){return new Promise(resolve=>{
  if(!database){resolve(null);return}
  try{
   const tx=database.transaction('canvas','readonly'),request=tx.objectStore('canvas').get('current');
   request.onsuccess=()=>resolve(request.result||null);request.onerror=()=>resolve(null);
  }catch{resolve(null)}
 })}
 function getCards(ids){return new Promise(resolve=>{
  if(!database){resolve(null);return}
  try{
   const notes=new Array(ids.length),missing=[];
   ids.forEach((id,index)=>{if(cardCache.has(id))notes[index]=cardCache.get(id);else missing.push({id,index})});
   if(!missing.length){resolve(notes);return}
   const tx=database.transaction('cards','readonly'),store=tx.objectStore('cards');
   missing.forEach(({id,index})=>{const request=store.get(id);request.onsuccess=()=>{notes[index]=request.result||null;if(request.result)cardCache.set(id,request.result)}});
   tx.oncomplete=()=>resolve(notes.every(Boolean)?notes:null);tx.onerror=()=>resolve(null);tx.onabort=()=>resolve(null);
  }catch{resolve(null)}
 })}
 async function readDatabase(){
  const meta=await getMeta();
  if(!meta||!Array.isArray(meta.cardIds)||!meta.data)return null;
  if(revision&&meta.revision!==revision){cardCache.clear();previous.clear();revision=meta.revision}
  const notes=await getCards(meta.cardIds);
  if(!notes)return null;
  return {data:{...meta.data,notes},revision:meta.revision};
 }
 function writeDatabase(data){return new Promise(resolve=>{
  if(!database){resolve(false);return}
  let tx;
  try{
   tx=database.transaction(['canvas','cards'],'readwrite');
   const canvas=tx.objectStore('canvas'),cards=tx.objectStore('cards');
   const current=canvas.get('current'),nextRevision=crypto.randomUUID(),next=new Map(),records=new Map();let invalidateCache=false,removedIds=[];
   const ids=data.notes.map(note=>note.id),idSet=new Set(ids);
   for(const note of data.notes){
    const key=fingerprint(note);next.set(note.id,key);
    records.set(note.id,note);
    if(!same(previous.get(note.id),key))cards.put(note);
   }
   const {notes,paging,...metadata}=data;
   current.onsuccess=()=>{
    try{
     const old=current.result;
     invalidateCache=Boolean(old?.revision!==revision||(!old&&previous.size>0));
     if(invalidateCache)for(const note of notes)cards.put(note);
     for(const id of old?.cardIds||[])if(!idSet.has(id)){cards.delete(id);removedIds.push(id)}
    }catch{tx.abort()}
   };
   canvas.put({data:metadata,cardIds:ids,revision:nextRevision},'current');
   tx.oncomplete=()=>{
    if(invalidateCache){previous.clear();cardCache.clear()}
    for(const [id,key] of next){previous.set(id,key);cardCache.set(id,records.get(id))}
    for(const id of removedIds){previous.delete(id);cardCache.delete(id)}
    revision=nextRevision;resolve(true)
   };
   tx.onerror=()=>resolve(false);tx.onabort=()=>resolve(false);
  }catch{try{tx?.abort()}catch{}resolve(false)}
 })}
 function storedFallback(data){
  if(!data||!Array.isArray(data.notes))return null;
  const {paging,...clean}=data;
  return clean;
 }
 const ready=(async()=>{
  database=await open();
  if(database)database.onversionchange=()=>{database.close();database=null};
  const stored=await readDatabase(),old=legacy();
  if(stored){
   revision=stored.revision;previous=new Map(stored.data.notes.map(note=>[note.id,fingerprint(note)]));
   // A fallback save can be newer than IndexedDB after a storage failure.
   if(!old)return stored.data;
  }
  if(old&&Array.isArray(old.notes)){
   if(await writeDatabase(old))try{localStorage.removeItem('reflatex')}catch{}
   return old;
  }
  return stored?.data||null;
 })().catch(()=>legacy()).then(data=>{initialized=true;return data});
 async function drain(){
  if(writing)return;
  writing=true;
  if(!initialized)await ready;
  let success=true;
  while(pending){
   const data=pending;pending=null;
   const stored=database?await writeDatabase(data):false;
   success=stored||fallback(data);
   if(stored)try{localStorage.removeItem('reflatex')}catch{}
  }
  writing=false;
  for(const resolve of waiters.splice(0))resolve(success);
 }
 async function load(){
  await ready;
  if(database){
   const result=await readDatabase();
   if(result)return result.data;
  }
  return storedFallback(legacy()||await ready);
 }
 return {
  load:()=>ready,
  read:async()=>{const data=await load();return data||null},
  save:data=>new Promise(resolve=>{pending=data;waiters.push(resolve);drain()}),
 };
};
