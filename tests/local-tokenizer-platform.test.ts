import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareTokenizer } from "../src/engine/local-tokenizer.js";
import { loadNeuralEmbedder, supportsNativeNeuralRuntime } from "../src/engine/embedder.js";

const model=fileURLToPath(new URL("../models/Xenova/all-MiniLM-L6-v2/",import.meta.url));
const pairs:[string,number[]][]=[
  ["Quartz",[20971]],
  ["Invoice schemas",[1999,6767,6610,8040,28433,2015]],
  ["[CLS] café 中文",[101,7668,1746,1861]],
  ["Hello, world!",[7592,1010,2088,999]],
  ["",[]],
];

test("configured tokenizer matches fixed local token IDs, independent of native inference",async()=>{
  const {Tokenizer}=await import("@huggingface/tokenizers");
  const oracle=new Tokenizer(JSON.parse(readFileSync(join(model,"tokenizer.json"),"utf8")),
    JSON.parse(readFileSync(join(model,"tokenizer_config.json"),"utf8")));
  const old=process.env.CORTEXDB_TOKENIZER_PATH;
  const fixture=mkdtempSync(join(tmpdir(),"cortex-tokenizer-retry-"));
  try{
    process.env.CORTEXDB_TOKENIZER_PATH=model;
    const count=await prepareTokenizer();assert.ok(count);
    for(const [text,ids] of pairs){
      assert.deepEqual(oracle.encode(text,{add_special_tokens:false}).ids,ids);
      assert.equal(count(text),ids.length);
    }
    // Native-supported hosts also compare every ID with the previous
    // Transformers.js wrapper; Intel has the same independent fixed oracle
    // without trying to import the missing ONNX binding.
    if(supportsNativeNeuralRuntime()){
      const {AutoTokenizer}=await import("@huggingface/transformers");
      const previous=await AutoTokenizer.from_pretrained(model,{local_files_only:true});
      for(const [text,ids] of pairs)assert.deepEqual(previous.encode(text,{add_special_tokens:false}),ids);
    }
    // A configured tokenizer is not silently converted into an estimate.
    // Failed load remains retryable once the required local files exist.
    process.env.CORTEXDB_TOKENIZER_PATH=fixture;
    await assert.rejects(async()=>{await prepareTokenizer();});
    for(const name of ["tokenizer.json","tokenizer_config.json"])copyFileSync(join(model,name),join(fixture,name));
    const retry=await prepareTokenizer();assert.ok(retry);
    for(const [text,ids] of pairs)assert.equal(retry(text),ids.length);
  }finally{
    if(old===undefined)delete process.env.CORTEXDB_TOKENIZER_PATH;
    else process.env.CORTEXDB_TOKENIZER_PATH=old;
    rmSync(fixture,{recursive:true,force:true});
  }
});

test("native neural capability declares Intel macOS unsupported by bundled ONNX and never mislabels lexical fallback",async()=>{
  assert.equal(supportsNativeNeuralRuntime("darwin","x64"),false);
  for(const [platform,arch] of [["darwin","arm64"],["linux","x64"],["win32","x64"]]) {
    assert.equal(supportsNativeNeuralRuntime(platform,arch),true);
  }
  if(!supportsNativeNeuralRuntime())await assert.rejects(
    loadNeuralEmbedder({allowRemote:false}),/Local ONNX neural embeddings unavailable on Intel macOS/);
});
