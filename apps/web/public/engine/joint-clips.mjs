import {Matrix4, Quaternion, Vector3} from 'three/webgpu';
import {SceneryTransform} from './scenery-transform.mjs';
import {readDict} from '../editor/nitro.mjs';

const matrixFromRotation = r => new Matrix4().fromArray([r[0],r[1],r[2],0,r[3],r[4],r[5],0,r[6],r[7],r[8],0,0,0,0,1]);
function pivot(selector, signs, a, b) {
  if (selector > 8) throw new Error(`Invalid scenery rotation pivot ${selector}.`);
  const r = Array(9).fill(0), values = [a,b,signs&2?-b:b,signs&4?-a:a];
  r[selector] = signs & 1 ? -1 : 1;
  let n = 0;
  for (let i = 0; i < 9; i++) if (i % 3 !== selector % 3 && Math.floor(i/3) !== Math.floor(selector/3)) r[i] = values[n++];
  return r;
}

function modelNodes(bytes, model) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), base = model.mdlAt + 64;
  return readDict(bytes, base).map(entry => {
    const at = base + data.getUint32(entry.at, true), flags = data.getUint16(at, true);
    let cursor = at + 4, position = [0,0,0], rotation = [1,0,0,0,1,0,0,0,1], scale = [1,1,1];
    if (!(flags & 1)) {position = [0,4,8].map(o => data.getInt32(cursor + o, true)/4096); cursor += 12;}
    if (!(flags & 2)) {
      if (flags & 8) {rotation = pivot(flags>>>4&15, flags>>>8&7, data.getInt16(cursor,true)/4096, data.getInt16(cursor+2,true)/4096); cursor += 4;}
      else {rotation = [data.getInt16(at+2,true)/4096, ...Array.from({length:8},(_,i)=>data.getInt16(cursor+i*2,true)/4096)]; cursor += 16;}
    }
    if (!(flags & 4)) scale = [0,4,8].map(o => data.getInt32(cursor+o,true)/4096);
    return {position, rotation: new Quaternion().setFromRotationMatrix(matrixFromRotation(rotation)).normalize(), scale, parent: -1};
  });
}

// The native compressed curves use regular 1/2/4-frame samples, then unpacked
// trailing frames. This is the same rule as getTransData_/getRotData_ in nnsys.s.
function sampleIndices(frame, flags) {
  const step = flags & 0x40000000 ? 2 : flags & 0x80000000 ? 4 : 1;
  const last = flags >>> 16 & 8191, remainder = frame % step;
  return remainder && frame > last ? [Math.floor(last/step)+remainder, 0] : [Math.floor(frame/step), remainder/step];
}

