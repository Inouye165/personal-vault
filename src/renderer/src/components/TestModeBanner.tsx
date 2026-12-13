export interface TestModeBannerInfo {
  readonly enabled: boolean
  readonly label: string
  readonly rootDir: string
}

export interface TestModeBannerProps {
  readonly testMode?: TestModeBannerInfo
}

export function TestModeBanner({ testMode }: TestModeBannerProps) {
  if (!testMode?.enabled) {
    return null
  }

  return (
    <aside
      className="test-mode-banner"
      data-testid="test-mode-banner"
      role="status"
      aria-label="Isolated test environment notice"
    >
      <span className="test-mode-badge">{testMode.label}</span>
      <span className="test-mode-text">
        Isolated development sandbox ({testMode.rootDir}) — Production updates and real library
        access are disabled.
      </span>
    </aside>
  )
}
