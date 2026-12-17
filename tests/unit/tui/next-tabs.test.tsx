// The tab strip of Settings and Usage: every tab a button, the open one filled; narrower, only the open one keeps its name.
import { tabLabels } from '../../../scripts/tui/next/frame'

const LABELS = ['Tokens', 'Runs', 'Findings', 'Yield', 'Rules', 'Stages', 'Lite']

describe('tabLabels', () => {
  it('names every tab, padded as a button, where they fit', () => {
    expect(tabLabels(LABELS, 0, 76)).toEqual([' 1 Tokens ', ' 2 Runs ', ' 3 Findings ', ' 4 Yield ', ' 5 Rules ', ' 6 Stages ', ' 7 Lite '])
  })

  it('keeps the name of the open tab only, and the numbers of the rest, where they do not fit', () => {
    expect(tabLabels(LABELS, 2, 40)).toEqual([' 1 ', ' 2 ', ' 3 Findings ', ' 4 ', ' 5 ', ' 6 ', ' 7 '])
  })
})
