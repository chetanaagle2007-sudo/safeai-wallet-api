import { parentPort, workerData } from 'node:worker_threads'
import { openWallet, WalletError } from '../src/wallet.ts'

if (!parentPort) throw new Error('Expected a worker thread')
const port = parentPort
const { path, from, to } = workerData
const wallet = openWallet(path)

export type Command =
  | { operation: 'transfer'; amount: number; key?: string; barrier?: SharedArrayBuffer }
  | { operation: 'deposit'; amount: number; key: string; barrier: SharedArrayBuffer }

port.on('message', (command: Command) => {
  if (command.barrier) {
    const gate = new Int32Array(command.barrier)
    port.postMessage('waiting')
    if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw new Error('Worker barrier timed out')
  }
  try {
    const body = command.operation === 'transfer'
      ? wallet.transfer(from, to, command.amount, command.key)
      : wallet.deposit(from, command.amount, command.key)
    port.postMessage({ status: 200, body })
  } catch (error) {
    if (error instanceof WalletError) {
      port.postMessage({ status: error.status, code: error.code })
    } else if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
      port.postMessage(['sqlite', error.errcode & 0xff])
    } else {
      throw error
    }
  }
})

port.postMessage('ready')
