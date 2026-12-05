// @vitest-environment node
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatExitCode,
  launchAndConnect,
  sanitizeDiagnostics
} from '../../scripts/verify-electron-backup-restore.mjs'

interface MockChildProcess extends EventEmitter {
  pid: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
  stdout: PassThrough
  stderr: PassThrough
}

function createMockChild(pid = 4242): MockChildProcess {
  const emitter = new EventEmitter() as MockChildProcess
  emitter.pid = pid
  emitter.exitCode = null
  emitter.signalCode = null
  emitter.stdout = new PassThrough()
  emitter.stderr = new PassThrough()
  return emitter
}

const tempDirs: string[] = []

function makeTempProfile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pv-harness-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('verify-electron-backup-restore harness helpers', () => {
  it('formats exit codes with decimal and 32-bit hex representation', () => {
    expect(formatExitCode(2147483651, null)).toContain('2147483651 (0x80000003)')
    expect(formatExitCode(-2147483645, null)).toContain('0x80000003')
    expect(formatExitCode(1, null)).toContain('1 (0x00000001)')
    expect(formatExitCode(null, 'SIGTERM')).toContain('signal=SIGTERM')
  })

  it('sanitizes recovery keys and Google credentials/tokens while preserving diagnostics', () => {
    const raw = [
      'Error: startup failed at step 1',
      'PV_GOOGLE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com',
      'PV_GOOGLE_CLIENT_SECRET=GOCSPX-fake-secret-value-12345',
      '{"client_id":"9999-xyz.apps.googleusercontent.com","client_secret":"GOCSPX-another-fake","access_token":"ya29.fake-access-token","refresh_token":"1//fake-refresh-token","id_token":"eyJhbGciOiJSUzI1NiJ9.fake"}',
      'Authorization: Bearer secret-bearer-token-value',
      'apiKey=AIzaFakeApiKeyForUnitTesting123456',
      'recoveryKey: PV-RECOVERY-ABCD-1234-EFGH-5678',
      'backup_key=PV-1111-2222-3333-4444',
      'recovery_passphrase="correct horse battery staple"',
      '[1234:1202/051353.424:FATAL:startup] Exit code 0x80000003'
    ].join('\n')

    const sanitized = sanitizeDiagnostics(raw)

    expect(sanitized).toContain('Error: startup failed at step 1')
    expect(sanitized).toContain('[1234:1202/051353.424:FATAL:startup] Exit code 0x80000003')

    expect(sanitized).not.toContain('1234567890-abc.apps.googleusercontent.com')
    expect(sanitized).not.toContain('9999-xyz.apps.googleusercontent.com')
    expect(sanitized).not.toContain('GOCSPX-fake-secret-value-12345')
    expect(sanitized).not.toContain('GOCSPX-another-fake')
    expect(sanitized).not.toContain('ya29.fake-access-token')
    expect(sanitized).not.toContain('1//fake-refresh-token')
    expect(sanitized).not.toContain('eyJhbGciOiJSUzI1NiJ9.fake')
    expect(sanitized).not.toContain('secret-bearer-token-value')
    expect(sanitized).not.toContain('AIzaFakeApiKeyForUnitTesting123456')
    expect(sanitized).not.toContain('PV-RECOVERY-ABCD-1234-EFGH-5678')
    expect(sanitized).not.toContain('PV-1111-2222-3333-4444')
    expect(sanitized).not.toContain('correct horse battery staple')
  })

  it('fails immediately on spawn error with stage details and triggers cleanup', async () => {
    const profileDir = makeTempProfile()
    const child = createMockChild(1001)
    const killTreeFn = vi.fn((c: unknown) => {
      ;(c as MockChildProcess).exitCode = 1
    })

    const spawnFn = vi.fn(() => {
      setTimeout(() => {
        const err = Object.assign(new Error('spawn Personal Vault.exe ENOENT'), { code: 'ENOENT' })
        child.emit('error', err)
      }, 15)
      return child
    })

    const startedAt = Date.now()
    await expect(
      launchAndConnect(profileDir, {
        mode: 'unpacked',
        stage: '[1/5] initial launch',
        cdpTimeoutMs: 10_000,
        command: 'C:\\missing\\Personal Vault.exe',
        argv: ['--user-data-dir=' + profileDir],
        spawnFn,
        freePortFn: async () => 59101,
        findTargetFn: async (_port: number, _deadline: number, opts?: { signal?: AbortSignal }) => {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) return resolve()
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          throw new Error('aborted')
        },
        connectCdpFn: vi.fn(),
        killTreeFn
      })
    ).rejects.toThrow(/\[1\/5\] initial launch.*ENOENT/i)

    expect(Date.now() - startedAt).toBeLessThan(1500)
    expect(killTreeFn).toHaveBeenCalledWith(child)
  })

  it('fails immediately on early exit with decimal/hex exit code, startup.log status, and redacted stderr', async () => {
    const profileDir = makeTempProfile()
    const child = createMockChild(2002)
    const killTreeFn = vi.fn()

    const spawnFn = vi.fn(() => {
      setTimeout(() => {
        child.stderr.write('FATAL leak GOCSPX-secret123 during boot\n')
        child.exitCode = 2147483651
        child.emit('exit', 2147483651, null)
      }, 20)
      return child
    })

    const startedAt = Date.now()
    let caught: Error | null = null
    try {
      await launchAndConnect(profileDir, {
        mode: 'unpacked',
        stage: '[1/5] initial launch',
        cdpTimeoutMs: 10_000,
        command: 'D:\\fake\\Personal Vault.exe',
        argv: ['--user-data-dir=' + profileDir],
        spawnFn,
        freePortFn: async () => 59102,
        findTargetFn: async (_port: number, _deadline: number, opts?: { signal?: AbortSignal }) => {
          await new Promise<void>((resolve) => {
            if (opts?.signal?.aborted) return resolve()
            opts?.signal?.addEventListener('abort', () => resolve(), { once: true })
          })
          throw new Error('aborted')
        },
        connectCdpFn: vi.fn(),
        killTreeFn
      })
    } catch (err) {
      caught = err as Error
    }

    expect(Date.now() - startedAt).toBeLessThan(1500)
    expect(caught).not.toBeNull()
    expect(caught!.message).toContain('[1/5] initial launch')
    expect(caught!.message).toContain('2147483651 (0x80000003)')
    expect(caught!.message).toContain('startup.log: (not created)')
    expect(caught!.message).not.toContain('GOCSPX-secret123')
  })

  it('distinguishes CDP window timeout while process remains running and cleans up the child', async () => {
    const profileDir = makeTempProfile()
    writeFileSync(
      join(profileDir, 'startup.log'),
      '[2026-12-02T05:00:00.000Z] Process start\n[2026-12-02T05:00:00.100Z] PV_GOOGLE_CLIENT_SECRET=GOCSPX-in-log-secret\n',
      'utf8'
    )
    const child = createMockChild(3003)
    const killTreeFn = vi.fn((c: unknown) => {
      ;(c as MockChildProcess).exitCode = 1
    })

    let caught: Error | null = null
    try {
      await launchAndConnect(profileDir, {
        mode: 'unpacked',
        stage: '[3/5] restart launch',
        cdpTimeoutMs: 120,
        command: 'D:\\fake\\Personal Vault.exe',
        argv: ['--user-data-dir=' + profileDir],
        spawnFn: () => child,
        freePortFn: async () => 59103,
        findTargetFn: async (_port: number, deadline: number) => {
          const remaining = Math.max(0, deadline - Date.now())
          await new Promise((r) => setTimeout(r, remaining + 10))
          throw new Error('Timed out waiting for Electron CDP page target')
        },
        connectCdpFn: vi.fn(),
        killTreeFn
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).not.toBeNull()
    expect(caught!.message).toContain('[3/5] restart launch')
    expect(caught!.message).toMatch(/while process stayed running/i)
    expect(caught!.message).not.toMatch(/exited early/i)
    expect(caught!.message).toContain('Process start')
    expect(caught!.message).not.toContain('GOCSPX-in-log-secret')
    expect(killTreeFn).toHaveBeenCalledWith(child)
  })

  it('fails cleanly when renderer UI does not become ready in time and closes CDP plus child', async () => {
    const profileDir = makeTempProfile()
    const child = createMockChild(4004)
    const killTreeFn = vi.fn((c: unknown) => {
      ;(c as MockChildProcess).exitCode = 1
    })
    const cdpClose = vi.fn()
    const mockCdp = {
      send: vi.fn(async () => ({})),
      eval: vi.fn(async () => false),
      close: cdpClose
    }

    let caught: Error | null = null
    try {
      await launchAndConnect(profileDir, {
        mode: 'unpacked',
        stage: '[4/5] restored profile launch',
        cdpTimeoutMs: 500,
        uiReadyTimeoutMs: 120,
        command: 'D:\\fake\\Personal Vault.exe',
        argv: ['--user-data-dir=' + profileDir],
        spawnFn: () => child,
        freePortFn: async () => 59104,
        findTargetFn: async () => ({
          type: 'page',
          url: 'file:///index.html',
          webSocketDebuggerUrl: 'ws://127.0.0.1:59104/devtools/page/1'
        }),
        connectCdpFn: vi.fn(async () => mockCdp),
        killTreeFn
      })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).not.toBeNull()
    expect(caught!.message).toContain('[4/5] restored profile launch')
    expect(caught!.message).toMatch(/renderer UI/i)
    expect(caught!.message).toMatch(/while process stayed running/i)
    expect(cdpClose).toHaveBeenCalledTimes(1)
    expect(killTreeFn).toHaveBeenCalledWith(child)
  })
})
