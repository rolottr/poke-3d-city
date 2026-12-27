import {NARC,parseLand} from './rom.mjs';
import {modelMesh,composeTerrain,landPlanes,buildBdhc,clipRect,cutRect,clipPlate,cutPlate,cardRoot} from './terrain.mjs';

const inside=(x,z,r)=>x>=r.x0&&x<r.x1&&z>=r.z0&&z<r.z1;
const bounds=r=>[r.x0*16,r.z0*16,r.x1*16,r.z1*16];
export function landformOffset(settings,x,z) {
  const f=settings.landforms;
  if(!f||f.decks.some(r=>inside(x,z,r)))return 0;
  const basin=f.basins.find(r=>inside(x,z,r));
  return basin?-basin.depth:0;
}
// A card (a tree, tall grass) goes with the ground at its root: the trunk, not the card's middle, so a tree under the
// bank wall goes down whole, and a tree under a bridge stands on the lower floor (bridge decks keep only props up).
const basinOffset=(settings,x,z)=>{const basin=settings.landforms?.basins.find(r=>inside(x,z,r));return basin?-basin.depth:0;};

// Authored landforms transform geometry and collision together. Native packing
// remains an export step; floating-point scenes retain the resulting planes.
export function applyLandforms(doc,cat,lands) {
  const f=doc.settings.landforms;if(!f)return;
  const wallSource=modelMesh(parseLand(cat.rom.member(NARC.land,f.wall.land)).model);
  const wall=wallSource.materials.find(m=>m.tex===f.wall.texture);
  if(!wall)throw new Error('The landform wall texture is missing.');
  const stairMaterial=wallSource.materials.find(m=>m.tex===f.stairTexture)||wall;
  const floorLand=parseLand(cat.rom.member(NARC.land,f.floor.land)),floorMesh=modelMesh(floorLand.model);
  const fx=f.floor.sx*16-256,fz=f.floor.sz*16-256;
  const floor=floorMesh.polys.filter(p=>Math.max(...p.v.map(v=>v.y))-Math.min(...p.v.map(v=>v.y))<0.01)
    .map(p=>({...p,v:clipRect(p.v,fx,fz,fx+16,fz+16)})).filter(p=>p.v?.length>=3);
  if(!floor.length)throw new Error('The underpass floor source is empty.');
  // f.grass (a source tile, as floor): the lawn that replaces a tree's ground under a bridge
  let grass=null;
  if(f.grass){const g=modelMesh(parseLand(cat.rom.member(NARC.land,f.grass.land)).model),gx=f.grass.sx*16-256,gz=f.grass.sz*16-256;
    grass={mesh:g,polys:g.polys.filter(p=>Math.max(...p.v.map(v=>v.y))-Math.min(...p.v.map(v=>v.y))<0.01).map(p=>({...p,v:clipRect(p.v,gx,gz,gx+16,gz+16)?.map(v=>({...v,x:v.x-gx,z:v.z-gz}))})).filter(p=>p.v?.length>=3)};}
  const models=lands.map((land,i)=>{
    if(!land)return null;
    const ox=i%doc.width*512+256,oz=Math.floor(i/doc.width)*512+256,mesh=modelMesh(land.model);
    return {land,ox,oz,mesh,polys:mesh.polys,planes:landPlanes(land),wall:mesh.materials.push({...wall,name:'bank_wall'})-1,stair:mesh.materials.push({...stairMaterial,name:'bank_stair'})-1,floors:new Map()};
  });
  function add(poly) {
    if(poly.generated){
      const a=poly.v[0];
      for(let i=1;i+1<poly.v.length;i++){
        const b=poly.v[i],c=poly.v[i+1],n=[(b.y-a.y)*(c.z-a.z)-(b.z-a.z)*(c.y-a.y),(b.z-a.z)*(c.x-a.x)-(b.x-a.x)*(c.z-a.z),(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x)],length=Math.hypot(...n);
        if(length>1e-7){const q=n.map(v=>Math.round(v/length*511)&1023);poly={...poly,n:q[0]|q[1]<<10|q[2]<<20};break;}
      }
    }
    const minX=Math.min(...poly.v.map(v=>v.x)),maxX=Math.max(...poly.v.map(v=>v.x));
    const minZ=Math.min(...poly.v.map(v=>v.z)),maxZ=Math.max(...poly.v.map(v=>v.z));
    for(let bz=Math.max(0,Math.floor(minZ/512));bz<=Math.min(doc.height-1,Math.floor(maxZ/512));bz++)for(let bx=Math.max(0,Math.floor(minX/512));bx<=Math.min(doc.width-1,Math.floor(maxX/512));bx++){
      const m=models[bz*doc.width+bx];if(!m)continue;
      const v=clipRect(poly.v,bx*512,bz*512,(bx+1)*512,(bz+1)*512);if(!v||v.length<3)continue;
      let mat=poly.stair?m.stair:m.wall;
      // ground copied from another tile keeps its material (a copy in another block)
      if(poly.from){if(poly.from===m)mat=poly.mat;else{m.copied||=new Map();const key=`${models.indexOf(poly.from)}:${poly.mat}`;if(!m.copied.has(key)){const src=poly.from.mesh.materials[poly.mat],same=m.mesh.materials.findIndex(x=>x.name===src.name);m.copied.set(key,same>=0?same:m.mesh.materials.push({...src})-1);}mat=m.copied.get(key);}}
      if(poly.floor!==undefined){if(!m.floors.has(poly.floor))m.floors.set(poly.floor,m.mesh.materials.push({...floorMesh.materials[poly.floor],name:`underpass_${poly.floor}`})-1);mat=m.floors.get(poly.floor);}
      m.polys.push({...poly,mat,v:v.map(p=>({...p,x:p.x-m.ox,z:p.z-m.oz}))});
    }
  }
  const vertex=(x,y,z,s,t)=>({x,y,z,s,t});
  function quad(a,b,c,d,stair=false) {add({generated:true,stair,n:null,c:0x7fff,v:[a,b,c,d].map(([x,y,z],i)=>vertex(x,y,z,i===1||i===2?16:0,i>1?16:0))});}
  // span: the texels the face's height covers (default its height: one texel per unit)
  function vertical(x0,z0,x1,z1,top,bottom,stair=false,span=top-bottom){
    const length=Math.hypot(x1-x0,z1-z0);
    add({generated:true,stair,n:null,c:0x7fff,v:[vertex(x0,top,z0,0,0),vertex(x1,top,z1,length,0),vertex(x1,bottom,z1,length,span),vertex(x0,bottom,z0,0,span)]});
  }
  // A bank wall one level (16 units) at a time. A cliff texture (wall01_d) has a strip of grass at the foot of each
  // 16-row band: every level but the lowest shows only the band's rock rows (f.wall.rock, 14 by default), so no green
  // line runs across the wall; the lowest keeps its grassy foot on the park's lawn.
  function bankWall(ax,az,bx,bz,depth){
    const rock=f.wall.rock??14;
    for(let top=0;top>-depth;top-=16){const bottom=Math.max(-depth,top-16),last=bottom<=-depth;vertical(ax,az,bx,bz,top,bottom,false,last?top-bottom:Math.min(rock,top-bottom));}
  }
  function plane(r,h,gx=0,gz=0,permission) {
    const [x0,z0,x1,z1]=bounds(r);
    for(const m of models){if(!m)continue;const q=clipPlate({x0:x0-m.ox,z0:z0-m.oz,x1:x1-m.ox,z1:z1-m.oz,n:[-gx,1,-gz],d:-h-gx*m.ox-gz*m.oz,permission},-256,-256,256,256);if(q)m.planes.push(q);}
  }
  function remove(r) {
    for(const m of models){if(!m)continue;const [x0,z0,x1,z1]=bounds(r),r0=[x0-m.ox,z0-m.oz,x1-m.ox,z1-m.oz];
      m.polys=m.polys.flatMap(p=>{if(p.card){const x=p.v.reduce((s,v)=>s+v.x,0)/p.v.length+m.ox,z=p.v.reduce((s,v)=>s+v.z,0)/p.v.length+m.oz;return inside(x/16,z/16,r)?[]:[p];}return cutRect(p.v,...r0).map(v=>({...p,v}));});
      m.planes=m.planes.flatMap(p=>cutPlate(p,...r0));
    }
  }
  for(const basin of f.basins){
    for(const m of models){if(!m)continue;const local=r=>{const [x0,z0,x1,z1]=bounds(r);return [x0-m.ox,z0-m.oz,x1-m.ox,z1-m.oz];},r=local(basin);
      m.polys=m.polys.flatMap(p=>{
        if(p.card){const tex=m.mesh.materials[p.mat]?.tex||'',[x,z]=cardRoot(p.v,/tree/i.test(tex),p.treePeriod);
          // nothing grows under a bridge: its trunk would stand under the deck and its crown go through it
          if(f.decks.some(d=>inside((x+m.ox)/16,(z+m.oz)/16,d)))return [];
          return [{...p,v:p.v.map(v=>({...v,y:v.y+basinOffset(doc.settings,(x+m.ox)/16,(z+m.oz)/16)}))}];}
        const centre=clipRect(p.v,...r),out=cutRect(p.v,...r).map(v=>({...p,v}));if(!centre)return out;
        let lower=[centre];for(const deck of f.decks){const next=[];for(const q of lower){const v=clipRect(q,...local(deck));if(v)out.push({...p,v});next.push(...cutRect(q,...local(deck)));}lower=next;}
        return [...out,...lower.map(v=>({...p,v:v.map(q=>({...q,y:q.y-basin.depth}))}))];
      });
      m.planes=m.planes.flatMap(p=>{const centre=clipPlate(p,...r),out=cutPlate(p,...r);if(!centre)return out;let lower=[centre];for(const deck of f.decks){const next=[];for(const q of lower){const keep=clipPlate(q,...local(deck));if(keep)out.push(keep);next.push(...cutPlate(q,...local(deck)));}lower=next;}return [...out,...lower.map(p=>({...p,d:p.d+p.n[1]*basin.depth}))];});
    }
    // Walls follow the street rim. Stair mouths cut openings in that rim.
    const [x0,z0,x1,z1]=bounds(basin);
    for(const [ax,az,bx,bz]of[[x0,z0,x1,z0],[x1,z0,x1,z1],[x1,z1,x0,z1],[x0,z1,x0,z0]]){
      const count=Math.round(Math.hypot(bx-ax,bz-az)/16);
      for(let k=0;k<count;k++){const a=[ax+(bx-ax)*k/count,az+(bz-az)*k/count],b=[ax+(bx-ax)*(k+1)/count,az+(bz-az)*(k+1)/count],cx=(a[0]+b[0])/32,cz=(a[1]+b[1])/32;
        if(f.stairs.some(s=>cx>=s.x0&&cx<=s.x1&&cz>=s.z0&&cz<=s.z1))continue;
        bankWall(...a,...b,basin.depth);
      }
    }
  }
  // The lower ground of a tile (no cards, nothing generated), in map coordinates, read before the decks add any.
  const groundOf=(tx,tz)=>{
    const bx=Math.floor(tx/32),bz=Math.floor(tz/32),m=bx>=0&&bz>=0&&bx<doc.width&&bz<doc.height?models[bz*doc.width+bx]:null;if(!m)return [];
    const r=[tx*16-m.ox,tz*16-m.oz,tx*16+16-m.ox,tz*16+16-m.oz];
    const polys=m.polys.filter(p=>!p.card&&!p.generated).map(p=>({p,v:clipRect(p.v,...r)})).filter(q=>q.v?.length>=3);
    // a tree's ground (its shadow) becomes plain lawn under a bridge, at the tile's lowest ground
    if(grass&&polys.some(({p})=>/tree/i.test(m.mesh.materials[p.mat]?.tex||''))){
      const y=Math.min(...polys.flatMap(({v})=>v.map(q=>q.y)));
      return grass.polys.map(p=>({...p,from:grass,v:p.v.map(q=>({...q,x:q.x+tx*16,y:y,z:q.z+tz*16}))}));
    }
    return polys.map(({p,v})=>({...p,from:m,v:v.map(q=>({...q,x:q.x+m.ox,z:q.z+m.oz}))}));
  };
  const under=f.decks.map(deck=>{const rows=new Map();for(let z=deck.z0;z<deck.z1;z++)rows.set(z,[groundOf(deck.x0-1,z),groundOf(deck.x1,z)]);return rows;});
  f.decks.forEach((deck,d)=>{
    const [x0,z0,x1,z1]=bounds(deck),bottom=-deck.depth;
    for(let z=deck.z0;z<deck.z1;z++)for(let x=deck.x0;x<deck.x1;x++){
      // under the bridge the park goes on: each tile copies the lower ground beside the bridge in its row, so paths
      // and gardens continue. deck.under: 'east' or 'west' copies that side for the whole width; else the west half
      // copies the tile west of the bridge and the east half the tile east of it
      const west=deck.under==='west'||(deck.under!=='east'&&x<(deck.x0+deck.x1)/2),src=under[d].get(z)[west?0:1],dx=(x-(west?deck.x0-1:deck.x1))*16;
      if(src.length)for(const p of src)add({...p,v:p.v.map(v=>({...v,x:v.x+dx}))});
      else for(const p of floor){const y=p.v[0].y;add({...p,floor:p.mat,v:p.v.map(v=>({...v,x:v.x-fx+x*16,y:v.y-y+bottom,z:v.z-fz+z*16}))});}
      const pier=(x===deck.x0||x===deck.x1-1)&&(deck.pierRows||[]).includes(z);
      plane({x0:x,z0:z,x1:x+1,z1:z+1},bottom,0,0,pier?0x8000:0);
      if(pier){const px=x*16+(x===deck.x0?0:8),pz=z*16+4;
        vertical(px,pz,px+8,pz,-3,bottom);vertical(px+8,pz,px+8,pz+8,-3,bottom);vertical(px+8,pz+8,px,pz+8,-3,bottom);vertical(px,pz+8,px,pz,-3,bottom);
      }
    }
    quad([x0,-3,z0],[x0,-3,z1],[x1,-3,z1],[x1,-3,z0]);
    vertical(x0,z0,x0,z1,0,-3);vertical(x1,z1,x1,z0,0,-3);
  });
  for(const stair of f.stairs){
    const upper={...stair},lower={...stair};
    if(stair.up==='north'){upper.z1=stair.z0;upper.z0--;lower.z0=stair.z1;lower.z1++;}
    if(stair.up==='south'){upper.z0=stair.z1;upper.z1++;lower.z1=stair.z0;lower.z0--;}
    if(stair.up==='west'){upper.x1=stair.x0;upper.x0--;lower.x0=stair.x1;lower.x1++;}
    if(stair.up==='east'){upper.x0=stair.x1;upper.x1++;lower.x1=stair.x0;lower.x0--;}
    for(const [landing,height] of [[upper,0],[lower,-stair.depth]]){
      remove(landing);plane(landing,height,0,0,0);
      for(let z=landing.z0;z<landing.z1;z++)for(let x=landing.x0;x<landing.x1;x++)for(const p of floor){const y=p.v[0].y;add({...p,floor:p.mat,v:p.v.map(v=>({...v,x:v.x-fx+x*16,y:v.y-y+height,z:v.z-fz+z*16}))});}
    }
    remove(stair);
    const [x0,z0,x1,z1]=bounds(stair),alongX=stair.up==='west'||stair.up==='east',positive=stair.up==='west'||stair.up==='north';
    const length=alongX?x1-x0:z1-z0,grade=(positive?-1:1)*stair.depth/length;
    const h=positive?-grade*(alongX?x0:z0):-stair.depth-grade*(alongX?x0:z0);
    plane(stair,h,alongX?grade:0,alongX?0:grade,0);
    const steps=length/4;
    for(let k=0;k<steps;k++){
      const a=k*4,b=(k+1)*4,y=positive?-stair.depth*k/steps:-stair.depth*(steps-k-1)/steps;
      if(alongX){quad([x0+a,y,z0],[x0+b,y,z0],[x0+b,y,z1],[x0+a,y,z1],true);vertical(x0+(positive?b:a),z0,x0+(positive?b:a),z1,y,y-stair.depth/steps,true);}
      else{quad([x0,y,z0+a],[x1,y,z0+a],[x1,y,z0+b],[x0,y,z0+b],true);vertical(x0,z0+(positive?b:a),x1,z0+(positive?b:a),y,y-stair.depth/steps,true);}
      const topA=h+grade*(alongX?x0+a:z0+a),topB=h+grade*(alongX?x0+b:z0+b);
      for(const side of alongX?[z0,z1]:[x0,x1]){const a0=alongX?[x0+a,topA,side]:[side,topA,z0+a],b0=alongX?[x0+b,topB,side]:[side,topB,z0+b];quad(a0,b0,[b0[0],-stair.depth,b0[2]],[a0[0],-stair.depth,a0[2]]);}
    }
  }
  models.forEach((m,i)=>{if(!m)return;lands[i]={...m.land,model:composeTerrain(m.land.model,m.mesh.materials,m.polys,m.mesh.name,m.mesh.posScale),planes:m.planes,...(!m.land.planes?{bdhc:buildBdhc(m.planes)}:{})};});
}
