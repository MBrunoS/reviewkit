import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { inspect, validateShape } from '../../../scripts/review/check-config'
import { DEFAULT_CONFIG, mergeConfig } from '../../../scripts/review/config'

describe('validateShape', () => {
  it('accepts the sample config and an empty config', () => {
    const pp = JSON.parse(readFileSync(join(__dirname, '../../fixtures/review-config.json'), 'utf8'))
    expect(validateShape(pp)).toEqual([])
    expect(validateShape({})).toEqual([])
  })

  it('names each broken regex and wrong type', () => {
    expect(validateShape({ paths: { test: ['('] }, signals: [{ title: 'x', files: '[' }], mobileRoot: 5, nope: 1 })).toEqual([
      'unknown field "nope"',
      expect.stringMatching(/^paths\.test\[0\] is not a valid regex/),
      expect.stringMatching(/^signals\[0\]\.files is not a valid regex/),
      'mobileRoot must be a string',
    ])
  })

  it('accepts exclude globs and rejects one that is not a glob, or a list that is not strings', () => {
    expect(validateShape({ exclude: ['vendor/**', 'fixtures/'] })).toEqual([])
    expect(validateShape({ exclude: ['vendor/**', '../shared', '!keep/'] })).toEqual([
      expect.stringMatching(/^exclude\[1\] "\.\.\/shared" is not a valid glob/),
      expect.stringMatching(/^exclude\[2\] "!keep\/" is not a valid glob/),
    ])
    expect(validateShape({ exclude: 'vendor/**' })).toEqual(['exclude must be an array of glob strings'])
    expect(validateShape({ exclude: [1] })).toEqual(['exclude must be an array of glob strings'])
  })

  it('rejects an unknown path kind', () => {
    expect(validateShape({ paths: { tests: [] } })).toEqual(['paths.tests: unknown kind (test, generated, docs, config, units)'])
  })

  it('validates unit patterns as regular expressions', () => {
    expect(validateShape({ paths: { units: ['^apps/web/'] } })).toEqual([])
    expect(validateShape({ paths: { units: ['['] } })).toEqual([
      expect.stringMatching(/^paths\.units\[0\] is not a valid regex/),
    ])
  })

  it('validates mutation runner overrides with the revert runner schema', () => {
    const mutation = { runners: [{ match: 'test', runner: 'node' as const }] }
    expect(validateShape({ mutation })).toEqual([])
    expect(mergeConfig({ mutation }).mutation).toEqual(mutation)
    expect(validateShape({ mutation: { runners: [{ match: '.', runner: 'unknown' }] } }))
      .toEqual(['mutation.runners[0].runner must be one of vitest, jest, node, mocha, bun'])
  })

  it('checks each revert.runners entry, and names the old vitestConfigs field', () => {
    expect(validateShape({ revert: { runners: [{ match: '.', runner: 'vitest', config: 'vitest.config.ts' }, { match: '^api/', command: 'mocha {files} -O mochaFile={report}', format: 'junit' }] } })).toEqual([])
    expect(validateShape({ revert: { vitestConfigs: [] } })).toEqual([expect.stringMatching(/^revert\.vitestConfigs was replaced by revert\.runners/)])
    expect(validateShape({
      revert: {
        runners: [
          { match: '(', runner: 'ava' },
          { match: '.', runner: 'node', config: 'x.js' },
          { match: '.', command: 'mocha {files}', format: 'xml' },
          { match: '.' },
        ],
      },
    })).toEqual([
      expect.stringMatching(/^revert\.runners\[0\]\.match is not a valid regex/),
      'revert.runners[0].runner must be one of vitest, jest, node, mocha, bun',
      'revert.runners[1].config only goes with runner vitest, jest or mocha',
      'revert.runners[2].command must contain {report}',
      'revert.runners[2].format must be "junit"',
      'revert.runners[3] needs either runner (vitest, jest, node, mocha, bun) or command',
    ])
  })
})

describe('inspect', () => {
  const files = ['src/app.ts', 'src/test-utils.ts', 'src/app.test.ts', 'db/migrations/001.sql', 'README.md', 'package-lock.json']

  it('counts files per kind and flags test helpers classed as source', () => {
    const r = inspect(files, DEFAULT_CONFIG, null)
    expect(r.kinds.source.count).toBe(3)
    expect(r.kinds.test.samples).toEqual(['src/app.test.ts'])
    expect(r.warnings).toEqual([expect.stringContaining('src/test-utils.ts')])
  })

  it('warns about patterns that match nothing and hand-written files hidden as generated', () => {
    const raw: Record<string, any> = { paths: { test: ['^nowhere/'], generated: ['^db/migrations/'] }, signals: [{ title: 'Routes', files: '^api/' }] }
    const r = inspect(files, mergeConfig(raw), raw)
    expect(r.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('db/migrations/001.sql'),
        expect.stringContaining('paths.test pattern "^nowhere/" matches no file'),
        expect.stringContaining('signal "Routes"'),
      ]),
    )
  })

  it('names only files the built-in generated patterns would not catch (#42)', () => {
    // The check uses classifyPath's own built-in list: `__snapshots__/` counts
    // as a folder name only, so `my__snapshots__/` is hidden by the project.
    const raw: Record<string, any> = { paths: { generated: ['^ui/'] } }
    const r = inspect(['ui/pnpm-lock.yaml', 'ui/__snapshots__/a.txt', 'ui/routeTree.gen.ts', 'ui/my__snapshots__/b.txt'], mergeConfig(raw), raw)
    expect(r.warnings).toEqual(['1 file(s) are classed as generated by the config, so no stage sees their diff: ui/my__snapshots__/b.txt. Make sure nobody writes them by hand.'])
  })

  it('warns about an exclude glob that matches no file, and not about one that does', () => {
    const raw: Record<string, any> = { exclude: ['db/**', 'vendor/**'] }
    const r = inspect(files, mergeConfig(raw), raw)
    expect(r.warnings).toContain('exclude pattern "vendor/**" matches no file in the repository')
    expect(r.warnings.join('\n')).not.toContain('"db/**"')
  })

  it('warns about a runner config that does not exist', () => {
    const raw = { revert: { runners: [{ match: '^src/', runner: 'jest', config: 'jest.config.js' }, { match: '^lib/', runner: 'node' }] } }
    expect(inspect(files, mergeConfig(raw as any), raw).warnings).toEqual(expect.arrayContaining([
      'revert.runners: jest.config.js does not exist',
      'revert.runners pattern "^lib/" matches no file',
    ]))
  })
})
