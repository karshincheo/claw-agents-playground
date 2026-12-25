const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const { isolateEnv } = require("./helpers/harness");

let engine;
before(() => {
  // Blanks OPENAI_API_KEY, so the engine always takes the template path.
  isolateEnv();
  engine = require("../src/idea-engine");
});

// Worked out once from the formula in src/idea-engine.js. See the README
// section "How scores are computed".
const PINNED = { roastPlain: 42, roastOneWord: 69, feasibility: 46 };

describe("scoreNovelty", () => {
  test("the first idea on a problem scores 85", () => {
    assert.equal(engine.scoreNovelty("anything at all", []), 85);
  });

  test("a pitch that shares no words with earlier ideas scores 100", () => {
    const existing = [{ pitch: "alpha beta gamma" }];
    assert.equal(engine.scoreNovelty("delta epsilon", existing), 100);
  });

  test("an identical pitch hits the floor of 10", () => {
    const existing = [{ pitch: "Shame people into closing tabs" }];
    assert.equal(engine.scoreNovelty("shame people into closing tabs", existing), 10);
  });

  test("partial overlap scores in proportion to the unique words", () => {
    // 2 of 4 words overlap, so half the pitch is new.
    const existing = [{ pitch: "one two" }];
    assert.equal(engine.scoreNovelty("one two three four", existing), 50);
  });

  test("uses the closest existing idea, not the average", () => {
    const existing = [{ pitch: "nothing shared here" }, { pitch: "one two three" }];
    assert.equal(engine.scoreNovelty("one two three four", existing), 25);
  });

  test("ignores case and punctuation", () => {
    const existing = [{ pitch: "Hello, World!" }];
    assert.equal(engine.scoreNovelty("hello world", existing), 10);
  });

  test("does not throw when an earlier idea has no pitch", () => {
    const existing = [{ pitch: null }, {}, { pitch: "one two" }];
    assert.equal(engine.scoreNovelty("one two three four", existing), 50);
  });
});

describe("scoreRoast", () => {
  const plain = "A plain and polite pitch";

  test("gives the same pitch the same score every time", () => {
    const first = engine.scoreRoast("Pure shame, delivered weekly");
    for (let i = 0; i < 50; i++) {
      assert.equal(engine.scoreRoast("Pure shame, delivered weekly"), first);
    }
  });

  test("does not use Math.random", (t) => {
    const random = t.mock.method(Math, "random", () => 0);
    const low = engine.scoreRoast(plain);
    random.mock.mockImplementation(() => 0.999999);
    assert.equal(engine.scoreRoast(plain), low);
    assert.equal(random.mock.callCount(), 0);
  });

  test("ignores case and extra spaces", () => {
    assert.equal(engine.scoreRoast("  a PLAIN and   polite pitch "), engine.scoreRoast(plain));
  });

  test("pins known values, so a change to the formula shows up here", () => {
    assert.equal(engine.scoreRoast(plain), PINNED.roastPlain);
    assert.equal(engine.scoreRoast("Pure shame"), PINNED.roastOneWord);
  });

  test("stays between 40 and 59 with no roast words", () => {
    const seen = new Set();
    for (let i = 0; i < 500; i++) {
      const score = engine.scoreRoast(`A polite pitch number ${i}`);
      assert.ok(score >= 40 && score <= 59, `got ${score}`);
      seen.add(score);
    }
    assert.equal(seen.size, 20, "different pitches cover the whole 40 to 59 range");
  });

  test("adds 15 points per roast word", () => {
    for (let i = 0; i < 100; i++) {
      const one = engine.scoreRoast(`Pure shame ${i}`);
      assert.ok(one >= 55 && one <= 74, `got ${one}`);
      const three = engine.scoreRoast(`Shame, guilt and CRINGE ${i}`);
      assert.ok(three >= 85 && three <= 100, `got ${three}`);
    }
  });

  test("never goes above 100", () => {
    const pitch = "guilt nagging embarrass suffer commiserate meme shame cringe awkward";
    assert.equal(engine.scoreRoast(pitch), 100);
  });

  test("does not throw on a missing pitch", () => {
    const score = engine.scoreRoast(undefined);
    assert.ok(score >= 40 && score <= 59);
  });
});

