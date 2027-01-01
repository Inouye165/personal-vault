#!/usr/bin/env node
/**
 * Prepares an expanded, strictly disjoint People & Pets evaluation corpus under
 * gitignored `temp/expanded-identity-eval/` using ONLY authorized public-domain
 * local fixtures.
 *
 * Guarantees:
 * - Zero personal/user photos accessed.
 * - Strict SHA-256 deduplication and zero enrollment/evaluation overlap.
 * - Records every file's source provenance, license, role, subject, cohort, and
 *   SHA-256 in `docs/benchmarks/batch5b-recognition-dataset-manifest.json`.
 * - Separates primary independent camera captures from controlled optical stress
 *   variants (low-light, blur, distance-downscale, partial-crop) so headline
 *   accuracy metrics never mix synthetic transforms with real independent photos.
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import sharp from 'sharp'

const repoRoot = resolve(import.meta.dirname, '..')
const outRoot = join(repoRoot, 'temp', 'expanded-identity-eval')
const primaryDir = join(outRoot, 'primary')
const stressDir = join(outRoot, 'optical-stress')
const args = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((a) => a.startsWith('--'))
    .map((a) => {
      const eq = a.indexOf('=')
      return eq === -1 ? [a.slice(2), 'true'] : [a.slice(2, eq), a.slice(eq + 1)]
    })
)
const manifestOut = args.manifest
  ? resolve(args.manifest)
  : join(repoRoot, 'docs', 'benchmarks', 'batch5b-recognition-dataset-manifest.json')
const includeCloseoutExtras = args['include-closeout-extras'] === 'true'

const INDEP = join(repoRoot, 'temp', 'independent-identity-fixtures')
const CACHE = 'D:\\workspace\\pv-people-pets-eval-cache\\dataset'
const REAL_ID = join(repoRoot, 'temp', 'real-identity-fixtures')
const REAL_VIS = join(repoRoot, 'temp', 'real-visual-fixtures')

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase()
}

const RAW_ITEMS = [
  // --- PEOPLE: Christina Koch (Elena) â€” NASA Public Domain ---
  {
    id: 'elena_e1',
    src: join(INDEP, 'elena_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'elena',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'elena_e2',
    src: join(INDEP, 'elena_enroll_2.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'elena',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'elena_q1',
    src: join(INDEP, 'elena_eval_1.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'elena',
    condition: 'indoor_angle',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'elena_q2',
    src: join(INDEP, 'elena_eval_2.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'elena',
    condition: 'different_pose',
    license: 'Public Domain (NASA)'
  },

  // --- PEOPLE: Victor Glover (Marcus) â€” NASA Public Domain ---
  {
    id: 'marcus_e1',
    src: join(INDEP, 'marcus_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'marcus',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'marcus_e2',
    src: join(INDEP, 'marcus_enroll_2.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'marcus',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'marcus_q1',
    src: join(INDEP, 'marcus_eval_1.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'marcus',
    condition: 'different_lighting',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'marcus_q2',
    src: join(INDEP, 'marcus_eval_2.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'marcus',
    condition: 'different_angle',
    license: 'Public Domain (NASA)'
  },

  // --- PEOPLE: Barack Obama â€” Public Domain / CC BY 3.0 ---
  {
    id: 'obama_e1',
    src: join(CACHE, 'human_obama_ref_2012.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'barack_obama',
    license: 'CC BY 3.0 (Wikimedia)'
  },
  {
    id: 'obama_q1',
    src: join(CACHE, 'human_obama_query_2009.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'barack_obama',
    condition: 'different_year_angle',
    license: 'Public Domain (US Gov)'
  },
  // Note: temp/real-identity-fixtures/person_a_2.jpg is excluded as a re-encoded same-source derivative of human_obama_query_2009.jpg (different SHA-256, identical portrait).
  {
    id: 'obama_multi',
    src: join(CACHE, 'human_obama_family_2011.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'barack_obama',
    expectedSubjects: ['barack_obama', 'michelle_obama'],
    multiSubject: true,
    condition: 'group_family',
    license: 'Public Domain (US Gov)'
  },

  // --- PEOPLE: Michelle Obama â€” Public Domain ---
  {
    id: 'michelle_e1',
    src: join(CACHE, 'human_michelle_ref_2013.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'michelle_obama',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'michelle_q1',
    src: join(REAL_ID, 'person_b_1.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'michelle_obama',
    condition: 'different_year_2009_portrait',
    license: 'Public Domain (US Gov)'
  },

  // --- PEOPLE: Albert Einstein (Cross-age 1921 -> 1947 / 1951) ---
  {
    id: 'einstein_e1',
    src: join(CACHE, 'human_einstein_ref_1921.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'albert_einstein',
    license: 'Public Domain (Wikimedia)'
  },
  {
    id: 'einstein_q1',
    src: join(CACHE, 'human_einstein_query_1947.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'albert_einstein',
    condition: 'cross_age_26y',
    license: 'Public Domain (Wikimedia)'
  },
  {
    id: 'einstein_q2',
    src: join(CACHE, 'human_einstein_query_1951.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'albert_einstein',
    condition: 'cross_age_expression',
    license: 'Public Domain (Wikimedia)'
  },

  // --- PEOPLE: Abraham Lincoln â€” Public Domain ---
  {
    id: 'lincoln_e1',
    src: join(CACHE, 'human_lincoln_ref_1863.jpg'),
    role: 'enroll',
    cohort: 'person',
    subject: 'abraham_lincoln',
    license: 'Public Domain (Wikimedia)'
  },
  {
    id: 'lincoln_q1',
    src: join(CACHE, 'human_lincoln_query_1860s.jpg'),
    role: 'eval',
    cohort: 'person',
    subject: 'abraham_lincoln',
    condition: 'distance_vintage',
    license: 'Public Domain (Wikimedia)'
  },

  // --- PEOPLE: Unknown Negative Controls ---
  {
    id: 'unk_person_1',
    src: join(INDEP, 'unknown_person_eval_1.jpg'),
    role: 'negative',
    cohort: 'person',
    subject: 'unknown_jessica_1',
    condition: 'unknown_person',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'unk_person_2',
    src: join(INDEP, 'unknown_person_eval_2.jpg'),
    role: 'negative',
    cohort: 'person',
    subject: 'unknown_jessica_2',
    condition: 'unknown_person',
    license: 'Public Domain (NASA)'
  },
  {
    id: 'unk_person_3',
    src: join(CACHE, 'human_curie_unknown.jpg'),
    role: 'negative',
    cohort: 'person',
    subject: 'unknown_curie',
    condition: 'unknown_person',
    license: 'Public Domain (Wikimedia)'
  },

  // --- DOGS: Bo (Portuguese Water Dog #1) â€” Lookalike Pair with Sunny! ---
  {
    id: 'bo_e1',
    src: join(INDEP, 'bo_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'dog',
    subject: 'bo',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'bo_e2',
    src: join(INDEP, 'bo_enroll_2.jpg'),
    role: 'enroll',
    cohort: 'dog',
    subject: 'bo',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'bo_q1',
    src: join(INDEP, 'bo_eval_1.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'bo',
    condition: 'indoor_lighting',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'bo_q2',
    src: join(INDEP, 'bo_eval_2.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'bo',
    condition: 'motion_angle',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'bo_q3',
    src: join(CACHE, 'pet_bo_query_lawn.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'bo',
    condition: 'outdoor_distance',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'bo_q4',
    src: join(CACHE, 'pet_bo_query_family.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'bo',
    condition: 'person_and_pet_together',
    license: 'Public Domain (US Gov)'
  },

  // --- DOGS: Sunny (Portuguese Water Dog #2) â€” Lookalike Pair with Bo! ---
  {
    id: 'sunny_e1',
    src: join(INDEP, 'sunny_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'dog',
    subject: 'sunny',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'sunny_e2',
    src: join(INDEP, 'sunny_enroll_2.jpg'),
    role: 'enroll',
    cohort: 'dog',
    subject: 'sunny',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'sunny_q1',
    src: join(INDEP, 'sunny_eval_1.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'sunny',
    condition: 'outdoor_angle',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'sunny_q2',
    src: join(INDEP, 'sunny_eval_2.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'sunny',
    condition: 'indoor_partial',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'sunny_q3',
    src: join(CACHE, 'pet_sunny_query_2014.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'sunny',
    condition: 'different_year',
    license: 'Public Domain (US Gov)'
  },

  // --- DOGS: Unknown Negative Controls ---
  {
    id: 'unk_dog_champ',
    src: join(INDEP, 'unknown_dog_eval_1.jpg'),
    role: 'negative',
    cohort: 'dog',
    subject: 'unknown_champ',
    condition: 'unknown_dog',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'unk_dog_golden_pair',
    src: join(CACHE, 'pet_golden_two_dogs_unknown.jpg'),
    role: 'negative',
    cohort: 'dog',
    subject: 'unknown_golden_pair',
    multiSubject: true,
    condition: 'two_lookalike_unknown_dogs',
    license: 'Public Domain (Wikimedia)'
  },
  {
    id: 'unk_dog_a',
    src: join(REAL_ID, 'dog_a.jpg'),
    role: 'negative',
    cohort: 'dog',
    subject: 'unknown_dog_a',
    condition: 'unknown_dog',
    license: 'Public Domain'
  },

  // --- CATS: Socks (Enrolled Cat) vs Unknown Negative-Control Cats ---
  {
    id: 'socks_e1',
    src: join(CACHE, 'pet_socks_cat_ref.jpg'),
    role: 'enroll',
    cohort: 'cat',
    subject: 'socks',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'socks_q1',
    src: join(CACHE, 'pet_socks_cat_query.jpg'),
    role: 'eval',
    cohort: 'cat',
    subject: 'socks',
    condition: 'different_angle',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'unk_cat_larry',
    src: join(CACHE, 'pet_larry_cat_unknown.jpg'),
    role: 'negative',
    cohort: 'cat',
    subject: 'unknown_larry_cat',
    condition: 'similar_unknown_cat',
    license: 'Public Domain (UK Gov / Wikimedia)'
  },
  {
    id: 'unk_cat_sample_d',
    src: join(REAL_VIS, 'sample-d.jpg'),
    role: 'negative',
    cohort: 'cat',
    subject: 'unknown_cat_d',
    condition: 'unknown_cat',
    license: 'Prior approved fixture'
  }
]

const CLOSEOUT_EXTRA_ITEMS = [
  // --- DOGS: Barney (Scottish Terrier) — Public Domain (US Gov) ---
  {
    id: 'barney_e1',
    src: join(INDEP, 'barney_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'dog',
    subject: 'barney',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'barney_q1',
    src: join(INDEP, 'barney_eval_1.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'barney',
    condition: 'group_with_people_and_dogs',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'barney_q2',
    src: join(INDEP, 'barney_eval_2.jpg'),
    role: 'eval',
    cohort: 'dog',
    subject: 'barney',
    condition: 'action_with_person',
    license: 'Public Domain (US Gov)'
  },
  // --- CATS: Socks extra independent eval captures — Public Domain (US Gov) ---
  {
    id: 'socks_q2',
    src: join(INDEP, 'socks_eval_2.jpg'),
    role: 'eval',
    cohort: 'cat',
    subject: 'socks',
    condition: 'outdoor_exploring',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'socks_q3',
    src: join(INDEP, 'socks_eval_3.jpg'),
    role: 'eval',
    cohort: 'cat',
    subject: 'socks',
    condition: 'different_pose_dpla',
    license: 'Public Domain (US Gov)'
  },
  // --- CATS: Willow (White House Cat) — Public Domain (US Gov) ---
  {
    id: 'willow_e1',
    src: join(INDEP, 'willow_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'cat',
    subject: 'willow',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'willow_e2',
    src: join(INDEP, 'willow_enroll_2.jpg'),
    role: 'enroll',
    cohort: 'cat',
    subject: 'willow',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'willow_q1',
    src: join(INDEP, 'willow_eval_1.jpg'),
    role: 'eval',
    cohort: 'cat',
    subject: 'willow',
    condition: 'indoor_holiday_lighting',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'willow_q2',
    src: join(INDEP, 'willow_eval_2.jpg'),
    role: 'eval',
    cohort: 'cat',
    subject: 'willow',
    condition: 'different_year_2023',
    license: 'Public Domain (US Gov)'
  },
  // --- CATS: India (White House Cat) — Public Domain (US Gov) ---
  {
    id: 'india_e1',
    src: join(INDEP, 'india_enroll_1.jpg'),
    role: 'enroll',
    cohort: 'cat',
    subject: 'india',
    license: 'Public Domain (US Gov)'
  },
  {
    id: 'india_q1',
    src: join(INDEP, 'india_eval_1.jpg'),
    role: 'eval',
    cohort: 'cat',
    subject: 'india',
    condition: 'person_holding_cat',
    license: 'Public Domain (US Gov)'
  }
]

const ACTIVE_ITEMS = includeCloseoutExtras ? [...RAW_ITEMS, ...CLOSEOUT_EXTRA_ITEMS] : RAW_ITEMS

async function main() {
  rmSync(outRoot, { recursive: true, force: true })
  mkdirSync(primaryDir, { recursive: true })
  mkdirSync(stressDir, { recursive: true })

  const enrollHashes = new Set()
  const seenPrimaryHashes = new Map()
  const entries = []

  for (const item of ACTIVE_ITEMS) {
    if (!existsSync(item.src)) {
      console.warn(`[skip missing] ${item.id}: ${item.src}`)
      continue
    }
    const hash = sha256(item.src)
    if (seenPrimaryHashes.has(hash)) {
      const prior = seenPrimaryHashes.get(hash)
      console.log(`[dedup exact sha256] ${item.id} duplicates ${prior.id} (${hash.slice(0, 12)})`)
      continue
    }
    const dstName = `${item.id}.jpg`
    const dstPath = join(primaryDir, dstName)
    copyFileSync(item.src, dstPath)
    const entry = {
      id: item.id,
      fileName: dstName,
      relPath: `primary/${dstName}`,
      role: item.role,
      cohort: item.cohort,
      subject: item.subject,
      expectedSubjects: item.expectedSubjects ?? [item.subject],
      multiSubject: Boolean(item.multiSubject),
      condition: item.condition ?? 'enrollment',
      license: item.license,
      sha256: hash,
      bytes: readFileSync(dstPath).length,
      derivedStressVariant: false
    }
    if (item.role === 'enroll') enrollHashes.add(hash)
    seenPrimaryHashes.set(hash, entry)
    entries.push(entry)
  }

  // Verify strict zero SHA-256 overlap between enroll and eval/negative
  for (const e of entries) {
    if (e.role !== 'enroll' && enrollHashes.has(e.sha256)) {
      throw new Error(`LEAKAGE DETECTED: ${e.id} shares SHA-256 with enrollment set`)
    }
  }

  // Generate clearly labeled controlled optical stress variants from PRIMARY EVAL images ONLY
  // (never from enrollment images, so optical stress cannot leak enrollment identity)
  const stressSpecs = [
    { srcId: 'elena_q1', suffix: 'lowlight', apply: (p) => p.modulate({ brightness: 0.45 }) },
    { srcId: 'elena_q2', suffix: 'blur', apply: (p) => p.blur(2.5) },
    { srcId: 'marcus_q1', suffix: 'distant', apply: (p) => p.resize(240, null).resize(640, null) },
    { srcId: 'obama_q1', suffix: 'lowlight', apply: (p) => p.modulate({ brightness: 0.5 }) },
    { srcId: 'bo_q1', suffix: 'lowlight', apply: (p) => p.modulate({ brightness: 0.5 }) },
    {
      srcId: 'bo_q3',
      suffix: 'partial_crop',
      apply: (p) =>
        p.metadata().then((m) =>
          p.extract({
            left: Math.floor((m.width ?? 640) * 0.15),
            top: 0,
            width: Math.floor((m.width ?? 640) * 0.72),
            height: Math.floor((m.height ?? 480) * 0.85)
          })
        )
    },
    { srcId: 'sunny_q1', suffix: 'blur', apply: (p) => p.blur(2.0) },
    { srcId: 'socks_q1', suffix: 'lowlight', apply: (p) => p.modulate({ brightness: 0.55 }) }
  ]
  const stressEntries = []
  for (const s of stressSpecs) {
    const base = entries.find((e) => e.id === s.srcId && e.role === 'eval')
    if (!base) continue
    const srcPath = join(outRoot, base.relPath)
    const dstName = `${s.srcId}_${s.suffix}.jpg`
    const dstPath = join(stressDir, dstName)
    let pipe = sharp(srcPath).rotate()
    if (s.suffix === 'partial_crop') {
      const m = await sharp(srcPath).rotate().metadata()
      pipe = pipe.extract({
        left: Math.floor((m.width ?? 640) * 0.15),
        top: 0,
        width: Math.max(64, Math.floor((m.width ?? 640) * 0.72)),
        height: Math.max(64, Math.floor((m.height ?? 480) * 0.85))
      })
    } else if (s.suffix === 'lowlight') {
      pipe = pipe.modulate({ brightness: 0.48 })
    } else if (s.suffix === 'blur') {
      pipe = pipe.blur(2.2)
    } else if (s.suffix === 'distant') {
      pipe = pipe.resize(220, null).resize(640, null)
    }
    await pipe.jpeg({ quality: 88 }).toFile(dstPath)
    stressEntries.push({
      id: `${s.srcId}_${s.suffix}`,
      fileName: dstName,
      relPath: `optical-stress/${dstName}`,
      derivedFromEvalId: s.srcId,
      role: 'eval_stress',
      cohort: base.cohort,
      subject: base.subject,
      expectedSubjects: base.expectedSubjects,
      condition: s.suffix,
      license: base.license,
      sha256: sha256(dstPath),
      bytes: readFileSync(dstPath).length,
      derivedStressVariant: true
    })
  }

  const countSubjectInstances = (list) =>
    list.reduce(
      (sum, e) => sum + (Array.isArray(e.expectedSubjects) ? e.expectedSubjects.length : 1),
      0
    )
  const evalEntries = entries.filter((e) => e.role === 'eval')

  const summary = {
    primaryTotal: entries.length,
    enrollCount: entries.filter((e) => e.role === 'enroll').length,
    primaryEvalPositive: evalEntries.length,
    evalPositiveFiles: evalEntries.length,
    evalPositiveSubjectInstances: countSubjectInstances(evalEntries),
    primaryNegativeControls: entries.filter((e) => e.role === 'negative').length,
    opticalStressVariants: stressEntries.length,
    cohorts: {
      person: {
        enroll: entries.filter((e) => e.cohort === 'person' && e.role === 'enroll').length,
        evalPositive: entries.filter((e) => e.cohort === 'person' && e.role === 'eval').length,
        evalPositiveSubjectInstances: countSubjectInstances(
          entries.filter((e) => e.cohort === 'person' && e.role === 'eval')
        ),
        negativeControls: entries.filter((e) => e.cohort === 'person' && e.role === 'negative')
          .length
      },
      dog: {
        enroll: entries.filter((e) => e.cohort === 'dog' && e.role === 'enroll').length,
        evalPositive: entries.filter((e) => e.cohort === 'dog' && e.role === 'eval').length,
        evalPositiveSubjectInstances: countSubjectInstances(
          entries.filter((e) => e.cohort === 'dog' && e.role === 'eval')
        ),
        negativeControls: entries.filter((e) => e.cohort === 'dog' && e.role === 'negative').length
      },
      cat: {
        enroll: entries.filter((e) => e.cohort === 'cat' && e.role === 'enroll').length,
        evalPositive: entries.filter((e) => e.cohort === 'cat' && e.role === 'eval').length,
        evalPositiveSubjectInstances: countSubjectInstances(
          entries.filter((e) => e.cohort === 'cat' && e.role === 'eval')
        ),
        negativeControls: entries.filter((e) => e.cohort === 'cat' && e.role === 'negative').length
      }
    },
    realVideoPresent: existsSync(join(INDEP, 'elena_real_video.mp4')),
    multiSceneVideoCount: [
      'elena_real_video.mp4',
      'marcus_real_video.mp4',
      'unknown_jessica_video.mp4'
    ].filter((f) => existsSync(join(INDEP, f))).length
  }

  const manifest = {
    generatedAtIso: new Date().toISOString(),
    disjointSha256Check: 'PASS',
    notes: [
      'All assets are authorized public-domain / CC BY 3.0 evaluation fixtures (zero personal library photos).',
      'Primary evaluation metrics use ONLY distinct independent camera captures.',
      'Visual audit corrected person_b_1.jpg (Michelle Obama 2009 official portrait) from negative control to michelle_q1 eval positive, and excluded person_a_2.jpg as a re-encoded derivative of human_obama_query_2009.jpg.',
      'Optical stress variants (low-light, blur, distant downscale, partial crop) are generated exclusively from primary eval photos and reported separately.'
    ],
    summary,
    entries,
    stressEntries
  }
  mkdirSync(resolve(manifestOut, '..'), { recursive: true })
  writeFileSync(manifestOut, JSON.stringify(manifest, null, 2), 'utf8')
  console.log('[prepare-expanded-recognition-eval] SUMMARY:', JSON.stringify(summary, null, 2))
}

main().catch((err) => {
  console.error('[prepare-expanded-recognition-eval] FAILED:', err)
  process.exit(1)
})
