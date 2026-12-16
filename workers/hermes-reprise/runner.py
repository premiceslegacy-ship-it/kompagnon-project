"""Atelier -> bounded Hermes PDF proposal. Run per deployment under a dedicated OS user."""
import base64
from contextlib import closing
import hashlib
import json
import os
import re
import secrets
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, ProxyHandler, Request
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

from contextlib import nullcontext

PROTOCOL = 'atelier.setup.reprise.v1'
MIB = 1024 * 1024
ROOT = Path(__file__).resolve().parent
sys.path.insert(0,str(ROOT))  # Installed, read-only worker modules, also under python -I.
from fields import valid_content, valid_question
KINDS = {'client','quote','catalog_material','catalog_labor'}

class Rejected(ValueError):
    """Only enumerated reason codes may leave the worker."""

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self,*args):
        return None

HTTP = build_opener(ProxyHandler({}), NoRedirect())

def origin(value, allow_path=False):
    u = urlsplit(value)
    if u.username or u.password or u.fragment or u.query or not u.hostname or (not allow_path and u.path not in ('','/')):
        raise ValueError('Invalid fixed URL')
    if u.scheme != 'https' and not (u.scheme == 'http' and u.hostname in ('127.0.0.1','::1')):
        raise ValueError('TLS required')
    return value.rstrip('/')

def uid(s):
    return isinstance(s,str) and re.fullmatch(r'[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}',s) is not None

def call(url,cap,limit,post=None,job=None):
    headers={'Authorization':'Bearer '+cap,'Accept':'application/json','User-Agent':'Atelier-Reader/1.0'}
    data=None
    if post is not None:
        data=json.dumps(post,ensure_ascii=False,allow_nan=False).encode()
        if len(data)>1_000_000: raise Rejected('limit_exceeded')
        headers['Content-Type']='application/json'
        if job: headers['Idempotency-Key']=job
    with HTTP.open(Request(url,headers=headers,data=data),timeout=15) as response:
        raw=response.read(limit+1)
    if len(raw)>limit: raise Rejected('limit_exceeded')
    return raw

def isolated(folder,role):
    if sys.platform!='darwin': return []
    return ['/usr/bin/sandbox-exec','-D','JOB='+str(folder.resolve()),'-D','BIN='+str(ROOT),
            '-D','RUNTIME='+str(Path(sys.prefix).parent.resolve()),'-D','ROLE='+role,'-f',str(ROOT/'reader.sb')]

def pdf_pages(raw,folder):
    path=folder/'source.pdf'; out=folder/'source.txt'; path.write_bytes(raw)
    if not raw.startswith(b'%PDF-'): raise Rejected('invalid_source')
    try:
        clean={'PATH':os.environ['PATH'],'HOME':str(folder),'TMPDIR':str(folder),'LANG':'C'}
        prefix=isolated(folder,'decode')
        subprocess.run(prefix+[sys.executable,'-I',str(ROOT/'extract.py'),str(path),str(out)],cwd=folder,env=clean,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=18,check=True)
        if out.stat().st_size>160000: raise Rejected('limit_exceeded')
        pages=out.read_text(encoding='utf-8').split('\f')
        if pages and not pages[-1].strip(): pages.pop()
        if not pages or any(len(p.strip()) < 24 for p in pages):
            scan=ROOT/'scan'
            if not scan.is_file(): raise Rejected('pdf_no_text_layer')
            result=subprocess.run(isolated(folder,'vision')+[str(scan),str(path)],cwd=folder,env=clean,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=90)
            if result.returncode==3: raise Rejected('limit_exceeded')
            if result.returncode==2: raise Rejected('pdf_no_text_layer')
            result.check_returncode()
            recognized=json.loads(result.stdout)
            # Vision enumerates the PDF's physical pages, even if Poppler returned no text.
            if not isinstance(recognized,list) or not recognized or not all(isinstance(p,str) for p in recognized) or not any(p.strip() for p in recognized):
                raise Rejected('pdf_no_text_layer')
            pages=recognized
        return [p.strip() for p in pages]
    except (subprocess.SubprocessError,UnicodeError,OSError) as exc:
        raise Rejected('extraction_failed') from exc
    finally:
        path.unlink(missing_ok=True); out.unlink(missing_ok=True)

