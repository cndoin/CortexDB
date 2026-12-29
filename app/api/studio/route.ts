import { handleStudio } from "../../lib/studio-request";
export const runtime="nodejs";
export const dynamic="force-dynamic";
export async function POST(req:Request){return handleStudio(req);}
