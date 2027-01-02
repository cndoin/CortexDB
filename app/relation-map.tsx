"use client";

import type {Copy} from "./inspector-copy";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDownLeft, ArrowUpRight, Minus, Plus, Scan } from "lucide-react";
import type { Neighbourhood } from "./graph-explorer";
import type { ThemeMode } from "./theme";

type Point = { x:number; y:number };
type Box = Point & { w:number; h:number; index:number; node:Neighbourhood["center"] };
type Options = { ix:Copy; graph:Neighbourhood; zh:boolean; mode:ThemeMode; select:(id:string)=>void; highlighted:string; highlight:(id:string)=>void };

// Keep card hit areas and drawing in the same logical coordinate system.
// Large groups use numbered circles keyed to the adjacent, accessible list.
function arrange(graph: Neighbourhood, space: number) {
  const count = graph.neighbours.length;
  const dense = count > 8;
  const width = Math.max(space, dense ? 550 : count > 4 ? 565 : 238);
  const compact = width < 545;
  const height = dense ? Math.max(440, Math.ceil(count / 4) * 55) : count > 6 ? 546 : compact ? 540 : 424;
  const cx = width / 2, cy = height / 2;
  const cardWidth = Math.min(195, compact ? cx - 13 : (width - 150) / 3);
  const center: Box = { x:cx, y:cy, w:Math.min(238,compact ? width - 36 : width / 3.35), h:96, index:0, node:graph.center };
  const sideCount = Math.floor((count - 1) / 2);
  const boxes = graph.neighbours.map((node, i) => {
    const index = i + 1;
    if (dense) {
      const rows = Math.ceil(count / 4);
      const column = i % 4;
      const x = [36,96,width-96,width-36][column];
      const y = cy + (Math.floor(i / 4) - (rows - 1) / 2) * Math.min(76, (height-56) / Math.max(rows-1,1));
      return { x,y,node,index,w:44,h:44 };
    }
    const vertical = i === 0 || index === count && count % 2 === 0;
    if (vertical) return { x:cx, y:i === 0 ? 58 : height - 58, w:Math.min(width-24,compact ? 198 : 214), h:compact ? 82 : 94, index,node };
    const right = i % 2 === 1;
    const dy = compact ? 108 : sideCount === 1 ? 12 : sideCount === 2 ? 73 : 116;
    const y = compact ? cy + (right ? 1 : -1)*dy : cy + (Math.floor((i-1)/2) - (sideCount-1)/2)* (sideCount === 2 ? 2 : 1) * dy;
    const margin = compact ? 8 : Math.min(54, width*.03);
    return { x:right ? width - margin - cardWidth/2 : margin + cardWidth/2, y,w:cardWidth,h:compact?78:94,index,node };
  });
  return { width,height,dense,center,boxes };
}

