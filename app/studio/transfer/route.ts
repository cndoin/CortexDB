import {handleTransfer} from "../../lib/studio-transfer";
export const runtime="nodejs";
export const dynamic="force-dynamic";
// Keep the streamed, explicitly bounded upload outside Next's proxy body clone.
export async function POST(request:Request){return handleTransfer(request);}
