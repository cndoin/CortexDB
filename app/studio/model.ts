import {isAgentId, type AgentId} from "../memory-group-model";
import {screenForStorage} from "../../src/engine/redact";
import {parseUniqueJson} from "../../src/sdk/unique-json";

export type Sender = AgentId | "me" | "mcp";
export type Line = {author: Sender; text: string;at?:string;saved?:boolean;origin?:string};
export type Message = Line & {id:string; at:string; saved:boolean;previous?:string;originalAuthor?:Sender;editedAt?:string;until?:string;sequence?:number;revision?:number;copiedAt?:string};
export type PendingImport={request:string;next:number;parts:number;total:number;digest:string;forwarded?:boolean};
export type ThreadState = "inbox"|"archive"|"trash";
export interface Thread {
  id:string; title:string; pinned:boolean; state:ThreadState; version:number;
  at:string; count:number; preview:string; authors:Sender[]; paused?:boolean;pendingImport?:PendingImport;
}
export const isSender=(id:unknown):id is Sender=>id==="me"||id==="mcp"||isAgentId(id);
export const newId=()=>crypto.randomUUID();
export const maxLines=250;
export const maxText=16_000;
export const maxBytes=768*1024;
export const maxTranscriptBytes=32*1024*1024;
export const maxTranscriptLines=50_000;
export const maxNativeText=64_000;
const formatName="cortexdb.conversation";
const utf8=new TextEncoder();

export function validDate(value:unknown):value is string {
  return typeof value==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)&&
    Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
}

/** A shareable file contains only visible text, speaker labels and explicit
 * display metadata. No node IDs, access tokens or source library names. */
export function conversationFile(title:string,messages:Message[]){
  if(!messages.length)throw Error("empty");
  if(messages.length>maxTranscriptLines||messages.some(m=>m.text.length>maxNativeText))throw Error("size");
  const raw=JSON.stringify({format:formatName,version:1,title,messages:messages.map(m=>({
    role:m.author==="me"?"user":"assistant",author:m.author,content:m.text,at:m.at,saved:m.saved
  }))},null,2);
  if(utf8.encode(raw).byteLength>maxTranscriptBytes)throw Error("size");
  return raw;
}

/** Bound requests by the escaped JSON wire bytes as well as message count.
 * Reserve space for ids, group, title (120 chars) and the receipt envelope. */
export function batches(lines:Line[]):Line[][]{
  if(!lines.length||lines.length>maxTranscriptLines)throw Error("size");
  const limit=maxBytes-4096,result:Line[][]=[];
  let batch:Line[]=[],bytes=0;
  for(const line of lines){
    const size=utf8.encode(JSON.stringify(line)).length+1;
    if(size>limit||line.text.length>maxNativeText)throw Error("size");
    if(batch.length>=maxLines||bytes+size>limit){
      result.push(batch);batch=[];bytes=0;
    }
    batch.push(line);bytes+=size;
  }
  result.push(batch);
  return result;
}

export async function transcriptDigest(lines:Line[],salt=""){
  // A pending import may outlive this tab. Never fingerprint the original
  // secrets. File imports include a random per-import id. Forwarding already
  // has a random 256-bit reference per approved record.
  const screened=lines.map(line=>({...line,text:screenForStorage(line.text).content}));
  const bytes=await crypto.subtle.digest("SHA-256",utf8.encode(JSON.stringify([salt,screened])));
  return Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,"0")).join("");
}

// Reject lossy conversions (lone UTF-16 surrogates become U+FFFD when encoded).
export const validText=(text:string)=>!/[\u0000\uD800-\uDFFF]/u.test(text);
const turns=["user","assistant","gemini","model","human"];
function visible(value:unknown):value is Record<string,unknown>{
  if(!value||typeof value!=="object"||Array.isArray(value))return false;
  const row=value as Record<string,unknown>;
  return !row.isMeta&&!row.isSidechain&&!row.hidden&&!row.thought&&!row.thoughtSignature&&!row.isHidden;
}
function bodyText(content:unknown):string {
  if(typeof content==="string")return content;
  if(Array.isArray(content))return content.flatMap(item=>{
    if(!visible(item)||typeof item.text!=="string")return [];
    // Gemini CLI also serializes plain text turns as an array of {text} parts.
    if(item.type===undefined)return Object.keys(item).length===1?[item.text]:[];
    return item.type==="text"||item.type==="input_text"||item.type==="output_text"?[item.text]:[];
  }).join("\n");
  return "";
}

