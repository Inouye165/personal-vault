import type { NavigationTab } from '../../shared/validation/ipc-schemas'

export interface ViewDefinition {
  readonly id: NavigationTab
  readonly label: string
}

export const PRIMARY_VIEWS: readonly ViewDefinition[] = [
  { id: 'home', label: 'Home' },
  { id: 'photos', label: 'Photos' },
  { id: 'people', label: 'People & Pets' },
  { id: 'documents', label: 'Documents' }
]

export const SECONDARY_VIEWS: readonly ViewDefinition[] = [
  { id: 'favorites', label: 'Favorites' },
  { id: 'collections', label: 'Albums' }
]

export const BOTTOM_VIEWS: readonly ViewDefinition[] = [{ id: 'settings', label: 'Settings' }]

export const ALL_VIEWS: readonly ViewDefinition[] = [
  ...PRIMARY_VIEWS,
  ...SECONDARY_VIEWS,
  ...BOTTOM_VIEWS,
  { id: 'all', label: 'All Files' },
  { id: 'backup', label: 'Backup & Restore' }
]

/** Backward-compatible alias for primary + secondary navigation views. */
export const VIEWS: readonly ViewDefinition[] = [...PRIMARY_VIEWS, ...SECONDARY_VIEWS]

export function viewLabel(id: NavigationTab): string {
  return ALL_VIEWS.find((view) => view.id === id)?.label ?? id
}
