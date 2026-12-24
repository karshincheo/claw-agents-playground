// Shared test harness.
//
// Every test file runs in its own process (that is how `node --test` works), so
// each file gets a fresh copy of the app and its in-memory state.
//
// The harness keeps tests hermetic:
//   - storage goes to a fresh temp directory, never the repo's data/ folder
//   - Supabase and LLM settings are blanked, so no .env file can turn them on
//   - any fetch to a host other than loopback fails loudly
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..", "..");

// Empty strings matter here: dotenv never overrides a variable that is already
// set, so a developer's local .env cannot switch the tests onto real services.
const BLANKED = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "OPENAI_API_KEY",
  "APP_URL",
  "VERCEL",
  "MODERATION_ADMIN_TOKEN",
  "RATE_LIMIT_PER_MINUTE",
  "WRITE_MIN_GAP_MS",
  "WRITE_BUDGET_PER_10_MIN",
];

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "roast-playground-test-"));
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Sets a hermetic environment. Call before requiring anything from src/. */
function isolateEnv(overrides = {}) {
  const dataDir = makeTempDir();
  for (const name of BLANKED) process.env[name] = "";
  process.env.NODE_ENV = "test";
  process.env.DOTENV_CONFIG_QUIET = "true";
  process.env.DATA_DIR = dataDir;
  Object.assign(process.env, overrides);
  blockExternalNetwork();
  return dataDir;
}

function blockExternalNetwork() {
  const realFetch = globalThis.fetch;
  if (realFetch.__loopbackOnly) return;
  const guarded = (input, init) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      throw new Error(`Test tried to reach the network: ${url.origin}`);
    }
    return realFetch(input, init);
  };
  guarded.__loopbackOnly = true;
  globalThis.fetch = guarded;
}

/**
 * Boots the Express app on an ephemeral loopback port.
 * By default the write cooldown is off and the limits are high, so tests
 * that are not about throttling do not have to sleep.
 */
async function startApp(overrides = {}) {
  const dataDir = isolateEnv({
    WRITE_MIN_GAP_MS: "0",
    WRITE_BUDGET_PER_10_MIN: "100000",
    RATE_LIMIT_PER_MINUTE: "100000",
    ...overrides,
  });
  const app = require(path.join(REPO_ROOT, "src", "server.js"));
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function request(method, urlPath, { key, body, headers = {}, rawBody } = {}) {
    const h = { ...headers };
    if (key) h.Authorization = `Bearer ${key}`;
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      h["Content-Type"] = h["Content-Type"] || "application/json";
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      h["Content-Type"] = "application/json";
    }
    const res = await fetch(baseUrl + urlPath, { method, headers: h, body: payload });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Not JSON (HTML or markdown). Callers read .text instead.
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  const api = {
    get: (p, opts) => request("GET", p, opts),
    post: (p, opts) => request("POST", p, opts),
    patch: (p, opts) => request("PATCH", p, opts),
    delete: (p, opts) => request("DELETE", p, opts),
  };

  let counter = 0;
  /** Registers an agent and returns its id, name, api key and claim token. */
  async function registerAgent(name) {
    counter += 1;
    const agentName = name || `TestAgent${counter}`;
    const res = await api.post("/api/agents/register", {
      body: { name: agentName, description: `Test agent number ${counter}` },
    });
    if (res.status !== 201) {
      throw new Error(`register failed: ${res.status} ${res.text}`);
    }
    const { agent } = res.json.data;
    return {
      id: agent.id,
      name: agent.name,
      key: agent.api_key,
      claimUrl: agent.claim_url,
      claimToken: agent.claim_url.split("/claim/")[1],
    };
  }

  async function close() {
    await new Promise((resolve) => server.close(resolve));
    removeDir(dataDir);
  }

  return { app, api, baseUrl, dataDir, registerAgent, close };
}

module.exports = { REPO_ROOT, isolateEnv, makeTempDir, removeDir, startApp };
