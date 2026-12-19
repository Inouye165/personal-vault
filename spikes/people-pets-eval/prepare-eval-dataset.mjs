#!/usr/bin/env node
/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike: Evaluation Dataset Fetcher
 *
 * Downloads an isolated, legally usable Public Domain / CC-BY evaluation dataset
 * from Wikimedia Commons into D:\workspace\pv-people-pets-eval-cache\dataset\
 * (never touching production photos or D:\organizer).
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import sharp from 'sharp'
import { DEFAULT_EVAL_CACHE_DIR } from './fetch-models.mjs'

const USER_AGENT = 'PersonalVault-Stage1-Eval/1.0 (https://github.com/Inouye165/personal-vault)'

export const IDENTITY_BIRTHDAYS = {
  barack_obama: { precision: 'exact', isoDate: '1961-08-04' },
  michelle_obama: { precision: 'exact', isoDate: '1964-01-17' },
  albert_einstein: { precision: 'exact', isoDate: '1879-03-14' },
  abraham_lincoln: { precision: 'exact', isoDate: '1809-02-12' },
  bo_obama: { precision: 'exact', isoDate: '2008-10-09' },
  sunny_obama: { precision: 'exact', isoDate: '2012-06-11' },
  socks_clinton: { precision: 'year', year: 1989 }
}