def infer(pages,folder,config):
    clean={'PATH':os.defpath,'HOME':str(folder),'HERMES_HOME':str(folder/'hermes'),
           'HERMES_DISABLE_LAZY_INSTALLS':'1','HERMES_SUPERVISED_CHILD':'1',
           'MIGRATION_MODEL_URL':config['model_url'],'MIGRATION_MODEL':config['model'],'MIGRATION_MODEL_KEY':config['model_key'],
           'TMPDIR':str(folder),'LANG':'en_US.UTF-8'}
    try:
        with tempfile.TemporaryFile(dir=folder) as out:
            subprocess.run(isolated(folder,'inference')+[sys.executable,'-I',str(ROOT/'inference.py')],cwd=folder,env=clean,input=json.dumps(pages).encode(),stdout=out,stderr=subprocess.DEVNULL,timeout=205,check=True)
            if out.tell()>MIB: raise Rejected('limit_exceeded')
            out.seek(0)
            return json.load(out)['records']
    except (subprocess.SubprocessError,ValueError,KeyError,TypeError) as exc:
        raise Rejected('extraction_failed') from exc

def envelope(meta,job):
    if not isinstance(meta,dict) or meta.get('protocol')!=PROTOCOL or meta.get('jobId')!=job or type(meta.get('expectedRevision')) is not int or meta['expectedRevision']<0:
        raise ValueError('Unbound job')
    hashes=meta.get('sourceHashes')
    if not isinstance(hashes,list) or not 1<=len(hashes)<=5 or any(not isinstance(s,dict) or set(s)!={'sourceId','sha256'} or not uid(s['sourceId']) or not isinstance(s['sha256'],str) or not re.fullmatch('[a-f0-9]{64}',s['sha256']) for s in hashes):
        raise ValueError('Unbound sources')
    return {k:meta[k] for k in ('protocol','jobId','expectedRevision','sourceHashes')}

def proposal(meta,cap,base,folder,config):
    job=meta['jobId']; sources=meta['sources']; hashes=[]; pages=[]; lookup={}
    if meta['protocol']!=PROTOCOL or not isinstance(sources,list) or not 1<=len(sources)<=5: raise Rejected('invalid_source')
    ids=set(); total=0; chars=0
    for s in sources:
        sid=s['sourceId']; size=s['sizeBytes']; digest=s['sha256']; total+=size
        if not uid(sid) or sid in ids or not re.fullmatch('[a-f0-9]{64}',digest) or not 0<size<=10_000_000 or total>10_000_000: raise Rejected('limit_exceeded')
        ids.add(sid); hashes.append({'sourceId':sid,'sha256':digest})
        if s['mimeType']!='application/pdf': continue
        # No model or document may choose a download host/path.
        raw=call(base+'/sources/'+sid,cap,size)
        if len(raw)!=size or hashlib.sha256(raw).hexdigest()!=digest: raise Rejected('invalid_source')
        for n,text in enumerate(pdf_pages(raw,folder),1):
            chars+=len(text)
            if chars>85000 or len(pages)>=60: raise Rejected('limit_exceeded')
            lookup[sid,n]=text
            pages.append({'sourceId':sid,'page':n,'kindHint':s.get('kindHint','auto'),'text':text})
    if hashes!=meta['sourceHashes']: raise Rejected('invalid_source')
    if not pages: raise Rejected('unsupported_file')
    from local_model import local_model
    try:
        with (local_model(config['weights'],folder) if config.get('weights') else nullcontext(config)) as model:
            answer=[]
            for sid in dict.fromkeys(p['sourceId'] for p in pages):
                document=[p for p in pages if p['sourceId']==sid]
                if sum(len(p['text']) for p in document)>26000: raise Rejected('limit_exceeded')
                batch=infer(document,folder,model)
                if not isinstance(batch,list) or not batch or any(r['sourceId']!=sid for r in batch):
                    raise Rejected('extraction_failed')
                answer.extend(batch)
    except (RuntimeError,OSError) as exc:
        raise Rejected('provider_unavailable') from exc
    if not isinstance(answer,list) or not answer: raise Rejected('extraction_failed')
    if len(answer)>500: raise Rejected('limit_exceeded')
    records=[]
    for i,r in enumerate(answer):
        sid=r['sourceId']; page=r['page']; quote=r['excerpt']; source=lookup.get((sid,page),''); questions=r.get('questions',[])
        if r['kind'] not in KINDS or type(page) is not int or not isinstance(quote,str) or not 1<=len(quote.strip())<=500 or quote not in source or not isinstance(r['data'],dict) or not isinstance(questions,list) or len(questions)>32: raise Rejected('invalid_source')
        if not valid_content(r['kind'],r['data']) or not all(valid_question(r['kind'],q) for q in questions): raise Rejected('invalid_source')
        confidence=r['confidence']
        if type(confidence) not in (int,float) or not 0<=confidence<=1: raise Rejected('invalid_source')
        id_=uuid.uuid5(uuid.UUID(job),str(i))
        if len(quote.encode())>500: raise Rejected('invalid_source')
        qs=[{**{k:q[k] for k in ('fieldPath','question','options') if k in q},'id':str(uuid.uuid5(id_,str(j)))} for j,q in enumerate(questions)]
        records.append({'id':str(id_),'kind':r['kind'],'source':{'sourceId':sid,'location':{'page':page},'excerpt':quote},'confidence':confidence,'questions':qs,'data':r['data']})
    return {'protocol':PROTOCOL,'jobId':job,'expectedRevision':meta['expectedRevision'],'sourceHashes':hashes,'records':records}

