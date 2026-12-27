import {DataTexture, RGBAFormat, SRGBColorSpace, NearestFilter, PlaneGeometry, Mesh, MeshBasicNodeMaterial,
  CustomBlending, OneFactor, SrcAlphaFactor, ZeroFactor, AddEquation} from 'three/webgpu';
import {texture, uv, vec2, vec4, positionGeometry, uniform, varying, step, mix} from 'three/tsl';
import {GPU_OFFSET} from '../shared.js';

const WORLD_PIXEL = new Uint32Array(new Uint8Array([0, 0, 0, 255]).buffer)[0];

// Retained field windows are imported as a colour term plus a background factor:
// output = windowColour + worldColour * factor. This keeps dialogue and fades in
// the new scene without drawing the world a second time through the old renderer.
export class FieldUI {
  constructor(scene, fog = null) {
    this.scene=scene;this.pixels=new Uint8Array(256*192*4);
    this.pixelWords=new Uint32Array(this.pixels.buffer);
    // lines whose 256 pixels already hold WORLD_PIXEL (see the line summary in capture)
    this.worldLines=new Uint8Array(192);
    for(let i=3;i<this.pixels.length;i+=4)this.pixels[i]=255;
    this.texture=new DataTexture(this.pixels,256,192,RGBAFormat);
    this.texture.colorSpace=SRGBColorSpace;this.texture.minFilter=this.texture.magFilter=NearestFilter;
    this.texture.needsUpdate=true;
    // the fill of each line's left and right sides in a wider field (sideFill)
    this.side=new Uint8Array(2*192*4);this.sideWords=new Uint32Array(this.side.buffer);
    for(let i=3;i<this.side.length;i+=4)this.side[i]=255;
    this.sideTexture=new DataTexture(this.side,2,192,RGBAFormat);
    this.sideTexture.colorSpace=SRGBColorSpace;this.sideTexture.minFilter=this.sideTexture.magFilter=NearestFilter;
    this.sideTexture.needsUpdate=true;
    this.geometry=new PlaneGeometry(2,2);
    this.material=new MeshBasicNodeMaterial({transparent:true,depthTest:false,depthWrite:false,
      blending:CustomBlending,blendEquation:AddEquation,blendSrc:OneFactor,blendDst:SrcAlphaFactor,
      blendEquationAlpha:AddEquation,blendSrcAlpha:ZeroFactor,blendDstAlpha:OneFactor});
    fog?.attach(this.material, false);
    // Only the rows that hold a window draw: texBand samples the active DS rows
    // while screenBand places them on screen (preserving 4:3 aspect on portrait).
    this.bandLow=uniform(0);this.bandHigh=uniform(1);
    this.screenLow=uniform(0);this.screenHigh=uniform(1);
    this.lastTop=192;this.lastBottom=-1;this.aspectScale=1;this.hudClear=0;this.fullScreenFade=false;
    const t=positionGeometry.y.mul(0.5).add(0.5);
    const texBand=t.mul(this.bandHigh.sub(this.bandLow)).add(this.bandLow);
    const screenBand=t.mul(this.screenHigh.sub(this.screenLow)).add(this.screenLow);
    this.material.vertexNode=vec4(positionGeometry.x,screenBand.mul(2).sub(1),0,1);
    // the windows keep the 4:3 top screen in the middle of a wider field (WorldCamera.widen); on portrait viewports
    // widen clamps to 1 so dialogue stays 100% inside 100vw while screenBand keeps crisp 4:3 proportions.
    this.widen=uniform(1);
    const x=uv().x.sub(0.5).mul(this.widen).add(0.5),y=varying(texBand).oneMinus();
    // inside the top screen (0 <= x <= 1) its own pixel; left of it the side texel 0, right of it texel 1
    const inside=step(0,x).mul(step(x,1)),side=texture(this.sideTexture,vec2(step(0.5,x).mul(0.5).add(0.25),y));
    this.material.fragmentNode=mix(side,texture(this.texture,vec2(x,y)),inside);
    this.mesh=new Mesh(this.geometry,this.material);this.mesh.frustumCulled=false;this.mesh.renderOrder=10000;
    this.mesh.visible=false;scene.add(this.mesh);
  }
  capture(frame, {suppressNativeRain = false} = {}) {
    const h=new Uint32Array(frame.buffer,frame.byteOffset+GPU_OFFSET,16);
    if(h[0]!==0x31474748||!h[7]||!h[8]){this.mesh.visible=false;return;}
    const lines=new Uint32Array(frame.buffer,frame.byteOffset+GPU_OFFSET+h[7],192*4);
    const layers=new Uint32Array(frame.buffer,frame.byteOffset+GPU_OFFSET+h[8],256*192*4);
    let changed=false,visible=false,top=192,bottom=-1,fadeLines=0,opaqueFadeLines=0,hasUi2D=false;
    for(let y=0;y<192;y++){
      const line=y*4,control=lines[line+1],bright=lines[line+2]>>>16;
      const bld=control&65535,eva=Math.min(16,control>>>16&255),evb=Math.min(16,control>>>24),evy=Math.min(16,lines[line+2]&65535);
      const masterMode=bright>>>14,master=Math.min(16,bright&31)/16;
      const gpuLine=!!(lines[line]&1);
      const masterFade=!!(master&&(masterMode===1||masterMode===2));
      const plain=gpuLine&&!masterFade;
      const effect3D=!!((bld&1)&&(bld&128)&&evy);
      if(!gpuLine||masterFade||effect3D){
        fadeLines++;
        if(!gpuLine||(masterFade&&master>=1))opaqueFadeLines++;
      }
      // the core's line summary (melonDS CopyStack: bit 0 present, bit 1 every top
      // layer is 3D, bit 2 some pixel allows color effects): every pixel of such a
      // line takes the fast path below, so the line needs no per-pixel pass
      const summary=lines[line+3];
      if(plain&&(summary&3)===3&&(!(summary&4)||!effect3D)){
        if(!this.worldLines[y]){
          for(let p=y*256,end=p+256;p<end;p++)if(this.pixelWords[p]!==WORLD_PIXEL){this.pixelWords[p]=WORLD_PIXEL;changed=true;}
          this.worldLines[y]=1;
        }
        continue;
      }
      this.worldLines[y]=0;
      let lineHasNonWorld=false;
      for(let x=0;x<256;x++){
        const at=(y*256+x)*4;
        let first=layers[at];
        const second=layers[at+1];
        let flag=first>>>24;
        const secondFlag=second>>>24;
        // When the 3D scene renders its own RainField, skip DS 2D raindrop OBJ sprites
        // (flag === 0x10) over 3D/rain so they do not double-draw over 3D rain or expand
        // the active band across rows 0..191.
        if(suppressNativeRain&&flag===0x10&&((secondFlag&192)===64||secondFlag===0x10)){
          first=(secondFlag&192)===64?second:0x40000000;
          flag=first>>>24;
        }
        const top3D=(flag&192)===64;
        // Most field pixels only show the world. Do not convert and round four
        // channels for them; dialogue, blend effects and fades use the full path.
        if(plain&&top3D&&(!(first&64)||!effect3D)){
          const pixel=at>>>2;
          if(this.pixelWords[pixel]!==WORLD_PIXEL){this.pixelWords[pixel]=WORLD_PIXEL;changed=true;}
          continue;
        }
        let red=0,green=0,blue=0,factor=1;
        if(!gpuLine){
          red=frame[at];green=frame[at+1];blue=frame[at+2];factor=0;
        }else if(!top3D){
          if(flag!==0)hasUi2D=true;
          red=(first&63)*255/63;green=(first>>>8&63)*255/63;blue=(first>>>16&63)*255/63;factor=0;
          const second3D=(secondFlag&192)===64;
          const target2=secondFlag&128?4096:secondFlag&64?256:secondFlag<<8;
          const topTarget=flag&128?16:flag&64?1:flag;
          const effect=flag&128&&bld&target2?1:(first&64)&&(bld&topTarget)?bld>>>6&3:0;
          if(effect===1&&(bld&target2)){
            const a=(flag&192)===192?Math.min(16,flag&31)/16:eva/16;
            const b=(flag&192)===192?1-a:evb/16;
            red*=a;green*=a;blue*=a;
            if(second3D)factor=b;
            else {red+=(second&63)*255/63*b;green+=(second>>>8&63)*255/63*b;blue+=(second>>>16&63)*255/63*b;}
          }else if(effect===2){red+=(255-red)*evy/16;green+=(255-green)*evy/16;blue+=(255-blue)*evy/16;}
          else if(effect===3){red*=1-evy/16;green*=1-evy/16;blue*=1-evy/16;}
        }else if((first&64)&&(bld&1)){
          const effect=bld>>>6&3;
          if(effect===2){red=green=blue=255*evy/16;factor=1-evy/16;}
          else if(effect===3)factor=1-evy/16;
        }
        if(gpuLine){
          if(masterMode===1){red=red*(1-master)+255*master;green=green*(1-master)+255*master;blue=blue*(1-master)+255*master;factor*=1-master;}
          else if(masterMode===2){red*=1-master;green*=1-master;blue*=1-master;factor*=1-master;}
        }
        const r=Math.min(255,Math.round(red)),g=Math.min(255,Math.round(green)),b=Math.min(255,Math.round(blue)),a=Math.round(factor*255);
        if(r||g||b||a!==255){visible=true;lineHasNonWorld=true;if(y<top)top=y;bottom=y;}
        if(this.pixels[at]!==r||this.pixels[at+1]!==g||this.pixels[at+2]!==b||this.pixels[at+3]!==a){
          this.pixels[at]=r;this.pixels[at+1]=g;this.pixels[at+2]=b;this.pixels[at+3]=a;changed=true;
        }
      }
      if(!lineHasNonWorld&&plain)this.worldLines[y]=1;
    }
    if(changed)this.sideFill();
    this.mesh.visible=visible;
    if(visible){
      this.lastTop=top;this.lastBottom=bottom;
      this.fullScreenFade=(fadeLines>=188&&!hasUi2D)||opaqueFadeLines>=188;
      this.bandLow.value=1-Math.min(192,bottom+2)/192;
      this.bandHigh.value=1-Math.max(0,top-1)/192;
      this.syncScreenBand();
    }
    if(changed)this.texture.needsUpdate=true;
  }
  setViewport(trueWiden, viewWidth = 0, viewHeight = 0){
    const vw=Number.isFinite(viewWidth)&&viewWidth>0?viewWidth:0;
    const vh=Number.isFinite(viewHeight)&&viewHeight>0?viewHeight:0;
    // Exact 256:192 (4:3) DS pixel aspect ratio from actual canvas dimensions when available.
    const w=vw&&vh?(3*vw)/(4*vh):(Number.isFinite(trueWiden)&&trueWiden>0?trueWiden:1);
    this.widen.value=Math.max(1,w);
    const nextScale=Math.min(1,w);
    const nextHudClear=nextScale>=0.999&&vh>0&&vh<=540?Math.min(0.18,58/vh):0;
    if(nextScale!==this.aspectScale||nextHudClear!==this.hudClear){
      this.aspectScale=nextScale;
      this.hudClear=nextHudClear;
      this.syncScreenBand();
    }
  }
  syncScreenBand(){
    const texLow=this.bandLow.value,texHigh=this.bandHigh.value;
    if(this.aspectScale>=0.999){
      if(this.hudClear>0&&this.lastTop<=12&&this.lastBottom<96){
        const shift=Math.min(this.hudClear,texLow);
        this.screenLow.value=texLow-shift;
        this.screenHigh.value=texHigh-shift;
        return;
      }
      this.screenLow.value=texLow;this.screenHigh.value=texHigh;
      return;
    }
    if(this.fullScreenFade){
      this.screenLow.value=0;this.screenHigh.value=1;
      return;
    }
    const s=this.aspectScale;
    if(this.lastBottom<96){
      const topAnchor=Math.min(1,Math.max(s,0.90));
      this.screenLow.value=Math.max(0,topAnchor-(1-texLow)*s);
      this.screenHigh.value=Math.min(1,topAnchor-(1-texHigh)*s);
      return;
    }
    const bottomMargin=Math.min(0.03,Math.max(0,(1-s)*0.5));
    this.screenLow.value=bottomMargin+texLow*s;
    this.screenHigh.value=bottomMargin+texHigh*s;
  }
  // A line's side takes its edge pixel when the line's 16 columns at that edge all have it (a fade, a window to the
  // edge), else the world. Before, the sides repeated the edge column: each drop of the native rain that crossed it
  // was drawn as a line across the side, flickering on wide screens.
  sideFill(){
    const words=this.pixelWords,side=this.sideWords;let changed=false;
    for(let y=0;y<192;y++){
      const at=y*256,left=words[at],right=words[at+255];let l=left,r=right;
      for(let k=1;k<16;k++){if(words[at+k]!==left)l=WORLD_PIXEL;if(words[at+255-k]!==right)r=WORLD_PIXEL;}
      if(side[y*2]!==l){side[y*2]=l;changed=true;}
      if(side[y*2+1]!==r){side[y*2+1]=r;changed=true;}
    }
    if(changed)this.sideTexture.needsUpdate=true;
  }
  dispose(){this.scene.remove(this.mesh);this.geometry.dispose();this.material.dispose();this.texture.dispose();this.sideTexture.dispose();}
}
