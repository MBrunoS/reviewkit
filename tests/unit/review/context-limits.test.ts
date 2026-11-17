import { capContext, rankCallers } from '../../../scripts/review/context-limits'

it('caps text, labels cuts, supports zero and keeps Unicode characters intact', () => {
  expect(capContext('abc', 3)).toEqual({ text: 'abc', omitted: 0 })
  expect(capContext('abcdef', 3)).toMatchObject({ omitted: 3, text: expect.stringContaining('abc\n\n> Context cut: 3') })
  expect(capContext('abc', 0).omitted).toBe(3)
  expect(capContext('a😀b', 2).text).toMatch(/^a\n/)
})

it('ranks changed callers before nearby callers, with a deterministic tie break', () => {
  const c = (caller: string) => ({ path: 'src/task.ts', name: 'saveTask', caller })
  expect(rankCallers([c('z.ts'), c('src/b.ts'), c('a.ts'), c('src/a.ts')], ['z.ts']))
    .toEqual(['z.ts', 'src/a.ts', 'src/b.ts', 'a.ts'].map(c))
})
