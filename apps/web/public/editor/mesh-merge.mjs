// Merge only flat rectangles with identical render state and continuous UVs.
// Exact UV equality avoids changing a repeated tile's texture or its orientation.
export function mergeGroundQuads(polys) {
  const rest = [], rects = [];
  const near = (a,b) => Math.abs(a-b)<1e-5;
  for (const p of polys) {
    const v = p.v;
    // vertex colors (interior blocks): only one color for the whole rectangle
    if(v.length!==4 || !v.every(q=>near(q.y,v[0].y)&&q.c===v[0].c)) {rest.push(p);continue;}
    const x0=Math.min(...v.map(q=>q.x)),x1=Math.max(...v.map(q=>q.x)),z0=Math.min(...v.map(q=>q.z)),z1=Math.max(...v.map(q=>q.z));
    if(x1-x0<1e-5||z1-z0<1e-5||!v.every(q=>(near(q.x,x0)||near(q.x,x1))&&(near(q.z,z0)||near(q.z,z1)))){rest.push(p);continue;}
    const a=v.find(q=>near(q.x,x0)&&near(q.z,z0)),b=v.find(q=>near(q.x,x1)&&near(q.z,z0)),c=v.find(q=>near(q.x,x0)&&near(q.z,z1)),d=v.find(q=>near(q.x,x1)&&near(q.z,z1));
    if(!a||!b||!c||!d){rest.push(p);continue;}
    const sx=(b.s-a.s)/(x1-x0),sz=(c.s-a.s)/(z1-z0),tx=(b.t-a.t)/(x1-x0),tz=(c.t-a.t)/(z1-z0);
    if(!near(d.s,a.s+sx*(x1-x0)+sz*(z1-z0))||!near(d.t,a.t+tx*(x1-x0)+tz*(z1-z0))){rest.push(p);continue;}
    const so=a.s-sx*x0-sz*z0,to=a.t-tx*x0-tz*z0;
    const winding=(v[1].x-v[0].x)*(v[2].z-v[1].z)-(v[1].z-v[0].z)*(v[2].x-v[1].x);
    const key=[p.mat,p.n,p.c,Math.sign(winding),v[0].y,sx,sz,tx,tz,so,to].map(n=>n==null?'_':Math.round(n*1e5)/1e5).join(':');
    rects.push({x0,x1,z0,z1,p,key,sx,sz,tx,tz,so,to,winding});
  }
  let work=rects;
  for(const axis of ['x','z']) {
    const groups=new Map();
    for(const r of work){const key=r.key+':'+(axis==='x'?`${r.z0}:${r.z1}`:`${r.x0}:${r.x1}`);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(r);}
    work=[];
    const lo=axis+'0',hi=axis+'1';
    for(const group of groups.values()) {
      group.sort((a,b)=>a[lo]-b[lo]);let last=null;
      for(const r of group) {if(last&&near(last[hi],r[lo]))last[hi]=r[hi];else{last={...r};work.push(last);}}
    }
  }
  return rest.concat(work.map(r=>{
    const points=r.winding<0?[[r.x0,r.z0],[r.x0,r.z1],[r.x1,r.z1],[r.x1,r.z0]]:[[r.x0,r.z0],[r.x1,r.z0],[r.x1,r.z1],[r.x0,r.z1]];
    const c=r.p.v[0].c;
    return {...r.p,v:points.map(([x,z])=>({x,z,y:r.p.v[0].y,s:r.sx*x+r.sz*z+r.so,t:r.tx*x+r.tz*z+r.to,...(c===undefined?{}:{c})}))};
  }));
}
