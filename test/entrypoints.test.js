// The ways the app is started: `npm start` (node src/server.js), the Vercel
// entry (api/index.js), and the package metadata that points at them.
const { test, describe, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { setTimeout: sleep } = require("node:timers/promises");

const { REPO_ROOT, isolateEnv, makeTempDir, removeDir } = require("./helpers/harness");

isolateEnv();
const tempDirs = [process.env.DATA_DIR];
after(() => tempDirs.forEach(removeDir));

function childEnv(extra = {}) {
  const dataDir = makeTempDir();
  tempDirs.push(dataDir);
  // Start from the hermetic env of this process, with production-like logging.
  return { ...process.env, NODE_ENV: "", DATA_DIR: dataDir, ...extra };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

function waitForExit(child) {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

describe("node src/server.js", () => {
  test("listens on PORT, serves the dashboard and the API, and stores data in DATA_DIR", async () => {
    const port = await freePort();
    const env = childEnv({ PORT: String(port) });
    const child = spawn(process.execPath, ["src/server.js"], { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const exited = waitForExit(child);

    try {
      let home = null;
      for (let attempt = 0; attempt < 100 && !home; attempt++) {
        try {
          home = await fetch(`http://127.0.0.1:${port}/`);
        } catch {
          if (child.exitCode !== null) break;
          await sleep(100);
        }
      }
      assert.ok(home, `server never answered. Output:\n${output}`);
      assert.equal(home.status, 200);
      assert.match(await home.text(), /<html/i);

      const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
      assert.equal(health.data.status, "ok");
      assert.equal(health.data.backend.mode, "file");

      const register = await fetch(`http://127.0.0.1:${port}/api/agents/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "BootCheck", description: "Started from the command line" }),
      });
      assert.equal(register.status, 201);
      const onDisk = JSON.parse(fs.readFileSync(path.join(env.DATA_DIR, "db.json"), "utf8"));
      assert.deepEqual(onDisk.agents.map((a) => a.name), ["BootCheck"]);

      assert.match(output, new RegExp(`running on port ${port}`));
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  });
});

describe("api/index.js (Vercel entry)", () => {
  test("exports the Express app", () => {
    const entry = require(path.join(REPO_ROOT, "api", "index.js"));
    const app = require(path.join(REPO_ROOT, "src", "server.js"));
    assert.equal(entry, app);
    assert.equal(typeof entry, "function", "Vercel calls the export as a request handler");
    assert.equal(typeof entry.listen, "function");
  });

  test("importing the app does not open a port, with or without VERCEL set", async () => {
    // If importing started a server, the child would never exit on its own.
    for (const vercel of ["", "1"]) {
      const child = spawn(process.execPath, ["-e", "require('./api/index.js')"], {
        cwd: REPO_ROOT,
        env: childEnv({ VERCEL: vercel, PORT: String(await freePort()) }),
        stdio: "ignore",
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      const { code, signal } = await waitForExit(child);
      clearTimeout(timer);
      assert.equal(signal, null, `VERCEL=${JSON.stringify(vercel)}: the import kept the process alive`);
      assert.equal(code, 0);
    }
  });
});

describe("package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));

  test("main and the start scripts point at the server file", () => {
    assert.equal(pkg.main, "src/server.js");
    assert.ok(fs.existsSync(path.join(REPO_ROOT, pkg.main)));
    assert.match(pkg.scripts.start, /node src\/server\.js$/);
    assert.match(pkg.scripts.dev, /node src\/server\.js$/);
  });

  test("the name is a valid npm package name", () => {
    assert.match(pkg.name, /^[a-z0-9][a-z0-9._-]*$/);
    assert.ok(!pkg.name.endsWith("-"));
  });

  test("the license field agrees with the LICENSE file", () => {
    const license = fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8");
    assert.equal(pkg.license, "MIT");
    assert.match(license, /^MIT License/);
  });

  test("declares the Node version the code and CI use", () => {
    assert.equal(pkg.engines.node, ">=20");
    const ci = fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    assert.match(ci, /node-version: 20\b/);
  });

  test("the lockfile is in step with package.json", () => {
    const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
    const root = lock.packages[""];
    assert.equal(lock.name, pkg.name);
    assert.equal(root.name, pkg.name);
    assert.equal(root.license, pkg.license);
    assert.deepEqual(root.dependencies, pkg.dependencies);
    assert.deepEqual(root.engines, pkg.engines);
  });
});
