#!/usr/bin/env node
/** Seed a NEW isolated consumer lock from the full source lock and local private tarball.
 * Then run npm install --package-lock-only --offline to prune the unused closure,
 * followed by npm ci --offline --ignore-scripts --omit=dev in that consumer.
 * No global installation or network requests are performed by this script.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
const [sourceArg, stageArg, tarArg, consumerArg, ...extra] = process.argv.slice(2);
assert.ok(sourceArg&&stageArg&&tarArg&&consumerArg&&!extra.length,"usage: node scripts/experiment-headless-consumer-lock.mjs <full-source> <private-stage> <tarball> <new-consumer>");
const source=realpathSync(resolve(sourceArg)), stage=realpathSync(resolve(stageArg)), tar=realpathSync(resolve(tarArg));
const requestedConsumer=resolve(consumerArg);
const consumer=join(realpathSync(dirname(requestedConsumer)),basename(requestedConsumer));
for(const owner of [source,stage]) assert.ok(consumer!==owner&&!consumer.startsWith(owner+sep),"consumer must be separate from source and staging");
assert.ok(!lstatSync(consumer,{throwIfNoEntry:false}),"must be a new consumer");
const lock=JSON.parse(readFileSync(join(source,"package-lock.json"),"utf8"));
const p=JSON.parse(readFileSync(join(stage,"package.json"),"utf8"));
assert.equal(p.private,true);
assert.equal(p.cortexdb_experiment.profile,"agent-only");
assert.equal(p.name,"@cndoin/cortexdb-agent-local-experiment");
assert.equal(p.bin["cortexdb-agent-local-experiment"],"dist/cli.js");
assert.equal(lock.packages[""].name,p.cortexdb_experiment.base_package);
assert.equal(lock.packages[""].version,p.cortexdb_experiment.base_version);
const local="file:"+relative(consumer,tar).split("\\").join("/");
const asDependency={...lock.packages[""],name:p.name,version:p.version,bin:p.bin,dependencies:p.dependencies,optionalDependencies:p.optionalDependencies,
  resolved:local,integrity:"sha512-"+createHash("sha512").update(readFileSync(tar)).digest("base64")};
delete asDependency.devDependencies;
const manifest={name:"cortex-headless-local-experiment-consumer",version:"1.0.0",private:true,dependencies:{[p.name]:local}};
lock.name=manifest.name;lock.version=manifest.version;
lock.packages[""]={name:manifest.name,version:manifest.version,dependencies:manifest.dependencies};
lock.packages["node_modules/"+p.name]=asDependency;
mkdirSync(consumer,{recursive:false});
writeFileSync(join(consumer,"package.json"),JSON.stringify(manifest,null,2));
writeFileSync(join(consumer,"package-lock.json"),JSON.stringify(lock,null,2));
