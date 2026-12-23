// A worker whose reply is followed by an uncaught error: the reply decides, whichever of the two reaches the host first.
import { parentPort } from 'node:worker_threads'

parentPort.postMessage({ markdown: 'replied first' })
throw new Error('after the reply')
