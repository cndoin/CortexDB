// Check whether git can supply stored credentials for github.com.
import { spawnSync } from "node:child_process";

const result = spawnSync("git", ["credential", "fill"], {
  input: "protocol=https\nhost=github.com\n\n",
  encoding: "utf8",
  shell: false,
});

const out = `${result.stdout ?? ""}`;
const hasUsername = /^username=.+/m.test(out);
const hasPassword = /^password=.+/m.test(out);

console.log(`status: ${result.status}`);
console.log(`has username: ${hasUsername}`);
console.log(`has password: ${hasPassword}`);
if (result.stderr) console.log(`stderr: ${result.stderr.trim().slice(0, 200)}`);
if (hasUsername) console.log(`username: ${/^username=(.+)$/m.exec(out)?.[1]}`);
