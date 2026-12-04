# Ashirwad Nursing Home ERP — Backend

Express + MongoDB (Mongoose) API for the Ashirwad ERP portal.

## Setup

```bash
cd backend
npm install
cp .env.example .env     # fill in MONGODB_URI, JWT_SECRET, ADMIN_INVITE_CODE
npm run seed             # demo users, medicines, batches + 12 weeks of dispensing history
npm run dev
npm test                 # 19 tests, uses an in-memory MongoDB (no setup needed)
```

Demo logins after seeding (password `medichain123`): `doctor@`, `nurse@`, `pharmacist@`, `admin@medichain.com`.

## Performance notes

- Scan files are stored in their own `DocumentFile` collection. `GET /api/patients` never includes file contents; the viewer loads a file from `GET /api/patients/:id/documents/:docId/file` only when it's opened. On startup the server moves any files still embedded in old patient records (this is idempotent).
- All responses are gzip-compressed.
- The AI forecast is cached for 60 s and refreshed as soon as stock changes.
- Render's free plan sleeps when idle. `.github/workflows/keep-alive.yml` pings `/api/health` every 10 minutes to keep it awake.

## Security

- Every route except `/api/auth/*` and `/api/health` needs `Authorization: Bearer <token>`.
- Tokens are HMAC-SHA256 JWTs that expire after `TOKEN_TTL_HOURS` (default 12).
- Role checks per route (`middleware/auth.js`), e.g. only doctors create e-Rx, only pharmacists dispense.
- Creating an **Admin** account needs `ADMIN_INVITE_CODE`.
- The ledger actor is always taken from the token, never from the request body.
- The built-in demo user only works when MongoDB is offline.

## Blockchain audit ledger (`services/ledger.js`, `services/merkle.js`, `services/chain.js`)

Every data change (registration, triage, document upload, e-Rx, approval, dispense, stock change, revenue entry)
is written by the server as a block:

```
hash = SHA-256( blockNumber | timestamp | action | actor | category | dataHash | previousHash )
dataHash = SHA-256( canonical JSON of the event data )
```

- A unique index on `blockNumber` stops the chain forking when two requests write at once.
- `GET /api/audit/verify` recomputes **every** hash and link. It reports the first block that was edited, deleted or had its data changed.
- `POST /api/audit/anchor` builds a **Merkle tree** over all blocks since the last anchor and stores the root.
  If `CHAIN_RPC_URL` + `CHAIN_PRIVATE_KEY` are set, the root is also published in a transaction on **Polygon Amoy**
  (or any EVM chain), so even someone with full database access cannot rewrite history unnoticed.
- `GET /api/audit/proof/:n` returns a Merkle inclusion proof that block *n* is covered by an anchor.
- PCPNDT documents: the browser computes SHA-256 of the file and the server recomputes it from the uploaded bytes.
  A mismatch is rejected. `GET /api/patients/:id/documents/:docId/verify` re-hashes the stored file and compares it with the ledger.

## AI demand forecasting (`services/forecast.js`)

- Every stock change is logged in `StockMovement`. Dispense rows are the training data.
- For each medicine, the forecaster:
  1. Builds a weekly consumption series (up to 12 weeks).
  2. Fits **Holt's damped-trend exponential smoothing**, choosing α and β by grid search on one-step-ahead error. Short histories fall back to an average.
  3. Forecasts the next 6 weeks. `predictedDemand` is the next 4 weeks.
  4. Runs a **FIFO expiry simulation** over the real batches to find stock that will expire before it is used.
  5. Computes a safety stock for a 95 % service level, `1.65 × RMSE × √(lead time)`, and a **reorder quantity**.
- `GET /api/inventory/forecast` returns the per-medicine forecast.
- `GET /api/finance/forecast` returns the clinic-wide weekly view for the admin chart. It also reports deliveries due in the next 4 and 8 weeks, from the patients' EDDs.

## Maternal risk scoring (`services/risk.js`)

This is rule-based decision support. Every flag comes with a reason, and the nurse's level is a floor that the rules can raise but never lower. The rules:

| Rule | Level |
| --- | --- |
| BP ≥ 160/110 or ≥ 140/90 | High |
| Fetal heart rate outside 110–160 bpm | Medium |
| Mother's age ≥ 35 or < 18 | Medium |
| 5 or more previous births | Medium |
| Pregnancy ≥ 41 weeks | Medium |

## Dispensing (3-step lock)

`PATCH /api/prescriptions/:id/advance`:
- `Pending` → `Approved_Pending_Payment`.
- Then, with `{ dispenseQuantity, paymentMethod }`, → `Paid_And_Dispensed`. In that step the server:
  - deducts stock FIFO, skipping expired batches;
  - checks the total first, so stock is never left half-deducted;
  - uses race-safe updates, so two dispenses at once can't oversell;
  - creates the bill and the pharmacy revenue entry;
  - writes the ledger block.

## API

| Area | Routes |
| --- | --- |
| Auth | `POST /auth/signup`, `POST /auth/signin`, `GET /auth/me` |
| Patients | `GET/POST /patients`, `GET/PUT /patients/:id`, `POST /patients/:id/vitals`, `POST /patients/:id/documents`, `GET /patients/:id/documents/:docId/verify`, `GET /patients/:id/risk` |
| Prescriptions | `GET/POST /prescriptions`, `PATCH /prescriptions/:id/advance` |
| Inventory | `GET /inventory`, `POST /inventory/add`, `PUT/DELETE /inventory/batch/:id`, `POST /inventory/deduct`, `GET /inventory/forecast` |
| Finance | `GET /finance/revenue`, `GET /finance/forecast`, `GET/POST/DELETE /finance/clinical-revenue`, `GET/POST/DELETE /finance/pharmacy-revenue` |
| Ledger | `GET/POST /audit`, `GET /audit/verify`, `GET /audit/anchors`, `POST /audit/anchor`, `GET /audit/anchors/:id/verify`, `GET /audit/proof/:n` |

## Enabling Polygon anchoring

1. Create a **new** wallet used only for this project (for example in MetaMask), and copy its private key.
2. Get free test POL for **Polygon Amoy** from https://faucet.polygon.technology.
3. Set `CHAIN_RPC_URL=https://rpc-amoy.polygon.technology` and `CHAIN_PRIVATE_KEY=0x…` in `.env` (or in Render's environment settings).
4. In the Admin dashboard, press **Anchor on Polygon**. The anchor links to the transaction on amoy.polygonscan.com.
