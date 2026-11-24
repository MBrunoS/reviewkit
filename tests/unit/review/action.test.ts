import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderReview } from '../../../scripts/review/report'
import fixture from '../../fixtures/reviews-v0.7/pr.json'
import type { Review } from '../../../scripts/review/check-review'

it('runs the actual Action adapter and summary scripts against complete JSON', () => {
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
    const env = { ...process.env, REVIEWKIT_ACTION_PATH: join(root, '.github/actions/headless-review'), REVIEWKIT_REVIEW: source,
      REVIEWKIT_SARIF: 'true', REVIEWKIT_CHECK: 'false', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }
    for (const name of ['Prepare advisory adapters', 'Show the report on the run page']) {
      const result = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script(name)], { cwd: folder, env, encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
    }
    const path = readFileSync(output, 'utf8').trim().replace(/^sarif=/, '')
    const sarif = JSON.parse(readFileSync(path, 'utf8'))
    expect(sarif.runs[0].versionControlProvenance[0].revisionId).toBe(fixture.subject.head)
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.region.startLine).toBe(12)
    expect(readFileSync(summary, 'utf8')).toContain(renderReview(fixture as Review))
    // The uploader must bind the results to the reviewed commit, not the workflow checkout.
    const upload = action.split('uses: github/codeql-action/upload-sarif@v4')[1].split(/^    - /m)[0]
    expect(upload).toContain('ref: refs/pull/${{ inputs.pr }}/head')
    expect(upload).toContain('sha: ${{ steps.review.outputs.head }}')
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
