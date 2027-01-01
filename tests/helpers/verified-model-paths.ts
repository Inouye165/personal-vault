import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * Shared read-only resolver for verified local model fixture caches.
 * Checks `temp/fresh-verified-models` first (populated by `verify:fresh-models`),
 * then falls back to legacy `spikes/.../.model-cache` directories.
 * Does NOT bypass any model manifest or SHA-256 integrity validation.
 */
function findFirstExisting(
  candidates: readonly string[],
  requiredFiles: readonly string[]
): string {
  for (const dir of candidates) {
    if (requiredFiles.every((rel) => existsSync(join(dir, rel)))) {
      return dir
    }
  }
  return candidates[0]!
}

export function resolveVerifiedClipModelDir(cwd = process.cwd()): string {
  return findFirstExisting(
    [
      resolve(
        cwd,
        'temp',
        'fresh-verified-models',
        'semantic-models',
        'Xenova--clip-vit-base-patch32@6b7c5237'
      ),
      resolve(cwd, 'spikes', 'semantic-eval', '.model-cache', 'Xenova--clip-vit-base-patch32')
    ],
    ['tokenizer.json', join('onnx', 'text_model_quantized.onnx')]
  )
}

export function resolveVerifiedBgeModelDir(cwd = process.cwd()): string {
  return findFirstExisting(
    [
      resolve(
        cwd,
        'temp',
        'fresh-verified-models',
        'models',
        'doc-semantic',
        'Xenova--bge-small-en-v1.5@ea104dac'
      ),
      resolve(cwd, 'spikes', 'doc-semantic-eval', '.model-cache', 'bge-small-en-v1.5')
    ],
    ['tokenizer.json']
  )
}

export function resolveVerifiedOcrModelDir(cwd = process.cwd()): string {
  return findFirstExisting(
    [
      resolve(
        cwd,
        'temp',
        'fresh-verified-models',
        'models',
        'ocr',
        'tesseract-ocr--tessdata_fast--eng@65727574'
      ),
      resolve(cwd, 'spikes', 'ocr-eval', '.model-cache', 'tessdata_fast_eng@65727574')
    ],
    ['eng.traineddata']
  )
}

export function resolveVerifiedPeopleModelsDir(cwd = process.cwd()): string {
  return findFirstExisting(
    [
      resolve(cwd, 'temp', 'fresh-verified-models', 'people-models', 'active'),
      resolve(cwd, 'temp', 'people-models-eval')
    ],
    [
      join('yunet', 'face_detection_yunet_2023mar.onnx'),
      join('sface', 'face_recognition_sface_2021dec.onnx'),
      join('rtdetr_r50vd', 'model_quantized.onnx'),
      join('dinov2_small', 'model.onnx')
    ]
  )
}
