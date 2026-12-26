// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  classifyDriveForbiddenReason,
  GoogleDriveAuthService,
  hasRequiredDriveFileScope,
  resolveConfiguredGoogleClientId,
  resolveConfiguredGoogleClientSecret,
  type StoredOAuthTokens
} from '../../src/main/services/backup/google-drive-auth'

function createMemoryStore(initial: StoredOAuthTokens | null) {
  let current = initial
  return {
    load: () => current,
    save: (t: StoredOAuthTokens) => {
      current = t
    },
    clear: () => {
      current = null
    }
  }
}

const CONNECTED_TOKEN: StoredOAuthTokens = {
  accessToken: 'test-access-token',
  refreshToken: 'test-refresh-token',
  expiresAtMs: Date.now() + 3600_000,
  accountEmail: 'tester@example.com',
  accountDisplayName: 'Test User',
  status: 'connected',
  lastError: null
}

describe('GoogleDriveAuthService scope & 403 permission diagnostics', () => {
  it('verifies exact drive.file scope presence', () => {
    expect(
      hasRequiredDriveFileScope('openid email profile https://www.googleapis.com/auth/drive.file')
    ).toBe(true)
    expect(hasRequiredDriveFileScope('https://www.googleapis.com/auth/drive.file')).toBe(true)
    expect(hasRequiredDriveFileScope('openid email profile')).toBe(false)
    expect(hasRequiredDriveFileScope('https://www.googleapis.com/auth/drive.file.extra')).toBe(
      false
    )
    expect(hasRequiredDriveFileScope(undefined)).toBe(false)
  })

  it('classifies Drive HTTP 403 reasons accurately', () => {
    expect(
      classifyDriveForbiddenReason(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Request had insufficient authentication scopes.',
            details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }]
          }
        })
      )
    ).toBe('insufficient_scope')

    expect(
      classifyDriveForbiddenReason(
        JSON.stringify({
          error: {
            code: 403,
            errors: [{ reason: 'insufficientPermissions', message: 'Insufficient Permission' }]
          }
        })
      )
    ).toBe('insufficient_scope')

    expect(
      classifyDriveForbiddenReason(
        JSON.stringify({
          error: {
            code: 403,
            message: 'Google Drive API has not been used in project 1234 before or it is disabled.',
            errors: [{ reason: 'accessNotConfigured' }],
            details: [{ reason: 'SERVICE_DISABLED' }]
          }
        })
      )
    ).toBe('api_disabled')

    expect(
      classifyDriveForbiddenReason(
        JSON.stringify({ error: { code: 403, message: 'Some other forbidden error' } })
      )
    ).toBe('other')
  })

  it('marks auth expired and gives plain-language guidance on 403 insufficient scope', async () => {
    const scopeErrorBody = JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'Request had insufficient authentication scopes.',
        details: [{ reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT' }]
      }
    })
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(scopeErrorBody, { status: 403 }))

    const store1 = createMemoryStore(CONNECTED_TOKEN)
    const authList = new GoogleDriveAuthService({
      tokenStore: store1,
      clientId: 'test-client-id',
      fetchFn: fetchMock
    })
    await expect(authList.listFolders()).rejects.toThrow(
      /Google Drive permission was not granted during sign-in/i
    )
    expect(authList.getStatus().status).toBe('expired')
    expect(authList.getStatus().lastError).toMatch(/Google Drive permission is missing/i)

    const store2 = createMemoryStore(CONNECTED_TOKEN)
    const authCreate = new GoogleDriveAuthService({
      tokenStore: store2,
      clientId: 'test-client-id',
      fetchFn: fetchMock
    })
    await expect(authCreate.createFolder('Test Backup')).rejects.toThrow(
      /check the box allowing Personal Vault to manage its own backup files/i
    )
    expect(authCreate.getStatus().status).toBe('expired')
  })

  it('gives Drive API disabled guidance on 403 SERVICE_DISABLED without falsely expiring auth', async () => {
    const disabledBody = JSON.stringify({
      error: {
        code: 403,
        message: 'Google Drive API has not been used in project 1234 before or it is disabled.',
        errors: [{ reason: 'accessNotConfigured' }],
        details: [{ reason: 'SERVICE_DISABLED' }]
      }
    })
    const auth = new GoogleDriveAuthService({
      tokenStore: createMemoryStore(CONNECTED_TOKEN),
      clientId: 'test-client-id',
      fetchFn: vi.fn<typeof fetch>(async () => new Response(disabledBody, { status: 403 }))
    })
    await expect(auth.createFolder('Test Backup')).rejects.toThrow(
      /Google Drive API is not enabled for this Google Cloud OAuth project/i
    )
    expect(auth.getStatus().status).toBe('connected')
  })

  it('resolves publisher desktop OAuth defaults with explicit > env > build-time precedence', () => {
    expect(resolveConfiguredGoogleClientId('exp-id', 'env-id', 'build-id')).toBe('exp-id')
    expect(resolveConfiguredGoogleClientId('   ', 'env-id', 'build-id')).toBe('env-id')
    expect(resolveConfiguredGoogleClientId(undefined, '', 'build-id')).toBe('build-id')
    expect(resolveConfiguredGoogleClientId(undefined, '  ', '   ')).toBeUndefined()

    expect(resolveConfiguredGoogleClientSecret('exp-sec', 'env-sec', 'build-sec')).toBe('exp-sec')
    expect(resolveConfiguredGoogleClientSecret(undefined, 'env-sec', 'build-sec')).toBe('env-sec')
    expect(resolveConfiguredGoogleClientSecret(undefined, '', 'build-sec')).toBe('build-sec')
    expect(resolveConfiguredGoogleClientSecret(undefined, undefined, '')).toBeUndefined()
  })
})
