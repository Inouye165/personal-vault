#!/usr/bin/env node
/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike (Real Electron Harness)
 *
 * Launches under real Electron 45.2.3 (ELECTRON_RUN_AS_NODE=1) and runs
 * isolated worker-thread benchmarks and accuracy evaluations for:
 * - Humans: YuNet (MIT) + SFace (Apache-2.0) on CPU and DirectML
 * - Pets: RT-DETR R50vd (Apache-2.0) + DINOv2 ViT-S/14 (Apache-2.0) on CPU and DirectML
 * - Age-aware multi-reference matcher, EXIF orientation, corrupt files, and bitwise invariance
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import {
  computeEvaluationMetrics,
  cosineSimilarityNormalized,
  evaluateObservationAgainstIdentities
} from './age-aware-core.mjs'
import { DEFAULT_EVAL_CACHE_DIR, ensureModelsDownloaded } from './fetch-models.mjs'
import { prepareEvalDataset } from './prepare-eval-dataset.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)

if (!process.versions.electron) {
  const electronPath = require('../../node_modules/electron')
  console.log(`[people-pets-eval] Re-launching under Electron: ${electronPath}`)
  const child = spawnSync(
    electronPath,
    [fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    {
      cwd: __dirname,
      stdio: 'inherit',
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_NO_ATTACH_CONSOLE: '1'
      }
    }
  )
  process.exit(child.status ?? 1)
}

class SpikeWorkerClient {
  constructor(workerPath) {
    this.worker = new Worker(workerPath)
    this.nextId = 1
    this.pending = new Map()
    this.worker.on('message', (msg) => {
      const entry = this.pending.get(msg.id)
      if (entry) {
        this.pending.delete(msg.id)
        entry.resolve(msg)
      }
    })
    this.worker.on('error', (err) => {
      for (const [, entry] of this.pending) {
        entry.resolve({ status: 'error', code: 'WORKER_CRASHED', message: err.message })
      }
      this.pending.clear()
    })
  }

  call(payload) {
    const id = this.nextId++
    return new Promise((resolve) => {
      this.pending.set(id, { resolve })
      this.worker.postMessage({ id, ...payload })
    })
  }

  async close() {
    await this.call({ action: 'dispose' })
    await this.worker.terminate()
  }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase()
}

function mean(nums) {
  if (nums.length === 0) return 0
  return nums.reduce((a, b) => a + b, 0) / nums.length
}

