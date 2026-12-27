-- GENERATED FILE. DO NOT EDIT. Run `pnpm db:migrations:generate` from the repository root.
-- 0093_access_query_plans; product overlay (not a frozen contract snapshot slice)
-- contract_set_id=cs-ai-c11-openapi-1.22.0-schema-1.25-db6ba13d4780
-- source_git_sha=db6ba13d4780a3abb1558e8673e016f7bfb5604e
-- source_schema_sha256=0620ee58a19543736f58b8dcf54ad5a2d0865cd48a74e24a245bbb384f1b7998
-- Reuse per-backend SQL plans for the ACL snapshot. Its helper inherits the
-- generic-plan setting during that call and uses the caller's setting otherwise.
SET LOCAL search_path = pg_catalog;

DO $migration$
DECLARE
  snapshot_oid CONSTANT oid := 'content_intake.access_snapshot(text,timestamptz,text[])'::regprocedure;
  sources_oid CONSTANT oid := 'content_intake.authorization_sources(text,text,timestamptz)'::regprocedure;
  sql_language CONSTANT oid := (SELECT oid FROM pg_language WHERE lanname = 'sql');
  snapshot_before pg_proc%ROWTYPE := (SELECT p FROM pg_proc p WHERE p.oid = snapshot_oid);
  sources_before pg_proc%ROWTYPE := (SELECT p FROM pg_proc p WHERE p.oid = sources_oid);
  snapshot_after pg_proc%ROWTYPE;
  sources_after pg_proc%ROWTYPE;
BEGIN
  -- These are the exact query bodies installed by 0082 and 0076, respectively.
  IF snapshot_before.prolang IS DISTINCT FROM sql_language
    OR snapshot_before.proconfig IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']
    OR encode(sha256(convert_to(snapshot_before.prosrc, 'UTF8')), 'hex')
      IS DISTINCT FROM '9bc7195ea3ab8c89aa9a5e2e07237062844fbf5284c845b485098f4b8b84a5d0'
  THEN
    RAISE EXCEPTION 'Unexpected predecessor for content_intake.access_snapshot';
  END IF;

  IF sources_before.prolang IS DISTINCT FROM sql_language
    OR encode(sha256(convert_to(sources_before.prosrc, 'UTF8')), 'hex')
      IS DISTINCT FROM 'bf6d75b5c1fdc9d01f240125f60db94d253a72e4bac8c0d3f29c5729ee4e0ebf'
  THEN
    RAISE EXCEPTION 'Unexpected predecessor for content_intake.authorization_sources';
  END IF;

  EXECUTE format($definition$
    CREATE OR REPLACE FUNCTION content_intake.access_snapshot(
      p_user_id text, p_at timestamptz, p_actions text[] DEFAULT NULL
    ) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    SET plan_cache_mode = force_generic_plan
    AS %L
  $definition$, 'BEGIN RETURN (' || snapshot_before.prosrc || '); END;');

  EXECUTE format($definition$
    CREATE OR REPLACE FUNCTION content_intake.authorization_sources(
      p_principal text, p_action text, p_at timestamptz
    ) RETURNS TABLE (
      scope_id content_intake.identifier,
      source_id content_intake.identifier,
      policy_version content_intake.version,
      store_set_version content_intake.version,
      valid_until timestamptz
    )
    LANGUAGE plpgsql STABLE SECURITY INVOKER
    SET search_path = pg_catalog
    AS %L
  $definition$, 'BEGIN RETURN QUERY ' || sources_before.prosrc || '; END;');

  SELECT * INTO STRICT snapshot_after FROM pg_proc WHERE oid = snapshot_oid;
  SELECT * INTO STRICT sources_after FROM pg_proc WHERE oid = sources_oid;

  -- Compare the default separately because its parsed catalog value embeds a source offset.
  IF to_jsonb(snapshot_before) - ARRAY['prolang', 'prosrc', 'proconfig', 'proargdefaults']
      IS DISTINCT FROM to_jsonb(snapshot_after) - ARRAY['prolang', 'prosrc', 'proconfig', 'proargdefaults']
    OR pg_get_expr(snapshot_before.proargdefaults, 0) IS DISTINCT FROM pg_get_expr(snapshot_after.proargdefaults, 0)
    OR to_jsonb(sources_before) - ARRAY['prolang', 'prosrc']
      IS DISTINCT FROM to_jsonb(sources_after) - ARRAY['prolang', 'prosrc']
  THEN
    RAISE EXCEPTION 'Plan reuse changed ACL function metadata';
  END IF;
END;
$migration$;
