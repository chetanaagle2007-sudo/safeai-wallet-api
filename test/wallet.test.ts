import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'
import { createApp } from '../src/app.ts'
import { openWallet } from '../src/wallet.ts'
import type { Command } from './transfer-worker.ts'

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-test-'))
  const path = join(dir, 'wallet.sqlite')
  const wallet = openWallet(path)
  const server = createApp(wallet).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
    wallet.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  const baseUrl = `http://127.0.0.1:${address.port}`

  async function request(route: string, data?: unknown, key?: string, rawBody?: string) {
    const headers = new Headers()
    if (key !== undefined) headers.set('Idempotency-Key', key)
    const body = rawBody ?? JSON.stringify(data)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    const response = await fetch(baseUrl + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers,
      body
    })
    return { status: response.status, body: await response.json() }
  }

  async function account(): Promise<string> {
    const response = await request('/accounts', {})
    assert.equal(response.status, 201)
    assert.equal(response.body.balancePaise, 0)
    assert.match(response.body.id, /^[a-f0-9-]{36}$/)
    return response.body.id
  }

  async function balance(id: string) {
    const response = await request(`/accounts/${id}`)
    assert.equal(response.status, 200)
    assert.equal(response.body.id, id)
    return response.body.balancePaise
  }

  return {
    path, baseUrl, request, account, balance,
    deposit: (id: string, amountPaise: unknown, key?: string) =>
      request(`/accounts/${id}/deposits`, { amountPaise }, key),
    transfer: (fromAccountId: string, toAccountId: string, amountPaise: unknown, key?: string) =>
      request('/transfers', { fromAccountId, toAccountId, amountPaise }, key)
  }
}

function expectError(response: { status: number; body: { error: { code: string } } },
  status: number, code: string) {
  assert.equal(response.status, status)
  assert.equal(response.body.error.code, code)
}

test('serves the assessment landing page as HTML', async t => {
  const api = await fixture(t)
  const response = await fetch(api.baseUrl)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/)
  const html = await response.text()
  for (const content of [
    'SafeAI Wallet API',
    'Backend Engineer Take-Home Assignment',
    'It is not an official SafeAI product.',
    'No real money is involved.',
    'https://github.com/chetanaagle2007-sudo/safeai-wallet-api',
    'POST /transfers',
    'Example requests'
  ]) {
    assert.ok(html.includes(content), `Landing page should include ${content}`)
  }
})

test('reports health when SQLite is readable', async t => {
  const api = await fixture(t)
  const response = await fetch(api.baseUrl + '/health')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { status: 'ok' })
})

test('reports unavailable while SQLite cannot be read', async t => {
  const api = await fixture(t)
  const lock = new DatabaseSync(api.path)
  try {
    lock.exec('BEGIN EXCLUSIVE')
    assert.deepEqual(await api.request('/health'), { status: 503, body: { status: 'unavailable' } })
  } finally {
    lock.close()
  }
  assert.deepEqual(await api.request('/health'), { status: 200, body: { status: 'ok' } })
})

test('creates an account with a readable zero balance', async t => {
  const api = await fixture(t)
  assert.equal(await api.balance(await api.account()), 0)
  const empty = await fetch(api.baseUrl + '/accounts', { method: 'POST' })
  assert.equal(empty.status, 201)
  const account = await empty.json()
  assert.equal(await api.balance(account.id), 0)
})

test('deposits integer paise', async t => {
  const api = await fixture(t)
  const id = await api.account()
  assert.deepEqual(await api.deposit(id, 125), { status: 200, body: { id, balancePaise: 125 } })
  assert.equal(await api.balance(id), 125)
})

test('transfers funds and updates both balances', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 100)
  assert.deepEqual(await api.transfer(from, to, 40), {
    status: 200,
    body: {
      fromAccountId: from, toAccountId: to, amountPaise: 40,
      fromBalancePaise: 60, toBalancePaise: 40
    }
  })
  assert.equal(await api.balance(from), 60)
  assert.equal(await api.balance(to), 40)
})

