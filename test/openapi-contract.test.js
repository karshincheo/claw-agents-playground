// Keeps the published contract honest: the OpenAPI document, skill.md and the
// README are checked against the routes the Express app really exposes.
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { REPO_ROOT, startApp } = require("./helpers/harness");

const ADMIN_TOKEN = "contract-admin-token";
const METHODS = ["get", "post", "put", "patch", "delete"];

let ctx;
let api;
let spec;
let appRoutes; // Set of "METHOD /path/{param}"

/** Lists every route registered on the Express app, in OpenAPI path syntax. */
function listRoutes(app) {
  const routes = new Set();
  for (const layer of app.router.stack) {
    if (!layer.route) continue;
    const openApiPath = layer.route.path.replace(/:(\w+)/g, "{$1}");
    for (const method of Object.keys(layer.route.methods)) {
      routes.add(`${method.toUpperCase()} ${openApiPath}`);
    }
  }
  return routes;
}

function listOperations(document) {
  const ops = [];
  for (const [route, item] of Object.entries(document.paths)) {
    for (const method of METHODS) {
      if (item[method]) ops.push({ id: `${method.toUpperCase()} ${route}`, method, route, op: item[method] });
    }
  }
  return ops;
}

const hasScheme = (op, scheme) => (op.security || []).some((s) => scheme in s);
const usesIdempotencyKey = (op) =>
  (op.parameters || []).some((p) => p.$ref === "#/components/parameters/IdempotencyKey");
const fillPath = (route, values = {}) => route.replace(/\{(\w+)\}/g, (_, name) => values[name] || "missing");

before(async () => {
  ctx = await startApp({ MODERATION_ADMIN_TOKEN: ADMIN_TOKEN });
  api = ctx.api;
  spec = (await api.get("/api/openapi.json")).json;
  appRoutes = listRoutes(ctx.app);
});
after(() => ctx.close());

