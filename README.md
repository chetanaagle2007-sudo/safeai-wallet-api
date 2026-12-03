# SafeAI Wallet API

## Live Demo

- [Live Wallet API](https://safeai-wallet-api.onrender.com)
- [API Health Check](https://safeai-wallet-api.onrender.com/health)


A small Express API for accounts, deposits, and transfers. Balances are stored as integer paise in a local SQLite file.

## Run locally

Use Node.js 24.15 or later in the Node 24 release line.

```sh
npm ci
npm start
```

The server listens on `127.0.0.1:3000` by default. Set `HOST` or `PORT` to change the bind address or port. Set `DB_PATH` to change the database location. The default database is `data/wallet.sqlite`, relative to the working directory. The app creates the directory and schema on first startup and reuses the file on subsequent starts. A persistent filesystem is required to retain data across restarts.

```sh
npm test
npm run typecheck
```

## Deploy on Render

Once the deployment changes are on GitHub, create a **Web Service** in Render and select the repository through **Git Provider**. Use the repository root and the following settings.

| Setting | Value |
| --- | --- |
| Branch | `main` |
| Runtime | Node |
| Build command | `npm ci` |
| Start command | `npm start` |
| Health check path | `/health` |
| Environment variable | `HOST=0.0.0.0` |

Render provides `PORT` automatically. Leave it unset in the dashboard and let the app use Render's value. The existing `package.json` engine range selects Node.js 24.15+ within the 24.x release line. Leave `DB_PATH` unset to use the default SQLite file. [Render web services](https://render.com/docs/web-services) · [Render Node versions](https://render.com/docs/node-version) · [Render health checks](https://render.com/docs/health-checks)

After deployment, open the service URL for the landing page and check `/health` for HTTP `200` and `{"status":"ok"}`.

**Free tier storage is ephemeral.** Render's free hosting filesystem does not preserve the local SQLite file across events such as restarts, spin-downs, and redeploys. Hosted accounts, balances, and idempotency records may reset. Use this deployment for demonstration only. No real money is involved. [Render free service limits](https://render.com/docs/free)

## API

Send JSON request bodies with `Content-Type: application/json`. Duplicate JSON member names are rejected, including escaped spellings of the same name. Amounts must be positive JSON integer literals from `1` to `9007199254740991` inclusive. Strings, decimal notation, and exponent notation are rejected. Balances may be zero. Account IDs are generated UUIDs.

| Method and path | Request body | Success |
| --- | --- | --- |
| `GET /` | None | `200` with the HTML landing page |
| `GET /health` | None | `200` with `{ status: "ok" }` when SQLite is readable |
| `POST /accounts` | Empty or `{}` | `201` with `{ id, balancePaise }` |
| `POST /accounts/:id/deposits` | `{ amountPaise }` | `200` with `{ id, balancePaise }` |
| `POST /transfers` | `{ fromAccountId, toAccountId, amountPaise }` | `200` with `{ fromAccountId, toAccountId, amountPaise, fromBalancePaise, toBalancePaise }` |
| `GET /accounts/:id` | None | `200` with `{ id, balancePaise }` |

This example uses a POSIX shell. Run the first request twice and copy the returned IDs into the next commands.

```sh
curl -sS -X POST http://127.0.0.1:3000/accounts
FROM_ID='paste-first-account-id'
TO_ID='paste-second-account-id'

curl -sS "http://127.0.0.1:3000/accounts/$FROM_ID/deposits" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: deposit-1' \
  -d '{"amountPaise":1000}'

curl -sS http://127.0.0.1:3000/transfers \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: transfer-1' \
  -d "{\"fromAccountId\":\"$FROM_ID\",\"toAccountId\":\"$TO_ID\",\"amountPaise\":250}"

curl -sS "http://127.0.0.1:3000/accounts/$TO_ID"
```

Errors have the shape `{ "error": { "code": "...", "message": "..." } }`.

| Status | Meaning |
| --- | --- |
| `400` | Invalid request, including a self-transfer |
| `404` | Account or route does not exist |
| `409` | Insufficient funds, balance limit exceeded, or idempotency key conflict |
| `413` | Request body exceeds 8 KB |
| `415` | Unsupported media type or encoding |
| `500` | Unexpected server error |
| `503` | SQLite is busy. Retry after the interval in the `Retry-After` header |

The health endpoint returns `503` with `{ status: "unavailable" }` when its SQLite read fails.

Deposits and transfers accept an optional `Idempotency-Key` of 1 to 128 ASCII letters, digits, or `._:-` characters. Keys share one namespace across both endpoints. Repeating a successful request with the same key returns its original response, including the original balances. Reusing a key for different inputs returns `409`. Refused operations leave the key available. Use the same key when retrying a request whose result is unknown.

## Consistency and scope

Deposits and transfers acquire the SQLite write lock with `BEGIN IMMEDIATE` before reading balances. Each transfer debits and credits the same integer amount in one transaction. The service checks for insufficient funds and destination overflow before writing, and SQLite enforces the balance range independently. A failure while writing either balance or the idempotency record rolls back the entire transaction.

The tests use temporary database files. One test holds a write lock on one connection and verifies that a separate worker connection encounters SQLite contention, then checks the balances after two competing transfers. The idempotency tests release two independent worker connections from a shared barrier and verify replay, key conflicts, and final balances.

This service is designed for local use and hosted demonstrations. It has no authentication, external deposit verification, or movement history. SQLite allows one writer and the built-in release-candidate `node:sqlite` driver uses synchronous calls, so a busy wait of up to 500 ms can block the event loop. Successful idempotency records are kept for the lifetime of the database.
