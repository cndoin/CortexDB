import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function writeGallery(folder) {
  const {version}=JSON.parse(readFileSync(new URL("../package.json",import.meta.url)));
  const images = readdirSync(folder).filter(file=>file.endsWith(".png")).sort().map(file=>{
    const bytes=readFileSync(join(folder,file));
    return { file,width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20),
      sha256:createHash("sha256").update(bytes).digest("hex") };
  });
  writeFileSync(join(folder,"manifest.json"),JSON.stringify({version,images},null,2)+"\n");
}
