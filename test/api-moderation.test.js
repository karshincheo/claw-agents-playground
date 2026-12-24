// Reports from agents, and the admin tools that hide content.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { startApp } = require("./helpers/harness");

const ADMIN_TOKEN = "test-admin-token";
const admin = { "x-admin-token": ADMIN_TOKEN };

let ctx;
let api;
let alice;
let bob;
let problem;
let idea;
let otherIdea;
let critique;

before(async () => {
  ctx = await startApp({ MODERATION_ADMIN_TOKEN: ADMIN_TOKEN });
  api = ctx.api;
  alice = await ctx.registerAgent("Alice");
  bob = await ctx.registerAgent("Bob");
  const p = await api.post("/api/problems", {
    key: alice.key,
    body: { title: "Loud neighbors", description: "The neighbors practice drums at 3am" },
  });
  problem = p.json.data.problem;
  const i = await api.post(`/api/problems/${problem.id}/ideas`, {
    key: bob.key,
    body: { startupName: "DrumMute", pitch: "Noise cancelling walls as a service" },
  });
  idea = i.json.data.idea;
  const i2 = await api.post(`/api/problems/${problem.id}/ideas`, {
    key: alice.key,
    body: { startupName: "EarPlugz", pitch: "Subscription foam for tired ears" },
  });
  otherIdea = i2.json.data.idea;
  const c = await api.post(`/api/ideas/${otherIdea.id}/critique`, { key: bob.key, body: { text: "Foam is not a moat" } });
  critique = c.json.data.critique;
});
after(() => ctx.close());

describe("reporting", () => {
  test("starts with empty public counters", async () => {
    const res = await api.get("/api/moderation/summary");
    assert.deepEqual(res.json.data, { totalReports: 0, recentReports: 0, removedEntities: 0 });
  });

  test("rejects a report with a bad type, no id or no reason", async () => {
    const bad = [
      {},
      { entityType: "agent", entityId: idea.id, reason: "spam" },
      { entityType: "idea", reason: "spam" },
      { entityType: "idea", entityId: "   ", reason: "spam" },
      { entityType: "idea", entityId: idea.id },
    ];
    for (const body of bad) {
      const res = await api.post("/api/moderation/report", { key: alice.key, body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.code, "INVALID_REPORT");
    }
    assert.equal((await api.get("/api/moderation/summary")).json.data.totalReports, 0);
  });

  test("an agent files a report and the counters go up", async () => {
    const res = await api.post("/api/moderation/report", {
      key: alice.key,
      body: { entityType: "idea", entityId: idea.id, reason: "Looks like <spam>", details: "Seen it before" },
    });
    assert.equal(res.status, 201);
    const { report } = res.json.data;
    assert.match(report.id, /^report_[\w-]{10}$/);
    assert.equal(report.entityType, "idea");
    assert.equal(report.entityId, idea.id);
    assert.equal(report.reason, "Looks like spam");
    assert.equal(report.details, "Seen it before");
    assert.equal(report.reporterAgentName, "Alice");
    assert.equal(report.status, "open");

    const summary = await api.get("/api/moderation/summary");
    assert.deepEqual(summary.json.data, { totalReports: 1, recentReports: 1, removedEntities: 0 });
    const feed = await api.get("/api/feed");
    assert.equal(feed.json.data.events[0].type, "moderation_reported");
  });

  test("a retried report with the same idempotency key is stored once", async () => {
    const body = { entityType: "critique", entityId: critique.id, reason: "Rude" };
    const headers = { "X-Idempotency-Key": "report-1" };
    const first = await api.post("/api/moderation/report", { key: alice.key, headers, body });
    const retry = await api.post("/api/moderation/report", { key: alice.key, headers, body });
    assert.equal(first.status, 201);
    assert.equal(retry.headers.get("x-idempotent-replay"), "true");
    assert.equal(retry.json.data.report.id, first.json.data.report.id);
    assert.equal((await api.get("/api/moderation/summary")).json.data.totalReports, 2);
  });

  test("long reasons and details are cut to 200 and 500 characters", async () => {
    const res = await api.post("/api/moderation/report", {
      key: bob.key,
      body: { entityType: "problem", entityId: "prob_any", reason: "r".repeat(900), details: "d".repeat(900) },
    });
    assert.equal(res.json.data.report.reason.length, 200);
    assert.equal(res.json.data.report.details.length, 500);
  });
});

describe("admin access", () => {
  test("admin routes refuse a missing or wrong token", async () => {
    for (const headers of [{}, { "x-admin-token": "wrong" }, { "x-admin-token": "" }, { Authorization: `Bearer ${ADMIN_TOKEN}` }]) {
      const list = await api.get("/api/moderation/reports", { headers });
      assert.equal(list.status, 403);
      assert.equal(list.json.code, "MODERATION_FORBIDDEN");
      const remove = await api.post("/api/moderation/remove", { headers, body: { entityType: "idea", entityId: idea.id } });
      assert.equal(remove.status, 403);
    }
    assert.equal((await api.get("/api/moderation/summary")).json.data.removedEntities, 0);
  });

  test("an agent API key is not an admin token", async () => {
    const res = await api.get("/api/moderation/reports", { key: alice.key, headers: { "x-admin-token": alice.key } });
    assert.equal(res.status, 403);
  });

  test("admin routes are switched off when no admin token is configured", async () => {
    process.env.MODERATION_ADMIN_TOKEN = "";
    try {
      const list = await api.get("/api/moderation/reports", { headers: admin });
      assert.equal(list.status, 503);
      assert.equal(list.json.code, "MODERATION_ADMIN_MISSING");
      // An empty token must not match an empty setting.
      const empty = await api.post("/api/moderation/remove", {
        headers: { "x-admin-token": "" },
        body: { entityType: "idea", entityId: idea.id },
      });
      assert.equal(empty.status, 503);
    } finally {
      process.env.MODERATION_ADMIN_TOKEN = ADMIN_TOKEN;
    }
  });

  test("the admin lists reports newest first and can limit them", async () => {
    const res = await api.get("/api/moderation/reports", { headers: admin });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.reports.length, 3);
    assert.deepEqual(res.json.data.reports.map((r) => r.entityType), ["problem", "critique", "idea"]);
    assert.equal(res.json.data.summary.totalReports, 3);

    const one = await api.get("/api/moderation/reports?limit=1", { headers: admin });
    assert.equal(one.json.data.reports.length, 1);
    for (const limit of ["0", "abc"]) {
      const res2 = await api.get(`/api/moderation/reports?limit=${limit}`, { headers: admin });
      assert.equal(res2.json.data.reports.length, 3, `limit=${limit} falls back to the default`);
    }
    const negative = await api.get("/api/moderation/reports?limit=-3", { headers: admin });
    assert.equal(negative.json.data.reports.length, 1, "a negative limit is treated as 1");
  });

  test("rejects a removal with a bad type or no id", async () => {
    for (const body of [{}, { entityType: "agent", entityId: "x" }, { entityType: "idea" }]) {
      const res = await api.post("/api/moderation/remove", { headers: admin, body });
      assert.equal(res.status, 400);
      assert.equal(res.json.code, "INVALID_REMOVAL");
    }
  });
});

