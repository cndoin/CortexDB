import {isAgentId, type AgentId} from "../memory-group-model";
import {parseUniqueJson} from "../../src/sdk/unique-json";

export type Sender = AgentId | "me" | "mcp";
export type Line = {author: Sender; text: string};
export type Message = Line & {id:string; at:string; saved:boolean};
export type ThreadState = "inbox"|"archive"|"trash";
export interface Thread {
  id:string; title:string; pinned:boolean; state:ThreadState; version:number;
  at:string; count:number; preview:string; authors:Sender[];
}
export const isSender=(id:unknown):id is Sender=>id==="me"||id==="mcp"||isAgentId(id);
export const newId=()=>crypto.randomUUID();
export const maxLines=250;
export const maxText=16_000;
export const maxBytes=768*1024;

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
  if(!raw.trim()||new TextEncoder().encode(raw).length>maxBytes)throw Error("size");
  const src=raw.replace(/^\uFEFF/,"");
  if(format==="txt"){
    if(src.trim().length>maxText)throw Error("size");
    if(!validText(src))throw Error("format");
    return [{author:"me",text:src.trim()}];
  }
  const parsed=format==="jsonl"?src.split(/\r?\n/).filter(s=>s.trim()).map(parseUniqueJson):parseUniqueJson(src);
  const records=Array.isArray(parsed)?parsed:visible(parsed)?parsed.messages:null;
  if(!Array.isArray(records))throw Error("format");
  const lines:Line[]=[];
  for(const row of records){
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
    if(text.length>maxText||lines.length>=maxLines)throw Error("size");
    const author=role==="user"||role==="human"?"me":isAgentId(msg.author)?msg.author:msg.author==="mcp"?"mcp":agent;
    lines.push({author,text});
  }
  if(!lines.length)throw Error("format");
  return lines;
}
