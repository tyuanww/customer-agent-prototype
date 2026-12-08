\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '15s';
SET LOCAL search_path = pg_catalog;

CREATE OR REPLACE VIEW analytics.owner_current_release
WITH (security_barrier = true) AS
SELECT r.release_id, r.release_seq, r.tenant_id, r.published_at
FROM public.content_current c
JOIN public.content_releases r ON r.release_id = c.current_release_id
WHERE c.id = 1 AND r.status = 'published';

CREATE OR REPLACE VIEW analytics.owner_published_wording
WITH (security_barrier = true) AS
WITH live_release AS (SELECT * FROM analytics.owner_current_release),
     current_lineage AS MATERIALIZED (
  SELECT l.release_id, l.source_id, l.business_entry_id, l.script_version,
         l.candidate_id, l.candidate_version, scope.domain
  FROM content_intake.release_lineage l
  JOIN live_release r USING (release_id)
  JOIN content_intake.sources s USING (source_id)
  JOIN content_intake.scopes scope ON scope.scope_id = s.scope_id AND scope.tenant_id = r.tenant_id
  WHERE scope.domain IN ('presale', 'campaign', 'aftersale', 'product')
), materials AS MATERIALIZED (
  SELECT c.candidate_id, c.version, c.source_id, c.material
  FROM content_intake.candidate_versions c
  WHERE c.state = 'published' AND EXISTS (
    SELECT 1 FROM current_lineage l
    WHERE (l.candidate_id, l.candidate_version, l.source_id) = (c.candidate_id, c.version, c.source_id)
  )
), entries AS MATERIALIZED (
  SELECT m.candidate_id, m.version, m.source_id, e
  FROM materials m
  CROSS JOIN LATERAL jsonb_array_elements(m.material -> 'entries') e
  WHERE e ->> 'operation' = 'upsert'
)
SELECT r.release_id, 'release_item'::text AS record_type, i.script_id AS wording_id,
       i.script_version::bigint AS wording_version, i.category AS domain, NULL::text AS source_id,
       i.title, i.answer_text, i.effective_from, i.effective_to
FROM live_release r
JOIN public.release_items i USING (release_id)
UNION ALL
SELECT l.release_id, 'intake_entry', l.business_entry_id::text,
       l.script_version::bigint, l.domain, l.source_id::text, e.e ->> 'title', e.e ->> 'answerText',
       (e.e ->> 'effectiveFrom')::timestamptz, (e.e ->> 'effectiveTo')::timestamptz
FROM current_lineage l
JOIN entries e ON (e.candidate_id, e.version, e.source_id) = (l.candidate_id, l.candidate_version, l.source_id)
 AND e.e ->> 'businessEntryId' = l.business_entry_id
 AND (e.e ->> 'scriptVersion')::bigint = l.script_version;

CREATE OR REPLACE VIEW analytics.owner_material_batches
WITH (security_barrier = true) AS
SELECT 'legacy_import'::text AS record_type, b.import_batch_id AS batch_id,
       b.status AS batch_status, NULL::text AS candidate_id, NULL::bigint AS candidate_version,
       NULL::text AS candidate_status, b.created_at AS started_at, b.finished_at
FROM public.import_batches b
JOIN analytics.owner_current_release r USING (tenant_id)
UNION ALL
SELECT 'intake_parse', j.job_id::text, j.state, j.result_candidate_id::text,
       j.result_candidate_version::bigint, c.state, j.started_at, j.finished_at
FROM content_intake.parse_jobs j
JOIN content_intake.sources s USING (source_id)
JOIN content_intake.scopes scope USING (scope_id)
JOIN analytics.owner_current_release r ON r.tenant_id = scope.tenant_id
LEFT JOIN content_intake.candidate_versions c
  ON (c.candidate_id, c.version, c.source_id) = (j.result_candidate_id, j.result_candidate_version, j.source_id);

REVOKE ALL ON analytics.owner_current_release, analytics.owner_published_wording, analytics.owner_material_batches FROM PUBLIC;
GRANT SELECT ON analytics.owner_current_release, analytics.owner_published_wording, analytics.owner_material_batches TO app_owner_read;

DO $check$
BEGIN
  IF EXISTS (
    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='analytics'
      AND c.relname IN ('owner_current_release','owner_published_wording','owner_material_batches')
      AND (
        EXISTS (
          SELECT FROM aclexplode(c.relacl) a
          WHERE a.grantee<>c.relowner AND
            (a.grantee<>'app_owner_read'::regrole OR a.privilege_type<>'SELECT' OR a.is_grantable)
        )
        OR EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attacl IS NOT NULL)
      )
  ) THEN
    RAISE EXCEPTION 'Unexpected access on owner acceptance views';
  END IF;
END
$check$;

COMMIT;
