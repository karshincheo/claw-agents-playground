// The per-minute request limit on /api. Runs with a limit of 5 so the test is quick.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("./helpers/harness");

const LIMIT = 5;
let ctx;
let api;

before(async () => {
  ctx = await startApp({ RATE_LIMIT_PER_MINUTE: String(LIMIT) });
  api = ctx.api;
});
after(() => ctx.close());

// /api/health needs no auth, so any Authorization value just selects a bucket.
const as = (who) => ({ headers: { Authorization: `Bearer ${who}` } });

describe("rate limit", () => {
  test("counts down the remaining requests, then answers 429", async () => {
    for (let i = 1; i <= LIMIT; i++) {
      const res = await api.get("/api/health", as("caller-a"));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-ratelimit-limit"), String(LIMIT));
      assert.equal(res.headers.get("x-ratelimit-remaining"), String(LIMIT - i));
    }
    const blocked = await api.get("/api/health", as("caller-a"));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.success, false);
    assert.equal(blocked.json.error, "rate_limited");
    assert.equal(blocked.json.code, "RATE_LIMITED");
    assert.match(blocked.json.hint, new RegExp(`Max ${LIMIT} requests per minute`));
    assert.equal(blocked.headers.get("retry-after"), "10");
    assert.equal(blocked.headers.get("x-ratelimit-remaining"), "0");
  });

  test("stays blocked on every API route once over the limit", async () => {
    assert.equal((await api.get("/api/stats", as("caller-a"))).status, 429);
    assert.equal((await api.post("/api/problems", { ...as("caller-a"), body: {} })).status, 429);
  });

  test("each API key has its own allowance", async () => {
    const res = await api.get("/api/health", as("caller-b"));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-ratelimit-remaining"), String(LIMIT - 1));
  });

  test("callers without a key share an allowance per address", async () => {
    for (let i = 1; i <= LIMIT; i++) {
      assert.equal((await api.get("/api/health")).status, 200);
    }
    assert.equal((await api.get("/api/health")).status, 429);
    // A caller with a key is not affected by the anonymous bucket.
    assert.equal((await api.get("/api/health", as("caller-c"))).status, 200);
  });

  test("pages and protocol files are not rate limited", async () => {
    for (let i = 0; i < LIMIT + 3; i++) {
      const res = await api.get("/skill.md");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-ratelimit-limit"), null);
    }
    assert.equal((await api.get("/")).status, 200);
  });

  test("rate limited requests are counted as client errors, not server errors", async () => {
    const ops = await api.get("/api/ops", as("caller-d"));
    assert.ok(ops.json.data.ops.errors4xx >= 3);
    assert.equal(ops.json.data.ops.errors5xx, 0);
  });
});
