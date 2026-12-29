"use client";
import {useEffect,useRef,type ReactNode,type CSSProperties,type ComponentType} from "react";
import {X, Sparkle, Command, AudioLines, Sun, Cloud, Orbit, Hexagon, Zap, Workflow, Sparkles, Waypoints, Aperture, Box, Telescope, Diamond, Bot} from "lucide-react";
import {agentLabel,type AgentId} from "../memory-group-model";
import {colors, members,type Space} from "./spaces";
import type {Sender} from "./model";
import type {Translate} from "./languages";

export function Mark(){
  return <svg width="33" height="33" viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <defs><linearGradient id="cd-mark" x1="0" y1="1" x2="1" y2="0"><stop stopColor="#4554f5"/><stop offset="1" stopColor="#9782ff"/></linearGradient></defs>
    <rect x="1" y="1" width="34" height="34" rx="10" fill="url(#cd-mark)"/>
    {[0,60,120].map(angle=><ellipse key={angle} cx="18" cy="18" rx="11.4" ry="5.1" stroke="white" strokeWidth="1.7" transform={"rotate("+angle+" 18 18)"}/>)}
  </svg>;
}

type Glyph=ComponentType<{size:number;strokeWidth:number;fill?:string}>;
const images:Partial<Record<Sender,[string,Glyph]>>={
 codex:["#232937",Hexagon],"claude-code":["#d66e46",Sun], "claude-desktop":["#d66e46",Sun],
 "minimax-code":["#ef536a",AudioLines],"deepseek-harness":["#3479f6",Cloud],gemini:["#4674f3",Sparkle],
 "kimi-code":["#192234",Command],workbuddy:["#556dff",Sparkles],pi:["#8f51cb",Aperture],
 "zcode":["#337be8",Zap],openclaw:["#e84d48",Bot],hermes:["#c08741",Telescope],
 cursor:["#171d27",Box],antigravity:["#338954",Orbit],"qwen-code":["#745bd7",Diamond],
 mcp:["#687995",Workflow],me:["#5e61dd",Waypoints]
};
export const nameOf=(id:Sender,t:Translate)=>id==="me"?t("me"):id==="mcp"?"MCP":agentLabel(id);
export function Avatar({id,size=30}:{id:Sender;size?:number}){
  const [color,Icon]=images[id]??[colors[id.length%colors.length],null];
  return <span className="st-avatar" style={{"--tone":color,width:size,height:size,fontSize:size*.39} as CSSProperties} aria-hidden="true">
    {Icon?<Icon size={Math.round(size*.62)} strokeWidth={2.15} fill={id==="gemini"?"white":"none"}/>:agentLabel(id as AgentId).slice(0,2).toUpperCase()}
  </span>;
}
export function Stack({ids,size=24,max=4}:{ids:Sender[];size?:number;max?:number}){
  return <span className="st-stack">{ids.slice(0,max).map(id=><Avatar key={id} id={id} size={size}/>)}{ids.length>max&&<small>+{ids.length-max}</small>}</span>;
}
export function SpaceIcon({space}:{space:Space}){
  return <span className="st-space-icon" style={{"--tone":colors[space.color]} as CSSProperties}><Orbit size={17}/></span>;
}
export function People({space}:{space:Space}){
  return <span className="st-people"><Stack ids={members(space)}/>{space.label}</span>;
}
export function IconButton({label,action,children,active,disabled,extra=""}:{label:string;action:()=>void;children:ReactNode;active?:boolean;disabled?:boolean;extra?:string}){
  return <button type="button" disabled={disabled} className={"st-icon "+extra} aria-label={label} title={label} aria-pressed={active}
    onClick={action}>{children}</button>;
}
export function Dialog({title,close,t,children,wide=false,busy=false}:{title:string;close:()=>void;t:Translate;children:ReactNode;wide?:boolean;busy?:boolean}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{const d=ref.current!;d.showModal();return()=>d.close();},[]);
  return <dialog ref={ref} className={"st-dialog"+(wide?" st-wide":"")} aria-label={title}
    onCancel={event=>{event.preventDefault();if(!busy)close();}}>
    <div className="st-dhead"><h2>{title}</h2><IconButton label={t("close")} action={close} disabled={busy}><X size={18}/></IconButton></div>
    {children}
  </dialog>;
}
export function download(filename:string,text:string) {
  const a=document.createElement("a"),url=URL.createObjectURL(new Blob([text],{type:"application/json;charset=utf-8"}));
  a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),2000);
}
