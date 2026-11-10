// Generated from scripts/review by pnpm build. Do not edit.
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// scripts/review/config.ts
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
function projectRunsApp(root) {
  const file = join(root, PROJECT_NOTES_PATH);
  return existsSync(file) && /^##\s+Running the app\s*$/m.test(readFileSync(file, "utf8"));
}
function mergeConfig(partial) {
  return {
    ...DEFAULT_CONFIG,
    ...partial,
    paths: { ...DEFAULT_CONFIG.paths, ...partial.paths },
    revert: { ...DEFAULT_CONFIG.revert, ...partial.revert }
  };
}
function loadConfig(root) {
  const file = join(root, CONFIG_PATH);
  if (!existsSync(file)) return DEFAULT_CONFIG;
  try {
    return mergeConfig(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}
function ensureReviewDirExcluded(root) {
  const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim();
  const excludeFile = join(isAbsolute(commonDir) ? commonDir : join(root, commonDir), "info", "exclude");
  if (existsSync(excludeFile) && /^\/?\.review\/?$/m.test(readFileSync(excludeFile, "utf8"))) return;
  mkdirSync(join(excludeFile, ".."), { recursive: true });
  appendFileSync(excludeFile, "\n# PR review workspaces (reviewkit)\n.review/\n");
}
var DEFAULT_CONFIG, CONFIG_PATH, PROJECT_NOTES_PATH;
var init_config = __esm({
  "scripts/review/config.ts"() {
    "use strict";
    DEFAULT_CONFIG = {
      paths: { test: [], generated: [], docs: [], config: [] },
      neverTrivial: [],
      trivialCheckbox: "- \\[x\\] \\*\\*Trivial change\\*\\*",
      signals: [],
      revert: { vitestConfigs: [] }
    };
    CONFIG_PATH = join(".reviewkit", "config.json");
    PROJECT_NOTES_PATH = join(".reviewkit", "project.md");
  }
});

// scripts/review/paths.ts
function extra(cfg) {
  let c = compiled.get(cfg);
  if (!c) {
    const re = (xs) => xs.map((x) => new RegExp(x));
    c = { test: re(cfg.paths.test), generated: re(cfg.paths.generated), docs: re(cfg.paths.docs), config: re(cfg.paths.config) };
    compiled.set(cfg, c);
  }
  return c;
}
function classifyPath(path, cfg = DEFAULT_CONFIG) {
  const x = extra(cfg);
  const hit = (base, more) => base.some((re) => re.test(path)) || more.some((re) => re.test(path));
  if (hit(GENERATED_PATTERNS, x.generated)) return "generated";
  if (hit(TEST_PATTERNS, x.test)) return "test";
  if (hit(DOCS_PATTERNS, x.docs)) return "docs";
  if (hit(CONFIG_PATTERNS, x.config)) return "config";
  return "source";
}
function isVitestFile(path) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) && !/(^|\/)e2e\//.test(path);
}
function vitestConfigFor(path, exists, cfg = DEFAULT_CONFIG) {
  const override = cfg.revert.vitestConfigs.find((v) => new RegExp(v.match).test(path));
  if (override) return override.config;
  const parts = path.split("/").slice(0, -1);
  for (const names of [VITEST_CONFIG_NAMES, VITE_CONFIG_NAMES]) {
    for (let i = parts.length; i >= 0; i--) {
      const dir = parts.slice(0, i).join("/");
      for (const n of names) {
        const candidate = dir ? `${dir}/${n}` : n;
        if (exists(candidate)) return candidate;
      }
    }
  }
  return null;
}
function mobilePlatformsRequired(paths, sourceDiff, cfg = DEFAULT_CONFIG) {
  const root = cfg.mobileRoot;
  if (!root) return "none";
  const mobile = paths.filter((p) => p.startsWith(root) && classifyPath(p, cfg) === "source");
  if (mobile.length === 0) return "none";
  const touchesPlatformBranch = /^[+-].*\bPlatform\.(OS|select)\b/m.test(sourceDiff);
  const android = mobile.some((p) => /\/android\//.test(p) || /\.android\.[jt]sx?$/.test(p));
  const ios = mobile.some((p) => /\/ios\//.test(p) || /\.ios\.[jt]sx?$/.test(p));
  if (touchesPlatformBranch || android && ios) return "both";
  if (android) return "android";
  if (ios) return "ios";
  return "either";
}
function platformsTicked(body) {
  return {
    ios: /- \[x\] \*\*iOS\*\*/i.test(body),
    android: /- \[x\] \*\*Android\*\*/i.test(body)
  };
}
function hasMobileSection(body) {
  return /^## Mobile\s*$/m.test(body) && /- \[[ x]\] \*\*(iOS|Android)\*\*/i.test(body);
}
function referencedIssueNumbers(title, branch, exclude = []) {
  const found = [
    ...[...title.matchAll(/#(\d{2,6})\b/g)].map((m) => Number(m[1])),
    ...[...branch.matchAll(/(?:^|\/)(\d{2,6})(?=-|$)/g)].map((m) => Number(m[1]))
  ];
  return [...new Set(found)].filter((n) => !exclude.includes(n));
}
function trivialClaimConflicts(paths, cfg = DEFAULT_CONFIG) {
  const never = cfg.neverTrivial.map((x) => new RegExp(x));
  return paths.filter((p) => never.some((re) => re.test(p)));
}
var TEST_PATTERNS, GENERATED_PATTERNS, DOCS_PATTERNS, CONFIG_PATTERNS, compiled, VITEST_CONFIG_NAMES, VITE_CONFIG_NAMES;
var init_paths = __esm({
  "scripts/review/paths.ts"() {
    "use strict";
    init_config();
    TEST_PATTERNS = [
      /(^|\/)tests?\//,
      // tests/**, test/**, packages/*/tests/** (incl. fixtures and helpers)
      /(^|\/)__tests__\//,
      /(^|\/)spec\//,
      /(^|\/)e2e\//,
      /\.(test|spec)\.[cm]?[jt]sx?$/,
      /_test\.(go|py|exs?)$/,
      /(^|\/)test_[^/]+\.py$/,
      /_spec\.rb$/,
      /(^|\/)conftest\.py$/,
      /(^|\/)src\/test\//,
      // Maven/Gradle
      /(^|\/)(vitest|jest|playwright|cypress|karma)(\..+)?\.config\.[cm]?[jt]s$/
    ];
    GENERATED_PATTERNS = [
      /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock)$/,
      /\.snap$/,
      /\.(gen|generated)\.[cm]?[jt]sx?$/,
      // routeTree.gen.ts, api.generated.ts
      /(^|\/)__snapshots__\//
    ];
    DOCS_PATTERNS = [/^docs\//, /\.mdx?$/, /\.txt$/, /\.rst$/];
    CONFIG_PATTERNS = [
      /(^|\/)package\.json$/,
      /^pnpm-workspace\.yaml$/,
      /(^|\/)tsconfig(\..+)?\.json$/,
      /^\.(nvmrc|node-version|npmrc|tool-versions|gitignore|gitattributes|editorconfig)$/,
      /^\.github\/(workflows|actions)\//,
      /^\.github\/[^/]+\.ya?ml$/,
      /^\.(claude|codex|agents|reviewkit)\//,
      /(^|\/)(go\.mod|Cargo\.toml|pyproject\.toml|requirements[^/]*\.txt|Gemfile|composer\.json)$/
    ];
    compiled = /* @__PURE__ */ new WeakMap();
    VITEST_CONFIG_NAMES = ["vitest.config.ts", "vitest.config.mts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cts", "vitest.config.cjs"];
    VITE_CONFIG_NAMES = ["vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs"];
  }
});

// scripts/review/args.ts
function usageError(message) {
  console.error(message);
  process.exit(2);
}
var init_args = __esm({
  "scripts/review/args.ts"() {
    "use strict";
  }
});

// scripts/review/runs.ts
function refusal(run2, stages, action, stage) {
  if (run2 === "finished") return "this run is finished. Start a new run to review again";
  if (run2 === "abandoned") return "this run was replaced by a newer one. Use the run that replaced it";
  const state = (s) => stages.find((row) => row.stage === s)?.state;
  const current = state(stage) ?? "pending";
  switch (action) {
    case "begin": {
      if (current === "running") return `${stage} is already running`;
      if (current === "done") return `${stage} is already done. Start a new run to redo it`;
      if (current === "skipped") return `${stage} was skipped in this run`;
      const missing = PREREQUISITES[stage].filter((s) => !satisfied(state(s)));
      return missing.length ? `${stage} needs ${missing.join(", ")} done or skipped first` : null;
    }
    case "done":
    case "fail":
      return current === "running" ? null : `${stage} is ${current}, not running. Run \`reviewkit stage begin\` first`;
    case "skip":
      if (REQUIRED.includes(stage)) return `${stage} can't be skipped`;
      return current === "pending" || current === "failed" || current === "skipped" ? null : `${stage} is ${current}; only a pending or failed stage can be skipped`;
  }
}
function nextStages(run2, stages) {
  const state = (s) => stages.find((row) => row.stage === s)?.state ?? "pending";
  const done = STAGES.every((s) => satisfied(state(s)));
  if (run2 !== "active") return { ready: [], running: [], done };
  return {
    ready: STAGES.filter((s) => refusal(run2, stages, "begin", s) === null),
    running: STAGES.filter((s) => state(s) === "running"),
    done
  };
}
function parseRunId(id) {
  const m = /^([1-9]\d*)-([1-9]\d*)$/.exec(id);
  return m ? { pr: Number(m[1]), seq: Number(m[2]) } : null;
}
function plannedSkips(level, settings) {
  const skips = {};
  for (const stage of ["nearby", "execute", "handoff"]) {
    const s = settings[stage];
    if (!s.run) skips[stage] = s.reason ?? "turned off";
    else if (level === "quick" && stage !== "handoff") skips[stage] = "Quick";
  }
  return skips;
}
var STAGES, PREREQUISITES, OUTPUT, REQUIRED, isStage, satisfied, AFTER, runId, workspaceOf;
var init_runs = __esm({
  "scripts/review/runs.ts"() {
    "use strict";
    STAGES = ["plan", "explain", "audit", "execute", "nearby", "report", "handoff", "finish"];
    PREREQUISITES = {
      plan: [],
      explain: [],
      audit: ["plan"],
      execute: ["audit"],
      nearby: ["audit", "execute"],
      report: ["plan", "explain", "audit", "execute", "nearby"],
      handoff: ["report"],
      finish: ["report", "handoff"]
    };
    OUTPUT = {
      plan: "plan.md",
      explain: "explain.md",
      audit: "audit.md",
      execute: "execute.md",
      nearby: "nearby.md",
      report: "report.md"
    };
    REQUIRED = ["plan", "report", "finish"];
    isStage = (name) => STAGES.includes(name);
    satisfied = (s) => s === "done" || s === "skipped";
    AFTER = { begin: "running", done: "done", fail: "failed", skip: "skipped" };
    runId = (pr, seq) => `${pr}-${seq}`;
    workspaceOf = (pr, seq) => `.review/pr-${pr}/runs/${seq}`;
  }
});

// scripts/review/state.ts
import { createHash } from "node:crypto";
import { execFileSync as execFileSync2 } from "node:child_process";
import { existsSync as existsSync2, mkdirSync as mkdirSync2, readFileSync as readFileSync2 } from "node:fs";
import { dirname, join as join2 } from "node:path";
function dbPath(root) {
  if (process.env.REVIEWKIT_STATE_DB) return process.env.REVIEWKIT_STATE_DB;
  const common = execFileSync2("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: root, encoding: "utf8" }).trim();
  return join2(common, "reviewkit", "state.db");
}
function openDb(path) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
  mkdirSync2(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const schemaVersion = () => db.prepare("PRAGMA user_version").get().user_version;
  try {
    const version = schemaVersion();
    if (version > SCHEMA_VERSION) {
      throw new Error(`${path} was written by a newer ReviewKit (schema ${version}); update ReviewKit`);
    }
    if (version < SCHEMA_VERSION) {
      transaction(db, () => {
        for (let v = schemaVersion(); v < SCHEMA_VERSION; v++) {
          db.exec(`${MIGRATIONS[v]}
PRAGMA user_version = ${v + 1};`);
        }
      });
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
function getRun(db, id) {
  const row = db.prepare("SELECT * FROM runs WHERE id = ?").get(id);
  return row && toRun(row);
}
function runsOf(db, pr) {
  return db.prepare("SELECT * FROM runs WHERE pr = ? ORDER BY seq DESC").all(pr).map(toRun);
}
function stagesOf(db, id) {
  const rows = db.prepare("SELECT stage, state, reason, started_at, ended_at FROM stages WHERE run = ?").all(id);
  return STAGES.map((stage) => {
    const r = rows.find((row) => row.stage === stage);
    return { stage, state: r?.state ?? "pending", reason: r?.reason ?? null, startedAt: r?.started_at ?? null, endedAt: r?.ended_at ?? null };
  });
}
function startRun(db, start, opts = {}) {
  return transaction(db, () => {
    const active = db.prepare("SELECT * FROM runs WHERE pr = ? AND base = ? AND head = ? AND state = 'active'").get(start.pr, start.base, start.head);
    if (active && !opts.replace) return { active: toRun(active) };
    if (active) db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE id = ?").run(now(), active.id);
    const { seq } = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM runs WHERE pr = ?").get(start.pr);
    const id = runId(start.pr, seq);
    db.prepare(
      "INSERT INTO runs (id, pr, seq, root, base, merge_base, head, level, incremental, previous, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)"
    ).run(id, start.pr, seq, start.root, start.base, start.mergeBase, start.head, start.level, start.incremental ? 1 : 0, start.previous, now());
    for (const [stage, reason] of Object.entries(start.skip)) {
      db.prepare("INSERT INTO stages (run, stage, state, reason, ended_at) VALUES (?, ?, 'skipped', ?, ?)").run(id, stage, reason ?? null, now());
    }
    return { started: getRun(db, id) };
  });
}
function abandonRun(db, id) {
  db.prepare("UPDATE runs SET state = 'abandoned', finished_at = ? WHERE id = ? AND state = 'active'").run(now(), id);
}
function stageStep(db, id, action, stage, reason) {
  return transaction(db, () => {
    const run2 = getRun(db, id);
    if (!run2) throw new Refused(`no run ${id}. \`reviewkit status <pr>\` lists a PR's runs`);
    const stages = stagesOf(db, id);
    const why = refusal(run2.state, stages, action, stage);
    if (why) throw new Refused(why);
    if (action === "skip" && stages.find((s) => s.stage === stage)?.state === "skipped") return run2;
    const state = AFTER[action];
    const at = now();
    db.prepare(
      `INSERT INTO stages (run, stage, state, reason, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (run, stage) DO UPDATE SET state = excluded.state, reason = excluded.reason,
         started_at = COALESCE(excluded.started_at, started_at), ended_at = excluded.ended_at`
    ).run(id, stage, state, reason ?? null, action === "begin" ? at : null, action === "begin" ? null : at);
    if (action === "done" && stage === "finish") {
      db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE id = ?").run(at, id);
    }
    return getRun(db, id);
  });
}
function recordArtifacts(db, run2, files) {
  const ws = join2(run2.root, run2.workspace);
  for (const file of files) {
    const path = join2(ws, file);
    if (!existsSync2(path)) continue;
    db.prepare("INSERT INTO artifacts (run, path, sha256) VALUES (?, ?, ?) ON CONFLICT (run, path) DO UPDATE SET sha256 = excluded.sha256").run(
      run2.id,
      file,
      sha256(path)
    );
  }
}
function lastFinished(db, pr) {
  const row = db.prepare("SELECT * FROM runs WHERE pr = ? AND state = 'finished' ORDER BY seq DESC LIMIT 1").get(pr);
  return row && toRun(row);
}
function recordUsage(db, id, sample) {
  db.prepare(
    "INSERT INTO usage (run, level, diff_bytes, input_tokens) VALUES (?, ?, ?, ?) ON CONFLICT (run) DO UPDATE SET level = excluded.level, diff_bytes = excluded.diff_bytes, input_tokens = excluded.input_tokens"
  ).run(id, sample.level, sample.diffBytes, sample.inputTokens);
}
function usageOf(db, id) {
  const row = db.prepare("SELECT level, diff_bytes, input_tokens FROM usage WHERE run = ?").get(id);
  return row && { level: row.level, diffBytes: row.diff_bytes, inputTokens: row.input_tokens };
}
function usageHistory(db, except) {
  const rows = db.prepare(
    `SELECT u.level, u.diff_bytes, u.input_tokens FROM usage u JOIN runs r ON r.id = u.run
       WHERE r.state = 'finished' AND r.pr IS NOT ? AND u.input_tokens > 0 AND u.diff_bytes >= 0
         AND r.seq = (SELECT MAX(r2.seq) FROM runs r2 JOIN usage u2 ON u2.run = r2.id WHERE r2.pr = r.pr AND r2.state = 'finished')`
  ).all(except ?? null);
  return rows.map((r) => ({ level: r.level, diffBytes: r.diff_bytes, inputTokens: r.input_tokens }));
}
function deletePrs(db, root, prs) {
  if (!prs.length) return 0;
  return transaction(db, () => {
    let n = 0;
    for (const pr of prs) n += Number(db.prepare("DELETE FROM runs WHERE pr = ? AND root = ?").run(pr, root).changes);
    return n;
  });
}
function recordedPrs(db, root) {
  return db.prepare("SELECT DISTINCT pr FROM runs WHERE root = ? ORDER BY pr").all(root).map((r) => r.pr);
}
var MIGRATIONS, SCHEMA_VERSION, now, toRun, Refused, sha256, workspaceFrom;
var init_state = __esm({
  "scripts/review/state.ts"() {
    "use strict";
    init_runs();
    MIGRATIONS = [`
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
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
  UNIQUE (pr, seq)
);
CREATE UNIQUE INDEX one_active_run ON runs (pr, base, head) WHERE state = 'active';
CREATE TABLE stages (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  started_at TEXT,
  ended_at TEXT,
  PRIMARY KEY (run, stage)
);
CREATE TABLE artifacts (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (run, path)
);
CREATE TABLE usage (
  run TEXT PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  level TEXT NOT NULL,
  diff_bytes INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL
);
`, `
CREATE TABLE findings (
  run TEXT NOT NULL REFERENCES runs (id) ON DELETE CASCADE,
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
`];
    SCHEMA_VERSION = MIGRATIONS.length;
    now = () => (/* @__PURE__ */ new Date()).toISOString();
    toRun = (r) => ({
      id: r.id,
      pr: r.pr,
      seq: r.seq,
      root: r.root,
      base: r.base,
      mergeBase: r.merge_base,
      head: r.head,
      level: r.level,
      incremental: r.incremental === 1,
      previous: r.previous,
      state: r.state,
      createdAt: r.created_at,
      finishedAt: r.finished_at,
      workspace: workspaceOf(r.pr, r.seq)
    });
    Refused = class extends Error {
    };
    sha256 = (path) => createHash("sha256").update(readFileSync2(path)).digest("hex");
    workspaceFrom = (run2, root) => run2.root === root ? run2.workspace : join2(run2.root, run2.workspace);
  }
});

// scripts/review/cleanup.ts
var cleanup_exports = {};
__export(cleanup_exports, {
  APP_WORKTREE_PREFIX: () => APP_WORKTREE_PREFIX,
  REVERT_WORKTREE_PREFIX: () => REVERT_WORKTREE_PREFIX,
  main: () => main,
  pruneRevertWorktrees: () => pruneRevertWorktrees,
  removeClosedPrs: () => removeClosedPrs,
  removePr: () => removePr,
  selectPrs: () => selectPrs,
  stopApp: () => stopApp,
  stopPids: () => stopPids,
  trimRun: () => trimRun,
  unfiledDrafts: () => unfiledDrafts
});
import { execFileSync as execFileSync3, spawnSync } from "node:child_process";
import { existsSync as existsSync3, readdirSync, readFileSync as readFileSync3, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join3 } from "node:path";
function unfiledDrafts(drafts) {
  return Object.entries(drafts).filter(([, body]) => !/^Filed: https?:\/\/\S+/m.test(body)).map(([name]) => name).sort();
}
function selectPrs(local, opts) {
  if (opts.explicit.length) return opts.explicit;
  if (opts.all) return local;
  if (!opts.open) return [];
  return local.filter((n) => !opts.open.has(n) && n !== opts.except);
}
function pruneRevertWorktrees(log = console.log, minAgeMs = 60 * 60 * 1e3) {
  const ours = (name) => name.startsWith(REVERT_WORKTREE_PREFIX);
  let removed = 0;
  const stale = (p) => {
    try {
      return Date.now() - statSync(p).mtimeMs > minAgeMs;
    } catch {
      return true;
    }
  };
  const listed = git(["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)).filter((p) => ours(p.slice(p.lastIndexOf("/") + 1)) && stale(p));
  for (const p of listed) {
    if (existsSync3(p)) git(["worktree", "remove", "--force", p]);
    removed++;
  }
  git(["worktree", "prune"]);
  for (const name of existsSync3(tmpdir()) ? readdirSync(tmpdir()) : []) {
    if (!ours(name) || !stale(join3(tmpdir(), name))) continue;
    rmSync(join3(tmpdir(), name), { recursive: true, force: true });
    if (!listed.some((p) => p.endsWith(name))) removed++;
  }
  if (removed) log(`pruned ${removed} leftover review worktree(s)`);
  return removed;
}
function localPrs(root) {
  const reviewDir = join3(root, ".review");
  const workspaces = existsSync3(reviewDir) ? readdirSync(reviewDir).flatMap((d) => /^pr-\d+$/.test(d) ? [Number(d.slice(3))] : []) : [];
  const refs = git(["for-each-ref", "--format=%(refname)", "refs/review/"], root).split("\n").flatMap((r) => /^refs\/review\/pr-\d+$/.test(r) ? [Number(r.slice("refs/review/pr-".length))] : []);
  const recorded = recordedPrs(openDb(dbPath(root)), root);
  return { refs, all: [.../* @__PURE__ */ new Set([...workspaces, ...refs, ...recorded])].sort((a, b) => a - b) };
}
function runFolders(root, n) {
  const pr = join3(root, ".review", `pr-${n}`);
  const runs = join3(pr, "runs");
  return [pr, ...existsSync3(runs) ? readdirSync(runs).map((d) => join3(runs, d)) : []];
}
function draftsIn(ws) {
  const dir = join3(ws, "issues");
  if (!existsSync3(dir)) return {};
  return Object.fromEntries(
    readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => [f, readFileSync3(join3(dir, f), "utf8")])
  );
}
function stopPids(file, log = console.log) {
  if (!existsSync3(file)) return;
  const pids = readFileSync3(file, "utf8").split("\n").map(Number).filter((p) => Number.isInteger(p) && p > 0);
  for (const pid of pids) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGTERM");
        log(`stopped app process ${pid}`);
        break;
      } catch {
      }
    }
  }
  rmSync(file, { force: true });
}
function stopApp(root, n, log = console.log) {
  for (const folder of runFolders(root, n)) stopPids(join3(folder, "app.pids"), log);
  const wt = join3(tmpdir(), `${APP_WORKTREE_PREFIX}${n}`);
  if (!existsSync3(wt)) return;
  spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: root, stdio: "ignore" });
  rmSync(wt, { recursive: true, force: true });
}
function removePr(root, n, log = console.log) {
  const ws = join3(root, ".review", `pr-${n}`);
  const local = localPrs(root);
  const hadRef = local.refs.includes(n);
  if (!local.all.includes(n)) return false;
  const unfiled = existsSync3(ws) ? runFolders(root, n).flatMap((f) => unfiledDrafts(draftsIn(f))) : [];
  stopApp(root, n, log);
  if (hadRef) deleteRef(root, n);
  rmSync(ws, { recursive: true, force: true });
  deletePrs(openDb(dbPath(root)), root, [n]);
  log(`removed pr-${n}${unfiled.length ? ` (with unfiled draft(s): ${unfiled.join(", ")})` : ""}`);
  return true;
}
function trimRun(root, id, log = console.log, opts = {}) {
  const db = openDb(dbPath(root));
  const run2 = getRun(db, id);
  if (!run2) throw new Error(`no run ${id} in this repository`);
  const ws = join3(run2.root, run2.workspace);
  const results = ["report.md", ...opts.keepAudit ? ["audit.md"] : [], ...opts.keepExecute ? ["execute.md"] : []];
  const kept = [...results, ...opts.keepReview ? ["plan.md", "explain.md"] : []];
  if (opts.dryRun) {
    log(`would trim run ${id} to ${kept.join(" / ")} + unfiled issue drafts`);
    return;
  }
  if (!results.some((file) => existsSync3(join3(ws, file)))) {
    throw new Error(`refusing to trim run ${id}: no ${results.join(" or ")} at ${ws}`);
  }
  const othersActive = runsOf(db, run2.pr).some((r) => r.id !== id && r.state === "active");
  stopApp(run2.root, run2.pr, log);
  if (!othersActive && localPrs(run2.root).refs.includes(run2.pr)) deleteRef(run2.root, run2.pr);
  const unfiled = new Set(unfiledDrafts(draftsIn(ws)));
  for (const entry of existsSync3(ws) ? readdirSync(ws) : []) {
    if (kept.includes(entry)) continue;
    if (entry === "issues" && unfiled.size) {
      for (const f of readdirSync(join3(ws, "issues"))) {
        if (!unfiled.has(f)) rmSync(join3(ws, "issues", f), { recursive: true, force: true });
      }
      continue;
    }
    rmSync(join3(ws, entry), { recursive: true, force: true });
  }
  log(`trimmed run ${id} to ${kept.filter((file) => existsSync3(join3(ws, file))).join(" + ")}${existsSync3(join3(ws, "issues")) ? " + unfiled issue drafts" : ""}`);
}
function openPrs(root, log) {
  const r = spawnSync("gh", ["pr", "list", "--state", "open", "--limit", "1000", "--json", "number", "--jq", ".[].number"], {
    cwd: root,
    encoding: "utf8",
    timeout: 3e4
  });
  if (r.status !== 0) {
    const reason = r.error?.message || r.stderr.trim() || `gh exited with status ${r.status}`;
    log(`cleanup skipped: could not list open PRs; no reviews were removed. ${reason}`);
    return null;
  }
  return new Set(r.stdout.split("\n").filter(Boolean).map(Number));
}
function removeClosedPrs(root, except, log = console.log) {
  const local = localPrs(root).all.filter((n) => n !== except);
  if (!local.length) return;
  const open = openPrs(root, log);
  if (!open) return;
  for (const n of selectPrs(local, { explicit: [], all: false, open, except })) removePr(root, n, log);
}
function main({ positionals, values }) {
  const all = values.all === true;
  const trim = values.trim === true;
  const keepAudit = values["keep-audit"] === true;
  const keepExecute = values["keep-execute"] === true;
  const keepReview = values["keep-review"] === true;
  const dryRun = values["dry-run"] === true;
  const root = git(["rev-parse", "--show-toplevel"]);
  if (trim) {
    const notRun = positionals.find((a) => !parseRunId(a));
    if (!positionals.length || notRun !== void 0) usageError(`reviewkit cleanup --trim needs run ids, like 42-1${notRun ? `; not a run id: ${notRun}` : ""}`);
    for (const id of positionals) trimRun(root, id, console.log, { dryRun, keepAudit, keepExecute, keepReview });
    process.exit(0);
  }
  if (keepAudit || keepExecute || keepReview) usageError("reviewkit cleanup: --keep-* only go with --trim");
  const notPr = positionals.find((a) => !/^\d+$/.test(a));
  if (notPr !== void 0) usageError(`reviewkit cleanup: not a PR number: ${notPr}`);
  const explicit = positionals.map(Number);
  const local = localPrs(root).all;
  let open = null;
  if (!explicit.length && !all && local.length) {
    open = openPrs(root, console.warn);
    if (!open) process.exit(1);
  }
  if (!dryRun) pruneRevertWorktrees();
  const targets = selectPrs(local, { explicit, all, open });
  for (const n of targets) {
    if (dryRun) console.log(`would remove pr-${n}`);
    else if (!removePr(root, n)) console.log(`pr-${n}: nothing to remove`);
  }
  if (!targets.length) console.log(local.length ? "nothing to remove: every reviewed PR is still open" : "nothing to remove");
}
var REVERT_WORKTREE_PREFIX, APP_WORKTREE_PREFIX, git, deleteRef;
var init_cleanup = __esm({
  "scripts/review/cleanup.ts"() {
    "use strict";
    init_args();
    init_runs();
    init_state();
    REVERT_WORKTREE_PREFIX = "reviewkit-revert-";
    APP_WORKTREE_PREFIX = "reviewkit-app-";
    git = (args, root) => execFileSync3("git", args, { cwd: root, encoding: "utf8" }).trim();
    deleteRef = (root, n) => git(["update-ref", "-d", `refs/review/pr-${n}`], root);
  }
});

// scripts/review/signals.ts
function parseDiff(diff) {
  const files = [];
  let cur;
  let baseLine = 0;
  let context = "";
  for (const line of diff.split("\n")) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header) {
      cur = { path: header[2], added: [], removed: [], hunkContexts: [], removedAt: [], addedAt: [], deleted: false };
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("deleted file mode")) cur.deleted = true;
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@ ?(.*)$/.exec(line);
    if (hunk) {
      baseLine = Number(hunk[1]);
      context = hunk[2] ?? "";
      if (context) cur.hunkContexts.push(context);
      continue;
    }
    if (line.startsWith("+")) {
      cur.added.push(line.slice(1));
      cur.addedAt.push({ text: line.slice(1), context });
    } else if (line.startsWith("-")) {
      cur.removed.push(line.slice(1));
      cur.removedAt.push({ line: baseLine, text: line.slice(1), context });
      baseLine++;
    } else if (line.startsWith(" ")) baseLine++;
  }
  return files;
}
function removedBlocks(files) {
  const code = files.filter((f) => isCode(f.path));
  const addedWhere = /* @__PURE__ */ new Map();
  for (const f of code) {
    for (const a of f.addedAt) {
      const key = normalize(a.text);
      if (!addedWhere.has(key)) addedWhere.set(key, /* @__PURE__ */ new Set());
      addedWhere.get(key).add(`${f.path} \u203A ${declName(a.context)}`);
    }
  }
  const blocks = [];
  for (const f of code) {
    if (f.deleted) {
      const kept = f.removedAt.filter((r) => !isNoise(r.text));
      if (kept.length) {
        blocks.push({ path: f.path, from: 1, to: f.removedAt.length, context: "(file deleted)", lines: kept.map((r) => r.text), reappearsIn: [] });
      }
      continue;
    }
    let run2;
    for (const r of f.removedAt) {
      if (isNoise(r.text)) continue;
      const here = `${f.path} \u203A ${declName(r.context)}`;
      const where = addedWhere.get(normalize(r.text)) ?? /* @__PURE__ */ new Set();
      if (where.has(here)) continue;
      if (run2 && r.context === run2.context && r.line - run2.to <= 3) {
        run2.to = r.line;
        run2.lines.push(r.text);
      } else {
        run2 = { path: f.path, from: r.line, to: r.line, context: r.context, lines: [r.text], reappearsIn: [] };
        blocks.push(run2);
      }
      for (const w of where) if (!run2.reappearsIn.includes(w)) run2.reappearsIn.push(w);
    }
  }
  return blocks;
}
function envNames(lines) {
  const names = /* @__PURE__ */ new Set();
  for (const l of lines) for (const m of l.matchAll(ENV_RE)) names.add(m.slice(1).find(Boolean));
  return names;
}
function applyRule(rule, files) {
  const inScope = files.filter((f) => new RegExp(rule.files).test(f.path));
  const added = rule.added ? new RegExp(rule.added) : void 0;
  const hits = added ? inScope.flatMap((f) => f.added.filter((l) => added.test(l)).map((l) => `${f.path}: ${l.trim().slice(0, 160)}`)) : inScope.map((f) => f.path);
  const unlessFiles = rule.unlessFiles ? new RegExp(rule.unlessFiles) : void 0;
  const unlessLines = rule.unlessLines ? new RegExp(rule.unlessLines) : void 0;
  const covered = unlessFiles && files.some((f) => unlessFiles.test(f.path)) || unlessLines && files.some((f) => [...f.added, ...f.removed].some((l) => unlessLines.test(l)));
  return { title: rule.title, hits, warning: hits.length && rule.note && !covered ? rule.note : void 0 };
}
function extractSignals(files, rules = []) {
  const code = files.filter((f) => isCode(f.path));
  const added = code.flatMap((f) => f.added);
  const removed = code.flatMap((f) => f.removed);
  const envAdded = envNames(added);
  const envRemoved = envNames(removed);
  const changedSymbols = [];
  for (const f of code) {
    const names = /* @__PURE__ */ new Set();
    for (const l of [...f.added, ...f.removed]) {
      const name = firstGroup(DECL_RE.exec(l));
      if (name) names.add(name);
    }
    for (const c of f.hunkContexts) {
      const name = firstGroup(CONTEXT_DECL_RE.exec(c));
      if (name) names.add(name);
    }
    for (const name of names) changedSymbols.push({ path: f.path, name });
  }
  return {
    envVarsAdded: [...envAdded].filter((n) => !envRemoved.has(n)).sort(),
    envVarsRemoved: [...envRemoved].filter((n) => !envAdded.has(n)).sort(),
    rules: rules.map((r) => applyRule(r, files)),
    changedSymbols
  };
}
function removedSurfaces(files) {
  const surface = /^\s*(?:export\s|(?:[\w.]+\.)?(?:get|post|put|patch|delete|route|all)\s*\(\s*['"`])/;
  return files.filter((file) => isCode(file.path)).flatMap((file) => {
    const additions = new Set(file.added.map(normalize));
    return file.removedAt.filter((line) => surface.test(line.text) && !additions.has(normalize(line.text))).map((line) => `\`${file.path}:${line.line}\` \`${line.text.trim().slice(0, 160)}\``);
  });
}
var isNoise, normalize, declName, ENV_RE, DECL_RE, CONTEXT_DECL_RE, firstGroup, isCode;
var init_signals = __esm({
  "scripts/review/signals.ts"() {
    "use strict";
    isNoise = (l) => {
      const t = l.trim();
      return !/[A-Za-z0-9]/.test(t) || /^(\/\/|\/\*|\*|#|import\s|from\s+\S+\s+import\s|use\s|package\s|require(_relative)?[\s(]|export\s+(\*|\{)|\}\s*from\s)/.test(t) || /^(return|else|break|continue|try|finally|default:)\s*[;{]?$/.test(t);
    };
    normalize = (l) => l.replace(/\s+/g, " ").trim().replace(/[;,]$/, "");
    declName = (context) => firstGroup(CONTEXT_DECL_RE.exec(context)) ?? context.trim().slice(0, 40);
    ENV_RE = /process\.env\.([A-Z][A-Z0-9_]+)|process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]|import\.meta\.env\.([A-Z][A-Z0-9_]+)|os\.environ(?:\.get)?[\[(]\s*['"]([A-Z][A-Z0-9_]+)['"]|os\.getenv\(\s*['"]([A-Z][A-Z0-9_]+)['"]|os\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]+)"|ENV(?:\.fetch\(|\[)\s*['"]([A-Z][A-Z0-9_]+)['"]|env::var\(\s*"([A-Z][A-Z0-9_]+)"|getenv\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g;
    DECL_RE = new RegExp(
      [
        /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.source,
        /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/.source,
        /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.source,
        /^type\s+([A-Z]\w*)\s/.source,
        /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/.source
      ].join("|")
    );
    CONTEXT_DECL_RE = /(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|const|let|class|def|func(?:\s+\([^)]*\))?|fn)\s+([A-Za-z_$][\w$]*)/;
    firstGroup = (m) => m?.slice(1).find(Boolean);
    isCode = (p) => /\.([cm]?[jt]sx?|py|go|rb|ex|exs|rs|java|kt|swift|php|cs|scala|vue|svelte)$/.test(p);
  }
});

// scripts/review/depth.ts
function riskPathRules(notes) {
  const patterns = [];
  const errors = [];
  let inSection = false;
  notes.split(/\r?\n/).forEach((line, i) => {
    const heading = /^#{1,2} (.*)$/.exec(line);
    if (heading) inSection = /^Risk paths\s*$/.test(heading[1]);
    const bullet = inSection ? /^\s*-\s+`([^`]+)`/.exec(line) : null;
    if (!bullet) return;
    try {
      patterns.push(new RegExp(bullet[1]));
    } catch (e) {
      errors.push(`line ${i + 1}: Risk paths bullet \`${bullet[1]}\` is not a valid regex (${e.message})`);
    }
  });
  return { patterns, errors };
}
function chooseDepth(places, paths, patterns, override) {
  const risk = paths.find((path) => defaultRiskPaths.test(path) || patterns.some((pattern) => pattern.test(path)));
  const level = risk || places >= 16 ? "deep" : places <= 3 ? "quick" : "standard";
  const reason = risk ? `risk path ${risk}` : `${places} separate diff locations`;
  return override ? { level: override, reason: `--${override} override (automatic: ${level}, ${reason})` } : { level, reason };
}
function inlineExplanation(level, diffBytes) {
  return level === "quick" || level === "deep" && diffBytes <= 64 * 1024;
}
function sizeNote(diffBytes, history) {
  const sizes = history.map((sample) => sample.diffBytes);
  if (!sizes.length) return diffBytes >= BIG_DIFF_BYTES ? `a big PR (${formatBytes(diffBytes)} of diff)` : null;
  const times = diffBytes / Math.max(median(sizes), 1);
  return times >= 2 ? `a big PR (${formatBytes(diffBytes)} of diff, ${Math.round(times)}\xD7 the usual size here)` : null;
}
function compareToUsual(inputTokens, level, history) {
  const same = history.filter((sample) => sample.level === level).map((sample) => sample.inputTokens);
  if (!same.length) return null;
  const times = inputTokens / median(same);
  const what = `your usual ${levelName(level)} review here`;
  return { times, text: times >= 0.8 && times <= 1.25 ? `about ${what}` : `${times.toFixed(1)}\xD7 ${what}` };
}
function estimateInput(level, diffBytes, history) {
  const baseline = { quick: 15e4, standard: 65e4, deep: 15e5 };
  const comparable = history.filter((sample) => sample.level === level).map((sample) => {
    const fixed = Math.min(baseline[level], sample.inputTokens);
    return fixed + (sample.inputTokens - fixed) * (diffBytes + 16384) / (sample.diffBytes + 16384);
  }).sort((a, b) => a - b);
  const predicted = comparable.length ? comparable[Math.floor(comparable.length / 2)] : baseline[level] + 12 * diffBytes;
  const inputTokens = Math.ceil(predicted / 1e3) * 1e3;
  const usual = compareToUsual(inputTokens, level, history);
  const size = sizeNote(diffBytes, history);
  const confirm = usual ? usual.times >= 2 : diffBytes >= BIG_DIFF_BYTES;
  const why = !confirm ? null : usual ? `${usual.text}${size ? `, because it's ${size}` : ""}` : `${size}, with no past ${levelName(level)} review here to compare`;
  return { inputTokens, samples: comparable.length, usual: usual?.text ?? null, size, confirm, why };
}
var defaultRiskPaths, BIG_DIFF_BYTES, TOKEN_NOTE, median, levelName, formatBytes;
var init_depth = __esm({
  "scripts/review/depth.ts"() {
    "use strict";
    defaultRiskPaths = /(?:^|[/._-])(?:auth|authentication|authorization|permissions?|tenancy|migrations?|schema|payments?)(?:[/._-]|$)/i;
    BIG_DIFF_BYTES = 2e5;
    TOKEN_NOTE = "Token counts are estimates, and they count cached re-reads at full size, though those cost much less.";
    median = (xs) => {
      const sorted = [...xs].sort((a, b) => a - b);
      return sorted[Math.floor(sorted.length / 2)];
    };
    levelName = (level) => level[0].toUpperCase() + level.slice(1);
    formatBytes = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;
  }
});

// scripts/review/settings.ts
var settings_exports = {};
__export(settings_exports, {
  DEFAULT_SETTINGS: () => DEFAULT_SETTINGS,
  configDir: () => configDir,
  effectiveStages: () => effectiveStages,
  loadSettings: () => loadSettings,
  main: () => main2,
  mergeSettings: () => mergeSettings,
  settingsPath: () => settingsPath
});
import { existsSync as existsSync4, readFileSync as readFileSync4 } from "node:fs";
import { homedir } from "node:os";
import { join as join4 } from "node:path";
import { execFileSync as execFileSync4 } from "node:child_process";
function configDir(env = process.env) {
  if (env.REVIEWKIT_CONFIG_DIR) return env.REVIEWKIT_CONFIG_DIR;
  return join4(env.XDG_CONFIG_HOME || join4(homedir(), ".config"), "reviewkit");
}
function mergeSettings(partial) {
  return {
    subagents: partial.subagents ?? DEFAULT_SETTINGS.subagents,
    stages: { ...DEFAULT_SETTINGS.stages, ...partial.stages }
  };
}
function loadSettings(env = process.env) {
  const file = settingsPath(env);
  if (!existsSync4(file)) return DEFAULT_SETTINGS;
  try {
    return mergeSettings(JSON.parse(readFileSync4(file, "utf8")));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}
function effectiveStages(settings, projectRunsApp2) {
  const off = "turned off in your reviewkit settings";
  const appOnly = (on) => !projectRunsApp2 ? { run: false, reason: 'no "Running the app" section in .reviewkit/project.md' } : on ? { run: true } : { run: false, reason: off };
  return {
    subagents: settings.subagents,
    nearby: settings.stages.nearby ? { run: true } : { run: false, reason: off },
    revertCheck: settings.stages.revertCheck ? { run: true } : { run: false, reason: off },
    execute: appOnly(settings.stages.execute),
    handoff: appOnly(settings.stages.handoff)
  };
}
function main2() {
  let root;
  try {
    root = execFileSync4("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    root = void 0;
  }
  console.log(JSON.stringify({ settingsFile: settingsPath(), ...effectiveStages(loadSettings(), root ? projectRunsApp(root) : false) }, null, 2));
}
var DEFAULT_SETTINGS, settingsPath;
var init_settings = __esm({
  "scripts/review/settings.ts"() {
    "use strict";
    init_config();
    DEFAULT_SETTINGS = {
      subagents: true,
      stages: { nearby: true, revertCheck: true, execute: true, handoff: true }
    };
    settingsPath = (env = process.env) => join4(configDir(env), "settings.json");
  }
});

// scripts/review/run-start.ts
var run_start_exports = {};
__export(run_start_exports, {
  main: () => main3
});
import { execFileSync as execFileSync5, spawnSync as spawnSync2 } from "node:child_process";
import { existsSync as existsSync5, mkdirSync as mkdirSync3, readFileSync as readFileSync5, writeFileSync } from "node:fs";
import { join as join5 } from "node:path";
function main3({ positionals, values }) {
  const [sub, pr] = positionals;
  const quick = values.quick === true;
  const deep = values.deep === true;
  const sinceLast = values["since-last"] === true;
  const join_ = values.join === true;
  const replace = values.replace === true;
  if (sub !== "start" || positionals.length !== 2 || !/^[1-9]\d*$/.test(pr) || quick && deep || join_ && replace) {
    console.error("usage: reviewkit run start <pr> [--quick | --deep] [--since-last] [--join | --replace]");
    process.exit(2);
  }
  const root = sh("git", ["rev-parse", "--show-toplevel"]);
  const cfg = loadConfig(root);
  const db = openDb(dbPath(root));
  ensureReviewDirExcluded(root);
  pruneRevertWorktrees();
  removeClosedPrs(root, Number(pr));
  const view = JSON.parse(
    sh("gh", [
      "pr",
      "view",
      pr,
      "--json",
      "number,url,title,body,baseRefName,headRefName,headRefOid,isDraft,author,closingIssuesReferences"
    ])
  );
  const headRef = `refs/review/pr-${pr}`;
  sh("git", ["fetch", "--quiet", "origin", `+pull/${pr}/head:${headRef}`]);
  const head = sh("git", ["rev-parse", headRef]);
  if (head !== view.headRefOid) {
    console.warn(`warning: fetched head ${head} differs from GitHub's ${view.headRefOid}; re-run after the push lands`);
  }
  let baseBranch = view.baseRefName;
  try {
    sh("git", ["fetch", "--quiet", "origin", baseBranch]);
  } catch {
    baseBranch = sh("gh", ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);
    console.warn(`warning: base branch ${view.baseRefName} is gone; diffing against ${baseBranch}`);
    sh("git", ["fetch", "--quiet", "origin", baseBranch]);
  }
  const mergeBase = sh("git", ["merge-base", `origin/${baseBranch}`, head]);
  const last = sinceLast ? lastFinished(db, Number(pr)) : void 0;
  const previous = last && last.mergeBase === mergeBase && isAncestor(last.head, head) ? last : void 0;
  const incremental = previous !== void 0;
  if (sinceLast && !incremental) {
    console.warn("No compatible completed review was found. Reviewing from the PR merge base.");
  }
  if (previous && previous.head === head) {
    console.log(`PR #${pr} has no commits since the last completed review (run ${previous.id}, ${head}). Its report: ${previous.workspace}/report.md`);
    process.exit(0);
  }
  const base = previous ? previous.head : mergeBase;
  const diff = (args) => sh("git", ["--literal-pathspecs", "diff", ...args]);
  const numstat = diff(["--no-renames", "--numstat", "-z", base, head]).split("\0").filter(Boolean).map((line) => {
    const [add2, del, path] = /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(line).slice(1);
    return { path, add: add2, del, kind: classifyPath(path, cfg) };
  });
  const byKind = (k) => numstat.filter((f) => f.kind === k);
  const diffOf = (paths, renameMode) => paths.length ? diff([renameMode, base, head, "--", ...paths]) : "";
  const visible = numstat.filter((f) => f.kind === "source" || f.kind === "config" || f.kind === "docs");
  const sourceDiff = diffOf(visible.map((f) => f.path), "--find-renames=100%");
  const testsDiff = diffOf(byKind("test").map((f) => f.path), "--no-renames");
  const routedPaths = numstat.filter((f) => f.kind !== "generated").map((f) => f.path);
  const routingDiff = routedPaths.length ? diff(["--find-renames", "--ignore-all-space", "--unified=0", base, head, "--", ...routedPaths]) : "";
  const places = routingDiff.split(/^diff --git /m).slice(1).reduce((total, file) => total + Math.max(1, (file.match(/^@@ /gm) ?? []).length), 0);
  const notes = join5(root, PROJECT_NOTES_PATH);
  const risk = existsSync5(notes) ? riskPathRules(readFileSync5(notes, "utf8")) : { patterns: [], errors: [] };
  for (const e of risk.errors) console.warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check-config\``);
  const patterns = risk.patterns;
  const depth = chooseDepth(places, routedPaths, patterns, quick ? "quick" : deep ? "deep" : void 0);
  const diffBytes = Buffer.byteLength(sourceDiff) + Buffer.byteLength(testsDiff);
  const history = usageHistory(db);
  const explainInline = inlineExplanation(depth.level, diffBytes);
  const estimate = estimateInput(depth.level, diffBytes, history);
  const quickEstimate = estimateInput("quick", diffBytes, history);
  const started = startRun(
    db,
    {
      pr: Number(pr),
      root,
      base,
      mergeBase,
      head,
      level: depth.level,
      incremental,
      previous: previous?.id ?? null,
      skip: plannedSkips(depth.level, effectiveStages(loadSettings(), projectRunsApp(root)))
    },
    { replace }
  );
  if ("active" in started) {
    const active = started.active;
    if (join_) {
      console.log(`PR #${pr} \u2192 joined run ${active.id}, workspace ${active.workspace}`);
      process.exit(0);
    }
    console.error(
      `reviewkit run refused: run ${active.id} is already reviewing this head of PR #${pr} (started ${active.createdAt}). Pass --join to continue it in this session, or --replace if the session running it is gone`
    );
    process.exit(1);
  }
  const run2 = started.started;
  const outDir = join5(root, run2.workspace);
  try {
    mkdirSync3(outDir, { recursive: true });
    writeWorkspace();
  } catch (error) {
    abandonRun(db, run2.id);
    throw error;
  }
  function writeWorkspace() {
    writeFileSync(join5(outDir, "source.diff"), sourceDiff + "\n");
    writeFileSync(join5(outDir, "tests.diff"), testsDiff + "\n");
    const fetchIssue = (n) => {
      try {
        return JSON.parse(sh("gh", ["issue", "view", String(n), "--json", "number,title,body"]));
      } catch {
        return null;
      }
    };
    const linked = view.closingIssuesReferences.map(({ number }) => number);
    const issues = linked.flatMap((n) => {
      const issue = fetchIssue(n);
      return issue ? [`## Linked issue #${issue.number}: ${issue.title}

${issue.body || "_(no body)_"}`] : [];
    });
    if (linked.length === 0) {
      for (const n of referencedIssueNumbers(view.title, view.headRefName, [view.number])) {
        const issue = fetchIssue(n);
        if (issue) {
          issues.push(
            `## Referenced issue #${issue.number}: ${issue.title}

_Not closed by this PR \u2014 it may cover only part of this issue._

${issue.body || "_(no body)_"}`
          );
        }
      }
    }
    const body = (view.body ?? "").replace(/<!-- This is an auto-generated comment[\s\S]*?<!-- end of auto-generated comment[^>]*-->/g, "").replace(/<!--[\s\S]*?-->/g, "").trim();
    const trivialTicked = !incremental && !quick && depth.level !== "deep" && cfg.trivialCheckbox !== "" && new RegExp(cfg.trivialCheckbox, "i").test(body);
    const trivialConflicts = trivialTicked ? trivialClaimConflicts(numstat.map((f) => f.path), cfg) : [];
    const mobile = mobilePlatformsRequired(numstat.map((f) => f.path), sourceDiff, cfg);
    const ticked = platformsTicked(body);
    const missing = mobile === "both" ? ["ios", "android"].filter((p) => !ticked[p]) : mobile === "ios" || mobile === "android" ? ticked[mobile] ? [] : [mobile] : mobile === "either" && !ticked.ios && !ticked.android ? ["any device"] : [];
    const preTemplate = !hasMobileSection(body);
    const mobileLine = mobile === "none" ? "" : preTemplate ? `
> **Mobile:** needs ${mobile === "either" ? "either platform" : mobile === "both" ? "iOS and Android" : mobile}. The PR has no template Mobile section, so platform testing is **unknown**: look for device evidence in the description.` : `
> **Mobile:** needs ${mobile === "either" ? "either platform" : mobile === "both" ? "iOS and Android" : mobile}; author ticked ${[ticked.ios && "iOS", ticked.android && "Android"].filter(Boolean).join(" + ") || "nothing"}` + (missing.length ? `. **Not run on: ${missing.join(", ")}.**` : ".");
    writeFileSync(
      join5(outDir, "intent.md"),
      [
        `# PR #${view.number}: ${view.title}`,
        `${view.url} \u2014 by @${view.author.login}${view.isDraft ? " (draft)" : ""}`,
        trivialConflicts.length ? `
> **Marked trivial, but touches runtime code:** ${trivialConflicts.join(", ")}` : "",
        mobileLine,
        incremental ? `
> Incremental review: changes since previously reviewed head \`${base}\`.` : "",
        "\n## PR description\n",
        body || "_(empty \u2014 no stated intent; say so in every report)_",
        ...issues.length ? ["", ...issues] : ["\n_No linked issue._"]
      ].join("\n") + "\n"
    );
    const table = (rows) => rows.length ? rows.map((f) => `- \`${f.path}\` (+${f.add}/-${f.del})`).join("\n") : "_none_";
    writeFileSync(
      join5(outDir, "files.md"),
      [
        `# Changed files \u2014 PR #${pr}`,
        `
## Source
${table(byKind("source"))}`,
        `
## Config
${table(byKind("config"))}`,
        `
## Docs
${table(byKind("docs"))}`,
        `
## Generated (not shown in diffs)
${table(byKind("generated"))}`,
        `
## Tests
${byKind("test").length} file(s) changed \u2014 listed in tests.diff, which the planner must not read.`
      ].join("\n") + "\n"
    );
    const parsedSource = parseDiff(sourceDiff);
    const signals = extractSignals(parsedSource, cfg.signals);
    const removed = removedBlocks(parsedSource);
    const callersOf = (name, definedIn) => {
      if (name.length < 4) return [];
      try {
        return sh("git", ["grep", "--null", "-l", "-w", "-F", "-e", name, head]).split("\0").map((l) => l.slice(head.length + 1)).filter((p) => p && p !== definedIn && classifyPath(p, cfg) === "source");
      } catch {
        return [];
      }
    };
    const symbols = signals.changedSymbols.map((s) => ({ ...s, callers: callersOf(s.name, s.path) }));
    const bullets = (xs) => xs.length ? xs.map((x) => `- ${x}`).join("\n") : "_none_";
    writeFileSync(
      join5(outDir, "callers.md"),
      [
        "# Caller candidates at the PR head",
        "Text matches in source files only. Check whether each match is a call.",
        bullets(symbols.map((s) => {
          const listed = s.callers.slice(0, 10).map((path) => `\`${path}\``).join(", ");
          const more = s.callers.length > 10 ? ` (+${s.callers.length - 10} more)` : "";
          return `\`${s.name}\` in \`${s.path}\`: ${listed || "no matches outside its file"}${more}`;
        }))
      ].join("\n") + "\n"
    );
    writeFileSync(
      join5(outDir, "signals.md"),
      [
        `# Signals from the diff: PR #${pr}`,
        'Pulled by regex from source.diff. A miss means "no signal", not "proven absent".',
        `
## Env vars
New: ${signals.envVarsAdded.join(", ") || "none"}
No longer read: ${signals.envVarsRemoved.join(", ") || "none"}`,
        ...signals.rules.map(
          (r) => `
## ${r.title}
${r.hits.length ? bullets(r.hits.slice(0, 20).map((h) => `\`${h}\``)) + (r.hits.length > 20 ? `
- +${r.hits.length - 20} more` : "") : "_none_"}` + (r.warning ? `

> ${r.warning}` : "")
        ),
        `
## Removed export and route candidates
${bullets(removedSurfaces(parsedSource))}`,
        `
## Removed behaviour (${removed.length} block(s), line numbers at the base)
Removed code that was not just rewritten in place. Each block did something at the base: the explainer accounts for every one (what it did, what does it now, in which situations). "Reappears in" lists where the diff adds the same line again: a lead, not proof.
` + (removed.length ? removed.map((b) => {
          const shown = b.lines.slice(0, 8).map((l) => `    ${l.trim()}`).join("\n");
          const more = b.lines.length > 8 ? `
    \u2026 +${b.lines.length - 8} more line(s)` : "";
          const ctx = b.context ? ` in \`${b.context.trim().slice(0, 80)}\`` : "";
          const moved = b.reappearsIn.length ? `
  Reappears in: ${b.reappearsIn.slice(0, 5).map((w) => `\`${w}\``).join(", ")}` : "";
          return `- \`${b.path}:${b.from}${b.to > b.from ? `-${b.to}` : ""}\`${ctx}${moved}
${shown}${more}`;
        }).join("\n") : "_none_")
      ].join("\n") + "\n"
    );
    writeFileSync(
      join5(outDir, "meta.json"),
      JSON.stringify({ run: run2.id, pr: Number(pr), base, head, headRef, mergeBase, incremental, previous: previous?.id ?? null, depth, diffBytes, explainInline, estimate, baseRefName: baseBranch, trivialTicked, mobile: { required: mobile, ticked, missing: preTemplate ? [] : missing, unknown: mobile !== "none" && preTemplate } }, null, 2) + "\n"
    );
    recordArtifacts(db, run2, ["meta.json", "intent.md", "source.diff", "tests.diff", "files.md", "callers.md", "signals.md"]);
  }
  const skipped = stagesOf(db, run2.id).filter((st) => st.state === "skipped");
  const lines = (k) => byKind(k).reduce((n, f) => n + (Number(f.add) || 0) + (Number(f.del) || 0), 0);
  console.log(
    `PR #${pr} \u2192 run ${run2.id}, workspace ${run2.workspace}
` + (previous ? `  Previous review: run ${previous.id}, workspace ${previous.workspace}
` : "") + (skipped.length ? `  Skipped from the start: ${skipped.map((st) => `${st.stage} (${st.reason})`).join(", ")}
` : "") + `  Review level: ${depth.level} (${depth.reason})
  Explanation: ${explainInline ? "inline" : "eligible for a background explainer"}
  Estimated input: ~${estimate.inputTokens.toLocaleString("en-US")} tokens${estimate.usual ? `, ${estimate.usual}` : ""} (${estimate.samples ? `${estimate.samples === 1 ? "provisional, " : ""}from ${estimate.samples} past review(s) at this level` : "rough guess: no past review at this level to compare"})
` + (estimate.size ? `  This is ${estimate.size}, so it will take more tokens.
` : "") + `  ${TOKEN_NOTE}
` + (estimate.confirm ? `  Confirmation required: ${estimate.why}. Quick estimate: ~${quickEstimate.inputTokens.toLocaleString("en-US")} tokens.
` : "") + `  source/config/docs: ${visible.length} files, ${lines("source") + lines("config") + lines("docs")} lines changed
  tests: ${byKind("test").length} files, ${lines("test")} lines
  generated (hidden): ${byKind("generated").length} files, ${lines("generated")} lines`
  );
}
var sh, isAncestor;
var init_run_start = __esm({
  "scripts/review/run-start.ts"() {
    "use strict";
    init_config();
    init_paths();
    init_cleanup();
    init_signals();
    init_depth();
    init_runs();
    init_settings();
    init_state();
    sh = (cmd, args, opts = {}) => execFileSync5(cmd, args, { encoding: "utf8", maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024 }).trim();
    isAncestor = (ancestor, head) => spawnSync2("git", ["merge-base", "--is-ancestor", ancestor, head], { stdio: "ignore" }).status === 0;
  }
});

