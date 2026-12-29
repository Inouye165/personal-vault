/**
 * Personal Vault — Photos Natural-Language & Metadata-Aware Search Bar
 *
 * Keeps metadata search (place, date, recurring month/day, saved events, camera)
 * immediately usable without requiring the offline visual model, shows editable
 * interpreted filters, renders offline clarifications, and preserves PR #4's
 * first-run visual-search onboarding controls.
 */

import { useState, type FormEvent, type ReactElement } from 'react'
import { Search, X, Loader2, AlertCircle, Info, Sparkles, CheckCircle2 } from 'lucide-react'
import { classifyFeatureError } from '../utils/feature-status'
import { sanitizeDiagnosticDetail } from '../utils/processing-errors'
import type {
  InterpretedSearchFilters,
  ResolvedSubjectSelection,
  SearchClarificationOption,
  SearchClarificationPrompt,
  SemanticIndexJobStatus,
  SemanticModelProvisionState
} from '../../../shared/validation/ipc-schemas'
import { SearchByPhotoButton } from './SearchByPhotoButton'
import {
  SearchFilterChips,
  hasAnyVisibleInterpretedChip,
  type RemovableInterpretedFilterField
} from './search/SearchFilterChips'
import { IdentityDisambiguationCard } from './search/IdentityDisambiguationCard'

export interface PhotosSearchBarResultMeta {
  readonly totalMatched: number
  readonly eligibleCount: number
  readonly unindexedCount: number
  readonly staleCount: number
  readonly corruptCount?: number
  readonly truncated: boolean
  readonly tokenCount: number
  readonly queryLatencyMs: number
}

export type PhotosSearchModelStatus = SemanticModelProvisionState | 'unprovisioned' | 'corrupt'

function formatCompactSearchTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 100) {
    return '<0.1s'
  }
  return `${(ms / 1000).toFixed(1)}s`
}

export interface PhotosSearchBarProps {
  readonly query: string
  readonly isSearching: boolean
  readonly modelStatus: PhotosSearchModelStatus
  readonly searchMode?: 'metadata_only' | 'hybrid' | 'visual_only' | 'needs_clarification' | null
  readonly searchResult?: PhotosSearchBarResultMeta | null
  readonly interpretedFilters?: InterpretedSearchFilters | null
  readonly clarification?: SearchClarificationPrompt | null
  readonly visualModelRequired?: boolean
  readonly filteredCandidateCount?: number
  readonly onSearch: (query: string) => void
  readonly onClear: () => void
  readonly onUpdateInterpretedFilters?: (next: InterpretedSearchFilters) => void
  readonly onClearInterpretedFilter?: (field: RemovableInterpretedFilterField) => void
  readonly onRemoveSubjectFilter?: (identityId: string, role: 'include' | 'exclude') => void
  readonly onSelectDisambiguatedSubjects?: (selections: ResolvedSubjectSelection[]) => void
  readonly onBypassVisualModel?: () => void
  readonly onSaveEventAndSearch?: (input: {
    name: string
    dateFrom: string
    dateTo: string
  }) => Promise<void> | void
  readonly onSelectDisambiguatedPlace?: (option: SearchClarificationOption) => void
  readonly onSaveCustomPlaceAndSearch?: (input: {
    name: string
    minLat: number
    maxLat: number
    minLon: number
    maxLon: number
  }) => Promise<void> | void
  readonly disabled?: boolean
  readonly modelDownloadProgress?: {
    readonly downloadedBytes: number
    readonly requiredBytes: number
    readonly currentArtifact: string | null
  } | null
  readonly indexingProgress?: {
    readonly status: SemanticIndexJobStatus
    readonly processedPhotos: number
    readonly totalPhotos: number
    readonly currentIndexedPhotos: number
    readonly totalCatalogPhotos: number
  } | null
  readonly setupError?: string | null
  readonly searchReadyAnnouncement?: {
    readonly indexedCount: number
    readonly totalCount: number
  } | null
  readonly onEnablePhotoSearch?: () => Promise<void> | void
  readonly onCancelEnablePhotoSearch?: () => Promise<void> | void
  readonly onRetryIndexing?: () => Promise<void> | void
  readonly onDismissSearchReady?: () => void
  readonly onPickPhotoFromComputer?: () => void
  readonly onOpenLibraryPhotoPicker?: () => void
}

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

