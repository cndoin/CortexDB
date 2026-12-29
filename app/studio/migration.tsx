"use client";
import {useEffect,useState} from "react";
import {ArrowDownToLine,ArrowUpFromLine,CheckCircle2,FileLock2,LockKeyhole} from "lucide-react";
import {agentLabel,isAgentId} from "../memory-group-model";
import {languages} from "./languages";
import {useStudio} from "./state";
import type {Space} from "./spaces";
import {Dialog} from "./ui";
import {maxDeviceFile,openTransfer,protectTransfer} from "./device-file";
import "./migration.css";

const words={
  download:["下载迁移文件","Download backup","移行ファイルを保存","백업 다운로드","Sicherung laden","Télécharger","Descargar copia","Baixar backup"],
  send:["导出记忆","Export memories","メモリを書き出す","메모리 내보내기","Exportieren","Exporter","Exportar","Exportar"],
  receive:["导入记忆","Import memories","メモリを読み込む","메모리 가져오기","Importieren","Importer","Importar","Importar"],
  protection:["迁移密码（至少 10 个字符）","Transfer password (10+ characters)","移行パスワード（10文字以上）","이전 암호 (10자 이상)","Passwort (min. 10 Zeichen)","Mot de passe (10 caractères min.)","Contraseña (mín. 10 caracteres)","Senha (mín. 10 caracteres)"],
  repeat:["再次输入密码","Confirm password","パスワードを再入力","암호 확인","Passwort bestätigen","Confirmer le mot de passe","Confirmar contraseña","Confirmar senha"],
  hint:["包含记忆、修订历史、对话、收藏和空间草稿。密码在本地使用，遗失后无法恢复。","Includes memories, revisions, chats, bookmarks and space drafts. Keep the password safe. It cannot be recovered.","メモリ、履歴、会話、ブックマーク、下書きを移行します。パスワードは再発行できません。","기억, 이력, 대화, 북마크, 공간 초안을 포함합니다. 암호는 복구할 수 없습니다.","Mit Erinnerungen, Verlauf, Chats, Lesezeichen und Entwürfen. Das Passwort ist nicht wiederherstellbar.","Inclut mémoires, historique, discussions, favoris et brouillons. Conservez le mot de passe, il est irrécupérable.","Incluye memorias, historial, chats, favoritos y borradores. Guarda la contraseña, no se puede recuperar.","Inclui memórias, histórico, conversas, favoritos e rascunhos. Guarde a senha, ela não pode ser recuperada."],
  restoreHint:["只恢复到新库或空库。已有数据会保留。恢复后请在记忆网络重新接入客户端。","Restore to new or empty libraries only. Existing data stays intact. Reconnect clients in Memory network.","新規または空のライブラリだけに復元します。復元後はクライアントを再接続してください。","새 라이브러리 또는 빈 라이브러리에만 복원합니다. 이후 클라이언트를 다시 연결하세요.","Nur neue oder leere Bibliotheken. Clients anschließend erneut verbinden.","Restauration dans une bibliothèque vide ou nouvelle. Reconnectez ensuite les clients.","Solo en bibliotecas nuevas o vacías. Reconecta después los clientes.","Somente em bibliotecas novas ou vazias. Reconecte os clientes depois."],
  multi:["连接本机后可迁移多个私库和共享空间。","Connect locally to transfer agent and shared libraries.","複数のライブラリを移行するにはローカル接続してください。","여러 저장소를 이전하려면 로컬로 연결하세요.","Für weitere Bibliotheken lokal verbinden.","Connectez-vous localement pour plusieurs bibliothèques.","Conecta localmente para migrar varias bibliotecas.","Conecte localmente para migrar várias bibliotecas."],
  occupied:["已有内容，保留原库","Already in use · skipped","使用中のためスキップ","사용 중 · 건너뜀","Belegt · übersprungen","Déjà utilisée · ignorée","En uso · omitida","Em uso · ignorada"],
  unsupported:["此库需使用命令行备份与恢复","Use CLI backup and restore for this library","このライブラリは CLI でバックアップしてください","이 저장소는 CLI 백업을 사용하세요","CLI-Sicherung erforderlich","Sauvegarde CLI requise","Usa la copia de seguridad de la CLI","Use o backup pela CLI"],
  password:["密码不匹配或文件受损","Wrong password or damaged file","パスワードまたはファイルを確認してください","암호나 파일을 확인하세요","Passwort oder Datei fehlerhaft","Mot de passe ou fichier incorrect","Contraseña o archivo incorrecto","Senha ou arquivo inválido"],
  size:["文件超出 32 MiB 或解压后超出 128 MiB，请分库导出","Over 32 MiB or 128 MiB unpacked. Export libraries separately.","32 MiB または展開後128 MiBを超えました。分けてください。","32 MiB 또는 압축 해제 후 128 MiB 초과. 따로 내보내세요.","Über 32 MiB oder 128 MiB entpackt. Einzeln exportieren.","Plus de 32 Mio ou 128 Mio décompressés. Exportez séparément.","Más de 32 MiB o 128 MiB sin comprimir. Exporta por separado.","Mais de 32 MiB ou 128 MiB descompactado. Exporte separadamente."],
  completed:["已恢复","Restored","復元済み","복원 완료","Wiederhergestellt","Restaurées","Restauradas","Restauradas"],
  empty:["没有可迁移的记忆库","No libraries to transfer","移行できるデータがありません","이전할 저장소가 없습니다","Keine Bibliotheken","Aucune bibliothèque à transférer","No hay bibliotecas para transferir","Não há bibliotecas para transferir"],
  failed:["未恢复，请核对目标库","Not restored. Check the destination","未復元。保存先を確認","복원 안 됨. 대상을 확인하세요","Nicht wiederhergestellt. Ziel prüfen","Non restaurée. Vérifiez la destination","Sin restaurar. Revisa el destino","Não restaurada. Verifique o destino"],
  downloading:["已生成加密文件，请保管好文件与密码","Encrypted file created. Keep the file and password safe.","暗号化ファイルを作成しました。","암호화된 파일을 만들었습니다.","Verschlüsselte Datei erstellt.","Fichier chiffré créé.","Archivo cifrado creado.","Arquivo criptografado criado."],
  counts:["条记忆|段对话|条收藏","memories|chats|bookmarks","件の記憶|件の会話|件の保存","개 기억|개 대화|개 북마크","Erinnerungen|Chats|Lesezeichen","souvenirs|discussions|favoris","recuerdos|chats|favoritos","memórias|conversas|favoritos"],
  backup:["选择迁移文件","Choose transfer file","移行ファイルを選択","이전 파일 선택","Datei auswählen","Choisir un fichier","Elegir archivo","Escolher arquivo"]
} satisfies Record<string,[string,string,string,string,string,string,string,string]>;