function importJoints(bytes, nodes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const block = data.getUint32(16,true), entry = readDict(bytes,block+8)[0], base = block+data.getUint32(entry.at,true);
  const duration = data.getUint16(base+4,true), count = data.getUint16(base+6,true), result = new Map();
  const pivotAt = base+data.getUint32(base+12,true), basisAt = base+data.getUint32(base+16,true);
  const rotations = new Map();
  function rotation(index) {
    if (rotations.has(index)) return rotations.get(index);
    let r;
    if (index & 32768) {
      const at = pivotAt+(index&32767)*6, flags = data.getUint16(at,true);
      r = pivot(flags&15,flags>>>4&7,data.getInt16(at+2,true)/4096,data.getInt16(at+4,true)/4096);
    } else {
      const at = basisAt+index*10, raw = Array.from({length:5},(_,i)=>data.getInt16(at+i*2,true));
      let packed = 0; for (const i of [4,0,1,2,3]) packed = packed<<3 | raw[i]&7;
      const a = new Vector3(raw[0]>>3,raw[1]>>3,raw[2]>>3).divideScalar(4096);
      const b = new Vector3(raw[3]>>3,raw[4]>>3,packed<<19>>19).divideScalar(4096);
      r = [...a,...b,...new Vector3().crossVectors(a,b)];
    }
    const q = new Quaternion().setFromRotationMatrix(matrixFromRotation(r)).normalize(); rotations.set(index,q); return q;
  }
  for (let i=0;i<count;i++) {
    const at=base+data.getUint16(base+20+i*2,true), flags=data.getUint16(at,true), id=bytes[at+3], node=nodes[id];
    if (!node) throw new Error(`Scenery animation refers to missing joint ${id}.`);
    let cursor=at+4;
    const scalar=(constant,pair=false)=>{
      if(constant){const value=data.getInt32(cursor,true)/4096;cursor+=pair?8:4;return ()=>value;}
      const flags=data.getUint32(cursor,true), offset=base+data.getUint32(cursor+4,true);cursor+=8;
      const short=!!(flags&0x20000000), stride=(short?2:4)*(pair?2:1);
      const value=index=>(short?data.getInt16(offset+index*stride,true):data.getInt32(offset+index*stride,true))/4096;
      return frame=>{const [index,blend]=sampleIndices(frame,flags),a=value(index);return blend?a+(value(index+1)-a)*blend:a;};
    };
    const identity=!!(flags&1);
    const positions=identity||flags&2?[()=>0,()=>0,()=>0]:flags&4?node.position.map(v=>()=>v):[3,4,5].map(bit=>scalar(!!(flags&1<<bit)));
    let rotate;
    if(identity||flags&64){const q=new Quaternion();rotate=()=>q;}
    else if(flags&128)rotate=()=>node.rotation;
    else if(flags&256){const q=rotation(data.getUint16(cursor,true));cursor+=4;rotate=()=>q;}
    else{
      const flags=data.getUint32(cursor,true),offset=base+data.getUint32(cursor+4,true);cursor+=8;
      rotate=frame=>{const [index,blend]=sampleIndices(frame,flags),a=rotation(data.getUint16(offset+index*2,true));return blend?a.clone().slerp(rotation(data.getUint16(offset+(index+1)*2,true)),blend):a;};
    }
    const scales=identity||flags&512?[()=>1,()=>1,()=>1]:flags&1024?node.scale.map(v=>()=>v):[11,12,13].map(bit=>scalar(!!(flags&1<<bit),true));
    const position=new Float32Array(duration*3),scale=new Float32Array(duration*3),quaternion=new Float32Array(duration*4);
    for(let frame=0;frame<duration;frame++){
      positions.forEach((sample,k)=>position[frame*3+k]=sample(frame));scales.forEach((sample,k)=>scale[frame*3+k]=sample(frame));rotate(frame).toArray(quaternion,frame*4);
    }
    result.set(id,{duration,position,scale,quaternion});
  }
  return result;
}

