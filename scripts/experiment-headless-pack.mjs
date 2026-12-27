#!/usr/bin/env node
/**
 * LOCAL EXPERIMENT ONLY. Derive a private agent-only package staging directory
 * from an explicitly built source directory. Never writes to the source,
 * changes the normal package manifest, installs globally, or publishes.
 */
import assert from "node:assert/strict";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

const [sourceArg, outArg, ...extra] = process.argv.slice(2);
assert.ok(sourceArg && outArg && !extra.length,"usage: node scripts/experiment-headless-pack.mjs <built-source> <new-staging-dir>");
const source = realpathSync(resolve(sourceArg));
const requestedOut = resolve(outArg);
const out = join(realpathSync(dirname(requestedOut)),basename(requestedOut));
assert.ok(out !== source && !out.startsWith(source + sep),"staging directory must be separate from the source");
assert.ok(!lstatSync(out,{throwIfNoEntry:false}),"staging directory must not exist");
const full = JSON.parse(readFileSync(join(source,"package.json"),"utf8"));
assert.equal(full.name,"@cndoin/cortexdb");
assert.ok(existsSync(join(source,"dist","cli.js")),"source must be built");
const keep = ["@modelcontextprotocol/client","@modelcontextprotocol/sdk","@modelcontextprotocol/server","better-sqlite3"];
const optional = ["better-sqlite3-multiple-ciphers","usearch"];
const pick = (object, keys) => Object.fromEntries(keys.map(key => {
  assert.ok(object[key], "missing expected locked dependency "+key);
  return [key,object[key]];
}));
const manifest = {
  name:"@cndoin/cortexdb-agent-local-experiment",version:full.version,private:true,
  description:"LOCAL EXPERIMENT ONLY: CortexDB agent transport without Inspector, neural/tokenizer models or rich document capture.",
  engines:full.engines,type:full.type,license:full.license,
  bin:{"cortexdb-agent-local-experiment":full.bin.cortexdb},exports:full.exports,
  files:["dist","README.md","LICENSE","HEADLESS-EXPERIMENT.json"],
  dependencies:pick(full.dependencies,keep),
  optionalDependencies:pick(full.optionalDependencies,optional),
  cortexdb_experiment:{profile:"agent-only",publishable:false,base_package:full.name,base_version:full.version,requiresFullPackage:["ui","neural embeddings","model tokenizer","rich document capture","unlisted CLI commands"]},
};
mkdirSync(out,{recursive:false});
cpSync(join(source,"dist"),join(out,"dist"),{recursive:true});
cpSync(join(source,"LICENSE"),join(out,"LICENSE"));
writeFileSync(join(out,"package.json"),JSON.stringify(manifest,null,2)+"\n");

const allowed = [
  "install","init","init-rules","doctor","mcp-config","mcp","serve","db-check",
  "help","--help","-h","version","--version","-v",
];
const headlessProfile = `
export const headlessCommands = new Set(${JSON.stringify(allowed)});
export const headlessCapabilities = Object.freeze({
  core_mcp:true,core_rest:true,inspector_ui:false,neural_embeddings:false,model_tokenizer:false,rich_document_capture:false,
});
export function headlessGuard(env = process.env) {
  const neural = env.CORTEXDB_NEURAL;
  if ((neural !== undefined && neural !== "" && neural !== "0") ||
      ["CORTEXDB_TOKENIZER_PATH","CORTEXDB_EMBEDDING_MODEL","CORTEXDB_EMBEDDING_DEVICE","CORTEXDB_EMBEDDING_DTYPE","CORTEXDB_MODEL_DIR"]
      .some(key => Boolean(env[key]))) {
    throw new Error("LOCAL AGENT-ONLY EXPERIMENT: neural embeddings and model tokenizers are unavailable; use the full CortexDB package.");
  }
}
`;
writeFileSync(join(out,"dist","headless-profile.js"),headlessProfile);

function replaceExactlyOnce(text, needle, replacement) {
  assert.equal(text.split(needle).length,2,"compiled source marker changed: "+needle);
  return text.replace(needle,replacement);
}
const cliPath = join(out,"dist","cli","main.js");
let cli = readFileSync(cliPath,"utf8");
cli = replaceExactlyOnce(cli,'import { createInstallAudit } from "./install-audit.js";',
  'import { createInstallAudit } from "./install-audit.js";\nimport { headlessCommands, headlessGuard, headlessCapabilities } from "../headless-profile.js";');
cli = replaceExactlyOnce(cli,"export async function run(argv) {\n    const args = parseArgs(argv);",
  'export async function run(argv) {\n    const args = parseArgs(argv);\n    if (!headlessCommands.has(args.command)) fail("LOCAL AGENT-ONLY EXPERIMENT: command excluded; use the full CortexDB package.");\n    if (args.command !== "doctor") { try { headlessGuard(); } catch (error) { fail(error.message); } }');
cli = replaceExactlyOnce(cli,'line(bold("cortexdb install"));',
  'line(bold("cortexdb install"));\n    line(dim("  profile: LOCAL AGENT-ONLY EXPERIMENT; not the full package"));');
