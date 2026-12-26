// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SemanticIndexPanel } from '../../src/renderer/src/components/SemanticIndexPanel'
import { PhotoMetadataFilterPanel } from '../../src/renderer/src/components/PhotoMetadataFilterPanel'
import { describeProcessingFileError } from '../../src/renderer/src/utils/processing-errors'

const TECHNICAL_JARGON = [
  /512-dimensional/i,
  /clip-vit/i,
  /exif_tech/i,
  /preprocessing/i,
  /\bonnx\b/i,
  /embeddings/i
]

describe('Simplified consumer attention and processing panels', () => {
  afterEach(() => {
    Reflect.deleteProperty(window, 'api')
  })

  it('SemanticIndexPanel uses plain language by default, hides technical terms under Advanced, and loads failed/unsupported items directly', async () => {
    const getItems = vi.fn(async ({ status }: { status?: string }) => ({
      items:
        status === 'failed'
          ? [
              {
                id: 1,
                jobId: 'job-1',
                fileLocationId: 101,
                originalPath: 'D:\\Photos\\broken.heic',
                discoveryObservationId: 1,
                expectedByteSize: 4000,
                expectedMtimeMs: 1000,
                status: 'failed',
                errorCode: 'CORRUPT_IMAGE',
                errorMessage: 'HEIC pixel decoding returned null',
                updatedAtMs: 1000
              }
            ]
          : status === 'unsupported'
            ? [
                {
                  id: 2,
                  jobId: 'job-1',
                  fileLocationId: 102,
                  originalPath: 'D:\\Photos\\DSC_3730.jpg',
                  discoveryObservationId: 2,
                  expectedByteSize: 19000000,
                  expectedMtimeMs: 1000,
                  status: 'unsupported',
                  errorCode: 'UNSUPPORTED_FORMAT',
                  errorMessage: 'This file is a Photoshop document.',
                  updatedAtMs: 1000
                }
              ]
            : [],
      totalCount: 1,
      page: 1,
      pageSize: 100
    }))

    window.api = {
      getSemanticModelStatus: vi.fn(async () => ({
        state: 'ready',
        modelId: 'Xenova/clip-vit-base-patch32@6b7c5237',
        modelCommit: '6b7c523703ae26e39be4b03774966f8571c7f523',
        modelManifestSha256: '0'.repeat(64),
        preprocessingVersion: 'clip_vit_b32_224_bicubic_center_rgb_v1',
        dimensions: 512,
        requiredBytes: 155851918,
        downloadedBytes: 155851918,
        currentArtifact: null,
        verifiedAtMs: 1000,
        error: null,
        lastReplacementError: null
      })),
      getSemanticIndexProgress: vi.fn(async () => ({
        jobId: 'job-1',
        status: 'completed',
        modelId: 'Xenova/clip-vit-base-patch32@6b7c5237',
        modelCommit: '6b7c523703ae26e39be4b03774966f8571c7f523',
        preprocessingVersion: 'clip_vit_b32_224_bicubic_center_rgb_v1',
        totalPhotos: 85,
        processedPhotos: 0,
        reusedPhotos: 0,
        unsupportedPhotos: 8,
        failedPhotos: 77,
        pendingPhotos: 0,
        totalCatalogPhotos: 7921,
        currentIndexedPhotos: 7836,
        startedAtMs: 1000,
        updatedAtMs: 2000,
        completedAtMs: 2000,
        lastError: null
      })),
      getSemanticIndexJobItems: getItems,
      onSemanticModelStatus: vi.fn(() => () => {}),
      onSemanticIndexProgress: vi.fn(() => () => {})
    } as unknown as typeof window.api

    render(<SemanticIndexPanel />)

    await waitFor(() => {
      expect(screen.getByTestId('semantic-index-coverage')).toHaveTextContent(
        '7,836 of 7,921 photos are ready to search by what they contain.'
      )
    })

    // Honest status pill: amber exceptions, NEVER green "Ready"
    const pill = screen.getByTestId('semantic-consumer-status-pill')
    expect(pill).toHaveTextContent('Finished with exceptions')
    expect(pill.className).toContain('pv-phase-exceptions')
    expect(pill.className).not.toContain('pv-phase-complete')

    // Exception summary matches consumer wording
    const box = screen.getByTestId('semantic-exceptions-box')
    expect(box).toHaveTextContent("85 photos couldn't be prepared for visual search.")
    expect(box).toHaveTextContent("77 photos couldn't be processed.")
    expect(box).toHaveTextContent('8 files are unsupported.')

    // Advanced technical details are collapsed by default — no jargon visible in default summary
    const summaryText = screen.getByTestId('semantic-consumer-summary').textContent ?? ''
    for (const re of TECHNICAL_JARGON) {
      expect(summaryText).not.toMatch(re)
    }
    const advDetails = screen.getByTestId('semantic-advanced-details') as HTMLDetailsElement
    expect(advDetails.open).toBe(false)

    // Clicking "View affected photos" queries BOTH failed and unsupported directly with plain reasons
    await act(async () => {
      fireEvent.click(screen.getByTestId('semantic-attention-toggle'))
    })
    await waitFor(() => {
      expect(screen.getByTestId('semantic-attention-list')).toHaveTextContent('broken.heic')
      expect(screen.getByTestId('semantic-attention-list')).toHaveTextContent('DSC_3730.jpg')
    })
    expect(screen.getByTestId('semantic-attention-list')).toHaveTextContent(/Photoshop document/i)
    expect(screen.getByTestId('semantic-attention-list')).toHaveTextContent(
      /damaged or incomplete/i
    )
  })

  it('PhotoMetadataFilterPanel uses calm plain language and treats no_metadata as normal', () => {
    render(
      <PhotoMetadataFilterPanel
        progress={{
          jobId: 'meta-1',
          status: 'completed',
          parserRecipeVersion: 'exif_tech_v2',
          totalPhotos: 7921,
          processedPhotos: 7921,
          extractedPhotos: 5950,
          absentMetadataPhotos: 1914,
          reusedPhotos: 0,
          unsupportedPhotos: 8,
          failedPhotos: 49,
          unavailablePhotos: 0,
          pendingPhotos: 0,
          startedAtMs: 1000,
          updatedAtMs: 2000,
          completedAtMs: 2000,
          lastError: null,
          coverage: {
            parserRecipeVersion: 'exif_tech_v2',
            totalPhotos: 7921,
            extractedCount: 5950,
            noMetadataCount: 1914,
            unsupportedCount: 8,
            failedCount: 49,
            unavailableCount: 0,
            unprocessedCount: 0,
            staleCount: 0
          }
        }}
        isBusy={false}
        actionError={null}
        matchingCount={7921}
        metadataFilters={{
          captureDateFrom: null,
          captureDateTo: null,
          includeUnknownCaptureDate: false,
          cameraNormalized: null,
          lensNormalized: null,
          fileTypeBasis: 'filename_extension',
          fileTypeValue: null,
          minWidthPx: null,
          minHeightPx: null,
          onlyUnknownCamera: false,
          onlyUnknownLens: false,
          includeUnknownDimensions: false,
          onlyUnknownDetectedFormat: false
        }}
        cameraFacet={{
          items: [],
          unknownCount: 0,
          unprocessedCount: 0,
          offset: 0,
          limit: 20,
          hasMore: false,
          search: '',
          isLoading: false
        }}
        lensFacet={{
          items: [],
          unknownCount: 0,
          unprocessedCount: 0,
          offset: 0,
          limit: 20,
          hasMore: false,
          search: '',
          isLoading: false
        }}
        fileTypeFacet={{
          items: [],
          unknownCount: 0,
          unprocessedCount: 0,
          offset: 0,
          limit: 20,
          hasMore: false,
          search: '',
          isLoading: false
        }}
        onUpdateFilters={vi.fn()}
        onResetFilters={vi.fn()}
        onCameraSearchChange={vi.fn()}
        onCameraOffsetChange={vi.fn()}
        onLensSearchChange={vi.fn()}
        onLensOffsetChange={vi.fn()}
        onFileTypeOffsetChange={vi.fn()}
        onStartExtraction={vi.fn(async () => {})}
        onPauseExtraction={vi.fn(async () => {})}
        onResumeExtraction={vi.fn(async () => {})}
        onCancelExtraction={vi.fn(async () => {})}
      />
    )

    const pill = screen.getByTestId('metadata-consumer-status-pill')
    expect(pill).toHaveTextContent('Finished with exceptions')
    expect(pill.className).toContain('pv-phase-exceptions')
    expect(screen.getByTestId('metadata-coverage-card')).toHaveTextContent(
      '7,864 of 7,921 photos checked.'
    )
    expect(screen.getByTestId('metadata-coverage-card')).toHaveTextContent(
      /normal for screenshots and edited images/i
    )
    const advDetails = screen.getByTestId('metadata-advanced-details') as HTMLDetailsElement
    expect(advDetails.open).toBe(false)
  })

  it('formats real-world technical errors into understandable consumer explanations', () => {
    expect(describeProcessingFileError('UNSUPPORTED_FORMAT', 'Photoshop document')).toMatch(
      /Photoshop/i
    )
    expect(
      describeProcessingFileError('UNSUPPORTED_DIMENSIONS', 'Image is too small (1×2 pixels)')
    ).toContain('1×2')
    expect(
      describeProcessingFileError('DECODE_FAILED', 'VipsJpeg: premature end of JPEG image')
    ).toMatch(/JPEG image appears damaged/i)
    expect(
      describeProcessingFileError('CORRUPT_IMAGE', 'HEIC pixel decoding returned null')
    ).toMatch(/damaged or incomplete/i)
  })
})