// scripts/review/stage.ts
var stage_exports = {};
__export(stage_exports, {
  main: () => main4,
  next: () => next,
  openRun: () => openRun,
  status: () => status
});
import { execFileSync as execFileSync6 } from "node:child_process";
import { existsSync as existsSync6, statSync as statSync2 } from "node:fs";
import { join as join6 } from "node:path";
function openRun(id) {
  if (!parseRunId(id)) usageError(`not a run id: ${id}. Run ids look like 42-1; \`reviewkit status <pr>\` lists them`);
  const root = repoRoot();
  const db = openDb(dbPath(root));
  const run2 = getRun(db, id);
  if (!run2) {
    console.error(`reviewkit: no run ${id} in this repository. \`reviewkit status ${parseRunId(id).pr}\` lists that PR's runs`);
    process.exit(1);
  }
  return { db, run: run2, root };
}
function refuse(why) {
  console.error(`reviewkit stage refused: ${why}`);
  process.exit(1);
}
function main4({ positionals, values }) {
  const [action, id, ...names] = positionals;
  const reason = typeof values.reason === "string" ? values.reason.trim() : void 0;
  const usage = "usage: reviewkit stage begin|done|fail <run> <stage>, or reviewkit stage skip <run> <stage>\u2026 --reason <why>";
  if (!ACTIONS.includes(action) || !id || !names.length) usageError(usage);
  if (action !== "skip" && names.length !== 1) usageError(usage);
  if (action === "skip" && !reason) usageError(`reviewkit stage skip needs --reason: the report's "Skipped:" line gives it`);
  const bad = names.find((n) => !isStage(n));
  if (bad !== void 0) usageError(`not a stage: ${bad}. The stages: plan, explain, audit, execute, nearby, report, handoff, finish`);
  const stages = names;
  const { db, run: run2, root } = openRun(id);
  const ws = join6(run2.root, run2.workspace);
  if (action === "done") {
    const file = OUTPUT[stages[0]];
    if (file && (!existsSync6(join6(ws, file)) || statSync2(join6(ws, file)).size === 0)) {
      refuse(`${stages[0]} has no ${file} in ${workspaceFrom(run2, root)}. Write it, then mark the stage done`);
    }
  }
  let after = run2;
  for (const stage of stages) {
    try {
      after = stageStep(db, id, action, stage, reason);
    } catch (error) {
      if (error instanceof Refused) refuse(error.message);
      throw error;
    }
  }
  if (action === "done" && OUTPUT[stages[0]]) recordArtifacts(db, run2, [OUTPUT[stages[0]]]);
  if (action === "done" && stages[0] === "finish") recordArtifacts(db, run2, Object.values(OUTPUT));
  const next2 = nextStages(after.state, stagesOf(db, id));
  const then = after.state === "finished" ? "run finished" : next2.done ? "every stage settled" : `next: ${next2.ready.join(", ") || "wait for " + next2.running.join(", ")}`;
  const what = action === "begin" ? `${stages[0]} stage` : `${stages.join(", ")} ${AFTER_WORD[action]}`;
  console.log(`PR #${run2.pr}: ${what} (run ${id}; ${then})`);
}
function next({ positionals, values }) {
  if (positionals.length !== 1) usageError("usage: reviewkit next <run> [--json]");
  const { db, run: run2 } = openRun(positionals[0]);
  const result = nextStages(run2.state, stagesOf(db, run2.id));
  if (values.json) {
    console.log(JSON.stringify({ run: run2.id, state: run2.state, ...result }, null, 2));
    return;
  }
  if (run2.state !== "active") console.log(`run ${run2.id} is ${run2.state}`);
  else if (result.done) console.log("done");
  else if (!result.ready.length) console.log(`wait for ${result.running.join(", ")}`);
  else console.log(`${result.ready.join(", ")}${result.running.length ? ` (running: ${result.running.join(", ")})` : ""}`);
}
function status({ positionals, values }) {
  const target = positionals[0];
  if (positionals.length !== 1 || !(/^[1-9]\d*$/.test(target) || parseRunId(target))) usageError("usage: reviewkit status <pr|run> [--json]");
  const root = repoRoot();
  const db = openDb(dbPath(root));
  const pr = parseRunId(target)?.pr ?? Number(target);
  const all = runsOf(db, pr);
  const runs = parseRunId(target) ? all.filter((r) => r.id === target) : all;
  const rows = runs.map((run2) => {
    const stages = stagesOf(db, run2.id);
    const newest = all[0].id === run2.id;
    return {
      run: run2.id,
      state: run2.state === "active" && !newest ? "stale" : run2.state,
      head: run2.head,
      base: run2.base,
      level: run2.level,
      incremental: run2.incremental,
      previous: run2.previous,
      workspace: workspaceFrom(run2, root),
      createdAt: run2.createdAt,
      next: nextStages(run2.state, stages),
      stages: stages.map(({ stage, state, reason }) => ({ stage, state, ...reason ? { reason } : {} }))
    };
  });
  if (values.json) {
    console.log(JSON.stringify({ pr, runs: rows }, null, 2));
    return;
  }
  if (!rows.length) {
    console.log(`no review runs of PR #${pr} here`);
    return;
  }
  for (const r of rows) {
    const next2 = r.state === "active" ? ` \xB7 next: ${r.next.done ? "done" : r.next.ready.join(", ") || `wait for ${r.next.running.join(", ")}`}` : "";
    console.log(`run ${r.run}  ${r.state}  ${r.level}${r.incremental ? `, since run ${r.previous}` : ""}  head ${r.head.slice(0, 12)}  ${r.workspace}${next2}`);
    console.log(`  ${r.stages.map((s) => `${s.stage} ${s.state}${s.reason ? ` (${s.reason})` : ""}`).join(" \xB7 ")}`);
  }
}
var ACTIONS, repoRoot, AFTER_WORD;
var init_stage = __esm({
  "scripts/review/stage.ts"() {
    "use strict";
    init_args();
    init_runs();
    init_state();
    ACTIONS = ["begin", "done", "fail", "skip"];
    repoRoot = () => execFileSync6("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
    AFTER_WORD = { begin: "begun", done: "done", fail: "failed", skip: "skipped" };
  }
});

// scripts/review/findings.ts
var findings_exports = {};
__export(findings_exports, {
  addFinding: () => addFinding,
  findingsOf: () => findingsOf,
  main: () => main5
});
import { randomUUID } from "node:crypto";
import { readFileSync as readFileSync6 } from "node:fs";
import { toUSVString } from "node:util";
function parseFinding(input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("expected one finding object");
  }
  const { category, risk, path, startLine, endLine, quote, rule, evidence, ...extra2 } = input;
  if (Object.keys(extra2).length) throw new Error(`unknown finding field: ${Object.keys(extra2)[0]}`);
  if (!CATEGORIES.includes(category)) throw new Error(`category must be one of ${CATEGORIES.join(", ")}`);
  if (!RISKS.includes(risk)) throw new Error("risk must be H, M or L");
  if (typeof path !== "string" || path.includes("\0") || path.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("path must be a repository-relative file path");
  }
  if (typeof startLine !== "number" || typeof endLine !== "number" || !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) || startLine < 1 || endLine < startLine) {
    throw new Error("line range must be positive integers with startLine <= endLine");
  }
  if (typeof quote !== "string" || !quote.trim() || typeof rule !== "string" || !rule.trim() || typeof evidence !== "string" || !evidence.trim()) {
    throw new Error("quote, rule and evidence must be non-empty strings");
  }
  for (const [field, text] of Object.entries({ path, quote, rule, evidence })) {
    if (text !== toUSVString(text)) throw new Error(`${field} must contain well-formed Unicode`);
  }
  return { category, risk, path, startLine, endLine, quote, rule, evidence };
}
function findingsOf(db, run2) {
  return db.prepare(
    `SELECT finding_id AS findingId, category, risk, path, start_line AS startLine, end_line AS endLine, quote, rule, evidence
     FROM findings WHERE run = ? ORDER BY rowid`
  ).all(run2);
}
function addFinding(db, id, input) {
  return transaction(db, () => {
    const run2 = getRun(db, id);
    if (!run2 || run2.state !== "active") throw new Refused(`run ${id} is ${run2?.state ?? "missing"}; findings require an active run`);
    const current = findingsOf(db, id);
    const retry = current.find(
      (f) => sameCode(f, input) && sameRange(f, input) && f.category === input.category && f.risk === input.risk && f.evidence === input.evidence
    );
    if (retry) return retry;
    const baseline = run2.incremental && run2.previous ? getRun(db, run2.previous) : void 0;
    const candidates = baseline?.state === "finished" && baseline.pr === run2.pr && baseline.seq < run2.seq ? findingsOf(db, baseline.id).filter((f) => sameCode(f, input)) : [];
    const exact = candidates.filter((f) => sameRange(f, input));
    const match = exact.length === 1 ? exact[0] : candidates.length === 1 ? candidates[0] : void 0;
    const findingId = match && !current.some((f) => f.findingId === match.findingId) ? match.findingId : randomUUID();
    db.prepare(
      "INSERT INTO findings (run, finding_id, category, risk, path, start_line, end_line, quote, rule, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
    ).run(id, findingId, input.category, input.risk, input.path, input.startLine, input.endLine, input.quote, input.rule, input.evidence);
    return { findingId, ...input };
  });
}
function main5({ positionals, values }) {
  const [action, id] = positionals;
  if (action !== "add" || positionals.length !== 2 || !values.json) {
    usageError("usage: reviewkit finding add <run> --json (one finding on stdin)");
  }
  let input;
  try {
    input = parseFinding(JSON.parse(readFileSync6(0, "utf8")));
  } catch (error) {
    usageError(`reviewkit finding: ${error.message}`);
  }
  const { db } = openRun(id);
  try {
    console.log(JSON.stringify(addFinding(db, id, input)));
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    console.error(`reviewkit finding refused: ${error.message}`);
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
var CATEGORIES, RISKS, sameCode, sameRange;
var init_findings = __esm({
  "scripts/review/findings.ts"() {
    "use strict";
    init_args();
    init_stage();
    init_state();
    CATEGORIES = ["Blocker", "Should fix", "Test improvement", "Follow-up"];
    RISKS = ["H", "M", "L"];
    sameCode = (a, b) => a.path === b.path && a.rule === b.rule && a.quote === b.quote;
    sameRange = (a, b) => a.startLine === b.startLine && a.endLine === b.endLine;
  }
});

// scripts/review/revert-check.ts
var revert_check_exports = {};
__export(revert_check_exports, {
  main: () => main6
});
import { execFileSync as execFileSync7, spawnSync as spawnSync3 } from "node:child_process";
import { existsSync as existsSync7, mkdirSync as mkdirSync4, readFileSync as readFileSync7, rmSync as rmSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join7 } from "node:path";
function main6({ positionals, values }) {
  const flag2 = (name) => {
    const v = values[name];
    return typeof v === "string" ? v : void 0;
  };
  const keep = values.keep === true;
  const databaseUrl = flag2("database-url");
  const useDb = Boolean(databaseUrl);
  const git2 = (args, cwd) => execFileSync7("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim();
  const root = git2(["rev-parse", "--show-toplevel"]);
  const cfg = loadConfig(root);
  let base;
  let head;
  let outDir;
  const id = positionals[0];
  if (positionals.length > 1 || id !== void 0 && !parseRunId(id)) {
    console.error("usage: reviewkit revert-check <run> | --base <rev> --head <rev>");
    process.exit(2);
  }
  if (id) {
    const { run: run2 } = openRun(id);
    outDir = join7(run2.root, run2.workspace);
    const metaPath = join7(outDir, "meta.json");
    if (!existsSync7(metaPath)) {
      console.error(`no ${metaPath}: run ${id} never built its workspace. Start a new run with reviewkit run start ${run2.pr}`);
      process.exit(2);
    }
    ;
    ({ base, head } = JSON.parse(readFileSync7(metaPath, "utf8")));
  } else {
    const h = flag2("head") ?? "HEAD";
    head = git2(["rev-parse", h]);
    base = git2(["merge-base", flag2("base") ?? defaultBaseRef(), head]);
    outDir = join7(root, ".review", `local-${head.slice(0, 10)}`);
  }
  mkdirSync4(outDir, { recursive: true });
  const changed = git2(["diff", "--no-renames", "--name-only", base, head]).split("\n").filter(Boolean);
  const sourcePaths = changed.filter((p) => classifyPath(p, cfg) === "source");
  const headFiles = new Set(git2(["ls-tree", "-r", "--name-only", head]).split("\n"));
  const vitestInRepo = usesVitest();
  const isTestFile = (p) => classifyPath(p, cfg) === "test" && existsAt(head, p);
  const testFiles = changed.filter((p) => isTestFile(p) && isVitestFile(p) && runnerFor(p) === "vitest");
  const otherTests = changed.filter(
    (p) => isTestFile(p) && !testFiles.includes(p) && /(^|\/)(test_[^/]+\.py|[^/]+_test\.\w+|[^/]+_spec\.rb|[^/]+\.(test|spec)\.\w+)$/.test(p) && !/(^|\/)e2e\//.test(p)
  );
  const runnable = testFiles;
  const e2eTests = changed.filter((p) => /(^|\/)e2e\//.test(p) && /\.(test|spec)\./.test(p) && existsAt(head, p));
  const schemaChanged = changed.some((p) => /schema|migrations?\//i.test(p) && classifyPath(p, cfg) !== "test");
  function existsAt(rev, path) {
    return spawnSync3("git", ["cat-file", "-e", `${rev}:${path}`], { cwd: root, stdio: "ignore" }).status === 0;
  }
  function defaultBaseRef() {
    const r = spawnSync3("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: root, encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^refs\/remotes\//, "");
    for (const b of ["origin/main", "origin/master"]) {
      if (spawnSync3("git", ["rev-parse", "--verify", "--quiet", b], { cwd: root, stdio: "ignore" }).status === 0) return b;
    }
    throw new Error("cannot tell the default branch: pass --base <rev>");
  }
  function usesVitest() {
    if ([...headFiles].some((f) => /(^|\/)vitest(\.[\w-]+)?\.config\.[cm]?[jt]s$/.test(f) || /(^|\/)vitest\.workspace\.[cm]?[jt]s$/.test(f))) return true;
    return [...headFiles].filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes("node_modules/")).some((f) => /"vitest"\s*:/.test(git2(["show", `${head}:${f}`])));
  }
  function runnerFor(path) {
    const parts = path.split("/").slice(0, -1);
    for (let i = parts.length; i >= 0; i--) {
      const dir = parts.slice(0, i).join("/");
      const inDir = (re) => [...headFiles].some((f) => f.startsWith(dir ? `${dir}/` : "") && !f.slice(dir ? dir.length + 1 : 0).includes("/") && re.test(f));
      if (inDir(/(^|\/)(vitest|vite)(\.[\w-]+)?\.config\.[cm]?[jt]s$/)) return "vitest";
      if (inDir(/(^|\/)jest\.config\.[cm]?[jt]s(on)?$/)) return "other";
    }
    return vitestInRepo ? "vitest" : "other";
  }
  function installCommand() {
    if (existsAt(head, "pnpm-lock.yaml")) return ["pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]];
    if (existsAt(head, "bun.lockb") || existsAt(head, "bun.lock")) return ["bun", ["install", "--frozen-lockfile"]];
    if (existsAt(head, "yarn.lock")) return ["yarn", ["install", "--frozen-lockfile"]];
    if (existsAt(head, "package-lock.json")) return ["npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"]];
    return ["npm", ["install", "--no-audit", "--no-fund"]];
  }
  const [installCmd, installArgs] = installCommand();
  const execVitest = installCmd === "npm" ? ["npx", ["--no-install", "vitest"]] : installCmd === "bun" ? ["bunx", ["vitest"]] : [installCmd, ["exec", "vitest"]];
  if (sourcePaths.length === 0 || runnable.length === 0) {
    const why = sourcePaths.length === 0 ? "the PR changes no source files" : testFiles.length === 0 && otherTests.length ? `its changed tests aren't vitest (${otherTests.slice(0, 3).join(", ")}${otherTests.length > 3 ? ", \u2026" : ""})${vitestInRepo ? "" : " and the repo does not use vitest"}; the revert check only runs vitest` : "the PR changes no vitest files the review can run";
    const report2 = { base, head, applicable: false, reason: why, e2eTests, otherTests, cases: [] };
    writeFileSync2(join7(outDir, "revert-check.json"), JSON.stringify(report2, null, 2) + "\n");
    writeFileSync2(join7(outDir, "revert-check.md"), `# Revert check

Not applicable: ${why}.
` + notRunSection());
    console.log(`revert check not applicable: ${why}`);
    process.exit(0);
  }
  function addedLines(path) {
    if (!existsAt(base, path)) return "all";
    const lines = /* @__PURE__ */ new Set();
    const diff = git2(["diff", "-U0", "--no-renames", base, head, "--", path]);
    for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = Number(m[1]);
      const count2 = m[2] === void 0 ? 1 : Number(m[2]);
      for (let l = start; l < start + count2; l++) lines.add(l);
    }
    return lines;
  }
  const wt = join7(tmpdir2(), `${REVERT_WORKTREE_PREFIX}${head.slice(0, 10)}`);
  if (existsSync7(wt)) {
    spawnSync3("git", ["worktree", "remove", "--force", wt], { cwd: root });
    rmSync2(wt, { recursive: true, force: true });
  }
  const env = { ...process.env };
  delete env.DATABASE_URL;
  if (databaseUrl) {
    assertSafeDatabaseUrl(databaseUrl);
    env.DATABASE_URL = databaseUrl;
  }
  function assertSafeDatabaseUrl(url) {
    const host = new URL(url).hostname;
    if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
      throw new Error(`refusing --database-url on host ${host}: use a local throwaway database`);
    }
    const envFile = join7(root, ".env");
    if (existsSync7(envFile)) {
      const dev = /^DATABASE_URL\s*=\s*["']?([^"'\n]+)/m.exec(readFileSync7(envFile, "utf8"))?.[1];
      if (dev && dev.trim() === url.trim()) {
        throw new Error("refusing --database-url: it is the DATABASE_URL from your .env (dev/staging copy)");
      }
    }
  }
  const interrupt = () => {
    if (!keep) spawnSync3("git", ["worktree", "remove", "--force", wt], { cwd: root });
    process.exit(130);
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  function step(label, cmd, args) {
    console.log(`\u2192 ${label}`);
    const r = spawnSync3(cmd, args, { cwd: wt, env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`${label} failed:
${(r.stderr || r.stdout).slice(-4e3)}`);
  }
  function runVitest(label) {
    const results = [];
    const groups = /* @__PURE__ */ new Map();
    for (const f of runnable) {
      const config = vitestConfigFor(f, (p) => existsSync7(join7(wt, p)), cfg) ?? "";
      groups.set(config, [...groups.get(config) ?? [], f]);
    }
    for (const [config, files] of groups) {
      const slug = (config || "default").replace(/[^\w.-]+/g, "_");
      const dir = config ? join7(wt, config, "..") : wt;
      const wrapper = join7(dir, `.review-wrapper-${slug}.mts`);
      writeFileSync2(
        wrapper,
        config ? `import { mergeConfig } from 'vitest/config'
import base from './${config.split("/").pop()}'
export default mergeConfig(base, { test: { includeTaskLocation: true } })
` : `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { includeTaskLocation: true } })
`
      );
      const out = join7(wt, `.review-${label}-${slug}.json`);
      console.log(`\u2192 vitest (${label}): ${files.length} file(s), ${config || "vitest defaults"}`);
      spawnSync3(execVitest[0], [...execVitest[1], "run", "--config", wrapper, "--reporter=json", `--outputFile=${out}`, ...files.map((f) => join7(wt, f))], {
        cwd: dir,
        env,
        stdio: "ignore",
        maxBuffer: 256 * 1024 * 1024
      });
      if (!existsSync7(out)) throw new Error(`vitest (${label}) produced no report \u2014 try --keep and run it by hand in ${wt}`);
      const json = JSON.parse(readFileSync7(out, "utf8"));
      for (const tr of json.testResults ?? []) {
        const file = String(tr.name).slice(wt.length + 1);
        const cases = (tr.assertionResults ?? []).map((a) => ({
          file,
          name: a.fullName ?? a.title,
          title: a.title,
          status: a.status,
          line: a.location?.line,
          failure: a.failureMessages?.join("\n").slice(0, 600)
        }));
        results.push({ file, cases, loadError: cases.length === 0 && tr.status === "failed" ? String(tr.message).slice(0, 600) : void 0 });
      }
      for (const f of files) {
        if (!results.some((r) => r.file === f)) {
          results.push({ file: f, cases: [], loadError: `not collected: ${config || "the default vitest config"} does not include this file (set revert.vitestConfigs in .reviewkit/config.json)` });
        }
      }
    }
    return results;
  }
  const isCrash = (msg = "") => /is not a function|is not a constructor|Cannot find module|Failed to (load|resolve)|is not defined|does not provide an export|Cannot read propert(y|ies) of (undefined|null)|No ".+" export is defined/i.test(
    msg.split("\n")[0]
  );
  let headRun = [];
  let revertedRun = [];
  try {
    console.log(`worktree: ${wt}`);
    git2(["worktree", "add", "--detach", wt, head], root);
    step(`${installCmd} install`, installCmd, installArgs);
    headRun = runVitest("head");
    for (const p of sourcePaths) {
      if (existsAt(base, p)) git2(["checkout", base, "--", p], wt);
      else rmSync2(join7(wt, p), { force: true });
    }
    revertedRun = runVitest("reverted");
  } finally {
    if (!keep) {
      spawnSync3("git", ["worktree", "remove", "--force", wt], { cwd: root });
    }
  }
  const rows = [];
  const headLoadErrors = [];
  for (const hf of headRun) {
    if (hf.loadError) {
      headLoadErrors.push({ file: hf.file, error: hf.loadError });
      continue;
    }
    const added = addedLines(hf.file);
    const baseSource = added === "all" ? "" : git2(["show", `${base}:${hf.file}`]);
    const sorted = [...hf.cases].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    const rf = revertedRun.find((r) => r.file === hf.file);
    sorted.forEach((c, i) => {
      const start = c.line ?? 0;
      const end = (sorted.slice(i + 1).find((n) => (n.line ?? 0) > start)?.line ?? Infinity) - 1;
      const ours = added === "all" || [...added].some((l) => l >= start && l <= end);
      if (!ours) return;
      const push = (verdict, evidence) => rows.push({ file: c.file, name: c.name, isNew: added === "all" || !baseSource.includes(c.title), verdict, evidence });
      if (c.status === "failed") return push("broken-at-head", c.failure);
      if (c.status !== "passed") return push("not-run");
      if (rf?.loadError) return push("crashed", rf.loadError);
      const r = rf?.cases.find((x) => x.name === c.name);
      if (!r) return push("crashed", "case missing from reverted run");
      if (r.status === "passed") return push("still-passes");
      if (r.status !== "failed") return push("not-run");
      push(isCrash(r.failure) ? "crashed" : "detects-change", r.failure);
    });
  }
  const count = (v) => rows.filter((r) => r.verdict === v).length;
  const pick = (v, isNew) => rows.filter((r) => r.verdict === v && (isNew === void 0 || r.isNew === isNew));
  const report = {
    base,
    head,
    applicable: true,
    revertedSource: sourcePaths,
    dbGatedTestsRan: useDb,
    schemaChanged,
    summary: {
      "detects-change": count("detects-change"),
      crashed: count("crashed"),
      "still-passes (new case)": pick("still-passes", true).length,
      "still-passes (edited case)": pick("still-passes", false).length,
      "broken-at-head": count("broken-at-head"),
      "not-run": count("not-run")
    },
    headLoadErrors,
    e2eTests,
    cases: rows
  };
  writeFileSync2(join7(outDir, "revert-check.json"), JSON.stringify(report, null, 2) + "\n");
  function notRunSection() {
    return (e2eTests.length ? `
## Not revert-checked: e2e (needs a running app; never run here)
${e2eTests.map((p) => `- \`${p}\``).join("\n")}
` : "") + (otherTests.length ? `
## Not revert-checked: not vitest (the revert check runs only vitest)
${otherTests.map((p) => `- \`${p}\``).join("\n")}
` : "");
  }
  const list = (v, isNew) => pick(v, isNew).map((r) => `- \`${r.file}\` \u203A ${r.name}${r.evidence ? `
  > ${r.evidence.split("\n")[0].slice(0, 200)}` : ""}`).join("\n") || "_none_";
  writeFileSync2(
    join7(outDir, "revert-check.md"),
    [
      `# Revert check \u2014 ${head.slice(0, 10)} vs ${base.slice(0, 10)}`,
      `Reverted ${sourcePaths.length} source file(s); ran ${runnable.length} test file(s). DB tests ${databaseUrl ? "ran on --database-url" : "did NOT run (no --database-url)"}.` + (schemaChanged && databaseUrl ? " **Schema changed: DB results are inconclusive (one database for both sides).**" : ""),
      `
| verdict | cases |
|---|---|
${Object.entries(report.summary).map(([k, n]) => `| ${k} | ${n} |`).join("\n")}`,
      `
## still-passes, NEW cases \u2014 not testing the change, unless a deliberate negative control
${list("still-passes", true)}`,
      `
## crashed \u2014 fail only because the code is missing (weak evidence)
${list("crashed")}`,
      `
## detects-change
${list("detects-change")}`,
      `
## not-run
${list("not-run")}`,
      `
## broken-at-head (excluded)
${list("broken-at-head")}`,
      `
## still-passes, EDITED pre-existing cases (expected \u2014 regression guards)
${list("still-passes", false)}`,
      headLoadErrors.length ? `
## Files that failed to load at head
${headLoadErrors.map((e) => `- \`${e.file}\`: ${e.error.split("\n")[0]}`).join("\n")}` : "",
      notRunSection()
    ].join("\n") + "\n"
  );
  console.log(`
${Object.entries(report.summary).map(([k, n]) => `${k}: ${n}`).join("  ")}
\u2192 ${join7(outDir, "revert-check.md")}`);
}
var init_revert_check = __esm({
  "scripts/review/revert-check.ts"() {
    "use strict";
    init_cleanup();
    init_config();
    init_runs();
    init_stage();
    init_paths();
  }
});

// scripts/review/check-report.ts
var check_report_exports = {};
__export(check_report_exports, {
  REMOVED_VERDICTS: () => REMOVED_VERDICTS,
  main: () => main7,
  removedBehaviourVerdicts: () => removedBehaviourVerdicts,
  reportProblems: () => reportProblems
});
import { existsSync as existsSync8, readFileSync as readFileSync8 } from "node:fs";
import { join as join8 } from "node:path";
function hasGithubLocations(cell) {
  const linkPattern = /\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g;
  const links = [...cell.matchAll(linkPattern)];
  const remainder = cell.replace(linkPattern, "").replace(/<br\s*\/?\s*>/gi, "").replace(/[\s,;]/g, "");
  if (!links.length || remainder) return false;
  return links.every(([, label, href]) => {
    const location = /^(.+):([1-9]\d*)(?:-([1-9]\d*))?$/.exec(label);
    const target = /^https:\/\/github\.com\/[^/]+\/[^/]+\/blob\/[a-f0-9]{40}\/(.+)#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(href);
    if (!location || !target) return false;
    try {
      return location[1] === decodeURIComponent(target[1]) && location[2] === target[2] && location[3] === target[3] && (!location[3] || Number(location[3]) >= Number(location[2]));
    } catch {
      return false;
    }
  });
}
function removedBehaviourVerdicts(explain) {
  const m = /^## Removed behaviour\s*$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(explain);
  if (!m) return [];
  return m[1].split("\n").filter((l) => /^\|/.test(l)).slice(2).map((row) => {
    const cells = row.split("|").slice(1, -1).map((c) => c.trim());
    const cell = cells[cells.length - 1] ?? "";
    const verdict = REMOVED_VERDICTS.find((v) => cell.toLowerCase().startsWith(v.toLowerCase()));
    return { verdict: verdict ?? cell, known: Boolean(verdict) };
  });
}
function reportProblems(report, draftExists = () => true, opts = {}) {
  const problems = [];
  if (opts.explain !== void 0) {
    const rows = removedBehaviourVerdicts(opts.explain);
    const unknown = rows.filter((r) => !r.known);
    if (unknown.length) {
      problems.push(
        `explain.md "Removed behaviour" has verdicts outside ${REMOVED_VERDICTS.join(" / ")}: ${unknown.map((r) => `"${r.verdict.slice(0, 40)}"`).join(", ")}. Fix explain.md first`
      );
    }
    const gaps = rows.filter((r) => isGap(r.verdict)).length;
    const header = /Removed behaviour: (\d+) not fully replaced/.exec(report);
    if (rows.length && !header) {
      problems.push(`the header must say "Removed behaviour: ${gaps} not fully replaced" (from explain.md)`);
    } else if (header && Number(header[1]) !== gaps) {
      problems.push(`the header says ${header[1]} removed behaviour(s) not fully replaced, explain.md has ${gaps}`);
    }
    const counts = /^\*\*(\d+) blockers? · (\d+) should fix/m.exec(report);
    if (gaps && counts && Number(counts[1]) + Number(counts[2]) === 0) {
      problems.push(
        `explain.md found ${gaps} removed behaviour(s) not fully replaced, but the report has no Blocker or Should fix. A gap the code shows is a finding, never only a "Check manually" item`
      );
    }
  }
  if (opts.final && /^\*\*Hand-off:\*\* pending/m.test(report)) {
    problems.push(`the hand-off is still pending: merge the reviewer's checklist results ("## Checked by hand") and remove the "Hand-off: pending" line`);
  }
  if (!/^\*\*\d+ blockers? · \d+ should fix · \d+ test improvements? · \d+ follow-ups?\*\*/m.test(report)) {
    problems.push('missing the verdict line ("**n blockers \xB7 n should fix \xB7 n test improvements \xB7 n follow-ups**: \u2026")');
  }
  const section = (heading) => {
    const m = new RegExp(`^## ${heading}\\s*$([\\s\\S]*?)(?=^## |^---|$(?![\\s\\S]))`, "m").exec(report);
    return m ? m[1].trim() : void 0;
  };
  const what = section("What this PR does");
  if (what === void 0) problems.push('missing "## What this PR does"');
  else if (!/^- \S/m.test(what)) problems.push('"## What this PR does" has no bullets');
  const how = section("How it's built");
  if (how === void 0) problems.push(`missing "## How it's built"`);
  else {
    const rows = how.split("\n").filter((line) => /^\|/.test(line)).slice(2);
    if (!rows.length) problems.push(`"## How it's built" has no table rows`);
    rows.forEach((row, i) => {
      if (!hasGithubLocations(row.split("|")[2]?.trim() ?? "")) {
        problems.push(`"## How it's built" row ${i + 1}: every Where location must be a GitHub commit permalink labelled with the matching full path:line`);
      }
    });
  }
  for (const [heading, reason] of [["Blockers", "Why this is a blocker"], ["Should fix", "Why ask before approving"]]) {
    const findings = section(heading);
    if (!findings) continue;
    const entries = findings.match(/^(?:\d+\. |- )\S[\s\S]*?(?=^(?:\d+\. |- )|$(?![\s\S]))/gm) ?? [];
    if (!entries.length) problems.push(`"## ${heading}" has no finding list`);
    entries.forEach((entry, i) => {
      for (const field of ["What happens", "Evidence", reason, "Fix"]) {
        if (!new RegExp(`\\*\\*${field}:\\*\\*[ \\t]+(?!\\*\\*)\\S`).test(entry)) {
          problems.push(`"## ${heading}" finding ${i + 1}: missing or empty "${field}:". Each finding must stand alone as a PR comment`);
        }
      }
    });
  }
  if (/<[a-z0-9][^<>\n]*>/i.test(report.replace(/`[^`]*`/g, "").replace(/<br\s*\/?\s*>/gi, ""))) {
    problems.push("still contains template placeholders like <finding>");
  }
  const deleted = [...new Set(report.match(DELETED_FILES) ?? [])];
  if (deleted.length) {
    problems.push(`points at files the trim deletes: ${deleted.join(", ")}. Put what matters in the report itself`);
  }
  const planId = PLAN_ID.exec(report.replace(/`[^`]*`/g, ""));
  if (planId) problems.push(`uses plan case IDs like "${planId[0]}", which mean nothing once plan.md is gone. Describe the case`);
  for (const m of report.matchAll(/issues\/([\w.-]+\.md)/g)) {
    if (!draftExists(m[1])) problems.push(`names issues/${m[1]}, which doesn't exist. Use the filed issue's URL`);
  }
  return problems;
}
function main7({ positionals, values }) {
  if (positionals.length !== 1) {
    console.error("usage: reviewkit check-report <run> [--final|--trivial]");
    process.exit(2);
  }
  const { run: run2 } = openRun(positionals[0]);
  const ws = join8(run2.root, run2.workspace);
  const file = join8(ws, "report.md");
  if (!existsSync8(file)) {
    console.error(`no report at ${file}`);
    process.exit(2);
  }
  const final = values.final === true;
  const explainFile = join8(ws, "explain.md");
  const problems = values.trivial ? readFileSync8(file, "utf8").trim() ? [] : ["report.md is empty"] : reportProblems(readFileSync8(file, "utf8"), (name) => existsSync8(join8(ws, "issues", name)), {
    final,
    // explain.md is deleted by the trim; once it's gone, the check has already run.
    explain: existsSync8(explainFile) ? readFileSync8(explainFile, "utf8") : void 0
  });
  if (problems.length) {
    console.error(`report.md is incomplete:
${problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
  console.log("report.md ok");
}
var DELETED_FILES, PLAN_ID, REMOVED_VERDICTS, isGap;
var init_check_report = __esm({
  "scripts/review/check-report.ts"() {
    "use strict";
    init_stage();
    DELETED_FILES = /\b(?:plan|explain|nearby|audit|execute|checklist|signals|callers|intent|files)\.md\b|\brevert-check\.(?:md|json)\b|\b(?:source|tests)\.diff\b|\bmeta\.json\b/g;
    PLAN_ID = /(?<![\w/.-])P\d{1,2}(?![\w])/;
    REMOVED_VERDICTS = ["Replaced", "Fewer situations", "Dropped on purpose", "Dropped, not explained", "Mechanical"];
    isGap = (v) => v === "Fewer situations" || v === "Dropped, not explained";
  }
});

// scripts/review/purge.ts
var purge_exports = {};
__export(purge_exports, {
  main: () => main8
});
import { execFileSync as execFileSync8, spawnSync as spawnSync4 } from "node:child_process";
import { existsSync as existsSync9, readdirSync as readdirSync2, readFileSync as readFileSync9, rmSync as rmSync3 } from "node:fs";
import { tmpdir as tmpdir3 } from "node:os";
import { join as join9 } from "node:path";
function main8({ values }) {
  const dryRun = values["dry-run"] === true;
  const git2 = (args, cwd) => execFileSync8("git", args, { cwd, encoding: "utf8" }).trim();
  const root = git2(["rev-parse", "--show-toplevel"]);
  const isOurs = (name) => name.startsWith(REVERT_WORKTREE_PREFIX) || name.startsWith(APP_WORKTREE_PREFIX);
  const worktrees = git2(["worktree", "list", "--porcelain"], root).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
  const tempWorktrees = worktrees.filter((p) => isOurs(p.slice(p.lastIndexOf("/") + 1)));
  const tempEntries = existsSync9(tmpdir3()) ? readdirSync2(tmpdir3()).filter(isOurs).map((n) => join9(tmpdir3(), n)) : [];
  const workspaces = worktrees.map((wt) => join9(wt, ".review")).filter(existsSync9);
  const folders = workspaces.flatMap(
    (ws) => readdirSync2(ws).flatMap((d) => {
      const runs = join9(ws, d, "runs");
      return [d, ...existsSync9(runs) ? readdirSync2(runs).map((r) => join9(d, "runs", r)) : []].map((f) => ({ ws, f }));
    })
  );
  const appPids = folders.map(({ ws, f }) => join9(ws, f, "app.pids")).filter(existsSync9);
  const db = dbPath(root);
  const dbFiles = [db, `${db}-wal`, `${db}-shm`].filter(existsSync9);
  const refs = git2(["for-each-ref", "--format=%(refname)", "refs/review/"], root).split("\n").filter(Boolean);
  const unfiled = folders.filter(({ ws, f }) => existsSync9(join9(ws, f, "issues"))).flatMap(({ ws, f }) => {
    const dir = join9(ws, f, "issues");
    const drafts = Object.fromEntries(readdirSync2(dir).filter((n) => n.endsWith(".md")).map((n) => [n, readFileSync9(join9(dir, n), "utf8")]));
    return unfiledDrafts(drafts).map((n) => `${f}/issues/${n}`);
  });
  const plan = [
    ["local app processes", appPids],
    ["temp worktrees", [.../* @__PURE__ */ new Set([...tempWorktrees, ...tempEntries])]],
    ["review workspaces", workspaces.map((ws) => `${ws} (${readdirSync2(ws).join(", ") || "empty"})`)],
    ["review refs", refs],
    ["the state database (every recorded run)", dbFiles]
  ];
  const total = plan.reduce((n, [, items]) => n + items.length, 0);
  if (!total) {
    console.log("nothing to purge");
    process.exit(0);
  }
  for (const [what, items] of plan) {
    if (items.length) console.log(`${dryRun ? "would remove" : "removing"} ${what}:
${items.map((i) => `  - ${i}`).join("\n")}`);
  }
  if (unfiled.length) console.log(`unfiled issue drafts that go with them:
${unfiled.map((f) => `  - ${f}`).join("\n")}`);
  if (dryRun) process.exit(0);
  const failures = [];
  const attempt = (what, fn) => {
    try {
      fn();
    } catch (e) {
      failures.push(`${what}: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
    }
  };
  for (const p of appPids) attempt(p, () => stopPids(p, () => {
  }));
  for (const wt of tempWorktrees) attempt(`worktree ${wt}`, () => spawnSync4("git", ["worktree", "remove", "--force", wt], { cwd: root, stdio: "ignore" }));
  attempt("git worktree prune", () => git2(["worktree", "prune"], root));
  for (const p of tempEntries) attempt(p, () => rmSync3(p, { recursive: true, force: true }));
  for (const r of refs) attempt(`ref ${r}`, () => git2(["update-ref", "-d", r], root));
  for (const ws of workspaces) attempt(ws, () => rmSync3(ws, { recursive: true, force: true }));
  for (const f of dbFiles) attempt(f, () => rmSync3(f, { force: true }));
  if (failures.length) {
    console.error(`
purge incomplete; these failed (rerun to retry):
${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exit(1);
  }
  console.log("\npurged");
}
var init_purge = __esm({
  "scripts/review/purge.ts"() {
    "use strict";
    init_state();
    init_cleanup();
  }
});

// scripts/review/check-config.ts
var check_config_exports = {};
__export(check_config_exports, {
  inspect: () => inspect,
  main: () => main9,
  validateShape: () => validateShape
});
import { execFileSync as execFileSync9 } from "node:child_process";
import { existsSync as existsSync10, readFileSync as readFileSync10 } from "node:fs";
import { join as join10 } from "node:path";
function validateShape(raw) {
  const errors = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["the config must be a JSON object"];
  const c = raw;
  const regex = (where, value2) => {
    if (typeof value2 !== "string") return errors.push(`${where} must be a string (a regex)`);
    try {
      new RegExp(value2);
    } catch (e) {
      errors.push(`${where} is not a valid regex: ${e.message}`);
    }
  };
  const known = /* @__PURE__ */ new Set(["$schema", "paths", "neverTrivial", "trivialCheckbox", "signals", "mobileRoot", "revert"]);
  for (const k of Object.keys(c)) if (!known.has(k)) errors.push(`unknown field "${k}"`);
  if (c.paths !== void 0) {
    if (typeof c.paths !== "object" || c.paths === null) errors.push("paths must be an object");
    else
      for (const [k, v] of Object.entries(c.paths)) {
        if (!["test", "generated", "docs", "config"].includes(k)) errors.push(`paths.${k}: unknown kind (test, generated, docs, config)`);
        else if (!isStringArray(v)) errors.push(`paths.${k} must be an array of regex strings`);
        else v.forEach((r, i) => regex(`paths.${k}[${i}]`, r));
      }
  }
  if (c.neverTrivial !== void 0) {
    if (!isStringArray(c.neverTrivial)) errors.push("neverTrivial must be an array of regex strings");
    else c.neverTrivial.forEach((r, i) => regex(`neverTrivial[${i}]`, r));
  }
  if (c.trivialCheckbox !== void 0 && c.trivialCheckbox !== "") regex("trivialCheckbox", c.trivialCheckbox);
  if (c.signals !== void 0) {
    if (!Array.isArray(c.signals)) errors.push("signals must be an array");
    else
      c.signals.forEach((s, i) => {
        if (typeof s?.title !== "string") errors.push(`signals[${i}].title must be a string`);
        regex(`signals[${i}].files`, s?.files);
        for (const k of ["added", "unlessFiles", "unlessLines"]) if (s?.[k] !== void 0) regex(`signals[${i}].${k}`, s[k]);
        if (s?.note !== void 0 && typeof s.note !== "string") errors.push(`signals[${i}].note must be a string`);
      });
  }
  if (c.mobileRoot !== void 0 && typeof c.mobileRoot !== "string") errors.push("mobileRoot must be a string");
  if (c.revert !== void 0) {
    const r = c.revert;
    if (r.vitestConfigs !== void 0) {
      if (!Array.isArray(r.vitestConfigs)) errors.push("revert.vitestConfigs must be an array");
      else
        r.vitestConfigs.forEach((v, i) => {
          regex(`revert.vitestConfigs[${i}].match`, v?.match);
          if (typeof v?.config !== "string") errors.push(`revert.vitestConfigs[${i}].config must be a string`);
        });
    }
  }
  return errors;
}
function inspect(files, cfg, raw) {
  const kinds = Object.fromEntries(["source", "test", "generated", "docs", "config"].map((k) => [k, { count: 0, samples: [] }]));
  const warnings = [];
  const testLikeSource = [];
  const handWrittenGenerated = [];
  for (const f of files) {
    const kind = classifyPath(f, cfg);
    kinds[kind].count++;
    if (kinds[kind].samples.length < 5) kinds[kind].samples.push(f);
    if (kind === "source" && LOOKS_LIKE_TEST.test(f)) testLikeSource.push(f);
    if (kind === "generated" && !LOOKS_GENERATED_BY_DEFAULT.test(f)) handWrittenGenerated.push(f);
  }
  const list = (xs) => xs.slice(0, 8).join(", ") + (xs.length > 8 ? `, +${xs.length - 8} more` : "");
  if (testLikeSource.length)
    warnings.push(`${testLikeSource.length} file(s) look like tests or test helpers but are classed as source, so the planner reads them and the revert check reverts them: ${list(testLikeSource)}. If they are, add a pattern to paths.test.`);
  if (handWrittenGenerated.length)
    warnings.push(`${handWrittenGenerated.length} file(s) are classed as generated by the config, so no stage sees their diff: ${list(handWrittenGenerated)}. Make sure nobody writes them by hand.`);
  if (raw) {
    for (const k of ["test", "generated", "docs", "config"])
      for (const r of raw.paths?.[k] ?? []) if (!files.some((f) => new RegExp(r).test(f))) warnings.push(`paths.${k} pattern ${JSON.stringify(r)} matches no file in the repository`);
    for (const r of raw.neverTrivial ?? []) if (!files.some((f) => new RegExp(r).test(f))) warnings.push(`neverTrivial pattern ${JSON.stringify(r)} matches no file`);
    for (const s of raw.signals ?? []) if (!files.some((f) => new RegExp(s.files).test(f))) warnings.push(`signal "${s.title}": files ${JSON.stringify(s.files)} matches no file`);
    for (const s of raw.signals ?? [])
      if (s.unlessFiles && !files.some((f) => new RegExp(s.unlessFiles).test(f))) warnings.push(`signal "${s.title}": unlessFiles ${JSON.stringify(s.unlessFiles)} matches no file, so its note always shows`);
    if (raw.mobileRoot && !files.some((f) => f.startsWith(raw.mobileRoot))) warnings.push(`mobileRoot "${raw.mobileRoot}" has no files`);
    for (const v of raw.revert?.vitestConfigs ?? []) if (!files.includes(v.config)) warnings.push(`revert.vitestConfigs: ${v.config} does not exist`);
  }
  return { kinds, warnings };
}
function main9({ positionals, values }) {
  const asJson = values.json === true;
  const root = execFileSync9("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  ensureReviewDirExcluded(root);
  const file = typeof values.config === "string" ? values.config : join10(root, CONFIG_PATH);
  const report = { configFile: existsSync10(file) ? file : null, errors: [], warnings: [], kinds: {} };
  let raw = null;
  if (report.configFile) {
    try {
      raw = JSON.parse(readFileSync10(file, "utf8"));
      report.errors = validateShape(raw);
    } catch (e) {
      report.errors = [`not valid JSON: ${e.message}`];
    }
  }
  if (!report.errors.length) {
    const files = execFileSync9("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\n").filter(Boolean);
    const cfg = raw ? mergeConfig(raw) : DEFAULT_CONFIG;
    Object.assign(report, inspect(files, cfg, raw));
  }
  const notes = typeof values.notes === "string" ? values.notes : join10(root, PROJECT_NOTES_PATH);
  if (existsSync10(notes)) report.errors.push(...riskPathRules(readFileSync10(notes, "utf8")).errors.map((e) => `${notes} ${e}`));
  if (asJson) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.configFile ? `config: ${report.configFile}` : `no ${CONFIG_PATH}: showing what the defaults make of this repository`);
    for (const e of report.errors) console.log(`error: ${e}`);
    if (report.kinds.source) {
      for (const [k, v] of Object.entries(report.kinds)) console.log(`${k.padEnd(9)} ${String(v.count).padStart(6)}  ${v.samples.join(", ")}`);
      for (const w of report.warnings) console.log(`warning: ${w}`);
      if (!report.warnings.length) console.log("no warnings");
    }
  }
  process.exit(report.errors.length ? 1 : 0);
}
var isStringArray, LOOKS_LIKE_TEST, LOOKS_GENERATED_BY_DEFAULT;
var init_check_config = __esm({
  "scripts/review/check-config.ts"() {
    "use strict";
    init_config();
    init_depth();
    init_paths();
    isStringArray = (x) => Array.isArray(x) && x.every((v) => typeof v === "string");
    LOOKS_LIKE_TEST = /(^|\/)(fixtures?|mocks?|__mocks__|testdata|testing|test-utils|test-helpers)(\/|$)|(^|[/._-])(test|spec)s?([._-]|\.\w+$)/i;
    LOOKS_GENERATED_BY_DEFAULT = /(^|\/)(pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock)$|\.snap$|__snapshots__\/|\.(gen|generated)\.[cm]?[jt]sx?$/;
  }
});

// scripts/review/json.ts
import { readFileSync as readFileSync11 } from "node:fs";
function readJson(path) {
  try {
    return JSON.parse(readFileSync11(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return void 0;
    throw error;
  }
}
var init_json = __esm({
  "scripts/review/json.ts"() {
    "use strict";
  }
});

// scripts/review/usage.ts
var usage_exports = {};
__export(usage_exports, {
  STAGES: () => STAGES2,
  claudeLogCwd: () => claudeLogCwd,
  claudeProjectDir: () => claudeProjectDir,
  explainUsage: () => explainUsage,
  findLogs: () => findLogs,
  formatLine: () => formatLine,
  formatTable: () => formatTable,
  formatTokens: () => formatTokens,
  inputOf: () => inputOf,
  main: () => main10,
  parseClaudeLog: () => parseClaudeLog,
  parseCodexLog: () => parseCodexLog,
  stageMarker: () => stageMarker,
  summarize: () => summarize
});
import { execFileSync as execFileSync10 } from "node:child_process";
import { existsSync as existsSync11, readdirSync as readdirSync3, readFileSync as readFileSync12, statSync as statSync3 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join11 } from "node:path";
function parseJsonl(text) {
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
    }
  }
  return out;
}
function claudePrompt(d) {
  if (d.type !== "user" || d.isMeta) return null;
  const c = d.message?.content;
  if (typeof c === "string") return c.startsWith("<system-reminder>") ? null : c;
  if (!Array.isArray(c) || c.some((b) => b?.type === "tool_result")) return null;
  const texts = c.filter((b) => b?.type === "text" && typeof b.text === "string" && !b.text.startsWith("<system-reminder>")).map((b) => b.text);
  return texts.length ? texts.join("\n") : null;
}
function parseClaudeLog(text, id) {
  const streams = /* @__PURE__ */ new Map();
  const usageById = /* @__PURE__ */ new Map();
  const callById = /* @__PURE__ */ new Map();
  const stream = (d) => {
    const key = d.isSidechain && !/\/subagents\//.test(id) ? `${id}#${d.agentId ?? "sidechain"}` : id;
    let s = streams.get(key);
    if (!s) streams.set(key, s = { id: key, tool: "claude", session, events: [] });
    return s;
  };
  const entries = parseJsonl(text);
  const session = String(entries.find((d) => typeof d.sessionId === "string")?.sessionId ?? id.replace(/\/subagents\/[^/]*$/, ".jsonl"));
  for (const d of entries) {
    const ts = typeof d.timestamp === "string" ? d.timestamp : "";
    if (d.type === "user" && Array.isArray(d.message?.content)) {
      for (const b of d.message.content) {
        const call = b?.type === "tool_result" ? callById.get(b.tool_use_id) : void 0;
        if (call) call.result = resultText(b.content);
      }
    }
    const said = claudePrompt(d);
    if (said !== null) {
      stream(d).events.push({ kind: "prompt", ts, text: said });
      continue;
    }
    if (d.type !== "assistant" || !d.message) continue;
    const m = d.message;
    const u = m.usage;
    if (u) {
      const tokens = {
        input: num(u.input_tokens),
        cacheWrite: num(u.cache_creation_input_tokens),
        cacheRead: num(u.cache_read_input_tokens),
        output: num(u.output_tokens)
      };
      const key = m.id ?? d.requestId ?? d.uuid;
      const seen = key ? usageById.get(key) : void 0;
      if (seen) seen.tokens = tokens;
      else {
        const ev = { kind: "usage", ts, model: String(m.model ?? "unknown"), tokens, msg: key };
        if (key) usageById.set(key, ev);
        stream(d).events.push(ev);
      }
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type !== "tool_use") continue;
      const call = { kind: "call", ts, text: JSON.stringify(b.input ?? {}), msg: m.id ?? d.requestId ?? d.uuid };
      if (typeof b.id === "string") callById.set(b.id, call);
      stream(d).events.push(call);
    }
  }
  return [...streams.values()].filter((s) => s.events.length);
}
function parseCodexLog(text, id) {
  const events = [];
  let model = "unknown";
  let last = { input: 0, cached: 0, output: 0 };
  let session = id;
  const callById = /* @__PURE__ */ new Map();
  for (const d of parseJsonl(text)) {
    const ts = typeof d.timestamp === "string" ? d.timestamp : "";
    const p = d.payload ?? {};
    if (d.type === "session_meta" && typeof (p.session_id ?? p.id) === "string") session = p.session_id ?? p.id;
    else if (d.type === "turn_context" && p.model) model = String(p.model);
    else if (d.type === "event_msg" && p.type === "user_message") events.push({ kind: "prompt", ts, text: typeof p.message === "string" ? p.message : "" });
    else if (d.type === "event_msg" && p.type === "token_count" && p.info?.total_token_usage) {
      const t = p.info.total_token_usage;
      const now2 = { input: num(t.input_tokens), cached: num(t.cached_input_tokens), output: num(t.output_tokens) };
      const step = {
        input: Math.max(0, now2.input - last.input),
        cached: Math.max(0, now2.cached - last.cached),
        output: Math.max(0, now2.output - last.output)
      };
      last = now2;
      if (!step.input && !step.output) continue;
      const cacheRead = Math.min(step.cached, step.input);
      events.push({ kind: "usage", ts, model, tokens: { input: step.input - cacheRead, cacheWrite: 0, cacheRead, output: step.output } });
    } else if (d.type === "response_item" && /^(function_call|custom_tool_call|local_shell_call)$/.test(p.type ?? "")) {
      const call = { kind: "call", ts, text: codexCallText(p.arguments ?? p.input ?? p.action ?? {}) };
      if (typeof p.call_id === "string") callById.set(p.call_id, call);
      events.push(call);
    } else if (d.type === "response_item" && /_call_output$/.test(p.type ?? "")) {
      const call = callById.get(p.call_id);
      if (call) call.result = resultText(p.output);
    }
  }
  return { id, tool: "codex", session, events };
}
function resultText(raw) {
  const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((b) => typeof b === "string" ? b : typeof b?.text === "string" ? b.text : "").join("\n") : JSON.stringify(raw ?? "");
  return text.slice(0, 2e3);
}
function codexCallText(raw) {
  let args = raw;
  if (typeof raw === "string") {
    try {
      args = JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  if (Array.isArray(args?.command) && args.command.every((a) => typeof a === "string")) return args.command.join(" ");
  return typeof raw === "string" ? raw : JSON.stringify(raw);
}
function explicitStage(text, pr) {
  return new RegExp(`reviewkit\\s+stage\\s+(?:begin\\s+${pr}-\\d+|${pr})\\s+(plan|explain|audit|execute|nearby|report|handoff|finish)(?=\\s|["']|$)`).exec(text)?.[1];
}
function stageMarker(text, pr) {
  const explicit = explicitStage(text, pr);
  if (explicit) return explicit;
  const skill = text.match(/skills\/review-(plan|explain|nearby|audit|execute|handoff)\/SKILL\.md/);
  if (skill) return skill[1];
  const n = `${pr}(?!\\d)`;
  if (new RegExp(`check-report\\s+${n}[^"\\n]*--final`).test(text)) return "finish";
  if (new RegExp(`cleanup\\s+(?:--trim\\s+)?${n}`).test(text)) return "finish";
  if (new RegExp(`check-report\\s+${n}(?!\\s+--head)`).test(text)) return "report";
  return null;
}
function summarize(streams, pr, startedBy) {
  const contextOf = contextCall(pr);
  const builtNothing = (e) => e?.kind === "call" && NOTHING_NEW.test(e.result ?? "");
  const isContext = { test: (text, e) => contextOf.test(text) && !builtNothing(e) && !/--join\b/.test(text) && !(e?.kind === "call" && NOT_STARTED.test(e.result ?? "")) };
  const joinsRun = (e) => e.kind === "call" && contextOf.test(e.text) && /--join\b/.test(e.text) && !/reviewkit run refused:/.test(e.result ?? "");
  const touchesPr = touches(pr);
  const closesPr = new RegExp(`reviewkit\\s+cleanup\\s+(?:--trim\\s+)?${pr}(?!\\d)`);
  let start = "";
  for (const s of streams)
    for (const e of s.events) {
      if (e.kind === "call" && isContext.test(e.text, e) && e.ts > start && (startedBy === void 0 || e.ts <= startedBy)) start = e.ts;
    }
  if (!start) return null;
  const isFinish = finishOf(pr);
  const joins = (e) => e.ts >= start && (e.kind === "call" && (isContext.test(e.text, e) || joinsRun(e) || isFinish.call.test(e.text)) || e.kind === "prompt" && isFinish.prompt.test(e.text));
  const joined = /* @__PURE__ */ new Map();
  for (const s of streams) {
    const e = s.events.find(joins);
    const was = joined.get(s.session);
    if (e && (was === void 0 || e.ts < was)) joined.set(s.session, e.ts);
  }
  const rows = /* @__PURE__ */ new Map();
  const sessions = { claude: 0, codex: 0 };
  const count = (stage, e) => {
    const key = `${stage}\0${e.model}`;
    let r = rows.get(key);
    if (!r) rows.set(key, r = { stage, model: e.model, calls: 0, tokens: zero() });
    r.calls++;
    add(r.tokens, e.tokens);
  };
  for (const s of streams) {
    const since = joined.get(s.session);
    if (since === void 0) continue;
    const anchor = s.events.findIndex((e) => e.ts >= since && (joins(e) || e.kind === "call" && touchesPr.test(e.text)));
    if (anchor < 0) continue;
    let from = 0;
    for (let i = anchor; i >= 0; i--) {
      if (s.events[i].kind === "prompt") {
        from = i;
        break;
      }
    }
    let to = s.events.length;
    const closed = s.events.findIndex((e, i) => i >= anchor && e.kind === "call" && closesPr.test(e.text));
    if (closed >= 0) {
      const next2 = s.events.findIndex((e, i) => i > closed && e.kind === "prompt");
      if (next2 >= 0) to = next2;
    }
    const other = s.events.findIndex((e, i) => {
      if (i <= anchor || i >= to || e.kind !== "call" || NOTHING_NEW.test(e.result ?? "")) return false;
      const m = e.text.match(otherContext);
      return m !== null && (Number(m[1]) !== pr || isContext.test(e.text, e) && e.ts > start);
    });
    if (other >= 0) {
      to = other;
      for (let i = other; i > anchor; i--) {
        if (s.events[i].kind === "prompt") {
          to = i;
          break;
        }
      }
    }
    const main11 = s.events.some((e) => e.kind === "call" && isContext.test(e.text, e) && e.ts === start);
    let stage = main11 ? "setup" : null;
    let rank = stage === null ? -1 : RANK[stage];
    const before = [];
    let used = false;
    const events = s.events.slice(from, to);
    const explicitTracking = events.some((event) => {
      if (event.kind !== "call") return false;
      const marker = explicitStage(event.text, pr);
      return marker !== void 0 && marker !== "nearby" && marker !== "report";
    });
    const move = (event) => {
      const explicit = explicitStage(event.text, pr);
      if (explicit && event.result?.includes("reviewkit stage refused:")) return;
      const next2 = explicitTracking ? explicit : stageMarker(event.text, pr);
      const lateNearby = explicit === "nearby" && rank < RANK.report;
      if (next2 && (RANK[next2] > rank || lateNearby)) {
        if (stage === null) before.splice(0).forEach((u) => count(next2, u));
        stage = next2;
        rank = Math.max(rank, RANK[next2]);
      }
    };
    const callsOf = /* @__PURE__ */ new Map();
    for (const e of events) if (e.kind === "call" && e.msg) callsOf.set(e.msg, [...callsOf.get(e.msg) ?? [], e]);
    const applied = /* @__PURE__ */ new Set();
    for (const e of events) {
      if (e.kind === "call") {
        if (!applied.has(e)) move(e);
      } else if (e.kind === "prompt") {
        if (stage === "handoff") {
          stage = "finish";
          rank = RANK.finish;
        }
      } else {
        for (const c of e.msg && callsOf.get(e.msg) || []) {
          if (applied.has(c)) continue;
          applied.add(c);
          move(c);
        }
        used = true;
        if (stage === null) before.push(e);
        else count(stage, e);
      }
    }
    before.forEach((u) => count("other", u));
    if (used) sessions[s.tool]++;
  }
  const list = [...rows.values()].sort((a, b) => RANK[a.stage] - RANK[b.stage] || a.model.localeCompare(b.model));
  const total = { calls: 0, tokens: zero() };
  for (const r of list) {
    total.calls += r.calls;
    add(total.tokens, r.tokens);
  }
  return { pr, start, sessions, rows: list, total };
}
function formatTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 1 : 2)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}
function byStage(s) {
  const m = /* @__PURE__ */ new Map();
  for (const r of s.rows) m.set(r.stage, (m.get(r.stage) ?? 0) + inputOf(r.tokens));
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function explainUsage(s, c) {
  const all = inputOf(s.total.tokens);
  if (!c) return [`~${formatTokens(all)} tokens read`];
  if (c.estimate) {
    const { inputTokens, samples } = c.estimate;
    const basis = samples === 0 ? "provisional, no prior reviews" : samples === 1 ? "provisional, 1 prior review" : `${samples} prior reviews`;
    return [`~${formatTokens(all)} tokens read vs ~${formatTokens(inputTokens)} estimated (${basis})`];
  }
  const usual = compareToUsual(all, c.level, c.history);
  const level = c.level[0].toUpperCase() + c.level.slice(1);
  const size = sizeNote(c.diffBytes, c.history);
  return [
    usual ? `${usual.text} (~${formatTokens(all)} tokens read)` : `first ${level} review measured here, so it sets the baseline (~${formatTokens(all)} tokens read)`,
    ...size ? [`${size}, so it took more tokens`] : []
  ];
}
function formatLine(s, c) {
  const all = inputOf(s.total.tokens);
  const stages = byStage(s).slice(0, 3).map(([stage, n]) => `${stage} ${pct(n, all)}`).join(", ");
  const { calls, tokens } = s.total;
  return `Usage: ${[...explainUsage(s, c), `heaviest: ${stages}`, `${calls} calls, ${formatTokens(tokens.input)} uncached input, ${pct(tokens.cacheRead, all)} cache reads, ${formatTokens(tokens.output)} output`].join(" \xB7 ")}. ${TOKEN_NOTE}`;
}
function formatTable(s, c) {
  const head = ["stage", "model", "calls", "input", "uncached", "cache write", "cache read", "output"];
  const row = (stage, model, calls, t) => [
    stage,
    model,
    String(calls),
    formatTokens(inputOf(t)),
    formatTokens(t.input),
    formatTokens(t.cacheWrite),
    formatTokens(t.cacheRead),
    formatTokens(t.output)
  ];
  const body = s.rows.map((r) => row(r.stage, r.model, r.calls, r.tokens));
  const total = row("total", "", s.total.calls, s.total.tokens);
  const all = [head, ...body, total];
  const width = head.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  const fmt = (r) => r.map((c2, i) => i >= 2 ? c2.padStart(width[i]) : c2.padEnd(width[i])).join("  ").trimEnd();
  const who = [s.sessions.claude && `${s.sessions.claude} Claude Code`, s.sessions.codex && `${s.sessions.codex} Codex`].filter(Boolean).join(", ");
  return [
    `PR #${s.pr} review since ${s.start} (${who} session log${s.sessions.claude + s.sessions.codex === 1 ? "" : "s"})`,
    "",
    fmt(head),
    ...body.map(fmt),
    fmt(total),
    "",
    `${explainUsage(s, c).join("; ")}.`.replace(/^./, (x) => x.toUpperCase()),
    `input = everything the model read, cached re-reads included. ${TOKEN_NOTE} Stages are approximate: explicit markers indicate stage transitions in new reviews.`
  ].join("\n");
}
function walk(dir, keep, since, out = []) {
  let names;
  try {
    names = readdirSync3(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const p = join11(dir, name);
    let st;
    try {
      st = statSync3(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, keep, since, out);
    else if (keep(p) && st.mtimeMs >= since) out.push(p);
  }
  return out;
}
function claudeLogCwd(text) {
  const m = text.match(/"cwd":("(?:[^"\\]|\\.)*")/);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}
function findLogs(repoRoot2, since, env = process.env) {
  const claudeRoot = join11(env.CLAUDE_CONFIG_DIR || join11(homedir2(), ".claude"), "projects");
  const prefix = claudeProjectDir(repoRoot2);
  const candidates = [];
  if (existsSync11(claudeRoot)) {
    for (const name of readdirSync3(claudeRoot)) {
      if (name === prefix || name.startsWith(`${prefix}-`)) walk(join11(claudeRoot, name), (p) => p.endsWith(".jsonl"), since, candidates);
    }
  }
  const claude = candidates.filter((p) => inRepo(claudeLogCwd(readFileSync12(p, "utf8")), repoRoot2));
  const codexRoot = join11(env.CODEX_HOME || join11(homedir2(), ".codex"), "sessions");
  const codex = walk(codexRoot, (p) => /rollout-.*\.jsonl$/.test(p), since, []).filter((p) => {
    const first = readFileSync12(p, "utf8").split("\n", 1)[0];
    try {
      return inRepo(JSON.parse(first)?.payload?.cwd, repoRoot2);
    } catch {
      return false;
    }
  });
  return { claude, codex };
}
function main10({ positionals, values }) {
  const target = positionals[0];
  if (positionals.length !== 1 || !(/^[1-9]\d*$/.test(target) || parseRunId(target))) {
    usageError("usage: reviewkit usage <run|pr> [--line | --json] [--record]");
  }
  const root = execFileSync10("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const db = openDb(dbPath(root));
  const pr = parseRunId(target)?.pr ?? Number(target);
  const run2 = parseRunId(target) ? getRun(db, target) : runsOf(db, pr)[0];
  if (parseRunId(target) && !run2) {
    console.error(`reviewkit usage: no run ${target} in this repository`);
    process.exit(1);
  }
  const DAY = 24 * 60 * 60 * 1e3;
  const since = run2 ? Date.parse(run2.createdAt) - DAY : Date.now() - 30 * DAY;
  const logs = findLogs(root, since);
  const streams = [
    ...logs.claude.flatMap((p) => parseClaudeLog(readFileSync12(p, "utf8"), p)),
    ...logs.codex.map((p) => parseCodexLog(readFileSync12(p, "utf8"), p))
  ];
  const summary = summarize(streams, pr, run2?.createdAt);
  if (!summary) {
    console.error(
      `reviewkit usage: no session log ran "reviewkit run start ${pr}" in ${root} (read ${logs.claude.length} Claude Code and ${logs.codex.length} Codex logs)`
    );
    process.exit(1);
  }
  const workspace = run2 ? readJson(join11(run2.root, run2.workspace, "meta.json")) : void 0;
  if (values.record && run2 && !run2.incremental && workspace?.depth && workspace.diffBytes !== void 0) {
    recordUsage(db, run2.id, { level: workspace.depth.level, diffBytes: workspace.diffBytes, inputTokens: inputOf(summary.total.tokens) });
  }
  const own = run2 ? usageOf(db, run2.id) : void 0;
  const level = workspace?.depth?.level ?? own?.level;
  const diffBytes = workspace?.diffBytes ?? own?.diffBytes;
  const comparison = level && diffBytes !== void 0 ? { level, diffBytes, history: usageHistory(db, pr), estimate: workspace?.estimate } : void 0;
  if (values.json) console.log(JSON.stringify(summary, null, 2));
  else if (values.line) console.log(formatLine(summary, comparison));
  else console.log(formatTable(summary, comparison));
}
var STAGES2, zero, add, inputOf, num, RANK, NOTHING_NEW, NOT_STARTED, contextCall, otherContext, finishOf, touches, pct, claudeProjectDir, inRepo;
var init_usage = __esm({
  "scripts/review/usage.ts"() {
    "use strict";
    init_json();
    init_args();
    init_runs();
    init_state();
    init_depth();
    STAGES2 = ["setup", "plan", "explain", "nearby", "audit", "execute", "report", "handoff", "finish", "other"];
    zero = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
    add = (a, b) => {
      a.input += b.input;
      a.cacheWrite += b.cacheWrite;
      a.cacheRead += b.cacheRead;
      a.output += b.output;
    };
    inputOf = (t) => t.input + t.cacheWrite + t.cacheRead;
    num = (x) => typeof x === "number" && Number.isFinite(x) ? x : 0;
    RANK = Object.fromEntries(STAGES2.map((s, i) => [s, i]));
    NOTHING_NEW = /has no commits since the last completed review/;
    NOT_STARTED = /reviewkit run refused:|joined run /;
    contextCall = (pr) => new RegExp(`reviewkit\\s+(?:context|run\\s+start)\\s+${pr}(?!\\d)|review/context\\.ts\\s+${pr}(?!\\d)`);
    otherContext = /reviewkit\s+(?:context|run\s+start)\s+(\d+)/;
    finishOf = (pr) => ({
      // Claude Code logs a slash command as `<command-name>/review-pr</command-name>\n<command-args>7 --finish</command-args>`.
      prompt: new RegExp(`review(?:-pr)?\\b[\\s\\S]{0,60}?\\b${pr}(?!\\d)[^\\n]{0,40}?--finish`),
      call: new RegExp(`reviewkit\\s+check-report\\s+${pr}(?!\\d)[^"\\n]*--final`)
    });
    touches = (pr) => new RegExp(`\\.review/pr-${pr}(?!\\d)|reviewkit\\s+[a-z-]+(?:\\s+(?:begin|done|fail|skip|start|--trim))?\\s+${pr}(?!\\d)`);
    pct = (part, whole) => whole ? `${Math.round(part / whole * 100)}%` : "0%";
    claudeProjectDir = (repoRoot2) => repoRoot2.replace(/[^a-zA-Z0-9]/g, "-");
    inRepo = (cwd, repoRoot2) => typeof cwd === "string" && (cwd === repoRoot2 || cwd.startsWith(`${repoRoot2}/`));
  }
});

// scripts/review/cli.ts
import { existsSync as existsSync12 } from "node:fs";
import { dirname as dirname2, join as join12 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
var flag = { type: "boolean" };
var value = { type: "string" };
var COMMANDS = {
  run: {
    usage: "run start <pr> [--quick|--deep] [--since-last] [--join|--replace]",
    summary: "start a review run: build its workspace, estimate input",
    options: { quick: flag, deep: flag, "since-last": flag, join: flag, replace: flag },
    load: () => Promise.resolve().then(() => (init_run_start(), run_start_exports))
  },
  next: {
    usage: "next <run> [--json]",
    summary: 'the stages that can begin now, or "done"',
    options: { json: flag },
    load: async () => ({ main: (await Promise.resolve().then(() => (init_stage(), stage_exports))).next })
  },
  stage: {
    usage: "stage begin|done|fail <run> <stage> | stage skip <run> <stage>\u2026 --reason <why>",
    summary: "move a run through its stages; refuses steps out of order",
    options: { reason: value },
    load: () => Promise.resolve().then(() => (init_stage(), stage_exports))
  },
  status: {
    usage: "status <pr|run> [--json]",
    summary: "a PR's runs and their stages: done, stale, failed",
    options: { json: flag },
    load: async () => ({ main: (await Promise.resolve().then(() => (init_stage(), stage_exports))).status })
  },
  finding: {
    usage: "finding add <run> --json",
    summary: "record a finding from JSON on stdin",
    options: { json: flag },
    load: () => Promise.resolve().then(() => (init_findings(), findings_exports))
  },
  "revert-check": {
    usage: "revert-check <run> | --base <rev> --head <rev> [--keep] [--database-url <url>]",
    summary: "do the PR's tests fail with its source reverted?",
    options: { base: value, head: value, keep: flag, "database-url": value },
    load: () => Promise.resolve().then(() => (init_revert_check(), revert_check_exports))
  },
  "check-report": {
    usage: "check-report <run> [--final|--trivial]",
    summary: "validate the run's report.md",
    options: { final: flag, trivial: flag },
    load: () => Promise.resolve().then(() => (init_check_report(), check_report_exports))
  },
  cleanup: {
    usage: "cleanup [<pr>\u2026] [--all] [--dry-run] | cleanup --trim <run> [--keep-review|--keep-audit [--keep-execute]] [--dry-run]",
    summary: "remove review workspaces",
    options: { all: flag, trim: flag, "keep-audit": flag, "keep-execute": flag, "keep-review": flag, "dry-run": flag },
    load: () => Promise.resolve().then(() => (init_cleanup(), cleanup_exports))
  },
  purge: {
    usage: "purge [--dry-run]",
    summary: "remove everything the tool ever created",
    options: { "dry-run": flag },
    load: () => Promise.resolve().then(() => (init_purge(), purge_exports))
  },
  settings: {
    usage: "settings",
    summary: "which optional stages run here (your settings)",
    load: () => Promise.resolve().then(() => (init_settings(), settings_exports))
  },
  "check-config": {
    usage: "check-config [--json] [--config <file>] [--notes <file>]",
    summary: "validate .reviewkit/config.json against this repo",
    options: { json: flag, config: value, notes: value },
    load: () => Promise.resolve().then(() => (init_check_config(), check_config_exports))
  },
  usage: {
    usage: "usage <run|pr> [--line|--json] [--record]",
    summary: "tokens a review used, per stage and model",
    options: { line: flag, json: flag, record: flag },
    load: () => Promise.resolve().then(() => (init_usage(), usage_exports))
  },
  root: {
    usage: "root",
    summary: "print where the tool is installed",
    load: async () => ({ main: () => console.log(toolRoot()) })
  }
};
function toolRoot(from = dirname2(fileURLToPath(import.meta.url))) {
  for (let dir = from; ; dir = dirname2(dir)) {
    if (existsSync12(join12(dir, "skills"))) return dir;
    if (dirname2(dir) === dir) return from;
  }
}
function helpText() {
  const rows = Object.values(COMMANDS).map((c) => [c.usage.split(" [")[0].split(" |")[0], c.summary]);
  const width = Math.max(...rows.map(([u]) => u.length)) + 2;
  return ["usage: reviewkit <command> [args]", ...rows.map(([u, s]) => `  ${u.padEnd(width)}${s}`), "", "reviewkit help <command> shows its options"].join("\n");
}
function parseCommand(command, argv) {
  const { values, positionals } = parseArgs({ args: argv, options: command.options ?? {}, allowPositionals: true, strict: true });
  return { values, positionals };
}
async function run(argv) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || major === 22 && minor < 13) {
    console.error(`reviewkit needs Node 22.13 or newer, for node:sqlite (found ${process.version})`);
    process.exit(2);
  }
  const [name, ...rest] = argv;
  if (name === void 0 || name === "help" || name === "-h" || name === "--help") {
    const about = rest[0] !== void 0 && Object.hasOwn(COMMANDS, rest[0]) ? COMMANDS[rest[0]] : void 0;
    console.log(about ? `usage: reviewkit ${about.usage}
  ${about.summary}` : helpText());
    return;
  }
  if (!Object.hasOwn(COMMANDS, name)) {
    console.error(`reviewkit: unknown command '${name}' (reviewkit help)`);
    process.exit(2);
  }
  const command = COMMANDS[name];
  let args;
  try {
    args = parseCommand(command, rest);
  } catch (error) {
    const message = error.message.replace(/\. To specify a positional argument[\s\S]*$/, "");
    console.error(`reviewkit ${name}: ${message}
usage: reviewkit ${command.usage}`);
    process.exit(2);
  }
  const { main: main11 } = await command.load();
  main11(args);
}
if (process.argv[1] && /(?:reviewkit\.mjs|cli\.ts)$/.test(process.argv[1])) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error);
    process.exit(1);
  });
}
export {
  COMMANDS,
  helpText,
  parseCommand,
  toolRoot
};
