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
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};

// scripts/review/config.ts
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
function projectRunsApp(root4) {
  const file = join(root4, PROJECT_NOTES_PATH);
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
function loadConfig(root4) {
  const file = join(root4, CONFIG_PATH);
  if (!existsSync(file)) return DEFAULT_CONFIG;
  try {
    return mergeConfig(JSON.parse(readFileSync(file, "utf8")));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
}
function ensureReviewDirExcluded(root4) {
  const commonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root4, encoding: "utf8" }).trim();
  const excludeFile = join(isAbsolute(commonDir) ? commonDir : join(root4, commonDir), "info", "exclude");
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
function extra(cfg3) {
  let c = compiled.get(cfg3);
  if (!c) {
    const re = (xs) => xs.map((x) => new RegExp(x));
    c = { test: re(cfg3.paths.test), generated: re(cfg3.paths.generated), docs: re(cfg3.paths.docs), config: re(cfg3.paths.config) };
    compiled.set(cfg3, c);
  }
  return c;
}
function classifyPath(path, cfg3 = DEFAULT_CONFIG) {
  const x = extra(cfg3);
  const hit = (base3, more) => base3.some((re) => re.test(path)) || more.some((re) => re.test(path));
  if (hit(GENERATED_PATTERNS, x.generated)) return "generated";
  if (hit(TEST_PATTERNS, x.test)) return "test";
  if (hit(DOCS_PATTERNS, x.docs)) return "docs";
  if (hit(CONFIG_PATTERNS, x.config)) return "config";
  return "source";
}
function isVitestFile(path) {
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(path) && !/(^|\/)e2e\//.test(path);
}
function vitestConfigFor(path, exists, cfg3 = DEFAULT_CONFIG) {
  const override = cfg3.revert.vitestConfigs.find((v) => new RegExp(v.match).test(path));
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
function mobilePlatformsRequired(paths, sourceDiff2, cfg3 = DEFAULT_CONFIG) {
  const root4 = cfg3.mobileRoot;
  if (!root4) return "none";
  const mobile2 = paths.filter((p) => p.startsWith(root4) && classifyPath(p, cfg3) === "source");
  if (mobile2.length === 0) return "none";
  const touchesPlatformBranch = /^[+-].*\bPlatform\.(OS|select)\b/m.test(sourceDiff2);
  const android = mobile2.some((p) => /\/android\//.test(p) || /\.android\.[jt]sx?$/.test(p));
  const ios = mobile2.some((p) => /\/ios\//.test(p) || /\.ios\.[jt]sx?$/.test(p));
  if (touchesPlatformBranch || android && ios) return "both";
  if (android) return "android";
  if (ios) return "ios";
  return "either";
}
function platformsTicked(body2) {
  return {
    ios: /- \[x\] \*\*iOS\*\*/i.test(body2),
    android: /- \[x\] \*\*Android\*\*/i.test(body2)
  };
}
function hasMobileSection(body2) {
  return /^## Mobile\s*$/m.test(body2) && /- \[[ x]\] \*\*(iOS|Android)\*\*/i.test(body2);
}
function referencedIssueNumbers(title, branch, exclude = []) {
  const found = [
    ...[...title.matchAll(/#(\d{2,6})\b/g)].map((m) => Number(m[1])),
    ...[...branch.matchAll(/(?:^|\/)(\d{2,6})(?=-|$)/g)].map((m) => Number(m[1]))
  ];
  return [...new Set(found)].filter((n) => !exclude.includes(n));
}
function trivialClaimConflicts(paths, cfg3 = DEFAULT_CONFIG) {
  const never = cfg3.neverTrivial.map((x) => new RegExp(x));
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

// scripts/review/history.ts
import { readFileSync as readFileSync2, readdirSync, renameSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join as join2 } from "node:path";
function readJson(path) {
  try {
    return JSON.parse(readFileSync2(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return void 0;
    throw error;
  }
}
function writeJson(path, data) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n");
  renameSync(temporary, path);
}
function bindReport(ws) {
  const head3 = readJson(join2(ws, "meta.json"))?.head;
  if (!head3) return null;
  const bound = readJson(join2(ws, REPORT_HEAD));
  const sha256 = reportHash(ws);
  if (bound?.head && bound.head !== head3 && bound.sha256 && bound.sha256 === sha256) {
    return `report.md is unchanged since it was drafted for ${bound.head.slice(0, 12)}; the workspace is now at ${head3.slice(0, 12)}. Review this head instead of re-checking the old report`;
  }
  writeJson(join2(ws, REPORT_HEAD), { head: head3, sha256 });
  return null;
}
function reportHeadProblem(ws) {
  const head3 = readJson(join2(ws, "meta.json"))?.head;
  if (!head3) return null;
  const bound = readJson(join2(ws, REPORT_HEAD))?.head;
  if (bound === head3) return null;
  return bound ? `report.md was drafted for ${bound.slice(0, 12)}, but the workspace is now at ${head3.slice(0, 12)} (reviewkit context ran again). Review this head again instead of finishing the old report` : `report.md was never checked as a draft at ${head3.slice(0, 12)}, so it may be left from an earlier head. Review this head again instead of finishing the old report`;
}
function usageHistory(reviewDir, except) {
  let entries;
  try {
    entries = readdirSync(reviewDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    if (!entry.isDirectory() || !/^pr-\d+$/.test(entry.name) || entry.name === `pr-${except}`) return [];
    const sample = readJson(join2(reviewDir, entry.name, REVIEW_SNAPSHOT))?.usage;
    return sample && sample.diffBytes >= 0 && sample.inputTokens > 0 ? [sample] : [];
  });
}
var REVIEW_SNAPSHOT, CURRENT_USAGE, REPORT_HEAD, reportHash;
var init_history = __esm({
  "scripts/review/history.ts"() {
    "use strict";
    REVIEW_SNAPSHOT = "last-review.json";
    CURRENT_USAGE = "usage-current.json";
    REPORT_HEAD = "report-head.json";
    reportHash = (ws) => {
      try {
        return createHash("sha256").update(readFileSync2(join2(ws, "report.md"))).digest("hex");
      } catch {
        return void 0;
      }
    };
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
  trimPr: () => trimPr,
  unfiledDrafts: () => unfiledDrafts
});
import { execFileSync as execFileSync2, spawnSync } from "node:child_process";
import { existsSync as existsSync2, readdirSync as readdirSync2, readFileSync as readFileSync3, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as join3 } from "node:path";
function unfiledDrafts(drafts) {
  return Object.entries(drafts).filter(([, body2]) => !/^Filed: https?:\/\/\S+/m.test(body2)).map(([name2]) => name2).sort();
}
function selectPrs(local, opts) {
  if (opts.explicit.length) return opts.explicit;
  if (opts.all) return local;
  if (!opts.open) return [];
  return local.filter((n) => !opts.open.has(n) && n !== opts.except);
}
function pruneRevertWorktrees(log = console.log, minAgeMs = 60 * 60 * 1e3) {
  const ours = (name2) => name2.startsWith(REVERT_WORKTREE_PREFIX);
  let removed2 = 0;
  const stale = (p) => {
    try {
      return Date.now() - statSync(p).mtimeMs > minAgeMs;
    } catch {
      return true;
    }
  };
  const listed = git(["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length)).filter((p) => ours(p.slice(p.lastIndexOf("/") + 1)) && stale(p));
  for (const p of listed) {
    if (existsSync2(p)) git(["worktree", "remove", "--force", p]);
    removed2++;
  }
  git(["worktree", "prune"]);
  for (const name2 of existsSync2(tmpdir()) ? readdirSync2(tmpdir()) : []) {
    if (!ours(name2) || !stale(join3(tmpdir(), name2))) continue;
    rmSync(join3(tmpdir(), name2), { recursive: true, force: true });
    if (!listed.some((p) => p.endsWith(name2))) removed2++;
  }
  if (removed2) log(`pruned ${removed2} leftover review worktree(s)`);
  return removed2;
}
function localPrs(root4) {
  const reviewDir = join3(root4, ".review");
  const workspaces2 = existsSync2(reviewDir) ? readdirSync2(reviewDir).flatMap((d) => /^pr-\d+$/.test(d) ? [Number(d.slice(3))] : []) : [];
  const refs2 = git(["for-each-ref", "--format=%(refname)", "refs/review/"], root4).split("\n").flatMap((r) => /^refs\/review\/pr-\d+$/.test(r) ? [Number(r.slice("refs/review/pr-".length))] : []);
  return { refs: refs2, all: [.../* @__PURE__ */ new Set([...workspaces2, ...refs2])].sort((a, b) => a - b) };
}
function draftsIn(ws) {
  const dir = join3(ws, "issues");
  if (!existsSync2(dir)) return {};
  return Object.fromEntries(
    readdirSync2(dir).filter((f) => f.endsWith(".md")).map((f) => [f, readFileSync3(join3(dir, f), "utf8")])
  );
}
function stopPids(file, log = console.log) {
  if (!existsSync2(file)) return;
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
function stopApp(root4, n, log = console.log) {
  stopPids(join3(root4, ".review", `pr-${n}`, "app.pids"), log);
  const wt2 = join3(tmpdir(), `${APP_WORKTREE_PREFIX}${n}`);
  if (!existsSync2(wt2)) return;
  spawnSync("git", ["worktree", "remove", "--force", wt2], { cwd: root4, stdio: "ignore" });
  rmSync(wt2, { recursive: true, force: true });
}
function removePr(root4, n, log = console.log) {
  const ws = join3(root4, ".review", `pr-${n}`);
  const hadRef = localPrs(root4).refs.includes(n);
  if (!existsSync2(ws) && !hadRef) return false;
  const unfiled2 = existsSync2(ws) ? unfiledDrafts(draftsIn(ws)) : [];
  stopApp(root4, n, log);
  if (hadRef) deleteRef(root4, n);
  rmSync(ws, { recursive: true, force: true });
  log(`removed pr-${n}${unfiled2.length ? ` (with unfiled draft(s): ${unfiled2.join(", ")})` : ""}`);
  return true;
}
function trimPr(root4, n, log = console.log, opts = {}) {
  const ws = join3(root4, ".review", `pr-${n}`);
  const results = ["report.md", ...opts.keepAudit ? ["audit.md"] : [], ...opts.keepExecute ? ["execute.md"] : []];
  if (opts.dryRun) {
    log(`would trim pr-${n} to ${results.join(" / ")} + unfiled issue drafts and delete its review ref`);
    return;
  }
  if (!results.some((file) => existsSync2(join3(ws, file)))) {
    throw new Error(`refusing to trim pr-${n}: no ${results.join(" or ")} at ${ws}`);
  }
  const stale = opts.keepReview ? reportHeadProblem(ws) : null;
  if (stale) log(`not saving pr-${n} as a completed review: ${stale}. The next --since-last reviews from the merge base`);
  const snapshot = opts.keepReview && !stale ? completedReview(ws) : void 0;
  stopApp(root4, n, log);
  deleteRef(root4, n);
  if (snapshot) writeJson(join3(ws, REVIEW_SNAPSHOT), snapshot);
  if (existsSync2(ws)) {
    const unfiled2 = new Set(unfiledDrafts(draftsIn(ws)));
    for (const entry of readdirSync2(ws)) {
      if (results.includes(entry) || entry === REVIEW_SNAPSHOT) continue;
      if (entry === "issues" && unfiled2.size) {
        for (const f of readdirSync2(join3(ws, "issues"))) {
          if (!unfiled2.has(f)) rmSync(join3(ws, "issues", f), { recursive: true, force: true });
        }
        continue;
      }
      rmSync(join3(ws, entry), { recursive: true, force: true });
    }
  }
  if (existsSync2(join3(ws, REVIEW_SNAPSHOT))) results.push(REVIEW_SNAPSHOT);
  log(`trimmed pr-${n} to ${results.filter((file) => existsSync2(join3(ws, file))).join(" + ")}${existsSync2(join3(ws, "issues")) ? " + unfiled issue drafts" : ""}`);
}
function completedReview(ws) {
  const meta = readJson(join3(ws, "meta.json"));
  const report2 = join3(ws, "report.md");
  const plan2 = join3(ws, "plan.md");
  if (!meta || !existsSync2(report2) || !existsSync2(plan2)) return void 0;
  const explanation = join3(ws, "explain.md");
  return {
    base: meta.mergeBase ?? meta.base,
    head: meta.head,
    plan: readFileSync3(plan2, "utf8"),
    explanation: existsSync2(explanation) ? readFileSync3(explanation, "utf8") : "",
    report: readFileSync3(report2, "utf8"),
    usage: readJson(join3(ws, CURRENT_USAGE)) ?? readJson(join3(ws, REVIEW_SNAPSHOT))?.usage
  };
}
function openPrs(root4, log) {
  const r = spawnSync("gh", ["pr", "list", "--state", "open", "--limit", "1000", "--json", "number", "--jq", ".[].number"], {
    cwd: root4,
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
function removeClosedPrs(root4, except, log = console.log) {
  const local = localPrs(root4).all.filter((n) => n !== except);
  if (!local.length) return;
  const open = openPrs(root4, log);
  if (!open) return;
  for (const n of selectPrs(local, { explicit: [], all: false, open, except })) removePr(root4, n, log);
}
function main() {
  const args = process.argv.slice(2);
  const all = args.includes("--all");
  const trim = args.includes("--trim");
  const keepAudit = args.includes("--keep-audit");
  const keepExecute = args.includes("--keep-execute");
  const keepReview = args.includes("--keep-review");
  const dryRun2 = args.includes("--dry-run");
  const explicit = args.filter((a) => /^\d+$/.test(a)).map(Number);
  const root4 = git(["rev-parse", "--show-toplevel"]);
  if (trim) {
    if (!explicit.length) {
      console.error("--trim needs PR numbers");
      process.exit(2);
    }
    for (const n of explicit) trimPr(root4, n, console.log, { dryRun: dryRun2, keepAudit, keepExecute, keepReview });
    process.exit(0);
  }
  const local = localPrs(root4).all;
  let open = null;
  if (!explicit.length && !all && local.length) {
    open = openPrs(root4, console.warn);
    if (!open) process.exit(1);
  }
  if (!dryRun2) pruneRevertWorktrees();
  const targets = selectPrs(local, { explicit, all, open });
  for (const n of targets) {
    if (dryRun2) console.log(`would remove pr-${n}`);
    else if (!removePr(root4, n)) console.log(`pr-${n}: nothing to remove`);
  }
  if (!targets.length) console.log(local.length ? "nothing to remove: every reviewed PR is still open" : "nothing to remove");
}
var REVERT_WORKTREE_PREFIX, APP_WORKTREE_PREFIX, git, deleteRef;
var init_cleanup = __esm({
  "scripts/review/cleanup.ts"() {
    "use strict";
    init_history();
    REVERT_WORKTREE_PREFIX = "reviewkit-revert-";
    APP_WORKTREE_PREFIX = "reviewkit-app-";
    git = (args, root4) => execFileSync2("git", args, { cwd: root4, encoding: "utf8" }).trim();
    deleteRef = (root4, n) => git(["update-ref", "-d", `refs/review/pr-${n}`], root4);
  }
});

// scripts/review/signals.ts
function parseDiff(diff2) {
  const files = [];
  let cur;
  let baseLine = 0;
  let context = "";
  for (const line of diff2.split("\n")) {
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
    let run;
    for (const r of f.removedAt) {
      if (isNoise(r.text)) continue;
      const here = `${f.path} \u203A ${declName(r.context)}`;
      const where = addedWhere.get(normalize(r.text)) ?? /* @__PURE__ */ new Set();
      if (where.has(here)) continue;
      if (run && r.context === run.context && r.line - run.to <= 3) {
        run.to = r.line;
        run.lines.push(r.text);
      } else {
        run = { path: f.path, from: r.line, to: r.line, context: r.context, lines: [r.text], reappearsIn: [] };
        blocks.push(run);
      }
      for (const w of where) if (!run.reappearsIn.includes(w)) run.reappearsIn.push(w);
    }
  }
  return blocks;
}
function envNames(lines2) {
  const names = /* @__PURE__ */ new Set();
  for (const l of lines2) for (const m of l.matchAll(ENV_RE)) names.add(m.slice(1).find(Boolean));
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
  const removed2 = code.flatMap((f) => f.removed);
  const envAdded = envNames(added);
  const envRemoved = envNames(removed2);
  const changedSymbols = [];
  for (const f of code) {
    const names = /* @__PURE__ */ new Set();
    for (const l of [...f.added, ...f.removed]) {
      const name2 = firstGroup(DECL_RE.exec(l));
      if (name2) names.add(name2);
    }
    for (const c of f.hunkContexts) {
      const name2 = firstGroup(CONTEXT_DECL_RE.exec(c));
      if (name2) names.add(name2);
    }
    for (const name2 of names) changedSymbols.push({ path: f.path, name: name2 });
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
function riskPathRules(notes2) {
  const patterns2 = [];
  const errors = [];
  let inSection = false;
  notes2.split(/\r?\n/).forEach((line, i) => {
    const heading = /^#{1,2} (.*)$/.exec(line);
    if (heading) inSection = /^Risk paths\s*$/.test(heading[1]);
    const bullet = inSection ? /^\s*-\s+`([^`]+)`/.exec(line) : null;
    if (!bullet) return;
    try {
      patterns2.push(new RegExp(bullet[1]));
    } catch (e) {
      errors.push(`line ${i + 1}: Risk paths bullet \`${bullet[1]}\` is not a valid regex (${e.message})`);
    }
  });
  return { patterns: patterns2, errors };
}
function chooseDepth(places2, paths, patterns2, override) {
  const risk2 = paths.find((path) => defaultRiskPaths.test(path) || patterns2.some((pattern) => pattern.test(path)));
  const level = risk2 || places2 >= 16 ? "deep" : places2 <= 3 ? "quick" : "standard";
  const reason = risk2 ? `risk path ${risk2}` : `${places2} separate diff locations`;
  return override ? { level: override, reason: `--${override} override (automatic: ${level}, ${reason})` } : { level, reason };
}
function inlineExplanation(level, diffBytes2) {
  return level === "quick" || level === "deep" && diffBytes2 <= 64 * 1024;
}
function sizeNote(diffBytes2, history2) {
  const sizes = history2.map((sample) => sample.diffBytes);
  if (!sizes.length) return diffBytes2 >= BIG_DIFF_BYTES ? `a big PR (${formatBytes(diffBytes2)} of diff)` : null;
  const times = diffBytes2 / Math.max(median(sizes), 1);
  return times >= 2 ? `a big PR (${formatBytes(diffBytes2)} of diff, ${Math.round(times)}\xD7 the usual size here)` : null;
}
function compareToUsual(inputTokens, level, history2) {
  const same = history2.filter((sample) => sample.level === level).map((sample) => sample.inputTokens);
  if (!same.length) return null;
  const times = inputTokens / median(same);
  const what = `your usual ${levelName(level)} review here`;
  return { times, text: times >= 0.8 && times <= 1.25 ? `about ${what}` : `${times.toFixed(1)}\xD7 ${what}` };
}
function estimateInput(level, diffBytes2, history2) {
  const baseline = { quick: 15e4, standard: 65e4, deep: 15e5 };
  const comparable = history2.filter((sample) => sample.level === level).map((sample) => {
    const fixed = Math.min(baseline[level], sample.inputTokens);
    return fixed + (sample.inputTokens - fixed) * (diffBytes2 + 16384) / (sample.diffBytes + 16384);
  }).sort((a, b) => a - b);
  const predicted = comparable.length ? comparable[Math.floor(comparable.length / 2)] : baseline[level] + 12 * diffBytes2;
  const inputTokens = Math.ceil(predicted / 1e3) * 1e3;
  const usual = compareToUsual(inputTokens, level, history2);
  const size = sizeNote(diffBytes2, history2);
  const confirm = usual ? usual.times >= 2 : diffBytes2 >= BIG_DIFF_BYTES;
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

// scripts/review/context.ts
var context_exports = {};
import { execFileSync as execFileSync3, spawnSync as spawnSync2 } from "node:child_process";
import { existsSync as existsSync3, mkdirSync as mkdirSync2, readFileSync as readFileSync4, rmSync as rmSync2, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join4 } from "node:path";
var sh, isAncestor, pr, flags, quick, deep, sinceLast, root, outDir, cfg, view, headRef, head, baseBranch, mergeBase, previous, incremental, base, diff, numstat, byKind, diffOf, visible, sourceDiff, testsDiff, routedPaths, routingDiff, places, notes, risk, patterns, depth, diffBytes, history, explainInline, estimate, quickEstimate, fetchIssue, linked, issues, body, trivialTicked, trivialConflicts, mobile, ticked, missing, preTemplate, mobileLine, table, parsedSource, signals, removed, callersOf, symbols, bullets, lines;
var init_context = __esm({
  "scripts/review/context.ts"() {
    "use strict";
    init_config();
    init_paths();
    init_cleanup();
    init_signals();
    init_depth();
    init_history();
    sh = (cmd, args, opts = {}) => execFileSync3(cmd, args, { encoding: "utf8", maxBuffer: opts.maxBuffer ?? 256 * 1024 * 1024 }).trim();
    isAncestor = (ancestor, head3) => spawnSync2("git", ["merge-base", "--is-ancestor", ancestor, head3], { stdio: "ignore" }).status === 0;
    [pr, ...flags] = process.argv.slice(2);
    quick = flags.includes("--quick");
    deep = flags.includes("--deep");
    sinceLast = flags.includes("--since-last");
    if (!pr || !/^[1-9]\d*$/.test(pr) || quick && deep || new Set(flags).size !== flags.length || flags.some((flag2) => !["--quick", "--deep", "--since-last"].includes(flag2))) {
      console.error("usage: reviewkit context <pr-number> [--quick | --deep] [--since-last]");
      process.exit(2);
    }
    root = sh("git", ["rev-parse", "--show-toplevel"]);
    outDir = join4(root, ".review", `pr-${pr}`);
    cfg = loadConfig(root);
    ensureReviewDirExcluded(root);
    pruneRevertWorktrees();
    removeClosedPrs(root, Number(pr));
    mkdirSync2(outDir, { recursive: true });
    view = JSON.parse(
      sh("gh", [
        "pr",
        "view",
        pr,
        "--json",
        "number,url,title,body,baseRefName,headRefName,headRefOid,isDraft,author,closingIssuesReferences"
      ])
    );
    headRef = `refs/review/pr-${pr}`;
    sh("git", ["fetch", "--quiet", "origin", `+pull/${pr}/head:${headRef}`]);
    head = sh("git", ["rev-parse", headRef]);
    if (head !== view.headRefOid) {
      console.warn(`warning: fetched head ${head} differs from GitHub's ${view.headRefOid}; re-run after the push lands`);
    }
    baseBranch = view.baseRefName;
    try {
      sh("git", ["fetch", "--quiet", "origin", baseBranch]);
    } catch {
      baseBranch = sh("gh", ["repo", "view", "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);
      console.warn(`warning: base branch ${view.baseRefName} is gone; diffing against ${baseBranch}`);
      sh("git", ["fetch", "--quiet", "origin", baseBranch]);
    }
    mergeBase = sh("git", ["merge-base", `origin/${baseBranch}`, head]);
    previous = sinceLast ? readJson(join4(outDir, REVIEW_SNAPSHOT)) : void 0;
    incremental = Boolean(previous && previous.base === mergeBase && /^[0-9a-f]{40,64}$/.test(previous.head) && isAncestor(previous.head, head));
    if (sinceLast && !incremental) {
      console.warn("No compatible completed review was found. Reviewing from the PR merge base.");
    }
    if (incremental && previous.head === head) {
      console.log(`PR #${pr} has no commits since the last completed review (${head}).`);
      process.exit(0);
    }
    base = incremental ? previous.head : mergeBase;
    rmSync2(join4(outDir, CURRENT_USAGE), { force: true });
    diff = (args) => sh("git", ["--literal-pathspecs", "diff", ...args]);
    numstat = diff(["--no-renames", "--numstat", "-z", base, head]).split("\0").filter(Boolean).map((line) => {
      const [add2, del, path] = /^(\S+)\t(\S+)\t([\s\S]+)$/.exec(line).slice(1);
      return { path, add: add2, del, kind: classifyPath(path, cfg) };
    });
    byKind = (k) => numstat.filter((f) => f.kind === k);
    diffOf = (paths, renameMode) => paths.length ? diff([renameMode, base, head, "--", ...paths]) : "";
    visible = numstat.filter((f) => f.kind === "source" || f.kind === "config" || f.kind === "docs");
    sourceDiff = diffOf(visible.map((f) => f.path), "--find-renames=100%");
    testsDiff = diffOf(byKind("test").map((f) => f.path), "--no-renames");
    writeFileSync2(join4(outDir, "source.diff"), sourceDiff + "\n");
    writeFileSync2(join4(outDir, "tests.diff"), testsDiff + "\n");
    routedPaths = numstat.filter((f) => f.kind !== "generated").map((f) => f.path);
    routingDiff = routedPaths.length ? diff(["--find-renames", "--ignore-all-space", "--unified=0", base, head, "--", ...routedPaths]) : "";
    places = routingDiff.split(/^diff --git /m).slice(1).reduce((total2, file) => total2 + Math.max(1, (file.match(/^@@ /gm) ?? []).length), 0);
    notes = join4(root, PROJECT_NOTES_PATH);
    risk = existsSync3(notes) ? riskPathRules(readFileSync4(notes, "utf8")) : { patterns: [], errors: [] };
    for (const e of risk.errors) console.warn(`warning: ${PROJECT_NOTES_PATH} ${e}; skipped it. Fix it, then check with \`reviewkit check-config\``);
    patterns = risk.patterns;
    depth = chooseDepth(places, routedPaths, patterns, quick ? "quick" : deep ? "deep" : void 0);
    diffBytes = Buffer.byteLength(sourceDiff) + Buffer.byteLength(testsDiff);
    history = usageHistory(join4(root, ".review"));
    explainInline = inlineExplanation(depth.level, diffBytes);
    estimate = estimateInput(depth.level, diffBytes, history);
    quickEstimate = estimateInput("quick", diffBytes, history);
    fetchIssue = (n) => {
      try {
        return JSON.parse(sh("gh", ["issue", "view", String(n), "--json", "number,title,body"]));
      } catch {
        return null;
      }
    };
    linked = view.closingIssuesReferences.map(({ number }) => number);
    issues = linked.flatMap((n) => {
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
    body = (view.body ?? "").replace(/<!-- This is an auto-generated comment[\s\S]*?<!-- end of auto-generated comment[^>]*-->/g, "").replace(/<!--[\s\S]*?-->/g, "").trim();
    trivialTicked = !incremental && !quick && depth.level !== "deep" && cfg.trivialCheckbox !== "" && new RegExp(cfg.trivialCheckbox, "i").test(body);
    trivialConflicts = trivialTicked ? trivialClaimConflicts(numstat.map((f) => f.path), cfg) : [];
    mobile = mobilePlatformsRequired(numstat.map((f) => f.path), sourceDiff, cfg);
    ticked = platformsTicked(body);
    missing = mobile === "both" ? ["ios", "android"].filter((p) => !ticked[p]) : mobile === "ios" || mobile === "android" ? ticked[mobile] ? [] : [mobile] : mobile === "either" && !ticked.ios && !ticked.android ? ["any device"] : [];
    preTemplate = !hasMobileSection(body);
    mobileLine = mobile === "none" ? "" : preTemplate ? `
> **Mobile:** needs ${mobile === "either" ? "either platform" : mobile === "both" ? "iOS and Android" : mobile}. The PR has no template Mobile section, so platform testing is **unknown**: look for device evidence in the description.` : `
> **Mobile:** needs ${mobile === "either" ? "either platform" : mobile === "both" ? "iOS and Android" : mobile}; author ticked ${[ticked.ios && "iOS", ticked.android && "Android"].filter(Boolean).join(" + ") || "nothing"}` + (missing.length ? `. **Not run on: ${missing.join(", ")}.**` : ".");
    writeFileSync2(
      join4(outDir, "intent.md"),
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
    table = (rows2) => rows2.length ? rows2.map((f) => `- \`${f.path}\` (+${f.add}/-${f.del})`).join("\n") : "_none_";
    writeFileSync2(
      join4(outDir, "files.md"),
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
    parsedSource = parseDiff(sourceDiff);
    signals = extractSignals(parsedSource, cfg.signals);
    removed = removedBlocks(parsedSource);
    callersOf = (name2, definedIn) => {
      if (name2.length < 4) return [];
      try {
        return sh("git", ["grep", "--null", "-l", "-w", "-F", "-e", name2, head]).split("\0").map((l) => l.slice(head.length + 1)).filter((p) => p && p !== definedIn && classifyPath(p, cfg) === "source");
      } catch {
        return [];
      }
    };
    symbols = signals.changedSymbols.map((s) => ({ ...s, callers: callersOf(s.name, s.path) }));
    bullets = (xs) => xs.length ? xs.map((x) => `- ${x}`).join("\n") : "_none_";
    writeFileSync2(
      join4(outDir, "callers.md"),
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
    writeFileSync2(
      join4(outDir, "signals.md"),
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
    writeFileSync2(
      join4(outDir, "meta.json"),
      JSON.stringify({ pr: Number(pr), base, head, headRef, mergeBase, incremental, depth, diffBytes, explainInline, estimate, baseRefName: baseBranch, trivialTicked, mobile: { required: mobile, ticked, missing: preTemplate ? [] : missing, unknown: mobile !== "none" && preTemplate } }, null, 2) + "\n"
    );
    lines = (k) => byKind(k).reduce((n, f) => n + (Number(f.add) || 0) + (Number(f.del) || 0), 0);
    console.log(
      `PR #${pr} \u2192 ${outDir}
  Review level: ${depth.level} (${depth.reason})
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
});

// scripts/review/revert-check.ts
var revert_check_exports = {};
import { execFileSync as execFileSync4, spawnSync as spawnSync3 } from "node:child_process";
import { existsSync as existsSync4, mkdirSync as mkdirSync3, readFileSync as readFileSync5, rmSync as rmSync3, writeFileSync as writeFileSync3 } from "node:fs";
import { tmpdir as tmpdir2 } from "node:os";
import { join as join5 } from "node:path";
function existsAt(rev, path) {
  return spawnSync3("git", ["cat-file", "-e", `${rev}:${path}`], { cwd: root2, stdio: "ignore" }).status === 0;
}
function defaultBaseRef() {
  const r = spawnSync3("git", ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { cwd: root2, encoding: "utf8" });
  if (r.status === 0 && r.stdout.trim()) return r.stdout.trim().replace(/^refs\/remotes\//, "");
  for (const b of ["origin/main", "origin/master"]) {
    if (spawnSync3("git", ["rev-parse", "--verify", "--quiet", b], { cwd: root2, stdio: "ignore" }).status === 0) return b;
  }
  throw new Error("cannot tell the default branch: pass --base <rev>");
}
function usesVitest() {
  if ([...headFiles].some((f) => /(^|\/)vitest(\.[\w-]+)?\.config\.[cm]?[jt]s$/.test(f) || /(^|\/)vitest\.workspace\.[cm]?[jt]s$/.test(f))) return true;
  return [...headFiles].filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes("node_modules/")).some((f) => /"vitest"\s*:/.test(git2(["show", `${head2}:${f}`])));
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
  if (existsAt(head2, "pnpm-lock.yaml")) return ["pnpm", ["install", "--frozen-lockfile", "--prefer-offline"]];
  if (existsAt(head2, "bun.lockb") || existsAt(head2, "bun.lock")) return ["bun", ["install", "--frozen-lockfile"]];
  if (existsAt(head2, "yarn.lock")) return ["yarn", ["install", "--frozen-lockfile"]];
  if (existsAt(head2, "package-lock.json")) return ["npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"]];
  return ["npm", ["install", "--no-audit", "--no-fund"]];
}
function addedLines(path) {
  if (!existsAt(base2, path)) return "all";
  const lines2 = /* @__PURE__ */ new Set();
  const diff2 = git2(["diff", "-U0", "--no-renames", base2, head2, "--", path]);
  for (const m of diff2.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count2 = m[2] === void 0 ? 1 : Number(m[2]);
    for (let l = start; l < start + count2; l++) lines2.add(l);
  }
  return lines2;
}
function assertSafeDatabaseUrl(url) {
  const host = new URL(url).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) {
    throw new Error(`refusing --database-url on host ${host}: use a local throwaway database`);
  }
  const envFile = join5(root2, ".env");
  if (existsSync4(envFile)) {
    const dev = /^DATABASE_URL\s*=\s*["']?([^"'\n]+)/m.exec(readFileSync5(envFile, "utf8"))?.[1];
    if (dev && dev.trim() === url.trim()) {
      throw new Error("refusing --database-url: it is the DATABASE_URL from your .env (dev/staging copy)");
    }
  }
}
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
    const config = vitestConfigFor(f, (p) => existsSync4(join5(wt, p)), cfg2) ?? "";
    groups.set(config, [...groups.get(config) ?? [], f]);
  }
  for (const [config, files] of groups) {
    const slug = (config || "default").replace(/[^\w.-]+/g, "_");
    const dir = config ? join5(wt, config, "..") : wt;
    const wrapper = join5(dir, `.review-wrapper-${slug}.mts`);
    writeFileSync3(
      wrapper,
      config ? `import { mergeConfig } from 'vitest/config'
import base from './${config.split("/").pop()}'
export default mergeConfig(base, { test: { includeTaskLocation: true } })
` : `import { defineConfig } from 'vitest/config'
export default defineConfig({ test: { includeTaskLocation: true } })
`
    );
    const out = join5(wt, `.review-${label}-${slug}.json`);
    console.log(`\u2192 vitest (${label}): ${files.length} file(s), ${config || "vitest defaults"}`);
    spawnSync3(execVitest[0], [...execVitest[1], "run", "--config", wrapper, "--reporter=json", `--outputFile=${out}`, ...files.map((f) => join5(wt, f))], {
      cwd: dir,
      env,
      stdio: "ignore",
      maxBuffer: 256 * 1024 * 1024
    });
    if (!existsSync4(out)) throw new Error(`vitest (${label}) produced no report \u2014 try --keep and run it by hand in ${wt}`);
    const json = JSON.parse(readFileSync5(out, "utf8"));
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
function notRunSection() {
  return (e2eTests.length ? `
## Not revert-checked: e2e (needs a running app; never run here)
${e2eTests.map((p) => `- \`${p}\``).join("\n")}
` : "") + (otherTests.length ? `
## Not revert-checked: not vitest (the revert check runs only vitest)
${otherTests.map((p) => `- \`${p}\``).join("\n")}
` : "");
}
var argv, flag, keep, databaseUrl, useDb, git2, root2, cfg2, base2, head2, outDir2, pr2, changed, sourcePaths, headFiles, vitestInRepo, isTestFile, testFiles, otherTests, runnable, e2eTests, schemaChanged, installCmd, installArgs, execVitest, wt, env, interrupt, isCrash, headRun, revertedRun, rows, headLoadErrors, count, pick, report, list;
var init_revert_check = __esm({
  "scripts/review/revert-check.ts"() {
    "use strict";
    init_cleanup();
    init_config();
    init_paths();
    argv = process.argv.slice(2);
    flag = (name2) => {
      const i = argv.indexOf(name2);
      return i >= 0 ? argv[i + 1] : void 0;
    };
    keep = argv.includes("--keep");
    databaseUrl = flag("--database-url");
    useDb = Boolean(databaseUrl);
    git2 = (args, cwd) => execFileSync4("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim();
    root2 = git2(["rev-parse", "--show-toplevel"]);
    cfg2 = loadConfig(root2);
    pr2 = argv[0] && /^\d+$/.test(argv[0]) ? argv[0] : void 0;
    if (pr2) {
      outDir2 = join5(root2, ".review", `pr-${pr2}`);
      const metaPath = join5(outDir2, "meta.json");
      if (!existsSync4(metaPath)) {
        console.error(`no ${metaPath} \u2014 run: reviewkit context ${pr2}`);
        process.exit(2);
      }
      ;
      ({ base: base2, head: head2 } = JSON.parse(readFileSync5(metaPath, "utf8")));
    } else {
      const h = flag("--head") ?? "HEAD";
      head2 = git2(["rev-parse", h]);
      base2 = git2(["merge-base", flag("--base") ?? defaultBaseRef(), head2]);
      outDir2 = join5(root2, ".review", `local-${head2.slice(0, 10)}`);
    }
    mkdirSync3(outDir2, { recursive: true });
    changed = git2(["diff", "--no-renames", "--name-only", base2, head2]).split("\n").filter(Boolean);
    sourcePaths = changed.filter((p) => classifyPath(p, cfg2) === "source");
    headFiles = new Set(git2(["ls-tree", "-r", "--name-only", head2]).split("\n"));
    vitestInRepo = usesVitest();
    isTestFile = (p) => classifyPath(p, cfg2) === "test" && existsAt(head2, p);
    testFiles = changed.filter((p) => isTestFile(p) && isVitestFile(p) && runnerFor(p) === "vitest");
    otherTests = changed.filter(
      (p) => isTestFile(p) && !testFiles.includes(p) && /(^|\/)(test_[^/]+\.py|[^/]+_test\.\w+|[^/]+_spec\.rb|[^/]+\.(test|spec)\.\w+)$/.test(p) && !/(^|\/)e2e\//.test(p)
    );
    runnable = testFiles;
    e2eTests = changed.filter((p) => /(^|\/)e2e\//.test(p) && /\.(test|spec)\./.test(p) && existsAt(head2, p));
    schemaChanged = changed.some((p) => /schema|migrations?\//i.test(p) && classifyPath(p, cfg2) !== "test");
    [installCmd, installArgs] = installCommand();
    execVitest = installCmd === "npm" ? ["npx", ["--no-install", "vitest"]] : installCmd === "bun" ? ["bunx", ["vitest"]] : [installCmd, ["exec", "vitest"]];
    if (sourcePaths.length === 0 || runnable.length === 0) {
      const why = sourcePaths.length === 0 ? "the PR changes no source files" : testFiles.length === 0 && otherTests.length ? `its changed tests aren't vitest (${otherTests.slice(0, 3).join(", ")}${otherTests.length > 3 ? ", \u2026" : ""})${vitestInRepo ? "" : " and the repo does not use vitest"}; the revert check only runs vitest` : "the PR changes no vitest files the review can run";
      const report2 = { base: base2, head: head2, applicable: false, reason: why, e2eTests, otherTests, cases: [] };
      writeFileSync3(join5(outDir2, "revert-check.json"), JSON.stringify(report2, null, 2) + "\n");
      writeFileSync3(join5(outDir2, "revert-check.md"), `# Revert check

Not applicable: ${why}.
` + notRunSection());
      console.log(`revert check not applicable: ${why}`);
      process.exit(0);
    }
    wt = join5(tmpdir2(), `${REVERT_WORKTREE_PREFIX}${head2.slice(0, 10)}`);
    if (existsSync4(wt)) {
      spawnSync3("git", ["worktree", "remove", "--force", wt], { cwd: root2 });
      rmSync3(wt, { recursive: true, force: true });
    }
    env = { ...process.env };
    delete env.DATABASE_URL;
    if (databaseUrl) {
      assertSafeDatabaseUrl(databaseUrl);
      env.DATABASE_URL = databaseUrl;
    }
    interrupt = () => {
      if (!keep) spawnSync3("git", ["worktree", "remove", "--force", wt], { cwd: root2 });
      process.exit(130);
    };
    process.on("SIGINT", interrupt);
    process.on("SIGTERM", interrupt);
    isCrash = (msg = "") => /is not a function|is not a constructor|Cannot find module|Failed to (load|resolve)|is not defined|does not provide an export|Cannot read propert(y|ies) of (undefined|null)|No ".+" export is defined/i.test(
      msg.split("\n")[0]
    );
    headRun = [];
    revertedRun = [];
    try {
      console.log(`worktree: ${wt}`);
      git2(["worktree", "add", "--detach", wt, head2], root2);
      step(`${installCmd} install`, installCmd, installArgs);
      headRun = runVitest("head");
      for (const p of sourcePaths) {
        if (existsAt(base2, p)) git2(["checkout", base2, "--", p], wt);
        else rmSync3(join5(wt, p), { force: true });
      }
      revertedRun = runVitest("reverted");
    } finally {
      if (!keep) {
        spawnSync3("git", ["worktree", "remove", "--force", wt], { cwd: root2 });
      }
    }
    rows = [];
    headLoadErrors = [];
    for (const hf of headRun) {
      if (hf.loadError) {
        headLoadErrors.push({ file: hf.file, error: hf.loadError });
        continue;
      }
      const added = addedLines(hf.file);
      const baseSource = added === "all" ? "" : git2(["show", `${base2}:${hf.file}`]);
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
    count = (v) => rows.filter((r) => r.verdict === v).length;
    pick = (v, isNew) => rows.filter((r) => r.verdict === v && (isNew === void 0 || r.isNew === isNew));
    report = {
      base: base2,
      head: head2,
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
    writeFileSync3(join5(outDir2, "revert-check.json"), JSON.stringify(report, null, 2) + "\n");
    list = (v, isNew) => pick(v, isNew).map((r) => `- \`${r.file}\` \u203A ${r.name}${r.evidence ? `
  > ${r.evidence.split("\n")[0].slice(0, 200)}` : ""}`).join("\n") || "_none_";
    writeFileSync3(
      join5(outDir2, "revert-check.md"),
      [
        `# Revert check \u2014 ${head2.slice(0, 10)} vs ${base2.slice(0, 10)}`,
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
\u2192 ${join5(outDir2, "revert-check.md")}`);
  }
});

// scripts/review/check-report.ts
var check_report_exports = {};
__export(check_report_exports, {
  REMOVED_VERDICTS: () => REMOVED_VERDICTS,
  main: () => main2,
  removedBehaviourVerdicts: () => removedBehaviourVerdicts,
  reportProblems: () => reportProblems
});
import { existsSync as existsSync5, readFileSync as readFileSync6 } from "node:fs";
import { join as join6 } from "node:path";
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
function reportProblems(report2, draftExists = () => true, opts = {}) {
  const problems = [];
  if (opts.explain !== void 0) {
    const rows2 = removedBehaviourVerdicts(opts.explain);
    const unknown = rows2.filter((r) => !r.known);
    if (unknown.length) {
      problems.push(
        `explain.md "Removed behaviour" has verdicts outside ${REMOVED_VERDICTS.join(" / ")}: ${unknown.map((r) => `"${r.verdict.slice(0, 40)}"`).join(", ")}. Fix explain.md first`
      );
    }
    const gaps = rows2.filter((r) => isGap(r.verdict)).length;
    const header = /Removed behaviour: (\d+) not fully replaced/.exec(report2);
    if (rows2.length && !header) {
      problems.push(`the header must say "Removed behaviour: ${gaps} not fully replaced" (from explain.md)`);
    } else if (header && Number(header[1]) !== gaps) {
      problems.push(`the header says ${header[1]} removed behaviour(s) not fully replaced, explain.md has ${gaps}`);
    }
    const counts = /^\*\*(\d+) blockers? · (\d+) should fix/m.exec(report2);
    if (gaps && counts && Number(counts[1]) + Number(counts[2]) === 0) {
      problems.push(
        `explain.md found ${gaps} removed behaviour(s) not fully replaced, but the report has no Blocker or Should fix. A gap the code shows is a finding, never only a "Check manually" item`
      );
    }
  }
  if (opts.final && /^\*\*Hand-off:\*\* pending/m.test(report2)) {
    problems.push(`the hand-off is still pending: merge the reviewer's checklist results ("## Checked by hand") and remove the "Hand-off: pending" line`);
  }
  if (!/^\*\*\d+ blockers? · \d+ should fix · \d+ test improvements? · \d+ follow-ups?\*\*/m.test(report2)) {
    problems.push('missing the verdict line ("**n blockers \xB7 n should fix \xB7 n test improvements \xB7 n follow-ups**: \u2026")');
  }
  const section = (heading) => {
    const m = new RegExp(`^## ${heading}\\s*$([\\s\\S]*?)(?=^## |^---|$(?![\\s\\S]))`, "m").exec(report2);
    return m ? m[1].trim() : void 0;
  };
  const what = section("What this PR does");
  if (what === void 0) problems.push('missing "## What this PR does"');
  else if (!/^- \S/m.test(what)) problems.push('"## What this PR does" has no bullets');
  const how = section("How it's built");
  if (how === void 0) problems.push(`missing "## How it's built"`);
  else {
    const rows2 = how.split("\n").filter((line) => /^\|/.test(line)).slice(2);
    if (!rows2.length) problems.push(`"## How it's built" has no table rows`);
    rows2.forEach((row, i) => {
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
  if (/<[a-z0-9][^<>\n]*>/i.test(report2.replace(/`[^`]*`/g, "").replace(/<br\s*\/?\s*>/gi, ""))) {
    problems.push("still contains template placeholders like <finding>");
  }
  const deleted = [...new Set(report2.match(DELETED_FILES) ?? [])];
  if (deleted.length) {
    problems.push(`points at files the trim deletes: ${deleted.join(", ")}. Put what matters in the report itself`);
  }
  const planId = PLAN_ID.exec(report2.replace(/`[^`]*`/g, ""));
  if (planId) problems.push(`uses plan case IDs like "${planId[0]}", which mean nothing once plan.md is gone. Describe the case`);
  for (const m of report2.matchAll(/issues\/([\w.-]+\.md)/g)) {
    if (!draftExists(m[1])) problems.push(`names issues/${m[1]}, which doesn't exist. Use the filed issue's URL`);
  }
  return problems;
}
function main2() {
  const pr3 = process.argv[2];
  const file = join6(process.cwd(), ".review", `pr-${pr3}`, "report.md");
  if (!pr3 || !existsSync5(file)) {
    console.error(`no report at ${file}`);
    process.exit(2);
  }
  const ws = join6(file, "..");
  if (process.argv.includes("--head")) {
    const stale2 = reportHeadProblem(ws);
    if (stale2) {
      console.error(`report.md is stale: ${stale2}`);
      process.exit(1);
    }
    console.log("report.md is for this head");
    process.exit(0);
  }
  const final = process.argv.includes("--final");
  const trivial = process.argv.includes("--trivial");
  const explainFile = join6(ws, "explain.md");
  const problems = trivial ? readFileSync6(file, "utf8").trim() ? [] : ["report.md is empty"] : reportProblems(readFileSync6(file, "utf8"), (name2) => existsSync5(join6(ws, "issues", name2)), {
    final,
    // explain.md is deleted by the trim; once it's gone, the check has already run.
    explain: existsSync5(explainFile) ? readFileSync6(explainFile, "utf8") : void 0
  });
  const stale = final ? reportHeadProblem(ws) : null;
  if (stale) problems.unshift(stale);
  if (problems.length) {
    console.error(`report.md is incomplete:
${problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
  const refused = final ? null : bindReport(ws);
  if (refused) {
    console.error(`report.md is stale: ${refused}`);
    process.exit(1);
  }
  console.log("report.md ok");
}
var DELETED_FILES, PLAN_ID, REMOVED_VERDICTS, isGap;
var init_check_report = __esm({
  "scripts/review/check-report.ts"() {
    "use strict";
    init_history();
    DELETED_FILES = /\b(?:plan|explain|nearby|audit|execute|checklist|signals|callers|intent|files)\.md\b|\brevert-check\.(?:md|json)\b|\b(?:source|tests)\.diff\b|\bmeta\.json\b/g;
    PLAN_ID = /(?<![\w/.-])P\d{1,2}(?![\w])/;
    REMOVED_VERDICTS = ["Replaced", "Fewer situations", "Dropped on purpose", "Dropped, not explained", "Mechanical"];
    isGap = (v) => v === "Fewer situations" || v === "Dropped, not explained";
  }
});

// scripts/review/purge.ts
var purge_exports = {};
import { execFileSync as execFileSync5, spawnSync as spawnSync4 } from "node:child_process";
import { existsSync as existsSync6, readdirSync as readdirSync3, readFileSync as readFileSync7, rmSync as rmSync4 } from "node:fs";
import { tmpdir as tmpdir3 } from "node:os";
import { join as join7 } from "node:path";
var dryRun, git3, root3, isOurs, worktrees, tempWorktrees, tempEntries, workspaces, appPids, refs, unfiled, plan, total, failures, attempt;
var init_purge = __esm({
  "scripts/review/purge.ts"() {
    "use strict";
    init_cleanup();
    dryRun = process.argv.includes("--dry-run");
    git3 = (args, cwd) => execFileSync5("git", args, { cwd, encoding: "utf8" }).trim();
    root3 = git3(["rev-parse", "--show-toplevel"]);
    isOurs = (name2) => name2.startsWith(REVERT_WORKTREE_PREFIX) || name2.startsWith(APP_WORKTREE_PREFIX);
    worktrees = git3(["worktree", "list", "--porcelain"], root3).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice("worktree ".length));
    tempWorktrees = worktrees.filter((p) => isOurs(p.slice(p.lastIndexOf("/") + 1)));
    tempEntries = existsSync6(tmpdir3()) ? readdirSync3(tmpdir3()).filter(isOurs).map((n) => join7(tmpdir3(), n)) : [];
    workspaces = worktrees.map((wt2) => join7(wt2, ".review")).filter(existsSync6);
    appPids = workspaces.flatMap((ws) => readdirSync3(ws).map((d) => join7(ws, d, "app.pids")).filter(existsSync6));
    refs = git3(["for-each-ref", "--format=%(refname)", "refs/review/"], root3).split("\n").filter(Boolean);
    unfiled = workspaces.flatMap(
      (ws) => readdirSync3(ws).filter((d) => existsSync6(join7(ws, d, "issues"))).flatMap((d) => {
        const dir = join7(ws, d, "issues");
        const drafts = Object.fromEntries(readdirSync3(dir).filter((f) => f.endsWith(".md")).map((f) => [f, readFileSync7(join7(dir, f), "utf8")]));
        return unfiledDrafts(drafts).map((f) => `${d}/issues/${f}`);
      })
    );
    plan = [
      ["local app processes", appPids],
      ["temp worktrees", [.../* @__PURE__ */ new Set([...tempWorktrees, ...tempEntries])]],
      ["review workspaces", workspaces.map((ws) => `${ws} (${readdirSync3(ws).join(", ") || "empty"})`)],
      ["review refs", refs]
    ];
    total = plan.reduce((n, [, items]) => n + items.length, 0);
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
    failures = [];
    attempt = (what, fn) => {
      try {
        fn();
      } catch (e) {
        failures.push(`${what}: ${e instanceof Error ? e.message.split("\n")[0] : e}`);
      }
    };
    for (const p of appPids) attempt(p, () => stopPids(p, () => {
    }));
    for (const wt2 of tempWorktrees) attempt(`worktree ${wt2}`, () => spawnSync4("git", ["worktree", "remove", "--force", wt2], { cwd: root3, stdio: "ignore" }));
    attempt("git worktree prune", () => git3(["worktree", "prune"], root3));
    for (const p of tempEntries) attempt(p, () => rmSync4(p, { recursive: true, force: true }));
    for (const r of refs) attempt(`ref ${r}`, () => git3(["update-ref", "-d", r], root3));
    for (const ws of workspaces) attempt(ws, () => rmSync4(ws, { recursive: true, force: true }));
    if (failures.length) {
      console.error(`
purge incomplete; these failed (rerun to retry):
${failures.map((f) => `  - ${f}`).join("\n")}`);
      process.exit(1);
    }
    console.log("\npurged");
  }
});

// scripts/review/settings.ts
var settings_exports = {};
__export(settings_exports, {
  DEFAULT_SETTINGS: () => DEFAULT_SETTINGS,
  configDir: () => configDir,
  effectiveStages: () => effectiveStages,
  loadSettings: () => loadSettings,
  main: () => main3,
  mergeSettings: () => mergeSettings,
  settingsPath: () => settingsPath
});
import { existsSync as existsSync7, readFileSync as readFileSync8 } from "node:fs";
import { homedir } from "node:os";
import { join as join8 } from "node:path";
import { execFileSync as execFileSync6 } from "node:child_process";
function configDir(env2 = process.env) {
  if (env2.REVIEWKIT_CONFIG_DIR) return env2.REVIEWKIT_CONFIG_DIR;
  return join8(env2.XDG_CONFIG_HOME || join8(homedir(), ".config"), "reviewkit");
}
function mergeSettings(partial) {
  return {
    subagents: partial.subagents ?? DEFAULT_SETTINGS.subagents,
    stages: { ...DEFAULT_SETTINGS.stages, ...partial.stages }
  };
}
function loadSettings(env2 = process.env) {
  const file = settingsPath(env2);
  if (!existsSync7(file)) return DEFAULT_SETTINGS;
  try {
    return mergeSettings(JSON.parse(readFileSync8(file, "utf8")));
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
function main3() {
  let root4;
  try {
    root4 = execFileSync6("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    root4 = void 0;
  }
  console.log(JSON.stringify({ settingsFile: settingsPath(), ...effectiveStages(loadSettings(), root4 ? projectRunsApp(root4) : false) }, null, 2));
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
    settingsPath = (env2 = process.env) => join8(configDir(env2), "settings.json");
  }
});

// scripts/review/check-config.ts
var check_config_exports = {};
__export(check_config_exports, {
  inspect: () => inspect,
  main: () => main4,
  validateShape: () => validateShape
});
import { execFileSync as execFileSync7 } from "node:child_process";
import { existsSync as existsSync8, readFileSync as readFileSync9 } from "node:fs";
import { join as join9 } from "node:path";
function validateShape(raw) {
  const errors = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ["the config must be a JSON object"];
  const c = raw;
  const regex = (where, value) => {
    if (typeof value !== "string") return errors.push(`${where} must be a string (a regex)`);
    try {
      new RegExp(value);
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
function inspect(files, cfg3, raw) {
  const kinds = Object.fromEntries(["source", "test", "generated", "docs", "config"].map((k) => [k, { count: 0, samples: [] }]));
  const warnings = [];
  const testLikeSource = [];
  const handWrittenGenerated = [];
  for (const f of files) {
    const kind = classifyPath(f, cfg3);
    kinds[kind].count++;
    if (kinds[kind].samples.length < 5) kinds[kind].samples.push(f);
    if (kind === "source" && LOOKS_LIKE_TEST.test(f)) testLikeSource.push(f);
    if (kind === "generated" && !LOOKS_GENERATED_BY_DEFAULT.test(f)) handWrittenGenerated.push(f);
  }
  const list2 = (xs) => xs.slice(0, 8).join(", ") + (xs.length > 8 ? `, +${xs.length - 8} more` : "");
  if (testLikeSource.length)
    warnings.push(`${testLikeSource.length} file(s) look like tests or test helpers but are classed as source, so the planner reads them and the revert check reverts them: ${list2(testLikeSource)}. If they are, add a pattern to paths.test.`);
  if (handWrittenGenerated.length)
    warnings.push(`${handWrittenGenerated.length} file(s) are classed as generated by the config, so no stage sees their diff: ${list2(handWrittenGenerated)}. Make sure nobody writes them by hand.`);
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
function main4() {
  const argv2 = process.argv.slice(2);
  const asJson = argv2.includes("--json");
  const i = argv2.indexOf("--config");
  const root4 = execFileSync7("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  ensureReviewDirExcluded(root4);
  const file = i >= 0 ? argv2[i + 1] : join9(root4, CONFIG_PATH);
  const report2 = { configFile: existsSync8(file) ? file : null, errors: [], warnings: [], kinds: {} };
  let raw = null;
  if (report2.configFile) {
    try {
      raw = JSON.parse(readFileSync9(file, "utf8"));
      report2.errors = validateShape(raw);
    } catch (e) {
      report2.errors = [`not valid JSON: ${e.message}`];
    }
  }
  if (!report2.errors.length) {
    const files = execFileSync7("git", ["ls-files"], { cwd: root4, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).split("\n").filter(Boolean);
    const cfg3 = raw ? mergeConfig(raw) : DEFAULT_CONFIG;
    Object.assign(report2, inspect(files, cfg3, raw));
  }
  const n = argv2.indexOf("--notes");
  const notes2 = n >= 0 ? argv2[n + 1] : join9(root4, PROJECT_NOTES_PATH);
  if (existsSync8(notes2)) report2.errors.push(...riskPathRules(readFileSync9(notes2, "utf8")).errors.map((e) => `${notes2} ${e}`));
  if (asJson) console.log(JSON.stringify(report2, null, 2));
  else {
    console.log(report2.configFile ? `config: ${report2.configFile}` : `no ${CONFIG_PATH}: showing what the defaults make of this repository`);
    for (const e of report2.errors) console.log(`error: ${e}`);
    if (report2.kinds.source) {
      for (const [k, v] of Object.entries(report2.kinds)) console.log(`${k.padEnd(9)} ${String(v.count).padStart(6)}  ${v.samples.join(", ")}`);
      for (const w of report2.warnings) console.log(`warning: ${w}`);
      if (!report2.warnings.length) console.log("no warnings");
    }
  }
  process.exit(report2.errors.length ? 1 : 0);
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

// scripts/review/usage.ts
var usage_exports = {};
__export(usage_exports, {
  STAGES: () => STAGES,
  claudeLogCwd: () => claudeLogCwd,
  claudeProjectDir: () => claudeProjectDir,
  explainUsage: () => explainUsage,
  findLogs: () => findLogs,
  formatLine: () => formatLine,
  formatTable: () => formatTable,
  formatTokens: () => formatTokens,
  inputOf: () => inputOf,
  main: () => main5,
  parseClaudeLog: () => parseClaudeLog,
  parseCodexLog: () => parseCodexLog,
  stageMarker: () => stageMarker,
  summarize: () => summarize
});
import { execFileSync as execFileSync8 } from "node:child_process";
import { existsSync as existsSync9, readdirSync as readdirSync4, readFileSync as readFileSync10, statSync as statSync2 } from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join10 } from "node:path";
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
      const now = { input: num(t.input_tokens), cached: num(t.cached_input_tokens), output: num(t.output_tokens) };
      const step2 = {
        input: Math.max(0, now.input - last.input),
        cached: Math.max(0, now.cached - last.cached),
        output: Math.max(0, now.output - last.output)
      };
      last = now;
      if (!step2.input && !step2.output) continue;
      const cacheRead = Math.min(step2.cached, step2.input);
      events.push({ kind: "usage", ts, model, tokens: { input: step2.input - cacheRead, cacheWrite: 0, cacheRead, output: step2.output } });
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
function explicitStage(text, pr3) {
  return new RegExp(`reviewkit\\s+stage\\s+${pr3}\\s+(plan|explain|audit|execute|nearby|report|handoff|finish)(?=\\s|["']|$)`).exec(text)?.[1];
}
function stageMarker(text, pr3) {
  const explicit = explicitStage(text, pr3);
  if (explicit) return explicit;
  const skill = text.match(/skills\/review-(plan|explain|nearby|audit|execute|handoff)\/SKILL\.md/);
  if (skill) return skill[1];
  const n = `${pr3}(?!\\d)`;
  if (new RegExp(`check-report\\s+${n}[^"\\n]*--final`).test(text)) return "finish";
  if (new RegExp(`cleanup\\s+${n}`).test(text)) return "finish";
  if (new RegExp(`check-report\\s+${n}(?!\\s+--head)`).test(text)) return "report";
  return null;
}
function summarize(streams, pr3) {
  const contextOf = contextCall(pr3);
  const isContext = { test: (text, e) => contextOf.test(text) && !(e?.kind === "call" && NOTHING_NEW.test(e.result ?? "")) };
  const touchesPr = touches(pr3);
  const closesPr = new RegExp(`reviewkit\\s+cleanup\\s+${pr3}(?!\\d)`);
  let start = "";
  for (const s of streams)
    for (const e of s.events) if (e.kind === "call" && isContext.test(e.text, e) && e.ts > start) start = e.ts;
  if (!start) return null;
  const isFinish = finishOf(pr3);
  const joins = (e) => e.ts >= start && (e.kind === "call" && (isContext.test(e.text, e) || isFinish.call.test(e.text)) || e.kind === "prompt" && isFinish.prompt.test(e.text));
  const joined = /* @__PURE__ */ new Map();
  for (const s of streams) {
    const e = s.events.find(joins);
    const was = joined.get(s.session);
    if (e && (was === void 0 || e.ts < was)) joined.set(s.session, e.ts);
  }
  const rows2 = /* @__PURE__ */ new Map();
  const sessions = { claude: 0, codex: 0 };
  const count2 = (stage, e) => {
    const key = `${stage}\0${e.model}`;
    let r = rows2.get(key);
    if (!r) rows2.set(key, r = { stage, model: e.model, calls: 0, tokens: zero() });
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
      const next = s.events.findIndex((e, i) => i > closed && e.kind === "prompt");
      if (next >= 0) to = next;
    }
    const other = s.events.findIndex((e, i) => {
      if (i <= anchor || i >= to || e.kind !== "call" || NOTHING_NEW.test(e.result ?? "")) return false;
      const m = e.text.match(otherContext);
      return m !== null && Number(m[1]) !== pr3;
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
    const main6 = s.events.some((e) => e.kind === "call" && isContext.test(e.text, e) && e.ts === start);
    let stage = main6 ? "setup" : null;
    let rank = stage === null ? -1 : RANK[stage];
    const before = [];
    let used = false;
    const events = s.events.slice(from, to);
    const explicitTracking = events.some((event) => {
      if (event.kind !== "call") return false;
      const marker = explicitStage(event.text, pr3);
      return marker !== void 0 && marker !== "nearby" && marker !== "report";
    });
    const move = (event) => {
      const explicit = explicitStage(event.text, pr3);
      if (explicit && event.result?.includes("reviewkit stage refused:")) return;
      const next = explicitTracking ? explicit : stageMarker(event.text, pr3);
      const lateNearby = explicit === "nearby" && rank < RANK.report;
      if (next && (RANK[next] > rank || lateNearby)) {
        if (stage === null) before.splice(0).forEach((u) => count2(next, u));
        stage = next;
        rank = Math.max(rank, RANK[next]);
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
        else count2(stage, e);
      }
    }
    before.forEach((u) => count2("other", u));
    if (used) sessions[s.tool]++;
  }
  const list2 = [...rows2.values()].sort((a, b) => RANK[a.stage] - RANK[b.stage] || a.model.localeCompare(b.model));
  const total2 = { calls: 0, tokens: zero() };
  for (const r of list2) {
    total2.calls += r.calls;
    add(total2.tokens, r.tokens);
  }
  return { pr: pr3, start, sessions, rows: list2, total: total2 };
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
  const head3 = ["stage", "model", "calls", "input", "uncached", "cache write", "cache read", "output"];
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
  const body2 = s.rows.map((r) => row(r.stage, r.model, r.calls, r.tokens));
  const total2 = row("total", "", s.total.calls, s.total.tokens);
  const all = [head3, ...body2, total2];
  const width = head3.map((_, i) => Math.max(...all.map((r) => r[i].length)));
  const fmt = (r) => r.map((c2, i) => i >= 2 ? c2.padStart(width[i]) : c2.padEnd(width[i])).join("  ").trimEnd();
  const who = [s.sessions.claude && `${s.sessions.claude} Claude Code`, s.sessions.codex && `${s.sessions.codex} Codex`].filter(Boolean).join(", ");
  return [
    `PR #${s.pr} review since ${s.start} (${who} session log${s.sessions.claude + s.sessions.codex === 1 ? "" : "s"})`,
    "",
    fmt(head3),
    ...body2.map(fmt),
    fmt(total2),
    "",
    `${explainUsage(s, c).join("; ")}.`.replace(/^./, (x) => x.toUpperCase()),
    `input = everything the model read, cached re-reads included. ${TOKEN_NOTE} Stages are approximate: explicit markers indicate stage transitions in new reviews.`
  ].join("\n");
}
function walk(dir, keep2, since, out = []) {
  let names;
  try {
    names = readdirSync4(dir);
  } catch {
    return out;
  }
  for (const name2 of names) {
    const p = join10(dir, name2);
    let st;
    try {
      st = statSync2(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(p, keep2, since, out);
    else if (keep2(p) && st.mtimeMs >= since) out.push(p);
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
function findLogs(repoRoot, since, env2 = process.env) {
  const claudeRoot = join10(env2.CLAUDE_CONFIG_DIR || join10(homedir2(), ".claude"), "projects");
  const prefix = claudeProjectDir(repoRoot);
  const candidates = [];
  if (existsSync9(claudeRoot)) {
    for (const name2 of readdirSync4(claudeRoot)) {
      if (name2 === prefix || name2.startsWith(`${prefix}-`)) walk(join10(claudeRoot, name2), (p) => p.endsWith(".jsonl"), since, candidates);
    }
  }
  const claude = candidates.filter((p) => inRepo(claudeLogCwd(readFileSync10(p, "utf8")), repoRoot));
  const codexRoot = join10(env2.CODEX_HOME || join10(homedir2(), ".codex"), "sessions");
  const codex = walk(codexRoot, (p) => /rollout-.*\.jsonl$/.test(p), since, []).filter((p) => {
    const first = readFileSync10(p, "utf8").split("\n", 1)[0];
    try {
      return inRepo(JSON.parse(first)?.payload?.cwd, repoRoot);
    } catch {
      return false;
    }
  });
  return { claude, codex };
}
function main5() {
  const args = process.argv.slice(2);
  const pr3 = Number(args.find((a) => /^\d+$/.test(a)));
  if (!pr3) {
    console.error("usage: reviewkit usage <pr> [--line | --json] [--record]");
    process.exit(2);
  }
  const root4 = execFileSync8("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const meta = join10(root4, ".review", `pr-${pr3}`, "meta.json");
  const DAY = 24 * 60 * 60 * 1e3;
  const since = existsSync9(meta) ? statSync2(meta).mtimeMs - DAY : Date.now() - 30 * DAY;
  const logs = findLogs(root4, since);
  const streams = [
    ...logs.claude.flatMap((p) => parseClaudeLog(readFileSync10(p, "utf8"), p)),
    ...logs.codex.map((p) => parseCodexLog(readFileSync10(p, "utf8"), p))
  ];
  const summary = summarize(streams, pr3);
  if (!summary) {
    console.error(
      `reviewkit usage: no session log ran "reviewkit context ${pr3}" in ${root4} (read ${logs.claude.length} Claude Code and ${logs.codex.length} Codex logs)`
    );
    process.exit(1);
  }
  const workspace = readJson(meta);
  if (args.includes("--record")) {
    if (workspace?.depth && workspace.diffBytes !== void 0 && !workspace.incremental) {
      writeJson(join10(root4, ".review", `pr-${pr3}`, CURRENT_USAGE), {
        level: workspace.depth.level,
        diffBytes: workspace.diffBytes,
        inputTokens: inputOf(summary.total.tokens)
      });
    }
  }
  const own = readJson(join10(root4, ".review", `pr-${pr3}`, REVIEW_SNAPSHOT))?.usage;
  const level = workspace?.depth?.level ?? own?.level;
  const diffBytes2 = workspace?.diffBytes ?? own?.diffBytes;
  const comparison = level && diffBytes2 !== void 0 ? { level, diffBytes: diffBytes2, history: usageHistory(join10(root4, ".review"), pr3), estimate: workspace?.estimate } : void 0;
  if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
  else if (args.includes("--line")) console.log(formatLine(summary, comparison));
  else console.log(formatTable(summary, comparison));
}
var STAGES, zero, add, inputOf, num, RANK, NOTHING_NEW, contextCall, otherContext, finishOf, touches, pct, claudeProjectDir, inRepo;
var init_usage = __esm({
  "scripts/review/usage.ts"() {
    "use strict";
    init_history();
    init_depth();
    STAGES = ["setup", "plan", "explain", "nearby", "audit", "execute", "report", "handoff", "finish", "other"];
    zero = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
    add = (a, b) => {
      a.input += b.input;
      a.cacheWrite += b.cacheWrite;
      a.cacheRead += b.cacheRead;
      a.output += b.output;
    };
    inputOf = (t) => t.input + t.cacheWrite + t.cacheRead;
    num = (x) => typeof x === "number" && Number.isFinite(x) ? x : 0;
    RANK = Object.fromEntries(STAGES.map((s, i) => [s, i]));
    NOTHING_NEW = /has no commits since the last completed review/;
    contextCall = (pr3) => new RegExp(`reviewkit\\s+context\\s+${pr3}(?!\\d)|review/context\\.ts\\s+${pr3}(?!\\d)`);
    otherContext = /reviewkit\s+context\s+(\d+)/;
    finishOf = (pr3) => ({
      // Claude Code logs a slash command as `<command-name>/review-pr</command-name>\n<command-args>7 --finish</command-args>`.
      prompt: new RegExp(`review(?:-pr)?\\b[\\s\\S]{0,60}?\\b${pr3}(?!\\d)[^\\n]{0,40}?--finish`),
      call: new RegExp(`reviewkit\\s+check-report\\s+${pr3}(?!\\d)[^"\\n]*--final`)
    });
    touches = (pr3) => new RegExp(`\\.review/pr-${pr3}(?!\\d)|reviewkit\\s+[a-z-]+\\s+${pr3}(?!\\d)`);
    pct = (part, whole) => whole ? `${Math.round(part / whole * 100)}%` : "0%";
    claudeProjectDir = (repoRoot) => repoRoot.replace(/[^a-zA-Z0-9]/g, "-");
    inRepo = (cwd, repoRoot) => typeof cwd === "string" && (cwd === repoRoot || cwd.startsWith(`${repoRoot}/`));
  }
});

// scripts/review/cli.ts
var COMMANDS = {
  context: () => Promise.resolve().then(() => (init_context(), context_exports)),
  "revert-check": () => Promise.resolve().then(() => (init_revert_check(), revert_check_exports)),
  "check-report": () => Promise.resolve().then(() => (init_check_report(), check_report_exports)),
  cleanup: () => Promise.resolve().then(() => (init_cleanup(), cleanup_exports)),
  purge: () => Promise.resolve().then(() => (init_purge(), purge_exports)),
  settings: () => Promise.resolve().then(() => (init_settings(), settings_exports)),
  "check-config": () => Promise.resolve().then(() => (init_check_config(), check_config_exports)),
  usage: () => Promise.resolve().then(() => (init_usage(), usage_exports))
};
var name = process.argv[2];
var load = name !== void 0 && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : void 0;
if (!load) {
  console.error(`reviewkit: unknown command '${name ?? ""}' (reviewkit help)`);
  process.exit(2);
}
process.argv.splice(2, 1);
load().then((command) => command.main?.()).catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
