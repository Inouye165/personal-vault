import { useEffect, useRef, useState, type ReactElement } from 'react'
import type { ScanJobProgress } from '../../../../shared/validation/ipc-schemas'
import type { FeatureReadinessState } from '../../hooks/useFeatureReadiness'
import { ChooseFeaturesStep, type FeatureSelection } from './ChooseFeaturesStep'
import { ChooseFoldersStep } from './ChooseFoldersStep'
import { PreparingLibraryStep, type LibraryMediaCounts } from './PreparingLibraryStep'
import { SetupCompleteStep } from './SetupCompleteStep'
import { WelcomeStep } from './WelcomeStep'

export type OnboardingStep = 'welcome' | 'folders' | 'features' | 'preparing' | 'complete'

const STEP_ORDER: readonly OnboardingStep[] = [
  'welcome',
  'folders',
  'features',
  'preparing',
  'complete'
]

type OnboardingSummaryApiShape = {
  readonly getOnboardingSummary?: () => Promise<{
    readonly photos?: number
    readonly videos?: number
    readonly documents?: number
    readonly photoCount?: number
    readonly videoCount?: number
    readonly documentCount?: number
  }>
}

export interface OnboardingFlowProps {
  readonly isTestMode: boolean
  readonly sampleFolderPath: string | null
  readonly selectedRoots: readonly string[]
  readonly scanJob: ScanJobProgress | null
  readonly scanActionError: string | null
  readonly featureReadiness: FeatureReadinessState
  readonly onSelectRoots: () => Promise<boolean>
  readonly onAddExplicitRoot: (rootPath: string) => void
  readonly onRemoveRoot: (rootPath: string) => void
  readonly onStartScan: (selection: FeatureSelection) => Promise<boolean>
  readonly onPauseScan: () => void
  readonly onResumeScan: () => void
  readonly onCancelScan: () => void
  readonly onRestoreBackup: () => void
  readonly onExploreFirst: () => void
  readonly onCompleteOnboarding: () => void
  readonly onRetryScan?: () => void
  readonly onChooseAnotherFolder?: () => void
  readonly initialStep?: OnboardingStep
  readonly completionCounts?: LibraryMediaCounts
}

