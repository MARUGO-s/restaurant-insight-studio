function dims(w:number,h:number){return w>0&&h>0&&w<=4096&&h<=4096&&w*h<=4_000_000;}
function crc32(s:string,from:number,to:number) {
  let crc=0xffffffff;
  for(let i=from;i<to;i++) crc=(crc>>>8)^CRC[(crc^s.charCodeAt(i))&255];
  return (crc^0xffffffff)>>>0;
}
const CRC=Uint32Array.from({length:256},(_,x)=>{for(let i=0;i<8;i++)x=(x>>>1)^(x&1?0xedb88320:0);return x;});
const PNG=new Set(["IHDR","IDAT","PLTE","tRNS","IEND"]);
const FRAME=new Set([192,193,194]);
const JPEG=new Set([...FRAME,196,219,221,218]);
export function isPrivateRaster(v:string) {
  const iv=v.indexOf(","), kind=v.slice(0,iv), raw=v.slice(iv+1);
  if(!["data:image/jpeg;base64","data:image/png;base64"].includes(kind)||raw.length>2_000_000||! /^[A-Za-z0-9+/]+={0,2}$/.test(raw))return false;
  let s:string;
  try {s=atob(raw);if(btoa(s)!==raw)return false;} catch{return false;}
  const u=(i:number)=>s.charCodeAt(i);
  const u16=(i:number)=>u(i)*256+u(i+1);
  const u32=(i:number)=>(u16(i)*65536+u16(i+2))>>>0;
  if(kind.includes("png")){
    if(!s.startsWith("\x89PNG\r\n\x1a\n"))return false;
    let i=8, data=false;
    while(i+12<=s.length){
      const size=u32(i), tag=s.slice(i+4,i+8), end=i+size+12;
      if(end>s.length||!PNG.has(tag)||crc32(s,i+4,end-4)!==u32(end-4))return false;
      if(i===8||tag==="IHDR")if(i!==8||tag!=="IHDR"||size!==13||!dims(u32(i+8),u32(i+12)))return false;
      if(tag==="IDAT")data=true;
      if(tag==="IEND")return data&&size===0&&end===s.length;
      i=end;
    }
  }else{
    if(!s.startsWith("\xff\xd8"))return false;
    let i=2, frame=false, scan=false;
    while(i+2<=s.length){
      if(u(i)!==255)return false;
      const tag=u(i+1);
      if(tag===217)return frame&&scan&&i+2===s.length;
      if(i+4>s.length||!JPEG.has(tag))return false;
      const len=u16(i+2),end=i+2+len;
      if(len<2||end>s.length)return false;
      if(FRAME.has(tag)){
        if(frame||len<11||![1,3].includes(u(i+9))||!dims(u16(i+5),u16(i+7)))return false;
        frame=true;
      }
      i=end;
      if(tag===218){
        if(!frame)return false;
        while(i+1<s.length){
          const a=u(i+1);
          if(u(i)===255&&a!==255&&a!==0&&(a<208||a>215))break;
          i++;
        }
        if(i+1>=s.length)return false;
        scan=true;
      }
    }
  }
  return false;
}
