-- schema.v1.37 ordered upgrade. Apply after the pinned product publication predecessor.
-- Installed only in an explicitly enabled, ephemeral synthetic host.
CREATE SCHEMA intake_faq_ai;

CREATE TABLE intake_faq_ai.runners (
  identity_id content_intake.identifier NOT NULL,
  tenant_id content_intake.identifier NOT NULL,
  app_id content_intake.identifier NOT NULL,
  source_id content_intake.identifier NOT NULL REFERENCES content_intake.sources,
  model_id content_intake.identifier NOT NULL,
  credential_sha256 content_intake.sha256 PRIMARY KEY,
  can_edit boolean NOT NULL,
  can_review boolean NOT NULL,
  valid_until timestamptz NOT NULL,
  UNIQUE (identity_id, tenant_id, app_id, source_id, model_id)
);

CREATE FUNCTION intake_faq_ai.lock_runner(p_credential text,p_tenant text,p_app text,p_source text,p_action text)
RETURNS TABLE(identity_id text,model_id text,valid_until timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.identity_id,r.model_id,r.valid_until FROM intake_faq_ai.runners r
  WHERE r.credential_sha256=p_credential AND r.tenant_id=p_tenant AND r.app_id=p_app AND r.source_id=p_source
    AND ((p_action='edit' AND r.can_edit) OR (p_action='review' AND r.can_review))
  FOR SHARE
$$;

CREATE TABLE intake_faq_ai.runs (
  run_id content_intake.identifier PRIMARY KEY,
  identity_id content_intake.identifier NOT NULL,
  tenant_id content_intake.identifier NOT NULL,
  app_id content_intake.identifier NOT NULL,
  source_id content_intake.identifier NOT NULL,
  model_id content_intake.identifier NOT NULL,
  operator_id content_intake.identifier NOT NULL,
  facts_version content_intake.version NOT NULL,
  revocation_generation content_intake.generation NOT NULL,
  payload_sha256 content_intake.sha256 NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (identity_id, tenant_id, app_id, source_id, model_id)
    REFERENCES intake_faq_ai.runners(identity_id, tenant_id, app_id, source_id, model_id),
  FOREIGN KEY (operator_id, tenant_id, app_id)
    REFERENCES content_intake.principals(principal_id, tenant_id, app_id),
  FOREIGN KEY (operator_id, facts_version) REFERENCES content_intake.principal_facts(principal_id, facts_version)
);

CREATE TABLE intake_faq_ai.edits (
  run_id content_intake.identifier PRIMARY KEY REFERENCES intake_faq_ai.runs,
  job_id content_intake.identifier NOT NULL UNIQUE REFERENCES content_intake.parse_jobs,
  prior_id content_intake.identifier NOT NULL,
  prior_version content_intake.version NOT NULL,
  prior_digest content_intake.sha256 NOT NULL,
  source_id content_intake.identifier NOT NULL,
  object_id content_intake.identifier NOT NULL,
  object_sha256 content_intake.sha256 NOT NULL,
  human_contributors text[] NOT NULL CHECK (cardinality(human_contributors) BETWEEN 1 AND 100),
  FOREIGN KEY (prior_id, prior_version, prior_digest) REFERENCES content_intake.candidate_versions(candidate_id, version, digest),
  FOREIGN KEY (prior_id, prior_version, source_id) REFERENCES content_intake.candidate_versions(candidate_id, version, source_id),
  FOREIGN KEY (object_id, source_id, object_sha256) REFERENCES content_intake.objects(object_id, source_id, sha256)
);

CREATE TABLE intake_faq_ai.edit_results (
  run_id content_intake.identifier PRIMARY KEY REFERENCES intake_faq_ai.edits,
  candidate_id content_intake.identifier NOT NULL,
  candidate_version content_intake.version NOT NULL,
  candidate_digest content_intake.sha256 NOT NULL,
  UNIQUE (candidate_id, candidate_version),
  FOREIGN KEY (candidate_id, candidate_version, candidate_digest) REFERENCES content_intake.candidate_versions(candidate_id, version, digest)
);

CREATE TABLE intake_faq_ai.reviews (
  run_id content_intake.identifier PRIMARY KEY REFERENCES intake_faq_ai.runs,
  candidate_id content_intake.identifier NOT NULL,
  candidate_version content_intake.version NOT NULL,
  candidate_digest content_intake.sha256 NOT NULL,
  phase text NOT NULL CHECK (phase IN ('initial', 'expanded')),
  selection_sha256 content_intake.sha256 NOT NULL,
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array'
    AND jsonb_array_length(checks) BETWEEN 1 AND 5000 AND octet_length(checks::text) <= 8388608),
  decision text NOT NULL CHECK (decision IN ('expansion_required', 'passed', 'revision_required', 'blocked')),
  UNIQUE (candidate_id, candidate_version, phase),
  FOREIGN KEY (candidate_id, candidate_version, candidate_digest)
    REFERENCES content_intake.quality_plans(candidate_id, candidate_version, candidate_digest)
);

