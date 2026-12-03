import { fileURLToPath } from 'node:url'
import express from 'express'
import type { ErrorRequestHandler, Request } from 'express'
import iconv from 'iconv-lite'
import { visit } from 'jsonc-parser'
import { WalletError } from './wallet.ts'
import type { Wallet } from './wallet.ts'

function invalid(message: string): never {
  throw new WalletError(400, 'invalid_request', message)
}

function bodyFields(body: unknown, fields: string[]): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    invalid('Expected a JSON object')
  }
  const record = body as Record<string, unknown>
  if (Object.keys(record).length !== fields.length || fields.some(field => !Object.hasOwn(record, field))) {
    invalid('Request fields do not match the endpoint')
  }
  return record
}

function accountId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    invalid('Expected a valid account UUID')
  }
  return value.toLowerCase()
}

function idempotencyKey(req: Request): string | undefined {
  const key = req.get('Idempotency-Key')
  if (key !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
    invalid('Invalid Idempotency-Key')
  }
  return key
}

function rejectDuplicateMembers(json: string) {
  // The visitor sees each decoded name before JSON.parse collapses duplicates.
  const objects: Set<string>[] = []
  visit(json, {
    onObjectBegin() {
      objects.push(new Set())
    },
    onObjectProperty(name) {
      const members = objects.at(-1)
      if (members?.has(name)) {
        throw Object.assign(new Error('Duplicate JSON member name'), { type: 'json.duplicate_member' })
      }
      members?.add(name)
    },
    onObjectEnd() {
      objects.pop()
    }
  }, { disallowComments: true })
}

const handleError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error)
    return
  }

  let failure: WalletError
  if (error instanceof WalletError) {
    failure = error
  } else if (error.type === 'json.duplicate_member') {
    failure = new WalletError(400, 'invalid_request', 'Duplicate JSON member name')
  } else if (error.status === 400 || (error.type === 'entity.verify.failed' && error instanceof RangeError)) {
    failure = new WalletError(400, 'invalid_request', 'Malformed request')
  } else if (error.type === 'entity.too.large') {
    failure = new WalletError(413, 'body_too_large', 'Request body is too large')
  } else if (error.status === 415) {
    failure = new WalletError(415, 'unsupported_media_type', 'Unsupported request encoding')
  } else if (error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 0xff) === 5) {
    res.set('Retry-After', '1')
    failure = new WalletError(503, 'database_busy', 'Database is busy, retry shortly')
  } else {
    console.error(error)
    failure = new WalletError(500, 'internal_error', 'Unexpected server error')
  }

  res.status(failure.status).json({ error: { code: failure.code, message: failure.message } })
}

export function createApp(wallet: Wallet) {
  const app = express()
  const landingPage = fileURLToPath(new URL('./landing.html', import.meta.url))
  app.get('/', (_req, res) => {
    res.sendFile(landingPage)
  })
  app.get('/health', (_req, res) => {
    res.set('Cache-Control', 'no-store')
    try {
      wallet.checkHealth()
    } catch {
      res.status(503).json({ status: 'unavailable' })
      return
    }
    res.json({ status: 'ok' })
  })

  app.use((req, _res, next) => {
    const emptyBody = req.headers['content-length'] === '0' && !req.headers['transfer-encoding']
    if (req.method === 'POST' && !emptyBody && req.is('application/json') === false) {
      throw new WalletError(415, 'unsupported_media_type', 'Expected application/json')
    }
    next()
  })
  app.use(express.json({
    limit: '8kb',
    verify(req, _res, buffer, encoding) {
      if (req.method === 'POST') rejectDuplicateMembers(iconv.decode(buffer, encoding))
    },
    reviver(key: string, value: unknown, context?: { source: string }) {
      // Inspect the original token so JSON rounding cannot turn a fraction into an integer.
      if (key === 'amountPaise' && typeof value === 'number' && !/^\d+$/.test(context?.source ?? '')) {
        return NaN
      }
      return value
    }
  }))

  app.post('/accounts', (req, res) => {
    bodyFields(req.body === undefined ? {} : req.body, [])
    res.status(201).json(wallet.createAccount())
  })

  app.get('/accounts/:id', (req, res) => {
    res.json(wallet.getAccount(accountId(req.params.id)))
  })

  app.post('/accounts/:id/deposits', (req, res) => {
    const body = bodyFields(req.body, ['amountPaise'])
    res.json(wallet.deposit(accountId(req.params.id), body.amountPaise, idempotencyKey(req)))
  })

  app.post('/transfers', (req, res) => {
    const body = bodyFields(req.body, ['fromAccountId', 'toAccountId', 'amountPaise'])
    const from = accountId(body.fromAccountId)
    const to = accountId(body.toAccountId)
    res.json(wallet.transfer(from, to, body.amountPaise, idempotencyKey(req)))
  })

  app.use((_req, _res) => {
    throw new WalletError(404, 'route_not_found', 'Route does not exist')
  })
  app.use(handleError)
  return app
}
