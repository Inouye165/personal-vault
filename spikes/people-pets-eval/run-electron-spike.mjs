#!/usr/bin/env node
/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike (Real Electron Harness)
 *
 * Launches under real Electron 45.2.3 (ELECTRON_RUN_AS_NODE=1) and runs
 * isolated worker-thread benchmarks and corrected identity-blind spatial
 * ground-truth evaluations for:
 * - Humans: YuNet (MIT) + SFace (Apache-2.0) on CPU and DirectML
 * - Pets: RT-DETR R50vd (Apache-2.0) + DINOv2 ViT-S/14 (Apache-2.0) on CPU and DirectML
 * - Visual-only vs age-aware comparison + pre-birth guard + Bo vs Sunny crop/pooling study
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
  evaluateObservationAgainstIdentities,
  matchDetectionsToGroundTruth
} from './age-aware-core.mjs'
import {
  clusterObservationsIncremental,
  cosineSimilarityNormalized,
  decideObservationMatch,
  selectBestReferenceObservation
} from '../../src/shared/people/matching-core.mjs'
import { DEFAULT_EVAL_CACHE_DIR, ensureModelsDownloaded } from './fetch-models.mjs'
import { IDENTITY_BIRTHDAYS, prepareEvalDataset } from './prepare-eval-dataset.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const APP_THRESHOLDS = JSON.parse(
  readFileSync(join(__dirname, '../../src/shared/people/recognition-thresholds.json'), 'utf8')
)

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

/**
 * Identity-blind spatial matching + independent scoring of EVERY detected observation.
 * No knowledge of expected identity influences which observation is evaluated.
 */
