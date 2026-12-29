import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CeraStore } from "../core/store.js";
import { getAgentTargets, inspectAgents, linkAgent } from "../integrator/agents.js";
import { startUiServer } from "../ui/server.js";

async function temp(t: test.TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-review-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a config changed by another program during linking is not overwritten", async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "cursor")!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  await fs.writeFile(target.configPath, `{"mcpServers":{}}`);
  const original = fs.writeFile;
  const newer = `{"mcpServers":{"yeni":{"command":"x"}}}`;
  t.mock.method(fs, "writeFile", async (...args: Parameters<typeof original>) => {
    await original(...args);
    if (String(args[0]).endsWith(".tmp")) await original(target.configPath, newer);
  });
  await assert.rejects(linkAgent(target, "/x/cli.js"), /changed/);
  assert.equal(await fs.readFile(target.configPath, "utf8"), newer);
});

test("an eight-digit TOML escape still names the cera table", async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "codex")!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  await fs.writeFile(target.configPath, `["\\U0000006Dcp_servers".cera]\ncommand = "x"\n`);
  assert.equal((await inspectAgents(dir, {})).find(a => a.id === "codex")!.linked, true);
});

test("the console works on the IPv6 loopback", async t => {
  const dir = await temp(t);
  const ui = await startUiServer({ store: new CeraStore(path.join(dir, ".cera")), cliEntryAbsPath: "/x/cli.js",
    agentHome: dir, agentEnv: {}, port: 0, host: "::1" }).catch(error => {
    if (error.code === "EADDRNOTAVAIL" || error.code === "EAFNOSUPPORT") return null;
    throw error;
  });
  if (!ui) return t.skip("no IPv6 here");
  t.after(() => ui.close());
  assert.equal((await fetch(ui.url + "/api/state", { headers: ui.headers })).status, 200);
});

test("a JSON config saved with a byte order mark can be linked", async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "cursor")!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  await fs.writeFile(target.configPath, `\uFEFF{"mcpServers":{"a":{"command":"x"}}}`);
  await linkAgent(target, "/x/cli.js");
  const { mcpServers } = JSON.parse(await fs.readFile(target.configPath, "utf8"));
  assert.deepEqual(Object.keys(mcpServers), ["a", "cera"]);
});