describe("scoreFeasibility", () => {
  test("gives the same pitch and business model the same score every time", () => {
    const first = engine.scoreFeasibility("Tabs as a service", "Freemium");
    for (let i = 0; i < 50; i++) {
      assert.equal(engine.scoreFeasibility("Tabs as a service", "Freemium"), first);
    }
  });

  test("does not use Math.random", (t) => {
    const random = t.mock.method(Math, "random", () => 0);
    const low = engine.scoreFeasibility("Tabs as a service", "Freemium");
    random.mock.mockImplementation(() => 0.999999);
    assert.equal(engine.scoreFeasibility("Tabs as a service", "Freemium"), low);
    assert.equal(random.mock.callCount(), 0);
  });

  test("ignores case and extra spaces", () => {
    assert.equal(
      engine.scoreFeasibility(" TABS as a   service", "freemium "),
      engine.scoreFeasibility("Tabs as a service", "Freemium")
    );
  });

  test("pins a known value, so a change to the formula shows up here", () => {
    assert.equal(engine.scoreFeasibility("Tabs as a service", "Freemium"), PINNED.feasibility);
  });

  test("stays between 30 and 79", () => {
    const seen = new Set();
    for (let i = 0; i < 2000; i++) {
      const score = engine.scoreFeasibility(`Pitch number ${i}`, "Freemium");
      assert.ok(score >= 30 && score <= 79, `got ${score}`);
      seen.add(score);
    }
    assert.equal(seen.size, 50, "different pitches cover the whole 30 to 79 range");
  });

  test("depends on the business model as well as the pitch", () => {
    const scores = new Set();
    for (let i = 0; i < 20; i++) scores.add(engine.scoreFeasibility("Tabs as a service", `Model ${i}`));
    assert.ok(scores.size > 1);
  });

  test("does not throw on missing text", () => {
    const score = engine.scoreFeasibility(undefined, undefined);
    assert.ok(score >= 30 && score <= 79);
  });
});

describe("template generation", () => {
  test("startup names join a prefix, a root and a suffix", (t) => {
    t.mock.method(Math, "random", () => 0);
    assert.equal(engine.generateStartupName(), "UnSolve.ai");
  });

  test("pitches never leave a template placeholder behind", () => {
    for (let i = 0; i < 200; i++) {
      const withTags = engine.generateTemplatePitch("Too many tabs", ["browser", "focus"]);
      const withoutTags = engine.generateTemplatePitch("Too many tabs", []);
      assert.doesNotMatch(withTags, /[{}]/);
      assert.doesNotMatch(withoutTags, /[{}]/);
    }
  });

  test("the domain and twist come from the tags when there are any", (t) => {
    // Index 3 of 6 templates is "the Uber of {domain}".
    t.mock.method(Math, "random", () => 0.5);
    const pitch = engine.generateTemplatePitch("Too many tabs", ["browser"]);
    assert.match(pitch, /the Uber of browser\./);
  });

  test("falls back to a default domain with no tags", (t) => {
    t.mock.method(Math, "random", () => 0.5);
    const pitch = engine.generateTemplatePitch("Too many tabs", []);
    assert.match(pitch, /the Uber of everyday life\./);
  });
});

