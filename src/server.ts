import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { createApp } from './app.ts'
import { openWallet } from './wallet.ts'

const path = process.env.DB_PATH ?? 'data/wallet.sqlite'
const port = Number(process.env.PORT ?? '3000')
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('PORT must be an integer between 1 and 65535')
}
mkdirSync(dirname(path), { recursive: true })
const wallet = openWallet(path)
const server = createApp(wallet).listen(port, '127.0.0.1', () => {
  console.log(`Wallet API listening at http://127.0.0.1:${port}`)
})

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => wallet.close()))
}
