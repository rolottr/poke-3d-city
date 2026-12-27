import {NARC,parseLand} from '../editor/rom.mjs';
import {modelMesh,composeTerrain,paintBlock,cardRoot,treeTextureMetric} from '../editor/terrain.mjs';

// Read a complete tree from the catalogue. Editing or removing a tree in the
// playable map must not remove the background's source geometry.
export function sfBackgroundTrees(cat){
  const land=parseLand(cat.rom.member(NARC.land,208)),mesh=modelMesh(land.model);
  const area=cat.blocks.find(b=>b.land===208).area,set=cat.texSet('map',cat.area(area).mapTex);
  const metrics=new Map(set.textures.filter(t=>/tree/.test(t.name)).map(t=>[t.name,treeTextureMetric(set,t)]));
  const empty={...land,model:composeTerrain(land.model,mesh.materials,[],mesh.name,mesh.posScale),planes:[],perm:new Uint16Array(1024)};
  const paints=[];for(let z=8;z<10;z++)for(let x=8;x<10;x++)paints.push({land:208,sx:x,sz:z,tx:x,tz:z});
  const tree=modelMesh(paintBlock(empty,paints,()=>land,'sf-tree',null,metrics).model);
  return {...tree,polys:tree.polys.filter(p=>/^tree/.test(tree.materials[p.mat].name)&&!tree.materials[p.mat].name.includes('_un')).map(p=>{
    const [x,z]=cardRoot(p.v,true),y=Math.min(...p.v.map(v=>v.y));
    return {...p,v:p.v.map(v=>({...v,x:v.x-x,y:v.y-y,z:v.z-z}))};
  })};
}
