// A worker that writes to its console before replying; the host discards the output.
import { parentPort } from 'node:worker_threads'

process.stdout.write('noise on stdout\n')
process.stderr.write('noise on stderr\n')
parentPort.postMessage({ markdown: 'quiet reply' })
