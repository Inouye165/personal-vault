/**
 * Personal Vault — Shared Pinned Document Model Manifest Constants
 *
 * Pure data constants shared between main-process model managers and the renderer
 * so download size disclosures derive from the exact pinned model manifests.
 */

export interface PinnedModelArtifactSpec {
  readonly relativePath: string
  readonly byteSize: number
  readonly sha256: string
}

export const REQUIRED_DOC_SEMANTIC_ARTIFACTS: readonly PinnedModelArtifactSpec[] = [
  {
    relativePath: 'config.json',
    byteSize: 683,
    sha256: 'fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350'
  },
  {
    relativePath: 'tokenizer.json',
    byteSize: 711_396,
    sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66'
  },
  {
    relativePath: 'tokenizer_config.json',
    byteSize: 366,
    sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3'
  },
  {
    relativePath: 'special_tokens_map.json',
    byteSize: 125,
    sha256: 'b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3'
  },
  {
    relativePath: 'onnx/model_quantized.onnx',
    byteSize: 34_014_426,
    sha256: '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4'
  }
] as const

export const DOC_SEMANTIC_MODEL_TOTAL_BYTES: number = REQUIRED_DOC_SEMANTIC_ARTIFACTS.reduce(
  (acc, item) => acc + item.byteSize,
  0
)

export const REQUIRED_OCR_MODEL_ARTIFACTS: readonly PinnedModelArtifactSpec[] = [
  {
    relativePath: 'eng.traineddata',
    byteSize: 4_113_088,
    sha256: '7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2'
  }
] as const

export const OCR_MODEL_TOTAL_BYTES: number = REQUIRED_OCR_MODEL_ARTIFACTS.reduce(
  (acc, item) => acc + item.byteSize,
  0
)

/**
 * Exact byte total of `REQUIRED_MODEL_ARTIFACTS` in `src/main/services/semantic/manifest.ts`
 * (`Xenova/clip-vit-base-patch32` quantized ONNX + config/tokenizer artifacts).
 */
export const PHOTO_SEMANTIC_MODEL_TOTAL_BYTES = 155_851_918 as const

/**
 * Exact byte total of `PEOPLE_MODEL_ARTIFACTS` in `src/main/services/people/manifest.ts`
 * (YuNet + SFace + RT-DETR R50vd quantized + DINOv2 Small ONNX).
 */
export const PEOPLE_MODELS_TOTAL_BYTES = 172_906_400 as const
