# schema `intake_faq_ai`

本文件由 `pnpm --filter @customer-agent/database dictionary` 从真实库生成。不要手改：下一次生成会覆盖，`--check` 会因此失败。

## 关系（5）

### edit_results

| 列 | 类型 | 可空 | 默认 | 备注 |
| --- | --- | --- | --- | --- |
| `run_id` | `content_intake.identifier` | 否 |  |  |
| `candidate_id` | `content_intake.identifier` | 否 |  |  |
| `candidate_version` | `content_intake.version` | 否 |  |  |
| `candidate_digest` | `content_intake.sha256` | 否 |  |  |

约束：

| 名称 | 类型 | 定义 |
| --- | --- | --- |
| `edit_results_candidate_id_candidate_version_candidate_dige_fkey` | F | FOREIGN KEY (candidate_id, candidate_version, candidate_digest) REFERENCES content_intake.candidate_versions(candidate_id, version, digest) |
| `edit_results_candidate_id_candidate_version_key` | U | UNIQUE (candidate_id, candidate_version) |
| `edit_results_pkey` | P | PRIMARY KEY (run_id) |
| `edit_results_run_id_fkey` | F | FOREIGN KEY (run_id) REFERENCES intake_faq_ai.edits(run_id) |

索引：

| 名称 | 定义 |
| --- | --- |
| `edit_results_candidate_id_candidate_version_key` | CREATE UNIQUE INDEX edit_results_candidate_id_candidate_version_key ON intake_faq_ai.edit_results USING btree (candidate_id, candidate_version) |
| `edit_results_pkey` | CREATE UNIQUE INDEX edit_results_pkey ON intake_faq_ai.edit_results USING btree (run_id) |

### edits

| 列 | 类型 | 可空 | 默认 | 备注 |
| --- | --- | --- | --- | --- |
| `run_id` | `content_intake.identifier` | 否 |  |  |
| `job_id` | `content_intake.identifier` | 否 |  |  |
| `prior_id` | `content_intake.identifier` | 否 |  |  |
| `prior_version` | `content_intake.version` | 否 |  |  |
| `prior_digest` | `content_intake.sha256` | 否 |  |  |
| `source_id` | `content_intake.identifier` | 否 |  |  |
| `object_id` | `content_intake.identifier` | 否 |  |  |
| `object_sha256` | `content_intake.sha256` | 否 |  |  |
| `human_contributors` | `text[]` | 否 |  |  |

约束：

| 名称 | 类型 | 定义 |
| --- | --- | --- |
| `edits_human_contributors_check` | C | CHECK (((cardinality(human_contributors) >= 1) AND (cardinality(human_contributors) <= 100))) |
| `edits_job_id_fkey` | F | FOREIGN KEY (job_id) REFERENCES content_intake.parse_jobs(job_id) |
| `edits_job_id_key` | U | UNIQUE (job_id) |
| `edits_object_id_source_id_object_sha256_fkey` | F | FOREIGN KEY (object_id, source_id, object_sha256) REFERENCES content_intake.objects(object_id, source_id, sha256) |
| `edits_pkey` | P | PRIMARY KEY (run_id) |
| `edits_prior_id_prior_version_prior_digest_fkey` | F | FOREIGN KEY (prior_id, prior_version, prior_digest) REFERENCES content_intake.candidate_versions(candidate_id, version, digest) |
| `edits_prior_id_prior_version_source_id_fkey` | F | FOREIGN KEY (prior_id, prior_version, source_id) REFERENCES content_intake.candidate_versions(candidate_id, version, source_id) |
| `edits_run_id_fkey` | F | FOREIGN KEY (run_id) REFERENCES intake_faq_ai.runs(run_id) |

索引：

| 名称 | 定义 |
| --- | --- |
| `edits_job_id_key` | CREATE UNIQUE INDEX edits_job_id_key ON intake_faq_ai.edits USING btree (job_id) |
| `edits_pkey` | CREATE UNIQUE INDEX edits_pkey ON intake_faq_ai.edits USING btree (run_id) |

