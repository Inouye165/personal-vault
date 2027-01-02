export interface DocumentPreviewAssertionOptions {
  fileLocationId: number
  expectedSubstrings?: string[]
  caseInsensitive?: boolean
}

export interface DocumentOcrAssertionOptions extends DocumentPreviewAssertionOptions {
  expectedMethods?: string[]
}

export interface DamagedDocumentAssertionOptions {
  fileLocationId: number
  fileName: string
  allowedReasons?: string[]
}

export interface DocumentSearchReadinessOptions {
  minIndexedDocuments?: number
  allowIdleOnRestart?: boolean
}

export interface DocumentSearchMatchOptions {
  expectedFileLocationId: number
  expectedFileName: string
  expectedTextSourceKind?: 'native' | 'ocr'
  expectedSnippetSubstring?: string
  requireTopRank?: boolean
  caseInsensitive?: boolean
}

export function assertValidDocumentPreview(
  resp: unknown,
  options: DocumentPreviewAssertionOptions
): Record<string, unknown>

export function assertValidDocumentOcr(
  stateResp: unknown,
  previewResp: unknown,
  options: DocumentOcrAssertionOptions
): { state: Record<string, unknown>; preview: Record<string, unknown> }

export function assertDamagedDocumentHandled(
  previewResp: unknown,
  exceptionsResp: unknown,
  options: DamagedDocumentAssertionOptions
): Record<string, unknown>

export function assertDocumentSearchReadiness(
  semProgress: unknown,
  options?: DocumentSearchReadinessOptions
): { status: string; coverage: { indexedDocuments: number } }

export function assertUnifiedDocumentSearchMatch(
  resp: unknown,
  options: DocumentSearchMatchOptions
): { fileLocationId: number; fileName: string; textSourceKind: string; winningSnippet: string }

export function assertSemanticDocumentSearchMatch(
  resp: unknown,
  options: DocumentSearchMatchOptions
): { fileLocationId: number; fileName: string; textSourceKind: string; winningSnippet: string }
