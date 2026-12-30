import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CeraStore } from "../core/store.js";
import { estimateTokens } from "../core/format.js";
import {
  getAgentTargets,
  linkAgent,
  unlinkAgent,
  verifyMcpConnection,
} from "../integrator/agents.js";
import { findRunningUiServer, openInBrowser, startUiServer } from "../ui/server.js";

const execFileAsync = promisify(execFile);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_CLI = path.resolve(__dirname, "../cli.js");

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("5 concurrent agents writing to the same tablet lose zero entries and preserve hard token cap", async () => {
  const dir = await makeTempDir("cera-conc-");
  try {
    const store = new CeraStore(dir);
    const agents = ["claude", "codex", "cursor", "antigravity", "windsurf"];

    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 25; i++) {
      const agent = agents[i % agents.length];
      writes.push(
        store.saveEntry({
          tablet: "shared-proj",
          text: `${agent} milestone #${i}: verified zero-conflict append path and thermal budget enforcement`,
          kind: i % 3 === 0 ? "decision" : "fact",
          agent,
        })
      );
    }

    await Promise.all(writes);

    const view = await store.getTablet("shared-proj");
    assert.ok(view, "tablet should exist");
    assert.equal(view.rev, 25, "all 25 concurrent writes must increment rev atomically");

    const archived = await store.readArchive("shared-proj", 100);
    assert.equal(
      view.entries.length + archived.length,
      25,
      "active + archived must equal all 25 entries with zero lost writes"
    );
    assert.ok(
      view.activeTokens <= 520,
      `active tablet tokens (${view.activeTokens}) must stay bounded by hard cap`
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("optimistic revision diff surfaces other agents' writes without overwriting", async () => {
  const dir = await makeTempDir("cera-rev-");
  try {
    const store = new CeraStore(dir);
    const r1 = await store.saveEntry({
      tablet: "app",
      text: "Claude drafted auth spec",
      kind: "decision",
      agent: "claude",
    });
    assert.equal(r1.tablet.rev, 1);

    await store.saveEntry({
      tablet: "app",
      text: "Codex fixed JWT expiry edge case",
      kind: "gotcha",
      agent: "codex",
    });

    const r3 = await store.saveEntry({
      tablet: "app",
      text: "Claude added refresh token tests",
      kind: "next",
      agent: "claude",
      expectedRev: 1,
    });

    assert.equal(r3.tablet.rev, 3);
    assert.equal(r3.concurrentUpdates.length, 1);
    assert.equal(r3.concurrentUpdates[0].agent, "codex");
    assert.equal(r3.tablet.entries.length, 3);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("sealing drops tablet off warm map (0 tokens) and reopening re-warms it", async () => {
  const dir = await makeTempDir("cera-heat-");
  try {
    const store = new CeraStore(dir);
    await store.saveEntry({ tablet: "hot-one", text: "Active work", agent: "claude" });
    await store.saveEntry({ tablet: "cold-one", text: "Old idea", agent: "claude" });
    await store.updateTabletState("cold-one", { sealed: true });

    const mapWarm = await store.getMap({ agent: "codex" });
    assert.match(mapWarm.wire, /hot-one/);
    assert.doesNotMatch(mapWarm.wire, /cold-one/);
    assert.match(mapWarm.wire, /1 cold\/0-tok/);

    const opened = await store.openTablet("cold-one", { agent: "codex" });
    assert.ok(opened);
    assert.equal(opened.tablet.sealed, false);
    assert.ok(opened.tablet.heat >= 60);

    const stats = await store.getStats();
    assert.ok(stats.savingsPct >= 80, `expected >=80% token savings, got ${stats.savingsPct}%`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("agent integrator links & unlinks JSON and Codex TOML cleanly without touching existing keys", async () => {
  const fakeHome = await makeTempDir("cera-home-");
  try {
    await fs.mkdir(path.join(fakeHome, ".codex"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, ".cursor"), { recursive: true });
    await fs.mkdir(path.join(fakeHome, ".claude"), { recursive: true });

    const codexToml = path.join(fakeHome, ".codex", "config.toml");
    await fs.writeFile(codexToml, 'model = "o3"\n\n[mcp_servers.other]\ncommand = "foo"\n', "utf8");

    const cursorJson = path.join(fakeHome, ".cursor", "mcp.json");
    await fs.writeFile(
      cursorJson,
      JSON.stringify({ mcpServers: { existing: { command: "bar" } } }, null, 2),
      "utf8"
    );

    const targets = getAgentTargets(fakeHome, { APPDATA: path.join(fakeHome, "AppData") });
    const codex = targets.find((t) => t.id === "codex")!;
    const cursor = targets.find((t) => t.id === "cursor")!;

    await linkAgent(codex, DIST_CLI);
    await linkAgent(cursor, DIST_CLI);

    const tomlAfter = await fs.readFile(codexToml, "utf8");
    assert.match(tomlAfter, /\[mcp_servers\.other\]/);
    assert.match(tomlAfter, /\[mcp_servers\.cera\]/);

    const inserted = "# cera:start\n" + tomlAfter +
      "[mcp_servers.cera.env]\nMODE = 'demo'\n[mcp_servers.extra]\ncommand = 'other'\n# cera:end\n";
    await fs.writeFile(codexToml, inserted);
    await linkAgent(codex, DIST_CLI, { lite: true });
    const relinked = await fs.readFile(codexToml, "utf8");
    assert.match(relinked, /MODE = 'demo'/);
    assert.match(relinked, /--lite/);
    assert.equal(await fs.readFile(codexToml + ".cera.latest.bak", "utf8"), inserted);
    const jsonAfter = JSON.parse(await fs.readFile(cursorJson, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(jsonAfter.mcpServers.existing, "existing MCP server must be preserved");
    assert.ok(jsonAfter.mcpServers.cera, "cera MCP server must be added");

    const codexRule = await fs.readFile(path.join(fakeHome, ".codex", "AGENTS.md"), "utf8");
    assert.match(codexRule, /cera_map/);

    await unlinkAgent(codex);
    await unlinkAgent(cursor);

    const tomlClean = await fs.readFile(codexToml, "utf8");
    assert.match(tomlClean, /command = 'other'/);
    assert.doesNotMatch(tomlClean, /cera\.env/);
    assert.match(tomlClean, /\[mcp_servers\.other\]/);
    assert.doesNotMatch(tomlClean, /\[mcp_servers\.cera\]/);

    const jsonClean = JSON.parse(await fs.readFile(cursorJson, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    assert.ok(jsonClean.mcpServers.existing);
    assert.equal(jsonClean.mcpServers.cera, undefined);
  } finally {
    await fs.rm(fakeHome, { recursive: true, force: true });
  }
});

test("real MCP stdio server exposes 4 ultra-light tools and handles Claude -> Codex handoff", async () => {
  const dir = await makeTempDir("cera-mcp-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_CLI, "mcp"],
    env: { ...process.env, CERA_HOME: dir },
  });
  const client = new Client({ name: "cera-test-client", version: "0.1.3" });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 4, "must expose exactly 4 tools to minimize schema token tax");

    const schemaTokens = estimateTokens(JSON.stringify(tools));
    assert.ok(
      schemaTokens <= 650,
      `MCP tool schema should stay ultra-compact (got ~${schemaTokens} tok)`
    );

    const saveRes = await client.callTool({
      name: "cera_save",
      arguments: {
        tablet: "demo",
        text: "Finished API routes and auth middleware",
        kind: "decision",
        agent: "claude",
      },
    });
    const saveText = (saveRes.content as Array<{ text: string }>)[0].text;
    assert.match(saveText, /SAVED demo rev:1/);

    await client.callTool({
      name: "cera_handoff",
      arguments: {
        tablet: "demo",
        from: "claude",
        to: "codex",
        task: "Write integration tests for auth middleware",
      },
    });

    const mapRes = await client.callTool({
      name: "cera_map",
      arguments: { agent: "codex" },
    });
    const mapText = (mapRes.content as Array<{ text: string }>)[0].text;
    assert.match(mapText, /HANDOFFS:/);
    assert.match(mapText, /claude->codex/);
    assert.match(mapText, /demo/);

    const openRes = await client.callTool({
      name: "cera_open",
      arguments: { tablet: "demo", agent: "codex" },
    });
    const openText = (openRes.content as Array<{ text: string }>)[0].text;
    assert.match(openText, /Finished API routes/);
  } finally {
    await client.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("local Wax Tablet Console UI serves HTML and JSON state cleanly", async () => {
  const dir = await makeTempDir("cera-ui-");
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "cera", text: "Console boot check", agent: "antigravity" });
  const ui = await startUiServer({ store, cliEntryAbsPath: DIST_CLI, port: 0 });
  try {
    const htmlRes = await fetch(ui.url);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /warm memory tablets/i);

    assert.ok(!html.includes(ui.headers["X-Cera-Session"]));
    assert.equal((await fetch(ui.url + "/api/state")).status, 403);
    assert.equal((await fetch(ui.url + "/api/state", { headers: { ...ui.headers, Origin: "https://example.org" } })).status, 403);
    assert.equal((await fetch(ui.url + "/api/save", { method: "POST", headers: { ...ui.headers, "Content-Type": "text/plain" } })).status, 415);
    const stateRes = await fetch(`${ui.url}/api/state`, { headers: ui.headers });
    assert.equal(stateRes.status, 200);
    const data = (await stateRes.json()) as { tablets: Array<{ id: string }> };
    assert.equal(data.tablets.length, 1);
    assert.equal(data.tablets[0].id, "cera");
  } finally {
    await ui.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("UTF-8 survives split request chunks and the old 220-character boundary", async t => {
  const dir = await makeTempDir("cera-utf8-");
  const store = new CeraStore(dir);
  const ui = await startUiServer({ store, cliEntryAbsPath: DIST_CLI, port: 0 });
  t.after(async () => {
    await ui.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const prefix = "İzmir" + "a".repeat(213);
  const bytes = Buffer.from(JSON.stringify({ tablet: "demo", text: prefix + "🧭!" }));
  const split = bytes.indexOf("İ") + 1;
  await new Promise<void>((resolve, reject) => {
    const req = http.request(ui.url + "/api/save", { method: "POST", headers: ui.headers }, res => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", reject);
    req.write(bytes.subarray(0, split));
    setTimeout(() => req.end(bytes.subarray(split)), 50);
  });
  assert.equal((await store.getTablet("demo"))?.entries[0].text, prefix + "🧭!");
});

test("hyphenated agent handoffs survive an unrelated write and completion", async (t) => {
  const dir = await makeTempDir("cera-route-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const { handoff } = await store.addHandoff({
    tablet: "work", from: "claude-code", to: "gemini-cli", task: "Check layout",
  });
  await store.saveEntry({ tablet: "work", text: "Updated" });
  assert.match((await store.getMap({ agent: "gemini-cli" })).wire, /claude-code->gemini-cli/);
  await store.completeHandoff({ tablet: "work", agent: "gemini-cli", handoffId: handoff.id });
  assert.equal((await store.getTablet("work"))?.handoffs[0].status, "done");
});

test("concurrent stores allocate six unique slots, reject collisions and reuse released slots", async (t) => {
  const dir = await makeTempDir("cera-deck-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await Promise.all(Array.from({ length: 8 }, (_, i) =>
    new CeraStore(dir).saveEntry({ tablet: "project-" + i, text: "Created" })
  ));
  const store = new CeraStore(dir);
  const tablets = await store.listTablets();
  assert.deepEqual(tablets.map((v) => v.slot), [1, 2, 3, 4, 5, 6, null, null]);
  const shelf = tablets[6].id;
  await assert.rejects(store.updateTabletState(shelf, { slot: 1 }), /occupied/);
  await assert.rejects(store.saveEntry({ tablet: shelf, text: "Blocked", slot: 2 }), /occupied/);
  await assert.rejects(store.updateTabletState(shelf, { slot: 7 }), /1 to 6/);
  assert.equal((await store.getTablet(shelf))?.rev, 1);
  await store.updateTabletState(tablets[0].id, { sealed: true });
  assert.equal((await store.updateTabletState(shelf, { slot: 1 }))?.slot, 1);
});

test("metadata and handoffs never turn an old entry into a new revision", async (t) => {
  const dir = await makeTempDir("cera-diff-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.saveEntry({ tablet: "demo", text: "read already", agent: "codex" });
  await store.addHandoff({ tablet: "demo", from: "codex", to: "cursor", task: "Review" });
  await store.saveEntry({ tablet: "demo", text: "new", agent: "codex" });
  await store.updateTabletState("demo", { pinned: true });
  const r = await store.saveEntry({ tablet: "demo", agent: "cursor", text: "ack", expectedRev: 1 });
  assert.deepEqual(r.concurrentUpdates.map((e) => e.text), ["new"]);
});

test("agent linking preserves invalid JSON and user-owned Cursor instructions", async (t) => {
  const home = await makeTempDir("cera-rules-");
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const cursor = getAgentTargets(home).find((a) => a.id === "cursor")!;
  const rules = cursor.rulePath!;
  await fs.mkdir(path.dirname(rules), { recursive: true });
  await fs.writeFile(rules, "# My rule\n");
  for (const invalid of ["{", "[]", '{"mcpServers":[]}']) {
    await fs.writeFile(cursor.configPath, invalid);
    await assert.rejects(linkAgent(cursor, DIST_CLI), /unchanged/);
    assert.equal(await fs.readFile(cursor.configPath, "utf8"), invalid);
  }
  await fs.writeFile(cursor.configPath, "{}");
  await linkAgent(cursor, DIST_CLI);
  assert.match(await fs.readFile(rules, "utf8"), /My rule[\s\S]+cera_map/);
  await unlinkAgent(cursor);
  assert.equal(await fs.readFile(rules, "utf8"), "# My rule\n");
});

test("creating a duplicate tablet cannot change the existing title or entries", async (t) => {
  const dir = await makeTempDir("cera-create-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const results = await Promise.allSettled(["First", "Second"].map((title) =>
    store.saveEntry({ tablet: "demo", title, text: title, createOnly: true })
  ));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await store.getTablet("demo"))?.rev, 1);
});

test("summary changes respect the active budget and archive every displaced entry", async (t) => {
  const dir = await makeTempDir("cera-budget-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  for (let i = 0; i < 7; i++) {
    await store.saveEntry({ tablet: "demo", text: "x".repeat(190), summary: "short", agent: "codex" });
  }
  const view = await store.updateTabletState("demo", { summary: "s".repeat(120) });
  assert.ok(view && view.activeChars <= 1600);
  assert.equal(view.entries.length + view.archivedCount, 7);
  assert.equal(view.archivedCount, 1);
});

test("completion is idempotent and keeps only the ten latest completed tasks", async t => {
  const dir = await makeTempDir("cera-complete-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const tablet = "handoffs";
  const tasks: { id: string }[] = [];
  for (let i = 0; i < 12; i++) {
    const { handoff } = await store.addHandoff({ tablet, from: "alpha", to: "beta", task: "request-" + i });
    tasks.push(handoff);
  }
  for (const h of tasks.slice(1, 11)) await store.completeHandoff({ tablet, agent: "beta", handoffId: h.id });
  const finish = () => store.completeHandoff({ tablet, handoffId: tasks[0].id, agent: "beta" });
  const [a, b] = await Promise.all([finish(), finish()]);
  assert.equal(a?.rev, 23);
  assert.equal(b?.rev, 23);
  assert.equal((await store.getStats()).byAgent.beta.handoffs, 11);
  assert.equal(a?.handoffs.filter(h => h.status === "done").length, 10);
  const { wire } = await store.getMap({ agent: "beta" });
  assert.match(wire, /request-11/);
  assert.doesNotMatch(wire, /request-0/);
});

test("agent names resolve consistently in routing, activity and usage", async t => {
  const dir = await makeTempDir("cera-agent-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  await store.addHandoff({ tablet: "demo", from: "alpha", to: "codex", task: "review" });
  assert.match((await store.getMap({ agent: " CODEX " })).wire, /HANDOFFS:/);
  await store.openTablet("demo", { agent: "Codex" });
  for (const agent of ["constructor", "__proto__"]) await store.getMap({ agent });
  const { byAgent } = await store.getStats();
  assert.equal(byAgent.codex.reads, 2);
  assert.equal(byAgent["constructor"].reads, 1);
  assert.equal(byAgent["__proto__"].reads, 1);
  assert.equal((await store.getActivity()).filter(a => a.agent === "codex").length, 2);
});

test("verifyMcpConnection probes runtime, linked JSON and TOML configs, and rejects broken entries", async (t) => {
  const fakeHome = await makeTempDir("cera-verify-");
  t.after(() => fs.rm(fakeHome, { recursive: true, force: true }));
  const env = { ...process.env, APPDATA: path.join(fakeHome, "AppData") };

  const runtime = await verifyMcpConnection({ cliEntryAbsPath: DIST_CLI, home: fakeHome, env });
  assert.equal(runtime.ok, true);
  assert.equal(runtime.source, "runtime");
  assert.equal(runtime.configLinked, false);
  assert.deepEqual([...runtime.tools].sort(), ["cera_handoff", "cera_map", "cera_open", "cera_save"]);
  assert.ok(runtime.schemaTokens > 0);

  const targets = getAgentTargets(fakeHome, env);
  const cursor = targets.find((a) => a.id === "cursor")!;
  const codex = targets.find((a) => a.id === "codex")!;
  await linkAgent(cursor, DIST_CLI, { skipRules: true });
  await linkAgent(codex, DIST_CLI, { skipRules: true });

  const cursorReport = await verifyMcpConnection({
    agentId: "cursor",
    cliEntryAbsPath: DIST_CLI,
    home: fakeHome,
    env,
  });
  assert.equal(cursorReport.ok, true);
  assert.equal(cursorReport.source, "linked-config");
  assert.equal(cursorReport.configLinked, true);
  assert.equal(cursorReport.tools.length, 4);

  const codexReport = await verifyMcpConnection({
    agentId: "codex",
    cliEntryAbsPath: DIST_CLI,
    home: fakeHome,
    env,
  });
  assert.equal(codexReport.ok, true);
  assert.equal(codexReport.source, "linked-config");
  assert.equal(codexReport.configLinked, true);
  assert.equal(codexReport.tools.length, 4);

  await fs.writeFile(
    cursor.configPath,
    JSON.stringify({ mcpServers: { cera: { command: "" } } }),
    "utf8"
  );
  const broken = await verifyMcpConnection({
    agentId: "cursor",
    cliEntryAbsPath: DIST_CLI,
    home: fakeHome,
    env,
  });
  assert.equal(broken.ok, false);
  assert.equal(broken.source, "linked-config");
  assert.equal(broken.configLinked, true);
  assert.match(broken.error || "", /invalid or missing command/i);

  const unknown = await verifyMcpConnection({
    agentId: "unknown-agent" as never,
    cliEntryAbsPath: DIST_CLI,
    home: fakeHome,
    env,
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.error || "", /Unknown agent/i);
});

test("console /api/agents/verify validates agent IDs and verifies linked configs", async (t) => {
  const dir = await makeTempDir("cera-ui-verify-");
  const fakeHome = await makeTempDir("cera-ui-home-");
  const env = { ...process.env, APPDATA: path.join(fakeHome, "AppData") };
  const store = new CeraStore(dir);
  const ui = await startUiServer({
    store,
    cliEntryAbsPath: DIST_CLI,
    port: 0,
    agentHome: fakeHome,
    agentEnv: env,
  });
  t.after(async () => {
    await ui.close();
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  });

  const coreRes = await fetch(`${ui.url}/api/agents/verify`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({}),
  });
  assert.equal(coreRes.status, 200);
  const core = (await coreRes.json()) as { ok: boolean; source: string; tools: string[] };
  assert.equal(core.ok, true);
  assert.equal(core.source, "runtime");
  assert.equal(core.tools.length, 4);

  const missingRes = await fetch(`${ui.url}/api/agents/verify`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: "nonexistent" }),
  });
  assert.equal(missingRes.status, 404);

  const linkRes = await fetch(`${ui.url}/api/agents/toggle`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: "cursor", enable: true }),
  });
  assert.equal(linkRes.status, 200);

  const linkedRes = await fetch(`${ui.url}/api/agents/verify`, {
    method: "POST",
    headers: ui.headers,
    body: JSON.stringify({ id: "cursor" }),
  });
  assert.equal(linkedRes.status, 200);
  const linked = (await linkedRes.json()) as {
    ok: boolean;
    source: string;
    configLinked: boolean;
  };
  assert.equal(linked.ok, true);
  assert.equal(linked.source, "linked-config");
  assert.equal(linked.configLinked, true);
});

test("UI session discovery tracks live console, cleans stale files, and CLI reuses/reports it", async (t) => {
  const dir = await makeTempDir("cera-ui-session-");
  const fakeHome = await makeTempDir("cera-cli-home-");
  const env = {
    ...process.env,
    CERA_HOME: dir,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: path.join(fakeHome, "AppData"),
  };
  const store = new CeraStore(dir);
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(fakeHome, { recursive: true, force: true });
  });

  // Rejects non-local URLs in openInBrowser
  assert.equal(openInBrowser("https://example.com"), false);
  assert.equal(openInBrowser("http://127.0.0.1:4173/evil && calc"), false);

  // Stale ui.json is cleaned up and returns null
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "ui.json"),
    JSON.stringify({ url: "http://127.0.0.1:1", port: 1, pid: 999999, startedAt: "" }),
    "utf8"
  );
  assert.equal(await findRunningUiServer(dir, 200), null);
  await assert.rejects(() => fs.access(path.join(dir, "ui.json")));

  // Doctor reports console hint when stopped
  const docStopped = await execFileAsync(process.execPath, [DIST_CLI, "doctor"], { env });
  assert.match(docStopped.stdout, /console: run 'cera ui'/i);

  // Starting UI server registers ui.json and findRunningUiServer validates home match
  const ui = await startUiServer({
    store,
    cliEntryAbsPath: DIST_CLI,
    port: 0,
    agentHome: fakeHome,
    agentEnv: env,
  });
  try {
    const found = await findRunningUiServer(dir);
    assert.ok(found);
    assert.equal(found.url, ui.url);
    assert.equal(found.port, ui.port);

    // Doctor reports live URL while running
    const docRunning = await execFileAsync(process.execPath, [DIST_CLI, "doctor"], { env });
    assert.ok(docRunning.stdout.includes(`console: running at ${ui.url}`));

    // `cera ui --no-open` reuses running server and exits cleanly without spawning a duplicate
    const uiReuse = await execFileAsync(process.execPath, [DIST_CLI, "ui", "--no-open"], { env });
    assert.ok(uiReuse.stdout.includes(`already running at ${ui.url}`));
  } finally {
    await ui.close();
  }

  // Closing removes ui.json cleanly
  assert.equal(await findRunningUiServer(dir), null);

  // `cera init --agents cursor --no-rules --no-open` (non-TTY) links cleanly in isolated home & prints console hint
  const initOut = await execFileAsync(
    process.execPath,
    [DIST_CLI, "init", "--agents", "cursor", "--no-rules", "--no-open"],
    { env }
  );
  assert.match(initOut.stdout, /Done — linked 1 agent\./i);
  assert.match(initOut.stdout, /run 'cera ui' anytime/i);

  // `cera help` shows Quick start with cera init and cera ui
  const helpOut = await execFileAsync(process.execPath, [DIST_CLI, "help"], { env });
  assert.match(helpOut.stdout, /Quick start:/i);
  assert.match(helpOut.stdout, /cera ui/i);
});

test("antigravity uses ~/.gemini/config/mcp_config.json, handles 0-byte config, falls back on legacy, and cleans stale entries", async (t) => {
  const modernHome = await makeTempDir("cera-agy-modern-");
  const legacyHome = await makeTempDir("cera-agy-legacy-");
  t.after(async () => {
    await fs.rm(modernHome, { recursive: true, force: true });
    await fs.rm(legacyHome, { recursive: true, force: true });
  });

  // Modern Antigravity: both ~/.gemini/config (with 0-byte mcp_config.json) and ~/.gemini/antigravity exist
  const modernCfg = path.join(modernHome, ".gemini", "config", "mcp_config.json");
  const staleLegacyCfg = path.join(modernHome, ".gemini", "antigravity", "mcp_config.json");
  await fs.mkdir(path.dirname(modernCfg), { recursive: true });
  await fs.mkdir(path.dirname(staleLegacyCfg), { recursive: true });
  await fs.writeFile(modernCfg, "", "utf8"); // 0-byte default created by Antigravity
  await fs.writeFile(
    staleLegacyCfg,
    JSON.stringify({ mcpServers: { cera: { command: "old" } } }),
    "utf8"
  );

  const modernTarget = getAgentTargets(modernHome).find((a) => a.id === "antigravity")!;
  assert.equal(modernTarget.configPath, modernCfg);
  await linkAgent(modernTarget, DIST_CLI, { skipRules: true });

  const parsedModern = JSON.parse(await fs.readFile(modernCfg, "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  assert.ok(parsedModern.mcpServers.cera, "must write cera into ~/.gemini/config/mcp_config.json");

  const probe = await verifyMcpConnection({
    agentId: "antigravity",
    cliEntryAbsPath: DIST_CLI,
    home: modernHome,
  });
  assert.equal(probe.ok, true);
  assert.equal(probe.configLinked, true);

  // Unlink cleans both modern config and stale legacy entry
  await unlinkAgent(modernTarget);
  const afterModern = JSON.parse(await fs.readFile(modernCfg, "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  const afterLegacy = JSON.parse(await fs.readFile(staleLegacyCfg, "utf8")) as {
    mcpServers: Record<string, unknown>;
  };
  assert.equal(afterModern.mcpServers.cera, undefined);
  assert.equal(afterLegacy.mcpServers.cera, undefined);

  // Legacy-only Antigravity: only ~/.gemini/antigravity exists (no ~/.gemini/config)
  await fs.mkdir(path.join(legacyHome, ".gemini", "antigravity"), { recursive: true });
  const legacyTarget = getAgentTargets(legacyHome).find((a) => a.id === "antigravity")!;
  assert.equal(
    legacyTarget.configPath,
    path.join(legacyHome, ".gemini", "antigravity", "mcp_config.json")
  );
});

test("cera_map(q) searches active, sealed and archived entries (with Turkish diacritic folding), profile auto-loads, and resolveId archives stale notes", async (t) => {
  const dir = await makeTempDir("cera-2ndbrain-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const store = new CeraStore(dir);

  // 1. User profile auto-pins & appears at the top of cera_map() automatically
  const prof = await store.saveEntry({
    tablet: "profile",
    text: "User Alex: concise Turkish replies, Windows PowerShell, direct Chrome launch.",
    kind: "fact",
    agent: "antigravity",
  });
  assert.equal(prof.tablet.pinned, true);

  // 2. Active + archived + sealed notes across multiple tablets
  const stale = await store.saveEntry({
    tablet: "billing",
    text: "Next: Stripe ödeme webhook doğrulamasını ekle",
    kind: "next",
    agent: "codex",
  });
  for (let i = 0; i < 16; i++) {
    await store.saveEntry({
      tablet: "billing",
      text: `Billing milestone #${i}: verified idempotency key storage and retry backoff window cleanly for production traffic`,
      kind: "fact",
      agent: "codex",
    });
  }
  await store.saveEntry({
    tablet: "old-proj",
    text: "Arşivlenmiş ödeme geçidi ayarı burada tutuluyor",
    kind: "decision",
    agent: "claude",
  });
  await store.updateTabletState("old-proj", { sealed: true });

  // 3. Test over real stdio MCP: map includes PROFILE, search finds Turkish + sealed + archive, resolveId archives stale `next`
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST_CLI, "mcp"],
    env: { ...process.env, CERA_HOME: dir },
  });
  const client = new Client({ name: "cera-2ndbrain-test", version: "0.1.3" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 4, "must remain strictly 4 tools");
    const schemaTokens = estimateTokens(JSON.stringify(tools));
    assert.ok(schemaTokens <= 660, `MCP schema must stay ultra-light, got ${schemaTokens} tok`);

    const mapRes = await client.callTool({ name: "cera_map", arguments: { agent: "claude" } });
    const mapText = (mapRes.content as Array<{ text: string }>)[0].text;
    assert.match(mapText, /^PROFILE:\n- User Alex:/);
    assert.doesNotMatch(mapText, /old-proj/); // sealed stays 0-tok on default map

    // Diacritic-insensitive search finds Turkish "ödeme" + "arşiv" even across sealed tablet & archive!
    const searchRes = await client.callTool({
      name: "cera_map",
      arguments: { agent: "claude", q: "odeme arsiv" },
    });
    const searchText = (searchRes.content as Array<{ text: string }>)[0].text;
    assert.match(searchText, /SEARCH "odeme arsiv"/);
    assert.match(searchText, /old-proj\|sealed/);

    const archiveSearch = await client.callTool({
      name: "cera_map",
      arguments: { agent: "claude", q: "milestone #0 idempotency" },
    });
    const archiveText = (archiveSearch.content as Array<{ text: string }>)[0].text;
    assert.match(archiveText, /billing\|archive/);

    // Resolve stale `next` entry via cera_save(resolveId)
    const saveRes = await client.callTool({
      name: "cera_save",
      arguments: {
        tablet: "billing",
        text: "Stripe webhook signature check shipped and tested.",
        kind: "fact",
        agent: "claude",
        summary: "Stripe webhook live",
        resolveId: stale.entry.id,
      },
    });
    const saveText = (saveRes.content as Array<{ text: string }>)[0].text;
    assert.match(saveText, /resolved 1/);

    const opened = await store.getTablet("billing");
    assert.ok(opened);
    assert.equal(opened.entries.some((e) => e.id === stale.entry.id), false);
    const archived = await store.readArchive("billing", 50);
    assert.equal(archived.some((e) => e.id === stale.entry.id), true);
  } finally {
    await client.close();
  }
});

test("shared GEMINI.md rule survives unlinking Antigravity while Gemini CLI stays linked, then cleans when both unlink", async (t) => {
  const fakeHome = await makeTempDir("cera-shared-rule-");
  t.after(() => fs.rm(fakeHome, { recursive: true, force: true }));

  await fs.mkdir(path.join(fakeHome, ".gemini", "config"), { recursive: true });
  await fs.writeFile(path.join(fakeHome, ".gemini", "config", "mcp_config.json"), "", "utf8");
  await fs.writeFile(path.join(fakeHome, ".gemini", "settings.json"), "{}", "utf8");

  const targets = getAgentTargets(fakeHome);
  const agy = targets.find((a) => a.id === "antigravity")!;
  const gcli = targets.find((a) => a.id === "gemini-cli")!;
  const ruleFile = path.join(fakeHome, ".gemini", "GEMINI.md");

  await linkAgent(agy, DIST_CLI);
  await linkAgent(gcli, DIST_CLI);
  assert.match(await fs.readFile(ruleFile, "utf8"), /cera_map/);

  // Unlinking only Antigravity must keep GEMINI.md rule for Gemini CLI
  await unlinkAgent(agy, { sharedTargets: targets });
  assert.match(await fs.readFile(ruleFile, "utf8"), /cera_map/);

  // Unlinking Gemini CLI too removes the rule block cleanly
  await unlinkAgent(gcli, { sharedTargets: targets });
  assert.doesNotMatch(await fs.readFile(ruleFile, "utf8"), /cera_map/);
});

test("console writes cannot silently unseal or recreate a tablet", async t => {
  const dir = await makeTempDir("cera-sealed-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const tablet = "private";
  const note = { tablet, text: "test", requireOpen: true };
  await assert.rejects(store.saveEntry(note), /no longer exists/);
  await store.saveEntry({ tablet, text: "keep" });
  const before = await store.updateTabletState(tablet, { sealed: true });
  await assert.rejects(store.saveEntry(note), /Unseal/);
  await assert.rejects(store.addHandoff({ tablet, from: "console", to: "codex", task: "test", requireOpen: true }), /Unseal/);
  assert.deepEqual(await store.getTablet(tablet), before);
});

test("console search includes archived notes and tasks without inflating usage", async t => {
  const dir = await makeTempDir("cera-search-");
  const store = new CeraStore(dir);
  const tablet = "demo";
  const first = await store.saveEntry({ tablet, text: "Ödeme", summary: "S" });
  await store.saveEntry({ tablet, text: "new", resolveIds: [first.entry.id] });
  await store.addHandoff({ tablet, task: "Ödemeler", from: "console", to: "codex" });
  const server = await startUiServer({ store, cliEntryAbsPath: DIST_CLI, agentHome: dir, port: 0 });
  t.after(async () => { await server.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const response = await fetch(server.url + "/api/search?q=odeme", { headers: server.headers });
  const { hits } = await response.json() as { hits: { source: string }[] };
  assert.deepEqual(hits.map(hit => hit.source).sort(), ["archive", "handoff"]);
  assert.equal((await store.getStats()).totalCalls, 3);
  for (let i = 0; i < 21; i++) await store.saveEntry({ tablet, text: "Sayfa " + i });
  const url = server.url + "/api/search?q=sayfa";
  const a = await (await fetch(url, { headers: server.headers })).json();
  const b = await (await fetch(url + "&page=2", { headers: server.headers })).json();
  assert.equal(a.hasMore, true);
  assert.equal(b.hasMore, false);
  assert.equal(new Set([...a.hits, ...b.hits].map(h => h.entryId)).size, 21);
  assert.equal((await fetch(url + "&page=0", { headers: server.headers })).status, 400);
  assert.equal((await store.getStats()).totalCalls, 24);
});

test("finishing a Next step archives it exactly once without adding a filler note", async t => {
  const dir = await makeTempDir("cera-next-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const first = await store.saveEntry({ tablet: "demo", text: "keep" });
  const next = await store.saveEntry({ tablet: "demo", text: "finish", kind: "next" });
  const patch = { resolveNext: next.entry.id };
  const view = await store.updateTabletState("demo", patch);
  assert.deepEqual(view?.entries, [first.entry]);
  assert.equal(view?.summary, "");
  assert.equal(view?.activeAgent?.note, "keep");
  await assert.rejects(store.updateTabletState("demo", patch), /no longer active/);
  assert.deepEqual(await store.readArchive("demo"), [next.entry]);
});

test("resolving a next step replaces its automatic summary but preserves an independent summary", async t => {
  const dir = await makeTempDir("cera-resolve-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const tablet = "release";
  const next = await store.saveEntry({ tablet, kind: "next", text: "Check mobile" });
  await store.saveEntry({ tablet, text: "Mobile verified", resolveIds: [next.entry.id] });
  const { wire } = await store.getMap();
  assert.match(wire, /Mobile verified/);
  assert.doesNotMatch(wire, /Check mobile/);
  const second = await store.saveEntry({ tablet, kind: "next", text: "Check desktop", summary: "May release" });
  const done = await store.saveEntry({ tablet, text: "Passed", resolveIds: [second.entry.id] });
  assert.equal(done.tablet.summary, "May release");
});

test("project references find precise sources across archives and distinguish completed tasks", async t => {
  const dir = await makeTempDir("cera-references-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const text = "[[checkout]] " + "uzun ".repeat(35) + "kaynak sonu";
  const { entry } = await store.saveEntry({ tablet: "api", text, kind: "decision" });
  await store.saveEntry({ tablet: "checkout", text: "No link here" });
  await store.saveEntry({ tablet: "web", text: "See [[checkout-v2]]" });
  assert.equal((await store.searchMemory("[[checkout]]")).hits.length, 1);
  await store.saveEntry({ tablet: "api", text: "Updated", summary: "API", resolveIds: [entry.id] });
  await store.updateTabletState("api", { sealed: true });
  const refs = await store.searchMemory("[[checkout]]");
  assert.deepEqual(refs.hits.map(h => h.source), ["archive"]);
  assert.ok(refs.wire.includes("#" + entry.id));
  const exact = await store.searchMemory("api#" + entry.id);
  assert.ok(exact.wire.includes(text));
  assert.equal((await store.getTablet("api"))?.sealed, true);
  await fs.appendFile(path.join(store.archiveDir, "api.jsonl"),
    JSON.stringify({ ...entry, id: "abcdef", text: "Legacy record" }) + "\n");
  assert.match((await store.searchMemory("api#abcdef")).wire, /Legacy record/);
  const { handoff } = await store.addHandoff({ tablet: "web", task: "Verify", from: "codex", to: "cursor" });
  const query = "web#" + handoff.id;
  assert.match((await store.searchMemory(query)).wire, /\[open\]/);
  await store.completeHandoff({ tablet: "web", agent: "cursor", handoffId: handoff.id });
  assert.match((await store.searchMemory(query)).wire, /\[done\]/);
  const first = await store.searchMemory("checkout", { limit: 1 });
  assert.match(first.wire, /MORE: page=2/);
  const next = await store.searchMemory("checkout", { limit: 1, page: 2 });
  assert.notDeepEqual(first.hits, next.hits);
  assert.equal(next.hits.length, 1);
});

test("a pending next step survives a burst of decisions and can still be finished", async t => {
  const dir = await makeTempDir("cera-pending-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const tablet = "checkout";
  const { entry } = await store.saveEntry({ tablet, kind: "next", text: "Check mobile" });
  for (let i = 0; i < 11; i++) {
    await store.saveEntry({ tablet, kind: "decision", text: "Decision " + i + " " + "x".repeat(175) });
  }
  const view = await store.updateTabletState(tablet, { resolveNext: entry.id });
  assert.ok(view && view.activeChars <= 1600);
  assert.match(view.entries.at(-1)!.text, /^Decision 10 /);
  assert.equal(view.entries.length + view.archivedCount, 12);
  assert.equal((await store.readArchive(tablet)).filter(e => e.id === entry.id).length, 1);
});

test("long tasks survive a restart and oversize tasks fail explicitly", async t => {
  const dir = await makeTempDir("cera-tasks-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const input = { tablet: "demo", from: "a", to: "b", task: "x".repeat(500) + " end" };
  await store.addHandoff(input);
  assert.equal((await new CeraStore(dir).getTablet("demo"))?.handoffs[0].task, input.task);
  await assert.rejects(store.addHandoff({ ...input, task: "x".repeat(4097) }), /4096/);
});
