import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CeraStore } from "../core/store.js";
import { getAgentTargets, inspectAgents, linkAgent, unlinkAgent, verifyMcpConnection } from "../integrator/agents.js";
import { startUiServer } from "../ui/server.js";

test("seven independent MCP processes share a sandbox, rotate tasks and recover archived sources", async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "cera-seven-"));
  const cliEntryAbsPath = fileURLToPath(new URL("../cli.js", import.meta.url));
  const env = { ...process.env, HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, "AppData"), CERA_HOME: path.join(home, "memory") };
  const store = new CeraStore(env.CERA_HOME);
  const targets = getAgentTargets(home, env);
  const clients = targets.map(({ id }) => new Client({ name: id, version: "1.0" }));
  const ui = await startUiServer({ store, cliEntryAbsPath, agentHome: home, agentEnv: env, port: 0 });
  t.after(async () => {
    await Promise.allSettled(clients.map(c => c.close()));
    await ui.close();
    await fs.rm(home, { recursive: true, force: true });
  });

  assert.equal(targets.length, 7);
  for (const target of targets) {
    assert.ok(target.configPath.startsWith(home + path.sep));
    if (target.rulePath) assert.ok(target.rulePath.startsWith(home + path.sep));
    await linkAgent(target, cliEntryAbsPath, { lite: true });
  }
  assert.ok((await inspectAgents(home, env)).every(a => a.linked));
  const probes = await Promise.all(targets.map(({ id }) =>
    verifyMcpConnection({ agentId: id, home, env, cliEntryAbsPath, timeoutMs: 20000 })));
  await Promise.all(probes.map(async (probe, i) => {
    assert.ok(probe.ok, probe.error);
    assert.equal(probe.source, "linked-config");
    assert.ok(probe.args.includes("--lite"));
    await clients[i].connect(new StdioClientTransport({ command: probe.command, args: probe.args, env }));
    const initial = await clients[i].listTools();
    assert.deepEqual(initial.tools.map(tool => tool.name), ["cera_map"]);
    const expanded = await clients[i].callTool({ name: "cera_map", arguments: { full: true } });
    assert.ok(!expanded.isError);
    const { tools } = await clients[i].listTools();
    assert.deepEqual(tools.map(tool => tool.name).sort(), ["cera_handoff", "cera_map", "cera_open", "cera_save"]);
  }));
  const call = async (i: number, name: string, args: Record<string, unknown>) => {
    const res = await clients[i].callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0].text;
    assert.ok(!res.isError, text);
    return text;
  };
  const tablet = "shared";
  const rounds = 20;
  const sent = new Map<string, string>();
  await Promise.all(targets.map(async ({ id: agent }, i) => {
    for (let j = 0; j < rounds; j++) {
      const text = `${agent} sıra ${j} — Ödeme düğmesi [[checkout]] için test edildi. 🧭`;
      const saved = await call(i, "cera_save", { tablet, agent, text });
      const id = saved.match(/shared#([a-f0-9]+)$/)?.[1];
      assert.ok(id && !sent.has(id));
      sent.set(id, text);
    }
  }));

  const restarted = new CeraStore(env.CERA_HOME);
  const snapshot = await restarted.getTabletWithArchive(tablet, Infinity);
  assert.ok(snapshot);
  const { archive, tablet: view } = snapshot;
  const records = [...view.entries, ...archive];
  assert.equal(view.rev, rounds * targets.length);
  assert.ok(view.activeChars <= 1600 && archive.length > 15);
  assert.equal(records.length, sent.size);
  assert.deepEqual(new Map(records.map(e => [e.id, e.text])), sent);
  assert.equal(new Set(records.map(e => e.rev)).size, sent.size);
  const earliest = archive[0];
  const result = await call(0, "cera_map", { q: tablet + "#" + earliest.id, agent: targets[0].id });
  assert.ok(result.includes(earliest.text) && result.includes("|archive"));
  const ids = await Promise.all(targets.map(async ({ id: from }, i) => {
    const to = targets[(i + 1) % targets.length].id;
    const task = "İnceleme " + from;
    const response = await call(i, "cera_handoff", { tablet, from, to, task });
    const id = response.match(/HANDOFF #([a-f0-9]+)/)?.[1];
    assert.ok(id);
    return id;
  }));
  await Promise.all(targets.map(async ({ id: agent }, i) => {
    const mine = ids[(i + ids.length - 1) % ids.length];
    const map = await call(i, "cera_map", { agent });
    assert.deepEqual(ids.filter(id => map.includes("#" + id)), [mine]);
    const opened = await call(i, "cera_open", { tablet, agent });
    assert.ok(opened.includes(mine));
    assert.match(await call(i, "cera_handoff", { tablet, from: agent, doneId: mine }), /^DONE/);
  }));
  const state = await (await fetch(ui.url + "/api/state?activity=300", { headers: ui.headers })).json();
  assert.equal(state.home, env.CERA_HOME);
  assert.equal(state.tablets[0].rev, sent.size + 2 * targets.length);
  assert.equal(state.tablets[0].handoffs.filter((h: { status: string }) => h.status === "done").length, 7);
  assert.equal(state.stats.totalCalls, sent.size + 4 * targets.length + 1);
  assert.equal(state.stats.mcp.calls, state.stats.totalCalls + clients.length);
  assert.ok(state.stats.mcp.arguments > 0 && state.stats.mcp.replies > 0);
  assert.equal(state.activity.length, state.stats.totalCalls);
  for (const { id } of targets) {
    assert.equal(state.stats.byAgent[id].writes, rounds);
    assert.equal(state.stats.byAgent[id].handoffs, 2);
  }
  assert.doesNotMatch((await restarted.getMap()).wire, /HANDOFFS:/);
  await Promise.all(targets.map(async ({ id: agent }, i) => {
    const args = { tablet, agent };
    const brief = await call(i, "cera_map", args);
    const since = state.tablets[0].rev;
    assert.ok(brief.startsWith(`shared r${since}\n`));
    assert.equal(await call(i, "cera_map", { ...args, since }), `shared r${since} unchanged`);
    const search = await call(i, "cera_map", { ...args, q: "payment" });
    assert.match(search, /Ödeme/);
  }));
  const shared = await store.addHandoff({ tablet, from: "console", to: "any", task: "One owner only" });
  const id = shared.handoff.id;
  for (const from of ["console", targets[1].id]) {
    const response = await clients[0].callTool({ name: "cera_handoff", arguments: { tablet, from, doneId: id } });
    assert.ok(response.isError);
  }
  const progress = (i: number, stage: string) => call(i, "cera_handoff", { tablet, id, from: targets[i].id, stage });
  const attempts = await Promise.allSettled(targets.map((_, i) => progress(i, "received")));
  assert.equal(attempts.filter(r => r.status === "fulfilled").length, 1);
  const winner = attempts.findIndex(r => r.status === "fulfilled");
  const other = (winner + 1) % targets.length;
  assert.equal(await progress(winner, "working"), await progress(winner, "working"));
  assert.match(await call(winner, "cera_map", { agent: targets[winner].id }), /working/);
  assert.doesNotMatch(await call(other, "cera_map", { agent: targets[other].id }), /HANDOFFS:/);
  await assert.rejects(store.completeHandoff({ tablet, handoffId: id, agent: targets[other].id }), /assigned/);
  await progress(winner, "release");
  await progress(other, "working");
  const done = await restarted.completeHandoff({ tablet, handoffId: id, agent: targets[other].id });
  assert.equal(done?.handoffs.at(-1)?.progress?.owner, targets[other].id);
  t.diagnostic(`${view.entries.length} active + ${archive.length} archived, ${state.stats.totalCalls} calls, 7 routed and completed`);
  for (const target of targets) await unlinkAgent(target, { sharedTargets: targets });
  assert.ok((await inspectAgents(home, env)).every(a => !a.linked));
});
