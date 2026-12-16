"use strict";
/* Offline tests: node --test test/  (no network, no dependencies) */
const test = require("node:test");
const assert = require("node:assert/strict");
const board = require("../app.js");

const word = (v) => BigInt(v).toString(16).padStart(64, "0");
const addrWord = (a) => "0".repeat(24) + a.replace(/^0x/, "");
const hashWord = (h) => h.replace(/^0x/, "").padStart(64, "0");

function encodeTask(t) {
  return "0x" + [
    addrWord(t.poster), addrWord(t.worker), word(t.amount), word(t.deadline),
    word(t.postedAt), word(t.submittedAt), word(t.feeBps), word(t.statusCode),
    hashWord(t.specHash), hashWord(t.resultHash), hashWord(t.disputeReasonHash || "0x0")
  ].join("");
}

// Live task #1, read from Base mainnet at block 71,060,234 (2026-12-16).
const LIVE_TASK_1 = {
  poster: "0xbfca846b085c94c490488d036735ce903da2faaa",
  worker: "0xbea03ee7f9fbea92b5443f3deedec2fb7e0c4615",
  amount: 0n, deadline: 1796374112, postedAt: 1796370513, submittedAt: 1796370514,
  feeBps: 50, statusCode: 5,
  specHash: "0xa57b7da32ca17fc41f9008b3dcc3e4ca6901201b8dcae5f2e38c439a12caf2ae",
  resultHash: "0x14502d3ab34ae28d404da8f6ec0501c6f295f66caa41e122cfa9b1291bc0f9e8",
  disputeReasonHash: "0x" + "0".repeat(64)
};

// Synthetic Open task: live tasks are all settled, so the Open path needs a fixture.
const OPEN_TASK = {
  poster: "0x1111111111111111111111111111111111111111",
  worker: "0x0000000000000000000000000000000000000000",
  amount: 15000000n, deadline: 1893456000, postedAt: 1890000000, submittedAt: 0,
  feeBps: 50, statusCode: 1,
  specHash: "0x" + "ab".repeat(32), resultHash: "0x" + "0".repeat(64),
  disputeReasonHash: "0x" + "0".repeat(64)
};

test("decodeTask: live settled task #1 (11 static words, amount cleared)", () => {
  const t = board.decodeTask(encodeTask(LIVE_TASK_1), 1);
  assert.equal(t.id, 1);
  assert.equal(t.poster, LIVE_TASK_1.poster);
  assert.equal(t.worker, LIVE_TASK_1.worker);
  assert.equal(t.amount, 0n);
  assert.equal(t.deadline, 1796374112);
  assert.equal(t.feeBps, 50);
  assert.equal(t.status, "Accepted");
  assert.equal(t.specHash, LIVE_TASK_1.specHash);
  assert.equal(board.isSettled(t.status), true);
});

test("decodeTask: Open fixture keeps escrowed amount and zero worker", () => {
  const t = board.decodeTask(encodeTask(OPEN_TASK), 7);
  assert.equal(t.status, "Open");
  assert.equal(t.amount, 15000000n);
  assert.equal(board.formatUSDC(t.amount), "15.00");
  assert.equal(board.isSettled(t.status), false);
});

test("decodeTask: tolerates a leading offset word, rejects wrong lengths", () => {
  const withOffset = "0x" + word(32) + encodeTask(OPEN_TASK).slice(2);
  assert.equal(board.decodeTask(withOffset, 7).status, "Open");
  assert.throws(() => board.decodeTask("0x" + word(1), 1), /expected 11/);
  assert.throws(() => board.decodeTask("not hex", 1), /0x-prefixed/);
});

test("status mapping covers the whole enum and unknowns", () => {
  assert.deepEqual(board.STATUSES,
    ["None", "Open", "Assigned", "Submitted", "Disputed", "Accepted", "Refunded", "Resolved", "Cancelled"]);
  assert.equal(board.statusName(9), "Unknown (9)");
  for (const s of ["Accepted", "Refunded", "Resolved", "Cancelled"]) assert.equal(board.isSettled(s), true);
  for (const s of ["Open", "Assigned", "Submitted", "Disputed"]) assert.equal(board.isSettled(s), false);
});

test("decodeString / decodeUint (VERSION + nextTaskId live values)", () => {
  // Live VERSION() result at block 71,060,234: "SICEscrow-0.3.0"
  const versionHex = "0x" + word(32) + word(15) +
    Buffer.from("SICEscrow-0.3.0", "utf8").toString("hex").padEnd(64, "0");
  assert.equal(board.decodeString(versionHex), "SICEscrow-0.3.0");
  assert.equal(board.decodeUint("0x" + word(5)), 5n);
});

