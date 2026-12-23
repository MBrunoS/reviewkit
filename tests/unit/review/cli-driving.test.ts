import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_SETTINGS } from '../../../scripts/review/settings'
import { acknowledgePrCode } from '../../../scripts/review/pr-code-consent'
import { processesLeftIn } from './processes'
import { getRun } from '../../../scripts/review/run-records'
import { stageStep } from '../../../scripts/review/run-lifecycle'
import { useCliRepo, clone, repo, tmp, env, invoke, run, finding, openState, seed, step, taskCommit, git, commit, artifact, mockPr } from './cli-harness'

useCliRepo()

describe('driving a review', () => {
  const githubEnv = [
    'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'SSH_AUTH_SOCK',
    'GITHUB_ENV', 'GITHUB_OUTPUT', 'GITHUB_PATH', 'GITHUB_STATE', 'GITHUB_STEP_SUMMARY', 'GITHUB_EVENT_PATH',
    'ACTIONS_RUNTIME_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN', 'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_RESULTS_URL',
  ]
  const claudeAuth = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']
  const codexAuth = ['CODEX_API_KEY', 'OPENAI_API_KEY']
  const shellSecrets = ['SERVICE_PASSWORD', 'SERVICE_SECRET', 'SERVICE_TOKEN_FILE']

  /** The stage each agent session was started for, in order: `all` for a single-session launch. */
  const stagesLaunched = () => readFileSync(env.REVIEWKIT_TEST_LAUNCHES + '.stages', 'utf8').trim().split('\n')
  /** The <cli> each agent session bound from its prompt, without repeats: every stage session binds the same one. */
  const cliBindings = () => [...new Set(readFileSync(env.REVIEWKIT_TEST_CLI_LOG!, 'utf8').trim().split('\n'))]
  /** Every session's environment check, which must agree. */
  const agentEnv = () => {
    const lines = readFileSync(env.REVIEWKIT_TEST_ENV_LOG!, 'utf8').trim().split('\n')
    expect(new Set(lines).size, 'every stage session gets the same environment').toBe(1)
    return JSON.parse(lines[0])
  }

  function prepare(host: 'claude' | 'codex', complete = true) {
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Base')
    // The fake agent goes from audit straight to the report.
    expect(invoke(['settings', 'set', '--json'], '{"stages":{"nearby":false}}').status).toBe(0)
    const mock = mockPr(`case "$1:$2" in
      api:*) cat "$REVIEWKIT_TEST_PR_LIST" ;;
      pr:list) [ ! -f "$REVIEWKIT_TEST_CLOSED" ] && printf '7\\n'; exit 0 ;;
      *)
        if [ -n "${'${REVIEWKIT_TEST_RACE:-}'}" ]; then
          touch "$REVIEWKIT_TEST_RACE/$REVIEWKIT_TEST_WORKER"
          for i in $(seq 1 100); do
            [ ! -f "$REVIEWKIT_TEST_RACE/first" ] || [ ! -f "$REVIEWKIT_TEST_RACE/second" ] || break
            sleep 0.02
          done
        fi
        cat "$REVIEWKIT_TEST_PR" ;;
    esac`)
    git('remote', 'set-url', 'origin', repo)
    function publish(head: string) {
      mock(head, '')
      writeFileSync(join(repo, 'prs.json'), JSON.stringify([[{
        number: 7, head: { sha: head }, labels: [{ name: 'agent' }], user: { login: 'test' },
      }]]))
    }
    const head = taskCommit(2)
    publish(head)
    const commands = complete ? `
run="$REVIEWKIT_HEADLESS_RUN"
# A Standard or Lite launch starts one session per stage (explain and plan share one at Standard): do only the pinned ones.
pinned="${'\${REVIEWKIT_HEADLESS_STAGE:-}'}"
printf '%s\n' "${'\${pinned:-all}'}" >> "$REVIEWKIT_TEST_LAUNCHES.stages"
stages="plan explain audit execute"
# A Lite run skipped every analysis stage: its one pass is the report.
if "$cli" status "$run" --json | grep -q '"reason": *"Lite"'; then stages=""; fi
for stage in $stages; do
  if [ -n "$pinned" ]; then case ",$pinned," in *",$stage,"*) ;; *) continue ;; esac; fi
  if [ "$stage" = plan ] && [ "${'\${REVIEWKIT_TEST_KEEP_PLAN:-}'}" = 1 ]; then continue; fi
  if [ "$stage" = audit ] && [ -n "${'\${REVIEWKIT_TEST_PAUSE_AFTER_PLAN:-}'}" ]; then
    touch "$REVIEWKIT_TEST_PAUSE_AFTER_PLAN"
    exec sleep 30
  fi
  "$cli" stage begin "$run" "$stage"
  "$cli" evidence list "$run" --stage "$stage" --json > /dev/null
  if [ "$stage" = execute ]; then
    # As an agent starts an app from the notes: in the worktree the launcher prepared, in a daemon of its own that outlives the session.
    app=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("app-preparation.json", "utf8")).path)')
    (cd "$app" && setsid sleep 300 > /dev/null 2>&1 &)
    printf '%s\n' "$app" > "$REVIEWKIT_TEST_LAUNCHES.app"
  fi
  if [ "$stage" = explain ]; then
    printf '{"kind":"source","stage":"explain","path":"src/task.ts","startLine":2,"endLine":2}' | "$cli" evidence add "$run" --json > /dev/null
  fi
  if [ "$stage" = audit ]; then
    printf '{"kind":"unchecked","stage":"audit","what":"running the tests","reason":"headless"}' | "$cli" evidence add "$run" --json > /dev/null
  fi
  if [ "$stage" = explain ]; then printf '## What the diff does\n\nTest stage\n' > "$stage.md"; else printf 'Test stage\n' > "$stage.md"; fi
  "$cli" stage done "$run" "$stage"
done
if [ -n "$pinned" ] && [ "$pinned" != report ]; then exit 0; fi
if [ -n "${'${REVIEWKIT_TEST_SUBMIT:-}'}" ]; then
  # As a real agent does: claim the report with work, submit it with submit.
  "$cli" work "$run" --host "${host}" --stage report > claim.json
  attempt=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("claim.json", "utf8")).attempt)')
  printf '{"trivial":"Trivial: fixture"}\n' > report-prose.json
  "$cli" report "$run"
  "$cli" submit "$run" report --attempt "$attempt" --host "${host}" > "$REVIEWKIT_TEST_SUBMIT"
else
"$cli" stage begin "$run" report
if [ -n "${'${REVIEWKIT_TEST_PROSE:-}'}" ]; then cp "$REVIEWKIT_TEST_PROSE" report-prose.json; else printf '{"trivial":"Trivial: fixture"}\n' > report-prose.json; fi
"$cli" report "$run"
"$cli" stage done "$run" report
fi
if [ -n "${'${REVIEWKIT_TEST_CORRUPT:-}'}" ]; then rm review.json; fi
if [ -n "${'${REVIEWKIT_TEST_PAUSE:-}'}" ]; then
  touch "$REVIEWKIT_TEST_PAUSE.ready"
  for i in $(seq 1 200); do
    [ ! -f "$REVIEWKIT_TEST_PAUSE.release" ] || break
    sleep 0.05
  done
fi
` : 'exit 0'
    const envCheck = join(repo, 'tools', 'env-check.cjs')
    writeFileSync(envCheck, `
const { execFileSync } = require('node:child_process')
const { appendFileSync } = require('node:fs')
const { matchesGlob } = require('node:path')
const [, , host, ...args] = process.argv
const keys = ${JSON.stringify([...githubEnv, ...claudeAuth, ...codexAuth, ...shellSecrets, 'REVIEWKIT_HEADLESS_RUN'])}
const present = keys.filter(key => process.env[key] !== undefined)
let shell
if (host === 'codex') {
  const prefix = 'shell_environment_policy.exclude='
  const exclude = JSON.parse(args.find(arg => arg.startsWith(prefix)).slice(prefix.length))
  const shellEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !exclude.some(pattern => matchesGlob(key, pattern))))
  const script = 'console.log(JSON.stringify(JSON.parse(process.argv[1]).filter(key => process.env[key] !== undefined)))'
  shell = JSON.parse(execFileSync(process.execPath, ['-e', script, JSON.stringify(keys)], { env: shellEnv, encoding: 'utf8' }))
}
appendFileSync(process.env.REVIEWKIT_TEST_ENV_LOG, JSON.stringify({ present, shell }) + '\\n')
`)
    writeFileSync(join(repo, 'tools', host), `#!/bin/sh
set -eu
if read -r line; then exit 3; fi
node "$REVIEWKIT_TEST_ENV_CHECK" "${host}" "$@"
printf '%s\n' "$*" >> "$REVIEWKIT_TEST_LAUNCHES"
# Like a real agent, call the CLI the prompt (always the last argument) binds, from a login
# shell whose profile puts another installation first on PATH.
for prompt; do :; done
cli=$(node -e 'const m = process.argv[1].match(/^Bind <cli> to (".*?"), quoted/m); console.log(m ? JSON.parse(m[1]) : "reviewkit")' "$prompt")
printf '%s\n' "$cli" >> "$REVIEWKIT_TEST_CLI_LOG"
PATH="$REVIEWKIT_TEST_IMPOSTOR:$PATH"
${commands}
`, { mode: 0o755 })
    const impostor = join(repo, 'impostor')
    mkdirSync(impostor)
    writeFileSync(join(impostor, 'reviewkit'), `#!/bin/sh\ntouch "${join(repo, 'impostor-ran')}"\nprintf 'schema 20, and this ReviewKit uses 19\\n' >&2\nexit 1\n`, { mode: 0o755 })
    env.REVIEWKIT_TEST_IMPOSTOR = impostor
    env.REVIEWKIT_TEST_CLI_LOG = join(repo, 'agent-cli')
    env.REVIEWKIT_TEST_CLI = join(clone, 'bin', 'reviewkit')
    env.REVIEWKIT_TEST_LAUNCHES = join(repo, 'launches')
    env.REVIEWKIT_TEST_PR = join(repo, 'pr.json')
    env.REVIEWKIT_TEST_PR_LIST = join(repo, 'prs.json')
    env.REVIEWKIT_TEST_CLOSED = join(repo, 'closed')
    env.REVIEWKIT_TEST_ENV_CHECK = envCheck
    env.REVIEWKIT_TEST_ENV_LOG = join(repo, 'agent-env.jsonl')
    for (const key of [...githubEnv, ...claudeAuth, ...codexAuth, ...shellSecrets]) env[key] = 'fixture-value'
    return { head, publish }
  }

  it('drives a review run start set up to a finished interactive review, with its own sessions and log (#161)', () => {
    prepare('claude')
    const start = run('run', 'start', '7', '--standard', '--host', 'claude')
    expect(start.status, start.stderr).toBe(0)
    expect(start.stdout).toContain('→ run 7-1, workspace')
    expect(start.stdout).toContain('To run it: reviewkit run drive 7-1')
    const result = run('run', 'drive', '7-1', '--json')
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ run: '7-1', status: 'finished', report: expect.stringMatching(/report\.md$/) })
    // No manual check waits: nothing to say.
    expect(JSON.parse(result.stdout)).not.toHaveProperty('waiting')
    // One session per Standard stage, each pinned, as a headless launch; the agent bound this checkout's CLI.
    expect(stagesLaunched()).toEqual(['explain,plan', 'audit', 'report'])
    expect(cliBindings()).toEqual([env.REVIEWKIT_TEST_CLI])
    expect(agentEnv().present).toEqual([...claudeAuth.filter((key) => key !== 'CLAUDE_CODE_OAUTH_TOKEN'), ...shellSecrets, 'REVIEWKIT_HEADLESS_RUN'])
    expect(existsSync(join(repo, '.review', 'pr-7', 'runs', '1', 'agent.log'))).toBe(true)
    const status = JSON.parse(run('status', '7-1', '--json').stdout)
    expect(status.runs).toEqual([expect.objectContaining({ run: '7-1', finishedAt: expect.any(String), next: expect.objectContaining({ done: true }) })])
    // A review, not an advisory draft: the person's own, with execute left to them. The launcher recorded the hand-off done (#185).
    expect(JSON.parse(artifact('7-1', 'review.json'))).toMatchObject({ phase: 'final' })
    const skipped = JSON.parse(artifact('7-1', 'review.json')).coverage.skipped as { stage: string }[]
    expect(skipped.map(({ stage }) => stage)).toContain('execute')
    expect(skipped.map(({ stage }) => stage)).not.toContain('handoff')
    expect(status.runs[0].stages).toEqual(expect.arrayContaining([expect.objectContaining({ stage: 'handoff', state: 'done' })]))
    // Finished: nothing to drive again.
    expect(run('run', 'drive', '7-1').stderr).toContain('run 7-1 is finished: there is nothing to drive')
  })

  it.each([false, true])('records the hand-off done after the report and ends with the manual checks waiting for you, as closeout says them (json: %s, #185)', (json) => {
    prepare('claude')
    const check = {
      id: 'M1', title: 'Offline retry', risk: 'H', kind: 'web', startingState: 'Signed in.', steps: ['Save offline'], expected: 'One task.',
      breakCondition: { notApplicable: 'No other path.' },
    }
    env.REVIEWKIT_TEST_PROSE = join(repo, 'prose.json')
    writeFileSync(env.REVIEWKIT_TEST_PROSE, JSON.stringify({ trivial: 'Trivial: fixture', manualChecks: [check] }))
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    const result = run('run', 'drive', '7-1', ...(json ? ['--json'] : []))
    expect(result.status, result.stderr).toBe(0)
    const waiting = 'Waiting for you: 1 manual check (M1). `reviewkit manual 7-1` does it; the run doesn\'t wait for them.'
    if (json) expect(JSON.parse(result.stdout)).toMatchObject({ run: '7-1', status: 'finished', waiting })
    else expect(result.stdout.trim().split('\n')).toEqual(['run 7-1: finished (delivered)', expect.stringMatching(/report\.md$/), waiting])
    // The same line closeout prints; the hand-off is done, with nothing left undone, and the checklist is the report's.
    expect(run('closeout', '7-1').stdout).toContain(waiting)
    const status = JSON.parse(run('status', '7-1', '--json').stdout).runs[0]
    expect(status.stages.find((s: { stage: string }) => s.stage === 'handoff')).toMatchObject({ state: 'done' })
    expect(JSON.parse(artifact('7-1', 'review.json')).coverage.skipped.map(({ stage }: { stage: string }) => stage)).not.toContain('handoff')
    expect(artifact('7-1', 'checklist.md')).toContain('Offline retry')
    // The person records the result on the finished run; nothing waits any more.
    expect(run('manual', '7-1', 'M1', '--result', 'pass').status).toBe(0)
    expect(run('closeout', '7-1').stdout).not.toContain('Waiting for you')
  })

  it("refuses a driven run's hand-off to work and to stage, in its launched session or not, and lets the person's own review keep it (#185)", () => {
    const config = { schema: 1, version: 'test', host: 'claude', diffBytes: 10, subagents: true, stages: { ...DEFAULT_SETTINGS.stages }, models: DEFAULT_SETTINGS.models }
    const driven = seed({ config: { ...config, driver: 'claude' } as never, skip: { execute: 'off', nearby: 'off' } })
    const own = seed({ pr: 8, config: config as never, skip: { execute: 'off', nearby: 'off' } })
    for (const r of [driven, own]) writeFileSync(join(repo, r.workspace, 'meta.json'), JSON.stringify({ run: r.id, head: 'h', base: 'b', diffBytes: 10 }))
    const { db } = openState()
    try {
      for (const r of [driven, own]) {
        for (const stage of ['plan', 'explain', 'audit', 'report'] as const) {
          stageStep(db, r.key, 'begin', stage)
          stageStep(db, r.key, 'done', stage)
        }
      }
    } finally { db.close() }
    // Inside the session `run drive` launched for it.
    env.REVIEWKIT_HEADLESS_RUN = driven.id
    const begin = run('stage', 'begin', driven.id, 'handoff')
    expect(begin.status).toBe(1)
    expect(begin.stderr).toContain('its launcher records the hand-off once the report is done; submit the report and stop')
    // After the report, not even a skip.
    expect(run('stage', 'skip', driven.id, 'handoff', '--reason', 'trivial').stderr).toContain('its launcher records the hand-off')
    delete env.REVIEWKIT_HEADLESS_RUN
    const work = run('work', driven.id, '--host', 'claude', '--stage', 'handoff')
    expect(work.status).toBe(1)
    expect(work.stderr).toContain('a review ReviewKit runs has no hand-off session')
    // A plain claim says why nothing is left, not to claim it by name.
    const plain = JSON.parse(run('work', driven.id, '--host', 'claude').stdout)
    expect(plain).toMatchObject({ status: 'held', message: expect.stringContaining('its launcher records the hand-off once the report is done; nothing is left for a session') })
    // The person's own review hands its hand-off out as before.
    expect(JSON.parse(run('work', own.id, '--host', 'claude', '--stage', 'handoff').stdout)).toMatchObject({ status: 'claimed', began: 'handoff' })
  })

  it('runs the revert check itself once the repository allowed it, with none of the secrets in its environment (#185)', () => {
    const { publish } = prepare('claude')
    for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']) delete env[name]
    // A node:test file and no package.json: nothing to install, and node runs it.
    const keys = [...githubEnv, ...claudeAuth, ...codexAuth, ...shellSecrets]
    mkdirSync(join(repo, 'test'), { recursive: true })
    writeFileSync(join(repo, 'test', 'task.test.mjs'), `import { test } from 'node:test'
import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
test('saves a task', () => {
  appendFileSync(join(tmpdir(), 'revert-env.jsonl'), JSON.stringify(${JSON.stringify(keys)}.filter((key) => process.env[key] !== undefined)) + '\\n')
})
`)
    git('add', 'test')
    publish(commit('Test the task'))
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    acknowledgePrCode(repo, env)
    const result = run('run', 'drive', '7-1', '--json')
    expect(result.status, result.stderr).toBe(0)
    const check = JSON.parse(artifact('7-1', 'revert-check.json'))
    expect(check).toMatchObject({ applicable: true, files: [{ file: 'test/task.test.mjs', runner: 'node:test' }] })
    expect(check.cases).toEqual([expect.objectContaining({ name: 'saves a task', verdict: 'still-passes' })])
    // Both passes ran it, and neither saw a GitHub token, an API key or a generic secret.
    expect(readFileSync(join(tmp, 'revert-env.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toEqual([[], []])
    expect(readdirSync(tmp).filter((name) => name.startsWith('reviewkit-revert-'))).toEqual([])
  }, 60_000)

  it('runs no revert check in a repository nobody allowed it in, and says why in its result (#185)', () => {
    prepare('claude')
    for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']) delete env[name]
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    const result = run('run', 'drive', '7-1', '--json')
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(artifact('7-1', 'revert-check.json'))).toMatchObject({ applicable: false, skipped: true, reason: expect.stringMatching(/^not allowed in this repository yet/) })
    expect(existsSync(join(repo, '.review', 'pr-7', 'runs', '1', 'revert-check.log'))).toBe(false)
  })

  it('runs execute in a repository that allowed PR code: the launcher prepares the app worktree, the session starts the app there with only its own login, and what it leaves running is stopped (#185)', () => {
    prepare('claude')
    mkdirSync(join(repo, '.reviewkit'), { recursive: true })
    writeFileSync(join(repo, '.reviewkit', 'project.md'), '## Running the app\n\nRun `node server.js`.\n')
    for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']) delete env[name]
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    acknowledgePrCode(repo, env)
    const result = run('run', 'drive', '7-1', '--json')
    expect(result.status, result.stderr).toBe(0)
    // Execute has a session of its own, between the audit's and the report's.
    expect(stagesLaunched()).toEqual(['explain,plan', 'audit', 'execute', 'report'])
    const app = readFileSync(env.REVIEWKIT_TEST_LAUNCHES + '.app', 'utf8').trim()
    expect(app).toBe(join(tmp, 'reviewkit-app-7-1'))
    expect(JSON.parse(artifact('7-1', 'app-preparation.json'))).toMatchObject({ run: '7-1', path: app, level: 'worktree' })
    expect(existsSync(join(app, '.git'))).toBe(true)
    expect(readFileSync(join(repo, '.review', 'pr-7', 'runs', '1', 'execute.md'), 'utf8')).toContain('Test stage')
    // The daemon it started in the app worktree, in a session of its own, is gone (once the kill lands: see processesLeftIn).
    expect(processesLeftIn(app)).toEqual([])
    // Its environment: its own login and the run's pin, no generic secret and no GitHub token.
    const sessions = readFileSync(env.REVIEWKIT_TEST_ENV_LOG!, 'utf8').trim().split('\n').map((line) => JSON.parse(line).present as string[])
    expect(sessions).toHaveLength(4)
    expect(sessions[2]).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'REVIEWKIT_HEADLESS_RUN'])
    expect(sessions[1]).toEqual(expect.arrayContaining(shellSecrets))
  }, 90_000)

  it('records why execute did not run in a repository nobody allowed (#185)', () => {
    prepare('claude')
    mkdirSync(join(repo, '.reviewkit'), { recursive: true })
    writeFileSync(join(repo, '.reviewkit', 'project.md'), '## Running the app\n\nRun `node server.js`.\n')
    for (const name of ['CI', 'GITHUB_ACTIONS', 'GITLAB_CI', 'BUILDKITE', 'CIRCLECI', 'JENKINS_URL', 'TF_BUILD', 'TEAMCITY_VERSION', 'BITBUCKET_BUILD_NUMBER', 'CODEBUILD_BUILD_ID']) delete env[name]
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    expect(run('run', 'drive', '7-1', '--json').status).toBe(0)
    const stage = (id: string) => (JSON.parse(run('status', id, '--json').stdout).runs[0].stages as { stage: string; state: string; reason?: string }[]).find((row) => row.stage === 'execute')
    expect(stage('7-1')).toMatchObject({ state: 'skipped', reason: expect.stringMatching(/^not allowed in this repository yet/) })
    expect(stagesLaunched()).toEqual(['explain,plan', 'audit', 'report'])
    expect(existsSync(join(tmp, 'reviewkit-app-7-1'))).toBe(false)
  }, 60_000)

  it('lets a driven session submit its report without settling it: the launcher finishes the run once it lets go (#161)', () => {
    prepare('claude')
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    env.REVIEWKIT_TEST_SUBMIT = join(repo, 'submit.json')
    const result = run('run', 'drive', '7-1', '--json')
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ run: '7-1', status: 'finished' })
    // submit claimed nothing after the report, and settled nothing while the launcher held the run.
    const submitted = JSON.parse(readFileSync(env.REVIEWKIT_TEST_SUBMIT, 'utf8'))
    expect(submitted).toMatchObject({ submitted: 'report', status: 'held' })
    expect(submitted).not.toHaveProperty('finishedOnDelivery')
    expect(JSON.parse(run('status', '7-1', '--json').stdout).runs[0]).toMatchObject({ finishedAt: expect.any(String) })
  })

  it('launches Claude in print mode, with this checkout\'s CLI and no plan token', () => {
    prepare('claude')
    expect(run('run', 'start', '7', '--standard', '--host', 'claude').status).toBe(0)
    const result = run('run', 'drive', '7-1', '--json')
    expect(result.status, result.stderr).toBe(0)
    const launch = readFileSync(env.REVIEWKIT_TEST_LAUNCHES!, 'utf8')
    expect(launch).toContain('--print')
    expect(launch).toContain(JSON.stringify(`Bash("${env.REVIEWKIT_TEST_CLI}" finding *)`))
    expect(launch).toContain(JSON.stringify(`Bash("${env.REVIEWKIT_TEST_CLI}" evidence *)`))
    // A bare reviewkit could resolve to another installation, so the agent may not run one.
    expect(launch).not.toContain(JSON.stringify('Bash(reviewkit evidence *)'))
    expect(cliBindings()).toEqual([env.REVIEWKIT_TEST_CLI])
    expect(existsSync(join(repo, 'impostor-ran'))).toBe(false)
    expect(agentEnv().present)
      // A plan token never reaches the agent (#161): only the host's API key and gateway token.
      .toEqual([...claudeAuth.filter((key) => key !== 'CLAUDE_CODE_OAUTH_TOKEN'), ...shellSecrets, 'REVIEWKIT_HEADLESS_RUN'])
    step('check', 'review', '7-1')
  })

  it('keeps closed PR history and applies retention when starting a review', () => {
    const { head } = prepare('codex')
    const closed = seed({ pr: 8, head })
    const expired = seed({ pr: 8, head: 'older-head' })
    const unfinished = seed({ pr: 8, head: 'unfinished-head' })
    const active = seed({ pr: 9, head })
    const { db, repoId } = openState()
    try {
      const finish = db.prepare("UPDATE runs SET state = 'finished', finished_at = ? WHERE key = ?")
      // A launcher holds this run, so the retention sweep leaves it alone.
      db.prepare('UPDATE runs SET headless_lease_until = ? WHERE key = ?').run(Date.now() + 3_600_000, active.key)
      finish.run(new Date().toISOString(), closed.key)
      finish.run('2020-01-01T00:00:00.000Z', expired.key)
      db.prepare("UPDATE runs SET state = 'abandoned' WHERE key = ?").run(unfinished.key)
    } finally { db.close() }
    git('update-ref', 'refs/review/pr-8', head)
    git('update-ref', 'refs/review/pr-9', head)
    const app = join(tmp, 'reviewkit-app-8')
    git('worktree', 'add', '--quiet', '--detach', app, head)
    expect(invoke(['settings', 'set', '--json'], '{"retention":{"days":30}}').status).toBe(0)

    const result = run('run', 'start', '7', '--standard')
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`pruned run ${expired.id}`)
    expect(existsSync(join(repo, '.review', 'pr-8'))).toBe(false)
    expect(existsSync(app)).toBe(false)
    expect(() => git('show-ref', '--verify', 'refs/review/pr-8')).toThrow()
    expect(existsSync(join(repo, active.workspace))).toBe(true)
    expect(git('rev-parse', 'refs/review/pr-9')).toBe(head)
    const state = openState()
    try {
      expect(getRun(state.db, repoId, closed.id)?.state).toBe('finished')
      expect(getRun(state.db, repoId, unfinished.id)).toBeUndefined()
      expect(getRun(state.db, repoId, expired.id)).toBeUndefined()
      expect(getRun(state.db, repoId, active.id)?.state).toBe('active')
    } finally { state.db.close() }

    step('cleanup', '8')
    expect(run('status').stdout).toContain(closed.id)
    expect(run('cleanup', '8', '--history', '--dry-run').stdout).toContain('including finished reviews')
    expect(run('status').stdout).toContain(closed.id)
    step('cleanup', '8', '--history')
    expect(run('status').stdout).not.toContain(closed.id)
  })

  it('keeps configured Git text conversion for interactive reviews', () => {
    prepare('codex')
    writeFileSync(join(repo, '.git', 'info', 'attributes'), 'src/task.ts diff=fixture\n')
    git('config', 'diff.fixture.textconv', 'sed s/save/converted/g')
    step('run', 'start', '7', '--standard')
    expect(artifact('7-1', 'source.diff')).toContain('converted(task)')
  })

})
