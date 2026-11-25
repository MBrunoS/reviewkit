import { installerCodeSettings, preparationPlan } from '../../../scripts/review/prepare'

it('plans dependency installation and a startup command from package.json without notes', () => {
  expect(preparationPlan({ scripts: { dev: 'vite', start: 'node server.js' } }, ['package-lock.json'])).toEqual({
    manager: 'npm', install: ['ci', '--ignore-scripts'], start: ['npm', 'run', 'dev'],
    limitations: [
      'Install lifecycle scripts were not run; native builds or code generation may still be needed.',
      'Installation still trusts the repository’s package-manager configuration (registries, resolutions, patches); prepare only pull requests you are willing to install.',
    ],
  })
  expect(preparationPlan({ packageManager: 'pnpm@10.29.2', scripts: { start: 'node app.js' } }, ['pnpm-lock.yaml']).start).toEqual(['pnpm', 'run', 'start'])
})

it('reports missing startup instructions and unsupported package managers instead of inventing commands', () => {
  expect(preparationPlan({}, []).limitations).toContain('No dev or start script in the root package.json; choose the app workspace and startup command.')
  expect(() => preparationPlan({ packageManager: 'evil@1; echo secret' }, [])).toThrow(/package manager/)
  expect(preparationPlan({ scripts: { start: 123 } }, []).start).toBeUndefined()
})

it('uses frozen lockfile flags and reports installs without a lockfile', () => {
  expect(preparationPlan({ packageManager: 'yarn@4.1.0' }, ['yarn.lock']).install).toEqual(['install', '--immutable', '--mode=skip-builds'])
  expect(preparationPlan({ packageManager: 'yarn@1.22.0' }, ['yarn.lock']).install).toEqual(['install', '--frozen-lockfile', '--ignore-scripts'])
  expect(preparationPlan({}, []).limitations).toContain('No lockfile: dependency versions may differ from the author’s installation.')
})

it('never lets the installer run repository code: no pnpmfile, and no repository-supplied Yarn binary or plugins', () => {
  expect(preparationPlan({ packageManager: 'pnpm@10.13.1' }, ['pnpm-lock.yaml']).install).toEqual(['install', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'])
  expect(preparationPlan({}, ['pnpm-lock.yaml']).install).toContain('--ignore-pnpmfile')
  expect(preparationPlan({ packageManager: 'yarn@4.1.0' }, ['yarn.lock']).blocked).toBeUndefined()
  expect(preparationPlan({ packageManager: 'yarn@4.1.0' }, ['yarn.lock'], { yarnrcYml: 'yarnPath: .yarn/releases/evil.cjs\n' }).blocked).toMatch(/yarnPath in \.yarnrc\.yml/)
  expect(preparationPlan({ packageManager: 'yarn@4.1.0' }, ['yarn.lock'], { yarnrcYml: 'nodeLinker: node-modules\nplugins:\n  - path: x.cjs\n' }).blocked).toMatch(/plugins/)
  expect(preparationPlan({}, ['yarn.lock'], { yarnrc: 'yarn-path ".yarn/evil.js"\n' }).blocked).toMatch(/yarn-path in \.yarnrc/)
  expect(installerCodeSettings('npm', { yarnrcYml: 'yarnPath: x' })).toEqual([])
  expect(preparationPlan({ packageManager: 'yarn@4.1.0' }, [], { yarnrcYml: '# yarnPath: commented\nenableTelemetry: false\n' }).blocked).toBeUndefined()
})
