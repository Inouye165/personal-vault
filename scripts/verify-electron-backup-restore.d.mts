export interface LaunchAndConnectOptions {
  readonly mode?: 'built' | 'unpacked'
  readonly stage?: string
  readonly cdpTimeoutMs?: number
  readonly uiReadyTimeoutMs?: number
  readonly spawnFn?: (...args: unknown[]) => unknown
  readonly freePortFn?: () => Promise<number>
  readonly findTargetFn?: (
    port: number,
    deadline: number,
    options?: { signal?: AbortSignal; pollIntervalMs?: number }
  ) => Promise<{ type?: string; url?: string; webSocketDebuggerUrl: string }>
  readonly connectCdpFn?: (wsUrl: string) => Promise<{
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>
    eval: (expression: string) => Promise<unknown>
    close: () => void
  }>
  readonly killTreeFn?: (child: unknown) => void
  readonly command?: string
  readonly argv?: string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly onChildSpawned?: (child: unknown) => void
}

export function formatExitCode(code: number | null, signal: NodeJS.Signals | null): string

export function sanitizeDiagnostics(text: string): string

export function launchAndConnect(
  userDataDir: string,
  options?: LaunchAndConnectOptions
): Promise<{
  readonly child: unknown
  readonly cdp: {
    send: (method: string, params?: Record<string, unknown>) => Promise<unknown>
    eval: (expression: string) => Promise<unknown>
    close: () => void
  }
  readonly command: string
}>
