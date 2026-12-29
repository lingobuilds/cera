import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CeraStore } from "../core/store.js";
import { getAgentTargets, inspectAgents, linkAgent } from "../integrator/agents.js";
import { findRunningUiServer, startUiServer } from "../ui/server.js";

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
  assert.equal((await findRunningUiServer(path.join(dir, ".cera")))?.url, ui.url);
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


test("a backup path that is a symbolic link is replaced, not followed", { skip: process.platform === "win32" }, async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "cursor")!;
  await linkAgent(target, "/x/cli.js");
  const other = path.join(dir, "other.txt");
  await fs.writeFile(other, "mine");
  await fs.symlink(other, target.configPath + ".cera.latest.bak");
  await linkAgent(target, "/x/cli.js", { lite: true });
  assert.equal(await fs.readFile(other, "utf8"), "mine");
  assert.match(await fs.readFile(target.configPath + ".cera.latest.bak", "utf8"), /"cera"/);
});

test("linking replaces a remote cera entry instead of mixing both transports", async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "cursor")!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  await fs.writeFile(target.configPath, JSON.stringify({ mcpServers: { cera: { type: "http", url: "http://localhost:9000", env: { A: "1" } } } }));
  await linkAgent(target, "/x/cli.js");
  const { cera } = JSON.parse(await fs.readFile(target.configPath, "utf8")).mcpServers;
  assert.deepEqual(Object.keys(cera).sort(), ["args", "command", "env"]);
});

test("a config that links to Cera's own backup is refused, not destroyed", { skip: process.platform === "win32" }, async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "cursor")!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  const backup = target.configPath + ".cera.latest.bak";
  await fs.writeFile(backup, '{"mcpServers":{"cera":{"command":"x"},"mine":{"command":"y"}}}');
  await fs.symlink(backup, target.configPath);
  await assert.rejects(linkAgent(target, "/x/cli.js"), /backup/);
  assert.match(await fs.readFile(target.configPath, "utf8"), /"mine"/);
});

test("new config files are private", { skip: process.platform === "win32" }, async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "cursor")!;
  await linkAgent(target, "/x/cli.js");
  assert.equal((await fs.stat(target.configPath)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(target.configPath))).mode & 0o777, 0o700);
});

test("linking Codex replaces a remote cera entry", async t => {
  const dir = await temp(t);
  const target = getAgentTargets(dir, {}).find(a => a.id === "codex")!;
  await fs.mkdir(path.dirname(target.configPath), { recursive: true });
  for (const end of ["\n", "", "\n\n[features]\na = true\n"]) {
    await fs.writeFile(target.configPath, `[mcp_servers.cera]\nenabled = true\nurl = "http://localhost:9000"${end}`);
    await linkAgent(target, "/x/cli.js");
    const raw = await fs.readFile(target.configPath, "utf8");
    assert.doesNotMatch(raw, /url/);
    assert.match(raw, /^\[mcp_servers\.cera\]\nenabled = true\n+command = .+\nargs = .+\n/);
    if (end.includes("features")) assert.match(raw, /\[features\]\na = true/);
  }
});
