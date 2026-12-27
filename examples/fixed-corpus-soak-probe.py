#!/usr/bin/env python3
"""Paced, fixed-corpus query soak; no fact writes or new commits during the measured loop."""
import argparse,importlib.util,json,os,tempfile,time,statistics
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from sqlite3 import connect
spec=importlib.util.spec_from_file_location('bounded',Path(__file__).with_name('bounded-soak-probe.py'))
bounded=importlib.util.module_from_spec(spec);spec.loader.exec_module(bounded)

def run(seconds,interval):
    os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost'
    with tempfile.TemporaryDirectory(prefix='cortex-fixed-corpus-') as tmp:
        root=Path(tmp);db=root/'fixed.db';n=24;reads=rounds=0;latencies=[];samples=[]
        with bounded.crash.service(root,db,'fixed') as (proc,client):
            original=[]
            for i in range(n):
                original.append(client.write(f'Synthetic fixed corpus marker {i}',topic=f'fixed-{i}',request_id=f'fixed-{i}'))
            expected=client.stats();assert expected['commits']==expected['nodes']==n and expected['live']==n
            start=time.monotonic();deadline=start+seconds;next_sample=start
            with ThreadPoolExecutor(max_workers=4) as pool:
                while time.monotonic()<deadline:
                    tick=time.monotonic()
                    if tick>=next_sample:
                        samples.append(dict(elapsed_s=round(tick-start,2),rss_kib=bounded.rss(proc.pid)))
                        next_sample+=60
                    def check(j):
                        i=(rounds*17+j*5)%n
                        before=time.monotonic()
                        # Two current and two explicit historical requests over a fixed set of timestamps.
                        options={} if j%2==0 else {'as_of':original[i]['valid_from']}
                        found=client.search(f'synthetic fixed corpus marker {i}',topic=f'fixed-{i}',**options)['ranked']
                        assert [x['id'] for x in found]==[original[i]['id']]
                        return (time.monotonic()-before)*1000
                    latencies.extend(pool.map(check,range(4)))
                    rounds+=1;reads+=4
                    if rounds%120==0:assert client.stats()==expected
                    time.sleep(max(0,interval-(time.monotonic()-tick)))
            elapsed=time.monotonic()-start
            samples.append(dict(elapsed_s=round(elapsed,2),rss_kib=bounded.rss(proc.pid)))
            assert client.stats()==expected
        with connect(db) as con:
            assert con.execute('PRAGMA quick_check').fetchall()==[('ok',)]
            assert con.execute('PRAGMA foreign_key_check').fetchall()==[]
        return dict(configured_seconds=seconds,interval_s=interval,elapsed_s=round(elapsed,2),fixed_nodes=n,new_writes_during_measurement=0,rounds=rounds,read_checks=reads,stats=expected,rss_samples=samples,
                    search_p50_ms=round(statistics.median(latencies),3),search_p95_ms=round(sorted(latencies)[int(len(latencies)*.95)-1],3),quick_check='ok',foreign_key_check='empty')

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--seconds',type=int,default=600)
    parser.add_argument('--interval',type=float,default=.5)
    args=parser.parse_args()
    if not 10<=args.seconds<=1800 or not .25<=args.interval<=5:parser.error('invalid bounded parameters')
    print(json.dumps(run(args.seconds,args.interval),indent=2))
