import {isAbsolute,join,resolve} from "node:path";
import {lstatSync,realpathSync} from "node:fs";
import {parseUniqueJson} from "../sdk/unique-json.js";
import {readBoundedFile} from "../ingest/bounded-file.js";

const settings={
  codex:["CODEX_HOME","config.toml"],
  "claude-code":["CLAUDE_CONFIG_DIR",".claude.json"],
  gemini:["GEMINI_CLI_HOME",".gemini","settings.json"],
} as const;
type Supported=keyof typeof settings;
export type LaunchProfile={name:string;targets:Supported[];overrides:Record<string,string>};

/** Resolved once by the person starting Studio. Apps may send an alias, never
 * a path, environment binding, executable or arbitrary command. Each alias
 * is restricted to the clients explicitly listed in the local file. */
export function readLaunchProfiles(file:string):LaunchProfile[]{
  const path=resolve(file);
  if(!lstatSync(path).isFile())throw Error("Profile map must be a regular file");
  const entries=parseUniqueJson(readBoundedFile(path,32*1024,"Profile map exceeds 32 KiB").toString("utf8"));
  if(!entries||typeof entries!=="object"||Array.isArray(entries)||!Object.keys(entries).length||Object.keys(entries).length>12)
    throw Error("Provide 1–12 named profile sets");
  const seen=new Set<string>();
  return Object.entries(entries).map(([name,roots])=>{
    if(!/^[a-z][a-z0-9-]{0,31}$/.test(name)||name==="default"||!roots||typeof roots!=="object"||Array.isArray(roots)||!Object.keys(roots).length)
      throw Error("Invalid profile name or client list");
    const targets:Supported[]=[],overrides:Record<string,string>={};
    for(const [client,root] of Object.entries(roots)){
      if(!Object.hasOwn(settings,client)||typeof root!=="string"||!isAbsolute(root)||root.trim()!==root||
        !lstatSync(root).isDirectory())throw Error("Provide existing absolute profile roots for codex, claude-code or gemini");
      const key=client as Supported;
      const [variable,...tail]=settings[key],canonical=realpathSync(root);
      const config=join(canonical,...tail);
      const info=lstatSync(config,{throwIfNoEntry:false});
      if(info&&(!info.isFile()||info.nlink>1||realpathSync(config)!==config))
        throw Error("A profile references an aliased configuration");
      const fingerprint=process.platform==="win32"?config.toLowerCase():config;
      if(seen.has(fingerprint))throw Error("Two named profiles resolve to the same client configuration");
      seen.add(fingerprint);
      targets.push(key);overrides[variable]=canonical;
    }
    return {name,targets,overrides};
  });
}
