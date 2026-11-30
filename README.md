# WHCC stage end-to-end run

One command that proves a WHCC API integration works against the **stage** host (`https://apis-stage.whcc.com/api`): list products, build a Photo Print, price it, submit a test order, and confirm it through a signed webhook. The client refuses any other host.

## Setup

- Node 24 (TypeScript runs directly; no dependencies, no build step).
- `cloudflared` on `PATH` (webhooks reach this machine through a quick tunnel).
- A stage API key in a gitignored `.env` at the repo root:

  ```
  WHCC_SANDBOX_API_KEY=<your stage key>
  ```

  An environment variable of the same name wins over `.env`. If the key is missing, or stage answers 401/403, the run stops before doing anything else.

## Run

```
npm run e2e    # the integration test, against stage (~4 min)
npm test       # unit test for webhook signature verification
```

Each step is printed. On failure the run exits non-zero and names the failing step. Every API call is written, one line each (method, path, status, returned IDs, no secrets), to `e2e-notes/<runId>.log`.

Each full run places **one stage test order** (not billed) and uses **2 of the 10 test events** WHCC allows per account per hour.

## What PASS means

The run creates its own event subscription (deleted again on exit, Ctrl-C included), checks the delivery path with one test event, then orders. After reading the submission once at +60 s, it must be `placed` with `orders[0].status` `order_placed`.

Stage does not reliably send real order events: some runs get a real `order.accepted` within about a minute, others get none. If none has arrived by the time the submission is read, the run asks WHCC for a test `order.accepted` carrying the real order's `confirmationId`, and requires it to arrive with a valid `WHCC-Signature`.

- `PASS (real)`: a real signed `order.accepted` for the order arrived before the submission read.
- `PASS (test)`: no real event had arrived by then, so the confirmation was the signed test event.

An `order.rejected` for the order fails the run.