export function PhotosSearchBar({
  query,
  isSearching,
  modelStatus,
  searchMode = null,
  searchResult,
  interpretedFilters = null,
  clarification = null,
  visualModelRequired = false,
  filteredCandidateCount = 0,
  onSearch,
  onClear,
  onUpdateInterpretedFilters,
  onClearInterpretedFilter,
  onRemoveSubjectFilter,
  onSelectDisambiguatedSubjects,
  onBypassVisualModel,
  onSaveEventAndSearch,
  onSelectDisambiguatedPlace,
  onSaveCustomPlaceAndSearch,
  disabled = false,
  modelDownloadProgress = null,
  indexingProgress = null,
  setupError = null,
  searchReadyAnnouncement = null,
  onEnablePhotoSearch,
  onCancelEnablePhotoSearch,
  onRetryIndexing,
  onDismissSearchReady,
  onPickPhotoFromComputer,
  onOpenLibraryPhotoPicker
}: PhotosSearchBarProps): ReactElement {
  const [inputValue, setInputValue] = useState(query)
  const [prevQuery, setPrevQuery] = useState(query)

  const [eventNameDraft, setEventNameDraft] = useState('')
  const [eventFromDraft, setEventFromDraft] = useState('')
  const [eventToDraft, setEventToDraft] = useState('')
  const [prevClarificationTerm, setPrevClarificationTerm] = useState<string | null>(null)

  const [placeNameDraft, setPlaceNameDraft] = useState('')
  const [minLatDraft, setMinLatDraft] = useState('44.131')
  const [maxLatDraft, setMaxLatDraft] = useState('45.111')
  const [minLonDraft, setMinLonDraft] = useState('-111.156')
  const [maxLonDraft, setMaxLonDraft] = useState('-109.825')

  if (query !== prevQuery) {
    setPrevQuery(query)
    setInputValue(query)
  }

  const clarificationKey = clarification ? `${clarification.kind}:${clarification.term}` : null
  if (clarificationKey !== prevClarificationTerm) {
    setPrevClarificationTerm(clarificationKey)
    if (clarification?.kind === 'define_event') {
      setEventNameDraft(clarification.term)
    } else if (clarification?.kind === 'define_place') {
      setPlaceNameDraft(clarification.term)
    }
  }

  const handleSubmit = (e: FormEvent): void => {
    e.preventDefault()
    const trimmed = inputValue.trim()
    if (trimmed) {
      onSearch(trimmed)
    }
  }

  const handleClear = (): void => {
    setInputValue('')
    onClear()
  }

  const isModelReady = modelStatus === 'ready'
  const isModelCorrupt = modelStatus === 'corrupt'
  const isModelError = modelStatus === 'error'
  const isModelDownloading = modelStatus === 'installing'
  const hasSetupFailure =
    !isModelReady && !isModelDownloading && (isModelError || isModelCorrupt || Boolean(setupError))
  const isIndexingActive =
    indexingProgress?.status === 'running' || indexingProgress?.status === 'paused'
  const isIndexingFailed = isModelReady && indexingProgress?.status === 'failed'

  const downloadPct =
    modelDownloadProgress && modelDownloadProgress.requiredBytes > 0
      ? Math.min(
          100,
          Math.round(
            (modelDownloadProgress.downloadedBytes / modelDownloadProgress.requiredBytes) * 100
          )
        )
      : 0

  const indexingPct =
    indexingProgress && indexingProgress.totalPhotos > 0
      ? Math.min(
          100,
          Math.round((indexingProgress.processedPhotos / indexingProgress.totalPhotos) * 100)
        )
      : 0

  const hasAnyInterpretedChip = hasAnyVisibleInterpretedChip(interpretedFilters)

  return (
    <div className="photos-search-bar-container" data-testid="photos-search-bar">
      <form onSubmit={handleSubmit} className="photos-search-form" role="search">
        <div className="photos-search-input-wrapper">
          <Search size={16} className="search-icon" aria-hidden="true" />
          <input
            type="text"
            className="photos-search-input"
            placeholder={
              isModelReady
                ? 'Search photos by description, place, date, event, or camera...'
                : 'Search photos by filename, place, date, or camera...'
            }
            aria-label={
              isModelReady
                ? 'Search photos by description, place, date, or camera'
                : 'Search photos by filename, place, date, or camera'
            }
            value={inputValue}
            maxLength={500}
            disabled={disabled || isSearching}
            onChange={(e) => setInputValue(e.target.value)}
          />
          {isSearching && (
            <Loader2 size={16} className="search-loading-icon spin" aria-label="Searching..." />
          )}
          {(inputValue.length > 0 ||
            query.length > 0 ||
            Boolean(searchResult) ||
            hasAnyInterpretedChip ||
            Boolean(clarification)) &&
            !isSearching && (
              <button
                type="button"
                className="photos-search-clear-btn"
                onClick={handleClear}
                aria-label="Clear search"
                title="Clear search and restore ordinary browsing"
              >
                <X size={16} aria-hidden="true" />
              </button>
            )}
          {onPickPhotoFromComputer && onOpenLibraryPhotoPicker && (
            <SearchByPhotoButton
              disabled={disabled || isSearching}
              onPickFromComputer={onPickPhotoFromComputer}
              onPickFromLibrary={onOpenLibraryPhotoPicker}
              testId="photos-search-with-photo-btn"
            />
          )}
        </div>
        <button
          type="submit"
          className="btn btn-primary btn-sm photos-search-submit-btn"
          disabled={disabled || isSearching || !inputValue.trim()}
          aria-label="Search"
          title={
            !inputValue.trim() ? 'Type a description, date, or filename to search' : 'Search photos'
          }
        >
          <span>Search</span>
        </button>
      </form>

      {interpretedFilters?.unsupportedNotice && (
        <p
          role="status"
          className="search-unsupported-notice"
          data-testid="search-unsupported-notice"
        >
          {interpretedFilters.unsupportedNotice}
        </p>
      )}
      {interpretedFilters?.subjectNotice && !clarification && (
        <p role="status" data-testid="search-subject-notice">
          {interpretedFilters.subjectNotice}
        </p>
      )}
      {hasAnyInterpretedChip && interpretedFilters && (
        <SearchFilterChips
          filters={interpretedFilters}
          onRemoveField={onClearInterpretedFilter}
          onRemoveSubject={onRemoveSubjectFilter}
          onUpdateFilters={onUpdateInterpretedFilters}
          onClearAll={handleClear}
        />
      )}

      {interpretedFilters?.visualFallback && (
        <div
          className="search-clarification-card"
          role="status"
          data-testid="visual-fallback-notice"
        >
          <p className="search-clarification-message">
            {interpretedFilters.visualFallback.reason === 'model_unavailable' ? (
              <>
                Showing matching photos by name and saved details. The description{' '}
                <strong>&ldquo;{interpretedFilters.visualFallback.unevaluatedTerms}&rdquo;</strong>{' '}
                could not be checked yet because photo description search is not turned on.
              </>
            ) : interpretedFilters.visualFallback.reason === 'not_indexed' ? (
              <>
                Showing matching photos by name and saved details. The description{' '}
                <strong>&ldquo;{interpretedFilters.visualFallback.unevaluatedTerms}&rdquo;</strong>{' '}
                could not be checked yet because these photos have not been prepared for description
                search.
              </>
            ) : (
              <>
                Checked {interpretedFilters.visualFallback.indexedCount} of{' '}
                {interpretedFilters.visualFallback.totalCandidateCount} matching photos for{' '}
                <strong>&ldquo;{interpretedFilters.visualFallback.unevaluatedTerms}&rdquo;</strong>.
                Remaining photos are still waiting to be prepared for description search.
              </>
            )}
          </p>
          {interpretedFilters.visualFallback.reason === 'model_unavailable' &&
            onEnablePhotoSearch && (
              <div className="search-clarification-options">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => void onEnablePhotoSearch()}
                >
                  Turn on description search
                </button>
              </div>
            )}
        </div>
      )}

      {clarification &&
        clarification.kind === 'disambiguate_subjects' &&
        clarification.subjectGroups &&
        onSelectDisambiguatedSubjects && (
          <IdentityDisambiguationCard
            groups={clarification.subjectGroups}
            onSelectResolved={onSelectDisambiguatedSubjects}
            onCancel={handleClear}
          />
        )}

      {clarification && clarification.kind !== 'disambiguate_subjects' && (
        <div
          className="search-clarification-card"
          role="region"
          aria-label="Search clarification needed"
          data-testid="search-clarification-card"
        >
          <p className="search-clarification-message">{clarification.message}</p>

          {clarification.kind === 'define_event' && onSaveEventAndSearch && (
            <div className="search-clarification-form">
              <input
                type="text"
                aria-label="Event name"
                value={eventNameDraft}
                onChange={(e) => setEventNameDraft(e.target.value)}
              />
              <input
                type="date"
                aria-label="Event start date"
                value={eventFromDraft}
                onChange={(e) => setEventFromDraft(e.target.value)}
              />
              <input
                type="date"
                aria-label="Event end date"
                value={eventToDraft}
                onChange={(e) => setEventToDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="save-clarified-event-btn"
                disabled={
                  !eventNameDraft.trim() ||
                  !eventFromDraft ||
                  !eventToDraft ||
                  eventFromDraft > eventToDraft
                }
                onClick={() =>
                  void onSaveEventAndSearch({
                    name: eventNameDraft.trim(),
                    dateFrom: eventFromDraft,
                    dateTo: eventToDraft
                  })
                }
              >
                Save event &amp; search
              </button>
            </div>
          )}

          {clarification.kind === 'disambiguate_place' && onSelectDisambiguatedPlace && (
            <div className="search-clarification-options">
              {clarification.options.map((opt) => (
                <button
                  key={opt.placeId}
                  type="button"
                  className="btn btn-secondary btn-sm"
                  data-testid={`disambiguate-place-${opt.placeId}`}
                  onClick={() => onSelectDisambiguatedPlace(opt)}
                >
                  <strong>{opt.label}</strong> ({opt.regionHint})
                </button>
              ))}
            </div>
          )}

          {clarification.kind === 'define_place' && onSaveCustomPlaceAndSearch && (
            <div className="search-clarification-form">
              <input
                type="text"
                aria-label="Custom place name"
                value={placeNameDraft}
                onChange={(e) => setPlaceNameDraft(e.target.value)}
              />
              <input
                type="number"
                step="0.001"
                aria-label="Minimum latitude"
                value={minLatDraft}
                onChange={(e) => setMinLatDraft(e.target.value)}
              />
              <input
                type="number"
                step="0.001"
                aria-label="Maximum latitude"
                value={maxLatDraft}
                onChange={(e) => setMaxLatDraft(e.target.value)}
              />
              <input
                type="number"
                step="0.001"
                aria-label="Minimum longitude"
                value={minLonDraft}
                onChange={(e) => setMinLonDraft(e.target.value)}
              />
              <input
                type="number"
                step="0.001"
                aria-label="Maximum longitude"
                value={maxLonDraft}
                onChange={(e) => setMaxLonDraft(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="save-clarified-place-btn"
                onClick={() => {
                  const minLat = Number(minLatDraft)
                  const maxLat = Number(maxLatDraft)
                  const minLon = Number(minLonDraft)
                  const maxLon = Number(maxLonDraft)
                  if (
                    placeNameDraft.trim() &&
                    Number.isFinite(minLat) &&
                    Number.isFinite(maxLat) &&
                    Number.isFinite(minLon) &&
                    Number.isFinite(maxLon) &&
                    minLat <= maxLat
                  ) {
                    void onSaveCustomPlaceAndSearch({
                      name: placeNameDraft.trim(),
                      minLat,
                      maxLat,
                      minLon,
                      maxLon
                    })
                  }
                }}
              >
                Save place &amp; search
              </button>
            </div>
          )}
        </div>
      )}

      {visualModelRequired && !interpretedFilters?.visualFallback && (
        <div
          className="search-clarification-card"
          role="status"
          data-testid="visual-model-required-notice"
        >
          <p className="search-clarification-message">
            Found <strong>{filteredCandidateCount}</strong> matching photo
            {filteredCandidateCount === 1 ? '' : 's'} by location/date metadata. Visual ranking for
            &ldquo;{interpretedFilters?.visualTerms}&rdquo; needs the offline visual search model.
          </p>
          <div className="search-clarification-options">
            {onEnablePhotoSearch && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => void onEnablePhotoSearch()}
              >
                Turn on visual search
              </button>
            )}
            {onBypassVisualModel && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="bypass-visual-model-btn"
                onClick={onBypassVisualModel}
              >
                Show {filteredCandidateCount} matches without visual ranking
              </button>
            )}
          </div>
        </div>
      )}

      {!isModelReady && !isModelDownloading && !hasSetupFailure && (
        <div
          className="search-onboarding-card"
          role="region"
          aria-label="Turn on photo search"
          data-testid="turn-on-photo-search-panel"
        >
          <div className="search-onboarding-header">
            <Sparkles size={16} aria-hidden="true" />
            <strong>Turn on photo search</strong>
          </div>
          <p className="search-onboarding-copy">
            Find photos by describing what&apos;s in them, such as &ldquo;sunset over ocean&rdquo;.
            Place, date, event, and camera searches already work above, even without internet.
            Turning on photo search starts a one-time download of about 149 MB so everything works
            privately on this computer.
          </p>
          {onEnablePhotoSearch && (
            <div className="search-onboarding-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="turn-on-photo-search-btn"
                onClick={() => void onEnablePhotoSearch()}
              >
                Download &amp; turn on (about 149 MB)
              </button>
            </div>
          )}
        </div>
      )}

      {isModelDownloading && (
        <div
          className="search-onboarding-progress"
          role="status"
          data-testid="photo-search-download-progress"
        >
          <div className="search-onboarding-progress-header">
            <div className="search-onboarding-status-stack">
              <strong>Turning on photo search</strong>
              <span>
                Downloading search support…{' '}
                {modelDownloadProgress && modelDownloadProgress.requiredBytes > 0
                  ? `${formatMiB(modelDownloadProgress.downloadedBytes)} / ${formatMiB(modelDownloadProgress.requiredBytes)} (${downloadPct}%)`
                  : 'Starting download…'}
              </span>
              <span className="search-onboarding-subtext">
                Your photos remain browsable while this finishes.
              </span>
            </div>
            {onCancelEnablePhotoSearch && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="cancel-enable-photo-search-btn"
                onClick={() => void onCancelEnablePhotoSearch()}
              >
                Cancel
              </button>
            )}
          </div>
          <progress
            className="search-onboarding-meter"
            max={100}
            value={downloadPct}
            aria-label="Photo search download progress"
          />
        </div>
      )}

      {hasSetupFailure && (
        <div
          className="search-onboarding-card search-onboarding-error"
          role="alert"
          data-testid="photo-search-setup-error"
        >
          <div className="search-onboarding-header">
            <AlertCircle size={16} className="notice-icon" aria-hidden="true" />
            <strong>Photo search couldn&apos;t finish setting up</strong>
          </div>
          <p className="search-onboarding-copy">
            {isModelCorrupt
              ? classifyFeatureError('corrupt model integrity mismatch').userMessage
              : classifyFeatureError(setupError).userMessage}{' '}
            You can still browse your photos and search by filename, date, place, or camera.
          </p>
          {setupError && (
            <details className="search-error-details">
              <summary>Details</summary>
              <span>{sanitizeDiagnosticDetail(setupError)}</span>
            </details>
          )}
          {onEnablePhotoSearch && (
            <div className="search-onboarding-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                data-testid="retry-photo-search-btn"
                onClick={() => void onEnablePhotoSearch()}
              >
                Try again
              </button>
            </div>
          )}
        </div>
      )}

      {isModelReady &&
        isIndexingActive &&
        indexingProgress &&
        (() => {
          const hasCatalogCounts =
            indexingProgress.totalCatalogPhotos > 0 &&
            indexingProgress.totalCatalogPhotos > indexingProgress.totalPhotos
          const readyCount = hasCatalogCounts
            ? Math.min(
                indexingProgress.totalCatalogPhotos,
                Math.max(0, indexingProgress.currentIndexedPhotos)
              )
            : indexingProgress.processedPhotos
          const displayTotal = hasCatalogCounts
            ? indexingProgress.totalCatalogPhotos
            : indexingProgress.totalPhotos
          const remainingCount = Math.max(0, displayTotal - readyCount)
          const progressPct =
            displayTotal > 0
              ? Math.min(100, Math.round((readyCount / displayTotal) * 100))
              : indexingPct
          const statusText = hasCatalogCounts
            ? `${indexingProgress.status === 'paused' ? 'Photo search preparation paused · ' : 'Preparing your photos for search… '}${readyCount.toLocaleString()} of ${displayTotal.toLocaleString()} photos ready to search · ${remainingCount.toLocaleString()} remaining`
            : `${indexingProgress.status === 'paused' ? 'Photo search preparation paused' : 'Preparing your photos for search…'} ${indexingProgress.processedPhotos} of ${indexingProgress.totalPhotos} (${indexingPct}%)`

          return (
            <div
              className="search-onboarding-progress"
              role="status"
              data-testid="photo-search-indexing-progress"
            >
              <div className="search-onboarding-progress-header">
                <div className="search-onboarding-status-stack">
                  <span>{statusText}</span>
                  <span className="search-onboarding-subtext">
                    You can keep browsing and searching while this finishes.
                  </span>
                </div>
              </div>
              <progress
                className="search-onboarding-meter"
                max={100}
                value={progressPct}
                aria-label="Photo search preparation progress"
              />
            </div>
          )
        })()}

      {isIndexingFailed && (
        <div
          className="search-onboarding-card search-onboarding-error"
          role="alert"
          data-testid="photo-search-indexing-error"
        >
          <div className="search-onboarding-header">
            <AlertCircle size={16} className="notice-icon" aria-hidden="true" />
            <strong>Couldn&apos;t finish preparing all photos for search</strong>
          </div>
          {setupError && (
            <details className="search-error-details">
              <summary>Details</summary>
              <span>{sanitizeDiagnosticDetail(setupError)}</span>
            </details>
          )}
          {(onRetryIndexing ?? onEnablePhotoSearch) && (
            <div className="search-onboarding-actions">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                data-testid="retry-photo-indexing-btn"
                onClick={() => void (onRetryIndexing ?? onEnablePhotoSearch)?.()}
              >
                Try again
              </button>
            </div>
          )}
        </div>
      )}

      {isModelReady && !isIndexingActive && !isIndexingFailed && searchReadyAnnouncement && (
        <div className="search-ready-banner" role="status" data-testid="photo-search-ready-notice">
          <div className="search-ready-banner-text">
            <CheckCircle2 size={14} aria-hidden="true" />
            <span>
              {searchReadyAnnouncement.totalCount > 0
                ? `Photo search is ready (${searchReadyAnnouncement.indexedCount} of ${searchReadyAnnouncement.totalCount} photos ready to search).`
                : 'Photo search is ready. Add photos to search them.'}
            </span>
          </div>
          {onDismissSearchReady && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onDismissSearchReady}
              aria-label="Dismiss search ready notice"
            >
              Dismiss
            </button>
          )}
        </div>
      )}

      {searchResult && (isModelReady || searchMode === 'metadata_only') && (
        <div className="photos-search-feedback">
          <div className="search-meta-row">
            <span className="search-match-badge" data-testid="search-match-badge">
              {searchMode === 'metadata_only'
                ? `${searchResult.totalMatched} detail match${searchResult.totalMatched === 1 ? '' : 'es'}`
                : `${searchResult.totalMatched} photo match${searchResult.totalMatched === 1 ? '' : 'es'}`}
            </span>
            <span className="search-latency-badge">
              · {formatCompactSearchTime(searchResult.queryLatencyMs)}
            </span>
            {searchMode !== 'metadata_only' && searchResult.unindexedCount > 0 && (
              <span className="search-coverage-warning" data-testid="search-partial-results-notice">
                • Searched {searchResult.eligibleCount.toLocaleString()} photos —{' '}
                {searchResult.unindexedCount.toLocaleString()} more not ready yet
              </span>
            )}
            {searchMode !== 'metadata_only' && searchResult.staleCount > 0 && (
              <span className="search-coverage-warning">
                • {searchResult.staleCount} out of date
              </span>
            )}
            {searchMode !== 'metadata_only' && (searchResult.corruptCount ?? 0) > 0 && (
              <span className="search-coverage-warning" data-testid="search-corrupt-warning">
                • {searchResult.corruptCount} unreadable (re-check recommended)
              </span>
            )}
            {searchResult.truncated && (
              <span className="search-truncation-notice">
                • Search shortened to fit the first part
              </span>
            )}
          </div>
          <div className="search-disclaimer" role="note">
            <Info size={12} className="disclaimer-icon" aria-hidden="true" />
            <span>
              {searchMode === 'metadata_only'
                ? 'Matched offline from recorded camera details, dates, locations, and your saved notes.'
                : 'Matches are visual suggestions based on what appears in each photo, not verified labels.'}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
