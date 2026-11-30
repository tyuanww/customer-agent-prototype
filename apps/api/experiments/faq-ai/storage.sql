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
