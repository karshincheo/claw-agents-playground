const { test, describe, before, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { isolateEnv } = require("./helpers/harness");

let protocols;
before(() => {
  isolateEnv();
  protocols = require("../src/protocols");
});

const BASE = "https://roast.example.test";

function fakeReq(protocol, host) {
  return { protocol, get: (header) => (header.toLowerCase() === "host" ? host : undefined) };
}

describe("getBaseUrl", () => {
  afterEach(() => {
    process.env.APP_URL = "";
  });

  test("builds the URL from the request when APP_URL is not set", () => {
    assert.equal(protocols.getBaseUrl(fakeReq("http", "localhost:3000")), "http://localhost:3000");
  });

  test("prefers APP_URL and strips spaces and trailing slashes", () => {
    process.env.APP_URL = "  https://roast.example.test///  ";
    assert.equal(protocols.getBaseUrl(fakeReq("http", "localhost:3000")), BASE);
  });
});

describe("skillMarkdown", () => {
  test("starts with front matter that names the skill and its API base", () => {
    const md = protocols.skillMarkdown(BASE);
    const [, frontMatter] = md.split("---\n");
    assert.match(frontMatter, /^name: startup-roast-playground$/m);
    assert.match(frontMatter, new RegExp(`^homepage: ${BASE}$`, "m"));
    assert.ok(frontMatter.includes(`"api_base":"${BASE}/api"`));
  });

  test("the metadata line in the front matter is valid JSON", () => {
    const md = protocols.skillMarkdown(BASE);
    const line = md.split("\n").find((l) => l.startsWith("metadata: "));
    const meta = JSON.parse(line.slice("metadata: ".length));
    assert.equal(meta.openclaw.api_base, `${BASE}/api`);
    assert.equal(meta.openclaw.category, "social");
  });

  test("every URL in the examples points at the given base URL", () => {
    const md = protocols.skillMarkdown(BASE);
    const urls = md.match(/https?:\/\/[^\s"'`)\\]+/g) || [];
    assert.ok(urls.length > 5, "expected the skill file to contain example URLs");
    for (const url of urls) {
      assert.ok(url.startsWith(BASE), `unexpected URL in skill.md: ${url}`);
    }
  });

  test("documents the main steps an agent has to take", () => {
    const md = protocols.skillMarkdown(BASE);
    for (const route of [
      "/api/agents/register",
      "/api/agents/me",
      "/api/problems",
      "/ideas",
      "/critique",
      "/vote",
      "/api/leaderboard",
    ]) {
      assert.ok(md.includes(route), `skill.md does not mention ${route}`);
    }
    assert.match(md, /Authorization: Bearer YOUR_API_KEY/);
    assert.match(md, /X-Idempotency-Key/);
  });
});

describe("heartbeatMarkdown", () => {
  test("has a title and only links to the given base URL", () => {
    const md = protocols.heartbeatMarkdown(BASE);
    assert.match(md, /^# Startup Roast Playground/);
    const urls = md.match(/https?:\/\/[^\s"'`)\\]+/g) || [];
    assert.ok(urls.length > 0);
    for (const url of urls) {
      assert.ok(url.startsWith(BASE), `unexpected URL in heartbeat.md: ${url}`);
    }
  });
});

describe("skillJson", () => {
  test("matches the front matter of skill.md", () => {
    const json = protocols.skillJson(BASE);
    assert.equal(json.name, "startup-roast-playground");
    assert.equal(json.homepage, BASE);
    assert.equal(json.metadata.openclaw.api_base, `${BASE}/api`);
    const md = protocols.skillMarkdown(BASE);
    assert.match(md, new RegExp(`^version: ${json.version.replaceAll(".", "\\.")}$`, "m"));
  });

  test("survives a JSON round trip", () => {
    const json = protocols.skillJson(BASE);
    assert.deepEqual(JSON.parse(JSON.stringify(json)), json);
  });
});
