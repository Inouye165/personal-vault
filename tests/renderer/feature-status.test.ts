import { describe, expect, it } from 'vitest'
import {
  classifyFeatureError,
  formatApproxSize,
  formatCount,
  joinReadableList,
  type FeatureId,
  type FeatureReadinessItem
} from '../../src/renderer/src/utils/feature-status'
import { summarizeConsolidatedFeatureIssue } from '../../src/renderer/src/components/FeatureStatusBanner'

describe('feature-status utilities', () => {
  it('formats singular and plural counts correctly', () => {
    expect(formatCount(0, 'video')).toBe('0 videos')
    expect(formatCount(1, 'video')).toBe('1 video')
    expect(formatCount(2, 'video')).toBe('2 videos')
    expect(formatCount(1, 'photo')).toBe('1 photo')
    expect(formatCount(26, 'photo')).toBe('26 photos')
    expect(formatCount(1, 'document')).toBe('1 document')
    expect(formatCount(3, 'document')).toBe('3 documents')
  })

  it('joins readable lists naturally', () => {
    expect(joinReadableList(['26 photos'])).toBe('26 photos')
    expect(joinReadableList(['26 photos', '1 video'])).toBe('26 photos and 1 video')
    expect(joinReadableList(['26 photos', '1 video', '3 documents'])).toBe(
      '26 photos, 1 video and 3 documents'
    )
  })

  it('formats byte sizes cleanly in familiar units', () => {
    expect(formatApproxSize(0)).toBe('Ready on this computer')
    expect(formatApproxSize(35 * 1024 * 1024)).toBe('about 35 MB')
    expect(formatApproxSize(155_851_918)).toBe('about 149 MB')
    expect(formatApproxSize(1_500_000_000)).toBe('about 1.4 GB')
  })

  it('does NOT blame internet connection for containment, missing-model, or integrity errors', () => {
    const containment = classifyFeatureError(
      'Model storage containment violation: overlaps with approved source root (D:\\workspace\\trial)'
    )
    expect(containment.kind).toBe('containment')
    expect(containment.isTransient).toBe(false)
    expect(containment.userMessage).not.toMatch(/internet|connection/i)
    expect(containment.userMessage).toMatch(/folder|personal vault/i)

    const integrity = classifyFeatureError('Artifact SHA-256 digest mismatch for model.onnx')
    expect(integrity.kind).toBe('integrity')
    expect(integrity.isTransient).toBe(false)
    expect(integrity.userMessage).not.toMatch(/internet|connection/i)

    const missing = classifyFeatureError('Model directory does not exist')
    expect(missing.kind).toBe('missing_model')
    expect(missing.isTransient).toBe(false)
    expect(missing.userMessage).not.toMatch(/internet|connection/i)

    const net = classifyFeatureError('getaddrinfo ENOTFOUND huggingface.co')
    expect(net.kind).toBe('network')
    expect(net.isTransient).toBe(true)
    expect(net.userMessage).toMatch(/internet|connection/i)
  })

  it('consolidates multiple optional search failures calmly without suggesting lost files', () => {
    const items: Record<FeatureId, FeatureReadinessItem> = {
      photoSearch: {
        id: 'photoSearch',
        label: 'Find photos by description',
        shortLabel: 'Searching by description',
        status: 'failed_action_required',
        enabled: true,
        modelInstalled: false,
        requiredBytes: 155_851_918,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError('Model storage containment violation: overlaps')
      },
      documentSearch: {
        id: 'documentSearch',
        label: 'Search inside documents',
        shortLabel: 'Searching inside documents',
        status: 'failed_action_required',
        enabled: true,
        modelInstalled: false,
        requiredBytes: 35_000_000,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: classifyFeatureError('Model storage containment violation: overlaps')
      },
      peoplePets: {
        id: 'peoplePets',
        label: 'Recognize people and pets',
        shortLabel: 'People & Pets recognition',
        status: 'not_enabled',
        enabled: false,
        modelInstalled: false,
        requiredBytes: 150_000_000,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      },
      scannedOcr: {
        id: 'scannedOcr',
        label: 'Read text in scanned documents',
        shortLabel: 'Reading scanned pages',
        status: 'not_enabled',
        enabled: false,
        modelInstalled: false,
        requiredBytes: 4_000_000,
        downloadedBytes: 0,
        progressLabel: null,
        progressValue: null,
        progressMax: null,
        skippedCount: 0,
        error: null
      }
    }

    const summary = summarizeConsolidatedFeatureIssue(Object.values(items))
    expect(summary).not.toBeNull()
    expect(summary!.headline).toMatch(/ready to browse/i)
    expect(summary!.message).not.toMatch(/critical|corrupted library|check your internet/i)
  })
})
