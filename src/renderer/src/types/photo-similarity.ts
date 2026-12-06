import type { PhotoItem } from '../../../shared/validation/ipc-schemas'

export type PhotoSimilarityTarget =
  | { readonly kind: 'library'; readonly photo: PhotoItem }
  | {
      readonly kind: 'external'
      readonly queryToken: string
      readonly fileName: string
      readonly previewDataUrl: string | null
    }
