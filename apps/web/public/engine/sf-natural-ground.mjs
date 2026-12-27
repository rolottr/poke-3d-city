// Weld small differences at natural grass corners. Paved terraces retain
// their authored walls; native collision keeps the checked source planes.
export function smoothSFNaturalGround(mesh,doc,index){
  if(!doc.settings.smoothSFGrass)return mesh;
  const ox=index%doc.width*512+256,oz=Math.floor(index/doc.width)*512+256;
  const natural=t=>t?.land===208||t?.land===861&&t.sx===6;
  const sample=(x,z,wx,wz)=>{const t=doc.tiles[`${x},${z}`];return natural(t)?t.height+(t.rampX||0)*(wx-x-.5)*16+(t.rampZ||0)*(wz-z-.5)*16:null;};
  return {...mesh,polys:mesh.polys.map(p=>{
    if(mesh.materials[p.mat].tex!=='sfh_grass'||Math.max(...p.v.map(v=>v.y))-Math.min(...p.v.map(v=>v.y))>16)return p;
    return {...p,v:p.v.map(v=>{
      const x=(v.x+ox)/16,z=(v.z+oz)/16;if(Math.abs(x-Math.round(x))>.001||Math.abs(z-Math.round(z))>.001)return v;
      if([Math.round(x)-1,Math.round(x)].some(a=>[Math.round(z)-1,Math.round(z)].some(b=>doc.sfEditedTiles?.[`${a},${b}`])))return v;
      const values=[];for(const a of [Math.round(x)-1,Math.round(x)])for(const b of [Math.round(z)-1,Math.round(z)]){const h=sample(a,b,x,z);if(h!==null)values.push(h);}
      if(values.length<2||Math.max(...values)-Math.min(...values)>8.1)return v;
      return {...v,y:values.reduce((a,b)=>a+b,0)/values.length};
    })};
  })};
}
