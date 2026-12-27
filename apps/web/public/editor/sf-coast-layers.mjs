import {NARC,parseLand} from './rom.mjs';
import {modelMesh,clipRect,composeTerrain,landPlanes,buildBdhc} from './terrain.mjs';

// Keep the bridge deck and add the low beach beneath it. Both floors remain
// in native collision; this is not a visual-only route through the bridge.
export function applySFCoastLayers(doc,cat,lands){
  if(!doc.coastLayers?.length)return;
  const samples=new Map(),changed=new Map();
  for(const tile of doc.coastLayers){
    const key=tile.kind==='deck'?'deck':'sand';
    if(!samples.has(key)){
      const land=key==='deck'?60:69,sx=key==='deck'?10:16,sz=key==='deck'?10:8;
      const mesh=modelMesh(parseLand(cat.rom.member(NARC.land,land)).model),x0=sx*16-256,z0=sz*16-256;
      const polys=mesh.polys.filter(p=>Math.max(...p.v.map(v=>v.y))-Math.min(...p.v.map(v=>v.y))<.01)
        .map(p=>({...p,v:clipRect(p.v,x0,z0,x0+16,z0+16)})).filter(p=>p.v?.length);
      samples.set(key,{mesh,polys,x0,z0});
    }
    const i=Math.floor(tile.z/32)*doc.width+Math.floor(tile.x/32),land=lands[i];if(!land)continue;
    if(!changed.has(i)){const mesh=modelMesh(land.model);changed.set(i,{land,mesh,polys:[...mesh.polys],materials:[...mesh.materials],planes:[...landPlanes(land)],copied:new Map()});}
    const m=changed.get(i),sample=samples.get(key),x=(tile.x%32)*16-256,z=(tile.z%32)*16-256;
    for(const p of sample.polys){
      const id=`${key}:${p.mat}`;if(!m.copied.has(id))m.copied.set(id,m.materials.push({...sample.mesh.materials[p.mat],name:`sf_coast_${m.materials.length}`})-1);
      m.polys.push({...p,mat:m.copied.get(id),v:p.v.map(v=>({...v,x:v.x-sample.x0+x,y:tile.height+(tile.rx||0)*(v.x-sample.x0-8)+(tile.rz||0)*(v.z-sample.z0-8),z:v.z-sample.z0+z}))});
    }
    m.planes.push({x0:x,z0:z,x1:x+16,z1:z+16,n:[-(tile.rx||0),1,-(tile.rz||0)],d:(tile.rx||0)*(x+8)+(tile.rz||0)*(z+8)-tile.height,permission:0});
  }
  for(const [i,m]of changed)lands[i]={...m.land,model:composeTerrain(m.land.model,m.materials,m.polys,m.mesh.name,m.mesh.posScale),planes:m.planes,bdhc:buildBdhc(m.planes)};
}
