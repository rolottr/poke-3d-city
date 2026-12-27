// The native banner reads bank 279, rather than the map's own message bank.
// Rebuild one encrypted row in the editor's private ROM copy; keep every other
// encrypted payload intact. The native banner string holds at most 21 characters.
export const MAP_NAMES_BANK = 279;
export function mapNameBank(original, index, name, charmap) {
  const view=new DataView(original.buffer,original.byteOffset,original.byteLength);
  const count=view.getUint16(0,true),key=view.getUint16(2,true),rows=[];
  if(!Number.isInteger(index)||index<0||index>=count) throw new Error('The map name entry is not valid.');
  const keyAt=i=>{const k=(765*(i+1)*key)&65535;return (k|(k<<16))>>>0;};
  for(let i=0;i<count;i++) {
    const k=keyAt(i),off=(view.getUint32(4+i*8,true)^k)>>>0,len=(view.getUint32(8+i*8,true)^k)>>>0;
    rows.push(original.slice(off,off+len*2));
  }
  const text=Array.from(String(name).replace(/\s+/g,' ').replace(/[–—]/g,'-').replace(/«/g,'“').replace(/»/g,'”').trim()).slice(0,21); // the font has no long dashes or « »
  const codes=text.map(c=>charmap[c]??charmap['?']??0x1ac).concat(0xffff);
  const bytes=new Uint8Array(codes.length*2),dv=new DataView(bytes.buffer);
  let cipher=((index+1)*596947)&65535;
  codes.forEach((v,i)=>{dv.setUint16(i*2,v^cipher,true);cipher=(cipher+18749)&65535;});
  rows[index]=bytes;
  const header=4+count*8,out=new Uint8Array(header+rows.reduce((n,r)=>n+r.length,0)),dest=new DataView(out.buffer);
  out.set(original.subarray(0,4));let at=header;
  rows.forEach((r,i)=>{const k=keyAt(i);dest.setUint32(4+i*8,(at^k)>>>0,true);dest.setUint32(8+i*8,((r.length/2)^k)>>>0,true);out.set(r,at);at+=r.length;});
  return out;
}