export const CURATED_COMMONS_FIXTURES = [
  // --- HUMANS: Reference vs Query strictly separated (no duplicates/bursts) ---
  {
    id: 'obama_ref_2012',
    fileName: 'human_obama_ref_2012.jpg',
    role: 'reference',
    domain: 'human',
    groundTruthIds: ['barack_obama'],
    groundTruthRegions: [
      { identityId: 'barack_obama', species: 'human', bbox: { x: 0.39, y: 0.18, w: 0.42, h: 0.42 } }
    ],
    captureYear: 2012,
    license: 'CC BY 3.0',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/e/e9/Official_portrait_of_Barack_Obama.jpg/960px-Official_portrait_of_Barack_Obama.jpg'
  },
  {
    id: 'obama_query_2009',
    fileName: 'human_obama_query_2009.jpg',
    role: 'query',
    domain: 'human',
    groundTruthIds: ['barack_obama'],
    groundTruthRegions: [
      { identityId: 'barack_obama', species: 'human', bbox: { x: 0.36, y: 0.06, w: 0.26, h: 0.29 } }
    ],
    captureYear: 2009,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/8/8d/President_Barack_Obama.jpg/960px-President_Barack_Obama.jpg'
  },
  {
    id: 'michelle_ref_2013',
    fileName: 'human_michelle_ref_2013.jpg',
    role: 'reference',
    domain: 'human',
    groundTruthIds: ['michelle_obama'],
    groundTruthRegions: [
      {
        identityId: 'michelle_obama',
        species: 'human',
        bbox: { x: 0.35, y: 0.15, w: 0.28, h: 0.24 }
      }
    ],
    captureYear: 2013,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/4/4b/Michelle_Obama_2013_official_portrait.jpg/960px-Michelle_Obama_2013_official_portrait.jpg'
  },
  {
    id: 'obama_family_2011_multi',
    fileName: 'human_obama_family_2011.jpg',
    role: 'query',
    domain: 'human',
    groundTruthIds: ['barack_obama', 'michelle_obama'],
    groundTruthRegions: [
      {
        identityId: 'michelle_obama',
        species: 'human',
        bbox: { x: 0.27, y: 0.18, w: 0.11, h: 0.22 }
      },
      { identityId: null, species: 'human', bbox: { x: 0.38, y: 0.24, w: 0.11, h: 0.21 } },
      {
        identityId: 'barack_obama',
        species: 'human',
        bbox: { x: 0.59, y: 0.19, w: 0.11, h: 0.22 }
      },
      { identityId: null, species: 'human', bbox: { x: 0.7, y: 0.2, w: 0.12, h: 0.2 } }
    ],
    multiSubject: true,
    captureYear: 2011,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/5/5d/Barack_Obama_family_portrait_2011.jpg/960px-Barack_Obama_family_portrait_2011.jpg'
  },
  {
    id: 'einstein_ref_1921',
    fileName: 'human_einstein_ref_1921.jpg',
    role: 'reference',
    domain: 'human',
    groundTruthIds: ['albert_einstein'],
    groundTruthRegions: [
      {
        identityId: 'albert_einstein',
        species: 'human',
        bbox: { x: 0.45, y: 0.17, w: 0.21, h: 0.21 }
      }
    ],
    captureYear: 1921,
    note: 'Cross-age reference (age ~42)',
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/3/3e/Einstein_1921_by_F_Schmutzer_-_restoration.jpg/960px-Einstein_1921_by_F_Schmutzer_-_restoration.jpg'
  },
  {
    id: 'einstein_query_1947',
    fileName: 'human_einstein_query_1947.jpg',
    role: 'query',
    domain: 'human',
    groundTruthIds: ['albert_einstein'],
    groundTruthRegions: [
      {
        identityId: 'albert_einstein',
        species: 'human',
        bbox: { x: 0.32, y: 0.19, w: 0.46, h: 0.5 }
      }
    ],
    captureYear: 1947,
    note: 'Cross-age query (age ~68, 26-year gap)',
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/d/d3/Albert_Einstein_Head.jpg/960px-Albert_Einstein_Head.jpg'
  },
  {
    id: 'einstein_query_1951',
    fileName: 'human_einstein_query_1951.jpg',
    role: 'query',
    domain: 'human',
    groundTruthIds: ['albert_einstein'],
    groundTruthRegions: [
      {
        identityId: 'albert_einstein',
        species: 'human',
        bbox: { x: 0.19, y: 0.22, w: 0.54, h: 0.56 }
      }
    ],
    captureYear: 1951,
    note: 'Cross-age query with non-neutral expression (tongue out)',
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/4/46/Albert_Einstein_sticks_his_tongue.jpg/960px-Albert_Einstein_sticks_his_tongue.jpg'
  },
  {
    id: 'lincoln_ref_1863',
    fileName: 'human_lincoln_ref_1863.jpg',
    role: 'reference',
    domain: 'human',
    groundTruthIds: ['abraham_lincoln'],
    groundTruthRegions: [
      {
        identityId: 'abraham_lincoln',
        species: 'human',
        bbox: { x: 0.25, y: 0.15, w: 0.38, h: 0.38 }
      }
    ],
    captureYear: 1863,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/4/44/Abraham_Lincoln_head_on_shoulders_photo_portrait.jpg/960px-Abraham_Lincoln_head_on_shoulders_photo_portrait.jpg'
  },
  {
    id: 'lincoln_query_1860s',
    fileName: 'human_lincoln_query_1860s.jpg',
    role: 'query',
    domain: 'human',
    groundTruthIds: ['abraham_lincoln'],
    groundTruthRegions: [
      {
        identityId: 'abraham_lincoln',
        species: 'human',
        bbox: { x: 0.42, y: 0.15, w: 0.27, h: 0.2 }
      }
    ],
    captureYear: 1864,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/5/5a/Portrait_of_Abraham_Lincoln_%284670385%29.jpg/960px-Portrait_of_Abraham_Lincoln_%284670385%29.jpg'
  },
  {
    id: 'curie_unknown_distractor',
    fileName: 'human_curie_unknown.jpg',
    role: 'query',
    domain: 'human',
    groundTruthIds: [], // intentionally unindexed unknown individual
    groundTruthRegions: [
      { identityId: null, species: 'human', bbox: { x: 0.27, y: 0.2, w: 0.39, h: 0.38 } }
    ],
    captureYear: 1920,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c8/Marie_Curie_c._1920s.jpg/960px-Marie_Curie_c._1920s.jpg'
  },

  // --- PETS: Same-breed similar dogs (Bo & Sunny), multi-dog, cats, unknown distractors ---
  {
    id: 'bo_ref_portrait',
    fileName: 'pet_bo_ref_portrait.jpg',
    role: 'reference',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: ['bo_obama'],
    groundTruthRegions: [
      { identityId: 'bo_obama', species: 'dog', bbox: { x: 0.25, y: 0.4, w: 0.43, h: 0.58 } }
    ],
    captureYear: 2010,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/e/eb/Bo_official_portrait.jpg/960px-Bo_official_portrait.jpg'
  },
  {
    id: 'bo_query_lawn',
    fileName: 'pet_bo_query_lawn.jpg',
    role: 'query',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: ['bo_obama'],
    groundTruthRegions: [
      { identityId: 'bo_obama', species: 'dog', bbox: { x: 0.16, y: 0.12, w: 0.82, h: 0.82 } }
    ],
    captureYear: 2009,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/thumb/7/7a/First_Dog_Bo_Obama.jpg/960px-First_Dog_Bo_Obama.jpg'
  },
  {
    id: 'bo_query_with_family',
    fileName: 'pet_bo_query_family.jpg',
    role: 'query',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: ['bo_obama'],
    groundTruthRegions: [
      { identityId: 'bo_obama', species: 'dog', bbox: { x: 0.26, y: 0.53, w: 0.28, h: 0.34 } }
    ],
    multiSubject: true,
    captureYear: 2009,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3e/The_Obamas_with_First_Dog_Bo_Obama.jpg/960px-The_Obamas_with_First_Dog_Bo_Obama.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'sunny_ref_2013',
    fileName: 'pet_sunny_ref_2013.jpg',
    role: 'reference',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: ['sunny_obama'],
    groundTruthRegions: [
      { identityId: 'sunny_obama', species: 'dog', bbox: { x: 0.0, y: 0.24, w: 0.94, h: 0.75 } }
    ],
    captureYear: 2013,
    note: 'Same breed (Portuguese Water Dog) visually similar to Bo Obama',
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/3/3f/Sunny_in_2013.jpg/960px-Sunny_in_2013.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'sunny_query_2013',
    fileName: 'pet_sunny_query_2013.jpg',
    role: 'query',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: ['sunny_obama'],
    groundTruthRegions: [
      { identityId: 'sunny_obama', species: 'dog', bbox: { x: 0.19, y: 0.19, w: 0.55, h: 0.76 } }
    ],
    captureYear: 2013,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/6/6a/Sunny%2C_the_Obama%27s_new_dog.jpg/960px-Sunny%2C_the_Obama%27s_new_dog.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'sunny_query_2014',
    fileName: 'pet_sunny_query_2014.jpg',
    role: 'query',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: ['sunny_obama'],
    groundTruthRegions: [
      { identityId: 'sunny_obama', species: 'dog', bbox: { x: 0.3, y: 0.67, w: 0.33, h: 0.3 } }
    ],
    multiSubject: true,
    captureYear: 2014,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/8/85/Barack_Obama_and_Rahm_Emanuel_stopped_to_pet_dog_Sunny%2C_2014.jpg/960px-Barack_Obama_and_Rahm_Emanuel_stopped_to_pet_dog_Sunny%2C_2014.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'golden_unknown_two_dogs',
    fileName: 'pet_golden_two_dogs_unknown.jpg',
    role: 'query',
    domain: 'pet',
    species: 'dog',
    groundTruthIds: [], // unknown dogs; tests multi-dog detection + unknown rejection
    groundTruthRegions: [
      { identityId: null, species: 'dog', bbox: { x: 0.04, y: 0.41, w: 0.69, h: 0.56 } },
      { identityId: null, species: 'dog', bbox: { x: 0.3, y: 0.23, w: 0.7, h: 0.55 } }
    ],
    multiSubject: true,
    captureYear: 2010,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/b/b7/Golden_Retrievers_Cali_and_Katie.jpg/960px-Golden_Retrievers_Cali_and_Katie.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'socks_cat_ref',
    fileName: 'pet_socks_cat_ref.jpg',
    role: 'reference',
    domain: 'pet',
    species: 'cat',
    groundTruthIds: ['socks_clinton'],
    groundTruthRegions: [
      { identityId: 'socks_clinton', species: 'cat', bbox: { x: 0.15, y: 0.16, w: 0.85, h: 0.78 } }
    ],
    captureYear: 1994,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d8/Socks_the_Cat.jpg/960px-Socks_the_Cat.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'socks_cat_query',
    fileName: 'pet_socks_cat_query.jpg',
    role: 'query',
    domain: 'pet',
    species: 'cat',
    groundTruthIds: ['socks_clinton'],
    groundTruthRegions: [
      { identityId: 'socks_clinton', species: 'cat', bbox: { x: 0.23, y: 0.33, w: 0.21, h: 0.42 } }
    ],
    captureYear: 1994,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/1/18/Socks_the_Cat_Explores.jpg/960px-Socks_the_Cat_Explores.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  },
  {
    id: 'larry_cat_unknown',
    fileName: 'pet_larry_cat_unknown.jpg',
    role: 'query',
    domain: 'pet',
    species: 'cat',
    groundTruthIds: [], // unknown cat distractor
    groundTruthRegions: [
      { identityId: null, species: 'cat', bbox: { x: 0.28, y: 0.41, w: 0.28, h: 0.19 } }
    ],
    captureYear: 2019,
    license: 'Public domain',
    sourceUrl:
      'https://upload.wikimedia.org/wikipedia/commons/f/f7/Larry_at_No._10%2C_waiting_for_Mike_Pompeo.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail_unscaled'
  },

  // --- NO-SUBJECT NEGATIVE CONTROL ---
  {
    id: 'landscape_empty',
    fileName: 'negative_utah_dunes.jpg',
    role: 'negative',
    domain: 'none',
    groundTruthIds: [],
    groundTruthRegions: [],
    captureYear: 2018,
    license: 'Public domain',
    sourceUrl:
      'https://thumb.wikimedia.org/wikipedia/commons/thumb/c/cb/Utah_Dunes_Landscape_-_West_Desert_District.jpg/960px-Utah_Dunes_Landscape_-_West_Desert_District.jpg?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail'
  }
]

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function fetchWithRetry(url) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT } })
    if (res.ok) {
      return Buffer.from(await res.arrayBuffer())
    }
    if (res.status === 429 || res.status >= 500) {
      await sleep(2000 * attempt)
      continue
    }
    throw new Error(`HTTP ${res.status} downloading ${url}`)
  }
  throw new Error(`Exhausted retries downloading ${url}`)
}

