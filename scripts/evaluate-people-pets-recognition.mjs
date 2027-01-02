#!/usr/bin/env node
/**
 * Evaluates People & Pets recognition accuracy on the expanded disjoint dataset
 * (`temp/expanded-identity-eval/` + `docs/benchmarks/batch5b-recognition-dataset-manifest.json`)
 * using the REAL unmocked YuNet + SFace + RT-DETR + DINOv2 ONNX models via the
 * actual production `HumanFaceAdapter`, `PetRecognitionAdapter`, and `matching-core.mjs`.
 *
 * Also measures:
 *  - Video scene evaluation on `elena_real_video.mp4` when present.
 *  - User-confirmed correction learning (confirming 1 needs_review Bo photo and
 *    rejecting 1 mis-suggested identity, then re-evaluating remaining images).
 *
 * Usage:
 *   node scripts/evaluate-people-pets-recognition.mjs --label=before --output=temp/rec-before.json
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildSync } from 'esbuild'
import sharp from 'sharp'

const require = createRequire(import.meta.url)

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((a) => a.startsWith('--'))
    .map((a) => {
      const eq = a.indexOf('=')
      return eq === -1 ? [a.slice(2), 'true'] : [a.slice(2, eq), a.slice(eq + 1)]
    })
)

const repoRoot = resolve(import.meta.dirname, '..')
const datasetRoot = join(repoRoot, 'temp', 'expanded-identity-eval')
const manifestPath = args.manifest
  ? resolve(args.manifest)
  : join(repoRoot, 'docs', 'benchmarks', 'batch5b-recognition-dataset-manifest.json')
const modelsRoot = join(repoRoot, 'temp', 'fresh-verified-models', 'people-models', 'active')
const yunetPath = join(modelsRoot, 'yunet', 'face_detection_yunet_2023mar.onnx')
const sfacePath = join(modelsRoot, 'sface', 'face_recognition_sface_2021dec.onnx')
const rtdetrPath = join(modelsRoot, 'rtdetr_r50vd', 'model_quantized.onnx')
const dinov2Path = join(modelsRoot, 'dinov2_small', 'model.onnx')

const label = args.label ?? 'eval'
const useLegacyQuality = args['legacy-quality'] === 'true'
const outputPath = args.output ? resolve(args.output) : join(repoRoot, 'temp', `rec-${label}.json`)

function compileAdapters() {
  const outDir = join(repoRoot, 'temp', 'rec-eval-build')
  mkdirSync(outDir, { recursive: true })
  const entry = join(outDir, 'entry.ts')
  const outfile = join(outDir, 'adapters.cjs')
  writeFileSync(
    entry,
    `export { HumanFaceAdapter } from '../../src/main/services/people/human-adapter';\n` +
      `export { PetRecognitionAdapter } from '../../src/main/services/people/pet-adapter';\n`,
    'utf8'
  )
  buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    external: ['onnxruntime-node', 'sharp', 'electron']
  })
  return require(outfile)
}

function emptyBucket() {
  return {
    positiveTotal: 0,
    negativeTotal: 0,
    autoCorrect: 0,
    autoIncorrect: 0,
    needsReviewCorrect: 0,
    needsReviewIncorrect: 0,
    missedDetection: 0,
    missedIdentification: 0,
    negativeFalseAutoMatch: 0,
    negativeSentToReview: 0,
    negativeCorrectlyUnknown: 0,
    details: []
  }
}

function finalizeBucket(b) {
  const totalAuto = b.autoCorrect + b.autoIncorrect + b.negativeFalseAutoMatch
  const totalReview = b.needsReviewCorrect + b.needsReviewIncorrect
  return {
    ...b,
    metrics: {
      autoIdentificationAccuracy:
        totalAuto > 0 ? Number((b.autoCorrect / totalAuto).toFixed(4)) : null,
      autoIdentificationCoverage:
        b.positiveTotal > 0 ? Number((b.autoCorrect / b.positiveTotal).toFixed(4)) : null,
      reviewSuggestionAccuracy:
        totalReview > 0 ? Number((b.needsReviewCorrect / totalReview).toFixed(4)) : null,
      falsePositiveAutoRate:
        b.negativeTotal > 0 ? Number((b.negativeFalseAutoMatch / b.negativeTotal).toFixed(4)) : null
    }
  }
}

async function decodeRgb(filePath) {
  const { data, info } = await sharp(readFileSync(filePath), { failOn: 'none' })
    .rotate()
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  return { rgb: data, width: info.width, height: info.height }
}

function evalDetections(
  entry,
  dets,
  refsByIdentity,
  subjectKind,
  thresholds,
  matchingCore,
  lookalikes
) {
  // Check expected subject(s)
  const expectedSet = new Set(entry.expectedSubjects ?? [entry.subject])
  const results = []
  for (const d of dets) {
    const decision = matchingCore.decideObservationMatch({
      subjectKind,
      obs: {
        species: d.species,
        vector: d.vector,
        modelId: d.modelId,
        preprocessingVersion: d.preprocessingVersion,
        rejectedIdentityIds: [],
        captureDateIso: null,
        dateReliable: false
      },
      refsByIdentity,
      thresholds,
      birthdayByIdentity: new Map(),
      ageAwareConfig: thresholds.ageAware,
      lookalikePairs: lookalikes
    })
    results.push({
      species: d.species,
      confidence: Number((d.confidence ?? 0).toFixed(4)),
      qualityScore: Number((d.qualityScore ?? 0).toFixed(4)),
      decision
    })
  }
  return { expectedSet, results }
}

function pickBestDecisionForSubject(results, targetSubject) {
  const exact = results.filter(
    (r) =>
      r.decision.identityId === targetSubject || r.decision.suggestedIdentityId === targetSubject
  )
  if (exact.length > 0) {
    exact.sort((a, b) => (b.decision.suggestionScore ?? -1) - (a.decision.suggestionScore ?? -1))
    return exact[0]
  }
  const sorted = [...results].sort(
    (a, b) => (b.decision.suggestionScore ?? -1) - (a.decision.suggestionScore ?? -1)
  )
  return sorted[0] ?? null
}

async function main() {
  if (!existsSync(manifestPath)) {
    throw new Error(
      `Missing manifest ${manifestPath}. Run prepare-expanded-recognition-eval.mjs first.`
    )
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const matchingCore = await import(
    pathToFileURL(join(repoRoot, 'src', 'shared', 'people', 'matching-core.mjs')).href
  )
  const thresholdsAll = JSON.parse(
    readFileSync(join(repoRoot, 'src', 'shared', 'people', 'recognition-thresholds.json'), 'utf8')
  )
  const { HumanFaceAdapter, PetRecognitionAdapter } = compileAdapters()

  const humanAdapter = new HumanFaceAdapter()
  const petAdapter = new PetRecognitionAdapter()
  await humanAdapter.ensureInitialized(yunetPath, sfacePath, 'cpu')
  await petAdapter.ensureInitialized(rtdetrPath, dinov2Path, 'cpu')

  const humanRefsRaw = new Map()
  const petRefsRaw = new Map()

  const addRef = (map, subject, det) => {
    const list = map.get(subject) ?? []
    const legacyQ = det.bbox
      ? det.subjectKind === 'pet'
        ? Math.max(
            0,
            Math.min(
              1,
              det.confidence * 0.65 +
                Math.min(1, Math.sqrt(Math.min(1, det.bbox.w * det.bbox.h)) * 2.5) * 0.35
            )
          )
        : Math.max(
            0,
            Math.min(
              1,
              det.confidence * 0.7 +
                Math.min(1, Math.sqrt(Math.min(1, det.bbox.w * det.bbox.h)) * 4) * 0.3
            )
          )
      : det.qualityScore
    list.push({
      identityId: subject,
      species: det.species,
      vector: det.vector,
      modelId: det.modelId,
      preprocessingVersion: det.preprocessingVersion,
      qualityScore: useLegacyQuality ? legacyQ : det.qualityScore,
      ageBucket: 'undated',
      dateReliable: false
    })
    map.set(subject, list)
  }

  try {
    // 1. Enrollment
    for (const entry of manifest.entries.filter((e) => e.role === 'enroll')) {
      const fullPath = join(datasetRoot, entry.relPath)
      const { rgb, width, height } = await decodeRgb(fullPath)
      if (entry.cohort === 'person') {
        const faces = await humanAdapter.detectAndEmbed(rgb, width, height)
        if (faces.length === 0) {
          console.warn(`[enroll miss] ${entry.id}`)
          continue
        }
        faces.sort((a, b) => b.qualityScore - a.qualityScore)
        addRef(humanRefsRaw, entry.subject, faces[0])
      } else {
        const pets = await petAdapter.detectAndEmbed(rgb, width, height)
        const matchingSpecies = pets.filter((p) => p.species === entry.cohort)
        const pick = (matchingSpecies.length > 0 ? matchingSpecies : pets).sort(
          (a, b) => b.qualityScore - a.qualityScore
        )[0]
        if (!pick) {
          console.warn(`[enroll miss] ${entry.id}`)
          continue
        }
        addRef(petRefsRaw, entry.subject, pick)
      }
    }

    const buildBank = (rawMap, isPet) => {
      const bank = new Map()
      for (const [id, refs] of rawMap.entries()) {
        bank.set(
          id,
          matchingCore.selectStratifiedReferenceBank(
            refs,
            thresholdsAll.ageAware.maxRefsPerBucket,
            useLegacyQuality ? 0 : 0.25
          )
        )
      }
      const cfg = isPet ? thresholdsAll.ageAware.pet : thresholdsAll.ageAware.human
      const lookalikes = matchingCore.computeLookalikePairs(
        bank,
        isPet ? 'pet' : 'human_face',
        cfg.lookalikeCentroidThreshold
      )
      return { bank, lookalikes }
    }

    const { bank: humanRefs, lookalikes: humanLookalikes } = buildBank(humanRefsRaw, false)
    const { bank: petRefs, lookalikes: petLookalikes } = buildBank(petRefsRaw, true)

    const buckets = {
      person: emptyBucket(),
      dog: emptyBucket(),
      cat: emptyBucket(),
      overall: emptyBucket(),
      opticalStress: emptyBucket()
    }

    const scoreSet = async (items, isStress) => {
      for (const entry of items) {
        const fullPath = join(datasetRoot, entry.relPath)
        const { rgb, width, height } = await decodeRgb(fullPath)
        const isHuman = entry.cohort === 'person'
        const subjectKind = isHuman ? 'human_face' : 'pet'
        const dets = isHuman
          ? await humanAdapter.detectAndEmbed(rgb, width, height)
          : await petAdapter.detectAndEmbed(rgb, width, height)
        const refs = isHuman ? humanRefs : petRefs
        const lookalikes = isHuman ? humanLookalikes : petLookalikes
        const th = isHuman ? thresholdsAll.human : thresholdsAll.pet
        const targets = isStress
          ? [buckets.opticalStress]
          : [buckets[entry.cohort], buckets.overall]

        const { results } = evalDetections(
          entry,
          dets,
          refs,
          subjectKind,
          th,
          matchingCore,
          lookalikes
        )

        if (entry.role === 'negative') {
          const anyFalseAuto = results.some((r) => r.decision.assignmentState === 'auto_matched')
          const anyReview = results.some((r) => r.decision.assignmentState === 'needs_review')
          const top = results.sort(
            (a, b) => (b.decision.suggestionScore ?? -1) - (a.decision.suggestionScore ?? -1)
          )[0]
          for (const b of targets) {
            b.negativeTotal += 1
            if (anyFalseAuto) b.negativeFalseAutoMatch += 1
            else if (anyReview) b.negativeSentToReview += 1
            else b.negativeCorrectlyUnknown += 1
            b.details.push({
              id: entry.id,
              role: 'negative',
              condition: entry.condition,
              detCount: dets.length,
              outcome: anyFalseAuto ? 'FALSE_AUTO' : anyReview ? 'review' : 'unknown_ok',
              topScore:
                top?.decision.suggestionScore != null
                  ? Number(top.decision.suggestionScore.toFixed(4))
                  : null,
              topCandidate: top?.decision.identityId ?? top?.decision.suggestedIdentityId ?? null
            })
          }
          continue
        }

        // Positive evaluation (supports multi-subject photos cleanly)
        const expectedList = entry.expectedSubjects ?? [entry.subject]
        for (const expSubject of expectedList) {
          for (const b of targets) b.positiveTotal += 1
          if (dets.length === 0) {
            for (const b of targets) {
              b.missedDetection += 1
              b.details.push({
                id: entry.id,
                expected: expSubject,
                condition: entry.condition,
                outcome: 'missed_detection'
              })
            }
            continue
          }
          const picked = pickBestDecisionForSubject(results, expSubject)
          const d = picked?.decision
          const scoreVal = d?.suggestionScore != null ? Number(d.suggestionScore.toFixed(4)) : null
          const marginVal =
            d?.suggestionMargin != null ? Number(d.suggestionMargin.toFixed(4)) : null
          let outcome = 'missed_id'
          if (d?.assignmentState === 'auto_matched') {
            outcome = d.identityId === expSubject ? 'auto_correct' : 'auto_incorrect'
          } else if (d?.assignmentState === 'needs_review') {
            outcome = d.suggestedIdentityId === expSubject ? 'review_correct' : 'review_incorrect'
          }
          for (const b of targets) {
            if (outcome === 'auto_correct') b.autoCorrect += 1
            else if (outcome === 'auto_incorrect') b.autoIncorrect += 1
            else if (outcome === 'review_correct') b.needsReviewCorrect += 1
            else if (outcome === 'review_incorrect') b.needsReviewIncorrect += 1
            else b.missedIdentification += 1
            b.details.push({
              id: entry.id,
              expected: expSubject,
              condition: entry.condition,
              detCount: dets.length,
              qualityScore: picked?.qualityScore ?? null,
              outcome,
              assigned: d?.identityId ?? d?.suggestedIdentityId ?? null,
              score: scoreVal,
              margin: marginVal
            })
          }
        }
      }
    }

    await scoreSet(
      manifest.entries.filter((e) => e.role !== 'enroll'),
      false
    )
    await scoreSet(manifest.stressEntries ?? [], true)

    // Independent multi-scene video evaluation (real FFmpeg keyframes from NASA PD clips)
    const videoSpecs = [
      {
        file: 'elena_real_video.mp4',
        expectedSubject: 'elena',
        role: 'positive',
        timestampsSec: [1, 3, 5]
      },
      {
        file: 'marcus_real_video.mp4',
        expectedSubject: 'marcus',
        role: 'positive',
        timestampsSec: [1, 4, 8]
      },
      {
        file: 'unknown_jessica_video.mp4',
        expectedSubject: null,
        role: 'negative',
        timestampsSec: [1, 4, 8]
      }
    ]
    const videoScenes = {
      sourceVideo: 'temp/independent-identity-fixtures/elena_real_video.mp4',
      sourceVideos: videoSpecs.map((s) => `temp/independent-identity-fixtures/${s.file}`),
      available: false,
      clipsEvaluated: 0,
      positiveClips: 0,
      negativeClips: 0,
      framesEvaluated: 0,
      framesDetected: 0,
      positiveFrames: 0,
      negativeFrames: 0,
      autoCorrect: 0,
      needsReviewCorrect: 0,
      incorrect: 0,
      missed: 0,
      negativeFalseAutoMatch: 0,
      negativeSentToReview: 0,
      negativeCorrectlyUnknown: 0,
      clips: [],
      details: []
    }
    const ffmpegExe = join(repoRoot, 'build', 'ffmpeg-win-x64', 'ffmpeg.exe')
    if (existsSync(ffmpegExe)) {
      const frameDir = mkdtempSync(join(tmpdir(), 'pv-rec-vid-'))
      try {
        for (const vSpec of videoSpecs) {
          const videoPath = join(repoRoot, 'temp', 'independent-identity-fixtures', vSpec.file)
          if (!existsSync(videoPath)) continue
          videoScenes.available = true
          videoScenes.clipsEvaluated += 1
          if (vSpec.role === 'positive') videoScenes.positiveClips += 1
          else videoScenes.negativeClips += 1
          const clipSummary = {
            file: vSpec.file,
            role: vSpec.role,
            expectedSubject: vSpec.expectedSubject,
            framesEvaluated: 0,
            framesDetected: 0,
            outcomes: {}
          }
          for (const ts of vSpec.timestampsSec) {
            const outJpg = join(frameDir, `${vSpec.file}_${ts}s.jpg`)
            const ex = spawnSync(
              ffmpegExe,
              [
                '-y',
                '-loglevel',
                'error',
                '-ss',
                String(ts),
                '-i',
                videoPath,
                '-frames:v',
                '1',
                '-q:v',
                '2',
                outJpg
              ],
              { stdio: 'ignore', windowsHide: true }
            )
            if (ex.status !== 0 || !existsSync(outJpg)) continue
            videoScenes.framesEvaluated += 1
            clipSummary.framesEvaluated += 1
            if (vSpec.role === 'positive') videoScenes.positiveFrames += 1
            else videoScenes.negativeFrames += 1
            const { rgb, width, height } = await decodeRgb(outJpg)
            const faces = await humanAdapter.detectAndEmbed(rgb, width, height)
            if (faces.length === 0) {
              if (vSpec.role === 'positive') {
                videoScenes.missed += 1
                clipSummary.outcomes.missed_detection =
                  (clipSummary.outcomes.missed_detection ?? 0) + 1
                videoScenes.details.push({
                  clip: vSpec.file,
                  timestampSec: ts,
                  detCount: 0,
                  outcome: 'missed_detection'
                })
              } else {
                videoScenes.negativeCorrectlyUnknown += 1
                clipSummary.outcomes.unknown_no_face =
                  (clipSummary.outcomes.unknown_no_face ?? 0) + 1
                videoScenes.details.push({
                  clip: vSpec.file,
                  timestampSec: ts,
                  detCount: 0,
                  outcome: 'unknown_no_face'
                })
              }
              continue
            }
            videoScenes.framesDetected += 1
            clipSummary.framesDetected += 1
            const { results } = evalDetections(
              { expectedSubjects: vSpec.expectedSubject ? [vSpec.expectedSubject] : [] },
              faces,
              humanRefs,
              'human_face',
              thresholdsAll.human,
              matchingCore,
              humanLookalikes
            )
            if (vSpec.role === 'negative') {
              const anyFalseAuto = results.some(
                (r) => r.decision.assignmentState === 'auto_matched'
              )
              const anyReview = results.some((r) => r.decision.assignmentState === 'needs_review')
              const outcome = anyFalseAuto ? 'FALSE_AUTO' : anyReview ? 'review' : 'unknown_ok'
              if (anyFalseAuto) videoScenes.negativeFalseAutoMatch += 1
              else if (anyReview) videoScenes.negativeSentToReview += 1
              else videoScenes.negativeCorrectlyUnknown += 1
              clipSummary.outcomes[outcome] = (clipSummary.outcomes[outcome] ?? 0) + 1
              const top = [...results].sort(
                (a, b) => (b.decision.suggestionScore ?? -1) - (a.decision.suggestionScore ?? -1)
              )[0]
              videoScenes.details.push({
                clip: vSpec.file,
                role: 'negative',
                timestampSec: ts,
                detCount: faces.length,
                outcome,
                topCandidate: top?.decision.identityId ?? top?.decision.suggestedIdentityId ?? null,
                topScore:
                  top?.decision.suggestionScore != null
                    ? Number(top.decision.suggestionScore.toFixed(4))
                    : null
              })
              continue
            }
            const picked = pickBestDecisionForSubject(results, vSpec.expectedSubject)
            const d = picked?.decision
            let outcome = 'missed_id'
            if (d?.assignmentState === 'auto_matched') {
              outcome = d.identityId === vSpec.expectedSubject ? 'auto_correct' : 'auto_incorrect'
            } else if (d?.assignmentState === 'needs_review') {
              outcome =
                d.suggestedIdentityId === vSpec.expectedSubject
                  ? 'review_correct'
                  : 'review_incorrect'
            }
            if (outcome === 'auto_correct') videoScenes.autoCorrect += 1
            else if (outcome === 'review_correct') videoScenes.needsReviewCorrect += 1
            else if (outcome === 'auto_incorrect' || outcome === 'review_incorrect')
              videoScenes.incorrect += 1
            else videoScenes.missed += 1
            clipSummary.outcomes[outcome] = (clipSummary.outcomes[outcome] ?? 0) + 1
            videoScenes.details.push({
              clip: vSpec.file,
              role: 'positive',
              timestampSec: ts,
              detCount: faces.length,
              qualityScore: picked?.qualityScore ?? null,
              outcome,
              assigned: d?.identityId ?? d?.suggestedIdentityId ?? null,
              score: d?.suggestionScore != null ? Number(d.suggestionScore.toFixed(4)) : null,
              margin: d?.suggestionMargin != null ? Number(d.suggestionMargin.toFixed(4)) : null
            })
          }
          videoScenes.clips.push(clipSummary)
        }
      } finally {
        rmSync(frameDir, { recursive: true, force: true })
      }
    }

    // Confirmed-correction learning & rejection exclusion checks
    const confirmedCorrections = {
      boConfirmLearning: {
        confirmedId: 'bo_q1',
        beforeAutoCorrect: 0,
        afterAutoCorrect: 0,
        beforeReviewCorrect: 0,
        afterReviewCorrect: 0,
        negativeFalseAutoAfter: 0,
        details: []
      },
      rejectionExclusion: {
        queryId: 'marcus_q2',
        rejectedIdentityId: 'elena',
        beforeSuggestion: null,
        afterSuggestion: null,
        excludedSuccessfully: false
      }
    }
    const boQ1Entry = manifest.entries.find((e) => e.id === 'bo_q1')
    if (boQ1Entry) {
      const boQ1Img = await decodeRgb(join(datasetRoot, boQ1Entry.relPath))
      const boQ1Dets = await petAdapter.detectAndEmbed(boQ1Img.rgb, boQ1Img.width, boQ1Img.height)
      const boQ1Pick = boQ1Dets
        .filter((p) => p.species === 'dog')
        .sort((a, b) => b.qualityScore - a.qualityScore)[0]
      if (boQ1Pick) {
        const clonedPetRaw = new Map()
        for (const [k, v] of petRefsRaw.entries()) clonedPetRaw.set(k, [...v])
        addRef(clonedPetRaw, 'bo', boQ1Pick)
        const { bank: enrichedPetRefs, lookalikes: enrichedPetLookalikes } = buildBank(
          clonedPetRaw,
          true
        )

        const dogEvalTargets = manifest.entries.filter(
          (e) => e.cohort === 'dog' && e.role !== 'enroll' && e.id !== 'bo_q1'
        )
        for (const item of dogEvalTargets) {
          const { rgb, width, height } = await decodeRgb(join(datasetRoot, item.relPath))
          const dets = await petAdapter.detectAndEmbed(rgb, width, height)
          const beforeRes = evalDetections(
            item,
            dets,
            petRefs,
            'pet',
            thresholdsAll.pet,
            matchingCore,
            petLookalikes
          ).results
          const afterRes = evalDetections(
            item,
            dets,
            enrichedPetRefs,
            'pet',
            thresholdsAll.pet,
            matchingCore,
            enrichedPetLookalikes
          ).results
          if (item.role === 'negative') {
            if (afterRes.some((r) => r.decision.assignmentState === 'auto_matched')) {
              confirmedCorrections.boConfirmLearning.negativeFalseAutoAfter += 1
            }
          } else {
            const bPick = pickBestDecisionForSubject(beforeRes, item.subject)?.decision
            const aPick = pickBestDecisionForSubject(afterRes, item.subject)?.decision
            const bState =
              bPick?.assignmentState === 'auto_matched' && bPick.identityId === item.subject
                ? 'auto_correct'
                : bPick?.assignmentState === 'needs_review' &&
                    bPick.suggestedIdentityId === item.subject
                  ? 'review_correct'
                  : 'other'
            const aState =
              aPick?.assignmentState === 'auto_matched' && aPick.identityId === item.subject
                ? 'auto_correct'
                : aPick?.assignmentState === 'needs_review' &&
                    aPick.suggestedIdentityId === item.subject
                  ? 'review_correct'
                  : 'other'
            if (bState === 'auto_correct')
              confirmedCorrections.boConfirmLearning.beforeAutoCorrect += 1
            if (aState === 'auto_correct')
              confirmedCorrections.boConfirmLearning.afterAutoCorrect += 1
            if (bState === 'review_correct')
              confirmedCorrections.boConfirmLearning.beforeReviewCorrect += 1
            if (aState === 'review_correct')
              confirmedCorrections.boConfirmLearning.afterReviewCorrect += 1
            confirmedCorrections.boConfirmLearning.details.push({
              id: item.id,
              subject: item.subject,
              before: bState,
              beforeScore:
                bPick?.suggestionScore != null ? Number(bPick.suggestionScore.toFixed(4)) : null,
              after: aState,
              afterScore:
                aPick?.suggestionScore != null ? Number(aPick.suggestionScore.toFixed(4)) : null
            })
          }
        }
      }
    }
    const marcusQ2Entry = manifest.entries.find((e) => e.id === 'marcus_q2')
    if (marcusQ2Entry) {
      const { rgb, width, height } = await decodeRgb(join(datasetRoot, marcusQ2Entry.relPath))
      const dets = await humanAdapter.detectAndEmbed(rgb, width, height)
      if (dets[0]) {
        const beforeDec = matchingCore.decideObservationMatch({
          subjectKind: 'human_face',
          obs: {
            species: 'human',
            vector: dets[0].vector,
            modelId: dets[0].modelId,
            preprocessingVersion: dets[0].preprocessingVersion,
            rejectedIdentityIds: [],
            captureDateIso: null,
            dateReliable: false
          },
          refsByIdentity: humanRefs,
          thresholds: thresholdsAll.human,
          birthdayByIdentity: new Map(),
          ageAwareConfig: thresholdsAll.ageAware,
          lookalikePairs: humanLookalikes
        })
        const afterDec = matchingCore.decideObservationMatch({
          subjectKind: 'human_face',
          obs: {
            species: 'human',
            vector: dets[0].vector,
            modelId: dets[0].modelId,
            preprocessingVersion: dets[0].preprocessingVersion,
            rejectedIdentityIds: ['elena'],
            captureDateIso: null,
            dateReliable: false
          },
          refsByIdentity: humanRefs,
          thresholds: thresholdsAll.human,
          birthdayByIdentity: new Map(),
          ageAwareConfig: thresholdsAll.ageAware,
          lookalikePairs: humanLookalikes
        })
        confirmedCorrections.rejectionExclusion.beforeSuggestion =
          beforeDec.suggestedIdentityId ?? beforeDec.identityId
        confirmedCorrections.rejectionExclusion.afterSuggestion =
          afterDec.suggestedIdentityId ?? afterDec.identityId
        confirmedCorrections.rejectionExclusion.excludedSuccessfully =
          afterDec.identityId !== 'elena' && afterDec.suggestedIdentityId !== 'elena'
      }
    }

    const report = {
      label,
      generatedAtIso: new Date().toISOString(),
      thresholds: thresholdsAll,
      datasetSummary: manifest.summary,
      cohorts: {
        person: finalizeBucket(buckets.person),
        dog: finalizeBucket(buckets.dog),
        cat: finalizeBucket(buckets.cat),
        overall: finalizeBucket(buckets.overall),
        opticalStress: finalizeBucket(buckets.opticalStress)
      },
      videoScenes,
      confirmedCorrections
    }
    mkdirSync(dirname(outputPath), { recursive: true })
    writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8')
    console.log(`[evaluate-people-pets-recognition:${label}] saved ${outputPath}`)
    for (const [k, v] of Object.entries(report.cohorts)) {
      console.log(
        `  ${k.padEnd(14)} pos=${v.positiveTotal} neg=${v.negativeTotal} autoOK=${v.autoCorrect} autoERR=${v.autoIncorrect} revOK=${v.needsReviewCorrect} revERR=${v.needsReviewIncorrect} missDet=${v.missedDetection} missID=${v.missedIdentification} negFP=${v.negativeFalseAutoMatch} | acc=${v.metrics.autoIdentificationAccuracy} cov=${v.metrics.autoIdentificationCoverage} fpr=${v.metrics.falsePositiveAutoRate}`
      )
    }
  } finally {
    await humanAdapter.dispose()
    await petAdapter.dispose()
    rmSync(join(repoRoot, 'temp', 'rec-eval-build'), { recursive: true, force: true })
  }
}

main().catch((err) => {
  console.error('[evaluate-people-pets-recognition] FAILED:', err)
  process.exit(1)
})
