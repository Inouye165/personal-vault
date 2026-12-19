import { useCallback, useEffect, useState } from 'react'

export const SHOW_RECOGNIZED_NAMES_KEY = 'pv.photos.showRecognizedNames'
export const SHOW_FACE_BOXES_KEY = 'pv.viewer.showFaceBoxes'
const PREFS_CHANGE_EVENT = 'pv:people-display-prefs-changed'

function readBooleanPref(key: string, defaultValue: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === 'true') return true
    if (raw === 'false') return false
    return defaultValue
  } catch {
    return defaultValue
  }
}

function writeBooleanPref(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? 'true' : 'false')
    window.dispatchEvent(new CustomEvent(PREFS_CHANGE_EVENT, { detail: { key, value } }))
  } catch {
    // Ignore storage errors (e.g. restricted environments)
  }
}

export interface PeopleDisplayPreferences {
  readonly showRecognizedNames: boolean
  readonly setShowRecognizedNames: (next: boolean) => void
  readonly toggleShowRecognizedNames: () => void
  readonly showFaceBoxes: boolean
  readonly setShowFaceBoxes: (next: boolean) => void
  readonly toggleShowFaceBoxes: () => void
}

export function usePeopleDisplayPreferences(): PeopleDisplayPreferences {
  const [showRecognizedNames, setNamesState] = useState<boolean>(() =>
    readBooleanPref(SHOW_RECOGNIZED_NAMES_KEY, true)
  )
  const [showFaceBoxes, setBoxesState] = useState<boolean>(() =>
    readBooleanPref(SHOW_FACE_BOXES_KEY, false)
  )

  useEffect(() => {
    const onCustom = (evt: Event): void => {
      const detail = (evt as CustomEvent<{ key?: string; value?: boolean }>).detail
      if (!detail || typeof detail.value !== 'boolean') return
      if (detail.key === SHOW_RECOGNIZED_NAMES_KEY) {
        setNamesState(detail.value)
      } else if (detail.key === SHOW_FACE_BOXES_KEY) {
        setBoxesState(detail.value)
      }
    }
    const onStorage = (evt: StorageEvent): void => {
      if (evt.key === SHOW_RECOGNIZED_NAMES_KEY) {
        setNamesState(evt.newValue === 'false' ? false : true)
      } else if (evt.key === SHOW_FACE_BOXES_KEY) {
        setBoxesState(evt.newValue === 'true')
      }
    }
    window.addEventListener(PREFS_CHANGE_EVENT, onCustom)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(PREFS_CHANGE_EVENT, onCustom)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  const setShowRecognizedNames = useCallback((next: boolean) => {
    setNamesState(next)
    writeBooleanPref(SHOW_RECOGNIZED_NAMES_KEY, next)
  }, [])

  const toggleShowRecognizedNames = useCallback(() => {
    setNamesState((prev) => {
      const next = !prev
      writeBooleanPref(SHOW_RECOGNIZED_NAMES_KEY, next)
      return next
    })
  }, [])

  const setShowFaceBoxes = useCallback((next: boolean) => {
    setBoxesState(next)
    writeBooleanPref(SHOW_FACE_BOXES_KEY, next)
  }, [])

  const toggleShowFaceBoxes = useCallback(() => {
    setBoxesState((prev) => {
      const next = !prev
      writeBooleanPref(SHOW_FACE_BOXES_KEY, next)
      return next
    })
  }, [])

  return {
    showRecognizedNames,
    setShowRecognizedNames,
    toggleShowRecognizedNames,
    showFaceBoxes,
    setShowFaceBoxes,
    toggleShowFaceBoxes
  }
}
