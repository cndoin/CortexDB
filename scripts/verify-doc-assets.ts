/** Local checks only. The release tag may not exist until after this gate passes. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const required = {
  studio: ["agents", "chats", "edit", "en", "list", "map", "mobile", "night", "transfer"]
    .map(name => "studio-" + name + ".png"),
  inspector: [
    "graph-en", "graph-zh", "graph-dark", "graph-mobile", "retrieval-zh", "overview-zh",
    "context-zh", "comparison-zh", "timeline-zh", "commits-zh", "diff-zh", "conflicts-zh",
    "verify-zh", "benchmark-zh", "portability-zh", "policies-zh", "candidates-zh", "models-zh",
    "tokens-zh", "database-zh", "sharing-zh", "matrix-zh",
  ].map(name => name + ".png"),
};

function checkGallery(root: string, gallery: keyof typeof required, version: string, problems: string[]) {
  const folder = "docs/images/" + gallery;
  const location = join(root, folder);
  const manifest = folder + "/manifest.json";
  type Shot = { file: string; width: number; height: number; sha256: string };
  let data: { version: string; images: Shot[] };
  const files = new Set<string>();
  try {
    data = JSON.parse(readFileSync(join(root, manifest), "utf8"));
    if (!Array.isArray(data?.images)) throw Error("missing images array");
  } catch {
    problems.push(manifest + " is missing or malformed");
    return files;
  }
  if (data.version !== version) problems.push(manifest + " must match package version " + version);
  // Directory entries give the actual case on both Windows and Linux.
  const pngs = new Set(readdirSync(location, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.png$/i.test(entry.name)).map(entry => entry.name));
  for (const shot of data.images) {
    if (!shot || typeof shot.file !== "string" || !pngs.has(shot.file)) {
      problems.push(manifest + " lists a missing or invalid PNG: " + String(shot?.file));
      continue;
    }
    const path = folder + "/" + shot.file;
    if (files.has(path)) problems.push(manifest + " repeats " + shot.file);
    files.add(path);
    const bytes = readFileSync(join(root, path));
    if (createHash("sha256").update(bytes).digest("hex") !== shot.sha256) problems.push(path + " SHA-256 mismatch");
    if (bytes.length < 45 || bytes.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
        bytes.toString("hex", bytes.length - 12) !== "0000000049454e44ae426082") {
      problems.push(path + " is not a complete PNG");
    } else if (bytes.readUInt32BE(16) !== shot.width || bytes.readUInt32BE(20) !== shot.height ||
               shot.width <= 0 || shot.height <= 0) {
      problems.push(path + " dimensions disagree with " + manifest);
    }
  }
  for (const file of new Set([...pngs, ...required[gallery]])) {
    if (!files.has(folder + "/" + file)) problems.push(manifest + " needs an entry and file for " + file);
  }
  return files;
}

// Accept the two image formats used in the READMEs, excluding code and comments.
function embeddedImages(text: string) {
  const visible = text.replace(/<!--[\s\S]*?-->/g, "").replace(/^```[\s\S]*?^```/gm, "");
  const images = new Set<string>();
  for (const [, src] of visible.matchAll(/!\[[^\]]*]\(\s*<?([^\s)>]+)/g)) images.add(src);
  for (const [, src] of visible.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']?([^\s"'>]+)/gi)) images.add(src);
  return images;
}

/** Check visitor-facing pages only. Versioned experiment archives keep their original links. */
export function verifyDocAssets(root: string, version: string): string[] {
  const problems: string[] = [];
  const images = new Set([...checkGallery(root, "studio", version, problems),
    ...checkGallery(root, "inspector", version, problems)]);
  const releases = "https://github.com/cndoin/CortexDB/releases/";
  const download = releases + "download/v" + version + "/";
  const zip = download + "CortexDB-Studio-" + version + ".zip";
  const windows = download + "CortexDB-Studio-" + version + "-windows-x64.zip";
  const tgz = download + "cndoin-cortexdb-" + version + ".tgz";
  const tag = releases + "tag/v" + version;
  const pages = ["README.md", "README.zh-CN.md", "TECHNICAL_REFERENCE.md", "TECHNICAL_REFERENCE.zh-CN.md",
    "docs/index.md", "docs/quick-start.md", "docs/studio.zh-CN.md", "docs/device-migration.md",
    "docs/agent-quickstart.zh-CN.md", "docs/agent-group-management.zh-CN.md", "docs/agent-compatibility-checklist.md",
    "docs/windows-studio.md", "docs/runtime-stability-probe.md", "docs/inspector-ux-principles.md"];
  for (const page of pages) {
    const issue = (message: string) => problems.push(page + ": " + message);
    const path = join(root, page);
    if (!existsSync(path)) { issue("missing guide"); continue; }
    const text = readFileSync(path, "utf8");
    for (const [link] of text.matchAll(/https:\/\/github\.com\/cndoin\/CortexDB\/releases\/(?:tag|download)\/[\w./-]+/g)) {
      const url = link.replace(/\.$/, "");
      if (url === tag || url === windows || url === zip || url === tgz) continue;
      if (!url.startsWith(download) || /\.(zip|tgz)\b/i.test(url)) issue("outdated release link " + url);
    }
    for (const [, badge] of text.matchAll(/img\.shields\.io\/badge\/release-v([\w.-]+)-[\w]+/g)) {
      if (badge !== version) issue("outdated release badge " + badge);
    }
    for (const [asset] of text.matchAll(/(?:CortexDB-Studio-[\w.-]+\.zip|cndoin-cortexdb-[\w.-]+\.tgz)/g)) {
      if (!windows.endsWith("/" + asset) && !zip.endsWith("/" + asset) && !tgz.endsWith("/" + asset)) issue("outdated filename " + asset);
    }
    for (const [, branch] of text.matchAll(/git clone --branch (v[\w.-]+)/g)) {
      if (branch !== "v" + version) issue("outdated checkout " + branch);
    }
    if (page === "docs/runtime-stability-probe.md") {
      for (const [, expected] of text.matchAll(/^\s*(\d+\.\d+\.\d+[\w.-]*)\s+\d+\s*$/gm)) {
        if (expected !== version) issue("outdated probe package version " + expected);
      }
    }
    const embeds = embeddedImages(text);
    for (const src of embeds) {
      if (src.startsWith("https://img.shields.io/badge/") || src === "https://github.com/cndoin/CortexDB/actions/workflows/ci.yml/badge.svg") continue;
      const local = page.startsWith("docs/") ? "docs/" + src : src;
      if (!images.has(local)) issue("image outside the current Studio and Inspector manifests: " + src);
    }
    if (!page.startsWith("README")) continue;
    if (/\bnpx cortexdb\b|npm install -g(?: --ignore-scripts)? cortexdb\b/.test(text)) {
      issue("unscoped package belongs to another project");
    }
    for (const expected of [tag, zip, windows, "npm install -g --ignore-scripts " + tgz, "npm install --ignore-scripts " + tgz,
      "cortexdb studio --manage-agents", "cortexdb ui", "docs/device-migration.md"]) {
      if (!text.includes(expected)) issue("missing " + expected);
    }
    if (/screenshots\/|docs\/images\/(?!studio\/|inspector\/)/i.test(text)) issue("legacy screenshot reference");
    const english = page === "README.md";
    for (const image of ["studio/studio-chats.png", "studio/studio-transfer.png",
      english ? "studio/studio-en.png" : "studio/studio-map.png",
      english ? "inspector/graph-en.png" : "inspector/graph-zh.png"]) {
      if (!embeds.has("docs/images/" + image)) issue("missing embedded image docs/images/" + image);
    }
    for (const [, link] of text.matchAll(/\]\(([^)\s#]+)/g)) {
      if (!/^[a-z]+:/i.test(link) && !existsSync(join(root, link))) issue("missing local link " + link);
    }
  }
  return [...new Set(problems)];
}
