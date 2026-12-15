-- Validate only newly captured publications. A rejection rolls back the status,
-- numbering, public link and snapshot together. Drafts and retained history stay readable.
CREATE FUNCTION public.require_document_issuer() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  seller jsonb;
  missing text[] := '{}';
  iban text;
  digit char;
  remainder integer := 0;
BEGIN
  IF TG_TABLE_NAME = 'quotes' THEN
    seller := NEW.document_snapshot->'organization';
  ELSE
    seller := NEW.issuance_snapshot->'seller';
  END IF;

  IF coalesce(seller->>'name','') !~ '[^[:space:]]' THEN missing := array_append(missing,'nom'); END IF;
  IF coalesce(seller->>'forme_juridique','') !~ '[^[:space:]]' THEN missing := array_append(missing,'forme juridique'); END IF;
  IF regexp_replace(coalesce(seller->>'siret',''),'[[:space:]]','','g') !~ '^[0-9]{14}$' THEN
    missing := array_append(missing,'SIRET');
  END IF;
  IF coalesce(seller->>'address_line1','') !~ '[^[:space:]]' OR coalesce(seller->>'city','') !~ '[^[:space:]]'
     OR coalesce(seller->>'postal_code','') !~ '^[0-9]{5}$' THEN
    missing := array_append(missing,'adresse complète');
  END IF;
  IF coalesce((seller->>'is_vat_subject')::boolean,true)
     AND regexp_replace(upper(coalesce(seller->>'vat_number','')),'[[:space:]]','','g') !~ '^FR[A-Z0-9]{2}[0-9]{9}$' THEN
    missing := array_append(missing,'numéro de TVA');
  END IF;
  IF (seller->>'decennale_enabled')::boolean AND (
    coalesce(seller->>'decennale_assureur','') !~ '[^[:space:]]' OR
    coalesce(seller->>'decennale_police','') !~ '[^[:space:]]' OR
    coalesce(seller->>'decennale_couverture','') !~ '[^[:space:]]'
  ) THEN missing := array_append(missing,'assurance décennale'); END IF;

  -- A supplied IBAN is automatically printed by both renderers. Validate its
  -- check digits even when the profile was edited outside the setup form.
  iban := upper(regexp_replace(coalesce(seller->>'iban',''),'[[:space:]]','','g'));
  IF iban ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$' THEN
    iban := substr(iban,5) || left(iban,4);
    FOR i IN 1..length(iban) LOOP
      digit := substr(iban,i,1);
      IF digit BETWEEN '0' AND '9' THEN
        remainder := (remainder * 10 + digit::integer) % 97;
      ELSE
        remainder := (remainder * 100 + ascii(digit) - 55) % 97;
      END IF;
    END LOOP;
  END IF;
  IF remainder <> 1 AND (iban <> '' OR NEW.payment_conditions ~* '\mvirements?\M') THEN
    missing := array_append(missing,'IBAN pour le virement');
  END IF;
  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'À compléter dans Réglages avant émission : %.', array_to_string(missing, ', ')
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.require_document_issuer() FROM PUBLIC, anon, authenticated;

CREATE TRIGGER require_quote_issuer AFTER UPDATE ON public.quotes
  FOR EACH ROW WHEN (NEW.document_snapshot IS NOT NULL AND NEW.document_snapshot IS DISTINCT FROM OLD.document_snapshot)
  EXECUTE FUNCTION public.require_document_issuer();
CREATE TRIGGER require_invoice_issuer AFTER UPDATE ON public.invoices
  FOR EACH ROW WHEN (NEW.issuance_snapshot IS NOT NULL AND OLD.issuance_snapshot IS NULL)
  EXECUTE FUNCTION public.require_document_issuer();
