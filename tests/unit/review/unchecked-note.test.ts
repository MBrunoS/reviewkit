import { uncheckedNote } from '../../../scripts/review/unchecked-note'

const same = (value: string) => value

describe('uncheckedNote', () => {
  it('says nothing without items', () => {
    expect(uncheckedNote([], same)).toBe('')
  })

  it('writes one item on one line, in words, with no stage or setting names', () => {
    expect(uncheckedNote([{ what: 'the worker send', reason: 'blocked' }], same)).toBe('Not checked: the worker send (blocked)')
  })

  it('lists several items one per line', () => {
    expect(uncheckedNote([
      { what: 'the switch on a device', reason: 'headless' },
      { what: 'the retry', reason: 'limit' },
      { what: 'the migration', reason: 'budget' },
    ], same)).toBe([
      'Not checked:',
      '- the switch on a device (needs the running app or a person)',
      '- the retry (stopped by a limit)',
      '- the migration (stopped by the token budget)',
    ].join('\n'))
  })
})
