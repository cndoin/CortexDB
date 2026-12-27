import {MemoryService} from '../dist/storage/service.js';
import {eraseFacts,readErasedIds} from '../dist/storage/erase.js';
import {openDatabase} from '../dist/storage/database-connection.js';
import {spawnSync,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash,randomBytes} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,mkdtempSync,mkdirSync,chmodSync,lstatSync,symlinkSync,linkSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
// Independent, disposable Linux non-root operational probe. No user data, files,
 // credentials or network calls. Requires npm run build:cli and the optional
 // native whole-file SQLite cipher driver to be present in the environment.
if (process.platform !== 'linux' || process.getuid?.() === 0) {
  throw new Error('Run this filesystem permission probe as a non-root Linux user.');
}
const root=mkdtempSync(join(tmpdir(),'cortex-final-durable-'));
const checkout=fileURLToPath(new URL('../',import.meta.url));
let testedCommit=null;
try {testedCommit=execFileSync('git',['rev-parse','HEAD'],{cwd:checkout,encoding:'utf8'}).trim();}catch {}
const redact=value=>String(value).replaceAll(root,'[fixture]').replaceAll(checkout,'[checkout]/').replace(/\.cortexdb-[a-zA-Z0-9]+/g,'.cortexdb-[stage]');
const cli=fileURLToPath(new URL('../dist/cli.js',import.meta.url));const baseEnv=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('CORTEXDB_')));baseEnv.HOME=join(root,'home');mkdirSync(baseEnv.HOME,{mode:0o700});
const checks=[];const outcomes=[];
const p=name=>join(root,name);
function check(name,fn){try{fn();checks.push({name,pass:true})}catch(e){checks.push({name,pass:false,error:redact(e)});throw e}}
function cmd(args,key,expected=true) {
 const env={...baseEnv,...(key?{CORTEXDB_FILE_KEY_FILE:key}:{})};
 const r=spawnSync(process.execPath,[cli,...args],{env,encoding:'utf8',timeout:30_000});
 outcomes.push({command:args[0],fixture_args:args.slice(1).map(a=>a.startsWith(root)?a.slice(root.length+1):a),key:key?key.split('/').at(-1):null,expected_success:expected,status:r.status,output:redact((r.status===0?r.stdout:r.stderr.split('\n')[0]).trim()).slice(0,300)});
 assert.equal(r.status===0,expected,r.stderr||r.stdout);return r;
}
const marker='SYNTHETIC_PRIVATE_CANARY_71c26e1e';
const source=p('source.db'),before=p('before.db'),after=p('after.db'),restored=p('restored.db'),enc=p('enc.db'),rot=p('rot.db'),encBack=p('enc-backup.db'),encRestore=p('enc-restored.db');
const key1=p('file-key-1'),key2=p('file-key-2');writeFileSync(key1,randomBytes(32),{mode:0o600});writeFileSync(key2,randomBytes(32),{mode:0o600});
const one={id:'chain-old',content:marker,request_id:'old-key'},two={id:'chain-new',content:marker+'_NEW',replaces:['chain-old'],strict_replaces:true,request_id:'new-key'};
try{
 let s=new MemoryService({dbPath:source});let correction;
 try{
   s.upsert({...one,valid_from:'2026-01-01T00:00:00Z'});
   correction=s.upsert({...two,valid_from:'2026-02-01T00:00:00Z'});
   s.upsert({id:'retained',content:'public synthetic retained marker',request_id:'retained-key'});
 }finally{s.close()}
 check('CLI initial backup and pre-erase content',()=>{cmd(['db-backup',before,'--db',source]);assert.equal(lstatSync(before).mode&0o777,0o600);assert.ok(readFileSync(before).includes(marker));});
 s=new MemoryService({dbPath:source});
 try{
  const erasure=eraseFacts(s.store.db,[{id:'chain-new',include_chain:true}],{now:Date.now()});
  check('erase removes both versions and explicitly discloses old backup',()=>{assert.equal(erasure.erased[0].versions_removed,2);assert.match(erasure.outside_database[0],/existing backup file still contains/);assert.deepEqual(new Set(readErasedIds(s.store.db)),new Set(['chain-old','chain-new']));});
 }finally{s.close()}
 check('CLI backup/restore post-erasure, source and restored healthy',()=>{cmd(['db-check','--db',source]);cmd(['db-backup',after,'--db',source]);cmd(['db-restore',after,'--db',restored]);cmd(['db-check','--db',restored]);assert.equal(lstatSync(restored).mode&0o777,0o600);assert.equal(readFileSync(restored).includes(marker),false);});
 check('restored erased IDs and receipts cannot resurrect; unaffected fact remains',()=>{
  const r=new MemoryService({dbPath:restored});try{
   assert.deepEqual(new Set(readErasedIds(r.store.db)),new Set(['chain-old','chain-new']));
   assert.equal(r.store.getNode('chain-old'),undefined);assert.equal(r.store.getNode('chain-new'),undefined);
   assert.throws(()=>r.upsert({...one,valid_from:'2026-01-01T00:00:00Z'}),/privacy-erased/);
   assert.throws(()=>r.upsert({...two,valid_from:'2026-02-01T00:00:00Z'}),/privacy-erased/);
   assert.throws(()=>r.upsert({id:'chain-old',content:'attempt re-add'}),/allocated/);
   assert.throws(()=>r.rollback(correction.commit.id),/erased history/);
   assert.equal(r.store.getNode('retained').content,'public synthetic retained marker');
  }finally{r.close()}
 });
 check('pre-erase backup intentionally unchanged',()=>{assert.ok(readFileSync(before).includes(marker));});
 const sourceHash=createHash('sha256').update(readFileSync(source)).digest('hex');
 check('existing destination files, symlinks, hard links and orphan WAL refused without overwriting',()=>{
   const destination=p('occupied.db');writeFileSync(destination,'sentinel');
   cmd(['db-backup',destination,'--db',source],null,false);assert.equal(readFileSync(destination,'utf8'),'sentinel');
   const dangling=p('dangling.db');symlinkSync(p('missing-target.db'),dangling);
   cmd(['db-backup',dangling,'--db',source],null,false);assert.ok(lstatSync(dangling).isSymbolicLink());assert.equal(existsSync(p('missing-target.db')),false);
   const hard=p('hardlink.db');linkSync(destination,hard);cmd(['db-restore',after,'--db',hard],null,false);assert.equal(readFileSync(destination,'utf8'),'sentinel');
   const pending=p('pending.db');writeFileSync(pending+'-wal','foreign WAL sentinel');cmd(['db-backup',pending,'--db',source],null,false);assert.equal(existsSync(pending),false);assert.equal(readFileSync(pending+'-wal','utf8'),'foreign WAL sentinel');
   const directory=p('directory.db');mkdirSync(directory);cmd(['db-backup',directory,'--db',source],null,false);assert.ok(lstatSync(directory).isDirectory());
   assert.equal(createHash('sha256').update(readFileSync(source)).digest('hex'),sourceHash);
 });
 check('unwritable destination directory fails without partial snapshot',()=>{
    const locked=p('locked');mkdirSync(locked,{mode:0o700});chmodSync(locked,0o500);
    try{cmd(['db-backup',join(locked,'blocked.db'),'--db',source],null,false);assert.deepEqual(readdirSync(locked),[]);}
    finally{chmodSync(locked,0o700)}
 });
 check('malformed source and valid SQLite without CortexDB schema rejected',()=>{
    const malformed=p('malformed.db');writeFileSync(malformed,'bad sqlite data');
    cmd(['db-backup',p('bad-out.db'),'--db',malformed],null,false);assert.equal(existsSync(p('bad-out.db')),false);
    const unrelated=p('unrelated.db');const db=openDatabase(unrelated,{},null);db.exec('CREATE TABLE unrelated (id INTEGER)');db.close();
    cmd(['db-backup',p('unrelated-out.db'),'--db',unrelated],null,false);assert.equal(existsSync(p('unrelated-out.db')),false);
 });
 check('CLI migration to whole-file encryption, wrong key refuses, plaintext source stays',()=>{
    cmd(['db-file-encrypt',enc,'--db',restored],key1);assert.notEqual(readFileSync(enc).subarray(0,16).toString('ascii'),'SQLite format 3\0');
    assert.equal(readFileSync(enc).includes('public synthetic retained marker'),false);
    assert.equal(readFileSync(restored).subarray(0,16).toString('ascii'),'SQLite format 3\0');
    cmd(['db-check','--db',enc],key1);cmd(['db-check','--db',enc],key2,false);cmd(['db-check','--db',enc],null,false);
    cmd(['db-backup',p('wrong-key-backup.db'),'--db',enc],key2,false);assert.equal(existsSync(p('wrong-key-backup.db')),false);
    cmd(['db-backup',p('plaintext-as-encrypted.db'),'--db',restored],key1,false);assert.equal(existsSync(p('plaintext-as-encrypted.db')),false);
 });
 check('CLI encrypted key rotation, backup and restore retain erasure boundaries',()=>{
    cmd(['db-file-rotate',rot,'--db',enc,'--new-key-file',key2],key1);
    cmd(['db-check','--db',rot],key2);cmd(['db-check','--db',rot],key1,false);cmd(['db-check','--db',enc],key1);
    cmd(['db-backup',encBack,'--db',rot],key2);cmd(['db-restore',encBack,'--db',encRestore],key2);
    cmd(['db-check','--db',encRestore],key2);assert.equal(lstatSync(encRestore).mode&0o777,0o600);
    const r=new MemoryService({dbPath:encRestore,fileKey:readFileSync(key2)});try{
        assert.deepEqual(new Set(readErasedIds(r.store.db)),new Set(['chain-old','chain-new']));
        assert.equal(r.store.getNode('retained').content,'public synthetic retained marker');
        assert.throws(()=>r.upsert({...one,valid_from:'2026-01-01T00:00:00Z'}),/privacy-erased/);
        assert.throws(()=>r.upsert({...two,valid_from:'2026-02-01T00:00:00Z'}),/privacy-erased/);
    }finally{r.close()}
 });
 check('tampered encrypted page cannot produce a backup',()=>{
    const bytes=readFileSync(encRestore);bytes[64]^=0x40;const damaged=p('damaged.db');writeFileSync(damaged,bytes);
    cmd(['db-backup',p('tampered-copy.db'),'--db',damaged],key2,false);
    assert.equal(existsSync(p('tampered-copy.db')),false);
    assert.equal(readdirSync(root).some(n=>n.startsWith('.cortexdb-')),false);
 });
}catch(e){console.error(redact(e));process.exitCode=1}
finally{console.log(JSON.stringify({core:testedCommit,checks,outcomes},null,2));rmSync(root,{recursive:true,force:true});}
