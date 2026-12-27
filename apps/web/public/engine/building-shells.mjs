import {sbcDraws} from '../editor/nitro.mjs';
import {decodePolys,clipRect} from '../editor/terrain.mjs';

// These source houses were authored for a fixed camera and omit their north
// walls. Close the actual roof section, rather than stretching a box over it.
const REAR = {
  yo_h01:[-30,30,-20],kn_h01:[-30,30,-20],r30_h01:[-30,30,-20],
  nbc_h01:[-28.796875,29.47265625,-20],
  ta_h03:[-32,16,-32],ta_h02:[-20.62109375,20.62109375,-18.93359375],
  ybc_h04:[-35,35,-28],ko_depart:[-39.9921875,39.9921875,-30.640625],
  ta_mansion:[-48,48,-36],pc:[-36,36,-28],en_fs:[-30,32,-21],
  ya_gym:[-46.6328125,46.916015625,-28.15625],
  // Taichung (editor/maps/taichung.mjs): the side walls give each rear plane.
  en_pc:[-36,36,-28],en_sekia:[-52,52,-32],en_h01a:[-30,30,-24],en_h01b:[-30,30,-24],
  wk_h01:[-30,30,-20],hw_h01:[-30,30,-20],ko_cycle:[-36,36,-16],ko_flower:[-26.9296875,26.9296875,-20.70703125],
  ko_h01:[-26.767578125,26.767578125,-16],ko_h02:[-27.68359375,27.68359375,-24.3984375],
  ko_h03:[-36.53125,36.53125,-25.44140625],tn_pharmacy:[-30,30,-17],tn_photo:[-30,30,-17],
  as_restaurant:[-32.1875,31.3125,-24.625],ta_h01:[-32,34.025390625,-19.76171875],
  ta_gift:[-31.498046875,31.498046875,-12.630859375],ta_restaurant:[-31.0234375,31.0234375,-23.64453125],
  ybc_h01:[-27,27,-20],ybc_h03:[-27,27,-20],
  // Hills and Bay uses the taller Goldenrod variant and Cianwood houses too.
  ko_h03x:[-36.53125,36.53125,-25.44140625],tn_h01:[-30,30,-20],
};
const cross=(a,b,c)=>(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
function hull(points) {
  const sorted=[...new Map(points.map(p=>[`${p.x.toFixed(5)},${p.y.toFixed(5)}`,p])).values()].sort((a,b)=>a.x-b.x||a.y-b.y);
  const half=list=>{const out=[];for(const p of list){while(out.length>=2&&cross(out.at(-2),out.at(-1),p)<=1e-7)out.pop();out.push(p);}return out;};
  return [...half(sorted).slice(0,-1),...half(sorted.toReversed()).slice(0,-1)];
}
function roofSection(polys,x0,x1,z) {
  const points=[{x:x0,y:0},{x:x1,y:0}];
  for(const p of polys){
    const v=clipRect(p.v,x0,-10000,x1,10000);if(!v)continue;
    for(let i=0;i<v.length;i++){
      const a=v[i],b=v[(i+1)%v.length];
      if(Math.abs(a.z-z)<1e-6)points.push({x:a.x,y:a.y});
      if((a.z<z&&b.z>z)||(a.z>z&&b.z<z)){const t=(z-a.z)/(b.z-a.z);points.push({x:a.x+(b.x-a.x)*t,y:a.y+(b.y-a.y)*t});}
    }
  }
  return hull(points).map(p=>({...p,z}));
}
export function buildingShells(model) {
  const spec=REAR[model.name];if(!spec)return [];
  const polys=sbcDraws(model).flatMap(d=>decodePolys(model.shapes[d.shp].dl,model.info.posScale).map(p=>({...p,mat:d.mat,node:d.node})))
    .filter(p=>!/(kage|shadow)/i.test(model.materials[p.mat].name));
  const wall=polys.filter(p=>Math.min(...p.v.map(v=>v.y))<10&&Math.max(...p.v.map(v=>v.y))>24&&Math.max(...p.v.map(v=>v.z))-Math.min(...p.v.map(v=>v.z))>16)
    .sort((a,b)=>(Math.max(...b.v.map(v=>v.y))-Math.min(...b.v.map(v=>v.y)))-(Math.max(...a.v.map(v=>v.y))-Math.min(...a.v.map(v=>v.y))))[0]
    // Some side walls are split in height: then use the tallest flat side wall piece.
    ??polys.filter(p=>Math.max(...p.v.map(v=>v.x))-Math.min(...p.v.map(v=>v.x))<0.5&&Math.max(...p.v.map(v=>v.z))-Math.min(...p.v.map(v=>v.z))>16)
      .sort((a,b)=>(Math.max(...b.v.map(v=>v.y))-Math.min(...b.v.map(v=>v.y)))-(Math.max(...a.v.map(v=>v.y))-Math.min(...a.v.map(v=>v.y))))[0];
  if(!wall)throw new Error(`The rear wall material is missing: ${model.name}`);
  const [x0,x1,z]=spec,groups=new Map();
  const wallUV=[wall.v.reduce((s,v)=>s+v.s,0)/wall.v.length,wall.v.reduce((s,v)=>s+v.t,0)/wall.v.length];
  const emit=(points,mat=wall.mat,uv=null)=>{
    if(points.length<3)return;
    if(!groups.has(mat))groups.set(mat,{source:model.materials[mat],node:wall.node,data:{pos:[],uv:[],color:[],normal:[]}});
    const data=groups.get(mat).data,a=points[0],b=points[1],c=points[2];
    const n=[(b.y-a.y)*(c.z-a.z)-(b.z-a.z)*(c.y-a.y),(b.z-a.z)*(c.x-a.x)-(b.x-a.x)*(c.z-a.z),(b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x)];
    const length=Math.hypot(...n)||1;
    for(let k=1;k+1<points.length;k++)for(const i of [0,k,k+1]){const p=points[i];data.pos.push(p.x,p.y,p.z);data.normal.push(...n.map(v=>v/length));data.color.push(255,255,255);data.uv.push(...(uv?.[i]||wallUV));}
  };
  emit(roofSection(polys.filter(p=>p.node===wall.node),x0,x1,z).map(p=>({...p,z:p.z-0.02})).toReversed());
  if(model.name==='ta_h03')emit([{x:16,y:49.3984375,z},{x:16,y:73.3984375,z},{x:30,y:73.3984375,z},{x:30,y:49.3984375,z}]);
  if(model.name==='ta_h02')for(const side of [-1,1])emit([
    {x:side*20.62109375,y:0,z},{x:side*28.53125,y:0,z:-14.640625},
    {x:side*28.53125,y:57.35546875,z:-14.46875},{x:side*20.62109375,y:65.32421875,z},
  ]);
  if(model.name==='pc'||model.name==='en_pc')for(const side of [-1,1])emit([
    {x:side*36,y:0,z},{x:side*40,y:0,z:-24},{x:side*40,y:32,z:-24},{x:side*36,y:32,z},
  ]);
  if(model.name==='ya_gym')for(const [edge,outer] of [[x0,-52.072265625],[x1,52.451171875]])emit([
    {x:edge,y:0,z},{x:outer,y:0,z:-21.025390625},{x:outer,y:33.091796875,z:-21.025390625},{x:edge,y:33.091796875,z},
  ]);
  // Existing window art becomes a shallow rear decal. The wall behind it is
  // continuous, including source doors and window cutouts.
  for(const p of polys){
    if(!/mado/.test(model.materials[p.mat].name)||Math.min(...p.v.map(v=>v.z))<0)continue;
    const v=clipRect(p.v,x0,-10000,x1,10000);if(!v)continue;
    emit(v.map(p=>({...p,z:z-0.05})).toReversed(),p.mat,v.map(p=>[p.s,p.t]).toReversed());
  }
  return [...groups.values()];
}
