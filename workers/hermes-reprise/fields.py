"""Allowed proposal content. The application independently validates business semantics."""
import math
import re

FIELDS={kind:dict.fromkeys(keys.split()) for kind,keys in {
    'client':'company_name contact_name first_name last_name address_line1 postal_code city email phone siret siren vat_number payment_terms_days source status notes',
    'quote':'number title issue_date valid_until status client items notes',
    'catalog_material':'name reference item_kind unit category supplier purchase_price margin_rate sale_price vat_rate',
    'catalog_labor':'designation reference unit category type cost_rate rate vat_rate',
    'contact':'name email type', 'line':'description quantity unit unit_price vat_rate',
}.items()}
NUMERIC=set('payment_terms_days purchase_price margin_rate sale_price vat_rate cost_rate rate quantity unit_price'.split())

def valid_content(kind, data):
    if not isinstance(data,dict) or not data or not data.keys()<=FIELDS[kind].keys(): return False
    for key,value in data.items():
        if value is None: continue
        if key=='client':
            if not valid_content('contact',value): return False
        elif key=='items':
            if not isinstance(value,list) or len(value)>100 or not all(valid_content('line',row) for row in value): return False
        elif key in NUMERIC:
            if type(value) not in (int,float) or not -1e12<=value<=1e12: return False
        elif not isinstance(value,str) or len(value)>4000: return False
    return True

def valid_question(kind,q):
    if not isinstance(q,dict) or not {'question','fieldPath'}<=q.keys()<= {'question','fieldPath','options'}: return False
    path=q['fieldPath']; text=q['question']; options=q.get('options',[])
    if not isinstance(path,str) or not isinstance(text,str) or not text.strip() or len(text)>500: return False
    if path not in FIELDS[kind]:
        if kind!='quote': return False
        p=re.fullmatch(r'client\.(name|email|type)|items(?:\[(?:[0-9]|[1-9][0-9])\]|\.(?:[0-9]|[1-9][0-9]))\.(description|quantity|unit|unit_price|vat_rate)',path)
        if not p: return False
    return isinstance(options,list) and len(options)<=12 and all(isinstance(s,str) and 0<len(s)<=300 for s in options)
