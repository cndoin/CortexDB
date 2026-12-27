#!/usr/bin/env python3
"""Exact-ID temporal safety and directional recall under vocabulary/topic shifts.

Tests a defined synthetic set, not general recall. Current terminal recall is
measured against distractors; unlike temporal exclusion, rank is not presumed.
"""
import importlib.util,json,os,tempfile,time
from pathlib import Path
from datetime import datetime,timedelta
from concurrent.futures import ThreadPoolExecutor
ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('demo',ROOT/'examples/temporal-recovery.py');demo=importlib.util.module_from_spec(spec);spec.loader.exec_module(demo)
TERMS=[('agate','turnstile','crane'),('birch','spindle','sundial'),('cinnabar','sprocket','telescope'),('dahlia','latch','compass'),('elm','cantilever','sextant'),('fennel','camshaft','periscope'),('garnet','pulley','chronometer'),('hazel','flange','microscope'),('indigo','ratchet','anvil'),('jasper','valve','barometer'),('kelp','gimbal','caliper'),('lilac','hinge','gyroscope')]
NEW=('saffron pasture mist','seabird dune horizon','obsidian lacquer lantern','meadow thunder river')

def earlier(receipt):return (datetime.fromisoformat(receipt['valid_from'].replace('Z','+00:00'))-timedelta(milliseconds=1)).isoformat()

def run():
    os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost';t0=time.monotonic()
    versions=[];distractors=[];requests=[]
    with tempfile.TemporaryDirectory(prefix='cortex-vocabulary-probe-') as work:
        root=Path(work);db=root/'memory.db'
        with demo.server(root,db,'initial') as a,demo.server(root,db,'other') as b:
            clients=(a,b)
            for i,terms in enumerate(TERMS):
                scope=f'chain-{i}'
                req=dict(content=' '.join(terms),topic=f'{scope}-stage-0',request_id=f'{scope}-0');node=clients[i%2].write(**req)
                history=[node];inputs=[req]
                for stage,phrase in enumerate(NEW,1):
                    req=dict(content=f'{phrase} sequence {i}',topic=f'{scope}-stage-{stage}',request_id=f'{scope}-{stage}',strict_replaces=True,replaces=[history[-1]['id']]);node=clients[(i+stage)%2].write(**req)
                    history.append(node);inputs.append(req)
                versions.append(history);requests.append(inputs)
                dis=[]
                for j,term in enumerate(terms):
                    dis.append(clients[(i+j)%2].write(f'{term} synthetic unrelated reference fragment {i} {j}',topic=f'distractor-{i}-{j}',request_id=f'distractor-{i}-{j}')['id'])
                distractors.append(dis)
            assert a.stats()['commits']==len(TERMS)*(1+len(NEW)+3)
        result=[]
        with demo.server(root,db,'reopened') as c:
            for i,terms in enumerate(TERMS):
                q=' '.join(terms);history=versions[i];terminal=history[-1]['id'];retired={x['id'] for x in history[:-1]};row={'chain':i,'mode_results':{}}
                assert c.write(**requests[i][-1])==history[-1]
                # Explicit historical effective-time truth and scope exclusion are hard gates.
                for stage in range(len(history)-1):
                    req=requests[i][stage];query=req['content'];old=history[stage];successor=history[stage+1]
                    h=c.search(query,topic=req['topic'],as_of=earlier(successor))['ranked'];assert [r['id'] for r in h]==[old['id']]
                    assert c.search(query,topic=req['topic'])['ranked']==[]
                assert [r['id'] for r in c.search(requests[i][-1]['content'],topic=requests[i][-1]['topic'])['ranked']]==[terminal]
                for mode in ('auto','graph','routed','lexical','blended'):
                    r=c.search(q,mode=mode,top_k=5)['ranked'];ids=[item['id'] for item in r]
                    assert not (set(ids)&retired),(mode,i,'retired current leak')
                    row['mode_results'][mode]={'terminal_rank':ids.index(terminal)+1 if terminal in ids else None,'returned_distractors':sum(x in distractors[i] for x in ids),'returned_count':len(ids)}
                result.append(row)
            stats=c.stats();assert stats['commits']==len(TERMS)*(1+len(NEW)+3)
        with __import__('sqlite3').connect(db) as con:
            assert con.execute('PRAGMA quick_check').fetchall()==[('ok',)] and con.execute('PRAGMA foreign_key_check').fetchall()==[]
    aggregate={m:{'terminal_recall_at_5':sum(r['mode_results'][m]['terminal_rank'] is not None for r in result),'terminal_top1':sum(r['mode_results'][m]['terminal_rank']==1 for r in result),'distractor_returns':sum(r['mode_results'][m]['returned_distractors'] for r in result)} for m in ('auto','graph','routed','lexical','blended')}
    return dict(chains=len(TERMS),replacements_per_chain=len(NEW),distractors_per_chain=3,exact_historical_checks=len(TERMS)*len(NEW),old_topic_empty_checks=len(TERMS)*len(NEW),exact_terminal_scoped_checks=len(TERMS),restart_receipts=len(TERMS),retired_leak_checks=len(TERMS)*5,stats=stats,aggregate=aggregate,rows=result,elapsed_s=round(time.monotonic()-t0,3))
if __name__=='__main__':print(json.dumps(run(),indent=2))
