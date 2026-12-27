import {Group,Mesh,BufferGeometry,Float32BufferAttribute,PlaneGeometry,CanvasTexture,
  MeshBasicNodeMaterial,DoubleSide,SRGBColorSpace} from 'three/webgpu';

// Sections define a shaped body instead of stacked cuboids. +Z is the nose.
function body(kit,group,color,sections){
  const rings=sections.map(([z,w,bottom,top])=>[
    [-w*.82,bottom,z],[-w,bottom+1.8,z],[-w,top-2,z],[-w*.8,top,z],
    [w*.8,top,z],[w,top-2,z],[w,bottom+1.8,z],[w*.82,bottom,z],
  ]),pos=[];
  const triangle=(a,b,c)=>pos.push(...a,...b,...c);
  for(let i=1;i<rings.length;i++)for(let j=0;j<8;j++){
    const k=(j+1)%8;triangle(rings[i-1][j],rings[i][j],rings[i][k]);triangle(rings[i-1][j],rings[i][k],rings[i-1][k]);
  }
  for(const [ring,reverse]of [[rings[0],false],[rings.at(-1),true]])for(let j=1;j<7;j++)
    if(reverse)triangle(ring[0],ring[j+1],ring[j]);else triangle(ring[0],ring[j],ring[j+1]);
  const geo=new BufferGeometry();geo.setAttribute('position',new Float32BufferAttribute(pos,3));geo.computeVertexNormals();
  kit.geometries.add(geo);const mesh=new Mesh(geo,kit.material(color));mesh.receiveShadow=true;group.add(mesh);return mesh;
}

function shadow(kit,group,width,length){
  kit.labels??=new Map();
  if(!kit.labels.has('contact-shadow')){
    const c=document.createElement('canvas');c.width=c.height=128;const g=c.getContext('2d');
    const gradient=g.createRadialGradient(64,64,20,64,64,64);gradient.addColorStop(0,'rgba(0,0,0,.35)');gradient.addColorStop(1,'rgba(0,0,0,0)');
    g.fillStyle=gradient;g.fillRect(0,0,128,128);
    const map=new CanvasTexture(c);kit.textures??=new Set();kit.textures.add(map);
    kit.labels.set('contact-shadow',new MeshBasicNodeMaterial({map,transparent:true,depthWrite:false}));
  }
  const geo=new PlaneGeometry(width,length);kit.geometries.add(geo);const mesh=new Mesh(geo,kit.labels.get('contact-shadow'));
  mesh.rotation.x=-Math.PI/2;mesh.position.y=.25;group.add(mesh);
}

export function label(kit,group,text,x,y,z,w,h,{background='#183e36',color='#f8e5af',yaw=0,waymo=false}={}){
  kit.labels??=new Map();const key=JSON.stringify([text,background,color,waymo]);
  if(!kit.labels.has(key)){
    const canvas=document.createElement('canvas');canvas.width=text.length===1?128:512;canvas.height=128;const c=canvas.getContext('2d');
    c.fillStyle=background;c.fillRect(0,0,canvas.width,128);c.fillStyle=color;
    if(waymo){
      const gradient=c.createLinearGradient(16,0,145,0);gradient.addColorStop(0,'#00bf91');gradient.addColorStop(.5,'#57d6be');gradient.addColorStop(1,'#1684dd');
      c.strokeStyle=gradient;c.lineWidth=22;c.lineJoin=c.lineCap='round';c.beginPath();
      c.moveTo(23,30);c.lineTo(52,100);c.lineTo(83,31);c.lineTo(114,100);c.lineTo(143,30);c.stroke();
      c.font='bold 76px sans-serif';c.textAlign='left';c.textBaseline='middle';c.fillText('waymo',178,70);
    }else{
      c.font=`bold ${text.length===1?105:62}px sans-serif`;c.textAlign='center';c.textBaseline='middle';c.fillText(text,canvas.width/2,68,canvas.width-16);
    }
    const texture=new CanvasTexture(canvas);texture.colorSpace=SRGBColorSpace;kit.textures??=new Set();kit.textures.add(texture);
    const material=new MeshBasicNodeMaterial({map:texture,side:DoubleSide,toneMapped:false});kit.labels.set(key,material);
  }
  const geo=new PlaneGeometry(w,h);kit.geometries.add(geo);const mesh=new Mesh(geo,kit.labels.get(key));
  mesh.position.set(x,y,z);mesh.rotation.y=yaw;group.add(mesh);return mesh;
}

