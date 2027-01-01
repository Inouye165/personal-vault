/**
 * Production release no-op stub for search-test-barrier.
 * Aliased in electron.vite.config.ts whenever PV_PRODUCTION_RELEASE === '1'
 * so normal production builds contain zero test-barrier filesystem or env-var logic.
 */
export async function applySearchTestBarrier(
  _modality: 'clip' | 'bge',
  _queryText: string,
  _isAborted?: () => boolean
): Promise<void> {
  void _modality
  void _queryText
  void _isAborted
  // Intentionally empty in production release builds.
}
