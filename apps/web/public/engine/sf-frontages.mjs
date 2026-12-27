import {Group,Mesh,BufferGeometry,Float32BufferAttribute,MeshLambertNodeMaterial,Color,DoubleSide} from 'three/webgpu';
import {label} from './sf-vehicles.mjs';
import {facadeAtlas,quadUV} from './sf-facade-atlas.mjs';

// A joined commercial frontage: shop windows at pavement level, with quieter
// upper floors. Nearby buildings share geometry; separate city blocks can be
// culled without submitting every street front for a close field view.
export class WorldFrontages {
  constructor(scene,doc,shadows){
    this.root=new Group();this.root.name='market-shop-fronts';scene.add(this.root);
    this.geometries=new Set();this.materials=[];this.textures=new Set();this.labels=new Map();this.colors=new Map();
    this.chunks=new Map();this.pat='plain';
    for(const shop of doc.streetfronts)shop.kind==='house'?this.house(shop):this.shop(shop);
    // Landmark set pieces in the same style (Pier 39 arch, SFO hall and tower, Alcatraz).
    for(const p of doc.districts?.setPieces||[])this[p.kind]?.(p);
    const atlas=facadeAtlas();
    const materials=[false,true].map(transparent=>{
      const m=new MeshLambertNodeMaterial({vertexColors:true,side:DoubleSide,transparent,opacity:transparent?.32:1,depthWrite:!transparent});
      if(!transparent)m.colorNode=atlas.node;
      this.materials.push(m);return m;
    });
    for(const [key,chunk]of this.chunks)for(const [data,transparent]of [[chunk.solid,false],[chunk.glass,true]]){
      if(!data.pos.length)continue;
      const g=new BufferGeometry();g.setAttribute('position',new Float32BufferAttribute(data.pos,3));g.setAttribute('color',new Float32BufferAttribute(data.color,3));
      if(!transparent){g.setAttribute('uv',new Float32BufferAttribute(data.uv,2));g.setAttribute('atlasTile',new Float32BufferAttribute(data.tile,2));}
      g.computeVertexNormals();g.computeBoundingBox();g.computeBoundingSphere();this.geometries.add(g);
      const mesh=new Mesh(g,materials[Number(transparent)]);mesh.name=`sf-frontages:${key}`;mesh.static=true;
      mesh.castShadow=!transparent;mesh.receiveShadow=true;this.root.add(mesh);if(!transparent)shadows.add(mesh,false);
    }
    this.chunks.clear();
  }
  face(s,color,a,b,c,d,glass=false){
    const key=`${Math.floor(s.x/32)},${Math.floor(s.z/32)}`;
    let chunk=this.chunks.get(key);
    if(!chunk)this.chunks.set(key,chunk={solid:{pos:[],color:[],uv:[],tile:[]},glass:{pos:[],color:[]}});
    const data=glass?chunk.glass:chunk.solid;
    if(!this.colors.has(color)){const c=new Color(color);this.colors.set(color,[c.r,c.g,c.b]);}
    const rgb=this.colors.get(color),co=Math.cos(s.angle),si=Math.sin(s.angle);
    for(const p of [a,b,c,a,c,d]){data.pos.push(s.x*16+co*p[0]+si*p[2],p[1]+(s.y||0),s.z*16-si*p[0]+co*p[2]);data.color.push(...rgb);}
    if(!glass){const q=quadUV(this.pat,a,b,d);for(const k of [0,1,2,0,2,3]){data.uv.push(...q.uv[k]);data.tile.push(...q.tile);}}
  }
  box(s,color,x,y,z,w,h,d,bottom=true){
    const a=x-w/2,b=x+w/2,c=y-h/2,e=y+h/2,f=z-d/2,g=z+d/2;
    this.face(s,color,[a,c,g],[b,c,g],[b,e,g],[a,e,g]);this.face(s,color,[b,c,f],[a,c,f],[a,e,f],[b,e,f]);
    this.face(s,color,[a,c,f],[a,c,g],[a,e,g],[a,e,f]);this.face(s,color,[b,c,g],[b,c,f],[b,e,f],[b,e,g]);
    this.face(s,color,[a,e,g],[b,e,g],[b,e,f],[a,e,f]);if(bottom)this.face(s,color,[a,c,f],[b,c,f],[b,c,g],[a,c,g]);
  }
  // A painted San Francisco row house: stone plinth down to the slope (with a
  // garage door and basement windows when it is tall), framed windows with
  // sills, a bay, corner quoins, a stoop and door, a frieze and cornice, and a
  // flat or front-gable roof. About 350 triangles; all houses share the two
  // batched meshes, so they add no draw calls.
  house(s){
    if(s.style==='office')return this.office(s);
    if(s.style==='pier')return this.pierShop(s);
    const w=s.width*16,d=s.depth*16,front=d/2,back=-d/2,floor=22,top=4+s.stories*floor,trim=0xf2ecdc,glass=0x55707c,B=(...a)=>this.box(s,...a,false);
    const shade=c=>new Color(c).multiplyScalar(.82).getHex(),stone=0x9b958a,wood=0x6b5444;
    // A window is one face of the framed-sash tile (white vertex colour), with a sill.
    const P=(pat,f)=>{this.pat=pat;f();this.pat='plain';},white=0xffffff;
    const win=(x,y,z,ww,wh,n=1)=>{P('window',()=>B(white,x,y,z+.3*n,ww+2.4,wh+2.4,.5));B(trim,x,y-wh/2-1.6,z+.6*n,ww+3.4,1.2,1.4);};
    const wall=Math.floor(s.x*7+s.z*3)%4===0?'stucco':'siding';
    P('stone',()=>B(stone,0,(4-s.base)/2,0,w,4+s.base,d));
    B(0xb8b2a6,0,4.4,0,w+.6,1,d+.6);
    if(s.base>14){
      // The tall plinth reads as a garage and basement, not a bare wall.
      const gh=Math.min(14,s.base-3),gy=4-s.base+1+gh/2;
      P('garage',()=>B(white,-w*.18,gy,back-.3,w*.36,gh,.6));B(trim,-w*.18,gy+gh/2+.6,back-.3,w*.4,1.2,.8);
      win(w*.25,gy+2,back-.3,8,6,-1);
      for(const [i,side] of [[0,-1],[1,1]])if(s.open?.[i])P('window',()=>B(white,side*(w/2+.1),gy+2,0,.5,6,d*.3));
    }
    P(wall,()=>B(s.color,0,(4+top)/2,-.5,w-.2,top-4,d-1));
    for(const x of [-w/2+.9,w/2-.9])B(trim,x,(4+top)/2,front-.4,2,top-4,1.2);
    for(let k=1;k<s.stories;k++)B(trim,0,4+k*floor,front-.6,w,1.4,1.2);
    const bx=-w*.2,dx=w*.27;
    if(s.bay){
      P(wall,()=>B(shade(s.color),bx,(4+top-3)/2+1,front+1.5,w*.38,top-7,4));
      for(let k=0;k<s.stories;k++)win(bx,4+k*floor+11,front+3.5,w*.27,12);
    }else for(let k=0;k<s.stories;k++)win(bx,4+k*floor+11,front+.1,w*.3,13);
    for(let k=1;k<s.stories;k++)win(dx,4+k*floor+11,front+.1,w*.22,13);
    // Door with a transom and hood, and a stoop down to the pavement.
    B(trim,dx,13.5,front+.15,9.6,19,.5);P('door',()=>B(white,dx,12.5,front+.45,7,16,.6));
    B(trim,dx,23.6,front+1.6,11,1.2,3.2);B(stone,dx,2.5,front+2.5,9,5,5);B(stone,dx,.8,front+5.4,9,1.6,1.4);
    if(s.open)for(const [i,side] of [[0,-1],[1,1]])if(s.open[i])for(let k=0;k<s.stories;k++)
      P('window',()=>B(white,side*(w/2-.1),4+k*floor+11,-d*.1,.6,12,d*.3));
    // Back windows without sills: the yards behind the rows are rarely in view.
    for(let k=0;k<s.stories;k++)P('window',()=>B(white,0,4+k*floor+11,back-.2,w*.3,12,.6));
    B(shade(s.color),0,top-1.6,front-.2,w,3.2,1.6);
    B(trim,0,top+1.5,.4,w+.8,3,d+.2);
    const roof=s.roofColor??(s.roof==='gable'?0x6b7178:0xb9b2a5);
    if(s.roof==='gable'){
      const r=top+3,p=top+15;
      this.pat=roof===0xa65e46?'tile':'shingle';
      this.face(s,roof,[0,p,front+1],[0,p,back],[-w/2,r,back],[-w/2,r,front+1]);
      this.face(s,roof,[w/2,r,front+1],[w/2,r,back],[0,p,back],[0,p,front+1]);
      this.pat='plain';
      this.face(s,trim,[-w/2,r,front+1.05],[w/2,r,front+1.05],[0,p,front+1.05],[0,p,front+1.05]);
      this.face(s,shade(s.color),[w/2,r,back-.05],[-w/2,r,back-.05],[0,p,back-.05],[0,p,back-.05]);
    }else{P('concrete',()=>B(roof,0,top+3.4,-.5,w-1,.8,d-2));P('brick',()=>B(0x8a6a58,w*.3,top+7,back+5,4,7,4));}
  }
  // A downtown office block in one of three designs. 'stone': a dark stone
  // base with window columns between stone spandrels. 'glass': a glass curtain
  // wall with mullions and floor lines. 'setback': a stone lower tier with a
  // narrower glass upper tier. Each has a cornice and a rooftop plant room.
  office(s){
    const w=s.width*16,d=s.depth*16,front=d/2,back=-d/2,floor=18,top=10+s.stories*floor,B=(...a)=>this.box(s,...a,false);
    const roof=s.roofColor??0xb9b2a5,trim=0xe9e4d6,dark=new Color(s.color).multiplyScalar(.72).getHex();
    // Office glass is the atlas glass tile (white vertex colour); walls are concrete or stone.
    const P=(pat,f)=>{this.pat=pat;f();this.pat='plain';},glass=0xffffff,G=(...a)=>P('officeGlass',()=>B(...a)),C=(...a)=>P('concrete',()=>B(...a));
    const faces=(x0,x1,z0,z1,y0,y1,design)=>{
      const fw=x1-x0,fd=z1-z0,cx=(x0+x1)/2,cz=(z0+z1)/2,h=y1-y0,cols=Math.max(2,Math.round(fw/14));
      if(design==='glass'){
        G(glass,cx,(y0+y1)/2,cz,fw+.4,h,fd+.4);
        for(let i=0;i<=cols;i++){const x=x0+i*fw/cols;for(const z of [z0-.25,z1+.25])B(0xc9d1d4,x,(y0+y1)/2,z,1,h,.5);}
        for(let y=y0+floor;y<y1;y+=floor)for(const z of [z0-.3,z1+.3])B(0xc9d1d4,cx,y,z,fw,1,.5);
        return;
      }
      for(let i=0;i<cols;i++){const x=x0+(i+.5)*fw/cols;for(const z of [z0-.2,z1+.2])G(glass,x,(y0+y1)/2+1,z,fw/cols*.55,h-6,.5);}
      for(let y=y0+floor;y<y1;y+=floor)for(const z of [z0-.35,z1+.35])C(s.color,cx,y-4,z,fw,4,.6);
      if(s.open)for(const [i,side] of [[0,-1],[1,1]])if(s.open[i])G(glass,cx+side*(fw/2+.2),(y0+y1)/2+1,cz,.5,h-6,fd*.6);
    };
    P('stone',()=>B(dark,0,(10-s.base)/2,0,w,10+s.base,d));P('officeGlass',()=>B(0xb8c4c8,0,6,front+.3,w*.45,9,.6));B(trim,0,10.5,0,w+.8,1.2,d+.8);
    if(s.design==='setback'&&s.stories>=6){
      const mid=10+Math.ceil(s.stories*.55)*floor;
      C(s.color,0,(10+mid)/2,0,w-.2,mid-10,d-.2);faces(-w/2,w/2,back,front,10,mid,'stone');
      B(trim,0,mid+1,0,w+1,2,d+1);B(roof,0,mid+2.3,0,w-1,.6,d-1);
      const uw=w*.68,ud=d*.68;
      G(glass,0,(mid+top)/2,0,uw-.2,top-mid,ud-.2);faces(-uw/2,uw/2,-ud/2,ud/2,mid,top,'glass');
      B(trim,0,top+1.5,0,uw+1,3,ud+1);B(roof,0,top+3.3,0,uw-1,.6,ud-1);
      B(0x7c8084,uw*.15,top+7,0,uw*.4,8,ud*.4);
      return;
    }
    const design=s.design==='glass'?'glass':'stone';
    if(design==='stone')C(s.color,0,(10+top)/2,0,w-.2,top-10,d-.2);
    faces(-w/2,w/2,back,front,10,top,design);
    B(design==='glass'?0xd4d8d6:trim,0,top+1.5,0,w+1,3,d+1);B(roof,0,top+3.3,0,w-1,.6,d-1);
    B(0x7c8084,w*.15,top+7,-d*.1,w*.4,9,d*.4);
    if(s.stories>=7)B(0x7d5b45,-w*.25,top+9,d*.15,8,11,8);
  }
  // A Pier 39 shop: weathered wood planks on two floors, a shake roof, a
  // striped awning over a big shop window, a balcony rail and a sign board.
  pierShop(s){
    const w=s.width*16,d=s.depth*16,front=d/2,top=46,P=(pat,f)=>{this.pat=pat;f();this.pat='plain';},B=(...a)=>this.box(s,...a,false),trim=0xf0e6d2;
    P('woodSiding',()=>B(s.color,0,(top+2)/2,0,w-.4,top-2,d-.4));
    B(0x6b5444,0,1,0,w,2,d);
    P('shopWindow',()=>B(0xffffff,-w*.12,11,front+.2,w*.55,16,.6));
    P('door',()=>B(0xffffff,w*.32,12,front+.2,9,18,.6));
    for(let i=0;i<8;i++){const x=-w/2+i*w/8;this.face(s,i%2?trim:0x2f6f8a,[x,24,front],[x+w/8,24,front],[x+w/8,20,front+6],[x,20,front+6]);}
    for(const x of [-w*.28,0,w*.28])P('window',()=>B(0xffffff,x,35,front+.2,9,11,.6));
    B(trim,0,28,front+3,w,1.2,6);B(0x7b5a43,0,32,front+5.6,w,4,.8);
    for(const z of [-d*.25,d*.25])P('window',()=>B(0xffffff,w/2+.2,35,z,.6,11,9));
    B(0x5a4232,0,top+.6,0,w+2,1.6,d+2);
    const r=top+1,p=top+18;this.pat='woodShingle';
    this.face(s,0x8a7058,[-w/2-1,r,front+2],[0,p,front+2],[0,p,-front-2],[-w/2-1,r,-front-2]);
    this.face(s,0x8a7058,[0,p,front+2],[w/2+1,r,front+2],[w/2+1,r,-front-2],[0,p,-front-2]);
    this.pat='plain';
    this.face(s,s.color,[-w/2,r,front+.1],[w/2,r,front+.1],[0,p,front+.1],[0,p,front+.1]);
    this.face(s,s.color,[w/2,r,-front-.1],[-w/2,r,-front-.1],[0,p,-front-.1],[0,p,-front-.1]);
    const sign=new Group();sign.position.set(s.x*16,s.y||0,s.z*16);sign.rotation.y=s.angle;this.root.add(sign);
    label(this,sign,s.name,0,40,front+.5,w-6,8,{background:'#2f5f73',color:'#fff3d6'});
  }
  // The PIER 39 arch: two timber posts with stone feet and a roofed beam.
  arch(s){
    const half=s.span*8,B=(...a)=>this.box(s,...a,false),P=(pat,f)=>{this.pat=pat;f();this.pat='plain';};
    for(const x of [-half,half]){P('stone',()=>B(0x9b958a,x,3,0,8,6,8));P('woodSiding',()=>B(0x8a6446,x,30,0,5,50,5));}
    P('woodSiding',()=>B(0x7b5a43,0,56,0,half*2+10,5,5));
    P('woodShingle',()=>{this.face(s,0x5f4a3a,[-half-8,60,4],[half+8,60,4],[half+8,66,0],[-half-8,66,0]);this.face(s,0x5f4a3a,[half+8,60,-4],[-half-8,60,-4],[-half-8,66,0],[half+8,66,0]);});
  }
  // The SFO terminal hall: a long glass curtain wall on concrete piers, a
  // white roof canopy with an overhang and a row of skylights.
  terminalHall(s){
    const w=s.width*16,d=s.depth*16,h=58,B=(...a)=>this.box(s,...a,false),P=(pat,f)=>{this.pat=pat;f();this.pat='plain';};
    P('concrete',()=>B(0xd5d2c8,0,3,0,w,6,d));
    P('officeGlass',()=>B(0xffffff,0,(6+h)/2,0,w-2,h-6,d-2));
    for(let x=-w/2+2;x<=w/2-2;x+=w/8)B(0xe4e2da,x,(6+h)/2,0,2.4,h-6,d);
    P('concrete',()=>B(0xf2f1ec,0,h+2,0,w+10,4,d+10));
    for(let x=-w/2+12;x<w/2-8;x+=24)P('officeGlass',()=>B(0xffffff,x,h+5,0,14,2,d*.5));
  }
  // A control tower: a concrete shaft, a wide glass cab and a radar mast.
  controlTower(s){
    const B=(...a)=>this.box(s,...a,false),P=(pat,f)=>{this.pat=pat;f();this.pat='plain';};
    P('concrete',()=>B(0xd9d6cc,0,62,0,14,124,14));
    P('stone',()=>B(0xb9b4a8,0,6,0,20,12,20));
    P('concrete',()=>B(0xe9e6dc,0,128,0,26,8,26));
    P('officeGlass',()=>B(0xffffff,0,140,0,24,16,24));
    B(0x4d5359,0,150,0,30,4,30);B(0x8a8f94,0,158,0,2,12,2);B(0xc44a3c,0,165,0,6,2,2);
  }
  // Alcatraz lighthouse: a white tapered tower with a lamp room.
  lighthouse(s){
    const B=(...a)=>this.box(s,...a,false),P=(pat,f)=>{this.pat=pat;f();this.pat='plain';};
    P('stone',()=>B(0xbdb8ac,0,4,0,16,8,16));
    for(let k=0;k<6;k++){const r=10-k*.9;P('stucco',()=>B(0xf2efe6,0,10+k*12,0,r,12,r));}
    B(0x2f3a42,0,84,0,8,4,8);P('officeGlass',()=>B(0xfff2b0,0,90,0,7,8,7));B(0x2f3a42,0,96,0,9,3,9);B(0xc44a3c,0,100,0,4,4,4);
  }
  // Alcatraz water tower: a tank on four steel legs.
  waterTower(s){
    const B=(...a)=>this.box(s,...a,false);
    for(const [x,z] of [[-10,-10],[10,-10],[-10,10],[10,10]])B(0x6d6a63,x,28,z,2.5,56,2.5);
    for(const y of [20,40])B(0x6d6a63,0,y,0,22,1.5,22);
    this.pat='concrete';B(0xcfc9b8,0,66,0,26,20,26);this.pat='plain';
    B(0x8a857a,0,78,0,22,4,22);
  }
  shop(s){
    const w=s.width*16,d=s.depth*16,front=d/2,back=-d/2,trim=0xe8ddc5,accent=s.name==='BAKERY'?0x754635:s.name==='BOOKS'?0x405967:0x355c50;
    this.box(s,0x77786f,0,1,0,w,2,d);
    const wall=[0xa9614f,0xb86f5c].includes(s.color)?'brick':'stucco',P=(pat,f)=>{this.pat=pat;f();this.pat='plain';};
    P(wall,()=>this.box(s,s.color,0,17,back+1,w,34,2));
    for(const x of [-w*.3,w*.3]){
      this.box(s,trim,x,14,back-.2,15,18,1);P('window',()=>this.box(s,0xffffff,x,14,back-.8,12,15,.3));
      this.box(s,trim,x,14,back-1,12,.8,.3);
    }
    this.box(s,accent,0,11,back-.4,11,22,1);this.box(s,0x8da8ae,0,15,back-1,8,12,.3);
    for(const side of [-1,1])for(const z of [-d*.24,d*.24]){
      this.box(s,trim,side*(w/2+.4),16,z,1,18,14);
      this.box(s,0x71909c,side*(w/2+1),16,z,.3,15,11);
    }
    for(const x of [-w/2+1,w/2-1])this.box(s,s.color,x,17,0,2,34,d);
    this.box(s,trim,0,34,0,w+1.2,2,d+1.2);
    this.box(s,s.color,0,30,front,w,8,2);
    // Open display bays, a central door and visible counters inside.
    for(const x of [-w/2+1,-w*.12,w*.12,w/2-1])this.box(s,accent,x,13,front,2,25,2);
    this.box(s,accent,0,3,front,w,5,2);
    this.box(s,accent,0,25.5,front,w,1,2);
    for(const side of [-1,1]){
      const x=side*w*.31,bay=w*.34;
      this.box(s,0x966d42,x,8,front-6,bay,12,5);
      for(let i=0;i<4;i++)this.box(s,[0xbd7650,0xd4b165,0x75937a,0x637f95][i],x-bay*.35+i*bay*.23,16,front-5,3.5,5+(i%2)*3,3);
      this.face(s,0x9dc4cb,[x-bay/2,5,front+.1],[x+bay/2,5,front+.1],[x+bay/2,25,front+.1],[x-bay/2,25,front+.1],true);
    }
    this.box(s,accent,0,12,front,w*.21,23,1);this.box(s,0x8baab1,0,15,front+.7,w*.16,15,.25);
    this.box(s,0xc7af76,w*.065,11,front+1,1,2,.5);
    const top=34+(s.stories-1)*24;
    P(wall,()=>this.box(s,s.color,0,(top+35)/2,0,w,top-35,d));
    for(let floor=0;floor<s.stories-1;floor++){
      const y=47+floor*24;
      for(const x of [-w*.32,0,w*.32])for(const z of [front+.6,back-.6]){
        this.box(s,trim,x,y,z,13,15,1.1);P('window',()=>this.box(s,0xffffff,x,y,z+Math.sign(z)*.7,11,13,.3));
      }
      for(const side of [-1,1])for(const z of [-d*.28,0,d*.28]){
        this.box(s,trim,side*(w/2+.4),y,z,1,15,12);
        P('window',()=>this.box(s,0xffffff,side*(w/2+1),y,z,.3,12,9));
      }
      this.box(s,trim,0,y+10,0,w+1,1.5,d+1);
    }
    this.box(s,s.roof??0x656f70,0,top+1,0,w+2,3,d+2);this.box(s,trim,0,top+3,0,w+3,1,d+3);
    P('concrete',()=>this.box(s,s.roof??0x656f70,0,top+3.6,0,w-1,.6,d-1));
    // A rooftop water tank on the taller lots.
    if(s.stories>=4){this.box(s,0x7d5b45,w*.25,top+9,-d*.2,8,10,8);this.box(s,0x5b4334,w*.25,top+15,-d*.2,9,2,9);}
    else this.box(s,0x85877c,w*.25,top+6,-d*.2,9,6,9);
    for(let i=0;i<8;i++){
      const x=-w/2+i*w/8;
      this.face(s,i%2?trim:accent,[x,26,front],[x+w/8,26,front],[x+w/8,22,front+5],[x,22,front+5]);
    }
    const sign=new Group();sign.position.set(s.x*16,s.y||0,s.z*16);sign.rotation.y=s.angle;this.root.add(sign);
    label(this,sign,s.name,0,30,front+1.3,w-7,8,{background:s.name==='BAKERY'?'#754635':s.name==='BOOKS'?'#405967':'#355c50',color:'#fff0ce'});
  }
  dispose(){this.root.removeFromParent();for(const g of this.geometries)g.dispose();for(const m of this.materials)m.dispose();for(const m of this.labels.values())m.dispose();for(const t of this.textures)t.dispose();}
}
