import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { isValidAgentGroupName } from "../cli/memory-group-name.js";

/** Guard against accidental local symlink/hardlink aliasing in managed group
 * stores. Same-OS-account hostile processes are outside this threat model.
 * Missing directories/files are allowed; creation remains the engine's job. */
export function assertAgentGroupLocation(path: string, group: string): void {
  if (!isValidAgentGroupName(group) || !isAbsolute(path) || resolve(path) !== path ||
      basename(path) !== "memory.db" || basename(dirname(path)) !== group ||
      basename(dirname(dirname(path))) !== "shared" ||
      basename(dirname(dirname(dirname(path)))) !== ".cortexdb") {
    throw new Error("Invalid managed Agent group database path");
  }
  const directory = dirname(path);
  for (const item of [dirname(dirname(directory)), dirname(directory), directory]) {
    const info = lstatSync(item,{throwIfNoEntry:false});
    if (info && (!info.isDirectory() || info.isSymbolicLink())) {
      throw new Error("Managed Agent group directory is not a regular directory");
    }
  }
  for (const item of [path,path+"-wal",path+"-shm",path+"-journal"]) {
    const info = lstatSync(item,{throwIfNoEntry:false});
    if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) {
      throw new Error("Managed Agent group database or sidecar is aliased or not a regular file");
    }
  }
}