-- The original parser owns candidate validation. A successful parse and its
-- edit attribution commit together, including on a lost HTTP response.
CREATE FUNCTION intake_faq_ai.bind_edit_result() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE e intake_faq_ai.edits; c content_intake.candidate_versions;
BEGIN
  IF NEW.state IS DISTINCT FROM 'validated' THEN RETURN NEW; END IF;
  SELECT * INTO e FROM intake_faq_ai.edits WHERE job_id=NEW.job_id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM intake_faq_ai.runs r JOIN intake_faq_ai.runners a
      USING(identity_id,tenant_id,app_id,source_id,model_id)
    WHERE r.run_id=e.run_id AND r.operator_id=NEW.actor_id AND a.can_edit AND clock_timestamp()<a.valid_until
    FOR SHARE OF a
  ) THEN RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='PERMISSION_CHANGED'; END IF;
  SELECT * INTO STRICT c FROM content_intake.candidate_versions
    WHERE candidate_id=NEW.result_candidate_id AND version=NEW.result_candidate_version;
  IF (NEW.expected_prior_id,NEW.expected_prior_version,NEW.expected_prior_digest,NEW.source_id,NEW.object_id)
      IS DISTINCT FROM (e.prior_id,e.prior_version,e.prior_digest,e.source_id,e.object_id)
    OR (c.source_id,c.object_id,c.file_sha256) IS DISTINCT FROM (e.source_id,e.object_id,e.object_sha256) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MATERIAL_CHANGED';
  END IF;
  IF c.risk='routine' AND EXISTS (
    SELECT 1 FROM content_intake.candidate_versions WHERE candidate_id=e.prior_id AND version=e.prior_version AND risk='critical'
  ) THEN RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MATERIAL_CHANGED'; END IF;
  INSERT INTO intake_faq_ai.edit_results VALUES(e.run_id,c.candidate_id,c.version,c.digest);
  RETURN NEW;
END
$$;
CREATE TRIGGER faq_ai_edit_result AFTER UPDATE OF result_candidate_id ON content_intake.parse_jobs
  FOR EACH ROW EXECUTE FUNCTION intake_faq_ai.bind_edit_result();

-- A peer on the frozen human wire has no AI-aware publication decision.
CREATE FUNCTION intake_faq_ai.hold_legacy_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM intake_faq_ai.edit_results
    WHERE candidate_id=NEW.candidate_id AND candidate_version=NEW.candidate_version) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MATERIAL_CHANGED';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER faq_ai_legacy_publication BEFORE INSERT ON content_intake.publications
  FOR EACH ROW EXECUTE FUNCTION intake_faq_ai.hold_legacy_publication();

CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON intake_faq_ai.runs
  FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON intake_faq_ai.edits
  FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON intake_faq_ai.edit_results
  FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history();
CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON intake_faq_ai.reviews
  FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history();

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA intake_faq_ai FROM PUBLIC;
GRANT USAGE ON SCHEMA intake_faq_ai TO intake_business;
GRANT EXECUTE ON FUNCTION intake_faq_ai.lock_runner(text,text,text,text,text) TO intake_business;
GRANT SELECT ON intake_faq_ai.runs, intake_faq_ai.edits, intake_faq_ai.reviews, intake_faq_ai.edit_results TO intake_business;
GRANT INSERT ON intake_faq_ai.runs, intake_faq_ai.edits, intake_faq_ai.reviews TO intake_business;

