import json
import os
import secrets
import tempfile
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch
import runner
from inference import bind_records

def authority(job, sid=None, digest='a'*64):
    return {'protocol':runner.PROTOCOL,'jobId':job,'expectedRevision':0,'sourceHashes':[{'sourceId':sid or str(uuid.uuid4()),'sha256':digest}]}

class ProtocolTest(unittest.TestCase):
    def test_only_values_supported_on_cited_page(self):
        pages=[{'page':1,'text':'Parquet chêne | 65,00 € | 20 % | 1\u202f240,50 €'},
               {'page':2,'text':'Devis accepté le 15/01/2026. TVA 0 %'}]
        records=[{'page':1,'data':{'purchase_price':0,'sale_price':65,'margin_rate':0,'vat_rate':20}},
                 {'page':1,'data':{'items':[{'unit_price':1240.5,'quantity':7}],'status':'accepted','valid_until':'2026-01-15'}},
                 {'page':2,'data':{'status':'accepted','issue_date':'2026-01-15','items':[{'vat_rate':0}]}}]
        bind_records(records,pages,'source')
        self.assertEqual(records[0]['data'],{'sale_price':65,'vat_rate':20})
        self.assertEqual(records[1]['data'],{'items':[{'unit_price':1240.5}]})
        self.assertEqual(records[2]['data'],{'status':'accepted','issue_date':'2026-01-15','items':[{'vat_rate':0}]})

    def test_inbox_replay_and_tamper(self):
        with tempfile.TemporaryDirectory() as d:
            q=runner.Queue(Path(d)/'q',secrets.token_bytes(32))
            key=runner.AESGCM(secrets.token_bytes(32))
            cfg={'relay':'https://inbox.test','pull':'read','envelope':key}
            job,cap,nonce=str(uuid.uuid4()),secrets.token_urlsafe(32),secrets.token_bytes(12)
            raw=nonce+key.encrypt(nonce,(job+':'+cap).encode(),None)
            def payload(blob):
                return json.dumps({'ticket':runner.base64.urlsafe_b64encode(blob).decode()}).encode()
            with patch.object(runner,'call',side_effect=[payload(raw),runner.URLError('ack lost'),payload(raw),b'']):
                with self.assertRaises(runner.URLError):runner.receive(q,cfg)
                self.assertTrue(runner.receive(q,cfg))
            with patch.object(runner,'call',return_value=payload(raw[:-1]+bytes([raw[-1]^1]))) as transport:
                with self.assertRaises(runner.InvalidTag):runner.receive(q,cfg)
                self.assertEqual(transport.call_count,1)
            with q.db() as db:
                self.assertEqual([q.open(job,blob).decode() for blob, in db.execute('SELECT envelope FROM jobs')],[cap])

    def test_queue_dedup_and_at_rest(self):
        with tempfile.TemporaryDirectory() as home:
            q=runner.Queue(Path(home)/'queue',secrets.token_bytes(32)); job=str(uuid.uuid4()); cap=secrets.token_urlsafe(32)
            q.put(job,cap); q.put(job,cap)
            with q.db() as db:
                rows=db.execute('SELECT id,envelope FROM jobs').fetchall(); self.assertEqual(len(rows),1); self.assertNotIn(cap.encode(),rows[0][1]);self.assertEqual(q.open(job,rows[0][1]),cap.encode())
            with self.assertRaises(ValueError):q.put(job,'short')
    def test_expired_ticket_cannot_discard_requeued_capability(self):
        with tempfile.TemporaryDirectory() as home:
            q=runner.Queue(Path(home)/'queue',secrets.token_bytes(32));job=str(uuid.uuid4());old,new=secrets.token_urlsafe(32),secrets.token_urlsafe(32)
            q.put(job,old);q.put(job,new);q.put(job,old)
            with patch.object(runner,'call',side_effect=runner.HTTPError('https://app.test',401,'revoked',None,None)):
                self.assertTrue(runner.work_once(q,{'scratch':home,'app':'https://app.test'}))
            with q.db() as db:
                tickets=db.execute('SELECT envelope FROM jobs').fetchall()
            self.assertEqual([q.open(job,row[0]).decode() for row in tickets],[new])
    def test_failed_or_complete_cannot_apply(self):
        for host in ['http://example.test','https://user:pass@example.test','https://example.test/path','https://example.test?next=1']:
            with self.assertRaises(ValueError):runner.origin(host)
        self.assertEqual(runner.origin('https://app.example.test/'),'https://app.example.test')
    def test_provenance(self):
        sid,job=str(uuid.uuid4()),str(uuid.uuid4()); raw=b'%PDF-source'; digest=runner.hashlib.sha256(raw).hexdigest()
        meta={**authority(job,sid,digest),'sources':[{'sourceId':sid,'sizeBytes':len(raw),'sha256':digest,'mimeType':'application/pdf','downloadPath':'https://elsewhere.test/'}]}
        record={'kind':'client','sourceId':sid,'page':1,'excerpt':'Maison Exemple','confidence':0.8,'questions':[],'data':{'company_name':'Maison Exemple'}}
        with patch.object(runner,'call',return_value=raw) as get, patch.object(runner,'pdf_pages',return_value=['Maison Exemple']),patch.object(runner,'infer',return_value=[record]):
            result=runner.proposal(meta,'test','https://app.test/job',Path('.'),{});self.assertEqual(result['records'][0]['source']['location'],{'page':1});self.assertTrue(get.call_args.args[0].startswith('https://app.test/job/sources/')); record['excerpt']='Autre personne'
            with self.assertRaises(runner.Rejected):runner.proposal(meta,'test','https://app.test/job',Path('.'),{})
    def test_retry_callback_without_second_inference(self):
        with tempfile.TemporaryDirectory() as d:
            q=runner.Queue(Path(d)/'q',secrets.token_bytes(32)); j=str(uuid.uuid4());q.put(j,secrets.token_urlsafe(32)); cfg={'app':'https://app.test','scratch':d}
            scope=authority(j)
            with patch.object(runner,'proposal',return_value={**scope,'records':[]}) as generate,patch.object(runner,'call',side_effect=[json.dumps(scope).encode(),runner.URLError('timeout'),b'{}']):
                self.assertTrue(runner.work_once(q,cfg));
                with q.db() as db: db.execute('UPDATE jobs SET due=0')
                self.assertTrue(runner.work_once(q,cfg)); self.assertFalse(runner.work_once(q,cfg));self.assertEqual(generate.call_count,1)
    def test_bad_model_output_reported_without_source_text(self):
        with tempfile.TemporaryDirectory() as d:
            q=runner.Queue(Path(d)/'q',secrets.token_bytes(32)); job=str(uuid.uuid4());q.put(job,secrets.token_urlsafe(32))
            rejected=runner.HTTPError('https://app.test',422,'invalid',None,None)
            scope=authority(job)
            with patch.object(runner,'proposal',return_value={**scope,'records':[]}),patch.object(runner,'call',side_effect=[json.dumps(scope).encode(),rejected,b'{}']) as transport:
                self.assertTrue(runner.work_once(q,{'scratch':d,'app':'https://app.test'}))
                url,_,_,report,_=transport.call_args.args
                self.assertTrue(url.endswith('/failed')); self.assertEqual(report,{**scope,'code':'extraction_failed'})
    def test_only_business_fields_leave_the_model_boundary(self):
        self.assertFalse(runner.valid_content('client',{'extra':'outside scope'}))
        self.assertFalse(runner.valid_content('quote',{'items':[{'unit_price':{'note':'outside scope'}}]}))
        self.assertFalse(runner.valid_content('quote',{'items':[{'unit_price':10**500}]}))
        self.assertTrue(runner.valid_content('quote',{'items':[{'unit_price':42.5}]}))
        self.assertFalse(runner.valid_question('client',{'fieldPath':'password','question':'Saisir ?'}))
        self.assertTrue(runner.valid_question('quote',{'fieldPath':'items[1].unit','question':'Pièces ou heures ?','options':['pièces','heures']}))

if __name__=='__main__':unittest.main()