cli = replaceExactlyOnce(cli,'line(bold("cortexdb doctor"));',
  'line(bold("cortexdb doctor"));\n        line(dim("  profile: LOCAL AGENT-ONLY EXPERIMENT (UI/neural/tokenizer/rich capture excluded)"));');
cli = replaceExactlyOnce(cli,"const checks = [];\n    const serverExists",
  'const checks = [];\n    try { headlessGuard(); checks.push({id:"headless_profile",name:"agent-only profile",ok:true,status:"ready",reason:"agent_only_profile",detail:"Local experiment, not the full package"}); } catch(error) { process.exitCode=1; checks.push({id:"headless_profile",name:"agent-only profile",ok:false,status:"not_ready",reason:"headless_feature_unavailable",detail:error.message}); }\n    const serverExists');
cli = replaceExactlyOnce(cli,'schema_version: 1, command: "doctor", status, exit_code: exitCode,',
  'schema_version: 1, command: "doctor", status, exit_code: exitCode, package_profile:"agent-only-local-experiment", included_features:headlessCapabilities,');
const helpStart=cli.indexOf("function helpCommand() {");
const helpEnd=cli.indexOf("// ---------------------------------------------------------------------------- main",helpStart);
assert.ok(helpStart>=0 && helpEnd>helpStart,"compiled help marker changed");
cli=cli.slice(0,helpStart)+
  'function helpCommand() {\n    line("LOCAL AGENT-ONLY EXPERIMENT (not a release)");\n    line("Commands: install, init-rules, doctor, mcp-config, mcp, serve, db-check, help, version");\n    line("Inspector, neural embeddings, model tokenizer, rich document capture and other CLI commands require the full package.");\n}\n'+
  cli.slice(helpEnd);
writeFileSync(cliPath,cli);
const serverPath = join(out,"dist","mcp","server.js");
let server = readFileSync(serverPath,"utf8");
server = replaceExactlyOnce(server,'import { prepareTokenizer } from "../engine/local-tokenizer.js";',
  'import { prepareTokenizer } from "../engine/local-tokenizer.js";\nimport { headlessGuard } from "../headless-profile.js";\nheadlessGuard();');
writeFileSync(serverPath,server);

// Preserve explicit protection if an advanced caller somehow reaches the
// unexported neural helpers directly instead of starting the guarded server.
const embedderPath=join(out,"dist","engine","embedder.js");
const embedder=readFileSync(embedderPath,"utf8");
writeFileSync(embedderPath,replaceExactlyOnce(embedder,'const transformers = await import("@huggingface/transformers");',
  'throw new Error("LOCAL AGENT-ONLY EXPERIMENT: neural embeddings require the full package.");\n    const transformers = await import("@huggingface/transformers");'));
const tokenizerPath=join(out,"dist","engine","local-tokenizer.js");
const tokenizer=readFileSync(tokenizerPath,"utf8");
writeFileSync(tokenizerPath,replaceExactlyOnce(tokenizer,'const { AutoTokenizer } = await import("@huggingface/transformers");',
  'throw new Error("LOCAL AGENT-ONLY EXPERIMENT: model tokenizer requires the full package.");\n                const { AutoTokenizer } = await import("@huggingface/transformers");'));

// Never ship misleading original maps for patched files or advertise removed
// UI/model source. Preserve unchanged compiled storage and MCP logic.
for(const path of [cliPath,serverPath,embedderPath,tokenizerPath]) rmSync(path+".map",{force:true});
writeFileSync(join(out,"README.md"),[
  "# CortexDB agent-only local experiment (not a release)",
  "", "This private tarball has a distinct experimental package name and executable, and is only for an isolated local consumer. The ordinary full CortexDB package is unchanged.",
  "",
  "Supported experiment scope: local core MCP configuration/installation, MCP stdio, REST, and db-check. Plain text memory import via MCP remains separate from rich document capture.",
  "",
  "Not included: Inspector UI, ONNX or Hugging Face neural models, model tokenizer, PDF/DOCX/HTML rich capture, OCR, model install, or other unlisted CLI commands. Use the full package for those functions. The source package's optional SQLite cipher and usearch packages are retained; this experiment does not establish their full cross-platform performance or compatibility.",
  "",
  "Only use the cortexdb-agent-local-experiment executable under a separate scratch prefix/project. Do not publish, install globally (even under its independent name), use as a default dependency, or replace a normal CortexDB installation. Never register it into a real profile already using the full CortexDB server.",
].join("\n"));
const evidence = {
  profile:"agent-only-local-experiment",packageName:manifest.name,executable:Object.keys(manifest.bin)[0],sourceManifestSha256:createHash("sha256").update(readFileSync(join(source,"package.json"))).digest("hex"),
  baseVersion:full.version,allowedCommands:allowed,declaredDependencies:keep,optionalDependencies:optional,
  omittedDependencies:Object.keys(full.dependencies).filter(key=>!keep.includes(key)),
  changedArtifactFiles:["dist/cli/main.js","dist/mcp/server.js","dist/engine/embedder.js","dist/engine/local-tokenizer.js","dist/headless-profile.js"],
};
writeFileSync(join(out,"HEADLESS-EXPERIMENT.json"),JSON.stringify(evidence,null,2)+"\n");
console.log(JSON.stringify(evidence));
