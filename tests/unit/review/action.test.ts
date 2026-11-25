import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderReview } from '../../../scripts/review/report'
import fixture from '../../fixtures/reviews-v0.7/pr.json'
import type { Review } from '../../../scripts/review/check-review'

it.each([['true', 'true'], ['true', 'false'], ['false', 'true'], ['false', 'false']])('runs Action publication scripts with SARIF=%s and check=%s', (sarifEnabled, checkEnabled) => {
  const root = join(__dirname, '../../..')
  const action = readFileSync(join(root, '.github/actions/headless-review/action.yml'), 'utf8')
  const script = (name: string) => {
    const step = action.split(`    - name: ${name}\n`)[1]?.split(/^    - /m)[0]
    const body = step?.split('      run: |\n')[1]
    if (!body) throw new Error(`missing Action script ${name}`)
    return body.split('\n').map((line) => line.replace(/^        /, '')).join('\n')
  }
  const folder = mkdtempSync(join(tmpdir(), 'reviewkit-action-'))
  try {
    const source = join(folder, 'review source.json')
    const output = join(folder, 'output')
    const summary = join(folder, 'summary')
    writeFileSync(source, JSON.stringify(fixture))
    const git = (...args: string[]) => {
      const result = spawnSync('git', args, { cwd: folder, encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    git('init', '--quiet')
    git('remote', 'add', 'origin', 'https://github.com/example/tasks.git')
    const commit = () => {
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'Fixture')
      return git('rev-parse', 'HEAD')
    }
    const base = commit()
    writeFileSync(join(folder, 'pr-code.sh'), 'exit 99\n')
    git('add', 'pr-code.sh')
    const head = commit()
    git('checkout', '--detach', base)
    const review = JSON.parse(JSON.stringify(fixture).replaceAll(fixture.subject.head, head).replaceAll(fixture.subject.base, base)) as Review
    writeFileSync(source, JSON.stringify(review))
    const tools = join(folder, 'tools')
    mkdirSync(tools)
    const payload = join(folder, 'published-check.json')
    // Only the network boundary is stubbed: the Action invokes the bundled export --publish.
    writeFileSync(join(tools, 'gh'), `#!/bin/bash
set -eu
[[ "$*" == 'api --hostname github.com --method POST repos/example/tasks/check-runs --input -' ]]
cat > "$CHECK_PAYLOAD"
printf '{"id":123,"html_url":"https://github.com/example/tasks/runs/123","conclusion":"neutral"}\\n'
`, { mode: 0o755 })
    const env = { ...process.env, REVIEWKIT_ACTION_PATH: join(root, '.github/actions/headless-review'), REVIEWKIT_REVIEW: source,
      REVIEWKIT_SARIF: sarifEnabled, REVIEWKIT_CHECK: checkEnabled, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary,
      PATH: `${tools}:${process.env.PATH}`, CHECK_PAYLOAD: payload, GITHUB_SHA: base, RUNNER_TEMP: folder, REVIEWKIT_HEAD: head }
    for (const name of ['Prepare advisory adapters', 'Show the report on the run page']) {
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script(name)], { cwd: folder, env, encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
    }
    if (sarifEnabled === 'true') {
      const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')))
      const path = outputs.sarif
      expect(outputs.checkout).toBeTruthy()
      expect(git('-C', outputs.checkout, 'rev-parse', 'HEAD')).toBe(head)
      expect(existsSync(join(outputs.checkout, 'pr-code.sh'))).toBe(false)
      expect(git('rev-parse', 'HEAD')).toBe(base)
      const sarif = JSON.parse(readFileSync(path, 'utf8'))
      expect(sarif.runs[0].versionControlProvenance[0].revisionId).toBe(head)
      expect(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine).toBe(12)
    } else {
      expect(existsSync(output)).toBe(false)
      expect(existsSync(join(folder, 'review.sarif'))).toBe(false)
    }
    if (checkEnabled === 'true') {
      expect(JSON.parse(readFileSync(payload, 'utf8'))).toMatchObject({ head_sha: head, status: 'completed', conclusion: 'neutral' })
    } else expect(existsSync(payload)).toBe(false)
    expect(readFileSync(summary, 'utf8')).toContain(renderReview(review))
    // The uploader must bind the results to the reviewed commit, not the workflow checkout.
    const upload = action.split('uses: github/codeql-action/upload-sarif@v4')[1].split(/^    - /m)[0]
    expect(upload).toContain('ref: refs/pull/${{ inputs.pr }}/head')
    expect(upload).toContain('sha: ${{ steps.review.outputs.head }}')
    expect(upload).toContain('checkout_path: ${{ steps.adapters.outputs.checkout }}')
    if (sarifEnabled === 'true') {
      const outputs = Object.fromEntries(readFileSync(output, 'utf8').trim().split('\n').map((line) => line.split('=')))
      const cleanup = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script('Remove SARIF worktree')], {
        cwd: folder, env: { ...env, REVIEWKIT_SARIF_CHECKOUT: outputs.checkout }, encoding: 'utf8',
      })
      expect(cleanup.status, cleanup.stderr).toBe(0)
      expect(existsSync(outputs.checkout)).toBe(false)
      expect(git('worktree', 'list')).not.toContain(outputs.checkout)
    }
  } finally { rmSync(folder, { recursive: true, force: true }) }
})

it('uploads the review artifacts even when an advisory adapter step fails', () => {
  const action = readFileSync(join(__dirname, '../../..', '.github/actions/headless-review/action.yml'), 'utf8')
  const upload = action.split('uses: actions/upload-artifact@v4')[1].split(/^    - /m)[0]
  // A step condition without a status function implies success(), which a failed check or SARIF step would make false.
  expect(upload).toMatch(/^\s+if: always\(\) && /m)
})
