import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import type { Plugin } from 'vite'

/**
 * Development server only: Vite and React Fast Refresh inject an inline preamble script.
 * Rather than weakening script-src with 'unsafe-inline', allow exactly those inline scripts by hash.
 * Production builds contain no inline scripts and keep the strict policy unchanged.
 */
function devInlineScriptHashes(): Plugin {
  return {
    name: 'personal-vault:dev-csp-inline-script-hashes',
    apply: 'serve',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const hashes = [
          ...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)
        ].map(
          (match) =>
            `'sha256-${createHash('sha256')
              .update(match[1] ?? '')
              .digest('base64')}'`
        )
        return hashes.length > 0
          ? html.replace("script-src 'self'", `script-src 'self' ${hashes.join(' ')}`)
          : html
      }
    }
  }
}

export default defineConfig({
  main: {
    define: {
      __PV_BUILD_IS_TEST__: JSON.stringify(process.env.PV_BUILD_TEST_MODE === '1'),
      // Publisher-configured Google Desktop OAuth app identifiers (non-confidential
      // installed-app identifiers paired with PKCE S256 + loopback + drive.file + safeStorage).
      // Never embedded in TEST MODE builds and never committed to source control.
      __PV_BUILD_GOOGLE_CLIENT_ID__: JSON.stringify(
        process.env.PV_BUILD_TEST_MODE === '1' ? '' : (process.env.PV_GOOGLE_CLIENT_ID ?? '').trim()
      ),
      __PV_BUILD_GOOGLE_CLIENT_SECRET__: JSON.stringify(
        process.env.PV_BUILD_TEST_MODE === '1'
          ? ''
          : (process.env.PV_GOOGLE_CLIENT_SECRET ?? '').trim()
      )
    },
    plugins: [externalizeDepsPlugin({ exclude: ['exifreader'] })],
    resolve: {
      alias: [
        ...(process.env.PV_PRODUCTION_RELEASE === '1'
          ? [
              {
                find: /^.*(?:^|[\\/])search-test-barrier(?:\.ts)?$/,
                replacement: resolve('src/main/services/search-test-barrier.prod.ts')
              }
            ]
          : []),
        { find: '@shared', replacement: resolve('src/shared') }
      ]
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          catalog: resolve('src/main/services/catalog/index.ts'),
          jobs: resolve('src/main/services/jobs/index.ts'),
          thumbnails: resolve('src/main/services/thumbnails/index.ts'),
          thumbnail_worker: resolve('src/main/services/thumbnails/worker.ts'),
          search_worker: resolve('src/main/services/semantic/search-worker.ts'),
          documents: resolve('src/main/services/documents/index.ts'),
          document_worker: resolve('src/main/services/documents/worker.ts'),
          document_tile_worker: resolve('src/main/services/documents/gallery-preview-worker.ts'),
          document_snapshot_worker: resolve('src/main/services/documents/snapshot-worker.ts'),
          document_ocr: resolve('src/main/services/documents/ocr/index.ts'),
          document_ocr_worker: resolve('src/main/services/documents/ocr/worker.ts'),
          document_semantic: resolve('src/main/services/documents/semantic/index.ts'),
          document_semantic_worker: resolve('src/main/services/documents/semantic/embed-worker.ts'),
          doc_search_worker: resolve('src/main/services/documents/semantic/search-worker.ts'),
          document_classify: resolve('src/main/services/documents/classification/index.ts'),
          document_classify_coordinator: resolve(
            'src/main/services/documents/classification/coordinator.ts'
          ),
          document_classify_worker: resolve('src/main/services/documents/classification/worker.ts'),
          backup_snapshot_worker: resolve('src/main/services/backup/snapshot-worker.ts'),
          backup_restore_rebind_worker: resolve(
            'src/main/services/backup/restore-rebind-worker.ts'
          ),
          people_recognition_worker: resolve('src/main/services/people/recognition-worker.ts'),
          onnx_media_worker: resolve('src/main/services/onnx/media-inference-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['zod'] })],
    resolve: {
      alias: {
        '@shared': resolve('src/shared')
      }
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve('src/renderer'),
    resolve: {
      alias: {
        '@shared': resolve('src/shared'),
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), devInlineScriptHashes()]
  }
})
