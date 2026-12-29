import test, { TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CeraStore } from "../core/store.js";
import { startUiServer } from "../ui/server.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function startConsole(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-console-"));
  const store = new CeraStore(path.join(dir, ".cera"));
  const ui = await startUiServer({
    store, cliEntryAbsPath: path.join(ROOT, "dist/cli.js"), agentHome: dir, agentEnv: {}, port: 0,
  });
  t.after(async () => {
    await ui.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  sessions.set(ui.port, ui.headers["X-Cera-Session"]);
  return { dir, store, ui };
}

const sessions = new Map<number, string>();

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: string }

/** fetch() refuses to set Host and Origin, so talk to the socket the way a browser would. */
function send(
  port: number, method: string, target: string, headers: Record<string, string> = {}, body = ""
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: target, agent: false,
      headers: { "X-Cera-Session": sessions.get(port), "Content-Type": "application/json", ...headers } }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("console rejects foreign Host headers so DNS rebinding cannot read memory", async t => {
  const { store, ui } = await startConsole(t);
  await store.saveEntry({ tablet: "private", text: "local secret" });
  for (const host of [`attacker.example:${ui.port}`, `127.0.0.1.attacker.example:${ui.port}`, "attacker.example"]) {
    const res = await send(ui.port, "GET", "/api/state", { Host: host });
    assert.equal(res.status, 403, host);
    assert.doesNotMatch(res.body, /local secret/);
  }
  for (const host of [`127.0.0.1:${ui.port}`, `localhost:${ui.port}`, `LOCALHOST:${ui.port}`]) {
    assert.equal((await send(ui.port, "GET", "/api/state", { Host: host })).status, 200, host);
  }
});

test("console rejects writes and agent linking sent from another site", async t => {
  const { dir, store, ui } = await startConsole(t);
  await store.saveEntry({ tablet: "keep", text: "original" });
  await fs.mkdir(path.join(dir, ".cursor"));
  const host = `127.0.0.1:${ui.port}`;
  const note = JSON.stringify({ tablet: "keep", text: "planted by a web page" });
  // text/plain is a CORS "simple" request: a browser sends it with no preflight.
  for (const origin of ["https://attacker.example", "null", "http://127.0.0.1:1", `https://${host}`]) {
    const headers = { Host: host, Origin: origin, "Content-Type": "text/plain" };
    assert.equal((await send(ui.port, "POST", "/api/save", headers, note)).status, 403, origin);
    assert.equal((await send(ui.port, "POST", "/api/agents/link-all", headers)).status, 403, origin);
    assert.equal((await send(ui.port, "DELETE", "/api/tablets/keep", headers)).status, 403, origin);
  }
  assert.deepEqual((await store.getTablet("keep"))?.entries.map(e => e.text), ["original"]);
  await assert.rejects(fs.access(path.join(dir, ".cursor", "mcp.json")));

  const own = { Host: host, Origin: `http://${host}`, "Content-Type": "application/json" };
  assert.equal((await send(ui.port, "POST", "/api/save", own, note)).status, 200);
});

test("console responses forbid framing, sniffing and third-party content", async t => {
  const { ui } = await startConsole(t);
  for (const target of ["/", "/app.js", "/api/state", "/missing"]) {
    const { headers } = await send(ui.port, "GET", target);
    const csp = String(headers["content-security-policy"]);
    assert.match(csp, /default-src 'self'/, target);
    assert.match(csp, /frame-ancestors 'none'/, target);
    assert.equal(headers["x-content-type-options"], "nosniff", target);
  }
});

test("console static files stay inside the public folder", async t => {
  const { ui } = await startConsole(t);
  for (const target of [
    "/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json", "/..%5cpackage.json",
    "/..\\package.json", "//etc/passwd.json", "/x/../../package.json",
  ]) {
    const res = await send(ui.port, "GET", target);
    assert.notEqual(res.status, 200, target);
    assert.doesNotMatch(res.body, /cera-memory/, target);
  }
});

test("console refuses oversized bodies and keeps serving", async t => {
  const { store, ui } = await startConsole(t);
  const body = JSON.stringify({ tablet: "big", text: "x".repeat(600_000) });
  await send(ui.port, "POST", "/api/save", {}, body).then(
    res => assert.equal(res.status, 413), () => undefined
  );
  assert.equal(await store.getTablet("big"), null);
  assert.equal((await send(ui.port, "GET", "/api/state")).status, 200);
});

test("console page loads nothing from another host", async () => {
  for (const file of await fs.readdir(path.join(ROOT, "public"))) {
    if (!/\.(html|css|js|svg)$/.test(file)) continue;
    const text = await fs.readFile(path.join(ROOT, "public", file), "utf8");
    const urls = (text.match(/(?:https?:)?\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi) ?? [])
      .filter(url => url !== "http://www.w3.org");
    assert.deepEqual(urls, [], file);
  }
});

test("link-all continues past an unreadable agent config and reports it", async t => {
  const { dir, ui } = await startConsole(t);
  // Claude Code is inspected before Cursor, so its failure used to stop the loop.
  await fs.mkdir(path.join(dir, ".claude"));
  await fs.writeFile(path.join(dir, ".claude.json"), "{ // my note\n}");
  await fs.mkdir(path.join(dir, ".cursor"));
  const res = await send(ui.port, "POST", "/api/agents/link-all");
  const cursor = await fs.readFile(path.join(dir, ".cursor", "mcp.json"), "utf8").catch(() => "missing");
  assert.match(cursor, /"cera"/);
  assert.equal(res.status, 200);
  const { agents, errors } = JSON.parse(res.body);
  assert.equal(agents.find((a: { id: string }) => a.id === "cursor").linked, true);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].id, "claude-code");
  assert.match(errors[0].error, /Invalid JSON/);
  assert.equal(await fs.readFile(path.join(dir, ".claude.json"), "utf8"), "{ // my note\n}");
});

test("an unreadable agent config is never shown as linked or unlinked", async () => {
  const { agentState } = await import(pathToFileURL(path.join(ROOT, "public", "shared.js")).href);
  const base = { id: "cursor", detected: true, linked: false };
  assert.equal(agentState({ ...base, configError: "Invalid JSON" }, undefined), "unreadable");
  assert.equal(agentState(base, undefined), "detected");
  assert.equal(agentState({ ...base, detected: false }, undefined), "absent");
  assert.equal(agentState({ ...base, linked: true }, undefined), "linked");
  assert.equal(agentState({ ...base, linked: true }, { ok: true, configLinked: true }), "verified");
});

