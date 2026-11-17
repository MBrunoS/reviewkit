/** What cli.ts hands a command: its positionals and flags, already checked against its options. */
export interface Args {
  positionals: string[]
  values: Record<string, string | boolean | string[] | undefined>
}

/** Print a command's usage error and exit 2, the code every command uses for bad arguments. */
export function usageError(message: string): never {
  console.error(message)
  process.exit(2)
}
