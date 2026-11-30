-- This overlay is loaded only by the isolated synthetic publication profile.
CREATE FUNCTION intake_faq_ai.publication_quality_passed(p_candidate text,p_version bigint) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  c content_intake.candidate_versions;
  plan jsonb;
  latest intake_faq_ai.reviews;
  selection jsonb;
  human_state text;
BEGIN
  SELECT * INTO c FROM content_intake.candidate_versions WHERE (candidate_id,version)=(p_candidate,p_version);
  IF NOT FOUND THEN RETURN false; END IF;
  human_state:=content_intake.quality_state(p_candidate,p_version);
  IF c.publication_policy<>'direct-v1' OR c.canonical_encoding<>'candidate-p1.1' OR c.risk<>'routine'
    OR c.material#>>'{scope,domain}' IS DISTINCT FROM 'product'
    OR jsonb_array_length(c.material->'entries')=0
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(c.material->'entries') item WHERE item->>'operation' IS DISTINCT FROM 'upsert')
    OR NOT EXISTS (
      SELECT 1 FROM intake_faq_ai.edit_results e
      WHERE (e.candidate_id,e.candidate_version,e.candidate_digest)=(c.candidate_id,c.version,c.digest)
    ) THEN
    RETURN human_state='passed';
  END IF;
  IF human_state IN ('blocked','revision_required','expansion_required') THEN RETURN false; END IF;
  SELECT x.plan INTO plan FROM content_intake.quality_plans x
    WHERE (x.candidate_id,x.candidate_version,x.candidate_digest)=(c.candidate_id,c.version,c.digest);
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT q.* INTO latest FROM intake_faq_ai.reviews q JOIN intake_faq_ai.runs r USING(run_id)
    JOIN content_intake.scopes k ON k.scope_id=c.scope_id
    WHERE (q.candidate_id,q.candidate_version,q.candidate_digest)=(c.candidate_id,c.version,c.digest)
      AND (r.tenant_id,r.app_id,r.source_id)=(k.tenant_id,k.app_id,c.source_id)
    ORDER BY (q.phase='expanded') DESC LIMIT 1;
  IF NOT FOUND OR latest.decision<>'passed' OR latest.selection_sha256 IS DISTINCT FROM plan->>'selectionManifestHash' THEN
    RETURN false;
  END IF;
  selection:=plan->CASE latest.phase WHEN 'initial' THEN 'initialScriptIds' ELSE 'expandedScriptIds' END;
  IF selection IS NULL OR jsonb_array_length(selection)=0 OR jsonb_array_length(latest.checks)<>jsonb_array_length(selection) THEN
    RETURN false;
  END IF;
  RETURN NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(latest.checks) WITH ORDINALITY AS checks(item,position)
    LEFT JOIN jsonb_to_recordset(plan->'population') AS p(script_id text,content_hash text) ON p.script_id=checks.item->>'scriptId'
    WHERE checks.item->>'scriptId' IS DISTINCT FROM (selection->>((checks.position-1)::integer))
       OR p.content_hash IS NULL OR checks.item->>'contentHash' IS DISTINCT FROM p.content_hash
       OR checks.item->'defect' IS DISTINCT FROM 'false'::jsonb
  );
END $$;

REVOKE ALL ON FUNCTION intake_faq_ai.publication_quality_passed(text,bigint) FROM PUBLIC;
GRANT USAGE ON SCHEMA intake_faq_ai TO intake_runtime_fn_owner;
GRANT EXECUTE ON FUNCTION intake_faq_ai.publication_quality_passed(text,bigint) TO intake_business,intake_runtime_fn_owner;

-- Change just the final decision in the installed transaction. The reviewed
-- upstream DB migration will carry the replacement function after approval.
DO $$
DECLARE
  predecessor regprocedure:='content_intake.publish_candidate(text,jsonb,jsonb)'::regprocedure;
  existing text;
  previous text:='IF content_intake.quality_state(c.candidate_id,c.version)<>''passed'' THEN';
BEGIN
  SELECT pg_get_functiondef(p.oid) INTO existing FROM pg_catalog.pg_proc p
  WHERE p.oid=predecessor AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
    AND pg_get_userbyid(p.proowner)='intake_runtime_fn_owner'
    AND encode(public.digest(p.prosrc,'sha256'),'hex')='02d82f0a819953f201a6d2d73f487ec0288d9242212e9b3faf1d084f3c105730';
  IF NOT FOUND THEN RAISE EXCEPTION 'Unexpected intake publication predecessor'; END IF;
  IF (length(existing)-length(replace(existing,previous,'')))<>length(previous) THEN
    RAISE EXCEPTION 'Unexpected intake publication predecessor';
  END IF;
  EXECUTE replace(existing,previous,
    'IF NOT intake_faq_ai.publication_quality_passed(c.candidate_id,c.version) THEN');
END $$;

DROP TRIGGER faq_ai_legacy_publication ON content_intake.publications;