export function makeWaymo(kit){
  const g=new Group();g.name='waymo-jaguar-i-pace';
  shadow(kit,g,34,60);
  const white=0xf5f4ef,black=0x111b21,glass=0x253a49;
  body(kit,g,0x263039,[[-25,8,5,9],[-20,11,5,10],[17,11,5,10],[25,8,6,9]]);
  body(kit,g,white,[[-25,8.6,7,14],[-21,10.7,7,16],[-14,11.8,7,17],
    [-2,11.8,7,17],[12,11.3,7,16.2],[22,10.6,7,14],[25,9,8,12]]);
  // The I-PACE's raked windscreen and sloping rear hatch.
  body(kit,g,glass,[[-20,8.5,15,17],[-11,9.5,15,24],[4,9.7,15,24],[13,9,15,17]]);
  body(kit,g,white,[[-12,9.5,23.5,25],[-7,9.7,24,25.5],[3,9.5,23.8,25],[5,9.2,22.8,24]]);
  for(const side of [-1,1]){
    for(const z of [-15.5,15]){
      kit.cylinder(g,0x13191d,side*11.8,6,z,5.7,3.1,true);
      kit.cylinder(g,0x3b454b,side*13.45,6,z,4.2,.35,true);
      kit.cylinder(g,0x929a9e,side*13.7,6,z,1.2,.35,true);
      for(let i=0;i<10;i++){const spoke=kit.box(g,0x737d82,side*13.7,6,z,.2,.65,7.4);spoke.rotation.x=i*Math.PI/5;}
    }
    const middle=kit.box(g,white,side*8.5,20.3,-4,.8,8,1.2);middle.rotation.z=side*.2;
    const front=kit.box(g,white,side*8.2,20.2,8.5,.8,9,1.1);front.rotation.set(-.7,0,side*.2);
    const rear=kit.box(g,white,side*8.1,20,-15.5,.8,9,1.3);rear.rotation.set(.8,0,side*.2);
    kit.box(g,0x252e33,side*11.8,7,-1,.5,2,28);
    for(const z of [-8,5])kit.box(g,0x697278,side*11.9,15,z,.3,.6,2.7);
    kit.box(g,white,side*13.7,17,10,3.3,2.3,3.5);
    // White housings with black sensor faces at all four corners.
    body(kit,g,white,[[13,2,0,4],[17,2.5,0,5]]).position.set(side*11.9,16,0);
    kit.box(g,black,side*13.8,18.5,15,.7,3.5,4);
    kit.box(g,black,side*11.9,18.5,17.1,3.3,3,.5);
    kit.box(g,white,side*11,13.5,-21,3,3.5,4);
    kit.box(g,black,side*12.6,13.5,-21,.4,2.5,3);
    kit.box(g,black,side*7.3,12.8,24.3,5.5,1.8,.6);
    kit.box(g,0xe5f4ff,side*7.3,13.3,24.7,4.7,.45,.3);
    kit.box(g,0xb82931,side*7.5,13.4,-24.5,5.5,1,.6);
    label(kit,g,'waymo',side*11.95,12,-2,13,3.2,{waymo:true,background:'#f5f4ef',color:'#263e48',yaw:side*Math.PI/2});
  }
  kit.box(g,black,0,10.2,25.1,11.5,4.4,.7);
  kit.cylinder(g,black,0,11.5,26,1.4,3.8);
  // Low, wide roof sensor bar, four camera faces and the central lidar dome.
  body(kit,g,white,[[-8,9.8,25.3,26.7],[6,10.2,25.3,27],[8,9.2,25.3,26.7]]);
  for(const x of [-7,-2.5,2.5,7])kit.box(g,black,x,26.3,8.2,2.8,1.7,.5);
  kit.cylinder(g,0xdbe1e0,0,27.5,-1,5.6,1.6);
  kit.cylinder(g,black,0,29,-1,4.8,2.5);
  kit.cylinder(g,0x17769f,0,30.4,-1,4.8,.3);
  kit.cylinder(g,black,0,32.1,-1,3.8,3.3);
  kit.cylinder(g,white,0,33.9,-1,3.85,.4);
  label(kit,g,'W',0,32.1,2.9,4.6,2.7,{background:'#15272e',color:'#4fdec4'});
  return g;
}

export function makeCableCar(kit){
  const g=new Group();g.name='powell-hyde-single-ended';
  shadow(kit,g,34,64);
  kit.box(g,0x282a29,0,5,0,22,5,50);kit.box(g,0x833c27,0,10,0,25,5,55);
  // Enclosed rear saloon and the open front bench section of a Powell car.
  kit.box(g,0xecd5a1,0,18,-10,24,12,26);kit.box(g,0x355861,0,28,-10,22,10,25);
  for(const side of [-1,1]){
    for(const z of [-22,-16,-10,-4,3,14,25])kit.box(g,0xe4c58b,side*11.8,26,z,1.7,21,1.7);
    kit.box(g,0x542d21,side*12,17,14,1.2,1.4,24);
    for(const z of [-15,15])kit.cylinder(g,0x242624,side*11,5,z,4.5,2.5,true);
    label(kit,g,'SAN FRANCISCO',side*12.2,17,-11,23,3.6,{background:'#873f28',color:'#f5d88f',yaw:side*Math.PI/2});
  }
  for(const z of [7,17]){kit.box(g,0x865337,0,16,z,19,2,5);kit.box(g,0xa6784a,0,20,z-2,19,7,1.2);}
  body(kit,g,0x533225,[[-30,13.7,36,38],[-24,15,36,39],[24,15,36,39],[30,13.7,36,38]]);
  kit.box(g,0x29443c,0,40,0,11,3,30);kit.box(g,0xd5b277,0,42,0,13,1,33);
  kit.box(g,0x29443c,0,31,27,22,6,1.4);
  kit.box(g,0x29443c,0,18,27,22,8,1.4);
  label(kit,g,'POWELL & HYDE',0,31,28,21,4,{background:'#24433a',color:'#f5dfa5'});
  label(kit,g,'8',0,18,28,4,5,{background:'#24433a',color:'#f5dfa5'});
  kit.box(g,0xc5a660,0,13,28,24,1,1);
  kit.cylinder(g,0x334c62,-5,21,23,2.7,8);kit.cylinder(g,0xc19a73,-5,27.5,23,2.3,4);
  kit.cylinder(g,0x26384b,-5,30,23,2.8,1.2);kit.box(g,0x282e2d,-2,25,25,7,1,1);
  kit.cylinder(g,0xbda66a,0,35,19,1.3,2);
  return g;
}
