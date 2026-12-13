#!/usr/bin/env node
/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike: Model Fetcher
 *
 * Downloads pinned, permissively licensed ONNX models into an isolated
 * external cache directory (default: D:\workspace\pv-people-pets-eval-cache\models)
 * and verifies exact byte sizes and SHA-256 digests. Re-runs with cached files
 * make zero network requests.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DEFAULT_EVAL_CACHE_DIR =
  process.env.PV_PETS_EVAL_CACHE_DIR || 'D:\\workspace\\pv-people-pets-eval-cache'

export const PINNED_STAGE1_MODELS = [
  {
    key: 'yunet',
    repo: 'opencv/face_detection_yunet',
    commit: '3cc26e7f1014a5ee5d74a42acee58bafc9d0a310',
    relativePath: 'face_detection_yunet_2023mar.onnx',
    expectedBytes: 232589,
    expectedSha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    license: 'MIT'
  },
  {
    key: 'sface',
    repo: 'opencv/face_recognition_sface',
    commit: '3d7082438a6e4551e840c9b2bb60b71e8da4b524',
    relativePath: 'face_recognition_sface_2021dec.onnx',
    expectedBytes: 38696353,
    expectedSha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
    license: 'Apache-2.0'
  },
  {
    key: 'rtdetr_q',
    repo: 'onnx-community/rtdetr_r50vd',
    commit: 'b5266597ef253407995497df94da34f244bbec05',
    relativePath: 'onnx/model_quantized.onnx',
    expectedBytes: 45463461,
    expectedSha256: '0d24ff05f00509f63d8eb374666cbd6be24eeaffc3148ea076ce464d12971b14',
    license: 'Apache-2.0 (base PekingU/rtdetr_r50vd)'
  },
  {
    key: 'dinov2_small',
    repo: 'onnx-community/dinov2-small-ONNX',
    commit: '08c606e3123472a388efa59181b677d428f69bbd',
    relativePath: 'onnx/model.onnx',
    expectedBytes: 88513997,
    expectedSha256: '6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18',
    license: 'Apache-2.0 (base facebook/dinov2-small)'
  }
]

function computeSha256(buf) {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

export function getModelFilePath(cacheRoot, spec) {
  const safeRepoDir = spec.repo.replace('/', '--')
  return join(cacheRoot, 'models', `${safeRepoDir}@${spec.commit.slice(0, 8)}`, spec.relativePath)
}

export async function ensureModelsDownloaded(cacheRoot = DEFAULT_EVAL_CACHE_DIR) {
  const results = {}

  for (const spec of PINNED_STAGE1_MODELS) {
    const destPath = getModelFilePath(cacheRoot, spec)
    mkdirSync(dirname(destPath), { recursive: true })

    let valid = false

    if (existsSync(destPath)) {
      const existing = readFileSync(destPath)
      if (existing.length === spec.expectedBytes) {
        const sha256 = computeSha256(existing)
        if (sha256 === spec.expectedSha256) {
          valid = true
          results[spec.key] = {
            ...spec,
            path: destPath,
            bytes: existing.length,
            sha256,
            cached: true
          }
        }
      }
    }

    if (!valid) {
      const url = `https://huggingface.co/${spec.repo}/resolve/${spec.commit}/${spec.relativePath}`
      console.log(
        `[fetch-models] Downloading ${spec.key} (${spec.repo}/${spec.relativePath}, ${(
          spec.expectedBytes /
          (1024 * 1024)
        ).toFixed(2)} MiB)...`
      )
      const res = await fetch(url)
      if (!res.ok) {
        throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length !== spec.expectedBytes) {
        throw new Error(
          `Byte size mismatch for ${spec.key}: expected ${spec.expectedBytes}, got ${buf.length}`
        )
      }
      const sha256 = computeSha256(buf)
      if (sha256 !== spec.expectedSha256) {
        throw new Error(
          `SHA-256 mismatch for ${spec.key}: expected ${spec.expectedSha256}, got ${sha256}`
        )
      }
      writeFileSync(destPath, buf)
      results[spec.key] = {
        ...spec,
        path: destPath,
        bytes: buf.length,
        sha256,
        cached: false
      }
    }
  }

  return results
}

if (
  import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('fetch-models.mjs')
) {
  ensureModelsDownloaded()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2))
    })
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}
