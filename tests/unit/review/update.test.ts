import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compareVersions, checkForUpdate, isFresh, newestRelease, parseVersion, updateFrom, updateNotice, CHECK_TTL_MS } from '../../../scripts/review/update'
import { releaseCheck } from '../../../scripts/review/doctor'

const LS = [
  'aaa\trefs/tags/v0.2.0',
  'bbb\trefs/tags/v0.10.1',
  'ccc\trefs/tags/v0.9.0',
  'ddd\trefs/tags/v1.0.0-rc.1',
  'eee\trefs/tags/nightly',
  'fff\trefs/tags/v0.10.1^{}',
].join('\n')

describe('versions', () => {
  it('reads v-prefixed and plain versions, and refuses pre-releases', () => {
    expect(parseVersion('v1.2.3')).toEqual([1, 2, 3])
    expect(parseVersion('1.2.3')).toEqual([1, 2, 3])
    expect(parseVersion('1.0.0-rc.1')).toBeUndefined()
  })

  it('compares numerically, not as text', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0)
    expect(compareVersions('v0.2.0', '0.2.0')).toBe(0)
    expect(compareVersions('0.2.0', '1.0.0')).toBeLessThan(0)
  })

  it('finds the newest release tag, ignoring pre-releases, other tags and peeled refs', () => {
    expect(newestRelease(LS)).toBe('0.10.1')
    expect(newestRelease('')).toBeUndefined()
  })
})

describe('the saved check', () => {
  const now = Date.parse('2026-12-14T12:00:00Z')
  it('is used for a day, then asked again', () => {
    expect(isFresh({ checkedAt: new Date(now - CHECK_TTL_MS + 1000).toISOString() }, now)).toBe(true)
    expect(isFresh({ checkedAt: new Date(now - CHECK_TTL_MS - 1000).toISOString() }, now)).toBe(false)
    expect(isFresh(undefined, now)).toBe(false)
    expect(isFresh({ checkedAt: 'not a date' }, now)).toBe(false)
  })

  it('says there is an update only for a newer release', () => {
    expect(updateFrom('0.2.0', { checkedAt: '', latest: '0.3.0' })).toEqual({ current: '0.2.0', latest: '0.3.0' })
    expect(updateFrom('0.3.0', { checkedAt: '', latest: '0.3.0' })).toBeUndefined()
    expect(updateFrom('0.4.0', { checkedAt: '', latest: '0.3.0' })).toBeUndefined()
    expect(updateFrom('0.2.0', { checkedAt: '' })).toBeUndefined()
    expect(updateNotice({ current: '0.2.0', latest: '0.3.0' })).toBe('ReviewKit 0.3.0 is available (you have 0.2.0): run `reviewkit update`')
  })
})

describe('checkForUpdate', () => {
  it('asks nothing of an installation that is not a managed checkout', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rk-update-'))
    let asked = false
    const result = await checkForUpdate({ root: dir, path: join(dir, 'check.json'), ask: async () => { asked = true; return LS } })
    expect(asked).toBe(false)
    expect(result.info).toBeUndefined()
  })
})

describe('doctor', () => {
  it('notes a newer release with the command that gets it', () => {
    const check = releaseCheck({ current: '0.2.0', kind: 'managed', info: { current: '0.2.0', latest: '0.3.0' }, checked: true })
    expect(check).toMatchObject({ name: 'reviewkit', status: 'note', fix: 'run `reviewkit update`' })
    expect(check.detail).toContain('0.3.0 is available')
  })

  it('is quiet when this is the newest release, or the check could not run', () => {
    expect(releaseCheck({ current: '0.3.0', kind: 'managed', checked: true }).detail).toBe('ReviewKit 0.3.0, the newest release')
    expect(releaseCheck({ current: '0.3.0', kind: 'managed', checked: false }).status).toBe('ok')
    expect(releaseCheck({ current: '0.3.0', kind: 'clone', checked: false }).detail).toContain('git pull')
  })
})
