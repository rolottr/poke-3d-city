// The inaccessible inland edge is wooded hills. No road or building continues
// beyond the playable city. The same height function places the trees and mesh.
export function inlandHeight(background,x,z){
  const p=background.southProfile,i=Math.max(0,Math.min(255,Math.floor(x))),t=Math.max(0,Math.min(1,x-i));
  const edge=x<256?p[i]*(1-t)+p[i+1]*t:32,d=Math.max(0,z-256),blend=Math.min(1,d/64);
  const rise=blend*blend*(3-2*blend),hill=(cx,cz,sx,sz,h)=>h*Math.exp(-(((x-cx)/sx)**2+((z-cz)/sz)**2));
  return edge*(1-rise)+32*rise+rise*(hill(62,299,52,36,448)+hill(165,324,65,46,640)+hill(280,304,62,42,512));
}
