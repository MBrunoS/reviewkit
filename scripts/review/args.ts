/** What cli.ts hands a command: its positionals and flags, already checked against its options. */
export interface Args {
  positionals: string[]
  values: Record<string, string | boolean | string[] | undefined>
}

/** The required --host of a command that routes stages: claude or codex. */
export function hostArg(value: unknown): 'claude' | 'codex' {
  if (value !== 'claude' && value !== 'codex') usageError('--host is required and must be claude or codex')
  return value
}

/** The coordinator session of a lifecycle command: --session, else REVIEWKIT_SESSION. */
export function sessionArg(values: Args['values']): string | undefined {
  return typeof values.session === 'string' ? values.session : process.env.REVIEWKIT_SESSION
}

/** Print a command's usage error and exit 2, the code every command uses for bad arguments. */
export function usageError(message: string): never {
  console.error(message)
  process.exit(2)
}
