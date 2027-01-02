import { describe, expect, it } from 'vitest'
import {
  mapSearchErrorToUserMessage,
  sanitizeDiagnosticDetail
} from '../../src/renderer/src/utils/processing-errors'

describe('A7 — Search error sanitization and plain-language mapping', () => {
  it('strips Windows paths, POSIX paths, UNC paths, tokens, and stack traces from diagnostic details', () => {
    const raw = [
      'SQLITE_BUSY: database locked at C:\\Users\\Ron\\Vault\\catalog.db token=secret12345 Bearer eyJhbGciOiJIUzI1NiJ9',
      '    at queryCatalog (/home/ron/app/src/main/db.ts:42:11)',
      '    at handle (\\\\nas\\share\\library\\index.db:10:2)'
    ].join('\n')
    const clean = sanitizeDiagnosticDetail(raw)
    expect(clean).not.toContain('C:\\Users\\Ron')
    expect(clean).not.toContain('secret12345')
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(clean).not.toContain('/home/ron/')
    expect(clean).not.toContain('at queryCatalog')
    expect(clean).toContain('[local path]')
    expect(clean).toContain('[redacted]')
  })

  it('strips Electron IPC wrapper prefixes and Windows paths containing spaces', () => {
    const raw =
      "Error invoking remote method 'docVisual:search': Error: ENOENT: open C:\\Users\\Ron Doe\\My Photos\\clip 01.jpg failed"
    const clean = sanitizeDiagnosticDetail(raw)
    expect(clean).not.toContain('Error invoking remote method')
    expect(clean).not.toContain('Ron Doe')
    expect(clean).not.toContain('My Photos')
    expect(clean).toContain('[local path]')
  })

  it('never leaks raw technical error strings in userMessage', () => {
    const cases = [
      {
        err: new Error('SQLITE_ERROR: no such table: photos at D:\\secret\\vault.db'),
        source: 'photo search',
        forbidden: ['SQLITE_ERROR', 'no such table', 'D:\\secret']
      },
      {
        err: new Error('SearchTimeoutError: exceeded 15000ms token=abc123'),
        source: 'document search',
        forbidden: ['SearchTimeoutError', '15000ms', 'abc123']
      },
      {
        err: new Error('QUEUE_FULL: worker overloaded /Users/ron/data/index'),
        source: 'photo search',
        forbidden: ['QUEUE_FULL', '/Users/ron']
      },
      {
        err: new Error('ZodError: invalid_type at payload.query'),
        source: 'document filename search',
        forbidden: ['ZodError', 'invalid_type', 'payload.query']
      }
    ]
    for (const c of cases) {
      const mapped = mapSearchErrorToUserMessage(c.err, c.source)
      expect(mapped.userMessage.length).toBeGreaterThan(10)
      for (const bad of c.forbidden) {
        expect(mapped.userMessage).not.toContain(bad)
      }
    }
  })
})
