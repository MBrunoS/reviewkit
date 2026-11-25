import { describe, expect, it } from 'vitest'
import { chooseDepth, LITE_LINES } from '../../../scripts/review/depth'
import { mechanicalChanges } from '../../../scripts/review/mechanical'
import { changeRegions, changeSignals, nonTrivialLines, REGION_CAP, REGION_GAP, REGION_LINES, trivialLine, trivialLines } from '../../../scripts/review/routing-signals'

/** A `--unified=0` diff with one-line edits at the given head lines of each file. */
function edits(byPath: Record<string, number[]>, line = (n: number) => `  total = total + ${n}`): string {
  return Object.entries(byPath).map(([path, lines]) =>
    `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n` +
    lines.map((at) => `@@ -${at} +${at} @@\n-${line(at)}\n+${line(at + 1)}`).join('\n'),
  ).join('\n') + '\n'
}

const route = (diff: string, paths = [...diff.matchAll(/^diff --git a\/(\S+) /gm)].map((m) => m[1])) => {
  const changes = mechanicalChanges(diff, paths)
  return { signals: changeSignals(changes), depth: chooseDepth(changeSignals(changes), changes.riskPaths, [], undefined, changes.groups) }
}

describe('change regions (#120)', () => {
  it('merges hunks within REGION_GAP lines of each other, and keeps farther ones apart', () => {
    const hunk = (newStart: number, newCount = 1) => ({ newStart, newCount, removed: ['a = 1'], added: Array.from({ length: newCount }, () => 'a = 2') })
    expect(REGION_GAP).toBe(10)
    expect(changeRegions([])).toBe(0)
    expect(changeRegions([hunk(5), hunk(7), hunk(15)])).toBe(1)
    expect(changeRegions([hunk(5), hunk(16)])).toBe(2)
    // A longer hunk ends later, and a pure removal sits after its newStart.
    expect(changeRegions([hunk(5, 20), hunk(30), hunk(40, 0), hunk(51)])).toBe(2)
    expect(changeRegions([hunk(100), hunk(1)])).toBe(2)
  })

  it('counts a big region once per REGION_LINES non-trivial lines, so merging never hides a rewrite', () => {
    expect(REGION_LINES).toBe(40)
    const lines = (n: number, text = 'x = 1') => Array.from({ length: n }, () => text)
    expect(changeRegions([{ newStart: 1, newCount: 20, removed: lines(20), added: lines(20) }])).toBe(1)
    expect(changeRegions([{ newStart: 1, newCount: 21, removed: lines(20), added: lines(21) }])).toBe(2)
    expect(changeRegions([{ newStart: 1, newCount: 390, removed: [], added: lines(390) }])).toBe(10)
    // Comment lines don't size a region.
    expect(changeRegions([{ newStart: 1, newCount: 100, removed: [], added: lines(100, '// note') }])).toBe(1)
  })

  it('routes a dense rewrite of one file, or one huge hunk, at least Standard (#97 guard)', () => {
    // Every function body in a 450-line file: 150 hunks 2 lines apart, before Deep on 150 locations.
    const dense = route(edits({ 'src/view.ts': Array.from({ length: 150 }, (_, i) => 1 + i * 3) }))
    expect(dense.signals).toMatchObject({ files: 1, regions: REGION_CAP, lines: 300, capped: 1 })
    expect(dense.depth).toEqual({ level: 'standard', reason: '4 change regions in 1 file (at most 4 counted per file), 300 non-trivial lines', risk: false })
    const added = Array.from({ length: 390 }, (_, i) => `+export const v${i} = ${i}`).join('\n')
    const huge = route(`diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,390 @@\n${added}\n`)
    expect(huge.depth).toMatchObject({ level: 'standard', reason: '4 change regions in 1 file (at most 4 counted per file), 390 non-trivial lines' })
  })

  it('keeps a compact change over LITE_LINES out of Lite, and says why', () => {
    expect(LITE_LINES).toBe(60)
    // 3 regions of 35 lines each: each under REGION_LINES, together over LITE_LINES.
    const body = (n: number) => Array.from({ length: 35 }, (_, i) => `+  step${n}(${i})`).join('\n')
    const diff = 'diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n' +
      [1, 100, 200].map((at, n) => `@@ -${at},0 +${at},35 @@\n${body(n)}`).join('\n') + '\n'
    expect(route(diff).depth).toEqual({ level: 'standard', reason: '3 change regions in 1 file, 105 non-trivial lines (more than 60 for Lite)', risk: false })
  })

  it('routes 16 one-line tweaks in a single file Standard, where raw hunks routed Deep', () => {
    const far = edits({ 'src/view.ts': Array.from({ length: 16 }, (_, i) => 1 + i * 20) })
    const { signals, depth } = route(far)
    expect(signals).toEqual({ files: 1, regions: REGION_CAP, renames: 0, lines: 32, capped: 1 })
    expect(depth).toEqual({ level: 'standard', reason: '4 change regions in 1 file (at most 4 counted per file), 32 non-trivial lines', risk: false })
  })

  it('routes 4 small tweaks close together in one file Lite', () => {
    const { signals, depth } = route(edits({ 'src/view.ts': [10, 12, 14, 20] }))
    expect(signals).toMatchObject({ files: 1, regions: 1 })
    expect(depth).toMatchObject({ level: 'lite', reason: '1 change region in 1 file, 8 non-trivial lines' })
  })

  it('still routes broad changes Deep: 16 regions across 4 files', () => {
    const spread = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`src/f${i}.ts`, [1, 30, 60, 90]]))
    expect(route(edits(spread)).depth).toEqual({ level: 'deep', reason: '16 change regions in 4 files, 32 non-trivial lines', risk: false })
  })

  it('counts a file without hunks as one region, and leaves files only a collapsed rename touches out', () => {
    const moved = 'diff --git a/src/old.ts b/src/new.ts\nsimilarity index 100%\nrename from src/old.ts\nrename to src/new.ts\n'
    expect(route(moved, ['src/old.ts', 'src/new.ts']).signals).toEqual({ files: 1, regions: 1, renames: 0, lines: 0, capped: 0 })
    const rename = Array.from({ length: 6 }, (_, i) => `src/r${i}.ts`)
    const diff = rename.map((path, i) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -3 +3 @@\n` +
      (i ? '-  const x = fooBar(input)\n+  const x = fooBaz(input)' : '-function fooBar(input) {\n+function fooBaz(input) {')).join('\n') + '\n'
    expect(route(diff).signals).toEqual({ files: 0, regions: 0, renames: 1, lines: 0, capped: 0 })
  })

  it('leaves blank and comment-only lines out of the non-trivial count, but not directives', () => {
    for (const line of ['', '   ', '// note', '  /* block', '/* whole */', '  */', '   *', '   * @param x the input', '# python comment', '#', '-- sql comment', '<!-- html -->', '<!-- open']) {
      expect(trivialLine(line), JSON.stringify(line)).toBe(true)
    }
    for (const line of [
      'x = 1', '#include <stdio.h>', '# ifdef X', '#  define Y 1', '#!/bin/sh', '  // @ts-ignore', '# noqa: E501', '// eslint-disable-next-line', '//go:build linux',
      '*ptr = 1', 'a -- b', '/* block */ x = 1', '*/ code()', '  * factor', '   * more',
    ]) {
      expect(trivialLine(line), JSON.stringify(line)).toBe(false)
    }
    // A ` * ` line is a comment inside a block the same lines opened, and code after the block closes.
    expect(trivialLines(['/**', ' * Adds one.', ' */', 'const f = 1'])).toEqual([true, true, true, false])
    expect(trivialLines(['/* start', ' * still comment', ' */ x = 2', '  * factor'])).toEqual([true, true, false, false])
    expect(nonTrivialLines([{ removed: ['// old note', 'x = 1'], added: ['// new note', 'x = 2', ''] }])).toBe(2)
    const comments = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`src/c${i}.ts`, [1]]))
    expect(route(edits(comments, (n) => `// note ${n}`)).depth).toMatchObject({ level: 'standard', reason: '20 change regions in 20 files, 0 non-trivial lines' })
  })
})