function evaluateSpatialDomain({
  domain,
  entries,
  perImageResults,
  evalOptions,
  extraReferenceIds = [],
  useAppMatchingCore = false
}) {
  const subjectKind = domain === 'human' ? 'human_face' : 'pet'
  const appThresholds = domain === 'human' ? APP_THRESHOLDS.human : APP_THRESHOLDS.pet
  const references = entries.filter(
    (e) => e.domain === domain && (e.role === 'reference' || extraReferenceIds.includes(e.id))
  )
  const queries = entries.filter(
    (e) =>
      ((e.domain === domain && e.role === 'query') ||
        (e.domain === 'none' && e.role === 'negative')) &&
      !extraReferenceIds.includes(e.id)
  )

  const identitiesMap = new Map()
  for (const ref of references) {
    const res = perImageResults.get(ref.id)
    const obs = useAppMatchingCore
      ? selectBestReferenceObservation(res?.observations ?? [])
      : res?.observations?.[0]
    if (!obs) continue
    const id = ref.groundTruthIds[0]
    if (!identitiesMap.has(id)) {
      identitiesMap.set(id, {
        id,
        name: id,
        species: ref.species ?? (domain === 'human' ? 'human' : 'dog'),
        birthday: IDENTITY_BIRTHDAYS[id] ?? { precision: 'unknown' },
        references: []
      })
    }
    identitiesMap.get(id).references.push({
      observationId: ref.id,
      species: obs.species ?? ref.species ?? (domain === 'human' ? 'human' : 'dog'),
      vector: new Float32Array(obs.embedding),
      captureTimeMs: ref.captureYear ? Date.UTC(ref.captureYear, 6, 1) : null,
      dateReliability: ref.captureYear ? 'reliable_exif' : 'unknown'
    })
  }
  const identities = [...identitiesMap.values()]
  const refsByIdentity = new Map(
    identities.map((idObj) => [
      idObj.id,
      idObj.references.map((r) => ({ identityId: idObj.id, species: r.species, vector: r.vector }))
    ])
  )
  const birthdayByIdentity = new Map(identities.map((idObj) => [idObj.id, idObj.birthday]))

  const pairDetails = []
  const evalRecords = []
  const sameSims = []
  const diffSameSpeciesSims = []

  let totalGtRegions = 0
  let matchedGtRegions = 0
  let missedGtRegions = 0
  let duplicateDetectionsCount = 0
  let unexpectedDetectionsCount = 0
  let falseDetectionsOnNegative = 0

  for (const q of queries) {
    const res = perImageResults.get(q.id)
    const obsList = res?.observations ?? []
    if (q.domain === 'none') {
      falseDetectionsOnNegative += obsList.length
      for (let i = 0; i < obsList.length; i++) {
        const vec = new Float32Array(obsList[i].embedding)
        if (useAppMatchingCore) {
          const coreRes = decideObservationMatch({
            subjectKind,
            obs: {
              species: obsList[i].species,
              vector: vec,
              dateReliable: Boolean(q.captureYear),
              captureDateIso: q.captureYear ? `${q.captureYear}-07-01` : null,
              rejectedIdentityIds: []
            },
            refsByIdentity,
            thresholds: appThresholds,
            birthdayByIdentity
          })
          evalRecords.push({
            groundTruthId: null,
            predictedId: coreRes.identityId ?? coreRes.suggestedIdentityId ?? null,
            decision: coreRes.assignmentState
          })
        } else {
          const evalRes = evaluateObservationAgainstIdentities(
            {
              observationId: `${q.id}#neg-${i}`,
              species: obsList[i].species,
              vector: vec,
              captureTimeMs: q.captureYear ? Date.UTC(q.captureYear, 6, 1) : null,
              dateReliability: q.captureYear ? 'reliable_exif' : 'unknown',
              rejectedIdentityIds: []
            },
            identities,
            evalOptions
          )
          evalRecords.push({
            groundTruthId: null,
            predictedId: evalRes.bestCandidate?.identityId ?? null,
            decision: evalRes.decision
          })
        }
      }
      continue
    }

    const gtRegions = q.groundTruthRegions ?? []
    totalGtRegions += gtRegions.length

    const spatial = matchDetectionsToGroundTruth(obsList, gtRegions, 0.3)
    matchedGtRegions += spatial.matched.length
    missedGtRegions += spatial.missedGroundTruth.length
    duplicateDetectionsCount += spatial.duplicateDetections.length
    unexpectedDetectionsCount += spatial.unexpectedDetections.length

    for (const missed of spatial.missedGroundTruth) {
      evalRecords.push({
        groundTruthId: missed.identityId,
        predictedId: null,
        decision: 'unknown'
      })
      pairDetails.push({
        queryId: q.id,
        status: 'missed_gt',
        groundTruthId: missed.identityId,
        decision: 'unknown',
        predictedId: null,
        topScore: null
      })
    }

    // Score every spatially matched observation + every duplicate/unexpected detection
    const toScore = [
      ...spatial.matched.map((m) => ({
        status: 'matched_gt',
        detIdx: m.detectionIndex,
        det: m.detection,
        groundTruthId: m.gt.identityId,
        iou: Number(m.iou.toFixed(4))
      })),
      ...spatial.duplicateDetections.map((d) => ({
        status: 'duplicate_detection',
        detIdx: d.detectionIndex,
        det: d.detection,
        groundTruthId: null,
        iou: Number(d.iou.toFixed(4))
      })),
      ...spatial.unexpectedDetections.map((u) => ({
        status: 'unexpected_detection',
        detIdx: u.detectionIndex,
        det: u.detection,
        groundTruthId: null,
        iou: 0
      }))
    ]

    for (const item of toScore) {
      const vec = new Float32Array(item.det.embedding)
      const evalRes = useAppMatchingCore
        ? (() => {
            const coreRes = decideObservationMatch({
              subjectKind,
              obs: {
                species: item.det.species,
                vector: vec,
                dateReliable: Boolean(q.captureYear),
                captureDateIso: q.captureYear ? `${q.captureYear}-07-01` : null,
                rejectedIdentityIds: []
              },
              refsByIdentity,
              thresholds: appThresholds,
              birthdayByIdentity
            })
            return {
              decision: coreRes.assignmentState,
              bestCandidate:
                coreRes.identityId ||
                coreRes.suggestedIdentityId ||
                coreRes.suggestionScore !== null
                  ? {
                      identityId: coreRes.identityId ?? coreRes.suggestedIdentityId,
                      rawVisualScore: coreRes.suggestionScore ?? 0,
                      combinedScore: coreRes.suggestionScore ?? 0
                    }
                  : null
            }
          })()
        : evaluateObservationAgainstIdentities(
            {
              observationId: `${q.id}#${item.detIdx}`,
              species: item.det.species,
              vector: vec,
              captureTimeMs: q.captureYear ? Date.UTC(q.captureYear, 6, 1) : null,
              dateReliability: q.captureYear ? 'reliable_exif' : 'unknown',
              rejectedIdentityIds: []
            },
            identities,
            evalOptions
          )

      const scores = {}
      for (const idObj of identities) {
        if (item.det.species && idObj.species !== item.det.species) continue
        let maxSim = -1
        for (const ref of idObj.references) {
          const s = cosineSimilarityNormalized(vec, ref.vector)
          if (s > maxSim) maxSim = s
        }
        scores[idObj.id] = Number(maxSim.toFixed(4))
        if (item.status === 'matched_gt') {
          if (item.groundTruthId === idObj.id) {
            sameSims.push(maxSim)
          } else {
            diffSameSpeciesSims.push(maxSim)
          }
        }
      }

      evalRecords.push({
        groundTruthId: item.groundTruthId,
        predictedId: evalRes.bestCandidate?.identityId ?? null,
        decision: evalRes.decision
      })

      pairDetails.push({
        queryId: q.id,
        observationIndex: item.detIdx,
        spatialStatus: item.status,
        spatialIoU: item.iou,
        detectedSpecies: item.det.species,
        confidence: Number(item.det.confidence.toFixed(4)),
        groundTruthId: item.groundTruthId,
        decision: evalRes.decision,
        predictedId: evalRes.bestCandidate?.identityId ?? null,
        topRawScore: evalRes.bestCandidate
          ? Number(evalRes.bestCandidate.rawVisualScore.toFixed(4))
          : null,
        topCombinedScore: evalRes.bestCandidate
          ? Number(evalRes.bestCandidate.combinedScore.toFixed(4))
          : null,
        scores
      })
    }
  }

  return {
    referenceCount: references.length,
    queryImageCount: queries.length,
    detectionMetrics: {
      totalGtRegions,
      matchedGtRegions,
      missedGtRegions,
      duplicateDetectionsCount,
      unexpectedDetectionsCount,
      falseDetectionsOnNegative,
      detectionRecall:
        totalGtRegions > 0 ? Number((matchedGtRegions / totalGtRegions).toFixed(4)) : 1,
      detectionPrecision:
        matchedGtRegions +
          duplicateDetectionsCount +
          unexpectedDetectionsCount +
          falseDetectionsOnNegative >
        0
          ? Number(
              (
                matchedGtRegions /
                (matchedGtRegions +
                  duplicateDetectionsCount +
                  unexpectedDetectionsCount +
                  falseDetectionsOnNegative)
              ).toFixed(4)
            )
          : 1
    },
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

function evaluateAutomaticClustering({ domain, entries, perImageResults, clusterSimilarity }) {
  const subjectKind = domain === 'human' ? 'human_face' : 'pet'
  const domainEntries = entries.filter(
    (e) => e.domain === domain && (e.role === 'reference' || e.role === 'query')
  )
  const observations = []
  for (const entry of domainEntries) {
    const res = perImageResults.get(entry.id)
    const obsList = res?.observations ?? []
    const gtRegions = entry.groundTruthRegions ?? []
    if (gtRegions.length > 0) {
      const spatial = matchDetectionsToGroundTruth(obsList, gtRegions, 0.3)
      for (const m of spatial.matched) {
        observations.push({
          entryId: entry.id,
          species: m.detection.species,
          vector: new Float32Array(m.detection.embedding),
          groundTruthId: m.gt.identityId
        })
      }
    } else if (obsList[0] && entry.groundTruthIds?.[0]) {
      observations.push({
        entryId: entry.id,
        species: obsList[0].species,
        vector: new Float32Array(obsList[0].embedding),
        groundTruthId: entry.groundTruthIds[0]
      })
    }
  }

  let seq = 0
  const { clusters } = clusterObservationsIncremental({
    subjectKind,
    existingClusters: [],
    observations,
    clusterSimilarity,
    createClusterId: () => `eval-cluster-${++seq}`
  })

  const distinctGtIds = new Set(observations.map((o) => o.groundTruthId))
  let incorrectMerges = 0
  const clustersByGt = new Map()
  for (const c of clusters) {
    const gtSet = new Set(c.memberObs.map((m) => m.groundTruthId))
    if (gtSet.size > 1) incorrectMerges++
    for (const gtId of gtSet) {
      clustersByGt.set(gtId, (clustersByGt.get(gtId) ?? 0) + 1)
    }
  }
  let incorrectSplits = 0
  for (const [, count] of clustersByGt.entries()) {
    if (count > 1) incorrectSplits++
  }

  return {
    sampleObservations: observations.length,
    distinctSubjects: distinctGtIds.size,
    clustersFormed: clusters.length,
    incorrectMerges,
    incorrectSplits,
    clusterSimilarity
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
      const res = await client.call({
        action: 'process_pet',
        imagePath: item.path,
        options: { cropMargin: 0.05, featureMode: 'cls' }
      })
      petResults.set(item.id, res)
      if (res.status === 'ok' && item.role !== 'edge_case') {
        petTimings.push(res.timings.totalMs)
      }
    }

    // Tighter crop + center patch pooling study on pets (Stage 1 correction D)
    const petTightResults = new Map()
    for (const item of petImages) {
      const res = await client.call({
        action: 'process_pet',
        imagePath: item.path,
        options: { cropMargin: 0, featureMode: 'center_patch_cls' }
      })
      petTightResults.set(item.id, res)
    }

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

    // Pre-birth guard verification on real SFace embedding (Obama born 1961, synthetic date 1950)
    const obamaQueryVec = new Float32Array(
      humanResults.get('obama_query_2009').observations[0].embedding
    )
    const preBirthTest = evaluateObservationAgainstIdentities(
      {
        observationId: 'prebirth_probe',
        species: 'human',
        vector: obamaQueryVec,
        captureTimeMs: Date.UTC(1950, 0, 1),
        dateReliability: 'reliable_exif',
        rejectedIdentityIds: []
      },
      [
        {
          id: 'barack_obama',
          name: 'Barack Obama',
          species: 'human',
          birthday: IDENTITY_BIRTHDAYS.barack_obama,
          references: [
            {
              observationId: 'obama_ref_2012',
              vector: obamaRefVec,
              captureTimeMs: Date.UTC(2012, 6, 1),
              dateReliability: 'reliable_exif'
            }
          ]
        }
      ],
      { autoThreshold: 0.363, reviewThreshold: 0.25, marginThreshold: 0.04, ageBoostWeight: 0.08 }
    )

    hLoop.disable()
    const rssMiB = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2))
    const p95LoopDelayMs = Number((hLoop.percentile(95) / 1e6).toFixed(2))
    const maxLoopDelayMs = Number((hLoop.max / 1e6).toFixed(2))

    const humanWarm = humanTimings.length > 1 ? humanTimings.slice(1) : humanTimings
    const petWarm = petTimings.length > 1 ? petTimings.slice(1) : petTimings
    const humanWarmMeanMs = Number(mean(humanWarm).toFixed(2))
    const petWarmMeanMs = Number(mean(petWarm).toFixed(2))

    const appHumanOpts = {
      autoThreshold: APP_THRESHOLDS.human.autoSimilarity,
      reviewThreshold: APP_THRESHOLDS.human.reviewSimilarity,
      marginThreshold: APP_THRESHOLDS.human.autoMargin,
      ageBoostWeight: 0
    }
    const appPetOpts = {
      autoThreshold: APP_THRESHOLDS.pet.autoSimilarity,
      reviewThreshold: APP_THRESHOLDS.pet.reviewSimilarity,
      marginThreshold: APP_THRESHOLDS.pet.autoMargin,
      ageBoostWeight: 0
    }

    const expHumanVisualOnlyOpts = {
      autoThreshold: 0.363,
      reviewThreshold: 0.25,
      marginThreshold: 0.04,
      ageBoostWeight: 0
    }
    const expHumanAgeAwareOpts = { ...expHumanVisualOnlyOpts, ageBoostWeight: 0.08 }

    const expPetVisualOnlyOpts = {
      autoThreshold: 0.72,
      reviewThreshold: 0.52,
      marginThreshold: 0.04,
      ageBoostWeight: 0
    }
    const expPetAgeAwareOpts = { ...expPetVisualOnlyOpts, ageBoostWeight: 0.08 }

    return {
      executionProvider,
      applicationThresholds: APP_THRESHOLDS,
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
        corruptFileCode: corruptHumanRes.code ?? null,
        preBirthGuardDecision: preBirthTest.decision,
        preBirthGuardConflictFlag: preBirthTest.bestCandidate?.preBirthConflict ?? false
      },
      humanEvalApp: evaluateSpatialDomain({
        domain: 'human',
        entries: dataset.entries,
        perImageResults: humanResults,
        evalOptions: appHumanOpts,
        useAppMatchingCore: true
      }),
      humanClusteringApp: evaluateAutomaticClustering({
        domain: 'human',
        entries: dataset.entries,
        perImageResults: humanResults,
        clusterSimilarity: APP_THRESHOLDS.human.clusterSimilarity
      }),
      petEvalApp: evaluateSpatialDomain({
        domain: 'pet',
        entries: dataset.entries,
        perImageResults: petTightResults,
        evalOptions: appPetOpts,
        useAppMatchingCore: true
      }),
      petEvalMultiReferenceApp: evaluateSpatialDomain({
        domain: 'pet',
        entries: dataset.entries,
        perImageResults: petTightResults,
        evalOptions: appPetOpts,
        extraReferenceIds: ['bo_query_lawn', 'sunny_query_2013'],
        useAppMatchingCore: true
      }),
      petClusteringApp: evaluateAutomaticClustering({
        domain: 'pet',
        entries: dataset.entries,
        perImageResults: petTightResults,
        clusterSimilarity: APP_THRESHOLDS.pet.clusterSimilarity
      }),
      experimentalComparison: {
        note: 'Non-production thresholds retained only for historical comparison',
        humanEvalVisualOnly_0363: evaluateSpatialDomain({
          domain: 'human',
          entries: dataset.entries,
          perImageResults: humanResults,
          evalOptions: expHumanVisualOnlyOpts
        }),
        humanEvalAgeAware_0363: evaluateSpatialDomain({
          domain: 'human',
          entries: dataset.entries,
          perImageResults: humanResults,
          evalOptions: expHumanAgeAwareOpts
        }),
        petEvalCls_072: evaluateSpatialDomain({
          domain: 'pet',
          entries: dataset.entries,
          perImageResults: petResults,
          evalOptions: expPetVisualOnlyOpts
        }),
        petEvalAgeAwareCls_072: evaluateSpatialDomain({
          domain: 'pet',
          entries: dataset.entries,
          perImageResults: petResults,
          evalOptions: expPetAgeAwareOpts
        })
      }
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
  console.log(`[people-pets-eval] Corrected report written to ${reportPath}`)
  console.log(
    JSON.stringify(
      {
        applicationThresholds: dmlReport.applicationThresholds,
        humanAppMetrics: dmlReport.humanEvalApp.metrics,
        humanDetection: dmlReport.humanEvalApp.detectionMetrics,
        humanClustering: dmlReport.humanClusteringApp,
        petAppMetrics: dmlReport.petEvalApp.metrics,
        petDetection: dmlReport.petEvalApp.detectionMetrics,
        petAppDiffSameSpeciesMax: dmlReport.petEvalApp.differentSameSpeciesSimilarity,
        petAppSameIdentity: dmlReport.petEvalApp.sameIdentitySimilarity,
        petMultiRefAppMetrics: dmlReport.petEvalMultiReferenceApp.metrics,
        petClustering: dmlReport.petClusteringApp,
        experimentalComparison: {
          human_0363: dmlReport.experimentalComparison.humanEvalVisualOnly_0363.metrics,
          petCls_072: dmlReport.experimentalComparison.petEvalCls_072.metrics
        },
        edgeCases: dmlReport.edgeCases
      },
      null,
      2
    )
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
