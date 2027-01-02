import {isValidAgentGroupName} from "../../src/cli/memory-group-name";
import {maxText,validText} from "./model";

const prefix="cortex.studio.tab-drafts.v1.";
const lifetime=30*60_000;
type Item={key:string;text:string;at:number};
const allowed=(item:Item,now:number)=>{
  if(!item||typeof item.key!=="string"||typeof item.text!=="string"||!Number.isSafeInteger(item.at)||
    item.at<=now-lifetime||item.at>now||item.text.length>maxText||!item.text||!validText(item.text))return false;
  const colon=item.key.indexOf(":"),group=item.key.slice(0,colon),id=item.key.slice(colon+1);
  return colon>=0&&(!group||isValidAgentGroupName(group))&&[...id].length<=256&&validText(id)&&
    !id.startsWith("scoped-task:")&&!/[\u0000-\u001f]/.test(id);
};

/** Default drafts exist only in this mounted Studio. An explicit per-thread
 * opt-in permits a short-lived copy in this tab, scoped to this server run.
 * No connection credential, path, previous messages or title is stored. */
export class Drafts extends Map<string,string>{
  private durable=new Map<string,number>();
  private namespace:string;
  private storage?:Storage;
  restored="";
  constructor(workspace="",storage?:Storage){
    super();
    this.namespace=prefix+workspace;
    if(!workspace)return;
    try{
      this.storage=storage??window.sessionStorage;
      const saved=JSON.parse(this.storage.getItem(this.namespace)??"[]");
      const now=Date.now();
      if(!Array.isArray(saved))throw Error();
      for(const item of saved as Item[]){
        if(!allowed(item,now))continue;
        this.durable.set(item.key,item.at);
        super.set(item.key,item.text);
        this.restored=item.key;
      }
      this.persist();
      for(let i=this.storage.length-1;i>=0;i--){
        const key=this.storage.key(i);
        if(key?.startsWith(prefix)&&key!==this.namespace)this.storage.removeItem(key);
      }
    }catch{this.storage=undefined;}
  }
  get unsaved(){return [...this].some(([key,text])=>!!text&&!this.durable.has(key));}
  remembered(key:string){return this.durable.has(key);}
  remember(key:string,enabled:boolean){
    if(enabled)this.durable.set(key,Date.now());
    else this.durable.delete(key);
    return this.persist();
  }
  set(key:string,text:string):this{
    if(text)super.set(key,text);
    else super.delete(key);
    if(this.durable.has(key)){
      this.durable.set(key,Date.now());
      this.persist();
    }
    return this;
  }
  clear(){super.clear();this.durable.clear();this.restored="";this.persist();}
  purge(now=Date.now()){
    let changed=false;
    for(const [key,at] of this.durable)if(now-at>=lifetime){this.durable.delete(key);changed=true;}
    if(changed)this.persist();
  }
  private persist(){
    try{
      if(!this.storage)throw Error();
      const rows:Item[]=[];
      for(const [key,at] of this.durable){
        const text=this.get(key);
        if(text)rows.push({key,text,at});
      }
      if(rows.length)this.storage.setItem(this.namespace,JSON.stringify(rows.sort((a,b)=>a.at-b.at)));
      else this.storage.removeItem(this.namespace);
      return true;
    }catch{
      try{this.storage?.removeItem(this.namespace);}catch{}
      this.durable.clear();
      return false;
    }
  }
}
