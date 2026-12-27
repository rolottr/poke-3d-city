export function sfEditRects(doc){
  const rows=new Map();
  for(const key of Object.keys(doc.sfEditedTiles||{})){
    const [x,z]=key.split(',').map(Number);if(!rows.has(z))rows.set(z,[]);rows.get(z).push(x);
  }
  const rects=[];
  for(const [z,xs]of rows){xs.sort((a,b)=>a-b);let start=xs[0],end=start+1;for(const x of xs.slice(1)){
    if(x===end)end++;else{rects.push([start,z,end,z+1]);start=x;end=x+1;}
  }rects.push([start,z,end,z+1]);}
  return rects;
}
