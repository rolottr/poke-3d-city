// Complete Victorian street houses inside the existing native house bounds.
// Native placement and collision stay in charge; the modern scene owns the trim.
const COLORS={yo_h01:0xd6b982,kn_h01:0x9ab9be,r30_h01:0xcd927d,tn_h01:0xb0b48c};
const cache=new Map();
export function sfRowHouse(name){
  if(name==='sf_pyramid')return sfPyramid();
  if(!(name in COLORS))return null;
  if(cache.has(name))return cache.get(name);
  const palette=[COLORS[name],0xeee1bd,0x314b57,0x79766e,0x48535b,0x65483b],parts=palette.map(()=>[]);
  const face=(m,a,b,c,d)=>parts[m].push(...a,...b,...c,...a,...c,...d);
  const box=(m,x,y,z,w,h,d)=>{
    const a=x-w/2,b=x+w/2,c=y-h/2,e=y+h/2,f=z-d/2,g=z+d/2;
    face(m,[a,c,g],[b,c,g],[b,e,g],[a,e,g]);face(m,[b,c,f],[a,c,f],[a,e,f],[b,e,f]);
    face(m,[a,c,f],[a,c,g],[a,e,g],[a,e,f]);face(m,[b,c,g],[b,c,f],[b,e,f],[b,e,g]);
    face(m,[a,e,g],[b,e,g],[b,e,f],[a,e,f]);face(m,[a,c,f],[b,c,f],[b,c,g],[a,c,g]);
  };
  box(3,0,2,0,56,4,38);box(0,0,33,0,52,62,35);
  for(const y of [5,25,46,64])box(1,0,y,0,56,1.8,39);
  for(const x of [-25,25])box(1,x,34,18,2,60,1.6);
  // Bay windows, framed sash windows and a recessed front entrance.
  for(const y of [16,36,56]){
    box(0,7,y,18,27,17,7);box(1,7,y-9,19,30,2,10);box(1,7,y+9,19,30,2,10);
    for(const x of [-2,7,16]){
      box(1,x,y,22,7.8,14,1.2);box(2,x,y,22.7,5.5,11,.4);
      box(1,x,y,23,5.5,.7,.3);
    }
    if(y>20){box(1,-16,y,18,10,14,1.4);box(2,-16,y,18.9,7.5,11,.4);box(1,-16,y,19.2,.7,11,.3);}
    for(const x of [-17,0,17]){box(1,x,y,-18,10,14,1.4);box(2,x,y,-18.9,7.5,11,.4);}
    for(const side of [-1,1])for(const z of [-9,8]){
      box(1,side*26.4,y,z,1.2,14,10);box(2,side*27.1,y,z,.3,11,7.5);
      box(1,side*27.3,y,z,.2,.7,7.5);
    }
  }
  box(1,-16,13,18,13,22,2);box(5,-16,12,19.2,9.5,19,.5);box(2,-16,17,19.6,6,7,.4);
  box(1,-11.8,12,19.9,.8,.8,.5);
  // Slate gable, with a painted front pediment and cream barge boards.
  const roof=[[-29,65,-21],[29,65,-21],[0,81,-21],[-29,65,23],[29,65,23],[0,81,23]];
  face(4,roof[0],roof[3],roof[5],roof[2]);face(4,roof[4],roof[1],roof[2],roof[5]);
  parts[0].push(...roof[3],...roof[4],...roof[5],...roof[1],...roof[0],...roof[2]);
  box(1,0,65,23.3,60,2,1);box(2,0,71,23.4,6,5,.5);
  for(let x=-24;x<=24;x+=6)box(1,x,62,20,1.5,4,4);
  box(3,18,76,-10,6,18,7);box(1,18,85,-10,8,2,9);
  const asset={version:1,textures:[],materials:palette.map((rgb,i)=>({name:`sf-house-${i}`,diffuse:[rgb>>16&255,rgb>>8&255,rgb&255].map(c=>c*31/255),light:true,alpha:31})),
    draws:parts.map((pos,material)=>({material,pos,uv:new Array(pos.length/3*2).fill(0)}))};
  cache.set(name,asset);return asset;
}

// The Transamerica Pyramid in its white precast finish: the same silhouette
// as the native model (base, 36 tapered floors, two upper wings and spire),
// with dark window ribbons instead of a dark window texture on every face.
function sfPyramid(){
  if(cache.has('sf_pyramid'))return cache.get('sf_pyramid');
  const palette=[0xeeebe2,0xa9b8c1,0xb9b4a6,0x8c8f8c,0xc44a3c],parts=palette.map(()=>[]);
  const turn=(p,side)=>{let [x,y,z]=p;for(let i=0;i<side;i++)[x,z]=[-z,x];return [x,y,z];};
  const quad=(m,side,...q)=>{const [a,b,c,d]=q.map(p=>turn(p,side));parts[m].push(...a,...b,...c,...a,...c,...d);};
  const box=(m,x0,x1,y0,y1,z0,z1)=>{
    for(let side=0;side<4;side++){
      const pts=[[x0,z1],[x1,z1],[x1,z0],[x0,z0]],[a,b]=[pts[side],pts[(side+1)%4]];
      parts[m].push(a[0],y0,a[1],b[0],y0,b[1],b[0],y1,b[1],a[0],y0,a[1],b[0],y1,b[1],a[0],y1,a[1]);
    }
    parts[m].push(x0,y1,z1,x1,y1,z1,x1,y1,z0,x0,y1,z1,x1,y1,z0,x0,y1,z0);
  };
  box(2,-61,61,0,8,-61,61);
  const half=y=>56-(y-8)/8*.91;
  for(let side=0;side<4;side++){
    quad(0,side,[-56,8,56],[56,8,56],[23.24,296,23.24],[-23.24,296,23.24]);
    for(let floor=1;floor<36;floor++){
      const y0=8+floor*8+2.8,y1=y0+2.4,a=half(y0)-1.2,b=half(y1)-1.2,o=.45;
      quad(1,side,[-a,y0,half(y0)+o],[a,y0,half(y0)+o],[b,y1,half(y1)+o],[-b,y1,half(y1)+o]);
    }
    quad(0,side,[-23.24,296,23.24],[23.24,296,23.24],[0,422,0],[0,422,0]);
    // Open arcade at street level.
    quad(1,side,[-40,0,61.3],[40,0,61.3],[40,6,61.3],[-40,6,61.3]);
  }
  for(const x of [-25,25])box(0,x-5,x+5,190,296,-15,15);
  for(const x of [-25,25])for(let y=200;y<290;y+=12)box(1,x-5.4,x+5.4,y,y+3,-12,12);
  box(4,-1,1,418,424,-1,1);
  const asset={version:1,textures:[],materials:palette.map((rgb,i)=>({name:`sf-pyramid-${i}`,diffuse:[rgb>>16&255,rgb>>8&255,rgb&255].map(c=>c*31/255),light:true,alpha:31})),
    draws:parts.map((pos,material)=>({material,pos,uv:new Array(pos.length/3*2).fill(0)})).filter(d=>d.pos.length)};
  cache.set('sf_pyramid',asset);return asset;
}
