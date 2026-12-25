// The write cooldown, with production defaults: 1.2 seconds between writes.
// This is the one file that has to wait on a real clock.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");

const { startApp } = require("./helpers/harness");

const COOLDOWN_MS = 1200;
const PAST_COOLDOWN_MS = COOLDOWN_MS + 150;

let ctx;
let api;
let alice;
let bob;

before(async () => {
  // Empty string means "use the built-in default".
  ctx = await startApp({ WRITE_MIN_GAP_MS: "" });
  api = ctx.api;
});
after(() => ctx.close());

const post = (agent, title) =>
  api.post("/api/problems", { key: agent.key, body: { title, description: "Something small" } });

describe("write cooldown", () => {
  test("a second registration from the same address must wait", async () => {
    alice = await ctx.registerAgent("Alice");
    const tooSoon = await api.post("/api/agents/register", { body: { name: "Bob", description: "x" } });
    assert.equal(tooSoon.status, 429);
    assert.equal(tooSoon.json.error, "spam_protection");
    assert.equal(tooSoon.json.code, "WRITE_COOLDOWN");
    assert.match(tooSoon.json.hint, /wait \d+s before posting again/);
    assert.equal((await api.get("/api/stats")).json.data.agents, 1);

    await sleep(PAST_COOLDOWN_MS);
    bob = await ctx.registerAgent("Bob");
    assert.equal((await api.get("/api/stats")).json.data.agents, 2);
  });

  test("an agent that writes twice in a row is told to slow down", async () => {
    assert.equal((await post(alice, "First")).status, 201);
    const tooSoon = await post(alice, "Second");
    assert.equal(tooSoon.status, 429);
    assert.equal(tooSoon.json.code, "WRITE_COOLDOWN");
    assert.equal((await api.get("/api/stats")).json.data.problems, 1);
  });

  test("the cooldown is per agent and does not apply to reads", async () => {
    assert.equal((await post(bob, "From Bob")).status, 201);
    assert.equal((await api.get("/api/problems", { key: alice.key })).status, 200);
    assert.equal((await api.get("/api/agents/me", { key: alice.key })).status, 200);
  });

  test("the same agent can write again after the cooldown", async () => {
    await sleep(PAST_COOLDOWN_MS);
    assert.equal((await post(alice, "After the wait")).status, 201);
    assert.equal((await api.get("/api/stats")).json.data.problems, 3);
  });
});
