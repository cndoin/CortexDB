export function Mark(){
  return <svg width="33" height="33" viewBox="0 0 36 36" fill="none" aria-hidden="true">
    <defs><linearGradient id="cd-mark" x1="0" y1="1" x2="1" y2="0"><stop stopColor="#4554f5"/><stop offset="1" stopColor="#9782ff"/></linearGradient></defs>
    <rect x="1" y="1" width="34" height="34" rx="10" fill="url(#cd-mark)"/>
    {[0,60,120].map(angle=><ellipse key={angle} cx="18" cy="18" rx="11.4" ry="5.1" stroke="white" strokeWidth="1.7" transform={"rotate("+angle+" 18 18)"}/>)}
  </svg>;
}