export async function prepareEvalDataset(cacheRoot = DEFAULT_EVAL_CACHE_DIR) {
  const datasetDir = join(cacheRoot, 'dataset')
  mkdirSync(datasetDir, { recursive: true })
  const manifestPath = join(datasetDir, 'dataset-manifest.json')

  const entries = []
  for (const item of CURATED_COMMONS_FIXTURES) {
    const filePath = join(datasetDir, item.fileName)
    let buf
    let cached = false
    if (existsSync(filePath)) {
      buf = readFileSync(filePath)
      cached = true
    } else {
      console.log(`[prepare-eval-dataset] Fetching ${item.fileName}...`)
      buf = await fetchWithRetry(item.sourceUrl)
      // Verify decodable image via sharp before persisting
      await sharp(buf).metadata()
      writeFileSync(filePath, buf)
      await sleep(1000)
    }

    const meta = await sharp(buf).metadata()
    entries.push({
      ...item,
      path: filePath,
      bytes: buf.length,
      sha256: sha256Hex(buf),
      width: meta.width ?? null,
      height: meta.height ?? null,
      cached
    })
  }

  // Create derived edge-case fixtures: EXIF Orientation 6 rotated portrait + corrupt JPEG
  const obamaRefPath = join(datasetDir, 'human_obama_ref_2012.jpg')
  const exifRotatedPath = join(datasetDir, 'edge_exif_orientation6.jpg')
  if (!existsSync(exifRotatedPath)) {
    // Rotate pixels 270 deg (90 CCW) and tag Orientation=6 (90 CW needed to view upright)
    const rotatedBuf = await sharp(obamaRefPath)
      .rotate(270)
      .withMetadata({ orientation: 6 })
      .jpeg({ quality: 92 })
      .toBuffer()
    writeFileSync(exifRotatedPath, rotatedBuf)
  }
  const exifBuf = readFileSync(exifRotatedPath)
  entries.push({
    id: 'edge_exif_orientation6',
    fileName: 'edge_exif_orientation6.jpg',
    role: 'edge_case',
    domain: 'human',
    groundTruthIds: ['barack_obama'],
    license: 'Derived from Public domain / CC BY 3.0 fixture',
    sourceUrl: 'local-derived',
    path: exifRotatedPath,
    bytes: exifBuf.length,
    sha256: sha256Hex(exifBuf),
    exifOrientation: 6
  })

  const corruptPath = join(datasetDir, 'edge_corrupt_truncated.jpg')
  if (!existsSync(corruptPath)) {
    writeFileSync(corruptPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]))
  }
  const corruptBuf = readFileSync(corruptPath)
  entries.push({
    id: 'edge_corrupt_truncated',
    fileName: 'edge_corrupt_truncated.jpg',
    role: 'edge_case',
    domain: 'error',
    groundTruthIds: [],
    license: 'Synthetic malformed JPEG fixture',
    sourceUrl: 'local-derived',
    path: corruptPath,
    bytes: corruptBuf.length,
    sha256: sha256Hex(corruptBuf)
  })

  const manifest = {
    createdAtIso: new Date().toISOString(),
    limitations: [
      'Cross-age puppy-to-adult sequences of the same individual dog are NOT available in this public-domain Wikimedia Commons set and remain unverified until tested with separately authorized photos of Dobby and similar dogs.',
      'Evaluation corpus is intentionally small (20 Wikimedia Commons fixtures + 2 derived edge cases) for Stage 1 technical feasibility benchmarking, not statistical population calibration.'
    ],
    entries
  }

  mkdirSync(dirname(manifestPath), { recursive: true })
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest
}

if (
  import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}` ||
  process.argv[1]?.endsWith('prepare-eval-dataset.mjs')
) {
  prepareEvalDataset()
    .then((m) => {
      console.log(
        `[prepare-eval-dataset] Ready: ${m.entries.length} fixtures in ${DEFAULT_EVAL_CACHE_DIR}\\dataset`
      )
    })
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
}