class Queue:
    def __init__(self,path,key):
        self.path=path; self.cipher=AESGCM(key)
        with self.db() as db: db.execute('CREATE TABLE IF NOT EXISTS jobs(id TEXT NOT NULL, token_hash BLOB NOT NULL, envelope BLOB NOT NULL, expires INTEGER NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL, answer BLOB, PRIMARY KEY(id,token_hash))')
    def db(self): return closing(sqlite3.connect(self.path,timeout=5,isolation_level=None))
    def seal(self,job,raw):
        nonce=secrets.token_bytes(12); return nonce+self.cipher.encrypt(nonce,raw,job.encode())
    def open(self,job,blob): return self.cipher.decrypt(blob[:12],blob[12:],job.encode())
    def put(self,job,cap):
        if not uid(job) or not isinstance(cap,str) or not re.fullmatch('[A-Za-z0-9_-]{43}',cap): raise ValueError()
        now=int(time.time())
        ticket=hashlib.sha256(cap.encode()).digest()
        with self.db() as db:
            db.execute('BEGIN IMMEDIATE'); db.execute('DELETE FROM jobs WHERE expires<=?',(now,))
            if db.execute('SELECT 1 FROM jobs WHERE id=? AND token_hash=?',(job,ticket)).fetchone(): db.commit(); return
            if db.execute('SELECT count(*) FROM jobs').fetchone()[0]>=40: db.rollback(); raise OverflowError()
            db.execute('INSERT INTO jobs VALUES(?,?,?,?,?,0,NULL)',(job,ticket,self.seal(job,cap.encode()),now+3600,now)); db.commit()

def work_once(q,config):
    now=int(time.time())
    with q.db() as db:
        db.execute('DELETE FROM jobs WHERE expires<=?',(now,)); row=db.execute('SELECT id,token_hash,envelope,attempts,answer FROM jobs WHERE due<=? ORDER BY due,rowid LIMIT 1',(now,)).fetchone()
        if not row: return False
        job,ticket,env,n,answer=row; cap=q.open(job,env).decode(); base=config['app']+'/api/setup/reprise/hermes/jobs/'+job
        try:
            if answer is None:
                try:
                    authority=envelope(meta:=json.loads(call(base,cap,65536)),job)
                except (ValueError,TypeError) as exc:
                    raise URLError('Unusable job metadata; wait for its authority or expiration') from exc
                try:
                    with tempfile.TemporaryDirectory(dir=config['scratch']) as d: data=('proposal',proposal(meta,cap,base,Path(d),config))
                    if len(json.dumps(data[1],ensure_ascii=False,allow_nan=False).encode())>1_000_000: raise Rejected('limit_exceeded')
                except (Rejected,ValueError,TypeError,KeyError,IndexError) as exc:
                    reason=str(exc) if isinstance(exc,Rejected) else 'invalid_source'; data=('failed',{**authority,'code':reason})
                answer=q.seal(job,json.dumps(data,allow_nan=False).encode()); db.execute('UPDATE jobs SET answer=? WHERE id=? AND token_hash=?',(answer,job,ticket))
            action,payload=json.loads(q.open(job,answer))
            try:
                call(base+'/'+action,cap,65536,payload,job)
            except HTTPError as exc:
                exc.close()
                if action!='proposal' or exc.code not in (400,413,422): raise
                # Surface a rejected proposal in the client dossier, without exposing model text.
                failed={**envelope(payload,job),'code':'extraction_failed'}
                db.execute('UPDATE jobs SET answer=? WHERE id=? AND token_hash=?',(q.seal(job,json.dumps(['failed',failed]).encode()),job,ticket))
                call(base+'/failed',cap,65536,failed,job)
        except (URLError,TimeoutError,ConnectionError) as exc:
            if isinstance(exc,HTTPError): exc.close()
            code=getattr(exc,'code',0)
            if code not in (400,401,403,404,409,410,413,422):
                db.execute('UPDATE jobs SET due=?,attempts=attempts+1 WHERE id=? AND token_hash=?',(now+min(300,2**min(n+2,8)),job,ticket)); return True
        db.execute('DELETE FROM jobs WHERE id=? AND token_hash=?',(job,ticket)); return True

