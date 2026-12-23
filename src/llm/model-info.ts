/**
 * Known model limits.
 *
 * Provider APIs do not expose a uniform context-window field, so keep the
 * verified defaults here and let configuration override them.
 */

const MODEL_CONTEXT_WINDOWS: Readonly<Record<string, number>> = {
  'deepseek:deepseek-flash': 1_048_576,
  'deepseek:deepseek-v4-pro': 1_048_576,
}

/** Returns the known input context window for a provider/model pair. */
export function knownModelContextWindow(provider: string, model: string): number | undefined {
  return MODEL_CONTEXT_WINDOWS[`${provider.toLowerCase()}:${model}`]
}