### reviews

| 列 | 类型 | 可空 | 默认 | 备注 |
| --- | --- | --- | --- | --- |
| `run_id` | `content_intake.identifier` | 否 |  |  |
| `candidate_id` | `content_intake.identifier` | 否 |  |  |
| `candidate_version` | `content_intake.version` | 否 |  |  |
| `candidate_digest` | `content_intake.sha256` | 否 |  |  |
| `phase` | `text` | 否 |  |  |
| `selection_sha256` | `content_intake.sha256` | 否 |  |  |
| `checks` | `jsonb` | 否 |  |  |
| `decision` | `text` | 否 |  |  |

约束：

| 名称 | 类型 | 定义 |
| --- | --- | --- |
| `reviews_candidate_id_candidate_version_candidate_digest_fkey` | F | FOREIGN KEY (candidate_id, candidate_version, candidate_digest) REFERENCES content_intake.quality_plans(candidate_id, candidate_version, candidate_digest) |
| `reviews_candidate_id_candidate_version_phase_key` | U | UNIQUE (candidate_id, candidate_version, phase) |
| `reviews_checks_check` | C | CHECK (((jsonb_typeof(checks) = 'array'::text) AND ((jsonb_array_length(checks) >= 1) AND (jsonb_array_length(checks) <= 5000)) AND (octet_length((checks)::text) <= 8388608))) |
| `reviews_decision_check` | C | CHECK ((decision = ANY (ARRAY['expansion_required'::text, 'passed'::text, 'revision_required'::text, 'blocked'::text]))) |
| `reviews_phase_check` | C | CHECK ((phase = ANY (ARRAY['initial'::text, 'expanded'::text]))) |
| `reviews_pkey` | P | PRIMARY KEY (run_id) |
| `reviews_run_id_fkey` | F | FOREIGN KEY (run_id) REFERENCES intake_faq_ai.runs(run_id) |

索引：

| 名称 | 定义 |
| --- | --- |
| `reviews_candidate_id_candidate_version_phase_key` | CREATE UNIQUE INDEX reviews_candidate_id_candidate_version_phase_key ON intake_faq_ai.reviews USING btree (candidate_id, candidate_version, phase) |
| `reviews_pkey` | CREATE UNIQUE INDEX reviews_pkey ON intake_faq_ai.reviews USING btree (run_id) |

### runners

| 列 | 类型 | 可空 | 默认 | 备注 |
| --- | --- | --- | --- | --- |
| `identity_id` | `content_intake.identifier` | 否 |  |  |
| `tenant_id` | `content_intake.identifier` | 否 |  |  |
| `app_id` | `content_intake.identifier` | 否 |  |  |
| `source_id` | `content_intake.identifier` | 否 |  |  |
| `model_id` | `content_intake.identifier` | 否 |  |  |
| `credential_sha256` | `content_intake.sha256` | 否 |  |  |
| `can_edit` | `boolean` | 否 |  |  |
| `can_review` | `boolean` | 否 |  |  |
| `valid_until` | `timestamp with time zone` | 否 |  |  |

约束：

| 名称 | 类型 | 定义 |
| --- | --- | --- |
| `runners_identity_id_tenant_id_app_id_source_id_model_id_key` | U | UNIQUE (identity_id, tenant_id, app_id, source_id, model_id) |
| `runners_pkey` | P | PRIMARY KEY (credential_sha256) |
| `runners_source_id_fkey` | F | FOREIGN KEY (source_id) REFERENCES content_intake.sources(source_id) |

索引：

| 名称 | 定义 |
| --- | --- |
| `runners_identity_id_tenant_id_app_id_source_id_model_id_key` | CREATE UNIQUE INDEX runners_identity_id_tenant_id_app_id_source_id_model_id_key ON intake_faq_ai.runners USING btree (identity_id, tenant_id, app_id, source_id, model_id) |
| `runners_pkey` | CREATE UNIQUE INDEX runners_pkey ON intake_faq_ai.runners USING btree (credential_sha256) |

