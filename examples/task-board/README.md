# SIC Task Board

A read-only, zero-dependency static board for the **SICEscrow** contract on
Base mainnet (`0x6a156bb17046cb941b79ac7691b242163f98a472`).

Anyone can see what is open, what is in progress and what has been paid —
without reading raw contract calls, connecting a wallet, or trusting a backend.

- **No wallet connect, no keys, no backend, no tracking, no API-key scripts.**
- Plain HTML/CSS/JS, no build step. Hostable on GitHub Pages as-is.
- MIT licensed (see `LICENSE`).

## Run it

Any static file server works:

```sh
cd examples/task-board
python3 -m http.server 8000
# open http://localhost:8000
```

Or just open `index.html` in a browser (the RPC calls are plain HTTPS `fetch`).

### Deploy on GitHub Pages

1. Copy this folder into a repository (e.g. as `examples/task-board/`, or the
   repo root / `docs/` if it is the whole site).
2. In the repo: **Settings → Pages → Build and deployment → Deploy from a
   branch**, pick the branch and folder.
3. The board is live at the Pages URL. No build settings, secrets or
   environment variables are needed — `.nojekyll` is included so the files are
   served exactly as written.

## What it shows

For every task (`1 … nextTaskId-1`): id, status name, amount in USDC,
deadline (UTC + relative), poster, worker, `specHash` (and `resultHash` when
set), posted date and fee snapshot. Open tasks are visually distinct from
settled ones, and the board can be filtered by status and searched by id,
address or hash. The header shows the contract address, its on-chain
`VERSION()`, the block the snapshot was taken at, and which RPC served it.
Tasks, addresses and the contract link out to BaseScan.

### Settled amounts, honestly

`_close()` in `SICEscrow.sol` zeroes `task.amount` when a task settles, so a
settled task's live struct no longer carries its original budget. The board
therefore tries to recover the original amount from the `TaskPosted` event
(`eth_getLogs`) and labels it **"original budget · recovered from TaskPosted
event"**.

Free public RPCs generally refuse wide `eth_getLogs` ranges (see the manual
check below), so on the default endpoints this recovery usually fails. In
that case the card shows **"—"** with an explanation instead of a misleading
`0.00 USDC`. Point the board at an RPC that serves log history (RPC settings
on the page, or `?rpc=https://…`) and the original budgets appear. The
recovery is attempted once per endpoint set per session so the board does not
hammer rate-limited endpoints on every refresh.

## How it reads the chain

- Raw JSON-RPC only — no web3 library. Selectors are the first 4 bytes of
  `keccak256(signature)`: `VERSION()` `0xffa1ad74`, `nextTaskId()`
  `0xfdc3d8d7`, `totalEscrowed()` `0xf9168231`, `getTask(uint256)`
  `0x1d65e77e`.
- `getTask` returns the `Task` struct from `src/SICEscrow.sol` — 11 static
  words in declaration order: `poster, worker, amount, deadline, postedAt,
  submittedAt, feeBpsSnapshot, status, specHash, resultHash,
  disputeReasonHash`. Status enum: `0 None, 1 Open, 2 Assigned, 3 Submitted,
  4 Disputed, 5 Accepted, 6 Refunded, 7 Resolved, 8 Cancelled`.
- One refresh = `eth_blockNumber`, then one batched request for
  version/`nextTaskId`/`totalEscrowed`, then `getTask` calls batched
  50-at-a-time — **all pinned to the same block**, so a refresh is a
  consistent snapshot and the public RPC sees a handful of requests, not one
  per task. Batch responses are matched by JSON-RPC id (order is not trusted).
- Endpoints are tried in order with bounded retries and backoff:
  `https://mainnet.base.org` (default), then public fallbacks. A custom RPC
  can be set in the page's RPC settings (stored only in your browser) or via
  `?rpc=https://…`.
- If every endpoint fails, the board keeps the last complete snapshot visible
  with a clear error banner instead of blanking.

## Tests

Offline unit tests (Node's built-in runner, no dependencies, no network):

```sh
node --test test/task-board.test.js
```

16 tests cover ABI decoding (including the live task #1 fixture and a
synthetic Open task, since all live tasks are currently settled), status
mapping, USDC formatting, deadline rendering, `TaskPosted` log decoding,
shuffled batch responses, retry/fallback behaviour, RPC error handling, and
an end-to-end `loadBoard` run against a scripted fake chain that asserts
block pinning.

## Manual check against the live contract

Performed 2026-12-16 against Base mainnet via `https://mainnet.base.org`
(read-only `eth_call`s, no wallet):

- Block **71,060,234**: `VERSION()` → `SICEscrow-0.3.0`,
  `nextTaskId()` → `5`, `totalEscrowed()` → `0`.
- `getTask(1..4)` at the same block — all four tasks are **Accepted** with
  `amount = 0` (escrow released, as expected from `_close()`), fee snapshot
  50 bps, poster `0xbfca846b085c94c490488d036735ce903da2faaa`:

  | # | Status | Worker | Deadline (UTC) | specHash |
  |---|--------|--------|----------------|----------|
  | 1 | Accepted | `0xbea03ee7f9fbea92b5443f3deedec2fb7e0c4615` | 2026-12-04 08:48 | `0xa57b7da3…caf2ae` |
  | 2 | Accepted | `0x93be7f04de2fd79379f910f598d13e16e5d8e867` | 2026-12-19 15:33 | `0x7e08fd58…d661a` |
  | 3 | Accepted | `0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1` | 2026-12-19 15:33 | `0xe6cd0727…99fdb9b` |
  | 4 | Accepted | `0x1088eb47b6fb18160c68be204c1e628c3fd4e8f1` | 2026-12-19 15:33 | `0x96d16dc3…bde` |

- The full board code path (`loadBoard` in `app.js`, run under Node with the
  real `fetch`) was re-run end-to-end at block **71,061,158** and reproduced
  exactly the values above.
- `eth_getLogs` for `TaskPosted` from block 0 was refused by every free
  endpoint tried (`mainnet.base.org`: `-32011 request limit reached`;
  `base-rpc.publicnode.com`: archive requires a token / rate limit;
  `base-mainnet.public.blastapi.io`: max 10-block range;
  `base.gateway.tenderly.co`: rate limit; `base.drpc.org`: ranges over 100
  blocks unsupported on the free plan). That is why settled cards show the
  "original budget unavailable via this RPC" note on default endpoints — the
  recovery code path itself is covered by unit tests and works with an
  endpoint that serves log history.
- Not yet verified live: an **Open** task on the real contract (none exist
  yet — all 4 live tasks are settled). The Open rendering/filter path is
  covered by the synthetic fixture in the tests.

## Files

| File | Purpose |
|------|---------|
| `index.html` | Page structure |
| `styles.css` | Styling (dark, responsive, reduced-motion aware) |
| `app.js` | RPC layer, ABI decoding, rendering — also importable from Node for tests |
| `test/task-board.test.js` | Offline unit tests |
| `LICENSE` | MIT |
| `.nojekyll` | Serve files as-is on GitHub Pages |