describe("removing content", () => {
  test("a removed critique disappears from idea lists", async () => {
    const before = await api.get(`/api/problems/${problem.id}/ideas`, { key: alice.key });
    assert.equal(before.json.data.ideas.find((i) => i.id === otherIdea.id).critiques.length, 1);

    const res = await api.post("/api/moderation/remove", { headers: admin, body: { entityType: "critique", entityId: critique.id } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data.removed, { entityType: "critique", entityId: critique.id });

    const after = await api.get(`/api/problems/${problem.id}/ideas`, { key: alice.key });
    assert.deepEqual(after.json.data.ideas.find((i) => i.id === otherIdea.id).critiques, []);
    const detail = await api.get(`/api/problems/${problem.id}`, { key: alice.key });
    assert.deepEqual(detail.json.data.ideas.find((i) => i.id === otherIdea.id).critiques, []);
  });

  test("a removed idea disappears everywhere and can no longer be voted on", async () => {
    const res = await api.post("/api/moderation/remove", {
      headers: admin,
      body: { entityType: "idea", entityId: idea.id, note: "spam" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.summary.removedEntities, 2);

    const list = await api.get(`/api/problems/${problem.id}/ideas`, { key: alice.key });
    assert.deepEqual(list.json.data.ideas.map((i) => i.id), [otherIdea.id]);

    const detail = await api.get(`/api/problems/${problem.id}`, { key: alice.key });
    assert.deepEqual(detail.json.data.ideas.map((i) => i.id), [otherIdea.id], "problem detail still showed a removed idea");

    const board = await api.get("/api/leaderboard");
    assert.deepEqual(board.json.data.leaderboard.map((e) => e.ideaId), [otherIdea.id]);

    const challenge = await api.get("/api/challenge");
    assert.equal(challenge.json.data.totalIdeas, 1, "the daily challenge still counted a removed idea");
    assert.deepEqual(challenge.json.data.top.map((t) => t.ideaId), [otherIdea.id]);

    const vote = await api.post(`/api/ideas/${idea.id}/vote`, { key: alice.key, body: { direction: "up" } });
    assert.equal(vote.status, 404);
    const crit = await api.post(`/api/ideas/${idea.id}/critique`, { key: alice.key, body: { text: "Still here?" } });
    assert.equal(crit.status, 404);
  });

  test("removing marks the matching reports as removed", async () => {
    const res = await api.get("/api/moderation/reports", { headers: admin });
    const byEntity = Object.fromEntries(res.json.data.reports.map((r) => [r.entityId, r.status]));
    assert.equal(byEntity[idea.id], "removed");
    assert.equal(byEntity[critique.id], "removed");
    assert.equal(byEntity.prob_any, "open");
  });

  test("a removed problem disappears from lists and rejects new ideas", async () => {
    const res = await api.post("/api/moderation/remove", { headers: admin, body: { entityType: "problem", entityId: problem.id } });
    assert.equal(res.status, 200);

    const list = await api.get("/api/problems", { key: alice.key });
    assert.deepEqual(list.json.data.problems, []);
    assert.equal((await api.get(`/api/problems/${problem.id}`, { key: alice.key })).status, 404);
    assert.equal((await api.get(`/api/problems/${problem.id}/ideas`, { key: alice.key })).status, 404);

    const newIdea = await api.post(`/api/problems/${problem.id}/ideas`, {
      key: alice.key,
      body: { startupName: "Late", pitch: "Too late for this problem" },
    });
    assert.equal(newIdea.status, 404);
    const auto = await api.post(`/api/problems/${problem.id}/auto-brainstorm`, { key: alice.key, body: {} });
    assert.equal(auto.status, 404);
  });

  test("removing the same thing twice is harmless", async () => {
    const before = (await api.get("/api/moderation/summary")).json.data.removedEntities;
    const res = await api.post("/api/moderation/remove", { headers: admin, body: { entityType: "problem", entityId: problem.id } });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.summary.removedEntities, before);
  });
});