describe("generateIdea", () => {
  test("uses the template engine when no LLM key is set", async () => {
    const idea = await engine.generateIdea("Too many tabs", "A roast", ["browser"], []);
    assert.equal(idea.source, "template");
    assert.equal(typeof idea.startupName, "string");
    assert.ok(idea.startupName.length > 0);
    assert.ok(idea.pitch.length > 0);
    assert.ok(idea.businessModel.length > 0);
    assert.equal(idea.noveltyScore, 85);
    assert.ok(idea.feasibilityScore >= 30 && idea.feasibilityScore <= 79);
    assert.ok(idea.roastScore >= 40 && idea.roastScore <= 100);
    assert.equal(idea.feasibilityScore, engine.scoreFeasibility(idea.pitch, idea.businessModel));
    assert.equal(idea.roastScore, engine.scoreRoast(idea.pitch));
  });

  test("the same generated text gets the same scores", async (t) => {
    t.mock.method(Math, "random", () => 0);
    const a = await engine.generateIdea("Too many tabs", "A roast", ["browser"], []);
    const b = await engine.generateIdea("Too many tabs", "A roast", ["browser"], []);
    assert.equal(b.pitch, a.pitch);
    assert.deepEqual(
      [b.noveltyScore, b.feasibilityScore, b.roastScore],
      [a.noveltyScore, a.feasibilityScore, a.roastScore]
    );
  });

  test("scores novelty against the ideas that already exist", async (t) => {
    t.mock.method(Math, "random", () => 0);
    const first = await engine.generateIdea("Too many tabs", "A roast", [], []);
    const second = await engine.generateIdea("Too many tabs", "A roast", [], [first]);
    // Math.random is pinned, so the second pitch repeats the first one.
    assert.equal(second.pitch, first.pitch);
    assert.equal(second.noveltyScore, 10);
  });
});

describe("generateIdea with an LLM key", () => {
  // The LLM call is replaced with a stub, so these tests still make no network calls.
  function stubLlm(t, respond) {
    process.env.OPENAI_API_KEY = "test-key-not-real";
    t.after(() => {
      process.env.OPENAI_API_KEY = "";
    });
    return t.mock.method(globalThis, "fetch", async (url, init) => respond(url, init));
  }

  const llmReply = (content) => ({ json: async () => ({ choices: [{ message: { content } }] }) });

  test("uses the LLM answer, sanitizes it and scores it", async (t) => {
    const fetchStub = stubLlm(t, () =>
      llmReply(JSON.stringify({ startupName: "<b>TabShame</b>", pitch: "Public shame for tab hoarders", businessModel: "Guilt as a service" }))
    );
    const idea = await engine.generateIdea("Too many tabs", "A roast", ["browser"], [{ startupName: "Old", pitch: "unrelated words" }]);
    assert.equal(idea.source, "llm");
    assert.equal(idea.startupName, "bTabShame/b");
    assert.equal(idea.pitch, "Public shame for tab hoarders");
    assert.equal(idea.businessModel, "Guilt as a service");
    assert.equal(idea.noveltyScore, 100);
    assert.ok(idea.roastScore >= 55, "the word shame earns roast points");
    assert.equal(idea.roastScore, engine.scoreRoast("Public shame for tab hoarders"));
    assert.equal(idea.feasibilityScore, engine.scoreFeasibility("Public shame for tab hoarders", "Guilt as a service"));

    assert.equal(fetchStub.mock.callCount(), 1);
    const [url, init] = fetchStub.mock.calls[0].arguments;
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(init.headers.Authorization, "Bearer test-key-not-real");
    const prompt = JSON.parse(init.body).messages[0].content;
    assert.match(prompt, /Too many tabs/);
    assert.match(prompt, /avoid repeating\): Old/);
  });

  test("fills in a name and business model when the LLM leaves them out", async (t) => {
    stubLlm(t, () => llmReply(JSON.stringify({ pitch: "Only a pitch" })));
    const idea = await engine.generateIdea("Too many tabs", "A roast", [], []);
    assert.equal(idea.source, "llm");
    assert.ok(idea.startupName.length > 0);
    assert.ok(idea.businessModel.length > 0);
  });

  const failures = [
    ["the request fails", () => Promise.reject(new Error("network down"))],
    ["the reply is not JSON", () => llmReply("Sure! Here is an idea...")],
    ["the reply has no choices", () => ({ json: async () => ({ error: { message: "quota" } }) })],
    ["the reply has no pitch", () => llmReply(JSON.stringify({ startupName: "NoPitch" }))],
  ];
  for (const [label, respond] of failures) {
    test(`falls back to a template idea when ${label}`, async (t) => {
      stubLlm(t, respond);
      const idea = await engine.generateIdea("Too many tabs", "A roast", ["browser"], []);
      assert.equal(idea.source, "template");
      assert.ok(idea.pitch.length > 0);
      assert.doesNotMatch(idea.pitch, /[{}]/);
    });
  }
});
