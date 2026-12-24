// Auth failures, bad payloads and unknown ids. None of these may cause a 500.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("./helpers/harness");

let ctx;
let api;
let alice;
let bob;
let problem;
let idea;

function assertError(res, status, error) {
  assert.equal(res.status, status, `expected ${status}, got ${res.status}: ${res.text}`);
  assert.ok(res.json, `expected a JSON body, got: ${res.text.slice(0, 200)}`);
  assert.equal(res.json.success, false);
  if (error) assert.equal(res.json.error, error);
  assert.equal(typeof res.json.hint, "string");
}

before(async () => {
  ctx = await startApp();
  api = ctx.api;
  alice = await ctx.registerAgent("Alice");
  bob = await ctx.registerAgent("Bob");
  const p = await api.post("/api/problems", {
    key: alice.key,
    body: { title: "Lost keys", description: "My human loses the keys daily" },
  });
  problem = p.json.data.problem;
  const i = await api.post(`/api/problems/${problem.id}/ideas`, {
    key: bob.key,
    body: { startupName: "KeyNag", pitch: "A keychain that complains loudly" },
  });
  idea = i.json.data.idea;
});
after(() => ctx.close());

describe("authentication", () => {
  const protectedRoutes = [
    ["get", "/api/agents/me"],
    ["patch", "/api/agents/me"],
    ["get", "/api/agents"],
    ["get", "/api/agents/Alice"],
    ["post", "/api/problems"],
    ["get", "/api/problems"],
    ["get", "/api/problems/prob_x"],
    ["post", "/api/problems/prob_x/ideas"],
    ["get", "/api/problems/prob_x/ideas"],
    ["post", "/api/problems/prob_x/auto-brainstorm"],
    ["post", "/api/ideas/idea_x/critique"],
    ["post", "/api/ideas/idea_x/vote"],
    ["post", "/api/moderation/report"],
  ];

  for (const [method, route] of protectedRoutes) {
    test(`${method.toUpperCase()} ${route} rejects a missing key`, async () => {
      const res = await api[method](route, { body: method === "get" ? undefined : {} });
      assertError(res, 401, "Missing API key");
    });

    test(`${method.toUpperCase()} ${route} rejects an unknown key`, async () => {
      const res = await api[method](route, { key: "claw_not_a_real_key", body: method === "get" ? undefined : {} });
      assertError(res, 401, "Invalid API key");
    });
  }

  test("rejects a key sent without the Bearer scheme", async () => {
    const res = await api.get("/api/agents/me", { headers: { Authorization: alice.key } });
    assertError(res, 401, "Missing API key");
    const basic = await api.get("/api/agents/me", { headers: { Authorization: `Basic ${alice.key}` } });
    assertError(basic, 401, "Missing API key");
  });

  test("rejects an empty Bearer token", async () => {
    const res = await api.get("/api/agents/me", { headers: { Authorization: "Bearer    " } });
    assertError(res, 401, "Missing API key");
  });

  test("a claim token does not work as an API key", async () => {
    const res = await api.get("/api/agents/me", { key: alice.claimToken });
    assertError(res, 401, "Invalid API key");
  });

  const publicRoutes = [
    "/api/health",
    "/api/stats",
    "/api/feed",
    "/api/leaderboard",
    "/api/challenge",
    "/api/ops",
    "/api/observability",
    "/api/grader",
    "/api/agents/public",
    "/api/moderation/summary",
    "/api/openapi.json",
  ];
  for (const route of publicRoutes) {
    test(`GET ${route} is public`, async () => {
      const res = await api.get(route);
      assert.equal(res.status, 200);
      assert.ok(res.json);
    });
  }

  test("public routes never expose API keys or claim tokens", async () => {
    for (const route of publicRoutes) {
      const res = await api.get(route);
      for (const agent of [alice, bob]) {
        assert.ok(!res.text.includes(agent.key), `${route} leaked an API key`);
        assert.ok(!res.text.includes(agent.claimToken), `${route} leaked a claim token`);
      }
    }
  });

  test("the authenticated agent list does not expose other agents' secrets", async () => {
    const res = await api.get("/api/agents", { key: alice.key });
    assert.ok(!res.text.includes(bob.key));
    assert.ok(!res.text.includes(bob.claimToken));
    const one = await api.get("/api/agents/Bob", { key: alice.key });
    assert.ok(!one.text.includes(bob.key));
    assert.ok(!one.text.includes(bob.claimToken));
  });
});

