// Real legacy renderer, served entirely from cached local assets.
const {chromium}=require('playwright');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),vendor=path.join(root,'.desktop-cache','vendor');
(async()=>{
 const server=http.createServer((req,res)=>{
  const name=req.url.split('?')[0]==='/'?'index.html':req.url.split('?')[0].slice(1);
  if(!['index.html','markmap-layouts.js','app.js','styles.css','canvas-recovery.js','canvas-files.js','text-highlights.js'].includes(name)){res.writeHead(404).end();return}
  let body=fs.readFileSync(path.join(root,name),'utf8');
  if(name==='app.js')body=body.replace(/\}\)\(\);\s*$/,'window.__mapFocus={state,makeMap,makeNote,select,focusSelected,setCameraImmediate,queueCamera,focusViewport,setCardType,canvasPayload,duplicate};})();');
  res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript':name.endsWith('.css')?'text/css':'text/html');res.end(body);
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const browser=await chromium.launch({channel:'msedge',headless:true});
 try{
  const page=await browser.newPage({viewport:{width:1280,height:900}}),errors=[],requests=[];
  page.on('pageerror',error=>errors.push(error.stack||error.message));
  await page.route('https://**/*',route=>{
   const url=route.request().url();requests.push(url);
   const asset=url.includes('/d3@')?'d3.min.js':url.includes('/markmap-lib@')?'markmap-lib.js':url.includes('/markmap-view@')?'markmap-view.js':null;
   if(asset)return route.fulfill({path:path.join(vendor,asset),contentType:'text/javascript'});
   for(const name of ['highlight.min.js','katex.min.js','auto-render.min.js','katex.min.css'])if(url.endsWith('/'+name))return route.fulfill({path:path.join(vendor,name),contentType:name.endsWith('.css')?'text/css':'text/javascript'});
   if(url.includes('/fonts/')){const font=path.join(vendor,'fonts',path.basename(new URL(url).pathname));if(fs.existsSync(font))return route.fulfill({path:font,contentType:'font/woff2'})}
   if(url.includes('/marked@'))return route.fulfill({path:path.join(path.dirname(require.resolve('marked')),'marked.umd.js'),contentType:'text/javascript'});
   return route.abort();
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`,{waitUntil:'networkidle'});await page.evaluate(()=>conceptcardsReady);
  const id=await page.evaluate(async()=>{
   const md='# Research map\n\n'+Array.from({length:18},(_,i)=>`## Topic ${i}\n### Related idea ${i}\n### Further detail ${i}`).join('\n');
   const n=__mapFocus.makeMap(md,0,0,700,600,false);__mapFocus.select(n);await n.mapReady;
   window.__mapRedraws=0;const original=n.mapInstance.setData;n.mapInstance.setData=function(...args){__mapRedraws++;return original.apply(this,args)};
   window.__mapFitDone=0;const fit=n.mapInstance.fit;n.mapInstance.fit=async function(...args){try{return await fit.apply(this,args)}finally{__mapFitDone++}};
   document.activeElement?.blur();return n.id;
  });
  for(const viewport of [{width:1280,height:900},{width:2200,height:1200}]){
   await page.setViewportSize(viewport);
   await page.evaluate(()=>{const t=__mapFocus;t.setCameraImmediate(80,-90,.55);t.queueCamera(-150,240,.8,false)});
   const fitBefore=await page.evaluate(()=>__mapFitDone);await page.keyboard.press('Space');
   await page.waitForFunction(count=>__mapFitDone>count,fitBefore);
   const result=await page.evaluate(id=>{
    const n=__mapFocus.state.notes.find(n=>n.id===id),svg=n.el.querySelector('.map-pane>svg'),group=svg.querySelector('g');
    const frame=svg.getBoundingClientRect(),map=group.getBoundingClientRect(),view=__mapFocus.focusViewport(n),card=n.el.getBoundingClientRect();
    return {frame:{left:frame.left,right:frame.right,top:frame.top,bottom:frame.bottom},map:{left:map.left,right:map.right,top:map.top,bottom:map.bottom},bbox:{x:group.getBBox().x,y:group.getBBox().y,width:group.getBBox().width,height:group.getBBox().height},transform:group.getAttribute('transform'),local:{w:svg.clientWidth,h:svg.clientHeight},view,card:{left:card.left,top:card.top,width:card.width,height:card.height},redraws:__mapRedraws,header:n.el.querySelector('.cardbar').offsetHeight,body:n.el.querySelector('.cardbody').clientHeight,height:n.el.clientHeight};
   },id);
   assert.equal(result.redraws,0,'Space fits the existing drawing without rendering the tree again');
   assert.equal(result.header,44);assert.equal(result.header+result.body,result.height,'Map fills all space below its header');
   assert.ok(Math.abs(result.card.left-result.view.left)<1&&Math.abs(result.card.top-result.view.top)<1,'Queued wheel input cannot overwrite Space focus: '+JSON.stringify(result));
   assert.ok(Math.abs(result.card.width-result.view.width)<1&&Math.abs(result.card.height-result.view.height)<1);
   const {frame,map}=result;
   assert.ok(map.left>=frame.left-2&&map.right<=frame.right+2&&map.top>=frame.top-2&&map.bottom<=frame.bottom+2,'Map content fits inside the local SVG viewport at every outer zoom: '+JSON.stringify(result));
   assert.ok(Math.abs((map.left+map.right)-(frame.left+frame.right))<2&&Math.abs((map.top+map.bottom)-(frame.top+frame.bottom))<2,'Space centers the map content');
  }
  for(const dark of [false,true]){
   await page.evaluate(dark=>document.body.classList.toggle('dark',dark),dark);
   for(const width of [300,420,620,700,1000]){
    const layout=await page.evaluate(({id,width})=>{
     const n=__mapFocus.state.notes.find(n=>n.id===id);n.el.style.width=width+'px';
     const header=n.el.querySelector('.cardbar').getBoundingClientRect(),actions=n.el.querySelector('.cardactions').getBoundingClientRect();
     const buttons=[...n.el.querySelectorAll('.cardactions>button,.map-branch-controls button,.custom-select-trigger')].filter(el=>getComputedStyle(el).display!=='none');
     return {headerHeight:n.el.querySelector('.cardbar').offsetHeight,inside:buttons.every(el=>{const r=el.getBoundingClientRect();return r.left>=header.left-1&&r.right<=header.right+1&&r.top>=header.top-1&&r.bottom<=header.bottom+1}),actionsBottom:actions.bottom<=header.bottom+1};
    },{id,width});
    assert.equal(layout.headerHeight,width<=620?70:44);assert.ok(layout.inside&&layout.actionsBottom,'All map controls remain within the compact header');
   }
  }
  assert.equal(await page.locator('#mapSettings,[data-map-settings],iframe').count(),0,'The renderer chooser, frame and separate popup are removed');
  await page.evaluate(async id=>{
   const n=__mapFocus.state.notes.find(n=>n.id===id);await __mapFocus.focusSelected();
   window.__originalMap=n.mapInstance;__mapFocus.makeNote('# Other card\n\nReading content',2000,0,600,false);document.activeElement?.blur();
  },id);
  for(let i=0;i<3;i++){
   await page.keyboard.press('ArrowRight');await page.keyboard.press('ArrowLeft');
   await page.waitForFunction(id=>__mapFocus.state.selected.id===id&&!__mapFocus.state.raf,id);
   const before=await page.evaluate(()=>d3.zoomTransform(__mapFocus.state.selected.el.querySelector('.map-pane>svg')).k);
   const pane=await page.locator('.map-card.selected .map-pane').boundingBox();
   await page.mouse.move(pane.x+pane.width*.55,pane.y+pane.height*.45);await page.mouse.wheel(0,-80);await page.waitForTimeout(180);
   const after=await page.evaluate(()=>({k:d3.zoomTransform(__mapFocus.state.selected.el.querySelector('.map-pane>svg')).k,same:__mapFocus.state.selected.mapInstance===__originalMap}));
   assert.ok(after.k>before&&after.same,'Returning with Left/Right restores zoom interaction on the same map');
  }
  const nodesBefore=await page.locator('.map-card.selected .markmap-node').count();
  await page.locator('.map-card.selected [data-map-fold="collapse"]').evaluate(el=>el.click());
  await page.waitForFunction(()=>!document.querySelector('.map-card.selected [data-map-fold="collapse"]').disabled);
  await page.waitForFunction(count=>document.querySelectorAll('.map-card.selected .markmap-node').length<count,nodesBefore);
  const folded=await page.evaluate(()=>{const n=__mapFocus.state.selected;return {same:n.mapIndexRoot===n.mapInstance.state.data,root:n.mapIndexRoot.payload,rendered:n.mapInstance.state.data.payload,paths:n.mapSettings?.foldedPaths,count:n.el.querySelectorAll('.markmap-node').length}});
  assert.ok(await page.locator('.map-card.selected .markmap-node').count()<nodesBefore,'Collapse updates the original renderer: '+JSON.stringify(folded));
  await page.locator('.map-card.selected [data-map-fold="expand"]').evaluate(el=>el.click());
  await page.waitForFunction(()=>!document.querySelector('.map-card.selected [data-map-fold="expand"]').disabled);
  await page.waitForFunction(count=>document.querySelectorAll('.map-card.selected .markmap-node').length===count,nodesBefore);
  assert.equal(await page.locator('.map-card.selected .markmap-node').count(),nodesBefore,'Expand restores all branches');
  const widthBefore=await page.evaluate(()=>__mapFocus.state.selected.mapInstance.options.maxWidth);
  await page.locator('.map-card.selected button[data-map-wrap]').evaluate(el=>el.click());
  await page.evaluate(()=>__mapFocus.state.selected.mapReady);
  assert.equal(await page.evaluate(()=>__mapFocus.state.selected.mapInstance.options.maxWidth),widthBefore+20);
  const mapCamera=await page.evaluate(()=>{const t=d3.zoomTransform(__mapFocus.state.selected.el.querySelector('.map-pane>svg'));return {k:t.k,x:t.x,y:t.y}});
  await page.locator('.map-card.selected button[data-map-style]').evaluate(el=>el.click());await page.evaluate(()=>__mapFocus.state.selected.mapReady);
  assert.equal(await page.locator('.map-card.selected').getAttribute('data-map-style'),'cards');
  assert.deepEqual(await page.evaluate(()=>{const t=d3.zoomTransform(__mapFocus.state.selected.el.querySelector('.map-pane>svg'));return {k:t.k,x:t.x,y:t.y}}),mapCamera,'Changing node styling preserves zoom and position');
  await page.evaluate(async()=>{const n=__mapFocus.state.selected;await __mapFocus.setCardType(n,'note');await __mapFocus.setCardType(n,'map')});
  assert.equal(await page.evaluate(()=>__mapFocus.state.selected.mapInstance===__originalMap),true,'Mode switching keeps the original map instance');
  await page.locator('.map-card.selected [data-control="map-depth"] .custom-select-trigger').click();
  await page.locator('.custom-select-menu [data-value="1"]').click();
  await page.evaluate(()=>__mapFocus.state.selected.mapReady);
  assert.equal(await page.locator('.map-card.selected .markmap-node').count(),19,'Depth selector shows the root and first-level branches');
  assert.equal(await page.evaluate(()=>__mapFocus.canvasPayload().notes.find(n=>n.id===__mapFocus.state.selected.id).mapSettings.foldDepth),1,'Canvas saves the chosen depth');
  const copiedDepth=await page.evaluate(async()=>{
   const t=__mapFocus,original=t.state.selected;t.duplicate();const copy=t.state.selected;await copy.mapReady;
   const result={depth:copy.mapSettings.foldDepth,count:copy.el.querySelectorAll('.markmap-node').length};t.select(original);document.activeElement?.blur();return result;
  });
  assert.deepEqual(copiedDepth,{depth:1,count:19},'Duplicating a map restores its saved fold level');
  for(const [key,count] of [['Alt+0',1],['Alt+2',55]]){
   await page.keyboard.press(key);await page.evaluate(()=>__mapFocus.state.selected.mapReady);
   assert.equal(await page.locator('.map-card.selected .markmap-node').count(),count,'Depth shortcuts fold and reveal hidden descendants');
  }
  await page.locator('.map-card.selected [data-control="map-depth"] .custom-select-trigger').click();
  await page.locator('.custom-select-menu [data-value="all"]').click();await page.evaluate(()=>__mapFocus.state.selected.mapReady);
  assert.equal(await page.locator('.map-card.selected .markmap-node').count(),nodesBefore,'Show all restores every branch');
  assert.equal(await page.evaluate(()=>__mapFocus.state.selected.mapSettings.foldDepth),'all');
  for(const layout of ['two-sided','org-chart','tree']){
   const before=await page.evaluate(()=>{const t=d3.zoomTransform(__mapFocus.state.selected.el.querySelector('.map-pane>svg'));return {k:t.k,x:t.x,y:t.y}});
   await page.locator('.map-card.selected button[data-map-layout]').evaluate(el=>el.click());await page.evaluate(()=>__mapFocus.state.selected.mapReady);
   const arranged=await page.evaluate(()=>{
    const n=__mapFocus.state.selected,root=n.mapInstance.state.data,nodes=[];
    const visit=node=>{nodes.push({...node.state.rect});if(!node.payload?.fold)(node.children||[]).forEach(visit)};visit(root);
    let overlap=false;for(let i=0;i<nodes.length;i++)for(let j=i+1;j<nodes.length;j++){const a=nodes[i],b=nodes[j];if(a.x<b.x+b.width-1&&a.x+a.width>b.x+1&&a.y<b.y+b.height-1&&a.y+a.height>b.y+1)overlap=true}
    const t=d3.zoomTransform(n.el.querySelector('.map-pane>svg'));
    return {layout:n.mapSettings.layout,children:root.children.map(n=>({...n.state.rect})),root:{...root.state.rect},overlap,camera:{k:t.k,x:t.x,y:t.y},same:n.mapInstance===__originalMap};
   });
   assert.equal(arranged.layout,layout);assert.ok(arranged.same&&!arranged.overlap,'Each layout uses the original instance and avoids label overlap');assert.deepEqual(arranged.camera,before);
   if(layout==='two-sided')assert.ok(arranged.children.some(r=>r.x<arranged.root.x)&&arranged.children.some(r=>r.x>arranged.root.x+arranged.root.width),'Two-sided distributes branches on both sides');
   if(layout==='org-chart')assert.ok(arranged.children.every(r=>r.y>arranged.root.y+arranged.root.height),'Org chart places children below the root');
   await page.locator('.map-card.selected [data-map-fold="collapse"]').evaluate(el=>el.click());
   await page.waitForFunction(()=>document.querySelectorAll('.map-card.selected .markmap-node').length===1);
   assert.equal(await page.locator('.map-card.selected .markmap-link').count(),0,'Collapse removes every hidden branch link');
   await page.locator('.map-card.selected [data-map-fold="expand"]').evaluate(el=>el.click());
   await page.waitForFunction(count=>document.querySelectorAll('.map-card.selected .markmap-node').length===count,nodesBefore);
   const fitBefore=await page.evaluate(()=>{document.activeElement?.blur();return __mapFitDone});await page.keyboard.press('Space');await page.waitForFunction(count=>__mapFitDone>count,fitBefore);
   const fitted=await page.evaluate(()=>{
    const svg=__mapFocus.state.selected.el.querySelector('.map-pane>svg'),g=svg.querySelector('g'),a=svg.getBoundingClientRect(),b=g.getBoundingClientRect();
    return {fits:b.left>=a.left-2&&b.right<=a.right+2&&b.top>=a.top-2&&b.bottom<=a.bottom+2,box:{x:g.getBBox().x,y:g.getBBox().y,w:g.getBBox().width,h:g.getBBox().height},transform:g.getAttribute('transform'),zoom:svg.__zoom,local:{w:svg.clientWidth,h:svg.clientHeight},frame:{left:a.left,right:a.right,top:a.top,bottom:a.bottom},content:{left:b.left,right:b.right,top:b.top,bottom:b.bottom}};
   });
   assert.ok(fitted.fits,'Space fits '+layout+': '+JSON.stringify(fitted));
  }
  await page.keyboard.press('Control+Alt+m');await page.evaluate(()=>__mapFocus.state.selected.mapReady);
  assert.equal(await page.locator('.map-card.selected').getAttribute('data-map-style'),'minimal','Ctrl+Alt+M changes map theme');
  const browserShortcut=await page.evaluate(()=>{const event=new KeyboardEvent('keydown',{key:'t',altKey:true,bubbles:true,cancelable:true});window.dispatchEvent(event);return {prevented:event.defaultPrevented,theme:__mapFocus.state.selected.mapSettings.style}});
  assert.deepEqual(browserShortcut,{prevented:false,theme:'minimal'},'Alt+T remains available to the browser');
  for(const layout of ['two-sided','org-chart','tree']){
   await page.locator('.map-card.selected button[data-map-layout]').evaluate(el=>el.click());await page.evaluate(()=>__mapFocus.state.selected.mapReady);
   await page.evaluate(()=>__mapFocus.focusSelected());
   const alignment=await page.evaluate(()=>{
    const n=__mapFocus.state.selected,svg=n.el.querySelector('.map-pane>svg'),g=svg.querySelector('g'),frame=svg.getBoundingClientRect(),content=g.getBoundingClientRect();
    const horizontal=n.mapSettings.layout!=='org-chart';
    const centered=[...g.querySelectorAll('path.markmap-link')].every(el=>{const edge=el.__data__,values=el.getAttribute('d').match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi).map(Number);return !horizontal||Math.abs(values[1]-(edge.source.state.rect.y+edge.source.state.rect.height/2))<1e-6});
    const dots=[...g.querySelectorAll('.markmap-node circle')].every(el=>!horizontal||Math.abs(Number(el.getAttribute('cy'))-el.__data__.state.rect.height/2)<1e-6);
    return {centered,dots,centerError:Math.hypot((frame.left+frame.right-content.left-content.right)/2,(frame.top+frame.bottom-content.top-content.bottom)/2)};
   });
   assert.ok(alignment.centered&&alignment.dots&&alignment.centerError<1,'Minimal labels, folding dots and fit view stay centered in '+layout);
   if(process.env.MAP_SCREENSHOT&&layout==='two-sided')await page.screenshot({path:process.env.MAP_SCREENSHOT.replace(/\.png$/, '-minimal.png')});
  }
  const migratedId=await page.evaluate(async()=>{
   const n=__mapFocus.makeMap('# Saved updated map\n## Topic',0,0,700,600,false,null,'default','poppins','80',[],'',null,{enabled:true,renderer:'canvas',layout:'two-sided',wrapWidth:280,theme:'minimal'});await n.mapReady;return n.id;
  });
  const migrated=await page.evaluate(id=>{const n=__mapFocus.state.notes.find(n=>n.id===id);return {settings:n.mapSettings,wrap:n.mapInstance.options.maxWidth,saved:__mapFocus.canvasPayload().notes.find(n=>n.id===id)}},migratedId);
  assert.deepEqual(migrated.settings,{wrapWidth:280,style:'minimal',layout:'two-sided'});assert.equal(migrated.wrap,280);assert.ok(!('experimentalMap' in migrated.saved));
  assert.equal(requests.filter(url=>url.includes('/@markmap/')).length,0,'All cards use the original loader without scoped V1 downloads');
  await page.evaluate(async()=>{
   const n=__mapFocus.makeMap('# Reading styles\n## **Clear labels** and `inline code`\n## Details\n- A complete label remains visible with card styling\n- More detail',0,0,800,600,false,null,'ocean','poppins','80',[],'',null,{style:'cards',layout:'two-sided'});
   __mapFocus.select(n);await n.mapReady;await __mapFocus.focusSelected();
  });
  for(const dark of [false,true]){
   await page.evaluate(dark=>document.body.classList.toggle('dark',dark),dark);await page.waitForTimeout(250);
   const reading=await page.evaluate(dark=>{
    const n=__mapFocus.state.selected,code=n.el.querySelector('.markmap-node code');
    const labels=[...n.el.querySelectorAll('.markmap-foreign>div>div')];
    return {font:getComputedStyle(n.el.querySelector('.markmap-foreign')).fontSize,code:getComputedStyle(code).color,codeBackground:getComputedStyle(code).backgroundColor,
     dimensions:labels.map(el=>{const a=el.getBoundingClientRect(),b=el.parentElement.parentElement.getBoundingClientRect();return {text:el.textContent,width:a.width,height:a.height,frameWidth:b.width,frameHeight:b.height}}),unclipped:labels.every(el=>{const a=el.getBoundingClientRect(),b=el.parentElement.parentElement.getBoundingClientRect();return a.width<=b.width+1&&a.height<=b.height+1})};
   },dark);
   assert.equal(reading.font,'12.8px','Map labels use the updated renderer typography at 80%');assert.ok(reading.unclipped,'Card styling does not clip label text: '+JSON.stringify(reading));
   assert.notEqual(reading.codeBackground,'rgba(0, 0, 0, 0)');assert.equal(reading.code,dark?'rgb(224, 220, 237)':'rgb(75, 69, 96)');
   if(process.env.MAP_SCREENSHOT)await page.screenshot({path:process.env.MAP_SCREENSHOT.replace(/\.png$/, dark?'-cards-dark.png':'-cards-light.png')});
  }
  for(const layout of ['tree','two-sided','org-chart'])for(const size of ['70','160']){
   const borders=await page.evaluate(async({layout,size})=>{
    const n=__mapFocus.state.selected;n.mapSettings={...n.mapSettings,layout};
    const select=n.el.querySelector('[data-size]');select.value=size;select.dispatchEvent(new Event('change',{bubbles:true}));await n.mapReady;
    const matrix=n.mapInstance.g.node().getScreenCTM(),scale=Math.hypot(matrix.c,matrix.d);
    return [...n.el.querySelectorAll('.markmap-foreign>div>div')].map(label=>({text:label.textContent,height:label.getBoundingClientRect().height/scale,frame:label.closest('foreignObject').height.baseVal.value}));
   },{layout,size});
   for(const border of borders)assert.ok(border.frame>=border.height-.01&&border.frame-border.height<1.51,'Cards borders remain inside the SVG label frame at fractional text sizes: '+JSON.stringify({layout,size,border}));
  }
  await page.evaluate(async()=>{
   window.__mapCodeSource='const example = "A deliberately long code line that should wrap to the chosen label width without changing its text";\n  return example;';
   const md='# Code sizing\n## Right code\n\n```js\n'+__mapCodeSource+'\n```\n## Left code\n\n```js\n'+__mapCodeSource+'\n```';
   const n=__mapFocus.makeMap(md,0,0,900,700,false,null,'ocean','poppins','80',[],'',null,{style:'classic',layout:'two-sided'});__mapFocus.select(n);await n.mapReady;
  });
  for(const style of ['classic','cards','minimal'])for(const width of [160,240,320,480])for(const size of ['80','160']){
   const codeSizing=await page.evaluate(async({style,width,size})=>{
    const n=__mapFocus.state.selected;n.mapSettings={...n.mapSettings,style,wrapWidth:width};n.el.dataset.mapStyle=style;
    const select=n.el.querySelector('[data-size]');select.value=size;select.dispatchEvent(new Event('change',{bubbles:true}));await n.mapReady;
    return [...n.el.querySelectorAll('.markmap-node pre')].map(pre=>{
     const label=pre.closest('foreignObject').firstElementChild.firstElementChild,foreign=pre.closest('foreignObject'),code=pre.querySelector('code'),p=pre.getBoundingClientRect(),f=foreign.getBoundingClientRect();
     return {labelWidth:label.scrollWidth,codeWidth:pre.offsetWidth,labelInset:parseFloat(getComputedStyle(label).paddingLeft)+parseFloat(getComputedStyle(label).paddingRight),left:p.left-f.left,right:f.right-p.right,overflow:pre.scrollWidth-pre.clientWidth,font:parseFloat(getComputedStyle(code).fontSize),text:code.textContent.replace(/\n$/,'')===__mapCodeSource};
    });
   },{style,width,size});
   assert.equal(codeSizing.length,2,'Both left and right branches retain their code blocks');
   for(const block of codeSizing){
    assert.ok(Math.abs(block.labelWidth-width)<=1&&Math.abs(block.codeWidth-(width-block.labelInset))<=1,'Code fills the chosen Markmap width: '+JSON.stringify({style,width,size,block}));
    assert.ok(block.left>=-1&&block.right>=-1&&block.overflow<=1,'Code stays inside its label on either side of the root: '+JSON.stringify({style,width,size,block}));
    assert.ok(block.text&&Math.abs(block.font-16*Number(size)/100*.9)<.02,'Code scales once with the card font size and keeps its text: '+JSON.stringify({style,width,size,block}));
   }
  }
  if(process.env.MAP_SCREENSHOT){await page.evaluate(()=>__mapFocus.focusSelected());await page.screenshot({path:process.env.MAP_SCREENSHOT.replace(/\.png$/, '-code.png')})}
  if(process.env.MAP_SCREENSHOT){
   await page.evaluate(async id=>{const n=__mapFocus.state.notes.find(n=>n.id===id);n.mapWidth=1000;n.el.style.width='1000px';document.body.classList.remove('dark');await __mapFocus.focusSelected()},id);
   await page.screenshot({path:process.env.MAP_SCREENSHOT});
  }
  assert.deepEqual(errors,[]);console.log('Original Markmap loader, arrow navigation/zoom, header controls, migration and focus checks passed.');
 }finally{await browser.close();await new Promise(resolve=>server.close(resolve))}
})().catch(error=>{console.error(error);process.exitCode=1});
