export * from './types'
export * from './math'
export * from './manifest'
export { IdentityRepository } from './identity-repository'
export {
  PortraitCropService,
  type PortraitCacheOptions,
  type PortraitCropResult
} from './portrait-cache'
export { PeopleModelManager, type PeopleModelManagerOptions } from './model-manager'
export {
  recalculateMatchesAndClusters,
  HUMAN_THRESHOLDS,
  PET_THRESHOLDS,
  type MatchingThresholds
} from './clustering'
export {
  PetRecognitionAdapter,
  COCO_ANIMAL_CLASSES,
  extractDinoCenterPatchCls,
  nmsAnimalDetections,
  type RawAnimalDetection
} from './pet-adapter'
export {
  PeopleRecognitionCoordinator,
  type PeopleRecognitionCoordinatorOptions,
  type PeopleModelProvider
} from './coordinator'