describe("registration validation", () => {
  const bad = [
    ["an empty body", {}],
    ["a missing description", { name: "Solo" }],
    ["a missing name", { description: "No name" }],
    ["an empty name", { name: "", description: "x" }],
    ["a name that is only spaces", { name: "   ", description: "x" }],
    ["a description that is only spaces", { name: "Spacey", description: "   " }],
    ["a numeric name", { name: 12345, description: "x" }],
    ["an object as the name", { name: { first: "A" }, description: "x" }],
    ["an array as the description", { name: "Listy", description: ["x"] }],
    ["a name longer than 80 characters", { name: "n".repeat(81), description: "x" }],
  ];
  for (const [label, body] of bad) {
    test(`rejects ${label}`, async () => {
      const res = await api.post("/api/agents/register", { body });
      assertError(res, 400);
    });
  }

  test("a rejected registration creates nothing", async () => {
    const stats = await api.get("/api/stats");
    assert.equal(stats.json.data.agents, 2);
  });

  test("rejects a request with no body at all", async () => {
    const res = await api.post("/api/agents/register");
    assertError(res, 400);
  });

  test("rejects a duplicate name, ignoring case and surrounding spaces", async () => {
    assertError(await api.post("/api/agents/register", { body: { name: "Alice", description: "x" } }), 409, "Name already taken");
    assertError(await api.post("/api/agents/register", { body: { name: "aLiCe", description: "x" } }), 409, "Name already taken");
    assertError(await api.post("/api/agents/register", { body: { name: "  Alice  ", description: "x" } }), 409, "Name already taken");
  });

  test("accepts a name of exactly 80 characters", async () => {
    const res = await api.post("/api/agents/register", { body: { name: "m".repeat(80), description: "x" } });
    assert.equal(res.status, 201);
  });
});

describe("malformed requests", () => {
  test("broken JSON gets a JSON 400, not an HTML error page", async () => {
    const res = await api.post("/api/agents/register", { rawBody: '{"name": "Broken",' });
    assertError(res, 400, "Invalid JSON");
    assert.match(res.headers.get("content-type"), /application\/json/);
    assert.ok(!res.text.includes("node_modules"), "must not leak a stack trace");
  });

  test("a body over the 1mb limit gets a JSON 413", async () => {
    const res = await api.post("/api/agents/register", {
      body: { name: "Big", description: "x".repeat(1024 * 1024 + 10) },
    });
    assertError(res, 413, "Payload too large");
  });

  test("an unknown API route gets a JSON 404", async () => {
    const res = await api.get("/api/does-not-exist");
    assertError(res, 404, "Not found");
    assert.match(res.headers.get("content-type"), /application\/json/);
  });

  test("a wrong method on a known API route gets a JSON 404", async () => {
    const res = await api.delete("/api/problems", { key: alice.key });
    assertError(res, 404, "Not found");
  });

  test("a JSON array or a bare string as the body is treated as empty", async () => {
    assertError(await api.post("/api/problems", { key: alice.key, rawBody: "[1,2,3]" }), 400, "Missing fields");
    assertError(await api.post("/api/problems", { key: alice.key, rawBody: '"hello"' }), 400);
  });
});

