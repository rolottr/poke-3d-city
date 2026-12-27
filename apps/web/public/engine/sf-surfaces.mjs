import {Group,Mesh,BufferGeometry,Float32BufferAttribute,CanvasTexture,RepeatWrapping,
  SRGBColorSpace,MeshLambertNodeMaterial,DoubleSide} from 'three/webgpu';
import {clipRect,cutRect,modelMesh} from '../editor/terrain.mjs';
import {NARC,parseLand} from '../editor/rom.mjs';
import {TextureBank} from './texture-bank.mjs';
import {terrainDraws} from './terrain-mesh.mjs';
import {MARKET_CROSSINGS} from '../editor/maps/sf-market.mjs';
import {inlandHeight} from '../editor/maps/sf-background.mjs';
import {sfEditRects} from '../editor/sf-edit.mjs';
export const hasSFSurfaces=doc=>doc.districts?.market?.length===2&&Number.isFinite(doc.districts.marketWidth)&&Number.isFinite(doc.districts.marketPavement);

// The native beach keeps its tile-sized collision planes. Remove those floor
// faces from the modern view, where the continuous shoreline supplies them.
// Otherwise a plane crossing the dry/wet boundary protrudes through the sand.
export function sfBeachGround(mesh,doc,index){
  if(!hasSFSurfaces(doc))return mesh;
  const bx=index%doc.width*32,bz=Math.floor(index/doc.width)*32,rows=[];
  for(let z=bz;z<bz+32;z++){
    let start=null;
    for(let x=bx;x<=bx+32;x++){
      const t=doc.tiles[`${x},${z}`],sand=x<bx+32&&!doc.sfEditedTiles?.[`${x},${z}`]&&t?.beachSurface&&(t.coastSurface||z<doc.districts.beach?.back);
      if(sand&&start===null)start=x;
      if(!sand&&start!==null){rows.push([(start-bx)*16-256,(z-bz)*16-256,(x-bx)*16-256,(z-bz+1)*16-256]);start=null;}
    }
  }
  let polys=mesh.polys.filter(p=>!mesh.materials[p.mat].name.startsWith('sf_coast_')||doc.sfEditedTiles?.[`${Math.floor((p.v.reduce((n,v)=>n+v.x,0)/p.v.length+256)/16)+bx},${Math.floor((p.v.reduce((n,v)=>n+v.z,0)/p.v.length+256)/16)+bz}`]);
  for(const rect of rows)polys=polys.flatMap(p=>cutRect(p.v,...rect).map(v=>({...p,v})));
  // Remove the duplicate native road floor under the continuous corridor.
  // Two near-coplanar shadow receivers produced the visible dark seams.
  const [a,b]=doc.districts.market,dx=b[0]-a[0],dz=b[1]-a[1],length=Math.hypot(dx,dz),tx=dx/length,tz=dz/length,nx=-tz,nz=tx;
  const width=doc.districts.marketWidth/2+doc.districts.marketPavement+(doc.districts.marketShoulder||0),ox=bx*16+256,oz=bz*16+256;
  const edits=sfEditRects(doc).filter(r=>r[0]<bx+32&&r[2]>bx&&r[1]<bz+32&&r[3]>bz).map(r=>[r[0]*16-ox,r[1]*16-oz,r[2]*16-ox,r[3]*16-oz]);
  polys=polys.flatMap(p=>{
    if(p.v.some(v=>Math.abs(v.y)>.5))return [p];
    const local=p.v.map(v=>{const x=(v.x+ox)/16-a[0],z=(v.z+oz)/16-a[1];return {...v,x:x*tx+z*tz,z:x*nx+z*nz};});
    const inside=clipRect(local,0,-width,length,width);
    const world=v=>v.map(q=>({...q,x:(a[0]+q.x*tx+q.z*nx)*16-ox,z:(a[1]+q.x*tz+q.z*nz)*16-oz}));
    return [...cutRect(local,0,-width,length,width).map(v=>({...p,v:world(v)})),
      ...edits.map(r=>inside&&clipRect(world(inside),...r)).filter(Boolean).map(v=>({...p,v}))];
  });
  return {...mesh,polys};
}