function evaluateHumanSubset(entries, perImageResults) {
  const references = entries.filter((e) => e.domain === 'human' && e.role === 'reference')
  const queries = entries.filter(
    (e) =>
      (e.domain === 'human' && e.role === 'query') || (e.domain === 'none' && e.role === 'negative')
  )

  const identities = []
  for (const ref of references) {
    const res = perImageResults.get(ref.id)
    const obs = res?.observations?.[0]
    if (!obs) continue
    const id = ref.groundTruthIds[0]
    identities.push({
      id,
      name: id,
      species: 'human',
      birthday: { precision: 'unknown' },
      references: [
        {
          observationId: ref.id,
          vector: new Float32Array(obs.embedding),
          captureTimeMs: ref.captureYear ? Date.UTC(ref.captureYear, 6, 1) : null,
          dateReliability: ref.captureYear ? 'reliable_exif' : 'unknown'
        }
      ]
    })
  }

  const pairDetails = []
  const evalRecords = []
  const sameSims = []
  const diffSims = []
  let detectedFacesOnHumans = 0
  let expectedMinFacesOnHumans = 0
  let falseDetectionsOnNegative = 0

  for (const q of queries) {
    const res = perImageResults.get(q.id)
    const obsList = res?.observations ?? []
    if (q.domain === 'none') {
      falseDetectionsOnNegative += obsList.length
      continue
    }

    expectedMinFacesOnHumans += Math.max(1, q.groundTruthIds.length)
    detectedFacesOnHumans += obsList.length

    if (obsList.length === 0) {
      for (const gt of q.groundTruthIds) {
        evalRecords.push({ groundTruthId: gt, predictedId: null, decision: 'unknown' })
      }
      continue
    }

    // Compare each detected face against every reference identity
    const obsMatches = obsList.map((obs, idx) => {
      const vec = new Float32Array(obs.embedding)
      const evalRes = evaluateObservationAgainstIdentities(
        {
          observationId: `${q.id}#${idx}`,
          species: 'human',
          vector: vec,
          captureTimeMs: q.captureYear ? Date.UTC(q.captureYear, 6, 1) : null,
          dateReliability: q.captureYear ? 'reliable_exif' : 'unknown',
          rejectedIdentityIds: []
        },
        identities,
        {
          autoThreshold: 0.363, // OpenCV SFace official LFW cosine threshold
          reviewThreshold: 0.25,
          marginThreshold: 0.04,
          ageBoostWeight: 0
        }
      )
      return { idx, obs, evalRes }
    })

    for (const m of obsMatches) {
      const scores = {}
      for (const idObj of identities) {
        const sim = cosineSimilarityNormalized(
          new Float32Array(m.obs.embedding),
          idObj.references[0].vector
        )
        scores[idObj.id] = Number(sim.toFixed(4))
        if (
          q.groundTruthIds.includes(idObj.id) &&
          m.evalRes.bestCandidate?.identityId === idObj.id
        ) {
          sameSims.push(sim)
        } else if (!q.groundTruthIds.includes(idObj.id)) {
          diffSims.push(sim)
        }
      }
      pairDetails.push({
        queryId: q.id,
        faceIndex: m.idx,
        confidence: Number(m.obs.confidence.toFixed(4)),
        groundTruthIds: q.groundTruthIds,
        decision: m.evalRes.decision,
        predictedId: m.evalRes.bestCandidate?.identityId ?? null,
        topScore: m.evalRes.bestCandidate
          ? Number(m.evalRes.bestCandidate.rawVisualScore.toFixed(4))
          : null,
        scores
      })
    }

    if (q.groundTruthIds.length === 0) {
      // Unknown distractor (e.g., Marie Curie)
      for (const m of obsMatches) {
        evalRecords.push({
          groundTruthId: null,
          predictedId: m.evalRes.bestCandidate?.identityId ?? null,
          decision: m.evalRes.decision
        })
      }
    } else if (q.groundTruthIds.length === 1) {
      const primary = obsMatches[0]
      evalRecords.push({
        groundTruthId: q.groundTruthIds[0],
        predictedId: primary.evalRes.bestCandidate?.identityId ?? null,
        decision: primary.evalRes.decision
      })
    } else {
      // Multi-person photo: match each expected identity to best matching observation
      for (const gt of q.groundTruthIds) {
        const bestForGt = obsMatches
          .slice()
          .sort(
            (a, b) =>
              (b.evalRes.bestCandidate?.identityId === gt
                ? b.evalRes.bestCandidate.rawVisualScore
                : -1) -
              (a.evalRes.bestCandidate?.identityId === gt
                ? a.evalRes.bestCandidate.rawVisualScore
                : -1)
          )[0]
        evalRecords.push({
          groundTruthId: gt,
          predictedId: bestForGt?.evalRes.bestCandidate?.identityId ?? null,
          decision: bestForGt?.evalRes.decision ?? 'unknown'
        })
      }
    }
  }

  return {
    referenceCount: references.length,
    queryCount: queries.length,
    detectedFacesOnHumans,
    expectedMinFacesOnHumans,
    falseDetectionsOnNegative,
    sameIdentitySimilarity: {
      min: sameSims.length ? Number(Math.min(...sameSims).toFixed(4)) : null,
      mean: sameSims.length ? Number(mean(sameSims).toFixed(4)) : null,
      max: sameSims.length ? Number(Math.max(...sameSims).toFixed(4)) : null
    },
    differentIdentitySimilarity: {
      min: diffSims.length ? Number(Math.min(...diffSims).toFixed(4)) : null,
      mean: diffSims.length ? Number(mean(diffSims).toFixed(4)) : null,
      max: diffSims.length ? Number(Math.max(...diffSims).toFixed(4)) : null
    },
    metrics: computeEvaluationMetrics(evalRecords),
    pairDetails
  }
}