### runs

| 列 | 类型 | 可空 | 默认 | 备注 |
| --- | --- | --- | --- | --- |
| `run_id` | `content_intake.identifier` | 否 |  |  |
| `identity_id` | `content_intake.identifier` | 否 |  |  |
| `tenant_id` | `content_intake.identifier` | 否 |  |  |
| `app_id` | `content_intake.identifier` | 否 |  |  |
| `source_id` | `content_intake.identifier` | 否 |  |  |
| `model_id` | `content_intake.identifier` | 否 |  |  |
| `operator_id` | `content_intake.identifier` | 否 |  |  |
| `facts_version` | `content_intake.version` | 否 |  |  |
| `revocation_generation` | `content_intake.generation` | 否 |  |  |
| `payload_sha256` | `content_intake.sha256` | 否 |  |  |
| `recorded_at` | `timestamp with time zone` | 否 | `clock_timestamp()` |  |

约束：

| 名称 | 类型 | 定义 |
| --- | --- | --- |
| `runs_identity_id_tenant_id_app_id_source_id_model_id_fkey` | F | FOREIGN KEY (identity_id, tenant_id, app_id, source_id, model_id) REFERENCES intake_faq_ai.runners(identity_id, tenant_id, app_id, source_id, model_id) |
| `runs_operator_id_facts_version_fkey` | F | FOREIGN KEY (operator_id, facts_version) REFERENCES content_intake.principal_facts(principal_id, facts_version) |
| `runs_operator_id_tenant_id_app_id_fkey` | F | FOREIGN KEY (operator_id, tenant_id, app_id) REFERENCES content_intake.principals(principal_id, tenant_id, app_id) |
| `runs_pkey` | P | PRIMARY KEY (run_id) |

索引：

| 名称 | 定义 |
| --- | --- |
| `runs_pkey` | CREATE UNIQUE INDEX runs_pkey ON intake_faq_ai.runs USING btree (run_id) |

## 函数（4）

| 函数 | 参数 | 返回 | 语言 | SECURITY DEFINER | 配置 | 来源 |
| --- | --- | --- | --- | --- | --- | --- |
| `bind_edit_result` | `` | trigger | plpgsql | 是 | `search_path=pg_catalog` | 本仓 |
| `hold_legacy_publication` | `` | trigger | plpgsql | 是 | `search_path=pg_catalog` | 本仓 |
| `lock_runner` | `p_credential text, p_tenant text, p_app text, p_source text, p_action text` | TABLE(identity_id text, model_id text, valid_until timestamp with time zone) | sql | 是 | `search_path=pg_catalog` | 本仓 |
| `publication_quality_passed` | `p_candidate text, p_version bigint` | boolean | plpgsql | 是 | `search_path=pg_catalog` | 本仓 |

## 触发器（4）

| 触发器 | 表 | 定义 | 状态 |
| --- | --- | --- | --- |
| `immutable_history` | `edit_results` | CREATE TRIGGER immutable_history BEFORE DELETE OR UPDATE ON intake_faq_ai.edit_results FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history() | 启用 |
| `immutable_history` | `edits` | CREATE TRIGGER immutable_history BEFORE DELETE OR UPDATE ON intake_faq_ai.edits FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history() | 启用 |
| `immutable_history` | `reviews` | CREATE TRIGGER immutable_history BEFORE DELETE OR UPDATE ON intake_faq_ai.reviews FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history() | 启用 |
| `immutable_history` | `runs` | CREATE TRIGGER immutable_history BEFORE DELETE OR UPDATE ON intake_faq_ai.runs FOR EACH ROW EXECUTE FUNCTION content_intake.immutable_history() | 启用 |
