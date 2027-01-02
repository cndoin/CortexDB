import {createContext,useContext} from "react";
import type {AgentId, MemoryGroupStatus} from "../memory-group-model";
import type {Language,Translate} from "./languages";
import type {Space} from "./spaces";

export type View="inbox"|"pinned"|"archive"|"trash"|"network"|"agents";
export type Location={view:View;group:string};
export type StudioState={
  lang:Language;t:Translate; spaces:Space[];stores:string[]; active:string;focusSpace:(id:string)=>void;
  profile:string;selectProfile:(name:string)=>Promise<void>;
  baseGroup:string|null;sample:boolean;token:string;status:MemoryGroupStatus|null;manager:boolean;readOnly:boolean;portable:boolean;
  restoreSpaces:(incoming:Space[])=>boolean;
  setStatus:(snapshot:MemoryGroupStatus,token:string)=>void;
  notify:(text:string)=>void;error:(e:unknown)=>void;copy:(text:string)=>void;
  save:(space:Space)=>boolean;remove:(name:string)=>boolean;
  edit:(space?:Space)=>void;setup:(agent:AgentId,space?:Space)=>void;
  connect:()=>void;access:(space:Space)=>void;go:(view:View,group?:string)=>void;
}
export const StudioContext=createContext<StudioState|null>(null);
export function useStudio(){const s=useContext(StudioContext);if(!s)throw Error("Studio missing");return s;}
