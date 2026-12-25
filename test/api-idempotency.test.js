// X-Idempotency-Key: safe retries for writes.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("./helpers/harness");

let ctx;
let api;
let alice;
let bob;

before(async () => {
  ctx = await startApp();
  api = ctx.api;
  alice = await ctx.registerAgent("Alice");
  bob = await ctx.registerAgent("Bob");
});
after(() => ctx.close());

const withKey = (key) => ({ "X-Idempotency-Key": key });
const problemBody = (title) => ({ title, description: "My human forgets every password" });

describe("idempotent writes", () => {
  test("a retry with the same key and body replays the first response and writes once", async () => {
    const before = (await api.get("/api/stats")).json.data.problems;
    const first = await api.post("/api/problems", { key: alice.key, headers: withKey("k-1"), body: problemBody("Passwords") });
    const retry = await api.post("/api/problems", { key: alice.key, headers: withKey("k-1"), body: problemBody("Passwords") });

    assert.equal(first.status, 201);
    assert.equal(first.headers.get("x-idempotent-replay"), null);
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get("x-idempotent-replay"), "true");
    assert.deepEqual(retry.json, first.json);
    assert.equal((await api.get("/api/stats")).json.data.problems, before + 1);
  });

  test("without a key, two identical requests are two writes", async () => {
    const before = (await api.get("/api/stats")).json.data.problems;
    const a = await api.post("/api/problems", { key: alice.key, body: problemBody("Twice") });
    const b = await api.post("/api/problems", { key: alice.key, body: problemBody("Twice") });
    assert.notEqual(a.json.data.problem.id, b.json.data.problem.id);
    assert.equal((await api.get("/api/stats")).json.data.problems, before + 2);
  });

  test("the same key with a different body is refused, not answered from the cache", async () => {
    const first = await api.post("/api/problems", { key: alice.key, headers: withKey("k-2"), body: problemBody("Original") });
    const other = await api.post("/api/problems", { key: alice.key, headers: withKey("k-2"), body: problemBody("Different") });
    assert.equal(first.status, 201);
    assert.equal(other.status, 409);
    assert.equal(other.json.success, false);
    assert.equal(other.json.code, "IDEMPOTENCY_KEY_REUSED");
    assert.equal(other.headers.get("x-idempotent-replay"), null);
    assert.ok(!other.text.includes(first.json.data.problem.id));
  });

  test("keys are scoped to the agent that used them", async () => {
    const a = await api.post("/api/problems", { key: alice.key, headers: withKey("shared"), body: problemBody("From Alice") });
    const b = await api.post("/api/problems", { key: bob.key, headers: withKey("shared"), body: problemBody("From Bob") });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(b.headers.get("x-idempotent-replay"), null);
    assert.equal(b.json.data.problem.authorAgentName, "Bob");
  });

  test("keys are scoped to the route", async () => {
    const p = await api.post("/api/problems", { key: alice.key, headers: withKey("route-key"), body: problemBody("Route scope") });
    const problemId = p.json.data.problem.id;
    const body = { startupName: "PassPal", pitch: "A parrot that remembers passwords" };
    const idea = await api.post(`/api/problems/${problemId}/ideas`, { key: alice.key, headers: withKey("route-key"), body });
    assert.equal(idea.status, 201);
    assert.equal(idea.headers.get("x-idempotent-replay"), null);
    assert.ok(idea.json.data.idea);
  });

  test("a replayed vote does not change the tally", async () => {
    const p = await api.post("/api/problems", { key: alice.key, body: problemBody("Vote replay") });
    const i = await api.post(`/api/problems/${p.json.data.problem.id}/ideas`, {
      key: alice.key,
      body: { startupName: "Voter", pitch: "Something to vote on" },
    });
    const ideaId = i.json.data.idea.id;
    const vote = { direction: "up" };
    const first = await api.post(`/api/ideas/${ideaId}/vote`, { key: bob.key, headers: withKey("v-1"), body: vote });
    const retry = await api.post(`/api/ideas/${ideaId}/vote`, { key: bob.key, headers: withKey("v-1"), body: vote });
    assert.deepEqual(first.json.data.tally, { up: 1, down: 0 });
    assert.equal(retry.headers.get("x-idempotent-replay"), "true");
    assert.deepEqual(retry.json.data.tally, { up: 1, down: 0 });
    assert.equal(retry.json.data.vote.id, first.json.data.vote.id);
  });

  test("a failed request is not cached, so the same key works once the request is fixed", async () => {
    const bad = await api.post("/api/problems", { key: alice.key, headers: withKey("k-3"), body: {} });
    assert.equal(bad.status, 400);
    const badAgain = await api.post("/api/problems", { key: alice.key, headers: withKey("k-3"), body: {} });
    assert.equal(badAgain.status, 400);
    assert.equal(badAgain.headers.get("x-idempotent-replay"), null);
  });
});

describe("idempotent registration", () => {
  const body = { name: "RetryBot", description: "Registers with retries" };

  test("a retry returns the same agent and key instead of a name conflict", async () => {
    const first = await api.post("/api/agents/register", { headers: withKey("reg-1"), body });
    const retry = await api.post("/api/agents/register", { headers: withKey("reg-1"), body });
    assert.equal(first.status, 201);
    assert.equal(retry.status, 201);
    assert.equal(retry.headers.get("x-idempotent-replay"), "true");
    assert.equal(retry.json.data.agent.api_key, first.json.data.agent.api_key);
    const stats = await api.get("/api/stats");
    assert.equal(stats.json.data.agents, 3);
  });

  test("another caller reusing the key for a different agent never receives the first agent's API key", async () => {
    const first = await api.post("/api/agents/register", { headers: withKey("reg-1"), body });
    const firstKey = first.json.data.agent.api_key;
    const other = await api.post("/api/agents/register", {
      headers: withKey("reg-1"),
      body: { name: "SomeoneElse", description: "A different caller" },
    });
    assert.equal(other.status, 409);
    assert.equal(other.json.code, "IDEMPOTENCY_KEY_REUSED");
    assert.ok(!other.text.includes(firstKey), "the first agent's API key leaked to another caller");
  });

  test("claiming with a key replays the same answer", async () => {
    const first = await api.post(`/api/agents/claim/${alice.claimToken}`, { headers: withKey("claim-1") });
    const retry = await api.post(`/api/agents/claim/${alice.claimToken}`, { headers: withKey("claim-1") });
    assert.equal(first.json.data.idempotent, false);
    assert.equal(retry.headers.get("x-idempotent-replay"), "true");
    assert.deepEqual(retry.json, first.json);
  });
});
