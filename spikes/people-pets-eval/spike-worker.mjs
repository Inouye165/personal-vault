/**
 * Personal Vault — Stage 1 People & Pets Feasibility Spike: Worker Thread
 *
 * Executes Sharp decoding + ONNX Runtime inference (YuNet, SFace, RT-DETR, DINOv2)
 * strictly off the parent event loop inside a Node worker_thread.
 */

import { parentPort } from 'node:worker_threads'
import { createRequire } from 'node:module'
import sharp from 'sharp'
import { HumanFacePipeline } from './human-pipeline.mjs'
import { PetRecognitionPipeline } from './pet-pipeline.mjs'

const require = createRequire(import.meta.url)
const ort = require('onnxruntime-node')

let humanPipeline = null
let petPipeline = null

function serializeObservations(observations) {
  return observations.map((obs) => ({
    ...obs,
    embedding: Array.from(obs.embedding)
  }))
}

parentPort.on('message', async (msg) => {
  const { id, action } = msg
  try {
    if (action === 'init_human') {
      if (humanPipeline) await humanPipeline.dispose()
      humanPipeline = new HumanFacePipeline({
        ort,
        sharp,
        yunetPath: msg.yunetPath,
        sfacePath: msg.sfacePath,
        executionProvider: msg.executionProvider ?? 'cpu'
      })
      const res = await humanPipeline.init()
      parentPort.postMessage({ id, status: 'ok', ...res })
      return
    }

    if (action === 'init_pet') {
      if (petPipeline) await petPipeline.dispose()
      petPipeline = new PetRecognitionPipeline({
        ort,
        sharp,
        rtdetrPath: msg.rtdetrPath,
        dinov2Path: msg.dinov2Path,
        executionProvider: msg.executionProvider ?? 'cpu'
      })
      const res = await petPipeline.init()
      parentPort.postMessage({ id, status: 'ok', ...res })
      return
    }

    if (action === 'process_human') {
      if (!humanPipeline) {
        parentPort.postMessage({ id, status: 'error', code: 'NOT_INITIALIZED' })
        return
      }
      const res = await humanPipeline.processImage(msg.imagePath, msg.options)
      parentPort.postMessage({
        id,
        status: 'ok',
        width: res.width,
        height: res.height,
        observations: serializeObservations(res.observations),
        timings: res.timings
      })
      return
    }

    if (action === 'process_pet') {
      if (!petPipeline) {
        parentPort.postMessage({ id, status: 'error', code: 'NOT_INITIALIZED' })
        return
      }
      const res = await petPipeline.processImage(msg.imagePath, msg.options)
      parentPort.postMessage({
        id,
        status: 'ok',
        width: res.width,
        height: res.height,
        observations: serializeObservations(res.observations),
        timings: res.timings
      })
      return
    }

    if (action === 'dispose') {
      if (humanPipeline) {
        await humanPipeline.dispose()
        humanPipeline = null
      }
      if (petPipeline) {
        await petPipeline.dispose()
        petPipeline = null
      }
      parentPort.postMessage({ id, status: 'ok' })
      return
    }

    parentPort.postMessage({ id, status: 'error', code: 'UNKNOWN_ACTION' })
  } catch (err) {
    parentPort.postMessage({
      id,
      status: 'error',
      code: 'DECODE_OR_INFERENCE_FAILED',
      message: err instanceof Error ? err.message : String(err)
    })
  }
})