test('refuses insufficient funds and preserves both balances', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 10)
  await api.deposit(to, 3)
  expectError(await api.transfer(from, to, 11), 409, 'insufficient_funds')
  assert.equal(await api.balance(from), 10)
  assert.equal(await api.balance(to), 3)
})

test('rejects missing accounts for reads, deposits and either side of a transfer', async t => {
  const api = await fixture(t)
  const id = await api.account()
  const missing = randomUUID()
  await api.deposit(id, 10)
  expectError(await api.request(`/accounts/${missing}`), 404, 'account_not_found')
  expectError(await api.deposit(missing, 1), 404, 'account_not_found')
  expectError(await api.transfer(id, missing, 1), 404, 'account_not_found')
  expectError(await api.transfer(missing, id, 1), 404, 'account_not_found')
  assert.equal(await api.balance(id), 10)
})

test('rejects a self-transfer even with differing UUID case', async t => {
  const api = await fixture(t)
  const id = await api.account()
  await api.deposit(id, 10)
  expectError(await api.transfer(id, id.toUpperCase(), 1), 400, 'invalid_request')
  assert.equal(await api.balance(id), 10)
})

test('rejects invalid amounts for deposits and transfers', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 10)
  for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null, true, {}, [], undefined]) {
    expectError(await api.deposit(from, amount), 400, 'invalid_request')
    expectError(await api.transfer(from, to, amount), 400, 'invalid_request')
  }
  assert.equal(await api.balance(from), 10)
  assert.equal(await api.balance(to), 0)
})

test('prevents deposit overflow and preserves both balances on transfer overflow', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 10)
  await api.deposit(to, Number.MAX_SAFE_INTEGER)
  expectError(await api.deposit(to, 1), 409, 'balance_limit')
  expectError(await api.transfer(from, to, 1, 'overflow'), 409, 'balance_limit')
  assert.equal(await api.balance(from), 10)
  assert.equal(await api.balance(to), Number.MAX_SAFE_INTEGER)
  assert.equal((await api.transfer(to, from, 1)).status, 200)
  assert.equal((await api.transfer(from, to, 1, 'overflow')).status, 200)
})

test('rejects malformed JSON and a fraction that JSON would round to an integer', async t => {
  const api = await fixture(t)
  const id = await api.account()
  const route = `/accounts/${id}/deposits`
  for (const body of ['{', '{"amountPaise":1.0000000000000001}']) {
    expectError(await api.request(route, undefined, undefined, body), 400, 'invalid_request')
  }
  assert.equal(await api.balance(id), 0)
})

test('rejects duplicate JSON members without changing either account', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  assert.equal((await api.deposit(from, 100)).status, 200)

  for (const fields of [
    '"amountPaise":9007199254740992,"amountPaise":1',
    '"amountPaise":1,"amountPaise":9007199254740992',
    String.raw`"amountPaise":1,"amount\u0050aise":2`,
    String.raw`"amount\u0050aise":2,"amountPaise":1`
  ]) {
    const deposit = await api.request('/accounts/' + from + '/deposits', undefined, undefined, '{' + fields + '}')
    const transferFields = '"fromAccountId":"' + from + '","toAccountId":"' + to + '",'
    const transfer = await api.request('/transfers', undefined, undefined, '{' + transferFields + fields + '}')
    for (const response of [deposit, transfer]) {
      expectError(response, 400, 'invalid_request')
      assert.equal(response.body.error.message, 'Duplicate JSON member name')
    }
  }
  const duplicateAccount = '{"fromAccountId":"' + from + '","fromAccountId":"' + from
    + '","toAccountId":"' + to + '","amountPaise":1}'
  const response = await api.request('/transfers', undefined, undefined, duplicateAccount)
  expectError(response, 400, 'invalid_request')
  assert.equal(response.body.error.message, 'Duplicate JSON member name')
  const utf16 = await fetch(api.baseUrl + '/accounts/' + from + '/deposits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-16le' },
    body: new Uint8Array(Buffer.from('{"amountPaise":1,"amountPaise":2}', 'utf16le'))
  })
  expectError({ status: utf16.status, body: await utf16.json() }, 400, 'invalid_request')
  assert.equal(await api.balance(from), 100)
  assert.equal(await api.balance(to), 0)
})

