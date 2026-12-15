/** Types for hook-env.mjs (see that file). */
export function resolveHookEnv(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Record<string, string | undefined> | null;
