import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCeraMcpServer } from "../mcp/server.js";
import { countTokens } from "../core/tokens.js";
import { slugify } from "../core/format.js";
import { CeraStore } from "../core/store.js";
import { startUiServer } from "../ui/server.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function temp(t: test.TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-merged-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, store: new CeraStore(path.join(dir, ".cera")) };
}

test("cera_save reports a resolveId that matched nothing", async t => {
  const { store } = await temp(t);
  const client = new Client({ name: "t", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createCeraMcpServer(store).connect(a);
  await client.connect(b);
  t.after(() => client.close());
  const res = await client.callTool({ name: "cera_save", arguments: {
    tablet: "demo", text: "Yeni karar", agent: "codex", resolveId: "0123456789ab",
  } });
  assert.match(JSON.stringify(res.content), /NOT RESOLVED[^"]*0123456789ab/);
});

test("search scoped by a Turkish name finds a tablet stored under its old ID", async t => {
  const { store } = await temp(t);
  await store.saveEntry({ tablet: "a-r", title: "Çağrı", text: "Ödeme iyzico", agent: "codex" });
  const res = await store.searchMemory("ödemeyi", { tablet: "Çağrı" });
  assert.equal(res.hits[0]?.tabletId, "a-r");
});

test("the warm map says how many preferences it leaves out", async t => {
  const { store } = await temp(t);
  for (let i = 1; i <= 7; i++) await store.saveEntry({ tablet: "profile", text: `Tercih ${i}`, agent: "codex" });
  assert.match((await store.getMap({ agent: "codex" })).wire, /\+3 more: cera_map\(q:"profile"\)/);
});

test("the console names damaged tablets and lets the server pick the ID", async t => {
  const { dir, store } = await temp(t);
  const ui = await startUiServer({
    store, cliEntryAbsPath: path.join(ROOT, "dist/cli.js"), agentHome: dir, agentEnv: {}, port: 0,
  });
  t.after(() => ui.close());
  const create = async (title: string) => (await (await fetch(ui.url + "/api/save", {
    method: "POST", headers: ui.headers,
    body: JSON.stringify({ tablet: title, title, text: "not", createOnly: true }),
  })).json()).tablet.id;
  assert.equal(await create("Çağrı"), slugify("Çağrı"));
  assert.equal(await create("Ağrı"), slugify("Ağrı"));
  await fs.writeFile(path.join(store.rootDir, "tablets", slugify("Ağrı") + ".md"), "");
  const state = await (await fetch(ui.url + "/api/state", { headers: ui.headers })).json();
  assert.deepEqual(state.tablets.map((x: { id: string }) => x.id), [slugify("Çağrı")]);
  const search = await (await fetch(ui.url + "/api/search?q=not", { headers: ui.headers })).json();
  assert.deepEqual(search.unreadable.map((x: { id: string }) => x.id), [slugify("Ağrı")]);
  assert.deepEqual(state.unreadable.map((x: { id: string }) => x.id), [slugify("Ağrı")]);
  assert.doesNotMatch(await fs.readFile(path.join(ROOT, "public/app.js"), "utf8"), /function slugify/);
});

test("MCP initialize tells clients without a rule file when to read and save", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-instructions-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const lite of [false, true]) {
    const server = createCeraMcpServer(new CeraStore(dir), lite);
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const text = client.getInstructions() ?? "";
    await client.close();
    assert.match(text, /cera_map/);
    assert.match(text, /cera_save/);
    assert.equal(/full:true/.test(text), lite, "only lite mode needs to enable the other tools");
    const tokens = countTokens(text);
    t.diagnostic(`${lite ? "lite" : "full"} instructions: ${tokens} tokens`);
    assert.ok(tokens <= 60, `${tokens} tokens`);
  }
});