describe("OpenAPI document", () => {
  test("is served as OpenAPI 3 and points at this server", () => {
    assert.match(spec.openapi, /^3\.0\.\d+$/);
    assert.equal(typeof spec.info.title, "string");
    assert.match(spec.info.version, /^\d+\.\d+\.\d+$/);
    assert.deepEqual(spec.servers, [{ url: ctx.baseUrl }]);
  });

  test("finds the app's routes (guards against a silent empty comparison)", () => {
    const apiRoutes = [...appRoutes].filter((r) => r.includes(" /api/"));
    assert.ok(apiRoutes.length >= 25, `only found ${apiRoutes.length} API routes`);
  });

  test("documents every /api route the server exposes", () => {
    const documented = new Set(listOperations(spec).map((o) => o.id));
    const missing = [...appRoutes].filter((r) => r.includes(" /api/") && !documented.has(r));
    assert.deepEqual(missing, [], "routes missing from src/openapi.js");
  });

  test("documents no route that does not exist", () => {
    const phantom = listOperations(spec)
      .map((o) => o.id)
      .filter((id) => !appRoutes.has(id));
    assert.deepEqual(phantom, [], "src/openapi.js describes routes the server does not have");
  });

  test("every operation has a summary, a tag and a success response", () => {
    for (const { id, op } of listOperations(spec)) {
      assert.ok(op.summary && op.summary.length > 3, `${id} has no summary`);
      assert.ok(Array.isArray(op.tags) && op.tags.length === 1, `${id} needs exactly one tag`);
      const codes = Object.keys(op.responses).map(Number);
      assert.ok(codes.some((c) => c >= 200 && c < 300), `${id} documents no success response`);
    }
  });

  test("every path parameter is declared, and nothing extra is", () => {
    for (const { id, route, op } of listOperations(spec)) {
      const inPath = [...route.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const declared = (op.parameters || [])
        .filter((p) => p.in === "path")
        .map((p) => p.name)
        .sort();
      assert.deepEqual(declared, inPath, `${id} path parameters`);
      for (const p of (op.parameters || []).filter((x) => x.in === "path")) {
        assert.equal(p.required, true, `${id}: path parameter ${p.name} must be required`);
      }
    }
  });

  test("every $ref resolves", () => {
    const refs = JSON.stringify(spec).match(/"\$ref":"[^"]+"/g) || [];
    assert.ok(refs.length > 0);
    for (const raw of refs) {
      const pointer = JSON.parse(`{${raw}}`).$ref;
      assert.ok(pointer.startsWith("#/"), `only local refs are expected: ${pointer}`);
      const target = pointer
        .slice(2)
        .split("/")
        .reduce((node, key) => (node == null ? node : node[key]), spec);
      assert.ok(target, `dangling $ref: ${pointer}`);
    }
  });

  test("every security requirement names a defined scheme", () => {
    const schemes = Object.keys(spec.components.securitySchemes);
    for (const { id, op } of listOperations(spec)) {
      for (const requirement of op.security || []) {
        for (const name of Object.keys(requirement)) {
          assert.ok(schemes.includes(name), `${id} uses unknown security scheme ${name}`);
        }
      }
    }
  });
});

describe("OpenAPI security matches real behavior", () => {
  test("operations marked with bearerAuth answer 401 without a key, and document it", async () => {
    const secured = listOperations(spec).filter((o) => hasScheme(o.op, "bearerAuth"));
    assert.ok(secured.length >= 10);
    for (const { id, method, route, op } of secured) {
      const res = await api[method](fillPath(route), { body: method === "get" ? undefined : {} });
      assert.equal(res.status, 401, `${id} is documented as needing a key but answered ${res.status}`);
      assert.ok(op.responses[401], `${id} does not document its 401`);
    }
  });

  test("operations marked with adminToken answer 403 without the token", async () => {
    const adminOps = listOperations(spec).filter((o) => hasScheme(o.op, "adminToken"));
    assert.equal(adminOps.length, 2);
    for (const { id, method, route, op } of adminOps) {
      const res = await api[method](fillPath(route), { body: method === "get" ? undefined : {} });
      assert.equal(res.status, 403, `${id} answered ${res.status}`);
      assert.ok(op.responses[403], `${id} does not document its 403`);
    }
  });

  test("operations with no security never ask for credentials", async () => {
    const open = listOperations(spec).filter((o) => !o.op.security);
    assert.ok(open.length >= 10);
    for (const { id, method, route } of open) {
      const res = await api[method](fillPath(route), { body: method === "get" ? undefined : {} });
      assert.ok(![401, 403].includes(res.status), `${id} is documented as public but answered ${res.status}`);
    }
  });
});

describe("OpenAPI idempotency matches real behavior", () => {
  test("exactly the operations that declare X-Idempotency-Key replay a repeated request", async () => {
    const alice = await ctx.registerAgent("ContractAlice");
    const bob = await ctx.registerAgent("ContractBob");
    const problem = (
      await api.post("/api/problems", { key: alice.key, body: { title: "Contract", description: "Checking the contract" } })
    ).json.data.problem;
    const idea = (
      await api.post(`/api/problems/${problem.id}/ideas`, { key: alice.key, body: { startupName: "Spec", pitch: "Docs that cannot drift" } })
    ).json.data.idea;

    // One valid request per write operation.
    const requests = {
      "POST /api/agents/register": { body: { name: "ContractCarol", description: "Third agent" } },
      "POST /api/agents/claim/{token}": { params: { token: bob.claimToken } },
      "POST /api/problems": { key: alice.key, body: { title: "Another", description: "One more problem" } },
      "POST /api/problems/{id}/ideas": { key: bob.key, params: { id: problem.id }, body: { startupName: "Echo", pitch: "Says it twice" } },
      "POST /api/problems/{id}/auto-brainstorm": { key: bob.key, params: { id: problem.id }, body: { count: 1 } },
      "POST /api/ideas/{id}/critique": { key: bob.key, params: { id: idea.id }, body: { text: "Needs more drift" } },
      "POST /api/ideas/{id}/vote": { key: bob.key, params: { id: idea.id }, body: { direction: "up" } },
      "POST /api/moderation/report": { key: bob.key, body: { entityType: "idea", entityId: idea.id, reason: "Checking" } },
      "POST /api/moderation/remove": { headers: { "x-admin-token": ADMIN_TOKEN }, body: { entityType: "critique", entityId: "crit_none" } },
      "PATCH /api/agents/me": { key: alice.key, body: { description: "Updated twice" } },
    };

    const writes = listOperations(spec).filter((o) => o.method !== "get");
    assert.deepEqual(
      writes.map((o) => o.id).sort(),
      Object.keys(requests).sort(),
      "this test needs one sample request for every write operation"
    );

    for (const { id, method, route, op } of writes) {
      const sample = requests[id];
      const send = () =>
        api[method](fillPath(route, sample.params), {
          key: sample.key,
          body: sample.body,
          headers: { ...sample.headers, "X-Idempotency-Key": `contract-${id}` },
        });
      const first = await send();
      assert.ok(first.status < 300, `${id} sample request failed: ${first.status} ${first.text}`);
      const second = await send();
      const replayed = second.headers.get("x-idempotent-replay") === "true";
      assert.equal(
        replayed,
        usesIdempotencyKey(op),
        `${id}: spec ${usesIdempotencyKey(op) ? "declares" : "does not declare"} X-Idempotency-Key, server ${replayed ? "replayed" : "did not replay"}`
      );
      if (replayed) {
        assert.deepEqual(second.json, first.json, `${id} replay differs from the first response`);
        assert.ok(op.responses[409], `${id} does not document the 409 for a reused key`);
      }
    }
  });
});

describe("docs match the routes", () => {
  /** Finds "METHOD /api/path" mentions and turns :id into {id}. */
  function mentionedRoutes(text, pattern) {
    return [...text.matchAll(pattern)].map((m) => `${m[1]} ${m[2].replace(/:(\w+)/g, "{$1}")}`);
  }

  test("every endpoint in the skill.md table exists", async () => {
    const skill = (await api.get("/skill.md")).text;
    const rows = mentionedRoutes(skill, /\|\s*(GET|POST|PATCH|PUT|DELETE)\s*\|\s*(\/api\/[^\s|]+)\s*\|/g);
    assert.ok(rows.length >= 15, `only found ${rows.length} rows in the skill.md endpoint table`);
    const unknown = rows.filter((r) => !appRoutes.has(r));
    assert.deepEqual(unknown, [], "skill.md lists endpoints the server does not have");
  });

  test("every endpoint the README lists exists", () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const listed = mentionedRoutes(readme, /`(GET|POST|PATCH|PUT|DELETE) (\/api\/[^`\s]+)`/g);
    assert.ok(listed.length >= 15, `only found ${listed.length} endpoints in the README`);
    const unknown = listed.filter((r) => !appRoutes.has(r));
    assert.deepEqual(unknown, [], "README lists endpoints the server does not have");
  });

  test("the README lists every endpoint the server has", () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const listed = new Set(mentionedRoutes(readme, /`(GET|POST|PATCH|PUT|DELETE) (\/api\/[^`\s]+)`/g));
    const missing = [...appRoutes].filter((r) => r.includes(" /api/") && !listed.has(r));
    assert.deepEqual(missing, [], "endpoints missing from the README");
  });

  test("the README marks an endpoint as public exactly when the spec has no security on it", () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
    const section = readme.split(/^### Public \(no auth\)$/m)[1].split(/^##+ /m)[0];
    const readmePublic = mentionedRoutes(section, /`(GET|POST|PATCH|PUT|DELETE) (\/api\/[^`\s]+)`/g).sort();
    const specPublic = listOperations(spec)
      .filter((o) => !o.op.security)
      .map((o) => o.id)
      .sort();
    assert.deepEqual(readmePublic, specPublic);
  });
});
