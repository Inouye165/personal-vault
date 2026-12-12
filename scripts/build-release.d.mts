import type { VerifiedReleaseBundle } from './verify-release-bundle.mjs'

export type ReleaseMode = 'preview' | 'rc' | 'test-updater'

export interface ResolvedReleaseModeConfig {
  readonly mode: ReleaseMode
  readonly version: string
  readonly appId: string
  readonly productName: string
  readonly packageName: string
  readonly artifactName: string
  readonly shortcutName: string
  readonly createShortcuts: boolean
  readonly outputDir: string
  readonly publish: ReadonlyArray<Record<string, unknown>>
  readonly feedSummary: {
    readonly provider: string
    readonly url: string | null
    readonly owner?: string
    readonly repo?: string
    readonly private?: boolean
  }
}

export function resolveModeConfig(
  args: Record<string, string | undefined>,
  baseVersion: string
): ResolvedReleaseModeConfig

export function buildReleaseBundle(
  args: Record<string, string | undefined>
): Promise<VerifiedReleaseBundle>