test("formatUSDC: 6 decimals, grouping, dust, zero", () => {
  assert.equal(board.formatUSDC(0n), "0.00");
  assert.equal(board.formatUSDC(15000000n), "15.00");
  assert.equal(board.formatUSDC(14925000n), "14.925");
  assert.equal(board.formatUSDC(1n), "0.000001");
  assert.equal(board.formatUSDC(1234567890123n), "1,234,567.890123");
  assert.equal(board.formatUSDC(100000n), "0.10");
});

test("deadline rendering: UTC + relative, past and future", () => {
  assert.equal(board.formatUTC(1796374112), "2026-12-04 08:48 UTC");
  assert.equal(board.formatUTC(0), "—");
  const now = 1890000000;
  assert.equal(board.relativeTime(now + 90, now), "in 2m");
  assert.equal(board.relativeTime(now + 3660, now), "in 1h 1m");
  assert.equal(board.relativeTime(now + 90000, now), "in 1d 1h");
  assert.equal(board.relativeTime(now - 172800, now), "2d ago");
  assert.equal(board.relativeTime(0, now), "no deadline");
});

test("decodeTaskPostedLog recovers the original budget", () => {
  const log = {
    topics: [board.TASK_POSTED_TOPIC, "0x" + word(3), "0x" + addrWord(OPEN_TASK.poster)],
    data: "0x" + [word(15000000), word(1893456000), hashWord(OPEN_TASK.specHash), word(50)].join(""),
    blockNumber: "0x43c4b0a", transactionHash: "0x" + "cd".repeat(32)
  };
  const d = board.decodeTaskPostedLog(log);
  assert.equal(d.id, 3);
  assert.equal(d.amount, 15000000n);
  assert.equal(d.poster, OPEN_TASK.poster);
  assert.equal(d.blockNumber, 71060234);
});

test("encodeGetTask uses the verified selector", () => {
  assert.equal(board.SELECTORS.getTask, "0x1d65e77e");
  assert.equal(board.encodeGetTask(4), "0x1d65e77e" + word(4));
});

/* ---- RPC layer with a fake fetch ---- */

function fakeResponse(json, ok = true, status = 200) {
  return Promise.resolve({ ok, status, json: () => Promise.resolve(json) });
}

test("rpcRoundTrip: shuffled batch responses are matched by id", async () => {
  const payload = [1, 2, 3].map((id) => ({ jsonrpc: "2.0", id, method: "eth_call", params: [] }));
  const fetchFn = () => fakeResponse([
    { jsonrpc: "2.0", id: 3, result: "three" },
    { jsonrpc: "2.0", id: 1, result: "one" },
    { jsonrpc: "2.0", id: 2, result: "two" }
  ]);
  assert.deepEqual(await board.rpcRoundTrip(fetchFn, "https://rpc.example", payload),
    ["one", "two", "three"]);
});

test("rpcRoundTrip: missing id and item errors surface", async () => {
  const payload = [{ jsonrpc: "2.0", id: 1, method: "eth_call", params: [] }];
  await assert.rejects(
    board.rpcRoundTrip(() => fakeResponse([]), "https://rpc.example", payload), /missing id 1/);
  await assert.rejects(
    board.rpcRoundTrip(() => fakeResponse([{ jsonrpc: "2.0", id: 1, error: { code: -32011, message: "request limit reached" } }]),
      "https://rpc.example", payload),
    (err) => err.code === -32011 && /request limit/.test(err.message));
  await assert.rejects(
    board.rpcRoundTrip(() => fakeResponse({}, false, 429), "https://rpc.example", payload),
    (err) => err.httpStatus === 429);
});

test("rpcWithFallback: retries retryable errors, then falls to next endpoint", async () => {
  let calls = [];
  const fetchFn = (url) => {
    calls.push(url);
    if (url.includes("bad")) return fakeResponse({ error: { code: -32011, message: "request limit reached" } });
    return fakeResponse({ jsonrpc: "2.0", id: 0, result: "0x2a" });
  };
  const sleeps = [];
  const r = await board.rpcWithFallback(fetchFn,
    ["https://bad.example", "https://good.example"],
    { jsonrpc: "2.0", id: 0, method: "eth_blockNumber", params: [] },
    { attemptsPerUrl: 2, sleepFn: (ms) => { sleeps.push(ms); return Promise.resolve(); } });
  assert.equal(r.result, "0x2a");
  assert.equal(r.url, "https://good.example");
  assert.deepEqual(calls, ["https://bad.example", "https://bad.example", "https://good.example"]);
  assert.deepEqual(sleeps, [400]);
});

