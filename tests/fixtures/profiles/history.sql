PRAGMA foreign_keys = OFF;
PRAGMA user_version = 22;
BEGIN;
CREATE TABLE artifacts (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (run, path)
);
CREATE TABLE evidence (
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            evidence_id TEXT NOT NULL,
            stage TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('source', 'command', 'unchecked')),
            test INTEGER NOT NULL,
            record TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (run, evidence_id)
          );
CREATE TABLE finding_status (
            id INTEGER PRIMARY KEY,
            run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
            finding_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('lifecycle', 'decision')),
            status TEXT NOT NULL CHECK (status IN ('new', 'still there', 'resolved', 'filed', 'dismissed')),
            track TEXT,
            fingerprint TEXT NOT NULL,
            rule TEXT NOT NULL,
            path TEXT,
            start_line INTEGER,
            end_line INTEGER,
            quote TEXT,
            evidence TEXT,
            models TEXT NOT NULL,
            reason TEXT,
            created_at TEXT NOT NULL, dismissal_kind TEXT CHECK (dismissal_kind IN ('contradicted', 'decided', 'not-worth-it')),
            CHECK ((kind = 'lifecycle') = (status IN ('new', 'still there', 'resolved')))
          );
CREATE TABLE findings (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  finding_id TEXT NOT NULL,
  category TEXT NOT NULL,
  risk TEXT NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  quote TEXT NOT NULL,
  rule TEXT NOT NULL,
  evidence TEXT NOT NULL,
  PRIMARY KEY (run, finding_id)
);
CREATE TABLE pr_cleanup (
            repo INTEGER NOT NULL REFERENCES repos (id),
            pr INTEGER NOT NULL,
            pid INTEGER NOT NULL,
            PRIMARY KEY (repo, pr)
          );
CREATE TABLE repos (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE review_queue (
  repo INTEGER NOT NULL REFERENCES repos (id),
  pr INTEGER NOT NULL,
  head TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo, pr, head)
);
CREATE TABLE review_records (
      run INTEGER PRIMARY KEY REFERENCES runs(key) ON DELETE CASCADE,
      record TEXT NOT NULL
    );
CREATE TABLE run_budgets (
            run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
            tokens INTEGER,
            decision TEXT CHECK (decision IN ('continue', 'finish')),
            used INTEGER,
            updated_at TEXT NOT NULL
          );
CREATE TABLE run_estimates (
            run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
            record TEXT NOT NULL
          );
CREATE TABLE run_sequences (
  repo INTEGER NOT NULL REFERENCES repos (id),
  pr INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (repo, pr)
);
CREATE TABLE runs (
  key INTEGER PRIMARY KEY,
  repo INTEGER NOT NULL REFERENCES repos (id),
  id TEXT NOT NULL,
  pr INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  root TEXT NOT NULL,
  base TEXT NOT NULL,
  merge_base TEXT NOT NULL,
  head TEXT NOT NULL,
  level TEXT NOT NULL,
  incremental INTEGER NOT NULL,
  previous TEXT,
  state TEXT NOT NULL,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  scope_json TEXT,
  mode TEXT NOT NULL DEFAULT 'interactive' CHECK (mode IN ('interactive', 'headless')),
  headless_lease_until INTEGER, config_json TEXT, findings_tracked_at TEXT, coordinator_session TEXT, waiting_for TEXT, disposition TEXT, disposition_at TEXT, disposition_detail TEXT, replaced_by TEXT, setup_pid INTEGER, setup_scope TEXT, target TEXT,
  UNIQUE (repo, id),
  UNIQUE (repo, pr, seq)
);
CREATE TABLE stages (
  run INTEGER NOT NULL REFERENCES runs (key) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  started_at TEXT,
  ended_at TEXT,
  model TEXT, attempt TEXT, claimed_by TEXT, attempt_bound INTEGER NOT NULL DEFAULT 0, inline_reason TEXT,
  PRIMARY KEY (run, stage)
);
CREATE TABLE targets (
            id INTEGER PRIMARY KEY,
            repo INTEGER NOT NULL REFERENCES repos (id),
            key TEXT NOT NULL,
            UNIQUE (repo, key)
          );
CREATE TABLE usage (
  run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
  level TEXT NOT NULL,
  diff_bytes INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL
);
CREATE TABLE usage_collections (
            run INTEGER PRIMARY KEY REFERENCES runs (key) ON DELETE CASCADE,
            record TEXT NOT NULL
          );
