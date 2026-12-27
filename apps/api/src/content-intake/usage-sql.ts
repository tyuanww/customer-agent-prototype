const entries = `WITH materials AS MATERIALIZED (
  SELECT c.source_id,c.candidate_id,c.version,c.material FROM content_intake.candidate_versions c
  WHERE c.source_id=ANY($2::text[]) AND EXISTS (SELECT 1 FROM content_intake.release_lineage l
    WHERE l.release_id=$1 AND l.candidate_id=c.candidate_id AND l.candidate_version=c.version)),
  expanded AS (SELECT c.source_id,c.candidate_id,c.version,
    jsonb_array_elements(c.material->'entries') AS e FROM materials c)
  SELECT l.source_id,l.business_entry_id,e FROM expanded c JOIN content_intake.release_lineage l
    ON l.release_id=$1 AND l.source_id=c.source_id AND l.candidate_id=c.candidate_id
    AND l.candidate_version=c.version AND l.business_entry_id=c.e->>'businessEntryId'`;
const applies = `e->>'operation'='upsert'
  AND (cardinality($4::text[])=0 OR EXISTS (SELECT 1 FROM jsonb_array_elements(e->'productRefs') ref WHERE ref->>'id'=ANY($4::text[])))
  AND (cardinality($5::text[])=0 OR EXISTS (SELECT 1 FROM jsonb_array_elements(e->'scenarioRefs') ref WHERE ref->>'id'=ANY($5::text[])))
  AND NOT (coalesce(e->>'familySourceId','')='' AND jsonb_array_length(e->'productRefs')=0 AND jsonb_array_length(e->'scenarioRefs')=0
    AND EXISTS (SELECT 1 FROM content_intake.sources src JOIN content_intake.scopes sc USING (scope_id)
      WHERE src.source_id=entries.source_id AND sc.shop_id IS NULL))`;

const windowSql = `WITH entries AS MATERIALIZED (${entries}),
  applicable AS (
    SELECT *, (e->>'effectiveFrom')::timestamptz AS starts, (e->>'effectiveTo')::timestamptz AS ends
    FROM entries WHERE ${applies} AND ((e->>'effectiveTo') IS NULL OR (e->>'effectiveTo')::timestamptz>$3)),
  boundary AS (SELECT min(CASE WHEN starts>$3 THEN starts ELSE ends END) AS until FROM applicable)`;

export const contentDeadlineSql = `${windowSql} SELECT until FROM boundary`;

export const snapshotSql = `${windowSql},
  products AS MATERIALIZED (SELECT id,(n-1)::int slot FROM unnest(
    CASE WHEN cardinality($4::text[])=0 THEN ARRAY[NULL::text] ELSE $4 END) WITH ORDINALITY p(id,n)),
  scenarios AS MATERIALIZED (SELECT id,(n-1)::int slot FROM unnest(
    CASE WHEN cardinality($5::text[])=0 THEN ARRAY[NULL::text] ELSE $5 END) WITH ORDINALITY s(id,n)),
  eligible AS MATERIALIZED (SELECT source_id,business_entry_id,e FROM applicable WHERE starts<=$3),
  contexts AS MATERIALIZED (SELECT *,
    CASE WHEN jsonb_array_length(e->'productRefs')=0
      THEN CASE WHEN cardinality($4::text[])=0 THEN int4multirange(int4range(0,1)) ELSE int4multirange() END
      ELSE (SELECT range_agg(int4range(p.slot,p.slot+1)) FROM products p
        WHERE p.id=ANY(ARRAY(SELECT ref->>'id' FROM jsonb_array_elements(e->'productRefs') ref))) END product_mask,
    CASE WHEN jsonb_array_length(e->'scenarioRefs')=0
      THEN CASE WHEN cardinality($5::text[])=0 THEN int4multirange(int4range(0,1)) ELSE int4multirange() END
      ELSE (SELECT range_agg(int4range(s.slot,s.slot+1)) FROM scenarios s
        WHERE s.id=ANY(ARRAY(SELECT ref->>'id' FROM jsonb_array_elements(e->'scenarioRefs') ref))) END scenario_mask
    FROM eligible WHERE EXISTS (SELECT FROM eligible WHERE e->>'familySourceId' IS NOT NULL)),
  cells AS (
    SELECT source_id::text,business_entry_id::text,p.slot,scenario_mask required,NULL::int4multirange covered
      FROM contexts JOIN products p ON product_mask @> p.slot WHERE e->>'familySourceId' IS NULL
    UNION ALL
    SELECT e->>'familySourceId',e->>'familyBusinessEntryId',p.slot,NULL::int4multirange,scenario_mask
      FROM contexts JOIN products p ON product_mask @> p.slot WHERE e->>'familySourceId' IS NOT NULL),
  coverage AS (SELECT source_id,business_entry_id,slot,range_agg(required) required,range_agg(covered) covered
    FROM cells GROUP BY 1,2,3),
  choices AS (SELECT source_id,business_entry_id,bool_and(coalesce(covered @> required,false)) hide
    FROM coverage WHERE required IS NOT NULL GROUP BY 1,2),
  hidden AS MATERIALIZED (SELECT jsonb_object_agg(jsonb_build_array(source_id,business_entry_id)::text,true)
    FILTER(WHERE hide) AS keys FROM choices),
  visible AS (
    SELECT eligible.* FROM eligible CROSS JOIN hidden
    WHERE (hidden.keys IS NULL OR NOT hidden.keys ? jsonb_build_array(source_id,business_entry_id)::text)
      AND (source_id COLLATE "C",business_entry_id COLLATE "C")>($6::text COLLATE "C",$7::text COLLATE "C"))
SELECT boundary.until,visible.* FROM boundary LEFT JOIN visible ON true
ORDER BY source_id COLLATE "C",business_entry_id COLLATE "C" LIMIT $8`;
