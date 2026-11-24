import { preparationPlan } from '../../../scripts/review/prepare'

it('plans dependency installation and a startup command from package.json without notes', () => {
  expect(preparationPlan({ scripts: { dev: 'vite', start: 'node server.js' } }, ['package-lock.json'])).toEqual({
    manager: 'npm', install: ['ci', '--ignore-scripts'], start: ['npm', 'run', 'dev'],
    limitations: ['Install lifecycle scripts were not run; native builds or code generation may still be needed.'],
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