function evaluatePetSubset(entries, perImageResults) {
  const references = entries.filter((e) => e.domain === 'pet' && e.role === 'reference')
  const queries = entries.filter(
    (e) =>
      (e.domain === 'pet' && e.role === 'query') || (e.domain === 'none' && e.role === 'negative')
  )

  const identities = []
  for (const ref of references) {
    const res = perImageResults.get(ref.id)
    const obs = res?.observations?.[0]
    if (!obs) continue
    const id = ref.groundTruthIds[0]
    identities.push({
      id,
      name: id,
      species: ref.species,
      birthday: { precision: 'unknown' },
      references: [
        {
          observationId: ref.id,
          vector: new Float32Array(obs.embedding),
          captureTimeMs: ref.captureYear ? Date.UTC(ref.captureYear, 6, 1) : null,
          dateReliability: ref.captureYear ? 'reliable_exif' : 'unknown'
        }
      ]
    })
  }

  const pairDetails = []
  const evalRecords = []
  const sameSims = []
  const diffSameSpeciesSims = []
  let detectedPets = 0
  let expectedMinPets = 0
  let falseDetectionsOnNegative = 0

  for (const q of queries) {
    const res = perImageResults.get(q.id)
    const obsList = res?.observations ?? []
    if (q.domain === 'none') {
      falseDetectionsOnNegative += obsList.length
      continue
    }

    const expectedAnimals =
      q.id === 'golden_unknown_two_dogs' ? 2 : Math.max(1, q.groundTruthIds.length)
    expectedMinPets += expectedAnimals
    detectedPets += obsList.length

    if (obsList.length === 0) {
      for (const gt of q.groundTruthIds) {
        evalRecords.push({ groundTruthId: gt, predictedId: null, decision: 'unknown' })
      }
      continue
    }

    const obsMatches = obsList.map((obs, idx) => {
      const vec = new Float32Array(obs.embedding)
      const evalRes = evaluateObservationAgainstIdentities(
        {
          observationId: `${q.id}#${idx}`,
          species: obs.species,
          vector: vec,
          captureTimeMs: q.captureYear ? Date.UTC(q.captureYear, 6, 1) : null,
          dateReliability: q.captureYear ? 'reliable_exif' : 'unknown',
          rejectedIdentityIds: []
        },
        identities,
        {
          autoThreshold: 0.72,
          reviewThreshold: 0.52,
          marginThreshold: 0.04,
          ageBoostWeight: 0
        }
      )
      return { idx, obs, evalRes }
    })

    for (const m of obsMatches) {
      const scores = {}
      for (const idObj of identities) {
        if (idObj.species !== m.obs.species) continue
        const sim = cosineSimilarityNormalized(
          new Float32Array(m.obs.embedding),
          idObj.references[0].vector
        )
        scores[idObj.id] = Number(sim.toFixed(4))
        if (q.groundTruthIds.includes(idObj.id)) {
          sameSims.push(sim)
        } else {
          diffSameSpeciesSims.push(sim)
        }
      }
      pairDetails.push({
        queryId: q.id,
        animalIndex: m.idx,
        detectedSpecies: m.obs.species,
        confidence: Number(m.obs.confidence.toFixed(4)),
        groundTruthIds: q.groundTruthIds,
        decision: m.evalRes.decision,
        predictedId: m.evalRes.bestCandidate?.identityId ?? null,
        topScore: m.evalRes.bestCandidate
          ? Number(m.evalRes.bestCandidate.rawVisualScore.toFixed(4))
          : null,
        scores
      })
    }

    if (q.groundTruthIds.length === 0) {
      for (const m of obsMatches) {
        evalRecords.push({
          groundTruthId: null,
          predictedId: m.evalRes.bestCandidate?.identityId ?? null,
          decision: m.evalRes.decision
        })
      }
    } else {
      const primary = obsMatches[0]
      evalRecords.push({
        groundTruthId: q.groundTruthIds[0],
        predictedId: primary.evalRes.bestCandidate?.identityId ?? null,
        decision: primary.evalRes.decision
      })
    }
  }

  return {
    referenceCount: references.length,
    queryCount: queries.length,
    detectedPets,
    expectedMinPets,
    falseDetectionsOnNegative,
    sameIdentitySimilarity: {
      min: sameSims.length ? Number(Math.min(...sameSims).toFixed(4)) : null,
      mean: sameSims.length ? Number(mean(sameSims).toFixed(4)) : null,
      max: sameSims.length ? Number(Math.max(...sameSims).toFixed(4)) : null
    },
    differentSameSpeciesSimilarity: {
      min: diffSameSpeciesSims.length ? Number(Math.min(...diffSameSpeciesSims).toFixed(4)) : null,
      mean: diffSameSpeciesSims.length ? Number(mean(diffSameSpeciesSims).toFixed(4)) : null,
      max: diffSameSpeciesSims.length ? Number(Math.max(...diffSameSpeciesSims).toFixed(4)) : null
    },
    metrics: computeEvaluationMetrics(evalRecords),
    pairDetails
  }
}