-- DRAFT. Prerequisite: approved FAQ AI storage and the pinned publication predecessor.
-- Verified below in an isolated PostgreSQL 15 host. Apply as one transaction.
DO $$
DECLARE
  predecessor regprocedure:='content_intake.publish_candidate(text,jsonb,jsonb)'::regprocedure;
BEGIN
  PERFORM 1 FROM pg_catalog.pg_proc p
  WHERE p.oid=predecessor AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
    AND pg_get_userbyid(p.proowner)='intake_runtime_fn_owner'
    AND encode(public.digest(p.prosrc,'sha256'),'hex')='02d82f0a819953f201a6d2d73f487ec0288d9242212e9b3faf1d084f3c105730';
  IF NOT FOUND THEN RAISE EXCEPTION 'Unexpected intake publication predecessor'; END IF;
END $$;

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

CREATE OR REPLACE FUNCTION content_intake.publish_candidate(p_actor TEXT, p_request JSONB, p_observation JSONB)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  c content_intake.candidate_versions;
  s content_intake.sources;
  k content_intake.scopes;
  a content_intake.principals;
  confirmation content_intake.source_confirmations;
  v_base TEXT;
  v_deadline TIMESTAMPTZ;
  v_actor_until TIMESTAMPTZ;
  v_issued_at TIMESTAMPTZ := clock_timestamp();
  v_inherited_until TIMESTAMPTZ;
  v_owner_until TIMESTAMPTZ;
  v_ticket TEXT;
  v_release TEXT;
  v_announcement TEXT;
  v_seq BIGINT;
  v_hash TEXT;
  v_tenant TEXT;
  v_receipt JSONB;
  resource_format boolean;