function paint(ctx:CanvasRenderingContext2D, layout:ReturnType<typeof arrange>, { graph, zh, mode, highlighted, ix }:Pick<Options,"graph"|"zh"|"mode"|"highlighted"|"ix">) {
  const { width, height, dense, center, boxes } = layout;
  const night = mode === "dark";
  const ink = night ? "#eff0ff" : "#192641", surface = night ? "#292e40" : "#fff";
  const incoming = night ? "#55dac4" : "#108476", outgoing = night ? "#a4aaff" : "#5861de";
  const hint = night ? "#bdc6e2" : "#586886";
  const font = '"Segoe UI Variable", "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
  const links = new Map([center,...boxes].map(b => [b.node.id,b]));
  const direction = new Map<string,string>();
  ctx.clearRect(0,0,width,height);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  function disk(p:Point,r:number,color:string){
    ctx.beginPath(); ctx.arc(p.x,p.y,r,0,2*Math.PI); ctx.fillStyle=color; ctx.fill();
  }
  function port(b:Box, target:Point) {
    const dx=target.x-b.x, dy=target.y-b.y;
    const t = dense && b.index ? 22/Math.hypot(dx,dy) : .5/Math.max(Math.abs(dx)/b.w, Math.abs(dy)/b.h);
    return {x:b.x+t*dx,y:b.y+t*dy};
  }
  const multiplicity = new Map<string,number>();
  for (const edge of graph.edges) {
    const from=links.get(edge.from_id), to=links.get(edge.to_id);
    if (!from || !to) continue;
    const outer = from === center ? to : from;
    const color = from === center ? outgoing : incoming;
    if (!direction.has(outer.node.id)) direction.set(outer.node.id,color);
    ctx.save();
    const active = !!highlighted && highlighted === outer.node.id;
    ctx.globalAlpha = highlighted && !active ? .16 : dense && !active ? .48 : 1;
    ctx.strokeStyle=color;
    ctx.fillStyle=color;
    ctx.lineWidth = active ? 2.9 : dense ? 1.3 : 1.9;
    const order = multiplicity.get(outer.node.id) ?? 0;
    multiplicity.set(outer.node.id,order+1);
    if(from === to){
      const { x,y,w,h } = center;
      ctx.beginPath(); ctx.moveTo(x+w/2-42,y-h/2);
      ctx.bezierCurveTo(x+w/2-62,y-h/2-55,x+w/2+18,y-h/2-55,x+w/2-19,y-h/2);
      ctx.stroke();
      ctx.beginPath();ctx.moveTo(x+w/2-19,y-h/2);ctx.lineTo(x+w/2-17,y-h/2-10);ctx.lineTo(x+w/2-10,y-h/2-5);ctx.fill();
    } else {
      const dx=outer.x-center.x, dy=outer.y-center.y;
      const bend = width<545 && outer.x===center.x ? .21 : ((outer.index%2 ? 1 : -1) * (order%2 ? -1 : 1)) * (dense ? .08 : .138 + Math.min(2,Math.floor(order/2))*.085);
      const control={ x:center.x+dx*.5-dy*bend, y:center.y+dy*.5+dx*bend };
      const a=port(from,control), b=port(to,control);
      const angle=Math.atan2(b.y-control.y,b.x-control.x);
      ctx.beginPath(); ctx.moveTo(a.x,a.y); ctx.quadraticCurveTo(control.x,control.y,b.x,b.y); ctx.stroke();
      disk(a,3.8,color);
      ctx.translate(b.x,b.y);ctx.rotate(angle);
      ctx.beginPath();ctx.moveTo(0,0);ctx.lineTo(-10,-5);ctx.lineTo(-8,0);ctx.lineTo(-10,5);ctx.closePath();ctx.fill();
    }
    ctx.restore();
  }
  function ellipsize(value:string,w:number) {
    const chars=Array.from(value.slice(0,120));
    if(value.length<=120 && ctx.measureText(value).width<=w) return value;
    while (chars.length && ctx.measureText(chars.join("")+"…").width>w) chars.pop();
    return chars.join("").trimEnd()+"…";
  }
  for(const box of [...boxes,center]){
    const {x,y,w,h,node,index} = box;
    const main = index === 0, active = highlighted===node.id;
    const old = node.invalidated || node.archived;
    const tone = direction.get(node.id) ?? outgoing;
    const circle = !!index && dense;
    const left=x-w/2, top=y-h/2;
    ctx.save();
    const fill=ctx.createLinearGradient(left,top,left+w,top+h);
    fill.addColorStop(0,"#526ded"); fill.addColorStop(1,"#654bd3");
    ctx.shadowColor = main?"#5357e654":night?"#0005":"#3a48781f";
    ctx.shadowOffsetY=main?7:4; ctx.shadowBlur=main?20:13;
    ctx.beginPath();ctx.roundRect(left,top,w,h,circle?22:15);
    ctx.fillStyle=main ? fill : surface;ctx.fill();
    ctx.shadowColor="transparent";
    ctx.lineWidth=active?2.5:1.2;
    ctx.strokeStyle=active?tone:old?(night?"#f7b976":"#c88c55"):main?"#ffffff52":night?"#46506b":"#d7deee";
    if(old) ctx.setLineDash([5,4]);
    ctx.stroke();
    ctx.textBaseline="middle";
    ctx.font="600 12px "+font;
    if(circle){
      ctx.textAlign="center";ctx.fillStyle=tone;ctx.fillText(String(index),x,y);
    }else {
      const inset = w<140?9:14;
      const labelY=top+17;
      if(main) {
        disk({x:left+inset+4,y:labelY},4,"#daf6ff");
      } else {
        disk({x:left+inset+8,y:labelY},9,tone);
        ctx.textAlign="center";ctx.fillStyle=night?"#132644":"white";
        ctx.fillText(String(index),left+inset+8,labelY+.5);
      }
      ctx.textAlign="left";
      ctx.fillStyle=main?"#f5f7ff":hint;
      const label= main ? zh?"当前记忆":ix("Selected memory") : node.topic || (zh?"记忆":ix("Memory"));
      const offset=main?15:24;
      ctx.fillText(ellipsize(label,w-inset*2-offset),left+inset+offset,labelY);
      ctx.font=(main?"600 14px ":w<135?"500 12px ":"500 13px ")+font;
      ctx.fillStyle=main?"white":ink;
      const snippet=(node.content || node.id).slice(0,240).replace(/\s+/g," ").trim();
      const chars = Array.from(snippet);
      const available=w-inset*2;
      const rows = h>=90 ? 3 : 2;
      const lines:string[]=[];
      for(let row=0;row<rows && chars.length;row++){
        if(row===rows-1){
          lines.push(ellipsize(chars.join(""),available));
          break;
        }
        // Balance short paragraphs to avoid leaving a lone word on the last line.
        const remaining=ctx.measureText(chars.join("")).width;
        const ideal=remaining>available && remaining<available*(rows-row) ?
          Math.min(available,remaining/Math.ceil(remaining/available)+14) : available;
        let n=0;
        while(n<chars.length && ctx.measureText(chars.slice(0,n+1).join("")).width<=ideal)n++;
        const cut=chars.slice(0,n+1).lastIndexOf(" ");
        if(n<chars.length && cut>n*.58)n=cut;
        lines.push(chars.splice(0,Math.max(1,n)).join("").trimEnd());
        while(chars[0]===" ")chars.shift();
      }
      const lineHeight=main ? 18 : 17;
      const origin=top+28+(h-31-(lines.length-1)*lineHeight)/2;
      lines.forEach((line,index)=>ctx.fillText(line,left+inset,origin+index*lineHeight));
    }
    ctx.restore();
  }
}

