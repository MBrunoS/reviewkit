const { sum } = require('./sum.js')

describe('sum', () => {
  it('adds', () => {
    require('assert').equal(sum(1,2),3)
  })
  it('fails', () => {
    require('assert').equal(sum(1,1),3)
  })
  describe('nested', () => {
    it('crashes', () => {
      sum.nope()
    })
  })
  it.skip('skipped', () => {})
  it('later')
})
