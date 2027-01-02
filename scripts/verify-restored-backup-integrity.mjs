#!/usr/bin/env node
/**
 * CLI wrapper for verifyRestoredBackupIntegrity().
 * Prints JSON summary to stdout and always exits 0 iff result.ok === true, else 1.
 */

import {
  resolveVerifierPaths,
  verifyRestoredBackupIntegrity
} from './lib/restored-backup-integrity.mjs'

function getArg(name, fallback = null) {
  const idx = process.argv.indexOf(name)
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1]
  }
  const prefix = `${name}=`
  const match = process.argv.find((arg) => arg.startsWith(prefix))
  return match ? match.slice(prefix.length) : fallback
}

const restoredProfileDir = getArg('--restored-profile-dir')
const restoredVaultDir = getArg('--restored-vault-dir')
const manifestPath = getArg('--manifest-path')
const sourcesRoot = getArg('--sources-root')
const snapshotStage = getArg('--snapshot-stage', 'incremental')
const expectedSchemaRaw = getArg('--expected-schema', '35')
const expectedSchema = Number.parseInt(expectedSchemaRaw, 10)

if (!restoredProfileDir || !restoredVaultDir || !manifestPath || !sourcesRoot) {
  console.error(
    JSON.stringify({
      ok: false,
      errors: [
        'Required arguments: --restored-profile-dir, --restored-vault-dir, --manifest-path, --sources-root'
      ]
    })
  )
  process.exit(2)
}

if (!Number.isInteger(expectedSchema) || expectedSchema <= 0) {
  console.error(
    JSON.stringify({
      ok: false,
      errors: [`Invalid --expected-schema value: ${expectedSchemaRaw}`]
    })
  )
  process.exit(2)
}

const paths = resolveVerifierPaths({
  restoredProfileDir,
  restoredVaultDir,
  manifestPath,
  sourcesRoot
})

const result = verifyRestoredBackupIntegrity({
  ...paths,
  snapshotStage,
  expectedSchema
})

console.log(JSON.stringify(result, null, 2))
process.exit(result.ok === true ? 0 : 1)