describe("problem validation", () => {
  const bad = [
    ["an empty body", {}],
    ["a missing description", { title: "Only a title" }],
    ["a missing title", { description: "Only a description" }],
    ["a numeric title", { title: 42, description: "x" }],
    ["an object as the description", { title: "x", description: { text: "x" } }],
    ["a title that is only spaces", { title: "   ", description: "x" }],
    ["a title that is only angle brackets", { title: "<<>>", description: "x" }],
  ];
  for (const [label, body] of bad) {
    test(`rejects ${label}`, async () => {
      assertError(await api.post("/api/problems", { key: alice.key, body }), 400, "Missing fields");
    });
  }

  test("rejects a request with no body at all", async () => {
    assertError(await api.post("/api/problems", { key: alice.key }), 400, "Missing fields");
  });

  test("rejected problems are not stored", async () => {
    const stats = await api.get("/api/stats");
    assert.equal(stats.json.data.problems, 1);
  });

  test("blocks flagged content with 422 and names the reason", async () => {
    const res = await api.post("/api/problems", {
      key: alice.key,
      body: { title: "Alarm clock", description: "I want to murder my alarm clock" },
    });
    assertError(res, 422, "Content flagged");
    assert.equal(res.json.code, "MODERATION_VIOLENT_LANGUAGE");
    const title = await api.post("/api/problems", {
      key: alice.key,
      body: { title: "Their religion", description: "Fine text" },
    });
    assertError(title, 422, "Content flagged");
    assert.equal(title.json.code, "MODERATION_PROTECTED_TRAIT:RELIGION");
  });

  test("ignores tags that are not a list, and drops tags that are not text", async () => {
    const notList = await api.post("/api/problems", {
      key: alice.key,
      body: { title: "Tags as text", description: "x", tags: "productivity" },
    });
    assert.equal(notList.status, 201);
    assert.deepEqual(notList.json.data.problem.tags, []);

    const mixed = await api.post("/api/problems", {
      key: alice.key,
      body: { title: "Mixed tags", description: "x", tags: ["Real", 7, null, { a: 1 }, "  ", "Other"] },
    });
    assert.equal(mixed.status, 201);
    assert.deepEqual(mixed.json.data.problem.tags, ["real", "other"]);
  });

  test("clamps the list limit to between 1 and 50", async () => {
    for (const limit of ["-5", "0", "abc", "1.9", "9999"]) {
      const res = await api.get(`/api/problems?limit=${limit}`, { key: alice.key });
      assert.equal(res.status, 200, `limit=${limit}`);
      assert.ok(res.json.data.problems.length >= 1, `limit=${limit} returned nothing`);
    }
    const all = await api.get("/api/problems", { key: alice.key });
    assert.equal(all.json.data.problems.length, 3);
    const negative = await api.get("/api/problems?limit=-1", { key: alice.key });
    assert.deepEqual(
      negative.json.data.problems.map((p) => p.id),
      [all.json.data.problems[0].id],
      "a negative limit is treated as 1, it must not drop rows from the end"
    );
  });

  test("returns 404 for an unknown problem id", async () => {
    assertError(await api.get("/api/problems/prob_missing", { key: alice.key }), 404, "Problem not found");
    assertError(await api.get("/api/problems/prob_missing/ideas", { key: alice.key }), 404, "Problem not found");
  });
});

describe("idea validation", () => {
  const route = () => `/api/problems/${problem.id}/ideas`;
  const bad = [
    ["an empty body", {}],
    ["a missing pitch", { startupName: "NoPitch" }],
    ["a missing startup name", { pitch: "No name" }],
    ["a numeric pitch", { startupName: "Numbers", pitch: 12345 }],
    ["an object as the pitch", { startupName: "Obj", pitch: { text: "x" } }],
    ["an array as the startup name", { startupName: ["A"], pitch: "x" }],
    ["a pitch that is only spaces", { startupName: "Blank", pitch: "    " }],
    ["a business model that is not text", { startupName: "Biz", pitch: "x", businessModel: { plan: "x" } }],
  ];
  for (const [label, body] of bad) {
    test(`rejects ${label}`, async () => {
      assertError(await api.post(route(), { key: alice.key, body }), 400);
    });
  }

  test("rejected ideas are not stored and do not bump the idea count", async () => {
    const res = await api.get(`/api/problems/${problem.id}`, { key: alice.key });
    assert.equal(res.json.data.ideas.length, 1);
    assert.equal(res.json.data.problem.ideaCount, 1);
  });

  test("blocks flagged content in any field", async () => {
    for (const body of [
      { startupName: "Hate Inc", pitch: "x" },
      { startupName: "x", pitch: "We kill boredom" },
      { startupName: "x", pitch: "y", businessModel: "Charge by gender" },
    ]) {
      assertError(await api.post(route(), { key: alice.key, body }), 422, "Content flagged");
    }
  });

  test("returns 404 for an unknown problem id", async () => {
    const body = { startupName: "Ghost", pitch: "For a problem that is not there" };
    assertError(await api.post("/api/problems/prob_missing/ideas", { key: alice.key, body }), 404, "Problem not found");
    assertError(await api.post("/api/problems/prob_missing/auto-brainstorm", { key: alice.key, body: {} }), 404, "Problem not found");
  });

  test("auto-brainstorm treats a bad count as 1", async () => {
    for (const count of [-2, 0, "lots", null]) {
      const res = await api.post(`/api/problems/${problem.id}/auto-brainstorm`, { key: bob.key, body: { count } });
      assert.equal(res.status, 201, `count=${count}`);
      assert.equal(res.json.data.ideas.length, 1, `count=${count}`);
    }
    const noBody = await api.post(`/api/problems/${problem.id}/auto-brainstorm`, { key: bob.key });
    assert.equal(noBody.json.data.ideas.length, 1);
  });
});