def receive(queue,config):
    base=config['relay']+'/v1/'
    auth=config['pull']
    raw=call(base+'pull',auth,512,{})
    if not raw: return False
    ticket=json.loads(raw)['ticket']
    if not isinstance(ticket,str) or not re.fullmatch('[A-Za-z0-9_-]{144}',ticket):
        raise Rejected('invalid_source')
    blob=base64.urlsafe_b64decode(ticket)
    payload=config['envelope'].decrypt(blob[:12],blob[12:],None).decode('ascii')
    job,cap=payload.split(':')
    queue.put(job,cap)
    # Delete upstream only after the encrypted local transaction committed.
    call(base+'ack',auth,512,{'ticket':ticket})
    return True

def serve(config):
    queue=Queue(config['db'],config['key'])
    while True:
        if work_once(queue,config): continue
        try:
            if receive(queue,config): continue
        except (URLError,TimeoutError,ConnectionError,InvalidTag,ValueError,TypeError,KeyError,OverflowError) as exc:
            if isinstance(exc,HTTPError): exc.close()
            print('relay_unavailable',file=sys.stderr,flush=True)
        time.sleep(12)

if __name__=='__main__':
    os.umask(0o077)
    if sys.argv[1:]:
        if len(sys.argv)!=3 or sys.argv[1]!='--config': sys.exit('Expected --config FILE')
        with Path(sys.argv[2]).open() as settings:
            stat=os.fstat(settings.fileno())
            if stat.st_uid!=os.getuid() or stat.st_mode & 0o077: sys.exit('Private settings required.')
            env=json.load(settings)
    else:
        env=os.environ
    home=Path(env['ATELIER_HERMES_STATE_DIR']).resolve(); home.mkdir(mode=0o700,parents=True,exist_ok=True)
    if home.stat().st_mode & 0o077 or home.stat().st_uid!=os.getuid(): sys.exit('Use a private worker state directory (0700).')
    pull=env['ATELIER_HERMES_PULL_SECRET']
    if len(pull)<32: sys.exit('A dedicated pull secret is required.')
    envelope_cipher=AESGCM(bytes.fromhex(env['ATELIER_HERMES_ENVELOPE_KEY']))
    key=base64.b64decode(env['ATELIER_HERMES_QUEUE_KEY'],validate=True)
    if len(key)!=32: sys.exit('A separate 256-bit queue key is required.')
    serve({'db':home/'jobs.sqlite','scratch':home,'key':key,'pull':pull,'envelope':envelope_cipher,'relay':origin(env['ATELIER_HERMES_DISPATCH_URL']),
           'app':origin(env['ATELIER_HERMES_APP_ORIGIN']),**({'weights':env['ATELIER_HERMES_WEIGHTS']} if env.get('ATELIER_HERMES_WEIGHTS') else
           {'model_url':origin(env['MIGRATION_MODEL_URL'],True),'model_key':env['MIGRATION_MODEL_KEY'],'model':env['MIGRATION_MODEL']})})