export class JointRig {
  constructor(bytes, model, clips, catalogue, {oneShot = false} = {}) {
    if (model.info.scalingRule !== 0 && model.info.scalingRule !== 1) throw new Error(`Unsupported joint scaling rule ${model.info.scalingRule} in ${model.name}.`);
    this.oneShot=oneShot;
    this.nodes=modelNodes(bytes,model);this.tracks=new Map();this.order=[];this.billboards=new Map();
    this.transform = model.info.scalingRule === 1 ? new SceneryTransform(bytes, model) : null;
    this.revision = 0;
    const s=model.sbc;
    for(let p=0;p<s.length;){
      const op=s[p]&31,opt=s[p]>>>5;
      if(op===1)break;
      if(op===6){const id=s[p+1],parent=s[p+2];this.nodes[id].parent=id===parent?-1:parent;this.order.push(id);p+=4+(opt&1)+(opt>>>1&1);}
      else if(op===2||op===12||op===13)p+=3;
      else if(op===7||op===8){this.billboards.set(s[p+1],op===7?'full':'y');p+=2+(opt&1)+(opt>>>1&1);}
      else if([3,4,5].includes(op))p+=2;
      else if(op===9){this.transform ||= new SceneryTransform(bytes,model);p+=3+3*s[p+2];}
      else p++;
    }
    for(const clip of clips) {
      if(clip.type!=='BCA0')throw new Error(`Unsupported scenery motion ${clip.type}.`);
      for(const [id,track]of importJoints(catalogue.rom.member('a/1/0/6',clip.id),this.nodes))this.tracks.set(id,track);
    }
    const changes=(values,stride)=>values.some((value,index)=>value!==values[index%stride]);
    this.moving=this.nodes.map((_,id)=>{const t=this.tracks.get(id);return !!t&&(changes(t.position,3)||changes(t.scale,3)||changes(t.quaternion,4));});
    for(const id of this.order){const parent=this.nodes[id].parent;if(parent>=0&&this.moving[parent])this.moving[id]=true;}
    this.animated=this.moving.some(Boolean);
    this.duration=Math.max(1,...[...this.tracks.values()].map(track=>track.duration));
    this.local=this.nodes.map(()=>new Matrix4());this.world=this.nodes.map(()=>new Matrix4());
    this.rotations=this.nodes.map(()=>new Matrix4());this.scales=this.nodes.map(()=>new Vector3(1,1,1));
    this.compensation=new Matrix4();
    this.position=new Vector3();this.scale=new Vector3();this.rotation=new Quaternion();this.nextRotation=new Quaternion();
    this.update(0);
  }
  copyPose(other) {
    if(this.poseSource===other&&this.poseRevision===other.revision)return;
    other.world.forEach((matrix,i)=>this.world[i].copy(matrix));
    if(this.transform&&other.transform)this.transform.copy(other.transform);
    this.poseSource=other;this.poseRevision=other.revision;
    this.revision++;
  }
  update(frame, force=false) {
    if(!force&&!this.poseSource&&this.poseFrame===frame)return;
    this.poseFrame=frame;this.poseSource=null;
    for(let id=0;id<this.nodes.length;id++){
      const node=this.nodes[id],track=this.tracks.get(id);
      if(track){
        const time=this.oneShot ? Math.max(0, Math.min(track.duration - 1, frame)) : frame % track.duration;
        const first=Math.floor(time),next=Math.min(first+1,track.duration-1),blend=time-first;
        const sample=(array,k)=>array[first*3+k]+(array[next*3+k]-array[first*3+k])*blend;
        this.position.set(sample(track.position,0),sample(track.position,1),sample(track.position,2));
        this.scale.set(sample(track.scale,0),sample(track.scale,1),sample(track.scale,2));
        this.rotation.fromArray(track.quaternion,first*4).slerp(this.nextRotation.fromArray(track.quaternion,next*4),blend);
      }else{this.position.fromArray(node.position);this.scale.fromArray(node.scale);this.rotation.copy(node.rotation);}
      this.scales[id].copy(this.scale);
      this.rotations[id].makeRotationFromQuaternion(this.rotation);
      this.local[id].compose(this.position,this.rotation,this.scale);
    }
    if (this.transform) {
      // Maya segment-scale compensation follows translation, before rotation.
      for (const id of this.transform.compensate) {
        const parent=this.nodes[id].parent;
        if(parent<0)continue;
        const scale=this.scales[parent], local=this.local[id], x=local.elements[12], y=local.elements[13], z=local.elements[14];
        this.compensation.makeScale(scale.x ? 1/scale.x : 0, scale.y ? 1/scale.y : 0, scale.z ? 1/scale.z : 0);
        local.premultiply(this.compensation);local.setPosition(x,y,z);
      }
      this.transform.update(this);this.revision++;return;
    }
    this.revision++;
    for(const id of this.order){const parent=this.nodes[id].parent;if(parent<0)this.world[id].copy(this.local[id]);else this.world[id].multiplyMatrices(this.world[parent],this.local[id]);}
  }
}