type Library={id:string;nodes?:number;commits?:number;threads?:number;bookmarks?:number;blocked?:boolean;occupied?:boolean};
type Preview={receipt:string;libraries:Library[];spaces:Space[];created:string;data:ArrayBuffer};
type Result={restored:string[];failed:string[];spaces:Space[]};
async function call(action:string,token:string,body:object|ArrayBuffer,extra:Record<string,string>={}){
  const binary=body instanceof ArrayBuffer;
  const res=await fetch("/studio/transfer",{method:"POST",cache:"no-store",redirect:"error",
    headers:{"Content-Type":binary?"application/octet-stream":"application/json","X-Cortex-Action":action,
      ...(token?{Authorization:"Bearer "+token}:{}),...extra},body:binary?body:JSON.stringify(body)});
  if(!res.ok)throw Error((await res.json()).error);
  return res;
}

export function MigrationDialog({close}:{close:()=>void}){
  const {t,lang,spaces,token,sample,connect,restoreSpaces}=useStudio();
  const pos=languages.findIndex(([id])=>id===lang);
  const w=(name:keyof typeof words)=>words[name][pos];
  const [send,setSend]=useState(true),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false);
  const [pass,setPass]=useState(""),[second,setSecond]=useState(""),[problem,setProblem]=useState("");
  const [list,setList]=useState<Library[]>([]),[ids,setIds]=useState<string[]>([]);
  const [file,setFile]=useState<File|null>(null),[preview,setPreview]=useState<Preview|null>(null);
  const [result,setResult]=useState<Result|null>(null),[saved,setSaved]=useState(false);
  const label=(id:string)=>{
    const [type,name]=id.split(":");
    if(isAgentId(name)&&type==="agents")return agentLabel(name);
    if(type==="shared"){
      const draft=(preview?.spaces??spaces).find(s=>s.name===name);
      return (draft?.label??t("space"))+" · #"+name;
    }
    return t("private");
  };
  function error(e:unknown){
    const code=e instanceof Error?e.message:"";
    return code==="size"||code==="password"||code==="unsupported"?w(code):code==="locked"||code==="conflict"||code==="invalid"?t(code):t("error");
  }
  const names=(rows:Library[])=>rows.filter(x=>!x.blocked&&x.occupied).map(x=>x.id);
  useEffect(()=>{
    let stop=false;
    call("inventory",token,{}).then(r=>r.json()).then(({libraries})=>{
      if(!stop){setList(libraries);setIds(names(libraries));}
    }).catch(e=>{if(!stop)setProblem(error(e));}).finally(()=>{if(!stop)setLoading(false);});
    return()=>{stop=true;};
  },[token]);
  function reset(next:boolean){
    setSend(next);setPreview(null);setResult(null);setFile(null);setSaved(false);
    setPass("");setSecond("");setProblem("");setIds(next?names(list):[]);
  }
  const items=send?list:preview?.libraries??[];
  const valid=preview?ids.length:pass.trim()&&pass.length>=10&&(send?second===pass&&ids.length:!!file);
  async function submit(){
    if(!valid||busy||loading)return;
    setBusy(true);setProblem("");
    try{
      if(send){
        const res=await call("export",token,{ids,spaces:spaces.filter(s=>ids.includes("shared:"+s.name))});
        const blob=await protectTransfer(await res.arrayBuffer(),pass);
        const a=document.createElement("a");
        a.href=URL.createObjectURL(blob);
        a.download="CortexDB-"+new Date().toISOString().replace(/[:.]/g,"-")+".cortexdb";
        a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
        setSaved(true);setPass("");setSecond("");
      }else if(preview){
        const r:Result=await (await call("restore",token,preview.data,{
          "X-Cortex-Preview":preview.receipt,"X-Cortex-Libraries":ids.join(",")
        })).json();
        setResult(r);setPreview(null);
        if(!restoreSpaces(r.spaces))setProblem(t("saveFailed"));
      }else if(file){
        if(file.size>maxDeviceFile)throw Error("size");
        const data=await openTransfer(await file.arrayBuffer(),pass);
        const plan:Preview=await (await call("preview",token,data)).json();
        setPreview({...plan,data});setPass("");
        setIds(plan.libraries.filter(item=>!item.occupied&&!item.blocked).map(item=>item.id));
      }
    }catch(e){setProblem(error(e));if(preview){setPreview(null);setPass("");}}
    finally{setBusy(false);}
  }
  return <Dialog title={t("migration")} close={close} t={t} wide busy={busy}>
    <form className="st-form mv" onSubmit={e=>{e.preventDefault();void submit();}}>
      <div className="st-tabs mv-tabs">{[true,false].map(s=>
        <button type="button" key={String(s)} disabled={busy||loading} aria-pressed={send===s} onClick={()=>{if(send!==s)reset(s);}}>
          {s?<ArrowUpFromLine size={16}/>:<ArrowDownToLine size={16}/>}{w(s?"send":"receive")}</button>)}</div>
      <p className="st-tip">{w(send?"hint":"restoreHint")}</p>
      {!sample&&!token&&<button type="button" disabled={busy} className="st-link" onClick={()=>connect()}>{w("multi")}</button>}
      {sample&&<p className="st-warning">{t("sampleHint")}</p>}
      {saved||result?<div className="mv-result" role="status">
        <CheckCircle2 size={24}/><strong>{saved?w("downloading"):w("completed")+" · "+result!.restored.length}</strong>
        {!!result?.restored.length&&<p>{result.restored.map(label).join(" · ")}</p>}
        {!!result?.failed.length&&<p role="alert" className="st-danger">{w("failed")} · {result.failed.map(label).join(" · ")}</p>}
      </div>:<>
        {loading&&<p>{t("sync")}</p>}
        {!loading&&send&&!items.length&&!problem&&<p className="st-warning">{w("empty")}</p>}
        {!send&&!preview&&<label className="st-upload"><FileLock2 size={25}/><b>{file?.name??w("backup")}</b>
          <small>.cortexdb · 32 MiB</small><input type="file" accept=".cortexdb" disabled={busy} aria-label={w("backup")}
            onChange={e=>{setFile(e.target.files?.[0]??null);setProblem("");}}/></label>}
        {preview&&<b>{t("preview")} · {new Date(preview.created).toLocaleString(lang)}</b>}
        {!!items.length&&<div className="st-options mv-list">
          {items.map(item=>{
            const blocked=item.blocked||!send&&item.occupied;
            return <label key={item.id} className="st-check" data-blocked={blocked}>
              <input type="checkbox" disabled={blocked||busy} checked={ids.includes(item.id)} onChange={e=>
                setIds(e.target.checked?[...ids,item.id]:ids.filter(id=>id!==item.id))}/>
              <span><b>{label(item.id)}</b>
                <small>{item.blocked?w("unsupported"):blocked?w("occupied"):
                  w("counts").split("|").map((name,i)=>[item.nodes,item.threads,item.bookmarks][i]+" "+name).join(" · ")}</small></span>
            </label>;
          })}
        </div>}
        {!preview&&<><label>{w("protection")}<input type="password" disabled={busy} autoComplete="off" value={pass}
          minLength={10} maxLength={512} onChange={e=>{setProblem("");setPass(e.target.value);}}/></label>
          {send&&<label>{w("repeat")}<input type="password" disabled={busy} autoComplete="off" value={second} minLength={10} maxLength={512}
            onChange={e=>setSecond(e.target.value)}/></label>}
          {send&&second&&second!==pass&&<p className="st-danger">{w("password")}</p>}
        </>}
      </>}
      {problem&&<p role="alert" className="st-danger">{problem}</p>}
      <div className="st-controls">
        {saved||result?<button type="button" className="st-primary" onClick={close}>{t("done")}</button>:<>
          <button type="button" className="st-soft" disabled={busy} onClick={()=>preview?reset(false):close()}>{t(preview?"back":"cancel")}</button>
          <button type="submit" className="st-primary" disabled={busy||!valid||loading}>
            <LockKeyhole size={16}/>{busy?t("sync"):send?w("download"):preview?w("receive")+" · "+ids.length:t("preview")}</button>
        </>}
      </div>
    </form>
  </Dialog>;
}
