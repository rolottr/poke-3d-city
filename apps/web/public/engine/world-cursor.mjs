import {BufferGeometry, Float32BufferAttribute, Mesh, MeshBasicNodeMaterial, DoubleSide} from 'three/webgpu';
import {uv} from 'three/tsl';
import {compiledSurfaces} from '../editor/compiled-surfaces.mjs';

// The simulation selects the tile. The world renderer draws its marker against
// the same height planes as the visible ground, including slopes and terraces.
export class WorldCursor {
  constructor(scene, source) {
    this.scene=scene;this.source=source;
    const {doc,grounds}=source;
    this.surfaces=compiledSurfaces(grounds,doc.width,doc.height,doc.cells);
    this.geometry=new BufferGeometry();
    this.geometry.setAttribute('position',new Float32BufferAttribute(new Float32Array(18),3));
    this.geometry.setAttribute('uv',new Float32BufferAttribute([0,0,1,0,1,1,0,0,1,1,0,1],2));
    this.material=new MeshBasicNodeMaterial({color:0xffedb0,side:DoubleSide,transparent:true,depthWrite:false});
    const distance=uv().sub(0.5).abs(),edge=distance.x.max(distance.y);
    this.material.opacityNode=edge.smoothstep(0.36,0.46).mul(0.65).add(0.1);
    this.mesh=new Mesh(this.geometry,this.material);this.mesh.visible=false;this.mesh.renderOrder=1;
    scene.add(this.mesh);
  }
  update(snapshot) {
    const [x,z,kind]=snapshot.data.subarray(12,15),{doc,grounds}=this.source;
    const i=Math.floor(z/32)*doc.width+Math.floor(x/32),land=grounds[i];
    this.mesh.visible=kind>0&&kind<4&&x>=0&&z>=0&&x<doc.width*32&&z<doc.height*32&&!!land;
    if(!this.mesh.visible)return;
    if(this.key===`${x},${z},${kind},${snapshot.data[47]}`)return;
    this.key=`${x},${z},${kind},${snapshot.data[47]}`;
    this.material.color.setHex(kind===2?0x9ee6ff:kind===3?0xd3b2ff:0xffedb0);
    const positions=this.geometry.attributes.position;
    const hit=this.surfaces.at(x*16+8,z*16+8,snapshot.data[47]/4096);
    if(!hit){this.mesh.visible=false;return;}
    // Keep all corners on the selected surface. Sampling the highest floor
    // at each edge can stretch the marker up a neighbouring terrace.
    const surface=hit.surface;
    const x0=Math.max(x*16,surface.x0),x1=Math.min((x+1)*16,surface.x1);
    const z0=Math.max(z*16,surface.z0),z1=Math.min((z+1)*16,surface.z1);
    [[0,0],[1,0],[1,1],[0,0],[1,1],[0,1]].forEach(([dx,dz],j)=>{
      const px=dx?x1:x0,pz=dz?z1:z0;
      positions.setXYZ(j,px,this.surfaces.height(surface,px,pz)+0.2,pz);
    });
    positions.needsUpdate=true;this.geometry.computeBoundingSphere();
  }
  dispose(){this.scene.remove(this.mesh);this.geometry.dispose();this.material.dispose();}
}
