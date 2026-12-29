import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CeraStore } from "../core/store.js";
import { withFileLock } from "../core/lock.js";
import { sameRoot } from "../core/match.js";

async function temp(t: test.TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-review-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a lock held in another PID namespace is not mistaken for a dead one", { skip: process.platform !== "linux" }, async t => {
  const lock = path.join(await temp(t), "x.lock");
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").replace(/\W/g, "");
  const token = `2147483646-${Date.now()}-deadbeef-1.${boot}.5`;
  await fs.writeFile(lock, token);
  await assert.rejects(withFileLock(lock, async () => {}), /lock timeout/);
  assert.equal(await fs.readFile(lock, "utf8"), token);
});

test("a deleted note cannot return through the log of a recreated tablet", async t => {
  const store = new CeraStore(await temp(t));
  const inner = store as unknown as { recordMetric(...args: unknown[]): Promise<void> };
  const record = inner.recordMetric.bind(store);
  let once = true;
  inner.recordMetric = async (...args) => {
    if (once) {
      once = false;
      await store.deleteTablet("demo");
      await new Promise(resolve => setTimeout(resolve, 5));
      await store.saveEntry({ tablet: "demo", text: "yeni" });
    }
    return record(...args);
  };
  await store.saveEntry({ tablet: "demo", text: "gizli-deger" });
  assert.doesNotMatch(JSON.stringify(await store.getActivity(50)), /gizli-deger/);
});

test("final consonants only soften before a vowel ending", () => {
  assert.equal(sameRoot("sent", "send"), false);
  assert.equal(sameRoot("kitap", "kitabi"), true);
  assert.equal(sameRoot("kitabi", "kitaplar"), true);
  assert.equal(sameRoot("renk", "rengi"), true);
});

test("a task is found by the route shown in results", async t => {
  const store = new CeraStore(await temp(t));
  await store.saveEntry({ tablet: "demo", text: "not" });
  await store.addHandoff({ tablet: "demo", from: "claude", to: "codex", task: "review PR" });
  assert.equal((await store.searchMemory("claude->codex")).hits[0]?.source, "handoff");
});

test("a tablet can be deleted when the archive folder is missing", async t => {
  const store = new CeraStore(await temp(t));
  await store.saveEntry({ tablet: "demo", text: "not" });
  await fs.rm(path.join(store.rootDir, "archive"), { recursive: true, force: true });
  assert.equal(await store.deleteTablet("demo"), true);
});

test("a different name does not reach an old tablet through letter case", async t => {
  const store = new CeraStore(await temp(t));
  await store.saveEntry({ tablet: "deme", title: "Ödeme", text: "eski" });
  await assert.rejects(store.saveEntry({ tablet: "Deme", text: "x" }), /belongs to "Ödeme"/);
  await store.saveEntry({ tablet: "deme", text: "tam kimlik çalışır" });
});

test("a dash is not a match for every note, and a route keeps its direction", async t => {
  const store = new CeraStore(await temp(t));
  await store.saveEntry({ tablet: "demo", text: "use -- to separate" });
  for (let i = 0; i < 5; i++) await store.saveEntry({ tablet: "demo", text: `plain ${i}` });
  assert.deepEqual((await store.searchMemory("--")).hits.filter(h => h.source === "entry").map(h => h.text), ["use -- to separate"]);
  await store.addHandoff({ tablet: "demo", from: "claude", to: "codex", task: "wanted" });
  for (let i = 0; i < 2; i++) await store.addHandoff({ tablet: "demo", from: "codex", to: "claude", task: `reverse ${i}` });
  assert.match((await store.searchMemory("claude->codex")).hits[0].text, /wanted/);
});
