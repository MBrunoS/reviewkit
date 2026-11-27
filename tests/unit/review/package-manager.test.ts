import { describe, expect, it } from 'vitest'
import { detectPackageManager, lockedInstall } from '../../../scripts/review/package-manager'
import { preparationPlan } from '../../../scripts/review/prepare'
import { revertInstall } from '../../../scripts/review/revert-check'

const LOCKS = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'package-lock.json']

describe('detectPackageManager (#148)', () => {
  it('honours packageManager over every lockfile, and is locked only by its own', () => {
    expect(detectPackageManager({ packageManager: 'bun@1.2.0' }, LOCKS)).toEqual({ manager: 'bun', locked: true, yarnModern: false })
    expect(detectPackageManager({ packageManager: 'yarn@4.1.0' }, ['pnpm-lock.yaml', 'yarn.lock'])).toEqual({ manager: 'yarn', locked: true, yarnModern: true })
    expect(detectPackageManager({ packageManager: 'npm@10.0.0' }, ['yarn.lock', 'bun.lock'])).toEqual({ manager: 'npm', locked: false, yarnModern: false })
    expect(detectPackageManager({ packageManager: 'pnpm@10.0.0' }, ['npm-shrinkwrap.json', 'yarn.lock'])).toEqual({ manager: 'pnpm', locked: false, yarnModern: false })
  })

  it('without packageManager, takes pnpm, then yarn, then bun, then npm', () => {
    expect(detectPackageManager({}, LOCKS).manager).toBe('pnpm')
    expect(detectPackageManager({}, ['bun.lockb', 'yarn.lock']).manager).toBe('yarn')
    expect(detectPackageManager({}, ['package-lock.json', 'bun.lock']).manager).toBe('bun')
    expect(detectPackageManager({}, ['package-lock.json'])).toEqual({ manager: 'npm', locked: true, yarnModern: false })
    expect(detectPackageManager({}, [])).toEqual({ manager: 'npm', locked: false, yarnModern: false })
  })

  it('refuses a packageManager it cannot honour', () => {
    expect(() => detectPackageManager({ packageManager: 'yarn@berry' }, ['yarn.lock'])).toThrow(/Unsupported package manager/)
    expect(() => detectPackageManager({ packageManager: 'deno@2.0.0' }, [])).toThrow(/Unsupported package manager/)
  })

  it('holds each manager to its lockfile', () => {
    expect(lockedInstall({ manager: 'npm', locked: true, yarnModern: false })).toEqual(['ci'])
    expect(lockedInstall({ manager: 'npm', locked: false, yarnModern: false })).toEqual(['install'])
    expect(lockedInstall({ manager: 'yarn', locked: true, yarnModern: true })).toEqual(['install', '--immutable'])
    expect(lockedInstall({ manager: 'yarn', locked: true, yarnModern: false })).toEqual(['install', '--frozen-lockfile'])
    expect(lockedInstall({ manager: 'bun', locked: false, yarnModern: false })).toEqual(['install'])
  })
})

describe('the revert check and prepare', () => {
  const cases: [{ packageManager?: string }, string[]][] = [
    [{ packageManager: 'yarn@4.1.0' }, ['yarn.lock', 'bun.lock']],
    [{ packageManager: 'yarn@1.22.0' }, ['yarn.lock', 'bun.lockb', 'package-lock.json']],
    [{ packageManager: 'bun@1.2.0' }, ['yarn.lock', 'bun.lock']],
    [{ packageManager: 'npm@10.0.0' }, ['pnpm-lock.yaml', 'package-lock.json']],
    [{ packageManager: 'pnpm@10.0.0' }, ['yarn.lock']],
    [{}, ['yarn.lock', 'bun.lock']],
    [{}, ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'package-lock.json']],
    [{}, []],
  ]

  it.each(cases)('choose the same package manager and lockfile flags for %j with %j', (manifest, files) => {
    const plan = preparationPlan(manifest, files)
    const [manager, args] = revertInstall(manifest, files)
    expect(manager).toBe(plan.manager)
    const lockFlags = (list: string[]) => list.filter((arg) => ['ci', 'install', '--immutable', '--frozen-lockfile'].includes(arg))
    expect(lockFlags(args)).toEqual(lockFlags(plan.install))
  })

  it('runs install scripts in the revert check only, and prefers the cache', () => {
    expect(revertInstall({}, ['pnpm-lock.yaml'])).toEqual(['pnpm', ['install', '--frozen-lockfile', '--prefer-offline']])
    expect(revertInstall({}, ['package-lock.json'])).toEqual(['npm', ['ci', '--prefer-offline', '--no-audit', '--no-fund']])
    expect(revertInstall({}, [])).toEqual(['npm', ['install', '--no-audit', '--no-fund']])
    expect(revertInstall({ packageManager: 'yarn@4.1.0' }, ['yarn.lock', 'bun.lock'])).toEqual(['yarn', ['install', '--immutable']])
    expect(preparationPlan({ packageManager: 'yarn@4.1.0' }, ['yarn.lock', 'bun.lock']).install).toEqual(['install', '--immutable', '--mode=skip-builds'])
  })
})
