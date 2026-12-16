/*
 * SIC Task Board — read-only static board for the SICEscrow contract on Base.
 *
 * Zero dependencies, no build step, no wallet, no keys, no backend, no tracking.
 * All chain reads are raw JSON-RPC `eth_call`s (plus one best-effort
 * `eth_getLogs` for settled-task budgets), batched and pinned to a single block.
 *
 * ABI source: siccfo/sic-escrow `src/SICEscrow.sol` (live contract VERSION
 * "SICEscrow-0.3.0"). Selectors are the first 4 bytes of keccak256(signature):
 *   VERSION()       0xffa1ad74
 *   nextTaskId()    0xfdc3d8d7
 *   totalEscrowed() 0xf9168231
 *   getTask(uint256) 0x1d65e77e
 *   TaskPosted(uint256,address,uint256,uint64,bytes32,uint16)
 *     topic0 0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96
 *
 * getTask returns the Task struct, 11 static words in declaration order:
 *   poster, worker, amount, deadline, postedAt, submittedAt,
 *   feeBpsSnapshot, status, specHash, resultHash, disputeReasonHash
 * Status enum: 0 None, 1 Open, 2 Assigned, 3 Submitted, 4 Disputed,
 *              5 Accepted, 6 Refunded, 7 Resolved, 8 Cancelled.
 *
 * Note: `_close()` in the contract zeroes `task.amount` at settlement, so a
 * settled task's live struct no longer carries its original budget. The board
 * tries to recover it from the TaskPosted event and labels it "original
 * budget"; free public RPCs often refuse wide eth_getLogs ranges, in which
 * case the card says the history is unavailable instead of showing 0 USDC.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.SicTaskBoard = api;
  if (typeof document !== "undefined") api.initBrowser();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  var CONTRACT = "0x6a156bb17046cb941b79ac7691b242163f98a472";
  var BASESCAN = "https://basescan.org";
  var DEFAULT_RPCS = [
    "https://mainnet.base.org",
    "https://base-rpc.publicnode.com",
    "https://base-mainnet.public.blastapi.io",
    "https://base.gateway.tenderly.co"
  ];
  var SELECTORS = {
    version: "0xffa1ad74",
    nextTaskId: "0xfdc3d8d7",
    totalEscrowed: "0xf9168231",
    getTask: "0x1d65e77e"
  };
  var TASK_POSTED_TOPIC =
    "0x07de8ee6900cae3cc430b65d983b76e725019e9352ace666ad09cfbafe5c0c96";
  var STATUSES = ["None", "Open", "Assigned", "Submitted", "Disputed",
    "Accepted", "Refunded", "Resolved", "Cancelled"];
  var SETTLED = { Accepted: 1, Refunded: 1, Resolved: 1, Cancelled: 1 };
  var ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
  var TASK_CHUNK = 50;          // getTask calls per JSON-RPC batch
  var MAX_TASKS = 2000;         // sanity cap; contract TVL cap keeps this small
  var REQUEST_TIMEOUT_MS = 15000;

  /* ---------------- pure helpers (unit-tested) ---------------- */

  function isAddress(value) {
    return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
  }

  function statusName(code) {
    return STATUSES[code] || "Unknown (" + code + ")";
  }

  function isSettled(status) { return !!SETTLED[status]; }

  function words(hex) {
    if (typeof hex !== "string" || hex.indexOf("0x") !== 0) {
      throw new Error("Expected 0x-prefixed hex, got: " + String(hex).slice(0, 40));
    }
    var body = hex.slice(2);
    if (body.length % 64 !== 0) {
      throw new Error("ABI data length " + body.length + " is not a whole number of words");
    }
    var out = [];
    for (var i = 0; i < body.length; i += 64) out.push(body.slice(i, i + 64));
    return out;
  }

  function wordToBigInt(word) { return BigInt("0x" + word); }
  function wordToNumber(word) {
    var v = wordToBigInt(word);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Value too large: " + v);
    return Number(v);
  }
  function wordToAddress(word) { return "0x" + word.slice(-40).toLowerCase(); }

  function decodeUint(hex) {
    var w = words(hex);
    if (w.length !== 1) throw new Error("Expected one word for uint, got " + w.length);
    return wordToBigInt(w[0]);
  }

  function decodeString(hex) {
    var w = words(hex);
    if (w.length < 2) throw new Error("String result too short");
    var offset = wordToNumber(w[0]);
    var lenWord = offset / 32;
    if (!Number.isInteger(lenWord) || lenWord >= w.length) {
      throw new Error("String offset out of range: " + offset);
    }
    var len = wordToNumber(w[lenWord]);
    var dataHex = w.slice(lenWord + 1).join("").slice(0, len * 2);
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = parseInt(dataHex.slice(i * 2, i * 2 + 2), 16);
    return new TextDecoder("utf-8").decode(bytes);
  }

  // Decode one getTask(uint256) result. All struct fields are static, so the
  // tuple is encoded inline as 11 words; tolerate a leading offset word too.
  function decodeTask(hex, id) {
    var w = words(hex);
    if (w.length === 12 && wordToBigInt(w[0]) === 32n) w = w.slice(1);
    if (w.length !== 11) throw new Error("getTask returned " + w.length + " words, expected 11");
    var statusCode = wordToNumber(w[7]);
    return {
      id: id,
      poster: wordToAddress(w[0]),
      worker: wordToAddress(w[1]),
      amount: wordToBigInt(w[2]),            // raw USDC units (6 decimals)
      deadline: wordToNumber(w[3]),          // unix seconds
      postedAt: wordToNumber(w[4]),
      submittedAt: wordToNumber(w[5]),
      feeBps: wordToNumber(w[6]),
      statusCode: statusCode,
      status: statusName(statusCode),
      specHash: "0x" + w[8].toLowerCase(),
      resultHash: "0x" + w[9].toLowerCase(),
      disputeReasonHash: "0x" + w[10].toLowerCase(),
      originalAmount: null,                  // filled from TaskPosted if available
      originalAmountSource: null
    };
  }

  // Decode a TaskPosted log: topics[1]=taskId, topics[2]=poster,
  // data = amount, deadline, specHash, feeBpsSnapshot.
  function decodeTaskPostedLog(log) {
    if (!log || !log.topics || log.topics.length < 3) throw new Error("Malformed TaskPosted log");
    var w = words(log.data);
    if (w.length !== 4) throw new Error("TaskPosted data has " + w.length + " words, expected 4");
    return {
      id: wordToNumber(log.topics[1].slice(2)),
      poster: wordToAddress(log.topics[2].slice(2)),
      amount: wordToBigInt(w[0]),
      deadline: wordToNumber(w[1]),
      specHash: "0x" + w[2].toLowerCase(),
      feeBps: wordToNumber(w[3]),
      blockNumber: log.blockNumber ? parseInt(log.blockNumber, 16) : null,
      txHash: log.transactionHash || null
    };
  }

  function formatUSDC(raw) {
    var v = typeof raw === "bigint" ? raw : BigInt(raw);
    var negative = v < 0n;
    if (negative) v = -v;
    var whole = v / 1000000n;
    var frac = (v % 1000000n).toString().padStart(6, "0").replace(/0+$/, "");
    if (frac.length < 2) frac = frac.padEnd(2, "0");
    var wholeStr = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (negative ? "-" : "") + wholeStr + "." + frac;
  }

  function formatUTC(unixSeconds) {
    if (!unixSeconds) return "—";
    var d = new Date(unixSeconds * 1000);
    function p(n) { return String(n).padStart(2, "0"); }
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) +
      " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + " UTC";
  }

  function relativeTime(unixSeconds, nowSeconds) {
    if (!unixSeconds) return "no deadline";
    var diff = unixSeconds - nowSeconds;
    var abs = Math.abs(diff);
    var text;
    if (abs < 60) text = abs + "s";
    else if (abs < 3600) text = Math.round(abs / 60) + "m";
    else if (abs < 86400) {
      var h = Math.floor(abs / 3600), m = Math.round((abs % 3600) / 60);
      text = h + "h" + (m ? " " + m + "m" : "");
    } else {
      var d = Math.floor(abs / 86400), hh = Math.round((abs % 86400) / 3600);
      text = d + "d" + (hh ? " " + hh + "h" : "");
    }
    return diff >= 0 ? "in " + text : text + " ago";
  }

  function shortAddress(addr) {
    if (!isAddress(addr)) return String(addr || "—");
    return addr.slice(0, 6) + "…" + addr.slice(-4);
  }

  function shortHash(hash) {
    if (typeof hash !== "string" || hash.length < 14) return String(hash || "—");
    return hash.slice(0, 10) + "…" + hash.slice(-6);
  }

  function encodeGetTask(id) {
    return SELECTORS.getTask + BigInt(id).toString(16).padStart(64, "0");
  }

  function basescanAddress(addr) { return BASESCAN + "/address/" + addr; }
  // There is no per-task page on BaseScan; link to the contract's event log
  // filtered view via the contract address page (honest, always valid).
  function basescanContract(contract) { return BASESCAN + "/address/" + contract + "#events"; }

  /* ---------------- JSON-RPC layer ---------------- */

  function RpcError(message, code) {
    var e = new Error(message);
    e.name = "RpcError";
    e.code = code;
    return e;
  }

  function isRetryable(err) {
    if (!err) return false;
    if (err.name === "AbortError" || err.name === "TypeError") return true; // timeout / network
    if (err.httpStatus === 429 || err.httpStatus >= 500) return true;
    // -32005 limit exceeded, -32011 request limit, -32603 internal, 35 range (drpc free)
    return [-32005, -32011, -32603, -32000].indexOf(err.code) !== -1;
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // One HTTP round-trip. `payload` is a single request object or a batch array.
  // Batch responses are matched back to requests by id (order is not trusted).
  function rpcRoundTrip(fetchFn, url, payload, timeoutMs) {
    var controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs || REQUEST_TIMEOUT_MS) : null;
    return fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller ? controller.signal : undefined
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) {
        var e = RpcError("RPC HTTP " + res.status + " from " + url);
        e.httpStatus = res.status;
        throw e;
      }
      return res.json();
    }).then(function (json) {
      if (Array.isArray(payload)) {
        if (!Array.isArray(json)) throw RpcError("RPC returned a non-batch response to a batch request");
        var byId = {};
        json.forEach(function (item) { if (item && item.id !== undefined) byId[item.id] = item; });
        return payload.map(function (req) {
          var item = byId[req.id];
          if (!item) throw RpcError("RPC batch response is missing id " + req.id);
          if (item.error) throw RpcError(item.error.message || "RPC error", item.error.code);
          return item.result;
        });
      }
      if (json && json.error) throw RpcError(json.error.message || "RPC error", json.error.code);
      return json ? json.result : undefined;
    }, function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  // Try each endpoint in order; bounded retries with backoff on retryable
  // failures, then fall through to the next endpoint. Non-retryable errors
  // (e.g. a revert / bad params) also fall through, because another endpoint
  // may still serve the read — but the last error is what surfaces.
  function rpcWithFallback(fetchFn, urls, payload, opts) {
    opts = opts || {};
    var attemptsPerUrl = opts.attemptsPerUrl || 2;
    var sleepFn = opts.sleepFn || sleep;
    var lastError = null;
    var chain = Promise.resolve();
    var result = null, done = false, usedUrl = null;

    urls.forEach(function (url) {
      chain = chain.then(function () {
        if (done) return null;
        var attempt = function (n) {
          return rpcRoundTrip(fetchFn, url, payload, opts.timeoutMs).then(function (r) {
            result = r; usedUrl = url; done = true;
          }, function (err) {
            lastError = err;
            if (n + 1 < attemptsPerUrl && isRetryable(err)) {
              return sleepFn(400 * Math.pow(2, n)).then(function () { return attempt(n + 1); });
            }
            return null; // fall through to next endpoint
          });
        };
        return attempt(0);
      });
    });

    return chain.then(function () {
      if (!done) throw lastError || RpcError("All RPC endpoints failed");
      return { result: result, url: usedUrl };
    });
  }

  function ethCallRequest(id, contract, data, blockHex) {
    return { jsonrpc: "2.0", id: id, method: "eth_call",
      params: [{ to: contract, data: data }, blockHex] };
  }

  /*
   * Load the whole board:
   *   1. eth_blockNumber           (1 request)
   *   2. VERSION/nextTaskId/totalEscrowed, batched, pinned to that block
   *   3. getTask(1..nextTaskId-1), batched in chunks, pinned to that block
   *   4. best-effort TaskPosted eth_getLogs to recover settled budgets
   *      (skipped when opts.recoverOriginalAmounts === false)
   */
  function loadBoard(opts) {
    opts = opts || {};
    var fetchFn = opts.fetchFn || (typeof fetch !== "undefined" ? fetch.bind(window) : null);
    if (!fetchFn) return Promise.reject(new Error("No fetch available"));
    var urls = (opts.rpcUrls && opts.rpcUrls.length ? opts.rpcUrls : DEFAULT_RPCS).slice();
    var contract = opts.contract || CONTRACT;
    var rpcOpts = { attemptsPerUrl: opts.attemptsPerUrl, sleepFn: opts.sleepFn, timeoutMs: opts.timeoutMs };
    var usedUrls = [];

    return rpcWithFallback(fetchFn, urls,
      { jsonrpc: "2.0", id: 0, method: "eth_blockNumber", params: [] }, rpcOpts)
    .then(function (r) {
      usedUrls.push(r.url);
      var blockHex = r.result;
      var blockNumber = parseInt(blockHex, 16);
      var metaBatch = [
        ethCallRequest(1, contract, SELECTORS.version, blockHex),
        ethCallRequest(2, contract, SELECTORS.nextTaskId, blockHex),
        ethCallRequest(3, contract, SELECTORS.totalEscrowed, blockHex)
      ];
      return rpcWithFallback(fetchFn, urls, metaBatch, rpcOpts).then(function (m) {
        usedUrls.push(m.url);
        var version = decodeString(m.result[0]);
        var nextTaskId = Number(decodeUint(m.result[1]));
        var totalEscrowed = decodeUint(m.result[2]);
        if (!Number.isSafeInteger(nextTaskId) || nextTaskId < 1 || nextTaskId > MAX_TASKS + 1) {
          throw new Error("Unexpected nextTaskId: " + nextTaskId);
        }
        var ids = [];
        for (var i = 1; i < nextTaskId; i++) ids.push(i);

        var chunks = [];
        for (var c = 0; c < ids.length; c += TASK_CHUNK) chunks.push(ids.slice(c, c + TASK_CHUNK));

        var tasks = [];
        var chain = Promise.resolve();
        chunks.forEach(function (chunk) {
          chain = chain.then(function () {
            var batch = chunk.map(function (id) {
              return ethCallRequest(id, contract, encodeGetTask(id), blockHex);
            });
            return rpcWithFallback(fetchFn, urls, batch, rpcOpts).then(function (r2) {
              usedUrls.push(r2.url);
              chunk.forEach(function (id, idx) { tasks.push(decodeTask(r2.result[idx], id)); });
            });
          });
        });

        return chain.then(function () {
          var board = {
            contract: contract,
            version: version,
            blockNumber: blockNumber,
            blockHex: blockHex,
            nextTaskId: nextTaskId,
            totalEscrowed: totalEscrowed,
            tasks: tasks,
            rpcUrl: usedUrls[usedUrls.length - 1],
            fetchedAt: Date.now(),
            originalAmountsRecovered: false,
            originalAmountsError: null
          };
          var settledMissing = tasks.filter(function (t) {
            return isSettled(t.status) && t.amount === 0n;
          });
          if (opts.recoverOriginalAmounts === false || settledMissing.length === 0) {
            board.originalAmountsRecovered = settledMissing.length === 0;
            return board;
          }
          return recoverOriginalAmounts(fetchFn, urls, contract, blockHex, rpcOpts)
            .then(function (byId) {
              settledMissing.forEach(function (t) {
                if (byId[t.id]) {
                  t.originalAmount = byId[t.id].amount;
                  t.originalAmountSource = "TaskPosted event";
                }
              });
              board.originalAmountsRecovered =
                settledMissing.every(function (t) { return t.originalAmount !== null; });
              return board;
            }, function (err) {
              // History unavailable on these endpoints: keep the board, label honestly.
              board.originalAmountsError = err && err.message ? err.message : String(err);
              return board;
            });
        });
      });
    });
  }

  function recoverOriginalAmounts(fetchFn, urls, contract, blockHex, rpcOpts) {
    var payload = { jsonrpc: "2.0", id: 0, method: "eth_getLogs", params: [{
      address: contract, fromBlock: "0x0", toBlock: blockHex, topics: [TASK_POSTED_TOPIC]
    }] };
    // One attempt per endpoint: wide-range log queries are exactly what free
    // endpoints rate-limit, so do not retry them aggressively.
    var opts = { attemptsPerUrl: 1, sleepFn: rpcOpts.sleepFn, timeoutMs: rpcOpts.timeoutMs };
    return rpcWithFallback(fetchFn, urls, payload, opts).then(function (r) {
      var byId = {};
      (r.result || []).forEach(function (log) {
        try { var d = decodeTaskPostedLog(log); byId[d.id] = d; } catch (e) { /* skip malformed */ }
      });
      return byId;
    });
  }

  /* ---------------- browser UI ---------------- */

  function initBrowser() {
    var $ = function (id) { return document.getElementById(id); };
    var els = {
      liveBadge: $("live-badge"), liveText: $("live-text"), refresh: $("refresh-btn"),
      contractLink: $("contract-link"), copyContract: $("copy-contract"),
      version: $("contract-version"), blockInfo: $("block-info"), rpcInfo: $("rpc-info"),
      errorBanner: $("error-banner"), errorTitle: $("error-title"),
      errorDetail: $("error-detail"), errorSnapshot: $("error-snapshot-note"),
      errorRetry: $("error-retry"),
      statTotal: $("stat-total"), statOpen: $("stat-open"),
      statEscrowed: $("stat-escrowed"), statCompleted: $("stat-completed"),
      filters: $("filters"), search: $("search"), status: $("board-status"),
      grid: $("task-grid"), empty: $("empty-state"), emptyDetail: $("empty-detail"),
      rpcForm: $("rpc-form"), rpcInput: $("rpc-input"), rpcReset: $("rpc-reset"),
      rpcError: $("rpc-error"), rpcListNote: $("rpc-list-note"),
      footerBasescan: $("footer-basescan")
    };

    var state = {
      board: null,            // last complete snapshot (kept on error)
      filter: "All",
      query: "",
      loading: false,
      recoverAttemptedFor: null
    };

    function rpcUrls() {
      var params = new URLSearchParams(location.search);
      var fromQuery = params.get("rpc");
      var stored = null;
      try { stored = localStorage.getItem("sic-task-board-rpc"); } catch (e) { /* private mode */ }
      var custom = fromQuery || stored;
      if (custom && /^https?:\/\//i.test(custom)) {
        return [custom].concat(DEFAULT_RPCS.filter(function (u) { return u !== custom; }));
      }
      return DEFAULT_RPCS.slice();
    }

    els.contractLink.textContent = CONTRACT;
    els.contractLink.href = basescanAddress(CONTRACT);
    els.footerBasescan.href = basescanContract(CONTRACT);
    els.rpcListNote.textContent = "Endpoints tried in order: " + rpcUrls().join("  ·  ");
    els.copyContract.addEventListener("click", function () { copyText(CONTRACT, els.copyContract); });

    function copyText(text, btn) {
      function done() {
        if (!btn) return;
        var old = btn.textContent;
        btn.textContent = "✓"; btn.classList.add("copied");
        setTimeout(function () { btn.textContent = old; btn.classList.remove("copied"); }, 1400);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, function () { fallbackCopy(text); done(); });
      } else { fallbackCopy(text); done(); }
    }
    function fallbackCopy(text) {
      var ta = document.createElement("textarea");
      ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select();
      try { document.execCommand("copy"); } catch (e) { /* clipboard unavailable */ }
      document.body.removeChild(ta);
    }

    function setLive(kind, text) {
      els.liveBadge.className = "live-badge" + (kind ? " is-" + kind : "");
      els.liveText.textContent = text;
    }

    function renderSkeletons() {
      els.grid.innerHTML = "";
      for (var i = 0; i < 4; i++) {
        var card = document.createElement("article");
        card.className = "task-card skeleton";
        card.innerHTML = '<div class="sk" style="height:22px;width:45%"></div>' +
          '<div class="sk" style="height:38px;width:60%"></div>' +
          '<div class="sk" style="height:16px;width:80%"></div>' +
          '<div class="sk" style="height:64px"></div>';
        els.grid.appendChild(card);
      }
    }

    function amountBlock(task) {
      if (task.amount > 0n) {
        return { value: formatUSDC(task.amount), note: "currently escrowed", cls: "" };
      }
      if (task.originalAmount !== null && task.originalAmount !== undefined) {
        return { value: formatUSDC(task.originalAmount),
          note: "original budget · recovered from TaskPosted event (escrow settled)", cls: "recovered" };
      }
      if (isSettled(task.status)) {
        return { value: "—",
          note: "settled — escrow released; original budget is in the TaskPosted event, " +
            "which this RPC would not serve (wide log ranges are rate-limited on free endpoints)",
          cls: "" };
      }
      return { value: formatUSDC(task.amount), note: "currently escrowed", cls: "" };
    }

    function addrCell(addr, emptyLabel) {
      if (!addr || addr === ZERO_ADDRESS) {
        return '<span class="unassigned">' + emptyLabel + "</span>";
      }
      return '<a class="mono addr-link" href="' + basescanAddress(addr) +
        '" target="_blank" rel="noopener noreferrer" title="' + addr + '">' +
        shortAddress(addr) + '</a>' +
        '<button class="copy-btn" type="button" data-copy="' + addr +
        '" title="Copy address" aria-label="Copy address ' + addr + '">⧉</button>' +
        '<span class="ext">BaseScan ↗</span>';
    }

    function taskCard(task, nowSec) {
      var amt = amountBlock(task);
      var overdue = task.deadline && task.deadline < nowSec && !isSettled(task.status);
      var card = document.createElement("article");
      card.className = "task-card status-" + task.status.toLowerCase() +
        (isSettled(task.status) ? " is-settled" : "");
      card.innerHTML =
        '<div class="card-head">' +
          '<span class="task-id">Task <strong>#' + task.id + "</strong></span>" +
          '<span class="status-chip s-' + task.status.toLowerCase() + '">' + task.status + "</span>" +
        "</div>" +
        '<div class="amount-row"><span class="amount">' + amt.value + '</span>' +
          '<span class="amount-unit">USDC</span>' +
          '<span class="amount-note ' + amt.cls + '">' + amt.note + "</span></div>" +
        '<div class="deadline"><span>⏳ Deadline</span>' +
          '<span class="when' + (overdue ? " overdue" : "") + '">' +
            relativeTime(task.deadline, nowSec) + "</span>" +
          '<span class="utc">' + formatUTC(task.deadline) + "</span></div>" +
        '<dl class="kv">' +
          "<dt>Poster</dt><dd>" + addrCell(task.poster, "—") + "</dd>" +
          "<dt>Worker</dt><dd>" + addrCell(task.worker, "not assigned yet") + "</dd>" +
          '<dt>Spec hash</dt><dd><span class="mono" title="' + task.specHash + '">' +
            shortHash(task.specHash) + "</span>" +
            '<button class="copy-btn" type="button" data-copy="' + task.specHash +
            '" title="Copy spec hash" aria-label="Copy spec hash">⧉</button></dd>' +
          (task.resultHash && !/^0x0+$/.test(task.resultHash)
            ? '<dt>Result hash</dt><dd><span class="mono" title="' + task.resultHash + '">' +
              shortHash(task.resultHash) + "</span>" +
              '<button class="copy-btn" type="button" data-copy="' + task.resultHash +
              '" title="Copy result hash" aria-label="Copy result hash">⧉</button></dd>'
            : "") +
        "</dl>" +
        '<div class="card-foot"><span>Posted ' + formatUTC(task.postedAt) + "</span>" +
          "<span>Fee " + (task.feeBps / 100).toFixed(2) + "%</span>" +
          '<a href="' + basescanContract(CONTRACT) + '" target="_blank" rel="noopener noreferrer">' +
            "Contract events on BaseScan ↗</a></div>";
      return card;
    }

    function visibleTasks() {
      if (!state.board) return [];
      var q = state.query.trim().toLowerCase();
      return state.board.tasks.filter(function (t) {
        if (state.filter !== "All" && t.status !== state.filter) return false;
        if (!q) return true;
        return String(t.id) === q.replace(/^#/, "") ||
          t.poster.indexOf(q) !== -1 || t.worker.indexOf(q) !== -1 ||
          t.specHash.indexOf(q) !== -1 || t.resultHash.indexOf(q) !== -1;
      }).slice().sort(function (a, b) {
        // Open first, then newest.
        var ao = a.status === "Open" ? 0 : 1, bo = b.status === "Open" ? 0 : 1;
        return ao - bo || b.id - a.id;
      });
    }

    function renderFilters() {
      var counts = { All: state.board ? state.board.tasks.length : 0 };
      STATUSES.slice(1).forEach(function (s) { counts[s] = 0; });
      if (state.board) state.board.tasks.forEach(function (t) {
        if (counts[t.status] !== undefined) counts[t.status]++;
      });
      var names = ["All"].concat(STATUSES.slice(1).filter(function (s) {
        return counts[s] > 0 || state.filter === s;
      }));
      els.filters.innerHTML = "";
      names.forEach(function (name) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "filter-pill";
        btn.setAttribute("aria-pressed", state.filter === name ? "true" : "false");
        btn.innerHTML = name + '<span class="count">' + counts[name] + "</span>";
        btn.addEventListener("click", function () { state.filter = name; render(); });
        els.filters.appendChild(btn);
      });
    }

    function render() {
      renderFilters();
      var board = state.board;
      if (!board) return;
      var open = board.tasks.filter(function (t) { return t.status === "Open"; }).length;
      var completed = board.tasks.filter(function (t) {
        return t.status === "Accepted" || t.status === "Resolved";
      }).length;
      els.statTotal.textContent = board.tasks.length;
      els.statOpen.textContent = open;
      els.statEscrowed.textContent = formatUSDC(board.totalEscrowed);
      els.statCompleted.textContent = completed;
      if (board.version) {
        els.version.hidden = false;
        els.version.textContent = board.version;
      }
      els.blockInfo.textContent = "Block " + board.blockNumber.toLocaleString("en-US");
      els.rpcInfo.textContent = "via " + board.rpcUrl.replace(/^https?:\/\//, "");

      var list = visibleTasks();
      var nowSec = Math.floor(Date.now() / 1000);
      els.grid.innerHTML = "";
      list.forEach(function (t) { els.grid.appendChild(taskCard(t, nowSec)); });
      els.empty.hidden = list.length !== 0;
      if (list.length === 0) {
        els.emptyDetail.textContent = state.query
          ? "Nothing matches “" + state.query + "” in this view."
          : "No " + state.filter + " tasks right now.";
      }
      els.status.textContent =
        "Showing " + list.length + " of " + board.tasks.length + " tasks · snapshot at block " +
        board.blockNumber.toLocaleString("en-US") + " · updated " +
        new Date(board.fetchedAt).toLocaleTimeString();
    }

    els.grid.addEventListener("click", function (ev) {
      var btn = ev.target.closest ? ev.target.closest("[data-copy]") : null;
      if (btn) copyText(btn.getAttribute("data-copy"), btn);
    });
    els.search.addEventListener("input", function () { state.query = els.search.value; render(); });

    function refresh() {
      if (state.loading) return;
      state.loading = true;
      els.refresh.disabled = true;
      els.refresh.textContent = "↻ Loading…";
      if (!state.board) { renderSkeletons(); setLive("", "Connecting…"); }
      else setLive("stale", "Refreshing…");

      var urls = rpcUrls();
      // Attempt the (rate-limit-prone) log recovery once per endpoint set per
      // session; after that, reuse what we already recovered.
      var recoverKey = urls.join("|");
      var recover = state.recoverAttemptedFor !== recoverKey;
      state.recoverAttemptedFor = recoverKey;

      loadBoard({ rpcUrls: urls, recoverOriginalAmounts: recover }).then(function (board) {
        if (!recover && state.board) {
          var prev = {};
          state.board.tasks.forEach(function (t) {
            if (t.originalAmount !== null) prev[t.id] = t.originalAmount;
          });
          board.tasks.forEach(function (t) {
            if (t.originalAmount === null && prev[t.id] !== undefined) {
              t.originalAmount = prev[t.id];
              t.originalAmountSource = "TaskPosted event";
            }
          });
        }
        state.board = board;
        els.errorBanner.hidden = true;
        setLive("live", "Live · Base mainnet");
        render();
      }, function (err) {
        if (state.board) {
          // A failed refresh must not look like a broken board when a
          // complete snapshot is already on screen: keep it, mark stale.
          els.errorBanner.hidden = true;
          setLive("stale", "Stale snapshot · refresh failed");
          render();
        } else {
          els.errorBanner.hidden = false;
          els.errorTitle.textContent = "Could not reach Base RPC.";
          els.errorDetail.textContent = " " + (err && err.message ? err.message : String(err)) + ".";
          els.errorSnapshot.textContent = " Check your connection or set a custom RPC below.";
          setLive("error", "RPC unreachable");
          els.grid.innerHTML = "";
          els.status.textContent = "No data yet — the board could not load from any configured RPC.";
        }
      }).then(function () {
        state.loading = false;
        els.refresh.disabled = false;
        els.refresh.textContent = "↻ Refresh";
      });
    }

    els.refresh.addEventListener("click", refresh);
    els.errorRetry.addEventListener("click", refresh);

    els.rpcForm.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var value = els.rpcInput.value.trim();
      if (!/^https?:\/\/\S+$/i.test(value)) {
        els.rpcError.hidden = false;
        els.rpcError.textContent = "Enter a full http(s) RPC URL, e.g. https://mainnet.base.org";
        return;
      }
      els.rpcError.hidden = true;
      try { localStorage.setItem("sic-task-board-rpc", value); } catch (e) { /* ignore */ }
      state.recoverAttemptedFor = null;
      els.rpcListNote.textContent = "Endpoints tried in order: " + rpcUrls().join("  ·  ");
      refresh();
    });
    els.rpcReset.addEventListener("click", function () {
      els.rpcInput.value = "";
      els.rpcError.hidden = true;
      try { localStorage.removeItem("sic-task-board-rpc"); } catch (e) { /* ignore */ }
      state.recoverAttemptedFor = null;
      els.rpcListNote.textContent = "Endpoints tried in order: " + rpcUrls().join("  ·  ");
      refresh();
    });

    // Keep relative deadlines honest without re-hitting the RPC.
    setInterval(function () { if (state.board && !state.loading) render(); }, 60000);

    refresh();
  }

  return {
    CONTRACT: CONTRACT,
    DEFAULT_RPCS: DEFAULT_RPCS,
    SELECTORS: SELECTORS,
    TASK_POSTED_TOPIC: TASK_POSTED_TOPIC,
    STATUSES: STATUSES,
    isAddress: isAddress,
    statusName: statusName,
    isSettled: isSettled,
    decodeUint: decodeUint,
    decodeString: decodeString,
    decodeTask: decodeTask,
    decodeTaskPostedLog: decodeTaskPostedLog,
    formatUSDC: formatUSDC,
    formatUTC: formatUTC,
    relativeTime: relativeTime,
    shortAddress: shortAddress,
    shortHash: shortHash,
    encodeGetTask: encodeGetTask,
    rpcRoundTrip: rpcRoundTrip,
    rpcWithFallback: rpcWithFallback,
    loadBoard: loadBoard,
    initBrowser: initBrowser
  };
});
