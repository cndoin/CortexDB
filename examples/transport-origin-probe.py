#!/usr/bin/env python3
"""Independent actual CLI loopback Origin/Host check with synthetic writes only."""
import json,os,pathlib,re,subprocess,tempfile,time,urllib.request,urllib.error
os.environ['NO_PROXY']=os.environ['no_proxy']='127.0.0.1,localhost'
root=pathlib.Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix='cortex-origin-regression-') as work:
 env={k:v for k,v in os.environ.items() if not k.startswith('CORTEXDB_')};env.update(HOME=work,USERPROFILE=work,CORTEXDB_NEURAL='0')
 with open(work+'/log','w+') as f:
  p=subprocess.Popen(['node',str(root/'dist/cli.js'),'serve','--host','127.0.0.1','--port','0','--db',work+'/db.sqlite'],env=env,stdout=f,stderr=f,cwd=work)
  try:
   for i in range(800):
    m=re.search(r'http://127\.0\.0\.1:\d+',pathlib.Path(work+'/log').read_text())
    if m:break
    if p.poll() is not None:raise RuntimeError('Service exited')
    time.sleep(.025)
   assert m, 'No loopback address'
   base=m.group(0);host=base.split('://')[1];port=host.split(':')[1]
   def request(path,headers=None,payload=None):
    r=urllib.request.Request(base+path,data=json.dumps(payload).encode() if payload is not None else None,headers=headers or {})
    try:
     with urllib.request.urlopen(r,timeout=4) as h:return h.status,h.read().decode()
    except urllib.error.HTTPError as e:return e.status,e.read().decode()
   for i in range(30):
    try:
     code,body=request('/v1/manage',{'Content-Type':'application/json'},{'op':'stats'})
     if code==200:break
    except OSError:pass
    time.sleep(.05)
   assert code==200
   before=json.loads(body)['result']['commits']
   headers=[{'Origin':'https://synthetic.example.invalid','Content-Type':'text/plain'}, {'Origin':'null','Content-Type':'text/plain'}, {'Host':'synthetic.example.invalid:'+port,'Origin':'http://synthetic.example.invalid:'+port,'Content-Type':'application/json'}, {'Host':'127.synthetic.example.invalid:'+port,'Content-Type':'application/json'}]
   payload={'content':'Synthetic origin-check marker','request_id':'origin-refused'}
   for h in headers:
    status,body=request('/v1/write',h,payload)
    assert status==403,(h,status,body)
   after=json.loads(request('/v1/manage',{'Content-Type':'application/json'},{'op':'stats'})[1])['result']['commits']
   assert before==after==0
   status,r=request('/v1/write',{'Origin':base,'Content-Type':'application/json'},{'content':'Synthetic same-origin marker','request_id':'same-origin'})
   assert status==200,(status,r)
   status,r=request('/v1/write',{'Content-Type':'text/plain'},{'content':'Synthetic native marker','request_id':'native'})
   assert status==200,(status,r)
   final=json.loads(request('/v1/manage',{'Content-Type':'application/json'},{'op':'stats'})[1])['result']['commits'];assert final==2
   print(json.dumps({'foreign_and_rebound_requests_denied':len(headers),'denied_write_commits':after-before,'native_and_same_origin_writes':final},indent=2))
  finally:p.terminate();p.wait()
