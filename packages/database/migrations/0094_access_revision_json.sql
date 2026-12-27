-- GENERATED FILE. DO NOT EDIT. Run `pnpm db:migrations:generate` from the repository root.
-- 0094_access_revision_json; product overlay (not a frozen contract snapshot slice)
-- contract_set_id=cs-ai-c11-openapi-1.22.0-schema-1.25-db6ba13d4780
-- source_git_sha=db6ba13d4780a3abb1558e8673e016f7bfb5604e
-- source_schema_sha256=0620ee58a19543736f58b8dcf54ad5a2d0865cd48a74e24a245bbb384f1b7998
SET LOCAL search_path = pg_catalog, pg_temp;

DO $migration$
DECLARE
  snapshot_oid CONSTANT oid := 'content_intake.access_snapshot(text,timestamptz,text[])'::regprocedure;
  expression CONSTANT text := $re$jsonb_agg\(jsonb_build_array\(([^()]*)\) ORDER BY grant_row\.grant_id\), '\[\]'::jsonb\)::TEXT$re$;
  previous pg_proc%ROWTYPE := (SELECT p FROM pg_proc p WHERE p.oid = snapshot_oid);
  installed pg_proc%ROWTYPE;
  revised text;
BEGIN
  IF encode(sha256(convert_to(previous.prosrc, 'UTF8')), 'hex')
      IS DISTINCT FROM '8d20fcd219cd01c0c8aadaafdbcba0ed665112526eb2401ade729a732e03a9a6'
    OR regexp_count(previous.prosrc, expression) <> 1
  THEN
    RAISE EXCEPTION 'Unexpected predecessor for content_intake.access_snapshot';
  END IF;

  revised := regexp_replace(previous.prosrc, expression,
    $replacement$json_agg(json_build_array(\1) ORDER BY grant_row.grant_id), '[]'::json)::TEXT$replacement$);
  EXECUTE replace(pg_get_functiondef(snapshot_oid), previous.prosrc, revised);

  SELECT * INTO STRICT installed FROM pg_proc WHERE oid = snapshot_oid;
  IF installed.prosrc IS DISTINCT FROM revised
    OR to_jsonb(installed) - ARRAY['prosrc', 'proargdefaults']
      IS DISTINCT FROM to_jsonb(previous) - ARRAY['prosrc', 'proargdefaults']
    OR pg_get_expr(installed.proargdefaults, 0) IS DISTINCT FROM pg_get_expr(previous.proargdefaults, 0)
  THEN
    RAISE EXCEPTION 'Revision aggregation changed other access_snapshot attributes';
  END IF;
END;
$migration$;
