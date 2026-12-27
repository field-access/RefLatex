/* Layout adapter for the pinned original Markmap 0.18.12 renderer.
   Runs during renderData only; camera movement never invokes it. */
(()=>{
 'use strict';
 function arrange(map,layout){
  const root=map.state.data;if(!root)return;
  if(layout==='tree'){
   const clear=node=>{node.state.mapSide=0;if(!node.payload?.fold)for(const child of node.children||[])clear(child)};clear(root);
   return;
  }
  const nodes=[],children=new Map(),sizes=new Map(),gap=map.options.spacingHorizontal||52,sibling=map.options.spacingVertical||14;
  const measure=node=>{
   nodes.push(node);const list=node.payload?.fold?[]:node.children||[];children.set(node,list);
   const childSizes=list.map(measure),r=node.state.rect;
   const size=layout==='org-chart'?Math.max(r.width,childSizes.reduce((a,b)=>a+b,0)+Math.max(0,list.length-1)*sibling):Math.max(r.height,childSizes.reduce((a,b)=>a+b,0)+Math.max(0,list.length-1)*sibling);
   sizes.set(node,size);return size;
  };
  measure(root);
  if(layout==='two-sided'){
   const sides=[[],[]],heights=[0,0];
   for(const child of children.get(root)){const side=heights[0]<=heights[1]?0:1;sides[side].push(child);heights[side]+=sizes.get(child)+(sides[side].length>1?sibling:0)}
   const r=root.state.rect;r.x=-r.width/2;r.y=-r.height/2;root.state.mapSide=0;
   const place=(node,boundary,center,side)=>{
    const rect=node.state.rect;rect.x=side===1?boundary:boundary-rect.width;rect.y=center-rect.height/2;node.state.mapSide=side;
    const list=children.get(node),height=list.reduce((sum,child)=>sum+sizes.get(child),0)+Math.max(0,list.length-1)*sibling;
    let top=center-height/2;
    for(const child of list){const h=sizes.get(child);place(child,side===1?rect.x+rect.width+gap:rect.x-gap,top+h/2,side);top+=h+sibling}
   };
   sides.forEach((list,index)=>{const side=index===0?1:-1;let top=-heights[index]/2;
    for(const child of list){const h=sizes.get(child);place(child,side===1?r.x+r.width+gap:r.x-gap,top+h/2,side);top+=h+sibling}
   });
  }else{
   const heights=[],tops=[0];
   const depth=(node,level)=>{heights[level]=Math.max(heights[level]||0,node.state.rect.height);for(const child of children.get(node))depth(child,level+1)};
   depth(root,0);for(let i=1;i<heights.length;i++)tops[i]=tops[i-1]+heights[i-1]+gap;
   const place=(node,center,level)=>{
    const rect=node.state.rect;rect.x=center-rect.width/2;rect.y=tops[level];node.state.mapSide=0;
    const list=children.get(node),width=list.reduce((sum,child)=>sum+sizes.get(child),0)+Math.max(0,list.length-1)*sibling;
    let left=center-width/2;for(const child of list){const w=sizes.get(child);place(child,left+w/2,level+1);left+=w+sibling}
   };
   place(root,0,0);
  }
  // The Org chart connectors and rounded foreignObject labels extend beyond
  // the measured node rectangles; reserve enough room for the rightmost edge.
  const boundsPadding=layout==='org-chart'?32:8;
  map.state.rect={x1:Math.min(...nodes.map(n=>n.state.rect.x))-boundsPadding,y1:Math.min(...nodes.map(n=>n.state.rect.y))-boundsPadding,
   x2:Math.max(...nodes.map(n=>n.state.rect.x+n.state.rect.width))+boundsPadding,y2:Math.max(...nodes.map(n=>n.state.rect.y+n.state.rect.height))+boundsPadding};
 }
 // Crisp rounded-elbow connectors: short, tidy, never big circular S-curves.
 function horizontalElbow(x1,y1,x2,y2,radius=8){
  const dx=x2-x1,dy=y2-y1,sx=dx>=0?1:-1,sy=dy>=0?1:-1,r=Math.min(radius,Math.abs(dx)*.4,Math.abs(dy)/2);
  if(Math.abs(dy)<1||r<1)return `M${x1},${y1}H${x2}`;
  const bend=x1+dx*.42;
  return `M${x1},${y1}H${bend-sx*r}Q${bend},${y1} ${bend},${y1+sy*r}V${y2-sy*r}Q${bend},${y2} ${bend+sx*r},${y2}H${x2}`;
 }
 function verticalElbow(x1,y1,x2,y2,radius=8){
  const dx=x2-x1,dy=y2-y1,sx=dx>=0?1:-1,sy=dy>=0?1:-1,middle=(y1+y2)/2,r=Math.min(radius,Math.abs(dy)/2,Math.abs(dx)/2);
  if(Math.abs(dx)<1||r<1)return `M${x1},${y1}V${middle}H${x2}V${y2}`;
  return `M${x1},${y1}V${middle-sy*r}Q${x1},${middle} ${x1+sx*r},${middle}H${x2-sx*r}Q${x2},${middle} ${x2},${middle+sy*r}V${y2}`;
 }
 function connect(map,layout,style){
  const centered=style==='minimal'||style==='cards';
  // Native scrollHeight rounds fractional label heights. Reserve one paint
  // pixel so the Cards inset border fits, without changing branch geometry.
  if(style==='cards')map.g.selectAll('.markmap-node .markmap-foreign').attr('height',node=>node.state.rect.height+1);
  const visible=new Set();
  const visit=node=>{visible.add(node);if(!node.payload?.fold)for(const child of node.children||[])visit(child)};visit(map.state.data);
  map.g.selectAll('path.markmap-link').filter(edge=>!visible.has(edge.source)||!visible.has(edge.target)).interrupt().remove();
  const lineWidth=node=>typeof map.options.lineWidth==='function'?map.options.lineWidth(node):1.5;
  // Cards extend to rect.height + 1, so in centered org-chart layouts place the
  // fold circle clearly below the card (with a small gap) instead of half under it.
  const circleGap=layout==='org-chart'&&centered?12:0;
  map.g.selectAll('path.markmap-link').interrupt().attr('stroke',edge=>map.options.color(edge.target)).attr('stroke-width',edge=>lineWidth(edge.target)).attr('d',edge=>{
   const a=edge.source.state.rect,b=edge.target.state.rect;
   if(layout==='org-chart'){
    const x1=a.x+a.width/2,y1=a.y+a.height+(centered?circleGap:lineWidth(edge.source)/2),x2=b.x+b.width/2,y2=b.y;
    return verticalElbow(x1,y1,x2,y2,6);
   }
   const left=edge.target.state.mapSide===-1,x1=left?a.x:a.x+a.width,x2=left?b.x+b.width:b.x;
   return horizontalElbow(x1,a.y+a.height/2,x2,b.y+b.height/2,8);
  });
  paintCircles(map,layout,centered);
 }
 function paintCircles(map,layout,centered){
  const circleGap=layout==='org-chart'&&centered?12:0;
  const lineWidth=node=>typeof map.options.lineWidth==='function'?map.options.lineWidth(node):1.5;
  // Applied after vendor transitions as well, so the larger opener survives them.
  map.g.selectAll('.markmap-node circle').attr('cx',node=>layout==='org-chart'?node.state.rect.width/2:node.state.mapSide===-1?0:node.state.rect.width)
   .attr('cy',node=>centered&&layout!=='org-chart'?node.state.rect.height/2:node.state.rect.height+(layout==='org-chart'&&centered?circleGap:centered?0:lineWidth(node)/2))
   .attr('r',layout==='org-chart'&&centered?8:6);
 }
 function install(map,settings){
  if(!map._relayout||!map.renderData)return;
  const relayout=map._relayout,render=map.renderData,transition=map.transition;
  let pendingPaint=null,scheduled=Promise.resolve();
  if(transition)map.transition=function(...args){
   const next=transition.apply(this,args);if(pendingPaint)pendingPaint.push(next.end().catch(()=>{}));return next;
  };
  map._relayout=function(...args){const result=relayout.apply(this,args);arrange(this,settings().layout||'tree');return result};
  map.renderData=function(...args){
   // Serialize native label measurement, while allowing newer renders to
   // interrupt older transitions rather than waiting for their animations.
   const drawing=scheduled.then(async()=>{
    const paints=[];pendingPaint=paints;let result;
    try{result=await render.apply(this,args)}finally{pendingPaint=null}
    const config=settings();connect(this,config.layout||'tree',config.style||'classic');return {result,paints};
   });
   scheduled=drawing.then(()=>{},()=>{});
   const operation=drawing.then(async({result,paints})=>{await Promise.all(paints);const config=settings();connect(this,config.layout||'tree',config.style||'classic');return result});
   this.renderReady=operation;return operation;
  };
 }
 window.ConceptMarkmapLayouts={install};
})();
