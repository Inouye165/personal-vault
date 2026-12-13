export interface NextReleaseVersionResult {
  readonly version: string
  readonly tag: string
}

export function computeNextReleaseVersion(options: {
  readonly baseVersion: string
  readonly existingTags?: readonly string[]
  readonly overrideVersion?: string
}): NextReleaseVersionResult
