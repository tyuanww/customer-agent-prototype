-- GENERATED FILE. DO NOT EDIT. Run `pnpm db:migrations:generate` from the repository root.
-- 0092_production_admin_query_policy; product overlay (not a frozen contract snapshot slice)
-- contract_set_id=cs-ai-c11-openapi-1.22.0-schema-1.25-db6ba13d4780
-- source_git_sha=db6ba13d4780a3abb1558e8673e016f7bfb5604e
-- source_schema_sha256=0620ee58a19543736f58b8dcf54ad5a2d0865cd48a74e24a245bbb384f1b7998
-- A controlled bootstrap can use the canonical query signer for the master
-- account. Ordinary roster grants signed by the same system remain excluded.
CREATE FUNCTION content_intake.production_admin_query_roots(
  p_tenant TEXT, p_app TEXT, p_at TIMESTAMPTZ
) RETURNS TABLE (grant_id content_intake.identifier)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT g.grant_id
  FROM content_intake.grants g
  JOIN content_intake.principals admin ON admin.principal_id = g.recipient_id
  JOIN content_intake.principal_facts facts
    ON facts.principal_id = admin.principal_id AND facts.facts_version = admin.current_facts_version
  JOIN content_intake.seat_posts post
    ON post.principal_id = admin.principal_id AND post.tenant_id = g.tenant_id AND post.app_id = g.app_id
  JOIN public.app_users account ON account.user_id = admin.user_id AND account.is_active AND account.role = 'owner'
  JOIN content_intake.store_set_current store_set
    ON store_set.tenant_id = g.tenant_id AND store_set.app_id = g.app_id AND store_set.version = g.store_set_version
  JOIN content_intake.store_set_members member
    ON member.tenant_id = g.tenant_id AND member.app_id = g.app_id AND member.version = store_set.version
    AND member.scope_id = g.scope_id AND member.source_id = g.source_id
  WHERE g.tenant_id = p_tenant AND g.app_id = p_app AND g.kind = 'business' AND g.action = 'query'
    AND g.parent_grant_id IS NULL AND g.steward_id = g.recipient_id AND g.roster_job_id IS NULL
    AND g.revoked_at IS NULL AND g.starts_at <= p_at AND p_at < g.expires_at
    AND p_at < member.content_valid_until
    AND admin.identity_scope = 'production-admin'
    AND facts.enabled AND facts.checked_at <= p_at AND p_at < facts.valid_until
    AND post.job_id = 'job-master-account' AND facts.job_id = post.job_id
    AND facts.department_ids = ARRAY[post.department_id]::TEXT[]
    AND content_intake.role_allows('director', 'query')
    AND EXISTS (
      SELECT 1 FROM backend_identity.subject_bindings b
      WHERE b.user_id = admin.user_id AND content_intake.password_login_allowed(b.binding_id)
    )
    AND g.issuer_id = left('sys_query_' || encode(sha256(convert_to(p_tenant || ':' || p_app, 'UTF8')), 'hex'), 72)
    AND EXISTS (
      SELECT 1 FROM content_intake.principals signer
      JOIN backend_identity.subject_bindings b ON b.user_id = signer.user_id
      WHERE signer.principal_id = g.issuer_id
        AND signer.tenant_id = p_tenant AND signer.app_id = p_app
        AND signer.identity_scope = 'content-intake-system' AND signer.person_key = 'query-signer'
        AND b.enabled AND b.provider = 'synthetic' AND b.role = 'owner'
    )
$$;

REVOKE ALL ON FUNCTION content_intake.production_admin_query_roots(TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION content_intake.production_admin_query_roots(TEXT, TEXT, TIMESTAMPTZ) TO cs_ai_definer;

CREATE OR REPLACE FUNCTION content_intake.restamp_query_grants_for_policy() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
  v_roster_issuer TEXT := left('sys_query_' || encode(
    pg_catalog.sha256(pg_catalog.convert_to(NEW.tenant_id || ':' || NEW.app_id, 'UTF8')), 'hex'), 72);
BEGIN
  UPDATE content_intake.grants grant_row
     SET version = grant_row.version + 1,
         last_change_reason = '策略版本变更。',
         policy_version = NEW.version
   WHERE grant_row.tenant_id = NEW.tenant_id
     AND grant_row.app_id = NEW.app_id
     AND grant_row.kind = 'business'
     AND grant_row.action = 'query'
     AND grant_row.revoked_at IS NULL
     AND grant_row.expires_at > v_now
     AND grant_row.policy_version IS DISTINCT FROM NEW.version
     AND (
       grant_row.issuer_id IS DISTINCT FROM v_roster_issuer
       -- Continue the already current approval. Stale historical approvals need
       -- an explicit owner-reviewed recovery with the exact grant IDs.
       OR (NEW.version > OLD.version AND grant_row.policy_version = OLD.version
         AND grant_row.grant_id IN (
           SELECT root.grant_id FROM content_intake.production_admin_query_roots(NEW.tenant_id, NEW.app_id, v_now) root
         ))
     );
  RETURN NULL;
END;
$$;