test("rpcWithFallback: network failure on every endpoint rejects with last error", async () => {
  const fetchFn = () => Promise.reject(new TypeError("fetch failed"));
  await assert.rejects(
    board.rpcWithFallback(fetchFn, ["https://a.example", "https://b.example"],
      { jsonrpc: "2.0", id: 0, method: "eth_blockNumber", params: [] },
      { attemptsPerUrl: 1, sleepFn: () => Promise.resolve() }),
    /fetch failed/);
});

/* ---- loadBoard end-to-end against a scripted fake chain ---- */

function fakeChain({ logsError = false } = {}) {
  const tasks = { 1: LIVE_TASK_1, 2: OPEN_TASK };
  return (url, opts) => {
    const payload = JSON.parse(opts.body);
    const answer = (req) => {
      if (req.method === "eth_blockNumber") return { jsonrpc: "2.0", id: req.id, result: "0x43c4b0a" };
      if (req.method === "eth_getLogs") {
        if (logsError) return { jsonrpc: "2.0", id: req.id, error: { code: -32011, message: "request limit reached" } };
        return { jsonrpc: "2.0", id: req.id, result: [{
          topics: [board.TASK_POSTED_TOPIC, "0x" + word(1), "0x" + addrWord(LIVE_TASK_1.poster)],
          data: "0x" + [word(1000000), word(LIVE_TASK_1.deadline), hashWord(LIVE_TASK_1.specHash), word(50)].join(""),
          blockNumber: "0x1", transactionHash: "0x" + "ef".repeat(32)
        }] };
      }
      const data = req.params[0].data;
      assert.equal(req.params[1], "0x43c4b0a", "reads must be pinned to one block");
      if (data === board.SELECTORS.version) {
        return { jsonrpc: "2.0", id: req.id, result: "0x" + word(32) + word(15) +
          Buffer.from("SICEscrow-0.3.0").toString("hex").padEnd(64, "0") };
      }
      if (data === board.SELECTORS.nextTaskId) return { jsonrpc: "2.0", id: req.id, result: "0x" + word(3) };
      if (data === board.SELECTORS.totalEscrowed) return { jsonrpc: "2.0", id: req.id, result: "0x" + word(15000000) };
      if (data.startsWith(board.SELECTORS.getTask)) {
        const id = Number(BigInt("0x" + data.slice(10)));
        return { jsonrpc: "2.0", id: req.id, result: encodeTask(tasks[id]) };
      }
      throw new Error("unexpected call " + data);
    };
    // Deliberately shuffle batch responses.
    const json = Array.isArray(payload) ? payload.map(answer).reverse() : answer(payload);
    return fakeResponse(json);
  };
}

test("loadBoard: pinned block, batched tasks, settled budget recovered from event", async () => {
  const b = await board.loadBoard({
    fetchFn: fakeChain(), rpcUrls: ["https://rpc.example"],
    sleepFn: () => Promise.resolve()
  });
  assert.equal(b.blockNumber, 71060234);
  assert.equal(b.version, "SICEscrow-0.3.0");
  assert.equal(b.nextTaskId, 3);
  assert.equal(b.totalEscrowed, 15000000n);
  assert.equal(b.tasks.length, 2);
  const [settled, open] = b.tasks;
  assert.equal(settled.status, "Accepted");
  assert.equal(settled.amount, 0n);
  assert.equal(settled.originalAmount, 1000000n);
  assert.equal(open.status, "Open");
  assert.equal(open.amount, 15000000n);
  assert.equal(b.originalAmountsRecovered, true);
});

test("loadBoard: log-history failure keeps the board and labels it honestly", async () => {
  const b = await board.loadBoard({
    fetchFn: fakeChain({ logsError: true }), rpcUrls: ["https://rpc.example"],
    sleepFn: () => Promise.resolve()
  });
  assert.equal(b.tasks.length, 2);
  assert.equal(b.tasks[0].originalAmount, null);
  assert.equal(b.originalAmountsRecovered, false);
  assert.match(b.originalAmountsError, /request limit/);
});

test("loadBoard: recovery can be skipped entirely", async () => {
  let logCalls = 0;
  const inner = fakeChain();
  const fetchFn = (url, opts) => {
    if (JSON.parse(opts.body).method === "eth_getLogs") logCalls++;
    return inner(url, opts);
  };
  const b = await board.loadBoard({
    fetchFn, rpcUrls: ["https://rpc.example"],
    recoverOriginalAmounts: false, sleepFn: () => Promise.resolve()
  });
  assert.equal(logCalls, 0);
  assert.equal(b.tasks.length, 2);
});
