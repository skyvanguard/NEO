// Loads the real worker entry for its side effect (it removes the network globals and answers the
// task it was given), then reports which of those globals are still defined. The host takes the
// first message, and this one is posted synchronously, before the entry's own asynchronous reply.
import { parentPort } from 'node:worker_threads'
import '../../../src/worker.ts'

const names = ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']
parentPort.postMessage({ markdown: names.map(name => `${name}:${typeof globalThis[name]}`).join(' ') })