BEGIN
  IF p_request->'confirmed' IS DISTINCT FROM 'true'::jsonb OR p_request ? 'approvalEvidenceVersion' THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MODE_CONFLICT';
  END IF;
  PERFORM backend_review.lock_content();
  PERFORM pg_advisory_xact_lock(hashtext('cs_ai_content_publish'));
  SELECT * INTO c FROM content_intake.candidate_versions
    WHERE candidate_id=p_request#>>'{key,candidateId}' AND version=(p_request#>>'{key,version}')::bigint;
  IF NOT FOUND OR c.digest IS DISTINCT FROM p_request#>>'{key,digest}' THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MATERIAL_CHANGED';
  END IF;
  resource_format:=c.canonical_encoding='candidate-sop-resource-disable-v1';
  IF resource_format THEN PERFORM content_intake.assert_sop_resource_material(p_actor,c.source_id,c.base_release_id,c.material,'publish'); END IF;
  IF c.publication_policy<>'direct-v1' THEN RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MODE_CONFLICT'; END IF;
  IF c.state='published' THEN RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='ALREADY_PUBLISHED'; END IF;
  IF c.state NOT IN ('awaiting-evidence','ready') THEN RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MATERIAL_CHANGED'; END IF;
  SELECT * INTO STRICT s FROM content_intake.sources WHERE source_id=c.source_id;
  SELECT * INTO STRICT k FROM content_intake.scopes WHERE scope_id=c.scope_id;
  SELECT * INTO a FROM content_intake.principals WHERE principal_id=p_actor;
  v_actor_until := content_intake.authorization_deadline(p_actor,'publish',c.scope_id,c.source_id,clock_timestamp());
  IF v_actor_until IS NULL OR NOT EXISTS (SELECT 1 FROM backend_identity.subject_bindings WHERE user_id=a.user_id AND enabled) THEN
    RAISE EXCEPTION USING ERRCODE='ZA005', MESSAGE='SCOPE_DENIED';
  END IF;
  IF s.mode<>'v2-preview' OR s.current_mapping_version<>c.source_version THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MODE_CONFLICT';
  END IF;
  SELECT current_release_id INTO v_base FROM public.content_current WHERE id=1 FOR UPDATE;
  IF c.base_release_id IS DISTINCT FROM v_base OR c.base_release_id IS DISTINCT FROM p_request->>'baseReleaseId' THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='BASE_CHANGED';
  END IF;
  -- A missing catalog baseline is still refused. A registered baseline may
  -- already have release_items in the target domain. Those rows are copied
  -- below and are not deleted here. An uncataloged base still gets no identity map.
  IF v_base IS NULL OR NOT EXISTS (SELECT 1 FROM content_intake.release_catalogs WHERE release_id=v_base) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MODE_CONFLICT';
  END IF;
  IF EXISTS (SELECT 1 FROM content_intake.release_revocations WHERE release_id=v_base) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='APPROVAL_REVOKED';
  END IF;
  SELECT cr.source_binding_hash,cr.tenant_id INTO v_hash,v_tenant FROM public.content_releases cr
    JOIN public.v_release_source_gate gate USING(release_id) WHERE cr.release_id=v_base AND gate.source_gate_ready;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
  END IF;
  -- Column default is unassigned. Adopt the registered scope before owner
  -- acceptance reads this row. FOUND after the UPDATE is that UPDATE, not the
  -- SELECT above. Two explicit different tenants still mismatch below.
  IF v_tenant='default' AND k.tenant_id IS DISTINCT FROM 'default' THEN
    UPDATE public.content_releases SET tenant_id=k.tenant_id
      WHERE release_id=v_base AND tenant_id='default';
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
    END IF;
    v_tenant := k.tenant_id;
  END IF;
  IF v_tenant<>k.tenant_id OR NOT public.owner_acceptance_release_content_ready(v_base) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
  END IF;
  IF c.source_evidence_version IS DISTINCT FROM (p_request->>'sourceEvidenceVersion')::bigint THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
  END IF;
  SELECT * INTO confirmation FROM content_intake.source_confirmations WHERE candidate_id=c.candidate_id
    AND candidate_version=c.version AND evidence_version=c.source_evidence_version;
  IF NOT FOUND OR confirmation.candidate_digest<>c.digest OR confirmation.object_sha256<>c.file_sha256 THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
  END IF;
  IF NOT intake_faq_ai.publication_quality_passed(c.candidate_id,c.version) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='MATERIAL_CHANGED', DETAIL='QUALITY_NOT_PASSED';
  END IF;
  -- Inheriting an unchanged entry still requires its original source/material
  -- binding. A new direct source cannot make stale inherited material current.
  IF EXISTS (SELECT 1 FROM content_intake.release_lineage l
    JOIN content_intake.candidate_versions prior ON prior.candidate_id=l.candidate_id AND prior.version=l.candidate_version
    JOIN content_intake.sources src ON src.source_id=l.source_id
    LEFT JOIN content_intake.source_confirmations sc ON sc.candidate_id=prior.candidate_id
      AND sc.candidate_version=prior.version AND sc.evidence_version=prior.source_evidence_version
    WHERE l.release_id=v_base AND (l.source_id<>c.source_id OR (resource_format AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(c.material->'differences') d WHERE d->>'businessEntryId'=l.business_entry_id))) AND (src.mode<>'v2-preview'
      OR src.current_mapping_version<>prior.source_version OR prior.state<>'published'
      OR sc.candidate_digest IS DISTINCT FROM prior.digest OR sc.object_sha256 IS DISTINCT FROM prior.file_sha256)) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
  END IF;
  -- Direct rows have no approval. Legacy candidate and corrective-rollback
  -- provenance retain their own current approval, without refreshing it here.
  SELECT min(facts.valid_until) INTO v_inherited_until FROM (
    SELECT review_request_id FROM content_intake.release_lineage
      WHERE release_id=v_base AND (source_id<>c.source_id OR (resource_format AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(c.material->'differences') d WHERE d->>'businessEntryId'=business_entry_id))) AND publication_policy='approval-v1'
    UNION SELECT review_request_id FROM content_intake.release_rollback_lineage WHERE release_id=v_base
  ) inherited JOIN content_intake.approval_current cur USING(review_request_id)
    JOIN content_intake.approval_facts facts ON facts.review_request_id=cur.review_request_id AND facts.facts_version=cur.facts_version;
  IF EXISTS (SELECT 1 FROM (
    SELECT review_request_id FROM content_intake.release_lineage
      WHERE release_id=v_base AND (source_id<>c.source_id OR (resource_format AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(c.material->'differences') d WHERE d->>'businessEntryId'=business_entry_id))) AND publication_policy='approval-v1'
    UNION SELECT review_request_id FROM content_intake.release_rollback_lineage WHERE release_id=v_base
  ) inherited JOIN content_intake.review_bindings binding USING(review_request_id)
    LEFT JOIN content_intake.approval_current cur USING(review_request_id)
    LEFT JOIN content_intake.approval_facts facts ON facts.review_request_id=cur.review_request_id AND facts.facts_version=cur.facts_version
    WHERE facts.state IS DISTINCT FROM 'approved' OR facts.checked_at>clock_timestamp() OR facts.valid_until<=clock_timestamp()
      OR facts.package_verified_sha256 IS DISTINCT FROM binding.package_sha256) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='APPROVAL_UNAVAILABLE';
  END IF;
  SELECT min(public.owner_acceptance_instant(accepted.record->'expires_at')) INTO v_owner_until
    FROM public.release_items item JOIN public.owner_acceptance_records accepted
      ON accepted.tenant_id=v_tenant AND accepted.record_sha256=item.owner_acceptance_record_sha256
    WHERE item.release_id=v_base AND item.review_mode='owner_acceptance';
  -- Catalogs preserve expired and future entries; readers apply their original
  -- windows. Copying an already-ended window does not revive it. Only a deadline
  -- still ahead at admission can expire during this commit.
  v_deadline := least(v_issued_at+interval '60 seconds',v_actor_until,v_inherited_until,v_owner_until,
    (SELECT min(content_valid_until) FROM content_intake.release_lineage
      WHERE release_id=v_base AND (source_id<>c.source_id OR (resource_format AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(c.material->'differences') d WHERE d->>'businessEntryId'=business_entry_id))) AND content_valid_until>v_issued_at),
    (SELECT min((e->>'effectiveTo')::timestamptz) FROM jsonb_array_elements(c.material->'entries') e
      WHERE (e->>'effectiveTo')::timestamptz>v_issued_at));
  IF v_deadline<=clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='TICKET_EXPIRED';
  END IF;
  INSERT INTO content_intake.write_attempts(actor_id,operation_id,action,candidate_id,candidate_version,candidate_digest,
    payload_digest,base_release_id,source_evidence_version,approval_evidence_version,state,created_at,publication_policy)
    VALUES (p_actor,p_request->>'operationId','publish',c.candidate_id,c.version,c.digest,
      encode(public.digest(public.jsonb_jcs(p_request),'sha256'),'hex'),v_base,c.source_evidence_version,NULL,'pending',clock_timestamp(),'direct-v1');
  v_ticket := encode(public.digest(public.gen_random_bytes(32),'sha256'),'hex');
  INSERT INTO content_intake.commit_tickets(ticket_hash,actor_id,action,operation_id,candidate_generation,
    actor_facts_version,actor_generation,issued_at,expires_at,publication_policy)
    VALUES (v_ticket,p_actor,'publish',p_request->>'operationId',c.revocation_generation,a.current_facts_version,a.revocation_generation,
      v_issued_at,v_deadline,'direct-v1');
  INSERT INTO content_intake.commit_ticket_sources VALUES (v_ticket,c.source_id,s.revocation_generation,s.mode_version,confirmation.revocation_generation);
  -- Quality may finish after source confirmation. Readiness is projected on
  -- reads; only this final transaction promotes the persisted state after all
  -- gates above passed, preserving the original candidate transition graph.
  UPDATE content_intake.candidate_versions SET state='ready',updated_at=clock_timestamp()
    WHERE candidate_id=c.candidate_id AND version=c.version AND state='awaiting-evidence';
  UPDATE content_intake.candidate_versions SET state='publishing',updated_at=clock_timestamp() WHERE candidate_id=c.candidate_id AND version=c.version;
  PERFORM set_config('app.publishing','on',true);
  v_seq := nextval('public.content_release_seq');
  v_release := 'rel_' || v_seq;
  v_announcement := 'ann_' || v_seq;
  UPDATE public.content_releases SET status='superseded' WHERE release_id=v_base;
  INSERT INTO public.content_releases(release_id,release_seq,title,summary,status,source_binding_hash,published_by,published_by_role,tenant_id)
    VALUES (v_release,v_seq,p_request->>'title',p_request->>'summary','published',v_hash,a.user_id,(SELECT role FROM backend_identity.subject_bindings WHERE user_id=a.user_id),v_tenant);
  INSERT INTO public.release_source_bindings(release_id,domain,source_version_id)
    SELECT v_release,domain,source_version_id FROM public.release_source_bindings WHERE release_id=v_base;
  -- Composite-row copying preserves every legacy field, including owner evidence.
  INSERT INTO public.release_items SELECT (jsonb_populate_record(NULL::public.release_items,to_jsonb(item)||jsonb_build_object('release_id',v_release))).*
    FROM public.release_items item WHERE release_id=v_base;
  IF NOT public.owner_acceptance_release_content_ready(v_release) THEN
    RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='SOURCE_MISMATCH';
  END IF;
  INSERT INTO content_intake.release_catalogs(release_id,format_version,graph_parent_release_id) VALUES (v_release,'intake-v2.1',v_base);
  INSERT INTO content_intake.release_lineage(release_id,source_id,business_entry_id,script_version,
    candidate_id,candidate_version,review_request_id,content_valid_until,publication_policy) SELECT v_release,source_id,business_entry_id,script_version,
    candidate_id,candidate_version,review_request_id,content_valid_until,publication_policy FROM content_intake.release_lineage
    WHERE release_id=v_base AND (source_id<>c.source_id OR (resource_format AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(c.material->'differences') d WHERE d->>'businessEntryId'=business_entry_id)));
  -- Include explicit disables for immutable version history and later re-enable.
  -- Readers filter operation/time; they must never infer deletion from missing rows.
  INSERT INTO content_intake.release_lineage(release_id,source_id,business_entry_id,script_version,
    candidate_id,candidate_version,review_request_id,content_valid_until,publication_policy) SELECT v_release,c.source_id,e->>'businessEntryId',(e->>'scriptVersion')::bigint,
    c.candidate_id,c.version,NULL,coalesce((e->>'effectiveTo')::timestamptz,'infinity'::timestamptz),'direct-v1'
    FROM jsonb_array_elements(c.material->'entries') e
    WHERE NOT resource_format OR EXISTS(SELECT 1 FROM jsonb_array_elements(c.material->'differences') d WHERE d->>'businessEntryId'=e->>'businessEntryId');
  IF v_deadline<=clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='ZA003', MESSAGE='TICKET_EXPIRED'; END IF;
  v_deadline:=least(v_deadline,content_intake.project_sop_graph_release(v_release,v_base,c.candidate_id,c.version));
  IF v_deadline<=clock_timestamp() THEN RAISE EXCEPTION USING ERRCODE='ZA003',MESSAGE='TICKET_EXPIRED'; END IF;
  UPDATE public.content_current SET current_release_id=v_release,updated_at=clock_timestamp() WHERE id=1;
  INSERT INTO public.announcements(announcement_id,release_id,title,summary) VALUES (v_announcement,v_release,p_request->>'title',p_request->>'summary');
  INSERT INTO content_intake.publications(candidate_id,candidate_version,actor_id,action,operation_id,release_id,announcement_id,publication_policy,confirmed_at)
    VALUES (c.candidate_id,c.version,p_actor,'publish',p_request->>'operationId',v_release,v_announcement,'direct-v1',v_issued_at);
  UPDATE content_intake.write_attempts SET state='published' WHERE actor_id=p_actor AND action='publish' AND operation_id=p_request->>'operationId';
  UPDATE content_intake.candidate_versions SET state='published',updated_at=clock_timestamp() WHERE candidate_id=c.candidate_id AND version=c.version;
  UPDATE content_intake.commit_tickets SET consumed_at=clock_timestamp() WHERE ticket_hash=v_ticket;
  v_receipt := jsonb_build_object('operationId',p_request->>'operationId','key',p_request->'key','action','publish',
    'state','published','releaseId',v_release,'announcementId',v_announcement,'reason',NULL);
  IF resource_format THEN v_receipt:=v_receipt||jsonb_build_object('resourceDisableLineage',jsonb_build_object(
    'materialDigest',c.digest,'resourceDisableSetDigest',c.material->>'resourceDisableSetDigest',
    'resourceDisableCount',(c.material->>'resourceDisableCount')::integer)); END IF;
  RETURN jsonb_build_object('receipt',v_receipt,'validUntil',v_deadline);
END;
$$;

DROP TRIGGER faq_ai_legacy_publication ON content_intake.publications;