// Continuous surfaces over the checked, level native floor. Road edges and
// paint follow world geometry, never a row of axis-aligned texture stamps.
export class SFSurfaces {
  constructor(scene,doc,assets,source){
    this.root=new Group();this.root.name='sf-streets-and-beach';scene.add(this.root);
    this.geometries=[];this.materials=[];this.textures=[];this.batches=new Map();this.nativeMaterials=new Set();
    this.edits=sfEditRects(doc);
    const native=kind=>{
      const material=[...assets.materials.values()].find(m=>m.name===kind&&m.userData.texture?.image.width===16);
      if(!material)return sample(861,{asphalt:0,sidewalk:3,grass:6}[kind],0);
      this.nativeMaterials.add(material);return material;
    };
    const sample=(land,sx,sz)=>{
      const mesh=modelMesh(parseLand(source.cat.rom.member(NARC.land,land)).model),x=sx*16-256,z=sz*16-256;
      const polys=mesh.polys.filter(p=>mesh.materials[p.mat].tex&&Math.max(...p.v.map(v=>v.y))-Math.min(...p.v.map(v=>v.y))<.01&&clipRect(p.v,x,z,x+16,z+16));
      polys.sort((a,b)=>b.v[0].y-a.v[0].y);
      const draw=terrainDraws({...mesh,polys:[polys[0]]})[0];
      const material=assets.material(new TextureBank(source.scene.textures.ground),draw.source,`sf-coast-${land}`,0);
      this.nativeMaterials.add(material);return material;
    };
    this.pavement=native('sidewalk');this.asphalt=native('asphalt');this.sand=sample(69,16,8);this.prom=sample(60,10,10);
    this.kerb=this.material(0xc6c1ad);this.yellow=this.material(0xe8c65b);this.white=this.material(0xf0eee1);
    this.wet=this.material(0xbda879);this.foam=this.material(0xcde3d9);this.cliff=this.material(0x8b8577);this.rock=this.material(0x7d7468);this.rockTop=this.material(0x938a7c);this.railMat=this.material(0xe6e3d8);
    this.fencePost=this.material(0x6d7378);
    this.fenceMesh=new MeshLambertNodeMaterial({color:0x9aa3a8,side:DoubleSide,transparent:true,opacity:.5,depthWrite:false});this.materials.push(this.fenceMesh);
    this.bounds=[0,0,doc.width*32,doc.height*32];
    this.market(doc.districts);
    // Double yellow centre lines on the north-south avenues, between junctions.
    for(const a of doc.districts.avenueLines||[])for(let z=0;z<doc.height*32;z++){
      const t=doc.tiles[`${a+3},${z}`],road=q=>q&&q.land===t.land&&[0,1,2].includes(q.sx);
      if(!t||t.sx!==0||t.marketSurface||t.airportZone&&z>=246||road(doc.tiles[`${a-1},${z}`])||road(doc.tiles[`${a+6},${z}`]))continue;
      const y0=t.height-(t.rampZ||0)*8+.22,y1=t.height+(t.rampZ||0)*8+.22;
      for(const o of [-.15,.15])this.polygon([[a+3+o-.035,z,y0],[a+3+o+.035,z,y0],[a+3+o+.035,z+1,y1],[a+3+o-.035,z+1,y1]],this.yellow,.22);
    }
    for(const [a,b] of doc.districts.flatLines||[])for(const o of [-.15,.15])this.strip(a,b,o-.035,o+.035,this.yellow,.22);
    // Centre lines on the wider hill streets: [x0,z0,x1,z1,probe-,probe+].
    // A tile is skipped where a probe beside the street finds a crossing road.
    for(const [x0,z0,x1,z1,pa,pb] of doc.districts.centreLines||[]){
      const ns=x0===x1;
      for(let s=ns?z0:x0;s<(ns?z1:x1);s++){
        const tx=ns?Math.floor(x0):s,tz=ns?s:Math.floor(z0),t=doc.tiles[`${tx},${tz}`];
        if(!t||t.sx!==0||t.land!==doc.settings?.retainingWalls?.land)continue;
        const road=(dx,dz)=>{const q=doc.tiles[`${tx+dx},${tz+dz}`];return q&&q.land===t.land&&[0,1,2].includes(q.sx);};
        if(ns?road(pa,0)||road(pb,0):road(0,pa)||road(0,pb))continue;
        const y=(x,z)=>t.height+(t.rampX||0)*(x-tx-.5)*16+(t.rampZ||0)*(z-tz-.5)*16+.22;
        for(const o of [-.15,.15]){
          if(ns){const x=x0+o;this.polygon([[x-.035,s,y(x,s)],[x+.035,s,y(x,s)],[x+.035,s+1,y(x,s+1)],[x-.035,s+1,y(x,s+1)]],this.yellow,.22);}
          else{const z=z0+o;this.polygon([[s,z-.035,y(s,z)],[s+1,z-.035,y(s+1,z)],[s+1,z+.035,y(s+1,z)],[s,z+.035,y(s,z)]],this.yellow,.22);}
        }
      }
    }if(doc.districts.coast)this.coast(doc.districts.coast);else this.beach(doc.districts.beach);
    this.bounds=null;
    if(doc.backgroundDistrict?.southProfile){
      const bg=doc.backgroundDistrict,grass=native('grass'),h=(x,z)=>inlandHeight(bg,x,z),end=768;
      // A lit, textured hill surface makes the slopes readable even where the
      // native grass material is unlit. Reuse the existing texture.
      this.hillGrass=this.material(0xffffff,grass.userData.texture);this.hillGrass.vertexColors=true;
      this.hillGrass.userData.texture=grass.userData.texture;this.nativeMaterials.add(this.hillGrass);
      // Keep every native boundary vertex. A four-tile sample bridges over
      // sharp height changes and opens a wedge between the hill and the map.
      const xs=[...Array.from({length:257},(_,i)=>i),...Array.from({length:24},(_,i)=>260+i*4),end],zs=[...Array.from({length:25},(_,i)=>256+i*4),end];
      for(let zi=1;zi<zs.length;zi++)for(let xi=1;xi<xs.length;xi++){
        const [x0,x1,z0,z1]=[xs[xi-1],xs[xi],zs[zi-1],zs[zi]];
        this.polygon([[x0,z0,h(x0,z0)],[x1,z0,h(x1,z0)],[x1,z1,h(x1,z1)],[x0,z1,h(x0,z1)]],this.hillGrass,32);
      }
      // The native edge can step at a tile boundary; the distant profile is
      // continuous. Close their vertical difference without changing collision.
      for(let x=0;x<doc.width*32;x++){
        const t=doc.tiles[`${x},255`];if(!t)continue;
        const y=(a)=>t.height+(t.rampX||0)*(a-x-.5)*16+(t.rampZ||0)*8;
        this.polygon([[x,256,y(x)],[x+1,256,y(x+1)],[x+1,256,h(x+1,256)],[x,256,h(x,256)]],this.hillGrass,32);
      }
      // Continue the mainland beyond the camera's pan bounds, with no roads.
      for(let i=1;i<zs.length;i++){const [z0,z1]=[zs[i-1],zs[i]];this.polygon([[0,z0,h(0,z0)],[0,z1,h(0,z1)],[0,z1,-10.5],[0,z0,-10.5]],this.cliff,-10.5);}
      this.polygon([[256,252,0],[end,252,0],[end,256,32],[256,256,32]],grass,32);
      this.polygon([[256,252,0],[end,252,0],[end,252,-10.5],[256,252,-10.5]],this.cliff,-10.5);
      // The flat atlas can see beyond native sea blocks. One lower sea plane
      // keeps their rectangular outer edge out of view at every allowed zoom.
      const seaPlane=(material,y)=>{if(!material)return;this.nativeMaterials.add(material);this.polygon([[-2048,-2048],[2048,-2048],[2048,2048],[-2048,2048]],material,y);};
      const materials=[...assets.materials.values()];
      // Native waves are translucent and need the same blue floor below them.
      seaPlane(materials.find(m=>['blue','sea_un','base_29'].includes(m.name)&&m.userData.texture),-10.65);
      seaPlane(materials.find(m=>['water','sea_on','base_30'].includes(m.name)&&m.userData.texture),-10.55);
    }
    if(doc.airport?.runway)this.airport(doc.airport,native('grass'));
    if(doc.districts.island)this.island(doc.districts.island);
    for(const l of doc.districts.loops||[])this.loop(l,native('grass'));
    for(const line of doc.districts.quayRails||[])this.rail(line);
    // The Old Mint's inset court reads as a glazed roof, not a black hole.
    const mint=doc.buildings.find(b=>b.id==='city-mint');
    if(mint){
      const x=mint.x,z=mint.z,y=(mint.y||0)+68.4,glass=this.material(0x8fa6ad),frame=this.material(0xd8cdb4);
      this.polygon([[x-46/16,z-79/16],[x+46/16,z-79/16],[x+46/16,z-24/16],[x-46/16,z-24/16]],frame,y);
      for(let i=0;i<4;i++){const x0=x-43/16+i*22/16;this.polygon([[x0,z-76/16,y+.3],[x0+19/16,z-76/16,y+.3],[x0+19/16,z-27/16,y+.3],[x0,z-27/16,y+.3]],glass,y+.3);}
    }
    for(const [material,layers]of this.batches)for(const {positions,uv}of layers.values()){
      const g=new BufferGeometry();g.setAttribute('position',new Float32BufferAttribute(positions,3));g.setAttribute('uv',new Float32BufferAttribute(uv,2));
      const colors=new Float32Array(positions.length).fill(1);
      if(material===this.hillGrass)for(let i=0;i<positions.length;i+=3){
        const rise=Math.max(0,Math.min(1,(positions[i+1]-32)/700));
        colors[i]=1-rise*.32;colors[i+1]=1-rise*.18;colors[i+2]=1-rise*.30;
      }
      g.setAttribute('color',new Float32BufferAttribute(colors,3));
      g.computeVertexNormals();
      this.geometries.push(g);const mesh=new Mesh(g,material);mesh.receiveShadow=true;this.root.add(mesh);
    }
    this.batches.clear();
  }
  material(color,map=null){const m=new MeshLambertNodeMaterial({color,map,side:DoubleSide});this.materials.push(m);return m;}
  sandTexture(){
    const canvas=document.createElement('canvas');canvas.width=canvas.height=128;const c=canvas.getContext('2d');
    c.fillStyle='#e8d39e';c.fillRect(0,0,128,128);
    let seed=19;const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return(seed>>>0)/4294967296;};
    for(let i=0;i<900;i++){c.fillStyle=i%2?'#dfc98f':'#eddbad';c.fillRect(rand()*128,rand()*128,1,1);}
    const map=new CanvasTexture(canvas);map.colorSpace=SRGBColorSpace;map.wrapS=map.wrapT=RepeatWrapping;this.textures.push(map);
    return this.material(0xffffff,map);
  }
  polygon(points,material,y){
    let parts=[points.map(p=>({x:p[0],z:p[1],y:p[2]??y,s:0,t:0}))];
    if(this.bounds)parts=parts.map(v=>clipRect(v,...this.bounds)).filter(Boolean);
    for(const rect of this.edits)parts=parts.flatMap(v=>cutRect(v,...rect));
    for(const part of parts)this.emitPolygon(part.map(p=>[p.x,p.z,p.y]),material,y);
  }
  emitPolygon(points,material,y){
    if(points.length<3)return;
    if(!this.batches.has(material))this.batches.set(material,new Map());
    const layers=this.batches.get(material);if(!layers.has(y))layers.set(y,{positions:[],uv:[]});
    const {positions,uv}=layers.get(y);
    for(let i=1;i+1<points.length;i++){
      const triangle=[points[0],points[i],points[i+1]],[a,b,c]=triangle;
      const up=(b[1]-a[1])*(c[0]-a[0])-(b[0]-a[0])*(c[1]-a[1]);
      if(up<0)[triangle[1],triangle[2]]=[triangle[2],triangle[1]];
      const tex=material.userData.texture,scale=this.nativeMaterials.has(material)?[tex.image.width/16,tex.image.height/16]:[4,4];
      for(const p of triangle){positions.push(p[0]*16,p[2]??y,p[1]*16);uv.push(p[0]/scale[0],p[1]/scale[1]);}
    }
  }
  strip(a,b,left,right,material,y){
    const len=Math.hypot(b[0]-a[0],b[1]-a[1]),nx=-(b[1]-a[1])/len,nz=(b[0]-a[0])/len;
    this.polygon([[a[0]+nx*left,a[1]+nz*left],[b[0]+nx*left,b[1]+nz*left],
      [b[0]+nx*right,b[1]+nz*right],[a[0]+nx*right,a[1]+nz*right]],material,y);
  }
  market(d){
    const crossings=d.crossings||MARKET_CROSSINGS,crossingAt=(x,z,m=0)=>crossings.some(r=>x>=r.x0-m&&x<=r.x1+m&&z>=r.z0-m&&z<=r.z1+m);
    // The shoulder covers the stepped edge of the native pavement tiles.
    const [a,b]=d.market,width=d.marketWidth/2,paved=width+d.marketPavement+(d.marketShoulder||0);
    const dx=b[0]-a[0],dz=b[1]-a[1],len=Math.hypot(dx,dz),tx=dx/len,tz=dz/len,nx=-tz,nz=tx;
    const at=s=>[a[0]+tx*s,a[1]+tz*s];
    const shoulder=[[a[0]-nx*paved,a[1]-nz*paved],[b[0]-nx*paved,b[1]-nz*paved],
      [b[0]+nx*paved,b[1]+nz*paved],[a[0]+nx*paved,a[1]+nz*paved]];
    this.polygon(shoulder,this.pavement,.12);
    this.strip(a,b,-width,width,this.asphalt,.18);
    for(const r of crossings){
      const clipped=clipRect(shoulder.map(([x,z])=>({x,z,y:0,s:0,t:0})),r.x0,r.z0,r.x1,r.z1);
      if(clipped)this.polygon(clipped.map(p=>[p.x,p.z]),this.asphalt,.18);
    }
    for(let s=0;s<len;s+=.5){
      const p=at(s),q=at(Math.min(len,s+.5));
      for(const side of [-1,1]){
        const x=p[0]+nx*side*width,z=p[1]+nz*side*width;
        if(!crossingAt(x,z,.2))this.strip(p,q,side*width-.07,side*width+.07,this.kerb,.27);
      }
      if(!crossingAt(p[0],p[1],1)){
        for(const side of [-1,1])this.strip(p,q,side*.15-.035,side*.15+.035,this.yellow,.22);
      }
    }
    // Zebra crossings at the entrances of the joined junctions.
    let previous=false;
    for(let s=0;s<len;s+=.5){
      const p=at(s),inside=crossingAt(p[0],p[1]);
      if(inside!==previous&&s>3){
        const center=at(s+(inside?-1.8:1.8));
        if(!crossingAt(center[0],center[1],.5))for(let n=-2.5;n<=2.5;n+=.75){
          const c=[center[0]+nx*n,center[1]+nz*n];
          this.strip([c[0]-tx*.7,c[1]-tz*.7],[c[0]+tx*.7,c[1]+tz*.7],-.2,.2,this.white,.23);
        }
      }
      previous=inside;
    }
  }
  // Alcatraz: one smooth rock cliff around the island, just outside the
  // stepped tile edges, with a rocky top over them. The ferry
  // landing in the south stays an open quay.
  island(a){
    const N=160,h=z=>z<a.slope[0]?a.top:z<a.slope[1]?a.top*(a.slope[1]-z)/(a.slope[1]-a.slope[0]):0;
    // The irregular outline: the same radius function as sf-hills.mjs.
    const r=t=>1+(a.wobble||[]).reduce((s,[k,n,p])=>s+k*Math.sin(n*t+p),0);
    const at=(t,off)=>[a.cx+(a.rx*r(t)+off)*Math.cos(t),a.cz+(a.rz*r(t)+off)*Math.sin(t)];
    for(let i=0;i<N;i++){
      const t0=i/N*2*Math.PI,t1=(i+1)/N*2*Math.PI,mid=at((t0+t1)/2,0);
      if(mid[1]>a.gap[2]&&mid[0]>a.gap[0]&&mid[0]<a.gap[1])continue;
      // The rim covers the stepped tile corners, up to 1.6 tiles outside the curve.
      const o0=at(t0,1.6),o1=at(t1,1.6),n0=at(t0,-1.2),n1=at(t1,-1.2),y0=h(o0[1])+.25,y1=h(o1[1])+.25;
      this.polygon([[...o0,y0],[...o1,y1],[...o1,-10.5],[...o0,-10.5]],this.rock,-10.5);
      // A rocky cliff top covers the stepped tile corners; the edge walk
      // (paved tiles in sf-hills.mjs) runs just inside it.
      // Split at each change of grade. A single quad across the level-to-slope
      // join dips below the native floor and exposes a pavement triangle.
      const rim=[n0,n1,o1,o0].map(([x,z])=>({x,z,y:0,s:0,t:0}));
      for(const [z0,z1] of [[-Infinity,a.slope[0]],a.slope,[a.slope[1],Infinity]]){
        const part=clipRect(rim,-Infinity,z0,Infinity,z1);
        if(part)this.polygon(part.map(p=>[p.x,p.z,h(p.z)+.25]),this.rockTop,.25);
      }
    }
  }
  // A turning loop: a round planted island with a kerb, and kerbed pavement
  // fillets that round off the loop's two outer corners.
  loop(l,grass){
    const N=20,ring=(cx,cz,r,a0,a1)=>Array.from({length:N+1},(_,i)=>{const a=a0+(a1-a0)*i/N;return [cx+Math.cos(a)*r,cz+Math.sin(a)*r];});
    const disk=ring(l.cx,l.cz,l.r,0,2*Math.PI);
    this.polygon(disk.slice(0,N),grass,.35);
    for(let i=1;i<disk.length;i++)this.strip(disk[i-1],disk[i],-.12,.12,this.kerb,.4);
    for(const [x,z,a0] of [[l.x0,l.z0,Math.PI],[l.x1,l.z0,1.5*Math.PI]]){
      const f=l.fillet,cx=x===l.x0?x+f:x-f,cz=z+f,arc=ring(cx,cz,f,a0,a0+Math.PI/2);
      this.polygon([[x,z],...arc].map(p=>[p[0],p[1]]),this.pavement,.3);
      for(let i=1;i<arc.length;i++)this.strip(arc[i-1],arc[i],-.07,.07,this.kerb,.38);
    }
  }
  // A white quay rail: posts and two rails along the water's edge.
  rail(line){
    for(let i=1;i<line.length;i++){
      const p=line[i-1],q=line[i],len=Math.hypot(q[0]-p[0],q[1]-p[1]);
      for(let s=0;s<=len;s+=1.25){
        const x=p[0]+(q[0]-p[0])*s/len,z=p[1]+(q[1]-p[1])*s/len;
        this.polygon([[x-.07,z,0],[x+.07,z,0],[x+.07,z,10],[x-.07,z,10]],this.railMat,10);
        this.polygon([[x,z-.07,0],[x,z+.07,0],[x,z+.07,10],[x,z-.07,10]],this.railMat,10);
      }
      for(const y of [5,9.2])this.polygon([[...p,y],[...q,y],[...q,y+1],[...p,y+1]],this.railMat,10);
    }
  }
  // SFO runway 28: continuous paint over the native apron and runway floor,
  // continued east on a landfill strip into the bay past the map edge.
  airport(a,grass){
    const r=a.runway,rect=(x0,z0,x1,z1,m,y)=>this.polygon([[x0,z0],[x1,z0],[x1,z1],[x0,z1]],m,y);
    const edge=a.x1||256;
    if(r.x1>edge){
      // The airfield continues on landfill to the raised land in the south.
      const x1=r.x1+3,z0=a.fieldZ0??r.z0-3,z1=a.z1||r.z1+3;
      rect(edge,z0,x1,z1,grass,.02);rect(edge,r.z0,r.x1,r.z1,this.asphalt,.08);
      for(const [p,q] of [[[edge,z0],[x1,z0]],[[x1,z0],[x1,z1]],[[x1,z1],[edge,z1]]])
        this.polygon([[...p,.02],[...q,.02],[...q,-10.5],[...p,-10.5]],this.cliff,-10.5);
    }
    const zc=(r.z0+r.z1)/2,w=this.white;
    rect(r.x0+.3,r.z0+.3,r.x1-.3,r.z0+.45,w,.3);rect(r.x0+.3,r.z1-.45,r.x1-.3,r.z1-.3,w,.3);
    for(let x=r.x0+7;x<r.x1-8;x+=3)rect(x,zc-.08,x+1.8,zc+.08,w,.3);
    for(const [x,d] of [[r.x0+.8,1],[r.x1-.8,-1]]){
      for(let z=r.z0+.8;z<r.z1-.9;z+=.55)if(Math.abs(z+.15-zc)>.4)rect(Math.min(x,x+d*2.4),z,Math.max(x,x+d*2.4),z+.3,w,.3);
      // Aiming point and touchdown bars.
      for(const s of [5,8.5])for(const side of [-1,1])
        rect(Math.min(x+d*s,x+d*(s+2)),zc+side*.9-.16,Math.max(x+d*s,x+d*(s+2)),zc+side*.9+.16,w,.3);
      const ax=x+d*12;rect(Math.min(ax,ax+d*3),zc-1.7,Math.max(ax,ax+d*3),zc-1.15,w,.3);rect(Math.min(ax,ax+d*3),zc+1.15,Math.max(ax,ax+d*3),zc+1.7,w,.3);
    }
    // Landside car park on the raised ground south of the terminal road.
    const park=a.carPark;
    if(park){
      const [x0,z0,x1,z1,y]=park;rect(x0,z0,x1,z1,this.asphalt,y+.15);
      for(const zr of [z0+.4,z1-.4-2.2])for(let x=x0+.5;x<=x1-.5;x+=1.4)rect(x-.04,zr,x+.04,zr+2.2,this.white,y+.25);
      rect(x0+.5,(z0+z1)/2-.04,x1-.5,(z0+z1)/2+.04,this.white,y+.25);
    }
    // Taxiway centre line from the runway to the gate.
    const y=this.yellow,tz=r.z1+1.5;
    rect(r.x0+2,tz-.06,Math.min(edge,r.x1)-3,tz+.06,y,.28);
    for(let x=r.x0+6;x<Math.min(edge,r.x1)-6;x+=12)rect(x-.06,r.z1-.1,x+.06,tz,y,.28);
    if(a.gate)rect(a.gate.x-.06,tz,a.gate.x+.06,a.gate.z-3,y,.28);
    // Perimeter fence: posts, two rails and a light mesh.
    for(const line of [a.fence,a.fence2].filter(Boolean))for(let i=1;i<line.length;i++){
      const p=line[i-1],q=line[i],len=Math.hypot(q[0]-p[0],q[1]-p[1]);
      for(let s=0;s<=len;s+=1.5){
        const x=p[0]+(q[0]-p[0])*s/len,z=p[1]+(q[1]-p[1])*s/len;
        this.polygon([[x-.1,z,0],[x+.1,z,0],[x+.1,z,15],[x-.1,z,15]],this.fencePost,15);
        this.polygon([[x,z-.1,0],[x,z+.1,0],[x,z+.1,15],[x,z-.1,15]],this.fencePost,15);
      }
      for(const h of [6.5,13.5])this.polygon([[...p,h],[...q,h],[...q,h+1.5],[...p,h+1.5]],this.fencePost,15);
      this.polygon([[...p,.5],[...q,.5],[...q,14],[...p,14]],this.fenceMesh,15);
    }
  }
  coast(coast){
    const sections=coast.sections.map(s=>{const dx=s.back[0]-s.shore[0],dz=s.back[1]-s.shore[1],length=Math.hypot(dx,dz),w=Math.min(4,length);return {...s,wet:[s.shore[0]+dx/length*w,s.shore[1]+dz/length*w],end:s.noProm?s.back:[s.back[0]+dx/length*3,s.back[1]+dz/length*3],sea:[s.shore[0]-dx/length*1.6,s.shore[1]-dz/length*1.6]};});
    // A wet-sand apron slopes from the shore line under the water, so the
    // stepped native tile edges at the shore do not show as dark teeth.
    for(let i=1;i<sections.length;i++){
      const a=sections[i-1],b=sections[i];
      this.polygon([[...a.sea,-10.45],[...b.sea,-10.45],[...b.shore,-7.86],[...a.shore,-7.86]],this.wet,-10.45);
    }
    for(let i=1;i<sections.length;i++){
      const a=sections[i-1],b=sections[i];
      this.polygon([[...a.shore,-7.85],[...b.shore,-7.85],[...b.wet,.15],[...a.wet,.15]],this.sand,.15);
      this.polygon([a.wet,b.wet,b.back,a.back],this.sand,.15);
      this.polygon([a.back,b.back,b.end,a.end],this.prom,.15);
      const edge=s=>[s.shore[0]+(s.wet[0]-s.shore[0])*.18,s.shore[1]+(s.wet[1]-s.shore[1])*.18,-6.4];
      this.polygon([[...a.shore,-7.8],[...b.shore,-7.8],edge(b),edge(a)],this.wet,-7.8);
    }
    // Close both ends of the shore down to the sea floor, so no open edge
    // shows a black gap beside the water.
    for(const e of [sections[0],sections.at(-1)]){
      const face=[[...e.shore,-7.85],[...e.wet,.15],[...e.back,.15],[...e.end,.15],[...e.end,-10.5],[...e.shore,-10.5]];
      this.polygon(face,this.wet,-10.5);
    }
  }
  beach(beach){
    if(!beach)return;
    const shore=beach.shoreline;
    for(let i=1;i<shore.length;i++){
      const a=shore[i-1],b=shore[i];
      this.polygon([[a[0],a[1],-7.85],[b[0],b[1],-7.85],[b[0],b[1]+4,.15],[a[0],a[1]+4,.15]],this.sand,.15);
      this.polygon([[a[0],a[1]+4],[b[0],b[1]+4],[b[0],beach.back],[a[0],beach.back]],this.sand,.15);
      this.polygon([[a[0],a[1],-7.82],[b[0],b[1],-7.82],[b[0],b[1]+.9,-6.02],[a[0],a[1]+.9,-6.02]],this.wet,.18);
      // A narrow surf line meets the wet sand without a square cliff edge.
      this.polygon([[a[0],a[1]-.15],[b[0],b[1]-.15],[b[0],b[1]+.13],[a[0],a[1]+.13]],this.foam,-7.8);
    }
    this.polygon([[shore[0][0],beach.back],[shore.at(-1)[0],beach.back],
      [shore.at(-1)[0],beach.back+2],[shore[0][0],beach.back+2]],this.pavement,.15);
    // Close the two beach ends to the sea floor; the sand must not look like
    // a floating sheet when the camera faces the side of the cove.
    for(const end of [shore[0],shore.at(-1)]){
      const edge=[[end[0],end[1],-7.85],[end[0],end[1]+4,.15],[end[0],beach.back+2,.15]];
      // Both windings: the lit side must face the camera from either side.
      for(let i=1;i<edge.length;i++){
        const face=[edge[i-1],edge[i],[edge[i][0],edge[i][1],-10.5],[edge[i-1][0],edge[i-1][1],-10.5]];
        this.polygon(face,this.wet,-10.5);this.polygon([...face].reverse(),this.wet,-10.5);
      }
    }
  }
  dispose(){this.root.removeFromParent();for(const g of this.geometries)g.dispose();for(const m of this.materials)m.dispose();for(const t of this.textures)t.dispose();}
}
