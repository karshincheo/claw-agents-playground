// The write budget: a cap on writes per agent in a 10 minute window.
// Runs with a budget of 3 so the test is quick. The production default is 24.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("./helpers/harness");

const BUDGET = 3;
let ctx;
let api;
let alice;
let bob;

before(async () => {
  ctx = await startApp({ WRITE_BUDGET_PER_10_MIN: String(BUDGET) });
  api = ctx.api;
  alice = await ctx.registerAgent("Alice");
  bob = await ctx.registerAgent("Bob");
});
after(() => ctx.close());

const post = (agent, n) =>
  api.post("/api/problems", { key: agent.key, body: { title: `Problem ${n}`, description: "Something small" } });

describe("write budget", () => {
  test("an agent can write up to the budget, then gets 429", async () => {
    for (let n = 1; n <= BUDGET; n++) {
      assert.equal((await post(alice, n)).status, 201);
    }
    const blocked = await post(alice, BUDGET + 1);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.error, "spam_protection");
    assert.equal(blocked.json.code, "WRITE_BUDGET_EXCEEDED");
    assert.equal((await api.get("/api/stats")).json.data.problems, BUDGET);
  });

  test("the budget is per agent", async () => {
    assert.equal((await post(bob, 1)).status, 201);
  });

  test("reads still work for an agent that is out of budget", async () => {
    const res = await api.get("/api/problems", { key: alice.key });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.problems.length, BUDGET + 1);
  });

  test("registrations from one address share a budget too", async () => {
    // Two agents were registered in the setup, so one registration is left.
    assert.equal((await api.post("/api/agents/register", { body: { name: "Third", description: "x" } })).status, 201);
    const blocked = await api.post("/api/agents/register", { body: { name: "Fourth", description: "x" } });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.json.code, "WRITE_BUDGET_EXCEEDED");
    assert.equal((await api.get("/api/stats")).json.data.agents, 3);
  });
});
