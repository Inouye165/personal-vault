// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  assertNoOAuthSecretsInReleaseFiles,
  assertReleaseOAuthEnvConfigured
} from '../../scripts/verify-release-oauth.mjs'

describe('Release Google OAuth fail-closed gate', () => {
  it('accepts valid Desktop OAuth environment variables', () => {
    expect(() =>
      assertReleaseOAuthEnvConfigured({
        PV_GOOGLE_CLIENT_ID: '123456789-abc.apps.googleusercontent.com',
        PV_GOOGLE_CLIENT_SECRET: 'dummy-release-secret-value'
      })
    ).not.toThrow()
  })

  it('fails closed on missing, whitespace, or malformed OAuth env vars without leaking values', () => {
    expect(() => assertReleaseOAuthEnvConfigured({})).toThrow(/PV_GOOGLE_CLIENT_ID is missing/i)
    expect(() =>
      assertReleaseOAuthEnvConfigured({
        PV_GOOGLE_CLIENT_ID: '   ',
        PV_GOOGLE_CLIENT_SECRET: '   '
      })
    ).toThrow(/PV_GOOGLE_CLIENT_SECRET is missing/i)

    const badId = 'not-a-google-client-id-value'
    const secret = 'super-sensitive-secret-value'
    let caughtMsg = ''
    try {
      assertReleaseOAuthEnvConfigured({
        PV_GOOGLE_CLIENT_ID: badId,
        PV_GOOGLE_CLIENT_SECRET: secret
      })
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err)
    }
    expect(caughtMsg).toMatch(/\.apps\.googleusercontent\.com/i)
    expect(caughtMsg).not.toContain(badId)
    expect(caughtMsg).not.toContain(secret)
  })

  it('rejects release metadata files containing OAuth credentials without printing them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pv-oauth-leak-test-'))
    const secret = 'GOCSPX-fake-leak-check-12345'
    const clientId = '999888-fakeid.apps.googleusercontent.com'
    try {
      writeFileSync(join(dir, 'build-manifest.json'), JSON.stringify({ version: '0.1.4' }), 'utf8')
      writeFileSync(join(dir, 'latest.yml'), 'version: 0.1.4\n', 'utf8')
      writeFileSync(join(dir, 'SHA256SUMS.txt'), 'abc  Personal-Vault-Setup-0.1.4.exe\n', 'utf8')

      expect(() =>
        assertNoOAuthSecretsInReleaseFiles(dir, {
          PV_GOOGLE_CLIENT_ID: clientId,
          PV_GOOGLE_CLIENT_SECRET: secret
        })
      ).not.toThrow()

      writeFileSync(
        join(dir, 'build-manifest.json'),
        JSON.stringify({ version: '0.1.4', leaked: secret }),
        'utf8'
      )
      let leakErr = ''
      try {
        assertNoOAuthSecretsInReleaseFiles(dir, {
          PV_GOOGLE_CLIENT_ID: clientId,
          PV_GOOGLE_CLIENT_SECRET: secret
        })
      } catch (err) {
        leakErr = err instanceof Error ? err.message : String(err)
      }
      expect(leakErr).toMatch(/PV_GOOGLE_CLIENT_SECRET leaked into build-manifest\.json/i)
      expect(leakErr).not.toContain(secret)

      writeFileSync(join(dir, 'build-manifest.json'), JSON.stringify({ version: '0.1.4' }), 'utf8')
      writeFileSync(join(dir, 'latest.yml'), `version: 0.1.4\nclient: ${clientId}\n`, 'utf8')
      let idLeakErr = ''
      try {
        assertNoOAuthSecretsInReleaseFiles(dir, {
          PV_GOOGLE_CLIENT_ID: clientId,
          PV_GOOGLE_CLIENT_SECRET: secret
        })
      } catch (err) {
        idLeakErr = err instanceof Error ? err.message : String(err)
      }
      expect(idLeakErr).toMatch(/PV_GOOGLE_CLIENT_ID leaked into latest\.yml/i)
      expect(idLeakErr).not.toContain(clientId)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
