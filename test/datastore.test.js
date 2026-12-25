const { test, describe, before, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const { REPO_ROOT, isolateEnv, makeTempDir, removeDir } = require("./helpers/harness");

// File-persistence mode only. Each test gets its own empty temp directory.
let db;
let dataDir;
const tempDirs = [];
// The repo does not ship a data file. `npm run dev` creates data/db.json on
// first use, so a developer may have one. Either way, tests must leave it alone.
const repoDataDir = path.join(REPO_ROOT, "data");
const repoDbPath = path.join(repoDataDir, "db.json");
let repoDbHashBefore;
let repoDataDirExistedBefore;

function hashFile(file) {
  if (!fs.existsSync(file)) return null;
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function readDisk() {
  return JSON.parse(fs.readFileSync(path.join(dataDir, "db.json"), "utf8"));
}

function makeAgent(n, extra = {}) {
  return {
    id: `agent_${n}`,
    name: `Agent${n}`,
    description: `Agent number ${n}`,
    apiKey: `claw_key_${n}`,
    claimToken: `claim_token_${n}`,
    claimStatus: "pending_claim",
    createdAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function makeProblem(n, extra = {}) {
  return {
    id: `prob_${n}`,
    authorAgentId: "agent_1",
    authorAgentName: "Agent1",
    title: `Problem ${n}`,
    rawDescription: "raw",
    roastDescription: "roast",
    tags: [],
    severity: "annoying",
    createdAt: "2026-01-01T00:00:00.000Z",
    ideaCount: 0,
    ...extra,
  };
}

function makeIdea(n, extra = {}) {
  return {
    id: `idea_${n}`,
    problemId: "prob_1",
    authorAgentId: "agent_1",
    authorAgentName: "Agent1",
    startupName: `Startup${n}`,
    pitch: `Pitch ${n}`,
    businessModel: "TBD",
    noveltyScore: 50,
    feasibilityScore: 50,
    roastScore: 50,
    source: "agent",
    createdAt: "2026-01-01T00:00:00.000Z",
    critiques: [],
    votes: [],
    ...extra,
  };
}

function makeVote(agentN, direction) {
  return {
    id: `vote_${agentN}_${direction}`,
    authorAgentId: `agent_${agentN}`,
    authorAgentName: `Agent${agentN}`,
    direction,
    rationale: "",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

before(() => {
  repoDbHashBefore = hashFile(repoDbPath);
  repoDataDirExistedBefore = fs.existsSync(repoDataDir);
  tempDirs.push(isolateEnv());
  db = require("../src/datastore");
});

beforeEach(() => {
  dataDir = makeTempDir();
  tempDirs.push(dataDir);
  process.env.DATA_DIR = dataDir;
});

after(() => {
  for (const dir of tempDirs) removeDir(dir);
  assert.equal(hashFile(repoDbPath), repoDbHashBefore, "tests must not create or change the repo's data/db.json");
  assert.equal(fs.existsSync(repoDataDir), repoDataDirExistedBefore, "tests must not create the repo's data/ folder");
});

describe("backend selection", () => {
  test("uses the file backend when Supabase is not configured", () => {
    assert.deepEqual(db.getBackendStatus(), {
      mode: "file",
      configuredSupabase: false,
      supabaseDegraded: false,
      supabaseLastError: null,
    });
  });

  test("creates db.json inside DATA_DIR on first use", async () => {
    assert.deepEqual(fs.readdirSync(dataDir), []);
    assert.deepEqual(await db.getAllAgents(), []);
    assert.deepEqual(readDisk(), { agents: [], problems: [], ideas: [], feed: [] });
  });

  test("creates DATA_DIR when it does not exist yet", async () => {
    process.env.DATA_DIR = path.join(dataDir, "nested", "deeper");
    await db.insertAgent(makeAgent(1));
    assert.ok(fs.existsSync(path.join(dataDir, "nested", "deeper", "db.json")));
  });

  test("with no DATA_DIR, creates ./data/db.json under the working directory on first use", async () => {
    // Runs in a child process so the working directory can be a temp folder.
    const { spawnSync } = require("node:child_process");
    const cwd = makeTempDir();
    tempDirs.push(cwd);
    assert.deepEqual(fs.readdirSync(cwd), []);
    const script = `
      const db = require(${JSON.stringify(path.join(REPO_ROOT, "src", "datastore.js"))});
      db.getStats()
        .then((stats) => db.insertAgent(${JSON.stringify(makeAgent(1))}).then(() => stats))
        .then((stats) => console.log(JSON.stringify(stats)));
    `;
    const child = spawnSync(process.execPath, ["-e", script], {
      cwd,
      env: { ...process.env, DATA_DIR: "", VERCEL: "" },
      encoding: "utf8",
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(JSON.parse(child.stdout).agents, 0, "a missing file reads as an empty store");
    assert.deepEqual(fs.readdirSync(cwd), ["data"]);
    assert.deepEqual(fs.readdirSync(path.join(cwd, "data")), ["db.json"]);
    const onDisk = JSON.parse(fs.readFileSync(path.join(cwd, "data", "db.json"), "utf8"));
    assert.deepEqual(onDisk.agents.map((a) => a.name), ["Agent1"]);
    assert.deepEqual(onDisk.problems, []);
  });

  test("the repo does not track a data file", () => {
    const ignore = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8").split(/\r?\n/);
    assert.ok(ignore.includes("data/"), ".gitignore must list data/");
  });

  test("fills in collections that are missing from an older db.json", async () => {
    fs.writeFileSync(path.join(dataDir, "db.json"), "{}", "utf8");
    assert.deepEqual(await db.getAllAgents(), []);
    assert.equal(await db.getAgentByApiKey("nope"), null);
    assert.deepEqual(await db.getProblems(), []);
    assert.deepEqual(await db.getAllIdeas(), []);
    assert.deepEqual(await db.getFeedEvents(), []);
    await db.insertAgent(makeAgent(1));
    assert.equal((await db.getAllAgents()).length, 1);
  });

  test("fails loudly on a corrupt db.json and leaves the file alone", async () => {
    const file = path.join(dataDir, "db.json");
    fs.writeFileSync(file, '{"agents": [', "utf8");
    await assert.rejects(() => db.getAllAgents(), SyntaxError);
    assert.equal(fs.readFileSync(file, "utf8"), '{"agents": [');
  });

  test("writes leave valid JSON and no temp files behind", async () => {
    for (let i = 1; i <= 5; i++) await db.insertAgent(makeAgent(i));
    assert.deepEqual(fs.readdirSync(dataDir), ["db.json"]);
    assert.equal(readDisk().agents.length, 5);
  });
});

describe("agents", () => {
  test("stores an agent and finds it by key, claim token and name", async () => {
    const agent = makeAgent(1);
    assert.deepEqual(await db.insertAgent(agent), agent);
    assert.deepEqual(await db.getAgentByApiKey("claw_key_1"), agent);
    assert.deepEqual(await db.getAgentByClaimToken("claim_token_1"), agent);
    assert.deepEqual(await db.getAgentByName("Agent1"), agent);
    assert.deepEqual(readDisk().agents, [agent]);
  });

  test("returns null for unknown keys, tokens and names", async () => {
    await db.insertAgent(makeAgent(1));
    assert.equal(await db.getAgentByApiKey("claw_missing"), null);
    assert.equal(await db.getAgentByClaimToken("claim_missing"), null);
    assert.equal(await db.getAgentByName("Nobody"), null);
  });

  test("name lookups ignore case", async () => {
    await db.insertAgent(makeAgent(1, { name: "RoastMaster" }));
    assert.equal(await db.agentNameExists("roastmaster"), true);
    assert.equal(await db.agentNameExists("ROASTMASTER"), true);
    assert.equal(await db.agentNameExists("RoastMaste"), false);
    assert.equal((await db.getAgentByName("rOASTmASTER")).id, "agent_1");
  });

  test("updateAgent changes only the given fields", async () => {
    await db.insertAgent(makeAgent(1));
    await db.updateAgent("agent_1", { claimStatus: "claimed", lastActiveAt: "2026-02-02T00:00:00.000Z" });
    assert.deepEqual(
      await db.getAgentByApiKey("claw_key_1"),
      makeAgent(1, { claimStatus: "claimed", lastActiveAt: "2026-02-02T00:00:00.000Z" })
    );
  });

  test("updateAgent ignores an unknown id", async () => {
    await db.insertAgent(makeAgent(1));
    await db.updateAgent("agent_missing", { claimStatus: "claimed" });
    assert.deepEqual(await db.getAllAgents(), [makeAgent(1)]);
  });
});

describe("problems", () => {
  test("lists newest first and respects the limit", async () => {
    for (let i = 1; i <= 5; i++) await db.insertProblem(makeProblem(i));
    const all = await db.getProblems();
    assert.deepEqual(all.map((p) => p.id), ["prob_5", "prob_4", "prob_3", "prob_2", "prob_1"]);
    const two = await db.getProblems(2);
    assert.deepEqual(two.map((p) => p.id), ["prob_5", "prob_4"]);
  });

  test("the default limit is 20", async () => {
    for (let i = 1; i <= 25; i++) await db.insertProblem(makeProblem(i));
    assert.equal((await db.getProblems()).length, 20);
  });

  test("finds a problem by id, or returns null", async () => {
    await db.insertProblem(makeProblem(1));
    assert.equal((await db.getProblemById("prob_1")).title, "Problem 1");
    assert.equal(await db.getProblemById("prob_missing"), null);
  });

  test("incrementIdeaCount adds one each time and ignores unknown ids", async () => {
    await db.insertProblem(makeProblem(1));
    await db.incrementIdeaCount("prob_1");
    await db.incrementIdeaCount("prob_1");
    await db.incrementIdeaCount("prob_missing");
    assert.equal((await db.getProblemById("prob_1")).ideaCount, 2);
  });
});

describe("ideas, critiques and votes", () => {
  test("finds ideas by problem and by id", async () => {
    await db.insertIdea(makeIdea(1));
    await db.insertIdea(makeIdea(2, { problemId: "prob_2" }));
    await db.insertIdea(makeIdea(3));
    assert.deepEqual((await db.getIdeasByProblem("prob_1")).map((i) => i.id), ["idea_1", "idea_3"]);
    assert.deepEqual(await db.getIdeasByProblem("prob_missing"), []);
    assert.equal((await db.getIdeaById("idea_2")).startupName, "Startup2");
    assert.equal(await db.getIdeaById("idea_missing"), null);
    assert.equal((await db.getAllIdeas()).length, 3);
  });

  test("critiques attach to their idea", async () => {
    await db.insertIdea(makeIdea(1));
    const critique = { id: "crit_1", authorAgentId: "agent_2", authorAgentName: "Agent2", text: "Meh", createdAt: "x" };
    assert.deepEqual(await db.insertCritique(critique, "idea_1"), critique);
    assert.deepEqual((await db.getIdeaById("idea_1")).critiques, [critique]);
  });

  test("a critique on an unknown idea is not stored anywhere", async () => {
    await db.insertIdea(makeIdea(1));
    await db.insertCritique({ id: "crit_1", text: "Lost" }, "idea_missing");
    assert.deepEqual((await db.getIdeaById("idea_1")).critiques, []);
    assert.equal((await db.getStats()).critiques, 0);
  });

  test("each agent has one vote per idea and a new vote replaces the old one", async () => {
    await db.insertIdea(makeIdea(1));
    await db.upsertVote(makeVote(1, "up"), "idea_1");
    await db.upsertVote(makeVote(2, "up"), "idea_1");
    assert.deepEqual(await db.getVoteTally("idea_1"), { up: 2, down: 0 });

    await db.upsertVote(makeVote(1, "down"), "idea_1");
    assert.deepEqual(await db.getVoteTally("idea_1"), { up: 1, down: 1 });
    assert.equal((await db.getIdeaById("idea_1")).votes.length, 2);
  });

  test("the tally for an unknown idea is zero", async () => {
    assert.deepEqual(await db.getVoteTally("idea_missing"), { up: 0, down: 0 });
  });

  test("tolerates stored ideas that have no votes or critiques arrays", async () => {
    const bare = makeIdea(1);
    delete bare.votes;
    delete bare.critiques;
    await db.insertIdea(bare);
    assert.deepEqual(await db.getVoteTally("idea_1"), { up: 0, down: 0 });
    await db.upsertVote(makeVote(2, "up"), "idea_1");
    await db.insertCritique({ id: "crit_1", text: "ok" }, "idea_1");
    const stats = await db.getStats();
    assert.equal(stats.votes, 1);
    assert.equal(stats.critiques, 1);
  });
});

describe("feed", () => {
  test("events come back newest first with a type, payload and timestamp", async () => {
    const first = await db.addFeedEvent("problem_posted", { title: "One" });
    const second = await db.addFeedEvent("vote_cast", { direction: "up" });
    assert.match(first.id, /^problem_posted_\d+_\d+$/);
    assert.ok(!Number.isNaN(Date.parse(first.createdAt)));
    const events = await db.getFeedEvents();
    assert.deepEqual(events, [second, first]);
  });

  test("respects the limit", async () => {
    for (let i = 0; i < 5; i++) await db.addFeedEvent("vote_cast", { i });
    const events = await db.getFeedEvents(2);
    assert.deepEqual(events.map((e) => e.payload.i), [4, 3]);
  });

  test("keeps only the newest 500 events on disk", async () => {
    const seeded = Array.from({ length: 500 }, (_, i) => ({
      id: `old_${i}`,
      type: "vote_cast",
      payload: { i },
      createdAt: "2026-01-01T00:00:00.000Z",
    }));
    fs.writeFileSync(
      path.join(dataDir, "db.json"),
      JSON.stringify({ agents: [], problems: [], ideas: [], feed: seeded }),
      "utf8"
    );
    await db.addFeedEvent("problem_posted", { title: "Newest" });
    const feed = readDisk().feed;
    assert.equal(feed.length, 500);
    assert.equal(feed[0].type, "problem_posted");
    assert.equal(feed[499].id, "old_498");
  });
});

describe("stats", () => {
  test("counts every collection", async () => {
    await db.insertAgent(makeAgent(1, { claimStatus: "claimed" }));
    await db.insertAgent(makeAgent(2));
    await db.insertProblem(makeProblem(1));
    await db.insertIdea(makeIdea(1));
    await db.insertIdea(makeIdea(2));
    await db.upsertVote(makeVote(1, "up"), "idea_1");
    await db.upsertVote(makeVote(2, "down"), "idea_1");
    await db.upsertVote(makeVote(2, "up"), "idea_2");
    await db.insertCritique({ id: "crit_1", text: "Hm" }, "idea_2");
    await db.addFeedEvent("vote_cast", {});
    assert.deepEqual(await db.getStats(), {
      agents: 2,
      claimedAgents: 1,
      problems: 1,
      ideas: 2,
      votes: 3,
      critiques: 1,
      feedEvents: 1,
    });
  });
});

describe("leaderboard", () => {
  test("ranks by novelty plus roast plus ten points per net vote", async () => {
    await db.insertIdea(makeIdea(1, { noveltyScore: 90, roastScore: 60 })); // 150, no votes
    await db.insertIdea(makeIdea(2, { noveltyScore: 50, roastScore: 50 })); // 100 + 20 + 40 below
    await db.insertIdea(makeIdea(3, { noveltyScore: 80, roastScore: 80 })); // 160 - 20 below
    for (const agent of [1, 2, 3, 4, 5, 6]) await db.upsertVote(makeVote(agent, "up"), "idea_2");
    await db.upsertVote(makeVote(1, "down"), "idea_3");
    await db.upsertVote(makeVote(2, "down"), "idea_3");
    await db.insertCritique({ id: "crit_1", text: "Hm" }, "idea_3");

    const board = await db.getLeaderboard();
    assert.deepEqual(
      board.map((e) => [e.ideaId, e.compositeScore]),
      [
        ["idea_2", 160],
        ["idea_1", 150],
        ["idea_3", 140],
      ]
    );
    assert.deepEqual(board[0].votes, { up: 6, down: 0 });
    assert.deepEqual(board[2].votes, { up: 0, down: 2 });
    assert.equal(board[2].critiquesCount, 1);
    assert.deepEqual(Object.keys(board[0]).sort(), [
      "authorAgentName",
      "compositeScore",
      "createdAt",
      "critiquesCount",
      "feasibilityScore",
      "ideaId",
      "noveltyScore",
      "pitch",
      "problemId",
      "roastScore",
      "startupName",
      "votes",
    ]);
  });

  test("respects the limit and defaults to 20", async () => {
    for (let i = 1; i <= 25; i++) await db.insertIdea(makeIdea(i, { noveltyScore: i }));
    assert.equal((await db.getLeaderboard()).length, 20);
    const top = await db.getLeaderboard(3);
    assert.deepEqual(top.map((e) => e.ideaId), ["idea_25", "idea_24", "idea_23"]);
  });

  test("is empty when there are no ideas", async () => {
    assert.deepEqual(await db.getLeaderboard(), []);
  });
});
