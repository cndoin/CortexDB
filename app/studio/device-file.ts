// v1 is a fixed-format authenticated binary envelope. Only the local browser
// sees the passphrase. New salts and IVs are generated even for repeat downloads.
const header=new TextEncoder().encode("CDB-MOVE-1\n");
const prefix=header.length+16+12;
export const maxDeviceFile=32*1024*1024+prefix+16;
async function key(passphrase:string,salt:Uint8Array<ArrayBuffer>){
  if(!passphrase.trim()||passphrase.length<10||passphrase.length>512)throw Error("password");
  const material=await crypto.subtle.importKey("raw",new TextEncoder().encode(passphrase),"PBKDF2",false,["deriveKey"]);
  return crypto.subtle.deriveKey({name:"PBKDF2",salt,iterations:600000,hash:"SHA-256"},material,
    {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
}
export async function protectTransfer(bytes:ArrayBuffer,passphrase:string){
  if(bytes.byteLength>maxDeviceFile-prefix-16)throw Error("size");
  const salt=crypto.getRandomValues(new Uint8Array(16)),iv=crypto.getRandomValues(new Uint8Array(12));
  const secret=await key(passphrase,salt);
  const payload=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:header},secret,bytes);
  return new Blob([header,salt,iv,payload],{type:"application/octet-stream"});
}
export async function openTransfer(data:ArrayBuffer,passphrase:string){
  if(data.byteLength>maxDeviceFile)throw Error("size");
  const bytes=new Uint8Array(data);
  if(bytes.length<=prefix+16||!header.every((n,i)=>n===bytes[i]))throw Error("invalid");
  const secret=await key(passphrase,bytes.slice(header.length,header.length+16));
  try{
    return await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.slice(prefix-12,prefix),additionalData:header},
      secret,bytes.subarray(prefix));
  }catch{throw Error("password");}
}