INSERT INTO "finding_status" VALUES (1, 1, '467669b9-c350-4b89-b17e-c00da80a9233', 'lifecycle', 'new', '467669b9-c350-4b89-b17e-c00da80a9233', '56e272d564a17c49783cc6b27d37a56f', 'R1', 'src/app.ts', 10, 12, 'line 0', NULL, '[]', NULL, '2026-05-02T12:03:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (2, 2, '80a880c2-c6b8-4850-8555-71a21740920a', 'lifecycle', 'new', '80a880c2-c6b8-4850-8555-71a21740920a', '28b5ef312184b96ba3fcadf3ea85ec40', 'R1', 'src/app.ts', 5, 6, 'line 1', NULL, '[]', NULL, '2026-05-02T12:18:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (3, 2, '60c22b65-cdf1-4034-871d-cad2848248a5', 'lifecycle', 'new', '60c22b65-cdf1-4034-871d-cad2848248a5', 'e73b1d12e663e4855892ac1429d4afc8', 'R1', 'src/other.ts', 12, 14, 'line 2', NULL, '[]', NULL, '2026-05-02T12:18:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (4, 2, '80a880c2-c6b8-4850-8555-71a21740920a', 'decision', 'filed', '80a880c2-c6b8-4850-8555-71a21740920a', '28b5ef312184b96ba3fcadf3ea85ec40', 'R1', 'src/app.ts', 5, 6, 'line 1', NULL, '[]', NULL, '2026-05-02T12:20:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (6, 5, '86426883-0a95-4a3c-82cc-9c7086138b9a', 'lifecycle', 'new', '86426883-0a95-4a3c-82cc-9c7086138b9a', 'd412617936b6bc2eb3600b8258b4401e', 'kept', 'src/app.ts', 13, 15, 'line 3', NULL, '[]', NULL, '2026-05-02T12:47:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (7, 5, 'cb522f30-bd18-4649-a997-5cb284392014', 'lifecycle', 'new', 'cb522f30-bd18-4649-a997-5cb284392014', '6976825c00f1f7d0941198695d4decf2', 'fixed', 'src/app.ts', 14, 16, 'line 4', NULL, '[]', NULL, '2026-05-02T12:47:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (8, 5, 'f5cf296c-5576-4c72-823f-afbfe30425e9', 'lifecycle', 'new', 'f5cf296c-5576-4c72-823f-afbfe30425e9', 'e1b93d729b1eb3970c187e06f23d7ad7', 'dropped', 'src/app.ts', 15, 17, 'line 5', NULL, '[]', NULL, '2026-05-02T12:47:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (9, 5, 'f5cf296c-5576-4c72-823f-afbfe30425e9', 'decision', 'dismissed', 'f5cf296c-5576-4c72-823f-afbfe30425e9', 'e1b93d729b1eb3970c187e06f23d7ad7', 'dropped', 'src/app.ts', 15, 17, 'line 5', NULL, '[]', 'Handled at src/app.ts:3', '2026-05-02T12:47:00.000Z', 'contradicted');
INSERT INTO "finding_status" VALUES (10, 5, '86426883-0a95-4a3c-82cc-9c7086138b9a', 'decision', 'filed', '86426883-0a95-4a3c-82cc-9c7086138b9a', 'd412617936b6bc2eb3600b8258b4401e', 'kept', 'src/app.ts', 13, 15, 'line 3', NULL, '[]', NULL, '2026-05-02T12:49:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (11, 7, '86426883-0a95-4a3c-82cc-9c7086138b9a', 'lifecycle', 'still there', '86426883-0a95-4a3c-82cc-9c7086138b9a', 'd412617936b6bc2eb3600b8258b4401e', 'kept', 'src/app.ts', 13, 15, 'line 3', NULL, '[]', NULL, '2026-05-02T13:19:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (12, 7, 'c5a556a4-fb41-48a1-acb9-c69c83cdf48c', 'lifecycle', 'new', 'c5a556a4-fb41-48a1-acb9-c69c83cdf48c', '471a175ea89fb9ccde2ec0e2a13c30b5', 'new in ultra', 'src/app.ts', 16, 18, 'line 6', NULL, '[]', NULL, '2026-05-02T13:19:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (13, 7, 'cb522f30-bd18-4649-a997-5cb284392014', 'lifecycle', 'resolved', 'cb522f30-bd18-4649-a997-5cb284392014', '6976825c00f1f7d0941198695d4decf2', 'fixed', 'src/app.ts', 14, 16, 'line 4', NULL, '[]', NULL, '2026-05-02T13:19:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (14, 12, 'c10b4b54-bebf-4291-8276-58a86df4889c', 'lifecycle', 'new', 'c10b4b54-bebf-4291-8276-58a86df4889c', '715d9b11ca3a1a0f482456c4baace88c', 'R1', 'src/app.ts', 17, 19, 'line 7', NULL, '[]', NULL, '2026-05-02T14:06:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (15, 13, 'c10b4b54-bebf-4291-8276-58a86df4889c', 'lifecycle', 'resolved', 'c10b4b54-bebf-4291-8276-58a86df4889c', '715d9b11ca3a1a0f482456c4baace88c', 'R1', 'src/app.ts', 17, 19, 'line 7', NULL, '[]', NULL, '2026-05-02T14:23:00.000Z', NULL);
INSERT INTO "finding_status" VALUES (16, 16, 'acddabb5-1b0c-499d-9008-3eeb3c67b55f', 'lifecycle', 'new', 'acddabb5-1b0c-499d-9008-3eeb3c67b55f', '118976b3ba2f11669e48659d9d50faf3', 'R1', 'src/app.ts', 18, 20, 'line 8', NULL, '[]', NULL, '2026-05-02T14:50:00.000Z', NULL);
INSERT INTO "findings" VALUES (1, '467669b9-c350-4b89-b17e-c00da80a9233', 'Follow-up', 'L', 'src/app.ts', 10, 12, 'line 0', 'R1', 'Seen.');
INSERT INTO "findings" VALUES (2, '80a880c2-c6b8-4850-8555-71a21740920a', 'Blocker', 'H', 'src/app.ts', 5, 6, 'line 1', 'R1', 'Seen.');
INSERT INTO "findings" VALUES (2, '60c22b65-cdf1-4034-871d-cad2848248a5', 'Should fix', 'M', 'src/other.ts', 12, 14, 'line 2', 'R1', 'Seen.');
INSERT INTO "findings" VALUES (5, '86426883-0a95-4a3c-82cc-9c7086138b9a', 'Should fix', 'M', 'src/app.ts', 13, 15, 'line 3', 'kept', 'Seen.');
INSERT INTO "findings" VALUES (5, 'cb522f30-bd18-4649-a997-5cb284392014', 'Blocker', 'H', 'src/app.ts', 14, 16, 'line 4', 'fixed', 'Seen.');
INSERT INTO "findings" VALUES (5, 'f5cf296c-5576-4c72-823f-afbfe30425e9', 'Test improvement', 'L', 'src/app.ts', 15, 17, 'line 5', 'dropped', 'Seen.');
INSERT INTO "findings" VALUES (7, '86426883-0a95-4a3c-82cc-9c7086138b9a', 'Should fix', 'M', 'src/app.ts', 13, 15, 'line 3', 'kept', 'Seen.');
INSERT INTO "findings" VALUES (7, 'c5a556a4-fb41-48a1-acb9-c69c83cdf48c', 'Should fix', 'M', 'src/app.ts', 16, 18, 'line 6', 'new in ultra', 'Seen.');
INSERT INTO "findings" VALUES (12, 'c10b4b54-bebf-4291-8276-58a86df4889c', 'Should fix', 'M', 'src/app.ts', 17, 19, 'line 7', 'R1', 'Seen.');
INSERT INTO "findings" VALUES (16, 'acddabb5-1b0c-499d-9008-3eeb3c67b55f', 'Blocker', 'H', 'src/app.ts', 18, 20, 'line 8', 'R1', 'Seen.');
INSERT INTO "repos" VALUES (1, 'example.com/o/a', '2026-11-26T01:52:45.374Z');
INSERT INTO "repos" VALUES (2, 'example.com/o/b', '2026-11-26T01:52:45.374Z');
INSERT INTO "review_queue" VALUES (1, 1, '1111111111111111111111111111111111111111', 1);
INSERT INTO "review_queue" VALUES (1, 2, '3333333333333333333333333333333333333333', 1);
INSERT INTO "review_queue" VALUES (1, 2, '5555555555555555555555555555555555555555', 1);
INSERT INTO "review_queue" VALUES (1, 4, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1);
INSERT INTO "review_queue" VALUES (1, 4, 'cccccccccccccccccccccccccccccccccccccccc', 1);
INSERT INTO "review_queue" VALUES (1, -1, 'cccccccccccccccccccccccccccccccccccccccc', 1);
INSERT INTO "review_records" VALUES (1, '{"markdown":"# Lite","review":{"findings":[],"verdict":{"fastApproval":{"outcome":"closer-look","reasons":["uncovered-change"]}}}}');
INSERT INTO "run_estimates" VALUES (2, '{"schema":1,"madeAt":"2026-05-02T12:20:00.000Z","level":"standard","incremental":false,"diffBytes":4000,"explainInline":false,"skipped":[],"basis":"total","inputTokens":100000,"samples":0,"tokens":null,"stages":[],"missingStages":[],"wholeReview":{"inputTokens":100000,"samples":0},"usual":null,"size":null,"confirm":false,"why":null}');
INSERT INTO "run_estimates" VALUES (5, '{"schema":1,"madeAt":"2026-05-02T12:49:00.000Z","level":"deep","incremental":false,"diffBytes":4000,"explainInline":false,"skipped":[],"basis":"total","inputTokens":100000,"samples":0,"tokens":null,"stages":[],"missingStages":[],"wholeReview":{"inputTokens":100000,"samples":0},"usual":null,"size":null,"confirm":false,"why":null}');
INSERT INTO "run_sequences" VALUES (1, 1, 4);
INSERT INTO "run_sequences" VALUES (1, 2, 3);
INSERT INTO "run_sequences" VALUES (1, 3, 4);
INSERT INTO "run_sequences" VALUES (1, 4, 2);
INSERT INTO "run_sequences" VALUES (1, -1, 2);
INSERT INTO "run_sequences" VALUES (2, 7, 2);
INSERT INTO "runs" VALUES (1, 1, '1-1', 1, 1, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '1111111111111111111111111111111111111111', 'lite', 0, NULL, 'finished', '2026-05-02T12:01:00.000Z', '2026-05-02T12:05:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"routing":{"source":"automatic","automatic":"lite","reason":"1 change region in 1 file, 3 non-trivial lines"},"coverage":[{"path":"src/app.ts","lines":[[1,40]]}],"fastApproval":{"sourceLines":[{"path":"src/app.ts","lines":[[1,40]]}],"testLines":[],"removedBehaviour":false,"riskySignal":false,"incomplete":false}}', '2026-05-02T12:03:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (2, 1, '1-2', 1, 2, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '1111111111111111111111111111111111111111', 'standard', 0, NULL, 'finished', '2026-05-02T12:06:00.000Z', '2026-05-02T12:20:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"routing":{"source":"override","automatic":"lite","reason":"--standard override"},"escalates":{"run":"1-1","head":"1111111111111111111111111111111111111111","covered":[{"path":"src/app.ts","lines":[[1,40]]}]}}', '2026-05-02T12:18:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (3, 1, '1-3', 1, 3, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '1111111111111111111111111111111111111111', 'standard', 0, NULL, 'finished', '2026-05-02T12:21:00.000Z', '2026-05-02T12:31:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (4, 1, '1-4', 1, 4, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '2222222222222222222222222222222222222222', 'deep', 0, NULL, 'active', '2026-05-02T12:32:00.000Z', NULL, NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (5, 1, '2-1', 2, 1, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '3333333333333333333333333333333333333333', 'deep', 0, NULL, 'finished', '2026-05-02T12:33:00.000Z', '2026-05-02T12:49:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}}}', '2026-05-02T12:47:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (6, 1, '2-2', 2, 2, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '4444444444444444444444444444444444444444', 'deep', 0, NULL, 'finished', '2026-05-02T12:50:00.000Z', '2026-05-02T13:00:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (7, 1, '2-3', 2, 3, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '5555555555555555555555555555555555555555', 'ultra', 1, '2-1', 'finished', '2026-05-02T13:01:00.000Z', '2026-05-02T13:21:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true,"secondExplain":true,"securityLens":true,"mutation":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}}}', '2026-05-02T13:19:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (8, 1, '3-1', 3, 1, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '6666666666666666666666666666666666666666', 'standard', 0, NULL, 'finished', '2026-05-02T13:22:00.000Z', '2026-05-02T13:32:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (9, 1, '3-2', 3, 2, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '7777777777777777777777777777777777777777', 'deep', 0, NULL, 'finished', '2026-05-02T13:33:00.000Z', '2026-05-02T13:43:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (10, 1, '3-3', 3, 3, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '8888888888888888888888888888888888888888', 'standard', 0, NULL, 'active', '2026-05-02T13:44:00.000Z', NULL, NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}}}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (11, 1, '3-4', 3, 4, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '9999999999999999999999999999999999999999', 'standard', 0, NULL, 'active', '2026-05-02T13:51:00.000Z', NULL, NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (12, 1, '4-1', 4, 1, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'quick', 0, NULL, 'finished', '2026-05-02T13:56:00.000Z', '2026-05-02T14:08:00.000Z', NULL, 'interactive', NULL, NULL, '2026-05-02T14:06:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (13, 1, '4-2', 4, 2, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccccccccccccccccccc', 'deep', 0, NULL, 'finished', '2026-05-02T14:09:00.000Z', '2026-05-02T14:25:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}}}', '2026-05-02T14:23:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (14, 1, 'local-cccccccccc-1', -1, 1, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccccccccccccccccccc', 'lite', 0, NULL, 'finished', '2026-05-02T14:26:00.000Z', '2026-05-02T14:30:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"coverage":[{"path":"src/app.ts","lines":[[1,40]]}]}', '2026-05-02T14:28:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'local-cccccccccc');
INSERT INTO "runs" VALUES (15, 1, 'local-cccccccccc-2', -1, 2, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'cccccccccccccccccccccccccccccccccccccccc', 'standard', 0, NULL, 'finished', '2026-05-02T14:31:00.000Z', '2026-05-02T14:41:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'local-cccccccccc');
INSERT INTO "runs" VALUES (16, 2, '7-1', 7, 1, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'dddddddddddddddddddddddddddddddddddddddd', 'standard', 0, NULL, 'finished', '2026-05-02T14:42:00.000Z', '2026-05-02T14:52:00.000Z', NULL, 'headless', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}}}', '2026-05-02T14:50:00.000Z', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "runs" VALUES (17, 2, '7-2', 7, 2, '/repo', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', 'standard', 0, NULL, 'finished', '2026-05-02T14:53:00.000Z', '2026-05-02T15:03:00.000Z', NULL, 'interactive', NULL, '{"schema":1,"version":"0.2.0","host":"claude","diffBytes":4000,"subagents":true,"explainInline":false,"stages":{"nearby":true,"verifyFindings":true,"revertCheck":true,"execute":true,"handoff":true},"models":{"claude":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"},"codex":{"explain":"sonnet","explainDeep":"opus","nearby":"haiku","verify":"haiku"}},"purpose":"testing"}', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
INSERT INTO "stages" VALUES (1, 'plan', 'skipped', 'Lite', NULL, '2026-05-02T12:01:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'explain', 'skipped', 'Lite', NULL, '2026-05-02T12:01:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'audit', 'skipped', 'Lite', NULL, '2026-05-02T12:01:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'execute', 'skipped', 'Lite', NULL, '2026-05-02T12:01:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'nearby', 'skipped', 'Lite', NULL, '2026-05-02T12:01:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'handoff', 'skipped', 'Lite', NULL, '2026-05-02T12:01:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'report', 'done', NULL, '2026-05-02T12:02:00.000Z', '2026-05-02T12:03:00.000Z', 'sonnet', '5d13c4cd-b74a-46bb-8fd6-2ced013da0d7', NULL, 0, NULL);
INSERT INTO "stages" VALUES (1, 'finish', 'done', NULL, '2026-05-02T12:04:00.000Z', '2026-05-02T12:05:00.000Z', 'sonnet', '57f8213d-f238-4d43-b019-5ab4677c952f', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'nearby', 'skipped', 'Standard: runs at Deep and Ultra', NULL, '2026-05-02T12:06:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'plan', 'done', NULL, '2026-05-02T12:07:00.000Z', '2026-05-02T12:08:00.000Z', 'sonnet', '19e40678-8afe-48f6-8d49-a89407683752', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'explain', 'done', NULL, '2026-05-02T12:09:00.000Z', '2026-05-02T12:10:00.000Z', 'sonnet', '56eab6d0-5017-4e2f-b683-a94a11fbc5dc', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'audit', 'done', NULL, '2026-05-02T12:11:00.000Z', '2026-05-02T12:12:00.000Z', 'sonnet', '8245cf5b-e88f-4679-a28d-02d05c8c4639', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'execute', 'done', NULL, '2026-05-02T12:13:00.000Z', '2026-05-02T12:14:00.000Z', 'sonnet', '92c943a5-9143-4cba-80e1-3ec341af738e', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'report', 'done', NULL, '2026-05-02T12:15:00.000Z', '2026-05-02T12:16:00.000Z', 'sonnet', '0b487cd4-b014-4bb4-9bc1-1554f7450515', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'handoff', 'done', NULL, '2026-05-02T12:17:00.000Z', '2026-05-02T12:18:00.000Z', 'sonnet', 'b288d807-3550-417d-87cb-b73cc1525911', NULL, 0, NULL);
INSERT INTO "stages" VALUES (2, 'finish', 'done', NULL, '2026-05-02T12:19:00.000Z', '2026-05-02T12:20:00.000Z', 'sonnet', '7b3a4e04-fce8-490a-bb96-2827a83bdb04', NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:21:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:21:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:21:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'plan', 'done', NULL, '2026-05-02T12:22:00.000Z', '2026-05-02T12:23:00.000Z', 'sonnet', 'a65bb2c8-0b04-41f3-95ca-c246235452e2', NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'execute', 'done', NULL, '2026-05-02T12:24:00.000Z', '2026-05-02T12:25:00.000Z', 'sonnet', '8ea9d668-e043-43f6-8e54-8c1eba7c7741', NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'report', 'done', NULL, '2026-05-02T12:26:00.000Z', '2026-05-02T12:27:00.000Z', 'sonnet', 'd1508d12-cc79-437f-9c75-c4c362e51f60', NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'handoff', 'done', NULL, '2026-05-02T12:28:00.000Z', '2026-05-02T12:29:00.000Z', 'sonnet', 'bdd4608e-f8a9-4c79-8e6c-ca9e339a9141', NULL, 0, NULL);
INSERT INTO "stages" VALUES (3, 'finish', 'done', NULL, '2026-05-02T12:30:00.000Z', '2026-05-02T12:31:00.000Z', 'sonnet', '0cf41a84-9704-443a-9410-6ad985897d55', NULL, 0, NULL);
INSERT INTO "stages" VALUES (4, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:32:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (4, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:32:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (4, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:32:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'plan', 'done', NULL, '2026-05-02T12:34:00.000Z', '2026-05-02T12:35:00.000Z', 'sonnet', '90a481e7-0f19-4e3f-9487-17783ba9b3a0', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'explain', 'done', NULL, '2026-05-02T12:36:00.000Z', '2026-05-02T12:37:00.000Z', 'sonnet', '064ab93d-d5fd-468a-bf4f-e3ca811cdfcc', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'audit', 'done', NULL, '2026-05-02T12:38:00.000Z', '2026-05-02T12:39:00.000Z', 'sonnet', '3748c314-5830-40ae-8494-c4ff98e9d3ff', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'execute', 'done', NULL, '2026-05-02T12:40:00.000Z', '2026-05-02T12:41:00.000Z', 'sonnet', '065756b8-c79e-471e-a6b3-cbe2c0373ea2', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'nearby', 'done', NULL, '2026-05-02T12:42:00.000Z', '2026-05-02T12:43:00.000Z', 'sonnet', 'd6b0aae6-0822-4d87-97d4-25ecf3ac4063', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'report', 'done', NULL, '2026-05-02T12:44:00.000Z', '2026-05-02T12:45:00.000Z', 'sonnet', '6c1da729-24e4-40f4-98b3-28d3bf9050f7', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'handoff', 'done', NULL, '2026-05-02T12:46:00.000Z', '2026-05-02T12:47:00.000Z', 'sonnet', '6dcb664e-93e7-40aa-b0d5-fcc457f75f6c', NULL, 0, NULL);
INSERT INTO "stages" VALUES (5, 'finish', 'done', NULL, '2026-05-02T12:48:00.000Z', '2026-05-02T12:49:00.000Z', 'sonnet', '0555d2ae-edfd-4907-9651-690a2e15aad3', NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:50:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:50:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T12:50:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'plan', 'done', NULL, '2026-05-02T12:51:00.000Z', '2026-05-02T12:52:00.000Z', 'sonnet', '1247b447-5d01-4d13-9785-f352c6bc777d', NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'execute', 'done', NULL, '2026-05-02T12:53:00.000Z', '2026-05-02T12:54:00.000Z', 'sonnet', '59532cb3-dc15-4e4b-9e68-36000c57a613', NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'report', 'done', NULL, '2026-05-02T12:55:00.000Z', '2026-05-02T12:56:00.000Z', 'sonnet', '958cc243-ddd3-4267-a0a4-1406f685ebfe', NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'handoff', 'done', NULL, '2026-05-02T12:57:00.000Z', '2026-05-02T12:58:00.000Z', 'sonnet', '9fef8d0a-141f-4289-ac0c-fac9adab6c9c', NULL, 0, NULL);
INSERT INTO "stages" VALUES (6, 'finish', 'done', NULL, '2026-05-02T12:59:00.000Z', '2026-05-02T13:00:00.000Z', 'sonnet', 'ccfe0b26-99cd-4633-8561-b2c88a19b1a9', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'second-explain', 'done', NULL, '2026-05-02T13:06:00.000Z', '2026-05-02T13:07:00.000Z', 'sonnet', 'a2ea110f-4d53-4a1b-9857-6188e51ec55c', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'lenses', 'done', NULL, '2026-05-02T13:14:00.000Z', '2026-05-02T13:15:00.000Z', 'sonnet', '3925f327-d5c5-4384-9513-b7743994141e', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'plan', 'done', NULL, '2026-05-02T13:02:00.000Z', '2026-05-02T13:03:00.000Z', 'sonnet', 'b5ce801e-7fc7-4c12-a62f-0649b7e5689e', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'explain', 'done', NULL, '2026-05-02T13:04:00.000Z', '2026-05-02T13:05:00.000Z', 'sonnet', '399e8542-6a1a-4f67-ab0d-7b2fd35d65dc', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'audit', 'done', NULL, '2026-05-02T13:08:00.000Z', '2026-05-02T13:09:00.000Z', 'sonnet', 'd593ef6f-960c-4764-81af-c9ee709e606f', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'execute', 'done', NULL, '2026-05-02T13:10:00.000Z', '2026-05-02T13:11:00.000Z', 'sonnet', '87ea69dd-79ce-4c87-a583-03f47b8f886e', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'nearby', 'done', NULL, '2026-05-02T13:12:00.000Z', '2026-05-02T13:13:00.000Z', 'sonnet', '12657644-961f-4790-8e75-6a9c1596fffd', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'report', 'done', NULL, '2026-05-02T13:16:00.000Z', '2026-05-02T13:17:00.000Z', 'sonnet', 'eb7070ab-5433-44fe-80f2-984ef30a5465', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'handoff', 'done', NULL, '2026-05-02T13:18:00.000Z', '2026-05-02T13:19:00.000Z', 'sonnet', 'afd6c37e-d932-4a0b-88f5-7926011229f9', NULL, 0, NULL);
INSERT INTO "stages" VALUES (7, 'finish', 'done', NULL, '2026-05-02T13:20:00.000Z', '2026-05-02T13:21:00.000Z', 'sonnet', '83621035-8ea6-46e4-bab2-3704b0d2e60c', NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:22:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:22:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:22:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'plan', 'done', NULL, '2026-05-02T13:23:00.000Z', '2026-05-02T13:24:00.000Z', 'sonnet', 'c30daa51-7c91-4c3b-b2f7-3d760002c0e7', NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'execute', 'done', NULL, '2026-05-02T13:25:00.000Z', '2026-05-02T13:26:00.000Z', 'sonnet', '50030bfc-4858-426a-9998-9a24bde03953', NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'report', 'done', NULL, '2026-05-02T13:27:00.000Z', '2026-05-02T13:28:00.000Z', 'sonnet', '3f254ac5-96e3-4d4d-82e5-7be628f756db', NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'handoff', 'done', NULL, '2026-05-02T13:29:00.000Z', '2026-05-02T13:30:00.000Z', 'sonnet', 'f03adcc7-fbf4-4f30-b7ad-58ac12dd19b4', NULL, 0, NULL);
INSERT INTO "stages" VALUES (8, 'finish', 'done', NULL, '2026-05-02T13:31:00.000Z', '2026-05-02T13:32:00.000Z', 'sonnet', '115e2ac4-1a36-4de1-9133-674729ce61ab', NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:33:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:33:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:33:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'plan', 'done', NULL, '2026-05-02T13:34:00.000Z', '2026-05-02T13:35:00.000Z', 'sonnet', 'd9e5808d-9341-4b8a-95ce-2b1a6e214923', NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'execute', 'done', NULL, '2026-05-02T13:36:00.000Z', '2026-05-02T13:37:00.000Z', 'sonnet', '3a2a952d-40b2-4239-8eb8-5014d22a06e4', NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'report', 'done', NULL, '2026-05-02T13:38:00.000Z', '2026-05-02T13:39:00.000Z', 'sonnet', '16c12078-1be4-41e4-aab6-15b83bf8129d', NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'handoff', 'done', NULL, '2026-05-02T13:40:00.000Z', '2026-05-02T13:41:00.000Z', 'sonnet', 'afa3fedc-d364-4108-8fd1-301bd2e2c691', NULL, 0, NULL);
INSERT INTO "stages" VALUES (9, 'finish', 'done', NULL, '2026-05-02T13:42:00.000Z', '2026-05-02T13:43:00.000Z', 'sonnet', '609107fa-4aac-4413-9db2-7904eddfa8ca', NULL, 0, NULL);
INSERT INTO "stages" VALUES (10, 'nearby', 'skipped', 'Standard: runs at Deep and Ultra', NULL, '2026-05-02T13:44:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (10, 'plan', 'done', NULL, '2026-05-02T13:45:00.000Z', '2026-05-02T13:46:00.000Z', 'sonnet', 'f4543bcc-6f99-485f-85dc-d13e0171d345', NULL, 0, NULL);
INSERT INTO "stages" VALUES (10, 'explain', 'done', NULL, '2026-05-02T13:47:00.000Z', '2026-05-02T13:48:00.000Z', 'sonnet', 'e723d671-9067-43a7-8afb-8625b7f69eff', NULL, 0, NULL);
INSERT INTO "stages" VALUES (10, 'audit', 'done', NULL, '2026-05-02T13:49:00.000Z', '2026-05-02T13:50:00.000Z', 'sonnet', 'fa923b23-012e-4e31-833e-74fefbdfa936', NULL, 0, NULL);
INSERT INTO "stages" VALUES (11, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:51:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (11, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:51:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (11, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T13:51:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (11, 'plan', 'done', NULL, '2026-05-02T13:52:00.000Z', '2026-05-02T13:53:00.000Z', 'sonnet', '684209d4-1ff2-4696-b29d-21e64889f3c6', NULL, 0, NULL);
INSERT INTO "stages" VALUES (11, 'execute', 'done', NULL, '2026-05-02T13:54:00.000Z', '2026-05-02T13:55:00.000Z', 'sonnet', '3349b256-f34e-40eb-8269-bb58fb7917dd', NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'nearby', 'skipped', 'Quick', NULL, '2026-05-02T13:56:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'execute', 'skipped', 'Quick', NULL, '2026-05-02T13:56:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'plan', 'done', NULL, '2026-05-02T13:57:00.000Z', '2026-05-02T13:58:00.000Z', 'sonnet', 'c2e48133-6ad7-453e-9900-079773cf6bb7', NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'explain', 'done', NULL, '2026-05-02T13:59:00.000Z', '2026-05-02T14:00:00.000Z', 'sonnet', '95766fe1-52fd-49db-bf73-f4cdf5d6f92c', NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'audit', 'done', NULL, '2026-05-02T14:01:00.000Z', '2026-05-02T14:02:00.000Z', 'sonnet', '85696bad-60b7-41d3-9bf7-225a945b0335', NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'report', 'done', NULL, '2026-05-02T14:03:00.000Z', '2026-05-02T14:04:00.000Z', 'sonnet', '381b0006-f0cc-4642-9e87-853000c6767b', NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'handoff', 'done', NULL, '2026-05-02T14:05:00.000Z', '2026-05-02T14:06:00.000Z', 'sonnet', '3b60ea0a-3e08-4c27-ae18-04b4ae3d25e4', NULL, 0, NULL);
INSERT INTO "stages" VALUES (12, 'finish', 'done', NULL, '2026-05-02T14:07:00.000Z', '2026-05-02T14:08:00.000Z', 'sonnet', '8d2448f6-1d42-405d-8450-44373fd55d59', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'plan', 'done', NULL, '2026-05-02T14:10:00.000Z', '2026-05-02T14:11:00.000Z', 'sonnet', 'd9ac9cff-0a14-48d6-ae3a-5fe5ae41403e', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'explain', 'done', NULL, '2026-05-02T14:12:00.000Z', '2026-05-02T14:13:00.000Z', 'sonnet', 'f2ed40ba-46a6-42e8-aaba-43987dfdab74', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'audit', 'done', NULL, '2026-05-02T14:14:00.000Z', '2026-05-02T14:15:00.000Z', 'sonnet', 'fff55a2c-125e-4f2a-a36e-b88504365b1b', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'execute', 'done', NULL, '2026-05-02T14:16:00.000Z', '2026-05-02T14:17:00.000Z', 'sonnet', '4672920b-5243-41c3-8ad0-c7bde3246ec3', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'nearby', 'done', NULL, '2026-05-02T14:18:00.000Z', '2026-05-02T14:19:00.000Z', 'sonnet', '724f637d-a83b-498f-bb07-9f6fa387a2ec', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'report', 'done', NULL, '2026-05-02T14:20:00.000Z', '2026-05-02T14:21:00.000Z', 'sonnet', '2a6d7851-93fe-4a67-bfd3-378f0ed4a78d', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'handoff', 'done', NULL, '2026-05-02T14:22:00.000Z', '2026-05-02T14:23:00.000Z', 'sonnet', '8cdac34f-23d0-4b0a-bf68-08d30a46bf16', NULL, 0, NULL);
INSERT INTO "stages" VALUES (13, 'finish', 'done', NULL, '2026-05-02T14:24:00.000Z', '2026-05-02T14:25:00.000Z', 'sonnet', 'ae6a6bd3-e459-4ce1-9b8f-6cdbb1e5563a', NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'plan', 'skipped', 'Lite', NULL, '2026-05-02T14:26:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'explain', 'skipped', 'Lite', NULL, '2026-05-02T14:26:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'audit', 'skipped', 'Lite', NULL, '2026-05-02T14:26:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'execute', 'skipped', 'Lite', NULL, '2026-05-02T14:26:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'nearby', 'skipped', 'Lite', NULL, '2026-05-02T14:26:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'handoff', 'skipped', 'Lite', NULL, '2026-05-02T14:26:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'report', 'done', NULL, '2026-05-02T14:27:00.000Z', '2026-05-02T14:28:00.000Z', 'sonnet', 'b76e1bbf-bf66-46b4-a314-c5e5e35003b0', NULL, 0, NULL);
INSERT INTO "stages" VALUES (14, 'finish', 'done', NULL, '2026-05-02T14:29:00.000Z', '2026-05-02T14:30:00.000Z', 'sonnet', '3a1c4ca6-95ff-46b7-af4a-b877c0c058d0', NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T14:31:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T14:31:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T14:31:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'plan', 'done', NULL, '2026-05-02T14:32:00.000Z', '2026-05-02T14:33:00.000Z', 'sonnet', '6e0b8228-9b69-45bb-a5c5-9b4b72779cbe', NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'execute', 'done', NULL, '2026-05-02T14:34:00.000Z', '2026-05-02T14:35:00.000Z', 'sonnet', '4e5f447e-db93-4ed5-b11b-70116b50baad', NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'report', 'done', NULL, '2026-05-02T14:36:00.000Z', '2026-05-02T14:37:00.000Z', 'sonnet', '5fb7604a-56c5-4679-b6b9-c244dd759883', NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'handoff', 'done', NULL, '2026-05-02T14:38:00.000Z', '2026-05-02T14:39:00.000Z', 'sonnet', '6f5c9c25-908d-4d96-9c18-a45499b8575e', NULL, 0, NULL);
INSERT INTO "stages" VALUES (15, 'finish', 'done', NULL, '2026-05-02T14:40:00.000Z', '2026-05-02T14:41:00.000Z', 'sonnet', '69cdc83b-862a-4094-adff-1fd3b442d7bd', NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'nearby', 'skipped', 'Standard: runs at Deep and Ultra', NULL, '2026-05-02T14:42:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'execute', 'skipped', 'headless review does not run PR code', NULL, '2026-05-02T14:42:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'handoff', 'skipped', 'headless Phase A', NULL, '2026-05-02T14:42:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'plan', 'done', NULL, '2026-05-02T14:43:00.000Z', '2026-05-02T14:44:00.000Z', 'sonnet', 'b48f17bc-3492-4474-8e31-e6dbf47b4d04', NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'explain', 'done', NULL, '2026-05-02T14:45:00.000Z', '2026-05-02T14:46:00.000Z', 'sonnet', '49dbb42d-e330-420b-a9b5-71d772084b64', NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'audit', 'done', NULL, '2026-05-02T14:47:00.000Z', '2026-05-02T14:48:00.000Z', 'sonnet', 'd603d359-9650-41f1-9d7d-c89bb8fd601d', NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'report', 'done', NULL, '2026-05-02T14:49:00.000Z', '2026-05-02T14:50:00.000Z', 'sonnet', '9f80044a-b325-4a38-857e-bc16ecd3e042', NULL, 0, NULL);
INSERT INTO "stages" VALUES (16, 'finish', 'done', NULL, '2026-05-02T14:51:00.000Z', '2026-05-02T14:52:00.000Z', 'sonnet', 'ef374947-b8f0-4855-b704-ad20aac90825', NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'explain', 'skipped', 'QA run: no code review', NULL, '2026-05-02T14:53:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'audit', 'skipped', 'QA run: no code review', NULL, '2026-05-02T14:53:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'nearby', 'skipped', 'QA run: no code review', NULL, '2026-05-02T14:53:00.000Z', NULL, NULL, NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'plan', 'done', NULL, '2026-05-02T14:54:00.000Z', '2026-05-02T14:55:00.000Z', 'sonnet', 'b8848c97-ddd0-460c-9e9a-98dfbc9a211d', NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'execute', 'done', NULL, '2026-05-02T14:56:00.000Z', '2026-05-02T14:57:00.000Z', 'sonnet', '12e53243-e8f8-4933-beb2-574c3e55ded5', NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'report', 'done', NULL, '2026-05-02T14:58:00.000Z', '2026-05-02T14:59:00.000Z', 'sonnet', 'e626dcd5-4cf1-4a47-b71d-e8fb893b005d', NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'handoff', 'done', NULL, '2026-05-02T15:00:00.000Z', '2026-05-02T15:01:00.000Z', 'sonnet', '98982dce-4697-4bf8-9f9d-9bf5c96f6754', NULL, 0, NULL);
INSERT INTO "stages" VALUES (17, 'finish', 'done', NULL, '2026-05-02T15:02:00.000Z', '2026-05-02T15:03:00.000Z', 'sonnet', '9c6189f9-ffd5-406b-b63f-d28566c00445', NULL, 0, NULL);
INSERT INTO "targets" VALUES (1, 1, 'local-cccccccccc');
INSERT INTO "usage" VALUES (1, 'lite', 1000, 40000);
INSERT INTO "usage" VALUES (2, 'standard', 1000, 600000);
INSERT INTO "usage" VALUES (3, 'standard', 1000, 9);
INSERT INTO "usage" VALUES (5, 'deep', 8000, 1400000);
INSERT INTO "usage" VALUES (6, 'deep', 8000, 7);
INSERT INTO "usage" VALUES (7, 'ultra', 2000, 2000000);
INSERT INTO "usage" VALUES (9, 'deep', 3000, 5);
INSERT INTO "usage" VALUES (12, 'quick', 500, 150000);
INSERT INTO "usage" VALUES (13, 'deep', 9000, 1600000);
INSERT INTO "usage" VALUES (16, 'standard', 2000, 500000);
INSERT INTO "usage" VALUES (17, 'standard', 2000, 3);
INSERT INTO "usage_collections" VALUES (1, '{"schema":1,"collectedAt":"2026-05-02T12:05:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":1,"start":"2026-05-02T12:01:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":8000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":8001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":8002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":8003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":8004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":40000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (2, '{"schema":1,"collectedAt":"2026-05-02T12:20:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":1,"start":"2026-05-02T12:06:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":120000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":120001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":120002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":120003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":120004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":600000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (3, '{"schema":1,"collectedAt":"2026-05-02T12:31:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":1,"start":"2026-05-02T12:21:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":1.8,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":2.8,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":3.8,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":4.8,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":5.8,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":9,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (5, '{"schema":1,"collectedAt":"2026-05-02T12:49:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":2,"start":"2026-05-02T12:33:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":280000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":280001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":280002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":280003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":280004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":1400000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (6, '{"schema":1,"collectedAt":"2026-05-02T13:00:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":2,"start":"2026-05-02T12:50:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":1.4,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":2.4,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":3.4,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":4.4,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":5.4,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":7,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (7, '{"schema":1,"collectedAt":"2026-05-02T13:21:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":2,"start":"2026-05-02T13:01:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":400000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":400001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":400002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":400003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":400004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":2000000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (9, '{"schema":1,"collectedAt":"2026-05-02T13:43:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":3,"start":"2026-05-02T13:33:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":1,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":2,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":3,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":4,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":5,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":5,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (12, '{"schema":1,"collectedAt":"2026-05-02T14:08:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":4,"start":"2026-05-02T13:56:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":30000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":30001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":30002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":30003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":30004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":150000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (13, '{"schema":1,"collectedAt":"2026-05-02T14:25:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":4,"start":"2026-05-02T14:09:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":320000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":320001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":320002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":320003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":320004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":1600000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (16, '{"schema":1,"collectedAt":"2026-05-02T14:52:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":7,"start":"2026-05-02T14:42:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":100000,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":100001,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":100002,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":100003,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":100004,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":500000,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
INSERT INTO "usage_collections" VALUES (17, '{"schema":1,"collectedAt":"2026-05-02T15:03:00.000Z","phase":"closeout","gaps":[],"summary":{"pr":7,"start":"2026-05-02T14:53:00.000Z","sessions":{"claude":1,"codex":0},"rows":[{"stage":"plan","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":0.6,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"explain","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":1.6,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"audit","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":2.6,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"execute","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":3.6,"cacheWrite":10,"cacheRead":100,"output":50}},{"stage":"report","agent":"claude","model":"sonnet","calls":1,"tokens":{"input":4.6,"cacheWrite":10,"cacheRead":100,"output":50}}],"total":{"calls":5,"tokens":{"input":3,"cacheWrite":50,"cacheRead":500,"output":250}}}}');
CREATE INDEX finding_status_run ON finding_status (run, kind);
CREATE UNIQUE INDEX one_active_run ON runs (repo, pr, base, head) WHERE state = 'active';
CREATE INDEX run_baselines ON runs (repo, previous) WHERE previous IS NOT NULL;
CREATE INDEX runs_pr_head ON runs (repo, pr, head);
COMMIT;
