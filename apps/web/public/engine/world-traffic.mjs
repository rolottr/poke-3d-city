import {Group,TorusGeometry,Mesh,BoxGeometry,CylinderGeometry,BufferGeometry,Float32BufferAttribute,MeshLambertNodeMaterial} from 'three/webgpu';

import {makeWaymo,makeCableCar,label} from './sf-vehicles.mjs';

// Vehicle parts are rigid. Keep their colours as vertex data rather than
// submitting a separate draw for every wheel spoke, window and sensor.
function batchVehicle(kit,model){
  const groups=new Map(),parts=[];
  model.updateMatrixWorld(true);
  model.traverse(mesh=>{
    const m=mesh.material;
    if(!mesh.isMesh||!m?.isMeshLambertNodeMaterial||m.map||m.transparent)return;
    const key=!!mesh.receiveShadow;
    if(!groups.has(key))groups.set(key,{position:[],normal:[],color:[]});
    const group=groups.get(key),g=mesh.geometry.index?mesh.geometry.toNonIndexed():mesh.geometry.clone();
    g.applyMatrix4(mesh.matrixWorld);
    group.position.push(...g.attributes.position.array);group.normal.push(...g.attributes.normal.array);
    for(let i=0;i<g.attributes.position.count;i++)group.color.push(m.color.r,m.color.g,m.color.b);
    g.dispose();parts.push(mesh);
  });
  const material=new MeshLambertNodeMaterial({vertexColors:true});
  kit.materials.set(`vehicle-body-${model.name}`,material);
  for(const [receiveShadow,data]of groups){
    const geometry=new BufferGeometry();
    for(const name of ['position','normal','color'])geometry.setAttribute(name,new Float32BufferAttribute(data[name],3));
    geometry.computeBoundingSphere();kit.geometries.add(geometry);
    const mesh=new Mesh(geometry,material);mesh.receiveShadow=receiveShadow;model.add(mesh);
  }
  for(const mesh of parts){mesh.removeFromParent();kit.geometries.delete(mesh.geometry);mesh.geometry.dispose();}
  return model;
}

// Small complete models suit the native city scale. Every moving transform
// comes from the sandbox snapshot; these meshes have no local driving clock.
export class WorldTraffic {
  constructor(scene,doc){
    this.root=new Group();this.root.name='sf-traffic';this.root.visible=false;scene.add(this.root);
    this.terminals=[];this.vehicles=new Map();this.models=new Map();this.materials=new Map();this.geometries=new Set();
    this.tracks=new Group();this.tracks.name='powell-hyde-rails';scene.add(this.tracks);
    for(const route of doc.traffic.routes)if(route.kind==='cable-car'){this.rails(route);this.turntable(route.points[0],'POWELL / MARKET');this.turntable(route.points.at(-1),'HYDE / BEACH');}
    for(const sign of doc.districts?.signs||[])label(this,this.tracks,sign.text,sign.x*16,sign.y,sign.z*16,sign.width,10,{background:'#542e24',color:'#f5dda4'});
    if(doc.airport?.terminal){const t=doc.airport.terminal;label(this,this.tracks,'SFO INTERNATIONAL',t.x*16,22.5,t.z*16+1.35,88,11,{background:'#1e305c',color:'#f8f8f4'});}
  }
  material(color){
    if(!this.materials.has(color))this.materials.set(color,new MeshLambertNodeMaterial({color}));
    return this.materials.get(color);
  }
  box(group,color,x,y,z,w,h,d){
    const geo=new BoxGeometry(w,h,d);this.geometries.add(geo);
    const mesh=new Mesh(geo,this.material(color));mesh.position.set(x,y,z);mesh.receiveShadow=true;group.add(mesh);return mesh;
  }
  cylinder(group,color,x,y,z,r,h,side=false){
    const geo=new CylinderGeometry(r,r,h,10);this.geometries.add(geo);
    const mesh=new Mesh(geo,this.material(color));mesh.position.set(x,y,z);if(side)mesh.rotation.z=Math.PI/2;
    group.add(mesh);return mesh;
  }
  model(kind,make){
    if(!this.models.has(kind))this.models.set(kind,batchVehicle(this,make(this)));
    return this.models.get(kind).clone(true);
  }
  waymo(){return this.model('waymo',makeWaymo);}
  cableCar(){return this.model('cable-car',makeCableCar);}
  rails(route){
    const pos=[];
    for(let i=1;i<route.points.length;i++){
      const a=route.points[i-1],b=route.points[i],len=Math.hypot(b.x-a.x,b.z-a.z)||1;
      const nx=(b.z-a.z)/len,nz=-(b.x-a.x)/len;
      for(const side of [-1,1]){
        const q=(p,d)=>[p.x+nx*d,p.y+.35,p.z+nz*d],lo=side*7-.45,hi=side*7+.45;
        pos.push(...q(a,lo),...q(b,lo),...q(b,hi),...q(a,lo),...q(b,hi),...q(a,hi));
      }
    }
    const geo=new BufferGeometry();geo.setAttribute('position',new Float32BufferAttribute(pos,3));geo.computeVertexNormals();this.geometries.add(geo);
    const mesh=new Mesh(geo,this.material(0x8b969a));mesh.receiveShadow=true;this.tracks.add(mesh);
  }
  turntable(point,name){
    const base=new Group();base.position.set(point.x,point.y+.4,point.z);this.tracks.add(base);
    const deck=new Group();base.add(deck);this.cylinder(deck,0x74513b,0,0,0,27,1.1);
    for(let x=-24;x<=24;x+=4)this.box(deck,0x936d4a,x,.7,0,3.6,.3,2*Math.sqrt(27*27-x*x));
    for(const x of [-7,7])this.box(deck,0x9ba2a3,x,1,0,.9,.4,51);
    const geometry=new TorusGeometry(28,.7,6,40);this.geometries.add(geometry);
    const rim=new Mesh(geometry,this.material(0x343b3c));rim.rotation.x=Math.PI/2;base.add(rim);
    this.box(base,0x3c5147,39,24,0,2,48,2);
    label(this,base,name,39,47,1,72,12,{background:'#254d43',color:'#fff2c9'});
    this.terminals.push({point,deck});
  }
  update(snapshot,visible){
    this.root.visible=visible&&!!snapshot;
    if(!this.root.visible)return;
    const present=new Set();
    for(const v of snapshot.vehicles){
      present.add(v.id);
      if(!this.vehicles.has(v.id)){const model=v.kind==='cable-car'?this.cableCar():this.waymo();model.name=v.id;this.vehicles.set(v.id,model);this.root.add(model);}
      const model=this.vehicles.get(v.id);model.visible=true;model.position.set(v.x,v.y,v.z);model.rotation.set(v.pitch,v.yaw,0,'YXZ');
      if(v.kind==='cable-car')for(const terminal of this.terminals)if(Math.hypot(v.x-terminal.point.x,v.z-terminal.point.z)<2)terminal.deck.rotation.y=v.yaw;
    }
    for(const [id,model]of this.vehicles)if(!present.has(id))model.visible=false;
  }
  dispose(){this.root.removeFromParent();this.tracks.removeFromParent();for(const g of this.geometries)g.dispose();for(const m of this.materials.values())m.dispose();for(const m of this.labels?.values()||[])m.dispose();for(const t of this.textures||[])t.dispose();}
}
