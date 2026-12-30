import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Tiktoken } from "js-tiktoken/lite";
import ranks from "js-tiktoken/ranks/o200k_base";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CeraStore } from "../core/store.js";
import { MAX_NOTE_CHARS } from "../core/format.js";
import { countTokens } from "../core/tokens.js";

const DIST_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli.js");

test("token counts stay exact for ordinary text and exact for long unbroken runs", () => {
  const encoder = new Tiktoken(ranks);
  const exact = (text: string) => encoder.encode(text, [], []).length;
  for (const text of [
    "",
    "Ödeme servisi için karar: iyzico 🧭 kullanılacak.",
    "lorem ipsum dolor ".repeat(4000),
    "https://example.org/" + "a".repeat(200) + "?page=2 and the rest",
    "abc".repeat(100),
    "prefix " + "çağrı".repeat(54) + "! tail",
    "🙂".repeat(140),
    " ".repeat(513) + "word",
    "x".repeat(255) + " " + "=".repeat(255),
    JSON.stringify({ tablet: "api", text: ["one", "two\nthree"], rev: 12345 }),
    "<|endoftext|> stays plain text",
  ]) assert.equal(countTokens(text), exact(text), text.slice(0, 40));

  // Uncapped, each of these takes minutes. The limit is generous for slow CI machines.
  const started = Date.now();
  for (const run of ["x", "ş", "=", " ", "\n", "🧭"]) {
    assert.ok(countTokens("note " + run.repeat(MAX_NOTE_CHARS) + " end") > 2, JSON.stringify(run));
  }
  assert.ok(Date.now() - started < 60_000);
});

test("a note over the size limit is refused before anything is written", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-large-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new CeraStore(dir);
  const limit = "sığ ".repeat(MAX_NOTE_CHARS / 4 - 1) + "sığ!";
  assert.equal(limit.length, MAX_NOTE_CHARS);

  await assert.rejects(store.saveEntry({ tablet: "demo", text: limit + "!" }), /65536 characters/);
  await assert.rejects(store.saveEntry({ tablet: "demo", text: ["ok", limit + "!"] }), /65536 characters/);
  assert.equal(await store.getTablet("demo"), null);

  const { entry } = await store.saveEntry({ tablet: "demo", text: limit + "   " });
  assert.equal(entry.text.length, MAX_NOTE_CHARS);
  assert.ok((await store.searchMemory("demo#" + entry.id)).wire.includes(entry.text));
});

test("the largest unbroken note is saved and returned in full over MCP without stalling", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-large-mcp-"));
  const client = new Client({ name: "large-note", version: "1.0.0" });
  t.after(async () => {
    await client.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [DIST_CLI, "mcp"],
    env: { ...process.env, CERA_HOME: dir, CERA_KEY_FILE: "" } as Record<string, string>,
    stderr: "ignore",
  }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
    return { error: result.isError === true, text: (result.content as { text: string }[])[0].text };
  };
  const text = "x".repeat(MAX_NOTE_CHARS);

  const refused = await call("cera_save", { tablet: "demo", text: text + "x", agent: "codex" });
  assert.ok(refused.error && /65536 characters/.test(refused.text));

  const saved = await call("cera_save", { tablet: "demo", text, agent: "codex" });
  assert.ok(!saved.error, saved.text);
  const ref = /demo#[a-f0-9]{12}/.exec(saved.text)?.[0];
  assert.ok(ref);
  assert.ok((await call("cera_map", { q: ref, agent: "claude-code" })).text.includes(text));
  assert.match((await call("cera_map", { agent: "claude-code" })).text, /^MAP/m);
});