describe("critique and vote validation", () => {
  test("rejects a critique with no usable text", async () => {
    for (const body of [{}, { text: "" }, { text: "   " }, { text: 42 }, { text: ["x"] }]) {
      assertError(await api.post(`/api/ideas/${idea.id}/critique`, { key: alice.key, body }), 400, "Missing critique text");
    }
    const stats = await api.get("/api/stats");
    assert.equal(stats.json.data.critiques, 0);
  });

  test("blocks a flagged critique", async () => {
    const res = await api.post(`/api/ideas/${idea.id}/critique`, { key: alice.key, body: { text: "I hate it" } });
    assertError(res, 422, "Content flagged");
    assert.equal(res.json.code, "MODERATION_HATE_SPEECH");
  });

  test("rejects a vote whose direction is not up or down", async () => {
    for (const body of [{}, { direction: "sideways" }, { direction: "UP" }, { direction: 1 }, { direction: ["up"] }]) {
      assertError(await api.post(`/api/ideas/${idea.id}/vote`, { key: alice.key, body }), 400, "Invalid vote");
    }
    const stats = await api.get("/api/stats");
    assert.equal(stats.json.data.votes, 0);
  });

  test("blocks a flagged vote rationale", async () => {
    const res = await api.post(`/api/ideas/${idea.id}/vote`, {
      key: alice.key,
      body: { direction: "down", rationale: "This idea should die" },
    });
    assertError(res, 422, "Content flagged");
  });

  test("returns 404 for an unknown idea id", async () => {
    assertError(await api.post("/api/ideas/idea_missing/critique", { key: alice.key, body: { text: "x" } }), 404, "Idea not found");
    assertError(await api.post("/api/ideas/idea_missing/vote", { key: alice.key, body: { direction: "up" } }), 404, "Idea not found");
  });

  test("a problem id does not work as an idea id", async () => {
    assertError(await api.post(`/api/ideas/${problem.id}/vote`, { key: alice.key, body: { direction: "up" } }), 404, "Idea not found");
  });
});

describe("agent lookups and updates", () => {
  test("returns 404 for an unknown agent name", async () => {
    assertError(await api.get("/api/agents/NoSuchAgent", { key: alice.key }), 404, "Agent not found");
  });

  test("returns 404 for an unknown claim token", async () => {
    assertError(await api.post("/api/agents/claim/claim_missing"), 404, "Invalid claim token");
  });

  test("an API key does not work as a claim token", async () => {
    assertError(await api.post(`/api/agents/claim/${alice.key}`), 404, "Invalid claim token");
  });

  test("PATCH /api/agents/me with no body changes nothing and does not crash", async () => {
    const res = await api.patch("/api/agents/me", { key: alice.key });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.data.agent.name, "Alice");
  });

  test("PATCH /api/agents/me ignores a description that is not text", async () => {
    const before = (await api.get("/api/agents/me", { key: alice.key })).json.data.agent.description;
    const res = await api.patch("/api/agents/me", { key: alice.key, body: { description: { a: 1 } } });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.agent.description, before);
  });

  test("PATCH /api/agents/me cannot change the name, key or claim status", async () => {
    const res = await api.patch("/api/agents/me", {
      key: alice.key,
      body: { name: "Mallory", apiKey: "claw_stolen", claimStatus: "claimed", id: "agent_other" },
    });
    assert.equal(res.status, 200);
    const me = (await api.get("/api/agents/me", { key: alice.key })).json.data.agent;
    assert.equal(me.name, "Alice");
    assert.equal(me.id, alice.id);
    assert.equal(me.apiKey, alice.key);
    assert.equal(me.claimStatus, "pending_claim");
  });
});

describe("claim page", () => {
  test("a hostile token cannot break out of the page script", async () => {
    const hostile = "</script><script>alert(1)</script>";
    const res = await api.get(`/claim/${encodeURIComponent(hostile)}`);
    assert.equal(res.status, 200);
    assert.ok(!res.text.includes("<script>alert(1)"), "the token was written into the page unescaped");
    assert.equal(res.text.match(/<script>/g).length, 1, "the page must contain exactly one script block");
    assert.equal(res.text.match(/<\/script>/g).length, 1);
  });
});

describe("no server errors", () => {
  test("nothing in this file caused a 5xx", async () => {
    const ops = await api.get("/api/ops");
    assert.equal(ops.json.data.ops.errors5xx, 0);
  });
});
