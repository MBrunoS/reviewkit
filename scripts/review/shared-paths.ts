import { pathRules } from './path-rules'
import { workspacePackage, type WorkspaceMap } from './workspaces'

export interface SharedPathRules {
  include: RegExp[]
  exclude: RegExp[]
  errors: string[]
}

export interface SharedPath {
  path: string
  dependents: string[]
}

const sharedDirectory = /^(?:shared|common|lib|utils|util)\//

export function sharedPathRules(notes: string): SharedPathRules {
  const include = pathRules(notes, 'Shared paths')
  const exclude = pathRules(notes, 'Not shared')
  return { include: include.patterns, exclude: exclude.patterns, errors: [...include.errors, ...exclude.errors] }
}

/** A reverse workspace dependency graph, keyed by the package's repository-relative root. */
export function sharedWorkspacePackages(workspaces: WorkspaceMap): Map<string, string[]> {
  const packages = workspaces.rootPackage ? [...workspaces.units, workspaces.rootPackage] : workspaces.units
  const rootsByName = new Map(workspaces.units.filter(({ name }) => name).map(({ name, root }) => [name, root]))
  const dependents = new Map<string, Set<string>>()
  for (const { dependencies, root } of packages) {
    for (const name of dependencies) {
      const dependencyRoot = rootsByName.get(name)
      if (!dependencyRoot || dependencyRoot === root) continue
      const roots = dependents.get(dependencyRoot) ?? new Set<string>()
      roots.add(root)
      dependents.set(dependencyRoot, roots)
    }
  }
  return new Map([...dependents]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([root, roots]) => [root, [...roots].sort()]))
}

/** Callers supply the eligible paths, excluding tests, docs, and generated files. */
export function sharedPaths(paths: readonly string[], workspaces: WorkspaceMap, rules: SharedPathRules): SharedPath[] {
  const sharedPackages = sharedWorkspacePackages(workspaces)
  const matches: SharedPath[] = []
  for (const path of new Set(paths)) {
    const unit = workspacePackage(path, workspaces)
    const dependents = unit ? sharedPackages.get(unit.root) ?? [] : []
    const builtIn = sharedDirectory.test(path) || (unit && sharedDirectory.test(path.slice(unit.root.length + 1)))
    if (dependents.length || rules.include.some((pattern) => pattern.test(path)) ||
        (builtIn && !rules.exclude.some((pattern) => pattern.test(path)))) matches.push({ path, dependents })
  }
  return matches
}
