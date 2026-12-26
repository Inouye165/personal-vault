export interface PeopleModelArtifactSpec {
  readonly key: 'yunet' | 'sface' | 'rtdetr_q' | 'dinov2_small'
  readonly group: 'human' | 'pet'
  readonly modelId: string
  readonly modelCommit: string
  readonly relativePath: string
  readonly fileName: string
  readonly hfCacheSubpath: string
  readonly downloadUrlPath: string
  readonly byteSize: number
  readonly sha256: string
  readonly license: 'MIT' | 'Apache-2.0'
  readonly label: string
}

export const PEOPLE_APPROVED_DOWNLOAD_HOSTS: readonly string[] = [
  'huggingface.co',
  'cdn-lfs.huggingface.co',
  'cdn-lfs-us-1.huggingface.co',
  'cdn-lfs-eu-1.huggingface.co',
  'cdn-lfs.hf.co',
  'cdn-lfs-us-1.hf.co',
  'cdn-lfs-eu-1.hf.co',
  'cas-bridge.xethub.hf.co',
  'us.aws.cdn.hf.co'
]

export const HUMAN_DETECTOR_MODEL_ID = 'opencv/face_detection_yunet'
export const HUMAN_EMBEDDER_MODEL_ID = 'opencv/face_recognition_sface'
export const HUMAN_PREPROCESSING_VERSION = 'yunet-640-umeyama-112@v1'
export const HUMAN_RECOGNITION_VERSION = 'yunet-2023mar+sface-2021dec@v1'

export const PET_DETECTOR_MODEL_ID = 'onnx-community/rtdetr_r50vd'
export const PET_EMBEDDER_MODEL_ID = 'onnx-community/dinov2-small-ONNX'
export const PET_PREPROCESSING_VERSION = 'rtdetr-640-tight-dinov2-center-patch-cls@v1'
export const PET_RECOGNITION_VERSION = 'rtdetr-r50vd-q+dinov2-small@v1'

export const PEOPLE_MODEL_ARTIFACTS: readonly PeopleModelArtifactSpec[] = [
  {
    key: 'yunet',
    group: 'human',
    modelId: HUMAN_DETECTOR_MODEL_ID,
    modelCommit: '3cc26e7f1014a5ee5d74a42acee58bafc9d0a310',
    relativePath: 'yunet/face_detection_yunet_2023mar.onnx',
    fileName: 'face_detection_yunet_2023mar.onnx',
    hfCacheSubpath: 'opencv--face_detection_yunet@3cc26e7f/face_detection_yunet_2023mar.onnx',
    downloadUrlPath:
      'opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx',
    byteSize: 232589,
    sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4',
    license: 'MIT',
    label: 'YuNet Face Detection (2023mar)'
  },
  {
    key: 'sface',
    group: 'human',
    modelId: HUMAN_EMBEDDER_MODEL_ID,
    modelCommit: '3d7082438a6e4551e840c9b2bb60b71e8da4b524',
    relativePath: 'sface/face_recognition_sface_2021dec.onnx',
    fileName: 'face_recognition_sface_2021dec.onnx',
    hfCacheSubpath: 'opencv--face_recognition_sface@3d708243/face_recognition_sface_2021dec.onnx',
    downloadUrlPath:
      'opencv/face_recognition_sface/resolve/3d7082438a6e4551e840c9b2bb60b71e8da4b524/face_recognition_sface_2021dec.onnx',
    byteSize: 38696353,
    sha256: '0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79',
    license: 'Apache-2.0',
    label: 'SFace Identity Embeddings (2021dec)'
  },
  {
    key: 'rtdetr_q',
    group: 'pet',
    modelId: PET_DETECTOR_MODEL_ID,
    modelCommit: 'b5266597ef253407995497df94da34f244bbec05',
    relativePath: 'rtdetr_r50vd/model_quantized.onnx',
    fileName: 'model_quantized.onnx',
    hfCacheSubpath: 'onnx-community--rtdetr_r50vd@b5266597/onnx/model_quantized.onnx',
    downloadUrlPath:
      'onnx-community/rtdetr_r50vd/resolve/b5266597ef253407995497df94da34f244bbec05/onnx/model_quantized.onnx',
    byteSize: 45463461,
    sha256: '0d24ff05f00509f63d8eb374666cbd6be24eeaffc3148ea076ce464d12971b14',
    license: 'Apache-2.0',
    label: 'RT-DETR R50vd Animal Detector'
  },
  {
    key: 'dinov2_small',
    group: 'pet',
    modelId: PET_EMBEDDER_MODEL_ID,
    modelCommit: '08c606e3123472a388efa59181b677d428f69bbd',
    relativePath: 'dinov2_small/model.onnx',
    fileName: 'model.onnx',
    hfCacheSubpath: 'onnx-community--dinov2-small-ONNX@08c606e3/onnx/model.onnx',
    downloadUrlPath:
      'onnx-community/dinov2-small-ONNX/resolve/08c606e3123472a388efa59181b677d428f69bbd/onnx/model.onnx',
    byteSize: 88513997,
    sha256: '6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18',
    license: 'Apache-2.0',
    label: 'DINOv2 Small Pet Feature Extractor'
  }
]

export const PEOPLE_MODELS_TOTAL_BYTES = PEOPLE_MODEL_ARTIFACTS.reduce(
  (acc, item) => acc + item.byteSize,
  0
)

export function computePeopleArtifactManifestSha256(
  specs: readonly PeopleModelArtifactSpec[]
): string {
  return specs
    .map((s) => `${s.key}:${s.sha256}`)
    .sort()
    .join('|')
}