/** Accept only textual chat turns. Never import tool output, system prompts,
 * hidden reasoning, access headers, session metadata or source file paths. */
export function parseTranscript(raw:string,agent:AgentId,format:"json"|"jsonl"|"txt"):Line[]{
  if(!raw.trim()||utf8.encode(raw).length>maxTranscriptBytes)throw Error("size");
  const src=raw.replace(/^\uFEFF/,"");
  if(format==="txt"){
    if(src.trim().length>maxText)throw Error("size");
    if(!validText(src))throw Error("format");
    return [{author:"me",text:src.trim()}];
  }
  const parsed=format==="jsonl"?src.split(/\r?\n/).filter(s=>s.trim()).map(parseUniqueJson):parseUniqueJson(src);
  const native=visible(parsed)&&parsed.format===formatName;
  if(native&&parsed.version!==1)throw Error("format");
  const records=Array.isArray(parsed)?parsed:visible(parsed)?parsed.messages:null;
  if(!Array.isArray(records))throw Error("format");
  const lines:Line[]=[];
  for(const row of records){
    if(native){
      if(!visible(row)||!isSender(row.author)||row.role!==(row.author==="me"?"user":"assistant")||
        !validDate(row.at)||typeof row.saved!=="boolean"||typeof row.content!=="string"||!row.content.trim()||
        !validText(row.content)||Object.keys(row).some(k=>!["role","author","content","at","saved"].includes(k)))throw Error("format");
      if(row.content.length>maxNativeText||lines.length>=maxTranscriptLines)throw Error("size");
      lines.push({author:row.author,text:row.content,at:row.at,saved:row.saved});
      continue;
    }
    if(!visible(row))continue;
    // A tool/system envelope can contain a nested message with a user-facing
    // role. Only documented message envelopes are eligible for import.
    if(row.type!==undefined&&row.type!=="response_item"&&row.type!=="message"&&
      (typeof row.type!=="string"||!turns.includes(row.type)))continue;
    const msg=row.type==="response_item"?row.payload:row.message??row;
    if(!visible(msg)||row.type==="response_item"&&msg.type!=="message")continue;
    const role=msg?.role??msg?.type;
    if(typeof role!=="string"||!turns.includes(role))continue;
    if(msg.type!==undefined&&msg.type!=="message"&&msg.type!==role)continue;
    if(row.role!==undefined&&row.role!==role)continue;
    if(typeof row.type==="string"&&turns.includes(row.type)&&row.type!==role)continue;
    const text=bodyText(msg.content??msg.text).trim();
    if(!text)continue;
    if(!validText(text))throw Error("format");
    if(text.length>maxText||lines.length>=maxTranscriptLines)throw Error("size");
    const author=role==="user"||role==="human"?"me":isAgentId(msg.author)?msg.author:msg.author==="mcp"?"mcp":agent;
    lines.push({author,text,...(validDate(msg.at)?{at:msg.at}:{})});
  }
  if(!lines.length)throw Error("format");
  return lines;
}

/** A cue can open a preview, never retire a fact on its own. */
export function correctionCandidate(value:string,lines:Message[]):Message|undefined{
  if(!/^\s*(?:更正|修正|纠正|更新为|改成|勘误|訂正|修正|정정|수정|correction\b|correct(?:ion)?\s*:|korrektur\b|corrección\b|correção\b|rectification\b)/iu.test(value))return;
  const tokens=(s:string)=>{
    const text=s.normalize("NFKC").toLowerCase();
    const terms=text.match(/[\p{Letter}\d_-]+/gu)??[];
    const pairs=Array.from(text.matchAll(/(?=([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2}))/gu),m=>m[1]);
    return new Set([...terms.filter(w=>w.length>2),...pairs]);
  };
  const incoming=tokens(value);
  let best:Message|undefined,score=0;
  for(const line of [...lines].reverse()){
    if(line.until||line.text.trim()===value.trim())continue;
    const before=tokens(line.text.slice(0,4000));
    const overlap=[...before].filter(w=>incoming.has(w)).length;
    const match=overlap/Math.sqrt(Math.max(1,incoming.size*before.size));
    if(overlap>=2&&match>score){score=match;best=line;}
  }
  return best;
}
