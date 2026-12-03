import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const maxBalance = Number.MAX_SAFE_INTEGER

export class WalletError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

type Account = { id: string; balancePaise: number }

function positiveAmount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new WalletError(400, 'invalid_request', 'amountPaise must be a positive safe integer')
  }
  return value
}

export function openWallet(path: string) {
  const db = new DatabaseSync(path, { timeout: 500 })
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY NOT NULL,
      balance_paise INTEGER NOT NULL DEFAULT 0
        CHECK (balance_paise BETWEEN 0 AND ${maxBalance})
    ) STRICT;
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key TEXT PRIMARY KEY NOT NULL,
      fingerprint TEXT NOT NULL,
      response_json TEXT NOT NULL
    ) STRICT;
  `)

  const insertAccount = db.prepare('INSERT INTO accounts (id) VALUES (?)')
  const selectAccount = db.prepare('SELECT id, balance_paise AS balancePaise FROM accounts WHERE id = ?')
  const setBalance = db.prepare('UPDATE accounts SET balance_paise = ? WHERE id = ?')
  const selectReplay = db.prepare('SELECT fingerprint, response_json FROM idempotency_keys WHERE key = ?')
  const insertReplay = db.prepare('INSERT INTO idempotency_keys VALUES (?, ?, ?)')
  const healthQuery = db.prepare('SELECT 1 FROM accounts LIMIT 1')

  function getAccount(id: string): Account {
    const account = selectAccount.get(id) as Account | undefined
    if (!account) throw new WalletError(404, 'account_not_found', 'Account does not exist')
    return account
  }

  function withWrite<T>(key: string | undefined, request: unknown[], mutate: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const fingerprint = JSON.stringify(request)
      const replay = key === undefined ? undefined : selectReplay.get(key)
      if (replay && replay.fingerprint !== fingerprint) {
        throw new WalletError(409, 'idempotency_conflict', 'Key already used for a different request')
      }

      const result: T = replay ? JSON.parse(replay.response_json as string) : mutate()
      if (key !== undefined && !replay) {
        insertReplay.run(key, fingerprint, JSON.stringify(result))
      }
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  function credit(balance: number, amount: number) {
    if (balance > maxBalance - amount) {
      throw new WalletError(409, 'balance_limit', 'Credit would exceed the maximum balance')
    }
    return balance + amount
  }

  return {
    close: () => db.close(),
    checkHealth: () => { healthQuery.get() },
    createAccount(): Account {
      const id = randomUUID()
      insertAccount.run(id)
      return { id, balancePaise: 0 }
    },
    getAccount,
    deposit(id: string, amount: unknown, key?: string): Account {
      const amountPaise = positiveAmount(amount)
      return withWrite(key, ['deposit', id, amountPaise], () => {
        const balancePaise = credit(getAccount(id).balancePaise, amountPaise)
        setBalance.run(balancePaise, id)
        return { id, balancePaise }
      })
    },
    transfer(fromAccountId: string, toAccountId: string, amount: unknown, key?: string) {
      const amountPaise = positiveAmount(amount)
      if (fromAccountId === toAccountId) {
        throw new WalletError(400, 'invalid_request', 'Transfer accounts must be distinct')
      }
      return withWrite(key, ['transfer', fromAccountId, toAccountId, amountPaise], () => {
        const source = getAccount(fromAccountId)
        const destination = getAccount(toAccountId)
        if (source.balancePaise < amountPaise) {
          throw new WalletError(409, 'insufficient_funds', 'Source account has insufficient funds')
        }
        const fromBalancePaise = source.balancePaise - amountPaise
        const toBalancePaise = credit(destination.balancePaise, amountPaise)
        setBalance.run(fromBalancePaise, fromAccountId)
        setBalance.run(toBalancePaise, toAccountId)
        return { fromAccountId, toAccountId, amountPaise, fromBalancePaise, toBalancePaise }
      })
    }
  }
}

export type Wallet = ReturnType<typeof openWallet>