async function runProviderBenchmark(workerPath, models, dataset, executionProvider) {
  const client = new SpikeWorkerClient(workerPath)
  const humanImages = dataset.entries.filter((e) => e.domain === 'human' || e.domain === 'none')
  const petImages = dataset.entries.filter((e) => e.domain === 'pet' || e.domain === 'none')

  const hLoop = monitorEventLoopDelay({ resolution: 10 })
  hLoop.enable()

  try {
    const humanInit = await client.call({
      action: 'init_human',
      yunetPath: models.yunet.path,
      sfacePath: models.sface.path,
      executionProvider
    })
    if (humanInit.status !== 'ok') {
      return { executionProvider, error: humanInit.message || humanInit.code }
    }

    const humanResults = new Map()
    const humanTimings = []
    for (const item of humanImages) {
      const res = await client.call({ action: 'process_human', imagePath: item.path })
      humanResults.set(item.id, res)
      if (res.status === 'ok' && item.role !== 'edge_case') {
        humanTimings.push(res.timings.totalMs)
      }
    }

    const petInit = await client.call({
      action: 'init_pet',
      rtdetrPath: models.rtdetr_q.path,
      dinov2Path: models.dinov2_small.path,
      executionProvider
    })
    if (petInit.status !== 'ok') {
      return { executionProvider, error: petInit.message || petInit.code }
    }

    const petResults = new Map()
    const petTimings = []
    for (const item of petImages) {
      const res = await client.call({ action: 'process_pet', imagePath: item.path })
      petResults.set(item.id, res)
      if (res.status === 'ok' && item.role !== 'edge_case') {
        petTimings.push(res.timings.totalMs)
      }
    }

    // Edge cases
    const exifRes = humanResults.get('edge_exif_orientation6')
    const obamaRefVec = new Float32Array(
      humanResults.get('obama_ref_2012').observations[0].embedding
    )
    const exifSimilarity = exifRes?.observations?.[0]
      ? Number(
          cosineSimilarityNormalized(
            obamaRefVec,
            new Float32Array(exifRes.observations[0].embedding)
          ).toFixed(4)
        )
      : null

    const corruptEntry = dataset.entries.find((e) => e.id === 'edge_corrupt_truncated')
    const corruptHumanRes = await client.call({
      action: 'process_human',
      imagePath: corruptEntry.path
    })

    hLoop.disable()
    const rssMiB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2))
    const p95LoopDelayMs = Number((hLoop.percentile(95) / 1e6).toFixed(2))
    const maxLoopDelayMs = Number((hLoop.max / 1e6).toFixed(2))

    // Exclude cold first inference from warm average when >= 2 samples
    const humanWarm = humanTimings.length > 1 ? humanTimings.slice(1) : humanTimings
    const petWarm = petTimings.length > 1 ? petTimings.slice(1) : petTimings
    const humanWarmMeanMs = Number(mean(humanWarm).toFixed(2))
    const petWarmMeanMs = Number(mean(petWarm).toFixed(2))

    return {
      executionProvider,
      performance: {
        humanColdLoadMs: Number(humanInit.loadMs.toFixed(2)),
        humanFirstImageMs: Number((humanTimings[0] ?? 0).toFixed(2)),
        humanWarmMeanMs,
        humanThroughputImgPerSec:
          humanWarmMeanMs > 0 ? Number((1000 / humanWarmMeanMs).toFixed(2)) : 0,
        petColdLoadMs: Number(petInit.loadMs.toFixed(2)),
        petFirstImageMs: Number((petTimings[0] ?? 0).toFixed(2)),
        petWarmMeanMs,
        petThroughputImgPerSec: petWarmMeanMs > 0 ? Number((1000 / petWarmMeanMs).toFixed(2)) : 0,
        processRssMiB: rssMiB,
        parentLoopDelayP95Ms: p95LoopDelayMs,
        parentLoopDelayMaxMs: maxLoopDelayMs
      },
      edgeCases: {
        exifOrientation6DetectedFaces: exifRes?.observations?.length ?? 0,
        exifOrientation6SimilarityToUprightRef: exifSimilarity,
        corruptFileStatus: corruptHumanRes.status,
        corruptFileCode: corruptHumanRes.code ?? null
      },
      humanEval: evaluateHumanSubset(dataset.entries, humanResults),
      petEval: evaluatePetSubset(dataset.entries, petResults)
    }
  } finally {
    await client.close()
  }
}

async function main() {
  const tStart = performance.now()
  const models = await ensureModelsDownloaded(DEFAULT_EVAL_CACHE_DIR)
  const dataset = await prepareEvalDataset(DEFAULT_EVAL_CACHE_DIR)

  const beforeHashes = new Map()
  for (const entry of dataset.entries) {
    beforeHashes.set(entry.id, sha256File(entry.path))
  }

  const workerPath = join(__dirname, 'spike-worker.mjs')
  const cpuReport = await runProviderBenchmark(workerPath, models, dataset, 'cpu')
  const dmlReport = await runProviderBenchmark(workerPath, models, dataset, 'dml')

  let bitwiseInvarianceOk = true
  for (const entry of dataset.entries) {
    if (sha256File(entry.path) !== beforeHashes.get(entry.id)) {
      bitwiseInvarianceOk = false
    }
  }

  const report = {
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    allModelsCachedOffline: Object.values(models).every((m) => m.cached),
    totalDurationMs: Number((performance.now() - tStart).toFixed(2)),
    bitwiseSourceInvariance: bitwiseInvarianceOk,
    datasetLimitations: dataset.limitations,
    cpu: cpuReport,
    directml: dmlReport
  }

  const reportPath = join(DEFAULT_EVAL_CACHE_DIR, 'stage-1-eval-report.json')
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(`[people-pets-eval] Report written to ${reportPath}`)
  console.log(JSON.stringify(report, null, 2))
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
