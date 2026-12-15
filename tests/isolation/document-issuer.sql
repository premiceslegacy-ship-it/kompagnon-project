BEGIN;
SET LOCAL request.jwt.claim.role = 'service_role';
DO $$
DECLARE
  org uuid := gen_random_uuid();
  q uuid := gen_random_uuid();
  inv uuid := gen_random_uuid();
  err text;
BEGIN
  INSERT INTO public.organizations(id,name,slug,email,sector,is_vat_subject)
    VALUES(org,'Menuiserie Test','issuer-'||org,'artisan@example.test','construction',true);
  INSERT INTO public.quotes(id,organization_id,number,status,title)
    VALUES(q,org,'DEV-231','draft','Pose');
  INSERT INTO public.quote_items(quote_id,type,description,quantity,unit,unit_price,vat_rate,position)
    VALUES(q,'custom','Pose',1,'u',100,20,0);
  INSERT INTO public.invoices(id,organization_id,number,status,total_ht,total_tva,total_ttc)
    VALUES(inv,org,'FAC-231','draft',100,20,120);
  INSERT INTO public.invoice_items(invoice_id,description,quantity,unit,unit_price,vat_rate,position)
    VALUES(inv,'Pose',1,'u',100,20,0);
  BEGIN
    UPDATE public.quotes SET status='sent', sent_at=now(), signature_token=gen_random_uuid() WHERE id=q;
    RAISE EXCEPTION 'incomplete quote published';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%forme juridique%SIRET%adresse complète%TVA%' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE public.invoices SET status='sending' WHERE id=inv;
    RAISE EXCEPTION 'incomplete invoice issued';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%SIRET%' THEN RAISE; END IF;
  END;
  IF EXISTS(SELECT FROM public.quotes WHERE id=q AND (status<>'draft' OR document_snapshot IS NOT NULL OR signature_token IS NOT NULL))
    OR EXISTS(SELECT FROM public.invoices WHERE id=inv AND (status<>'draft' OR issuance_snapshot IS NOT NULL)) THEN
    RAISE EXCEPTION 'refused issue left a public link or frozen document';
  END IF;
  UPDATE public.organizations SET siret='732 829 320 00074', address_line1='1 rue Test', city='Paris', postal_code='75001', forme_juridique='EI' WHERE id=org;
  BEGIN
    UPDATE public.quotes SET status='accepted', signed_at=now() WHERE id=q;
    RAISE EXCEPTION 'manual accept without VAT id';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%TVA%' THEN RAISE; END IF;
  END;
  UPDATE public.organizations SET is_vat_subject=false,decennale_enabled=true WHERE id=org;
  BEGIN
    UPDATE public.quotes SET status='sent', sent_at=now() WHERE id=q;
    RAISE EXCEPTION 'missing insurance';
  EXCEPTION WHEN check_violation THEN
    IF SQLERRM NOT LIKE '%décennale%' THEN RAISE; END IF;
  END;
  UPDATE public.organizations SET decennale_enabled=false WHERE id=org;
  UPDATE public.quotes SET status='sent', sent_at=now() WHERE id=q;
  IF NOT EXISTS(SELECT FROM public.quotes WHERE id=q AND document_snapshot #>> '{organization,is_vat_subject}'='false') THEN
    RAISE EXCEPTION 'no VAT or bank account needed for this quote';
  END IF;
  UPDATE public.organizations SET is_vat_subject=true,vat_number='FR44 732 829 320' WHERE id=org;
  UPDATE public.invoices SET payment_conditions='Virement à 30 jours' WHERE id=inv;
  FOREACH err IN ARRAY ARRAY[NULL::text,'FR7630006000011234567890188'] LOOP
    UPDATE public.organizations SET iban=err WHERE id=org;
    BEGIN
      UPDATE public.invoices SET status='sent',sent_at=now() WHERE id=inv;
      RAISE EXCEPTION 'transfer without valid IBAN';
    EXCEPTION WHEN check_violation THEN
      IF SQLERRM NOT LIKE '%IBAN%' THEN RAISE; END IF;
    END;
  END LOOP;
  UPDATE public.organizations SET iban='FR76 3000 6000 0112 3456 7890 189' WHERE id=org;
  UPDATE public.invoices SET status='sending' WHERE id=inv;
  UPDATE public.organizations SET iban=NULL,siret=NULL WHERE id=org;
  UPDATE public.invoices SET status='sent',sent_at=now() WHERE id=inv;
  IF NOT EXISTS(SELECT FROM public.invoices WHERE id=inv AND issuance_snapshot #>> '{seller,iban}'='FR76 3000 6000 0112 3456 7890 189') THEN
    RAISE EXCEPTION 'issued authority changed after profile update';
  END IF;
END $$;
ROLLBACK;