test('rolls back a debit if SQLite rejects the subsequent credit', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 10)
  const db = new DatabaseSync(api.path)
  try {
    db.exec(`
      CREATE TRIGGER refuse_credit BEFORE UPDATE ON accounts
      WHEN NEW.balance_paise > OLD.balance_paise
      BEGIN SELECT RAISE(ABORT, 'test credit failure'); END;
    `)
    assert.equal((await api.transfer(from, to, 1, 'rollback')).status, 500)
    assert.equal(await api.balance(from), 10)
    assert.equal(await api.balance(to), 0)
    db.exec('DROP TRIGGER refuse_credit')
    assert.equal((await api.transfer(from, to, 1, 'rollback')).status, 200)
  } finally {
    db.close()
  }
})

test('replays deposits and transfers without moving money twice', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  const deposit = await api.deposit(from, 100, 'deposit-1')
  const transfer = await api.transfer(from, to, 70, 'transfer-1')
  assert.equal(deposit.status, 200)
  assert.equal(transfer.status, 200)
  assert.deepEqual(await api.deposit(from, 100, 'deposit-1'), deposit)
  assert.deepEqual(await api.transfer(from, to, 70, 'transfer-1'), transfer)
  assert.equal(await api.balance(from), 30)
  assert.equal(await api.balance(to), 70)
})

test('rolls back both balances if the replay record cannot be saved', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 10)
  const db = new DatabaseSync(api.path)
  try {
    db.exec(`
      CREATE TRIGGER refuse_key BEFORE INSERT ON idempotency_keys
      BEGIN SELECT RAISE(ABORT, 'test replay failure'); END;
    `)
    expectError(await api.transfer(from, to, 1, 'retry'), 500, 'internal_error')
    assert.equal(await api.balance(from), 10)
    assert.equal(await api.balance(to), 0)
    db.exec('DROP TRIGGER refuse_key')
    assert.equal((await api.transfer(from, to, 1, 'retry')).status, 200)
  } finally {
    db.close()
  }
})

test('rejects idempotency key reuse with different inputs or operations', async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  await api.deposit(from, 100, 'shared')
  expectError(await api.deposit(from, 101, 'shared'), 409, 'idempotency_conflict')
  expectError(await api.deposit(to, 100, 'shared'), 409, 'idempotency_conflict')
  expectError(await api.transfer(from, to, 100, 'shared'), 409, 'idempotency_conflict')
  assert.equal(await api.balance(from), 100)
  assert.equal(await api.balance(to), 0)
})

test('persists balances and idempotency records across database reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-restart-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'wallet.sqlite')
  const first = openWallet(path)
  const from = first.createAccount().id
  const to = first.createAccount().id
  const deposit = first.deposit(from, 100, 'deposit')
  const transfer = first.transfer(from, to, 30, 'transfer')
  first.close()
  const reopened = openWallet(path)
  try {
    assert.deepEqual(reopened.deposit(from, 100, 'deposit'), deposit)
    assert.deepEqual(reopened.transfer(from, to, 30, 'transfer'), transfer)
    assert.equal(reopened.getAccount(from).balancePaise, 70)
    assert.equal(reopened.getAccount(to).balancePaise, 30)
  } finally {
    reopened.close()
  }
})

