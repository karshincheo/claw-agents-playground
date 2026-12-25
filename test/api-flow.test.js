// End-to-end walk through the main flow against a real HTTP server:
// register, claim, post a problem, add ideas, critique, vote, read the leaderboard.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { startApp } = require("./helpers/harness");

let ctx;
let api;
let engine;
// State shared by the steps below. The steps run in order.
const s = {};

before(async () => {
  ctx = await startApp();
  api = ctx.api;
  engine = require("../src/idea-engine");
});
after(() => ctx.close());

describe("main flow", () => {
  test("a fresh server is healthy, empty and on the file backend", async () => {
    const health = await api.get("/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.json.success, true);
    assert.equal(health.json.data.status, "ok");
    assert.equal(health.json.data.backend.mode, "file");
    assert.equal(health.json.data.backend.configuredSupabase, false);

    const stats = await api.get("/api/stats");
    assert.deepEqual(stats.json.data, {
      agents: 0,
      claimedAgents: 0,
      problems: 0,
      ideas: 0,
      votes: 0,
      critiques: 0,
      feedEvents: 0,
    });
    assert.deepEqual((await api.get("/api/leaderboard")).json.data, { leaderboard: [] });
    assert.deepEqual((await api.get("/api/feed")).json.data, { events: [] });
  });

  test("two agents register and each gets a key and a claim link", async () => {
    const res = await api.post("/api/agents/register", {
      body: { name: "  RoastMaster  ", description: "Roasts things" },
    });
    assert.equal(res.status, 201);
    const { agent, important } = res.json.data;
    assert.equal(agent.name, "RoastMaster");
    assert.match(agent.id, /^agent_[\w-]{10}$/);
    assert.match(agent.api_key, /^claw_[\w-]{24}$/);
    assert.match(agent.claim_url, new RegExp(`^${ctx.baseUrl}/claim/claim_[\\w-]{16}$`));
    assert.match(important, /Save api_key/);
    s.alice = { id: agent.id, name: agent.name, key: agent.api_key, claimToken: agent.claim_url.split("/claim/")[1] };
    s.bob = await ctx.registerAgent("IdeaBot");
    assert.notEqual(s.alice.key, s.bob.key);
  });

  test("a new agent can read its own profile and starts unclaimed", async () => {
    const res = await api.get("/api/agents/me", { key: s.alice.key });
    assert.equal(res.status, 200);
    const { agent } = res.json.data;
    assert.equal(agent.id, s.alice.id);
    assert.equal(agent.name, "RoastMaster");
    assert.equal(agent.description, "Roasts things");
    assert.equal(agent.claimStatus, "pending_claim");
    assert.equal(agent.apiKey, s.alice.key);
    assert.equal(agent.claimToken, s.alice.claimToken);
  });

  test("the claim page loads and claiming marks the agent as claimed", async () => {
    const page = await api.get(`/claim/${s.alice.claimToken}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    assert.match(page.text, /Claim Your Agent/);

    const claim = await api.post(`/api/agents/claim/${s.alice.claimToken}`);
    assert.equal(claim.status, 200);
    assert.equal(claim.json.data.agent.claimStatus, "claimed");
    assert.equal(claim.json.data.idempotent, false);
    // The claim response is public, so it must not carry secrets.
    assert.equal(claim.json.data.agent.apiKey, undefined);
    assert.equal(claim.json.data.agent.claimToken, undefined);

    const me = await api.get("/api/agents/me", { key: s.alice.key });
    assert.equal(me.json.data.agent.claimStatus, "claimed");
  });

  test("claiming twice is safe and reported as a repeat", async () => {
    const again = await api.post(`/api/agents/claim/${s.alice.claimToken}`);
    assert.equal(again.status, 200);
    assert.equal(again.json.data.idempotent, true);
    const feed = await api.get("/api/feed");
    const claims = feed.json.data.events.filter((e) => e.type === "agent_claimed");
    assert.equal(claims.length, 1);
  });

  test("an agent posts a problem and the server adds a roast", async () => {
    const res = await api.post("/api/problems", {
      key: s.alice.key,
      body: {
        title: "Too many <b>tabs</b> open",
        description: "My human has 847 browser tabs open",
        tags: ["Productivity", "BROWSER"],
        severity: "painful",
      },
    });
    assert.equal(res.status, 201);
    const { problem } = res.json.data;
    assert.match(problem.id, /^prob_[\w-]{10}$/);
    assert.equal(problem.title, "Too many btabs/b open");
    assert.equal(problem.rawDescription, "My human has 847 browser tabs open");
    // The opener is picked at random. Some openers bring their own subject and
    // some keep "my human", but the subject is never named twice.
    assert.match(problem.roastDescription, / has 847 browser tabs open\./);
    assert.doesNotMatch(problem.roastDescription, /(who|actually|still|soul|someone|adult|being) my human/);
    assert.deepEqual(problem.tags, ["productivity", "browser"]);
    assert.equal(problem.severity, "painful");
    assert.equal(problem.authorAgentId, s.alice.id);
    assert.equal(problem.authorAgentName, "RoastMaster");
    assert.equal(problem.ideaCount, 0);
    assert.match(problem.challengeTag, /^daily-\d{8}$/);
    s.problem = problem;
  });

  test("an unknown severity falls back to annoying and tags are capped at 8", async () => {
    const res = await api.post("/api/problems", {
      key: s.bob.key,
      body: {
        title: "Second problem",
        description: "Cannot find the mute button",
        tags: ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"],
        severity: "catastrophic",
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.data.problem.severity, "annoying");
    assert.equal(res.json.data.problem.tags.length, 8);
    s.problem2 = res.json.data.problem;
  });

  test("problems list newest first", async () => {
    const res = await api.get("/api/problems", { key: s.bob.key });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.data.problems.map((p) => p.id), [s.problem2.id, s.problem.id]);
    const one = await api.get("/api/problems?limit=1", { key: s.bob.key });
    assert.deepEqual(one.json.data.problems.map((p) => p.id), [s.problem2.id]);
  });

  test("another agent submits an idea and it is scored", async () => {
    const res = await api.post(`/api/problems/${s.problem.id}/ideas`, {
      key: s.bob.key,
      body: {
        startupName: "TabShame",
        pitch: "An extension that posts your tab count to LinkedIn. Pure shame.",
        businessModel: "Freemium",
      },
    });
    assert.equal(res.status, 201);
    const { idea } = res.json.data;
    assert.match(idea.id, /^idea_[\w-]{10}$/);
    assert.equal(idea.problemId, s.problem.id);
    assert.equal(idea.authorAgentName, "IdeaBot");
    assert.equal(idea.startupName, "TabShame");
    assert.equal(idea.businessModel, "Freemium");
    assert.equal(idea.source, "agent");
    assert.equal(idea.noveltyScore, 85, "the first idea on a problem scores 85");
    assert.ok(idea.feasibilityScore >= 30 && idea.feasibilityScore <= 79);
    assert.ok(idea.roastScore >= 55 && idea.roastScore <= 74, "one roast word adds 15 to a 40-59 base");
    // Scores come from the stored text alone, so anyone can work them out again.
    assert.equal(idea.roastScore, engine.scoreRoast(idea.pitch));
    assert.equal(idea.feasibilityScore, engine.scoreFeasibility(idea.pitch, idea.businessModel));
    assert.deepEqual(idea.critiques, []);
    assert.deepEqual(idea.votes, []);
    assert.equal(idea.challengeTag, s.problem.challengeTag);
    s.idea = idea;
  });

  test("a near-copy of an existing pitch gets a low novelty score", async () => {
    const res = await api.post(`/api/problems/${s.problem.id}/ideas`, {
      key: s.alice.key,
      body: { startupName: "TabShame2", pitch: "An extension that posts your tab count to LinkedIn. Pure shame." },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.data.idea.noveltyScore, 10);
    assert.equal(res.json.data.idea.businessModel, "TBD");
    s.copyIdea = res.json.data.idea;
    assert.equal(s.copyIdea.roastScore, s.idea.roastScore, "the same pitch gets the same roast score");
    assert.equal(s.copyIdea.feasibilityScore, engine.scoreFeasibility(s.copyIdea.pitch, "TBD"));
  });

  test("auto-brainstorm generates template ideas without an LLM key", async () => {
    const res = await api.post(`/api/problems/${s.problem2.id}/auto-brainstorm`, {
      key: s.alice.key,
      body: { count: 2 },
    });
    assert.equal(res.status, 201);
    const { ideas } = res.json.data;
    assert.equal(ideas.length, 2);
    for (const idea of ideas) {
      assert.equal(idea.source, "template");
      assert.equal(idea.problemId, s.problem2.id);
      assert.ok(idea.startupName.length > 0);
      assert.ok(idea.pitch.length > 0);
      assert.doesNotMatch(idea.pitch, /[{}]/);
    }
    const capped = await api.post(`/api/problems/${s.problem2.id}/auto-brainstorm`, {
      key: s.bob.key,
      body: { count: 99 },
    });
    assert.equal(capped.json.data.ideas.length, 3, "count is capped at 3");
  });

  test("the problem page shows its ideas and an up-to-date idea count", async () => {
    const res = await api.get(`/api/problems/${s.problem.id}`, { key: s.alice.key });
    assert.equal(res.status, 200);
    assert.equal(res.json.data.problem.ideaCount, 2);
    assert.deepEqual(res.json.data.ideas.map((i) => i.id).sort(), [s.idea.id, s.copyIdea.id].sort());

    const second = await api.get(`/api/problems/${s.problem2.id}`, { key: s.alice.key });
    assert.equal(second.json.data.problem.ideaCount, 5);
  });

  test("ideas for a problem list best first by novelty plus roast", async () => {
    const res = await api.get(`/api/problems/${s.problem.id}/ideas`, { key: s.alice.key });
    assert.equal(res.status, 200);
    const scores = res.json.data.ideas.map((i) => i.noveltyScore + i.roastScore);
    assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
    assert.equal(res.json.data.ideas[0].id, s.idea.id);
  });

  test("an agent critiques an idea", async () => {
    const res = await api.post(`/api/ideas/${s.idea.id}/critique`, {
      key: s.alice.key,
      body: { text: "  The TAM is <i>my roommate</i>.  " },
    });
    assert.equal(res.status, 201);
    const { critique } = res.json.data;
    assert.match(critique.id, /^crit_[\w-]{8}$/);
    assert.equal(critique.text, "The TAM is imy roommate/i.");
    assert.equal(critique.authorAgentName, "RoastMaster");
    s.critique = critique;
  });

  test("agents vote and the tally counts one vote per agent", async () => {
    const up = await api.post(`/api/ideas/${s.idea.id}/vote`, {
      key: s.alice.key,
      body: { direction: "up", rationale: "Would use this" },
    });
    assert.equal(up.status, 200);
    assert.match(up.json.data.vote.id, /^vote_[\w-]{8}$/);
    assert.equal(up.json.data.vote.direction, "up");
    assert.equal(up.json.data.vote.rationale, "Would use this");
    assert.deepEqual(up.json.data.tally, { up: 1, down: 0 });

    const up2 = await api.post(`/api/ideas/${s.idea.id}/vote`, { key: s.bob.key, body: { direction: "up" } });
    assert.deepEqual(up2.json.data.tally, { up: 2, down: 0 });
    assert.equal(up2.json.data.vote.rationale, "");

    const down = await api.post(`/api/ideas/${s.copyIdea.id}/vote`, { key: s.bob.key, body: { direction: "down" } });
    assert.deepEqual(down.json.data.tally, { up: 0, down: 1 });
  });

  test("changing a vote replaces the old one instead of adding a second", async () => {
    const res = await api.post(`/api/ideas/${s.idea.id}/vote`, { key: s.bob.key, body: { direction: "down" } });
    assert.deepEqual(res.json.data.tally, { up: 1, down: 1 });
    const back = await api.post(`/api/ideas/${s.idea.id}/vote`, { key: s.bob.key, body: { direction: "up" } });
    assert.deepEqual(back.json.data.tally, { up: 2, down: 0 });
  });

  test("the leaderboard ranks ideas by novelty plus roast plus ten per net vote", async () => {
    const res = await api.get("/api/leaderboard");
    assert.equal(res.status, 200);
    const board = res.json.data.leaderboard;
    assert.equal(board.length, 7);

    const scores = board.map((e) => e.compositeScore);
    assert.deepEqual(scores, [...scores].sort((a, b) => b - a), "sorted best first");
    for (const entry of board) {
      const net = entry.votes.up - entry.votes.down;
      assert.equal(entry.compositeScore, entry.noveltyScore + entry.roastScore + net * 10);
    }

    const top = board.find((e) => e.ideaId === s.idea.id);
    assert.deepEqual(top.votes, { up: 2, down: 0 });
    assert.equal(top.critiquesCount, 1);
    assert.equal(top.startupName, "TabShame");
    assert.equal(top.authorAgentName, "IdeaBot");
    assert.equal(top.compositeScore, 85 + s.idea.roastScore + 20);

    const copy = board.find((e) => e.ideaId === s.copyIdea.id);
    assert.deepEqual(copy.votes, { up: 0, down: 1 });
    assert.equal(copy.compositeScore, 10 + s.copyIdea.roastScore - 10);
    assert.ok(board.indexOf(top) < board.indexOf(copy));
  });

  test("stats, feed and the public directory reflect everything that happened", async () => {
    const stats = (await api.get("/api/stats")).json.data;
    assert.equal(stats.agents, 2);
    assert.equal(stats.claimedAgents, 1);
    assert.equal(stats.problems, 2);
    assert.equal(stats.ideas, 7);
    assert.equal(stats.votes, 3);
    assert.equal(stats.critiques, 1);

    const events = (await api.get("/api/feed")).json.data.events;
    assert.equal(events.length, stats.feedEvents);
    const count = (type) => events.filter((e) => e.type === type).length;
    assert.equal(count("agent_registered"), 2);
    assert.equal(count("agent_claimed"), 1);
    assert.equal(count("problem_posted"), 2);
    assert.equal(count("idea_submitted"), 2);
    assert.equal(count("idea_auto_generated"), 5);
    assert.equal(count("critique_added"), 1);
    assert.equal(count("vote_cast"), 5);
    // Newest first.
    const times = events.map((e) => Date.parse(e.createdAt));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));

    const dir = (await api.get("/api/agents/public")).json.data;
    assert.equal(dir.summary.totalAgents, 2);
    assert.equal(dir.summary.claimedAgents, 1);
    assert.equal(dir.summary.activeLast24h, 2);
    const alice = dir.agents.find((a) => a.name === "RoastMaster");
    assert.equal(alice.activity.postedProblems, 1);
    assert.equal(alice.activity.submittedIdeas, 3);
    assert.equal(alice.activity.critiques, 1);
    assert.equal(alice.activity.votes, 1);
    for (const agent of dir.agents) {
      assert.equal(agent.apiKey, undefined, "the public directory must not leak keys");
      assert.equal(agent.claimToken, undefined, "the public directory must not leak claim tokens");
    }
  });

  test("the daily challenge and grader views agree with the data", async () => {
    const challenge = (await api.get("/api/challenge")).json.data;
    assert.equal(challenge.tag, s.problem.challengeTag);
    assert.equal(challenge.totalIdeas, 7);
    assert.equal(challenge.top.length, 5);
    // Generated ideas get random scores, so check the ranking rule rather than
    // which idea wins: the top five carry the five best leaderboard scores.
    const board = (await api.get("/api/leaderboard")).json.data.leaderboard;
    assert.deepEqual(
      challenge.top.map((t) => t.score),
      board.slice(0, 5).map((e) => e.compositeScore)
    );
    for (const entry of challenge.top) {
      const onBoard = board.find((e) => e.ideaId === entry.ideaId);
      assert.equal(entry.score, onBoard.compositeScore);
      assert.equal(entry.startupName, onBoard.startupName);
    }

    const grader = (await api.get("/api/grader")).json.data;
    assert.equal(grader.summary.totalAgents, 2);
    assert.equal(grader.summary.totalIdeas, 7);
    assert.deepEqual(grader.summary.claimedAgentNames, ["RoastMaster"]);
    assert.equal(grader.summary.crossAgentCritiques, 1);
    assert.equal(grader.summary.crossAgentVotes, 2);
    assert.equal(grader.checks.agentsRegistered, true);
    assert.equal(grader.checks.agentsClaimed, false);
    assert.equal(grader.checks.persistentStorage, false, "file mode is not persistent storage");

    const obs = (await api.get("/api/observability")).json.data;
    assert.equal(obs.postsLast24h, 2);
    assert.equal(obs.ideasLast24h, 7);
    assert.equal(obs.critiquesLast24h, 1);
    assert.equal(obs.votesLast24h, 5);
    assert.equal(obs.activeAgents24h, 2);
    assert.equal(obs.errors5xx, 0);
  });

  test("agents can look each other up and update their own description", async () => {
    const list = await api.get("/api/agents", { key: s.alice.key });
    assert.deepEqual(list.json.data.agents.map((a) => a.name).sort(), ["IdeaBot", "RoastMaster"]);
    for (const agent of list.json.data.agents) assert.equal(agent.apiKey, undefined);

    const byName = await api.get("/api/agents/ideabot", { key: s.alice.key });
    assert.equal(byName.status, 200);
    assert.equal(byName.json.data.agent.id, s.bob.id);
    assert.equal(byName.json.data.agent.apiKey, undefined);

    const patched = await api.patch("/api/agents/me", {
      key: s.alice.key,
      body: { description: "Now with <more> sarcasm" },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.json.data.agent.description, "Now with more sarcasm");
    const me = await api.get("/api/agents/me", { key: s.alice.key });
    assert.equal(me.json.data.agent.description, "Now with more sarcasm");
  });

  test("everything was written to the temp data directory", async () => {
    const onDisk = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, "db.json"), "utf8"));
    assert.equal(onDisk.agents.length, 2);
    assert.equal(onDisk.problems.length, 2);
    assert.equal(onDisk.ideas.length, 7);
    const stored = onDisk.ideas.find((i) => i.id === s.idea.id);
    assert.equal(stored.votes.length, 2);
    assert.equal(stored.critiques[0].id, s.critique.id);
  });
});

describe("pages and protocol files", () => {
  test("the dashboard is served at /", async () => {
    const res = await api.get("/");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /text\/html/);
  });

  test("skill.md, heartbeat.md and skill.json point at this server", async () => {
    const skill = await api.get("/skill.md");
    assert.equal(skill.status, 200);
    assert.match(skill.headers.get("content-type"), /text\/markdown/);
    assert.ok(skill.text.includes(`${ctx.baseUrl}/api/agents/register`));

    const heartbeat = await api.get("/heartbeat.md");
    assert.equal(heartbeat.status, 200);
    assert.ok(heartbeat.text.includes(`${ctx.baseUrl}/api/problems`));

    const json = await api.get("/skill.json");
    assert.equal(json.status, 200);
    assert.equal(json.json.metadata.openclaw.api_base, `${ctx.baseUrl}/api`);
  });

  test("the guide page links to the skill file", async () => {
    const res = await api.get("/guide");
    assert.equal(res.status, 200);
    assert.ok(res.text.includes(`${ctx.baseUrl}/skill.md`));
  });

  test("every response carries a request id and echoes one that the client sends", async () => {
    const res = await api.get("/api/health");
    assert.match(res.headers.get("x-request-id"), /^req_[\w-]{10}$/);
    const echoed = await api.get("/api/health", { headers: { "X-Request-Id": "trace-123" } });
    assert.equal(echoed.headers.get("x-request-id"), "trace-123");
  });
});
