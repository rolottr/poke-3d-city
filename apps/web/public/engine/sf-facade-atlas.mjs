import {DataArrayTexture,NearestFilter,LinearMipmapLinearFilter,RepeatWrapping,SRGBColorSpace} from 'three/webgpu';
import {texture,attribute,varying,float} from 'three/tsl';

// One small pixel-art atlas (8 x 8 tiles of 16 px) for the SF street fronts:
// clapboard, brick, stucco, stone, slate shingles, clay tiles, concrete,
// framed windows, office glass, doors, garage doors and shop windows. The
// grey patterns multiply the vertex colour; the window, door and glass tiles
// carry their own colour (their faces use a white vertex colour). Nearest
// magnification keeps the pixel art. Separate mipmapped layers filter distant
// detail without sampling the neighbouring tile or a fract() seam.
export const FACADE={
  plain:[0,0,0],siding:[1,0,16],brick:[2,0,16],stucco:[3,0,16],stone:[4,0,16],
  shingle:[5,0,16],tile:[6,0,16],concrete:[7,0,16],
  window:[0,1,0],officeGlass:[1,1,16],door:[2,1,0],garage:[3,1,0],shopWindow:[4,1,0],
  woodSiding:[5,1,16],woodShingle:[6,1,16],
};
const N=8,T=16;
let cached=null;
export function facadeAtlas(){
  if(cached)return cached;
  const canvas=document.createElement('canvas');canvas.width=canvas.height=N*T;
  const c=canvas.getContext('2d'),img=c.createImageData(N*T,N*T),px=img.data;
  let seed=7;const rand=()=>{seed=(Math.imul(seed,1664525)+1013904223)|0;return (seed>>>0)/4294967296;};
  const set=(tx,ty,x,y,rgb)=>{const i=((ty*T+y)*N*T+tx*T+x)*4;px[i]=rgb[0];px[i+1]=rgb[1];px[i+2]=rgb[2];px[i+3]=255;};
  const grey=v=>{const g=Math.max(0,Math.min(255,Math.round(v*255)));return [g,g,g];};
  const tile=(tx,ty,f)=>{for(let y=0;y<T;y++)for(let x=0;x<T;x++)set(tx,ty,x,y,f(x,y));};
  const hex=h=>[h>>16&255,h>>8&255,h&255];
  tile(0,0,()=>grey(1));
  // clapboard: 4 px boards, a shadow line under each board
  tile(1,0,(x,y)=>grey(y%4===3?.74:y%4===0?1:.94-(Math.floor(y/4)%2)*.02));
  // brick: 8 x 4 bricks, light mortar
  const brick=Array.from({length:16},()=>.78+rand()*.14);
  tile(2,0,(x,y)=>{const row=Math.floor(y/4),off=row%2?4:0;if(y%4===3||(x+off)%8===0)return grey(1);return grey(brick[row*2+Math.floor(((x+off)%16)/8)]);});
  // stucco: soft noise
  tile(3,0,()=>grey(.9+rand()*.1));
  // ashlar stone: 8 x 4 blocks, dark joints
  const blk=Array.from({length:16},()=>.86+rand()*.12);
  tile(4,0,(x,y)=>{const row=Math.floor(y/4),off=row%2?4:0;if(y%4===3||(x+off)%8===0)return grey(.66);return grey(blk[row*2+Math.floor(((x+off)%16)/8)]);});
  // slate shingles: staggered tabs with a dark lower edge
  tile(5,0,(x,y)=>{const row=Math.floor(y/4),off=row%2?2:0;if(y%4===3)return grey(.58);if((x+off)%4===0)return grey(.72);return grey(.9+((x+row)%3)*.03);});
  // clay tiles: rounded rows, highlight and shadow
  tile(6,0,(x,y)=>{const k=x%4;if(y%4===3)return grey(.62);return grey(k===1?1:k===0?.8:k===3?.74:.92);});
  // concrete panels: 8 px grid
  tile(7,0,(x,y)=>grey(x%8===0||y%8===0?.78:.94+rand()*.04));
  // framed sash window: cream frame, two panes, a sky highlight
  tile(0,1,(x,y)=>{
    if(x<2||x>13||y<1||y>14||x===7||x===8||y===7)return hex(0xefe8d6);
    if(x+y<9&&(x===y||x===y+1))return hex(0xa9c3cc);
    return hex(y<7?0x5c7b89:0x4b6572);
  });
  // office glass: blue panes with light mullions, every floor and every 4 px
  tile(1,1,(x,y)=>{if(y%8===0)return hex(0xc9d1d4);if(x%4===0)return hex(0x9fb0b8);return hex(((x+y)%11===0)?0x8fb0c2:y%8<3?0x6d8ea2:0x587789);});
  // panelled wood door with a small glass light
  tile(2,1,(x,y)=>{
    if(x<1||x>14||y<1)return hex(0xefe8d6);
    if(y>=2&&y<=4&&x>=3&&x<=12)return hex(0x7d9aa6);
    if((x===4||x===11)&&y>6||(y===6||y===10||y===14)&&x>=4&&x<=11)return hex(0x4e3226);
    return hex(0x6b4532);
  });
  // roll-up garage door
  tile(3,1,(x,y)=>{if(x<1||x>14||y<1)return hex(0xd8d2c4);return hex(y%3===0?0x7b736a:0x9a9186);});
  // shop window with goods on shelves
  tile(4,1,(x,y)=>{
    if(x<1||x>14||y<1||y>14)return hex(0x3f4b45);
    if(y===10||y===5)return hex(0x8a6a4a);
    if(y>5&&y<10&&(x%3===1))return hex([0xc9784f,0xd8b25a,0x7aa07f,0x6b88a6][x%4]);
    return hex(y<5?0x8fb3bd:0x6f909b);
  });
  // weathered wood planks (Pier 39 shops)
  const plank=Array.from({length:4},()=>.82+rand()*.14);
  tile(5,1,(x,y)=>grey(x%4===3?.62:plank[Math.floor(x/4)]-(y===5||y===12?.08:0)));
  // wood shakes
  tile(6,1,(x,y)=>{const row=Math.floor(y/4),off=row%2?2:0;if(y%4===3)return grey(.6);if((x+off)%3===0)return grey(.74);return grey(.84+rand()*.12);});
  tile(7,1,()=>grey(1));
  c.putImageData(img,0,0);
  const data=new Uint8Array(N*N*T*T*4);
  for(let ty=0;ty<N;ty++)for(let tx=0;tx<N;tx++)for(let y=0;y<T;y++){
    const from=((ty*T+y)*N*T+tx*T)*4,to=((ty*N+tx)*T*T+(T-1-y)*T)*4;
    data.set(px.subarray(from,from+T*4),to);
  }
  const map=new DataArrayTexture(data,T,T,N*N);map.colorSpace=SRGBColorSpace;
  map.magFilter=NearestFilter;map.minFilter=LinearMipmapLinearFilter;map.generateMipmaps=true;
  map.wrapS=map.wrapT=RepeatWrapping;map.needsUpdate=true;
  const cell=varying(attribute('atlasTile','vec2')).setInterpolation('flat');
  const node=texture(map).depth(cell.x.add(float(N-1).sub(cell.y).mul(N)));
  cached={map,node};return cached;
}
// The UVs of one quad: repeats of `scale` units, or one fit (scale 0).
export function quadUV(pattern,a,b,d){
  const [tx,ty,scale]=FACADE[pattern]??FACADE.plain,tile=[tx,N-1-ty];
  if(!scale)return {tile,uv:[[0,0],[.999,0],[.999,.999],[0,.999]]};
  const u=Math.hypot(b[0]-a[0],b[1]-a[1],b[2]-a[2])/scale,v=Math.hypot(d[0]-a[0],d[1]-a[1],d[2]-a[2])/scale;
  return {tile,uv:[[0,0],[u,0],[u,v],[0,v]]};
}