test('independent connections contend for a write lock and conserve funds', { timeout: 10000 }, async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  const other = await api.account()
  await api.deposit(from, 100)

  const lock = new DatabaseSync(api.path)
  const worker = new Worker(new URL('./transfer-worker.ts', import.meta.url), {
    workerData: { path: api.path, from, to }
  })
  const message = () => once(worker, 'message', { signal: t.signal })
  const command: Command = { operation: 'transfer', amount: 70 }
  try {
    assert.deepEqual(await message(), ['ready'])
    lock.exec('BEGIN IMMEDIATE')
    const blocked = message()
    worker.postMessage(command)
    // SQLite must actually report BUSY before we release the independent writer lock.
    const [blockedResult] = await blocked
    assert.deepEqual(blockedResult, ['sqlite', 5])
    expectError(await api.transfer(from, other, 70), 503, 'database_busy')
    lock.exec('COMMIT')

    const completed = message()
    worker.postMessage(command)
    const [[workerResult], httpResult] = await Promise.all([
      completed, api.transfer(from, other, 70)
    ])
    assert.deepEqual([workerResult.status, httpResult.status].sort(), [200, 409])
    if (workerResult.status === 409) assert.equal(workerResult.code, 'insufficient_funds')
    if (httpResult.status === 409) expectError(httpResult, 409, 'insufficient_funds')
    const balances = await Promise.all([api.balance(from), api.balance(to), api.balance(other)])
    assert.deepEqual(balances, workerResult.status === 200 ? [30, 70, 0] : [30, 0, 70])
    assert.equal(balances.reduce((total, balance) => total + balance, 0), 100)
  } finally {
    lock.close()
    await worker.terminate()
  }
})

async function raceWrites(t: TestContext, path: string, from: string, to: string,
  operation: Command['operation'], amounts: [number, number]) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers: Worker[] = []
  const messages = () => Promise.all(workers.map(async worker => {
    const [message] = await once(worker, 'message', { signal: t.signal })
    return message
  }))
  try {
    for (let index = 0; index < amounts.length; index++) {
      const worker = new Worker(new URL('./transfer-worker.ts', import.meta.url), {
        workerData: { path, from, to }
      })
      workers.push(worker)
      assert.deepEqual(await once(worker, 'message', { signal: t.signal }), ['ready'])
    }
    const waiting = messages()
    workers.forEach((worker, index) => {
      const command: Command = { operation, amount: amounts[index], key: 'race', barrier: gate.buffer }
      worker.postMessage(command)
    })
    assert.deepEqual(await waiting, ['waiting', 'waiting'])
    const results = messages()
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    return await results
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

test('concurrent same-key deposits return identical responses and apply once', { timeout: 10000 }, async t => {
  const api = await fixture(t)
  const id = await api.account()
  const results = await raceWrites(t, api.path, id, id, 'deposit', [40, 40])
  const expected = { status: 200, body: { id, balancePaise: 40 } }
  assert.deepEqual(results, [expected, expected])
  assert.equal(await api.balance(id), 40)
})

test('concurrent same-key transfers return identical responses and apply once', { timeout: 10000 }, async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  assert.equal((await api.deposit(from, 100)).status, 200)
  const results = await raceWrites(t, api.path, from, to, 'transfer', [30, 30])
  const expected = { status: 200, body: {
    fromAccountId: from, toAccountId: to, amountPaise: 30, fromBalancePaise: 70, toBalancePaise: 30
  } }
  assert.deepEqual(results, [expected, expected])
  assert.equal(await api.balance(from), 70)
  assert.equal(await api.balance(to), 30)
})

test('concurrent different transfers with the same key apply only the winner', { timeout: 10000 }, async t => {
  const api = await fixture(t)
  const from = await api.account()
  const to = await api.account()
  assert.equal((await api.deposit(from, 100)).status, 200)
  const results = await raceWrites(t, api.path, from, to, 'transfer', [20, 30])
  const [winner, loser] = [...results].sort((a, b) => a.status - b.status)
  assert.equal(winner.status, 200)
  assert.deepEqual(loser, { status: 409, code: 'idempotency_conflict' })
  const amount = winner.body.amountPaise
  assert.ok(amount === 20 || amount === 30)
  assert.deepEqual(winner.body, {
    fromAccountId: from, toAccountId: to, amountPaise: amount,
    fromBalancePaise: 100 - amount, toBalancePaise: amount
  })
  assert.equal(await api.balance(from), 100 - amount)
  assert.equal(await api.balance(to), amount)
})
