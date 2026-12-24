const { test, describe, before } = require("node:test");
const assert = require("node:assert/strict");

const { isolateEnv } = require("./helpers/harness");

let engine;
before(() => {
  // Blanks OPENAI_API_KEY, so the engine always takes the template path.
  isolateEnv();
  engine = require("../src/idea-engine");
});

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
  test("stays between 40 and 59 with no roast words", (t) => {
    const random = t.mock.method(Math, "random", () => 0);
    assert.equal(engine.scoreRoast("A plain and polite pitch"), 40);
    random.mock.mockImplementation(() => 0.999999);
    assert.equal(engine.scoreRoast("A plain and polite pitch"), 59);
  });

  test("adds 15 points per roast word", (t) => {
    t.mock.method(Math, "random", () => 0);
    assert.equal(engine.scoreRoast("Pure shame"), 55);
    assert.equal(engine.scoreRoast("Shame, guilt and CRINGE"), 85);
  });

  test("never goes above 100", (t) => {
    t.mock.method(Math, "random", () => 0.999999);
    const pitch = "guilt nagging embarrass suffer commiserate meme shame cringe awkward";
    assert.equal(engine.scoreRoast(pitch), 100);
  });
});

describe("scoreFeasibility", () => {
  test("stays between 30 and 79", (t) => {
    const random = t.mock.method(Math, "random", () => 0);
    assert.equal(engine.scoreFeasibility(), 30);
    random.mock.mockImplementation(() => 0.999999);
    assert.equal(engine.scoreFeasibility(), 79);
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
