export function assertReleaseOAuthEnvConfigured(env?: NodeJS.ProcessEnv): void

export function assertNoOAuthSecretsInReleaseFiles(bundleDir: string, env?: NodeJS.ProcessEnv): void

export function verifyPackagedZeroEnvOAuth(
  exePath: string,
  options?: { expectedVersion?: string }
): Promise<{
  version: string
  isConfigured: boolean
  isFeatureEnabled: boolean
  isSimulated: boolean
}>
