import { useEffect, useState, type ReactElement } from 'react'
import { Sparkles, X } from 'lucide-react'
import type { HomeMemoryCardDto } from '../../../../shared/validation/home-ipc-schemas'

export interface HomeMemoriesSectionProps {
  readonly memories: readonly HomeMemoryCardDto[]
  readonly showMemories: boolean
  readonly onOpenMemory: (memory: HomeMemoryCardDto) => void
  readonly onDismissMemory: (memoryKey: string) => void
}

function MemoryPreviewThumb({ photoId }: { readonly photoId: number }): ReactElement {
  const [src, setSrc] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (typeof window.api?.getThumbnail !== 'function') return
    void window.api
      .getThumbnail({ locationId: photoId, priority: 'normal' })
      .then((res) => {
        if (!cancelled && res.status === 'ready' && res.dataUrl) {
          setSrc(res.dataUrl)
        }
      })
      .catch(() => {
        if (!cancelled) setSrc(null)
      })
    return () => {
      cancelled = true
    }
  }, [photoId])

  if (src) {
    return <img src={src} alt="" className="people-thumb-img" loading="lazy" draggable={false} />
  }
  return <div className="people-thumb-fallback" aria-hidden="true" />
}

export function HomeMemoriesSection({
  memories,
  showMemories,
  onOpenMemory,
  onDismissMemory
}: HomeMemoriesSectionProps): ReactElement | null {
  if (!showMemories || memories.length === 0) return null

  return (
    <section
      className="home-section"
      aria-labelledby="home-memories-heading"
      data-testid="home-memories-section"
    >
      <div className="home-section-header">
        <div className="home-section-title-group">
          <h2 className="home-section-heading" id="home-memories-heading">
            <Sparkles size={16} aria-hidden="true" />
            <span>Memories</span>
          </h2>
        </div>
      </div>

      <div className="home-memories-strip">
        {memories.map((memory) => {
          const leadId = memory.previewPhotoIds[0] ?? null
          return (
            <article
              key={memory.key}
              className="home-memory-card"
              data-testid={`home-memory-card-${memory.key}`}
            >
              <button
                type="button"
                className="home-memory-open-btn"
                data-testid={`home-memory-open-${memory.key}`}
                onClick={() => onOpenMemory(memory)}
              >
                <div className="home-memory-cover">
                  {leadId !== null ? (
                    <MemoryPreviewThumb photoId={leadId} />
                  ) : (
                    <div className="home-memory-cover-fallback" aria-hidden="true">
                      <Sparkles size={20} />
                    </div>
                  )}
                </div>
                <div className="home-memory-meta">
                  <strong className="home-memory-title">{memory.title}</strong>
                  <span className="home-memory-subtitle">{memory.subtitle}</span>
                  <span className="home-memory-count">
                    {memory.photoCount} {memory.photoCount === 1 ? 'photo' : 'photos'}
                  </span>
                </div>
              </button>
              <button
                type="button"
                className="home-memory-dismiss-btn"
                data-testid={`home-memory-dismiss-${memory.key}`}
                aria-label={`Hide memory ${memory.title}`}
                onClick={() => onDismissMemory(memory.key)}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </article>
          )
        })}
      </div>
    </section>
  )
}