export function OnboardingFlow({
  isTestMode,
  sampleFolderPath,
  selectedRoots,
  scanJob,
  scanActionError,
  featureReadiness,
  onSelectRoots,
  onAddExplicitRoot,
  onRemoveRoot,
  onStartScan,
  onPauseScan,
  onResumeScan,
  onCancelScan,
  onRestoreBackup,
  onExploreFirst,
  onCompleteOnboarding,
  onRetryScan,
  onChooseAnotherFolder,
  initialStep = 'welcome',
  completionCounts
}: OnboardingFlowProps): ReactElement {
  const [step, setStep] = useState<OnboardingStep>(initialStep)
  const [selection, setSelection] = useState<FeatureSelection>({
    photoSearch: true,
    peoplePets: true,
    documentSearch: true,
    scannedOcr: false
  })
  const [liveCounts, setLiveCounts] = useState<LibraryMediaCounts>(
    completionCounts ?? { photos: 0, videos: 0, documents: 0 }
  )
  const [hasStartedBrowsing, setHasStartedBrowsing] = useState(false)
  const summaryPollInFlightRef = useRef(false)
  const didAutoResumeRef = useRef(false)
  const scanStatus = scanJob?.status ?? null
  const scanDiscoveredCount = scanJob?.discoveredCount ?? 0

  useEffect(() => {
    if (initialStep === 'preparing' && step === 'welcome' && !didAutoResumeRef.current) {
      didAutoResumeRef.current = true
      setStep('preparing')
    }
  }, [initialStep, step])

  // Refresh accurate photo/video/document counts with single non-overlapping poll.
  useEffect(() => {
    if (completionCounts) return
    if (step !== 'preparing' && step !== 'complete') return
    const api = window.api
    if (!api) return
    let cancelled = false

    const poll = async () => {
      if (summaryPollInFlightRef.current) return
      summaryPollInFlightRef.current = true
      try {
        const getSummary = (api as unknown as OnboardingSummaryApiShape).getOnboardingSummary
        if (typeof getSummary === 'function') {
          const summary = await getSummary()
          if (cancelled) return
          setLiveCounts({
            photos: summary?.photos ?? summary?.photoCount ?? 0,
            videos: summary?.videos ?? summary?.videoCount ?? 0,
            documents: summary?.documents ?? summary?.documentCount ?? 0
          })
          return
        }

        const [photosRes, videosRes, docsRes] = await Promise.all([
          api.getPhotosPage?.({ offset: 0, limit: 1, mediaKindFilter: 'photo' }).catch(() => null),
          api.getPhotosPage?.({ offset: 0, limit: 1, mediaKindFilter: 'video' }).catch(() => null),
          api.getDocumentsPage?.({ offset: 0, limit: 1 }).catch(() => null)
        ])
        if (cancelled) return
        setLiveCounts({
          photos: photosRes?.totalCount ?? 0,
          videos: videosRes?.totalCount ?? 0,
          documents: docsRes?.totalCount ?? 0
        })
      } catch {
        // Ignore poll error
      } finally {
        summaryPollInFlightRef.current = false
      }
    }

    void poll()
    const shouldInterval = step === 'preparing' && (!scanStatus || scanStatus === 'running')
    const timer = shouldInterval ? setInterval(() => void poll(), 800) : null
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [completionCounts, step, scanDiscoveredCount, scanStatus])

  // Advance to Step 5 automatically when scan finishes (unless user already clicked Start browsing)
  useEffect(() => {
    if (step === 'preparing' && !hasStartedBrowsing && scanJob?.status === 'completed') {
      const id = setTimeout(() => {
        setStep('complete')
      }, 350)
      return () => clearTimeout(id)
    }
    return undefined
  }, [hasStartedBrowsing, scanJob?.status, step])

  const beginScanAndFeatures = async (chosen: FeatureSelection) => {
    featureReadiness.updateFeaturePreferences({
      photoSearchEnabled: chosen.photoSearch,
      peoplePetsEnabled: chosen.peoplePets,
      documentSearchEnabled: chosen.documentSearch,
      scannedOcrEnabled: chosen.scannedOcr
    })
    setStep('preparing')
    const started = await onStartScan(chosen)
    if (!started) {
      setStep('folders')
    }
  }

  const handleRetryScan = () => {
    if (onRetryScan) {
      onRetryScan()
      return
    }
    if (selectedRoots.length > 0) {
      void beginScanAndFeatures(selection)
    } else {
      setStep('folders')
    }
  }

  const handleChooseAnotherFolder = () => {
    if (onChooseAnotherFolder) {
      onChooseAnotherFolder()
    }
    setStep('folders')
  }

  const currentIdx = STEP_ORDER.indexOf(step)
  const displayCounts = completionCounts ?? liveCounts

  return (
    <section
      className="onboarding-shell"
      data-testid="onboarding-flow"
      aria-label="Personal Vault setup"
    >
      {step !== 'welcome' && (
        <div className="onboarding-stepper" aria-label={`Step ${currentIdx + 1} of 5`}>
          <ol className="onboarding-stepper-list">
            {[
              { id: 'folders', label: 'Folders' },
              { id: 'features', label: 'Features' },
              { id: 'preparing', label: 'Preparing' },
              { id: 'complete', label: 'Ready' }
            ].map((item, idx) => {
              const stepIdx = idx + 1
              const active = currentIdx === stepIdx
              const done = currentIdx > stepIdx
              return (
                <li
                  key={item.id}
                  className={`onboarding-stepper-item${active ? ' is-active' : ''}${done ? ' is-done' : ''}`}
                  aria-current={active ? 'step' : undefined}
                >
                  <span className="onboarding-stepper-dot" aria-hidden="true">
                    {idx + 1}
                  </span>
                  <span>{item.label}</span>
                </li>
              )
            })}
          </ol>
        </div>
      )}

      {step === 'welcome' && (
        <WelcomeStep
          onGetStarted={() => setStep('folders')}
          onRestoreBackup={onRestoreBackup}
          onExploreFirst={onExploreFirst}
        />
      )}

      {step === 'folders' && (
        <ChooseFoldersStep
          isTestMode={isTestMode}
          sampleFolderPath={sampleFolderPath}
          selectedRoots={selectedRoots}
          actionError={scanActionError}
          onSelectRoots={onSelectRoots}
          onAddExplicitRoot={onAddExplicitRoot}
          onRemoveRoot={onRemoveRoot}
          onBack={() => setStep('welcome')}
          onContinue={() => setStep('features')}
        />
      )}

      {step === 'features' && (
        <ChooseFeaturesStep
          selection={selection}
          featureReadiness={featureReadiness}
          onChange={setSelection}
          onBack={() => setStep('folders')}
          onContinue={() => void beginScanAndFeatures(selection)}
          onSkip={() => {
            const none: FeatureSelection = {
              photoSearch: false,
              peoplePets: false,
              documentSearch: false,
              scannedOcr: false
            }
            setSelection(none)
            void beginScanAndFeatures(none)
          }}
        />
      )}

      {step === 'preparing' && (
        <PreparingLibraryStep
          scanJob={scanJob}
          scanActionError={scanActionError}
          counts={displayCounts}
          featureReadiness={featureReadiness}
          requestedFeatures={selection}
          onPauseScan={onPauseScan}
          onResumeScan={onResumeScan}
          onCancelScan={onCancelScan}
          onStartBrowsing={() => {
            setHasStartedBrowsing(true)
            onCompleteOnboarding()
          }}
          onRetryScan={handleRetryScan}
          onChooseAnotherFolder={handleChooseAnotherFolder}
        />
      )}

      {step === 'complete' && (
        <SetupCompleteStep
          counts={displayCounts}
          featureReadiness={featureReadiness}
          scanJob={scanJob}
          onExplore={onCompleteOnboarding}
          onRetryFailed={() => void featureReadiness.retryAllFailed()}
          onChooseAnotherFolder={handleChooseAnotherFolder}
        />
      )}
    </section>
  )
}
