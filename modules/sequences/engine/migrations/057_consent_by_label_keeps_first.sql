-- A label says that everyone who carries it agreed to marketing. For a contact whose consent is already
-- on record that adds nothing, and writing over it loses evidence: the row kept the date of the first
-- consent, and took the source, the detail and the name of whoever pressed the button now. A record that
-- exists stays as it was, all of it.
--
-- `count` is what was recorded now, so the panel's "recorded for N contacts" stays true.

CREATE OR REPLACE FUNCTION drip.consent_by_label(p jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
DECLARE
  v_acct   int  := (p->>'account_id')::int;
  v_label  text := nullif(p->>'label', '');
  v_source text := nullif(p->>'source', '');
  v_detail text := p->>'detail';
  v_by     text := COALESCE(p->>'by', 'system');
  v_n int;
BEGIN
  IF v_acct IS NULL OR v_label IS NULL OR v_source IS NULL THEN
    RAISE EXCEPTION 'account_id, label and source are required';
  END IF;

  INSERT INTO drip.contact_state (account_id, contact_id, consent_source, consent_detail, consent_at, consent_by)
  SELECT v_acct, t.taggable_id, v_source, v_detail, now(), v_by
    FROM public.taggings t
    JOIN public.tags g ON g.id = t.tag_id
   WHERE t.taggable_type = 'Contact' AND t.context = 'labels' AND g.name = v_label
     AND EXISTS (SELECT 1 FROM public.contacts c WHERE c.id = t.taggable_id AND c.account_id = v_acct)
  ON CONFLICT (account_id, contact_id) DO UPDATE
    SET consent_source = EXCLUDED.consent_source,
        consent_detail = EXCLUDED.consent_detail,
        consent_at     = EXCLUDED.consent_at,
        consent_by     = EXCLUDED.consent_by,
        updated_at     = now()
    WHERE drip.contact_state.consent_at IS NULL;

  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN jsonb_build_object('ok', true, 'count', v_n);
END $$;