export default function RelationMap(props: Options) {
  const { graph, zh, mode, select, highlighted, highlight, ix } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [space,setSpace] = useState(0);
  const [zoom,setZoom] = useState(100);
  const layout = useMemo(()=>arrange(graph,space),[graph,space]);
  useEffect(()=>{
    const el = viewport.current!;
    const observer = new ResizeObserver(()=>setSpace(el.clientWidth));
    observer.observe(el);
    setSpace(el.clientWidth);
    return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    const el=canvas.current;
    if (!el || !space) return;
    const scale = Math.min(window.devicePixelRatio || 1,2) * zoom/100;
    const ctx=el.getContext("2d");
    if(!ctx)return;
    const w=Math.round(layout.width*scale), h=Math.round(layout.height*scale);
    if(el.width!==w || el.height!==h){el.width=w;el.height=h}
    ctx.setTransform(scale,0,0,scale,0,0);
    paint(ctx,layout,{graph,zh,mode,highlighted,ix});
  },[layout,zoom,space,graph,zh,mode,highlighted,ix]);

  function hit(event: React.MouseEvent<HTMLCanvasElement>) {
    const rect=event.currentTarget.getBoundingClientRect();
    const x=(event.clientX-rect.left)*layout.width/rect.width;
    const y=(event.clientY-rect.top)*layout.height/rect.height;
    return layout.boxes.find(box=>Math.abs(box.x-x)<=box.w/2 && Math.abs(box.y-y)<=box.h/2)?.node;
  }
  function updateZoom(next:number){
    const el=viewport.current!;
    const x = (el.scrollLeft + el.clientWidth/2) * next/zoom - el.clientWidth/2;
    const y = (el.scrollTop + el.clientHeight/2) * next/zoom - el.clientHeight/2;
    setZoom(next);
    requestAnimationFrame(()=>el.scrollTo(Math.max(0,x),Math.max(0,y)));
  }
  const hovered = graph.neighbours.find(n=>n.id===highlighted);
  return <div className="ix-map">
    <div className="ix-map-tools">
      <div className="ix-key"><span><ArrowDownLeft size={16}/>{zh?"传入":ix("Incoming")}</span><span><ArrowUpRight size={16}/>{zh?"传出":ix("Outgoing")}</span></div>
      <div className="ix-map-zoom">
        <button type="button" aria-label={zh?"缩小关系图":ix("Zoom out")} disabled={zoom===100} onClick={()=>updateZoom(zoom-50)}><Minus size={16}/></button>
        <span aria-live="polite">{zoom}%</span>
        <button type="button" aria-label={zh?"放大关系图":ix("Zoom in")} disabled={zoom===200} onClick={()=>updateZoom(zoom+50)}><Plus size={16}/></button>
        <button type="button" aria-label={zh?"重置缩放":ix("Reset zoom")} title={zh?"重置缩放":ix("Reset zoom")} disabled={zoom===100} onClick={()=>updateZoom(100)}><Scan size={16}/></button>
      </div>
    </div>
    <div ref={viewport} data-testid="graph-map-viewport" tabIndex={0} role="region"
      aria-label={zh?"可滚动关系图":ix("Scrollable relation map")} className="ix-map-viewport">
      <canvas ref={canvas} aria-hidden="true"
        style={{width:space ? layout.width*zoom/100 : "100%",height:layout.height*zoom/100,cursor:hovered?"pointer":"default"}}
        title={hovered ? hovered.content || hovered.id : undefined}
        onMouseMove={e=>highlight(hit(e)?.id ?? "")} onMouseLeave={()=>highlight("")}
        onClick={e=>{const node=hit(e);if(node)select(node.id)}} />
    </div>
    <p>{zh?"点击编号记忆继续探索。虚线表示已失效或归档，箭头指向关系的目标。":ix("Select a numbered memory to explore. Dashed outlines mark invalidated or archived memories. Arrows point to the target.")}</p>
  </div>;
}
