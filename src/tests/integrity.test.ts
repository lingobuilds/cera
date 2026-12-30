import test from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withFileLock } from "../core/lock.js";
import { slugify } from "../core/format.js";
import { CeraStore } from "../core/store.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-integrity-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

// Files written before Turkish letters were folded: "Çağrı" was stored as a-r.
async function legacyTablet(store: CeraStore, id: string, title: string, text: string): Promise<void> {
  await store.saveEntry({ tablet: id, title, text });
}

test("Turkish names get separate tablets", async t => {
  const store = new CeraStore(await tempDir(t));
  const names = ["Çağrı", "Ağrı", "Üç", "Iğdır İşleri"];
  for (const name of names) await store.saveEntry({ tablet: name, text: `note for ${name}` });
  assert.equal((await store.listTablets()).length, names.length);
  for (const name of names) {
    assert.deepEqual((await store.getTablet(name))?.entries.map(e => e.text), [`note for ${name}`]);
  }
});

test("a tablet stored under the old ID stays reachable by that ID and by its own title", async t => {
  const store = new CeraStore(await tempDir(t));
  await legacyTablet(store, "a-r", "Çağrı", "old note");
  assert.equal((await store.getTablet("a-r"))?.id, "a-r");
  assert.equal((await store.getTablet("Çağrı"))?.id, "a-r");
  assert.equal((await store.openTablet("Çağrı"))?.tablet.id, "a-r");
  assert.match(await store.resumeTablet("Çağrı"), /^a-r /);
  assert.equal((await store.saveEntry({ tablet: "Çağrı", text: "continued" })).tablet.id, "a-r");
  await assert.rejects(store.saveEntry({ tablet: "Çağrı", text: "x", createOnly: true }), /already exists/);
  assert.deepEqual((await store.listTablets()).map(v => v.id), ["a-r"]);
});

test("a new name never lands in another project's old tablet", async t => {
  const store = new CeraStore(await tempDir(t));
  await legacyTablet(store, "a-r", "Çağrı", "belongs to Çağrı");
  await legacyTablet(store, "algam", "algam", "origin unknown");
  assert.equal(await store.getTablet("Ağrı"), null);
  assert.equal((await store.saveEntry({ tablet: "Ağrı", text: "new" })).tablet.id, slugify("Ağrı"));
  // The old ID alone cannot tell which name created it: name the candidate, never write into it.
  await assert.rejects(store.getTablet("Şalgam"), /algam/);
  await assert.rejects(store.openTablet("Şalgam"), /algam/);
  assert.equal((await store.addHandoff({ tablet: "Şalgam", from: "a", to: "b", task: "check" })).tablet.id, slugify("Şalgam"));
  assert.equal((await store.getTablet("Şalgam"))?.id, slugify("Şalgam"));
  // An ASCII name can equal another name's old ID ("Üsar" was stored as sar).
  await legacyTablet(store, "sar", "Üsar", "belongs to Üsar");
  await assert.rejects(store.saveEntry({ tablet: "Sar", text: "wrong" }), /Üsar/);
  assert.equal((await store.getTablet("sar"))?.rev, 1);
  assert.equal((await store.getTablet("a-r"))?.rev, 1);
  assert.equal((await store.getTablet("algam"))?.rev, 1);
});

test("one damaged tablet cannot take down the map, search, open or new tablets", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "healthy", text: "needle one" });
  await store.saveEntry({ tablet: "broken", text: "needle two" });
  await store.saveEntry({ tablet: "empty", text: "needle three" });
  await store.saveEntry({ tablet: "headless", text: "needle four" });
  const file = (id: string) => path.join(store.tabletsDir, id + ".md");
  const damaged = new Map<string, string>([
    ["broken", (await fs.readFile(file("broken"), "utf8")).replace("] needle two", "] altered")],
    ["empty", ""],
    ["headless", (await fs.readFile(file("headless"), "utf8")).split("\n---\n")[1]],
  ]);
  for (const [id, raw] of damaged) await fs.writeFile(file(id), raw);
  await fs.writeFile(file("personal"), "# Personal note");

  const map = await store.getMap();
  assert.deepEqual(map.tablets.map(v => v.id), ["healthy"]);
  assert.match(map.wire, /healthy/);
  const found = await store.searchMemory("needle");
  assert.deepEqual(found.hits.map(h => h.tabletId), ["healthy"]);
  for (const wire of [map.wire, found.wire, (await store.openTablet("healthy"))!.wire]) {
    const line = wire.split("\n").find(l => l.startsWith("UNREADABLE"));
    assert.ok(line, wire);
    for (const id of damaged.keys()) assert.ok(line.includes(id), line);
    assert.doesNotMatch(line, /personal/);
  }
  assert.ok((await store.saveEntry({ tablet: "fresh", text: "new" })).tablet.slot);

  // Direct access and writes stay strict, and the evidence is never overwritten.
  for (const [id, raw] of damaged) {
    await assert.rejects(store.getTablet(id));
    await assert.rejects(store.searchMemory("needle", { tablet: id }));
    await assert.rejects(store.saveEntry({ tablet: id, text: "overwrite" }));
    assert.equal(await fs.readFile(file(id), "utf8"), raw);
  }
});

test("a damaged profile does not block the brief of another tablet", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "demo", text: "keep" });
  await fs.writeFile(path.join(store.tabletsDir, "profile.md"), "");
  const wire = await store.resumeTablet("demo");
  assert.match(wire, /^demo r1/);
  assert.match(wire, /UNREADABLE.*profile/);
});

test("a damaged tablet is only deleted when that is asked for explicitly", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "broken", text: "x" });
  const file = path.join(store.tabletsDir, "broken.md");
  await fs.writeFile(file, "");
  await fs.writeFile(path.join(store.archiveDir, "broken.jsonl.pending"), "{");
  await assert.rejects(store.deleteTablet("broken"));
  assert.equal(await fs.readFile(file, "utf8"), "");
  assert.equal(await store.deleteTablet("broken", { damaged: true }), true);
  assert.equal(await store.getTablet("broken"), null);
  assert.deepEqual(await fs.readdir(store.archiveDir), []);
});

test("text that UTF-8 cannot store is refused before anything is written", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "demo", text: "keep 🧭" });
  const file = path.join(store.tabletsDir, "demo.md");
  const raw = await fs.readFile(file, "utf8");
  for (const bad of ["cut \ud83e", "\udd2d tail", "a \ud83e b"]) {
    await assert.rejects(store.saveEntry({ tablet: "demo", text: bad }), /surrogate/);
    await assert.rejects(store.saveEntry({ tablet: "demo", text: ["fine", bad] }), /surrogate/);
    await assert.rejects(store.saveEntry({ tablet: "demo", text: "fine", summary: bad }), /surrogate/);
    await assert.rejects(store.saveEntry({ tablet: "demo", text: "fine", agent: bad }), /surrogate/);
    await assert.rejects(store.addHandoff({ tablet: "demo", from: "a", to: "b", task: bad }), /surrogate/);
    await assert.rejects(store.updateTabletState("demo", { title: bad }), /surrogate/);
  }
  assert.equal(await fs.readFile(file, "utf8"), raw);
  assert.equal((await store.getTablet("demo"))?.entries[0].text, "keep 🧭");
});

test("a dead lock is recovered after its PID moved to another process", async t => {
  const lock = path.join(await tempDir(t), "tablet.lock");
  // This test process is alive, but it started long after the lock was taken.
  await fs.writeFile(lock, `${process.pid}-${Date.now() - 86_400_000}-deadbeef`);
  assert.equal(await withFileLock(lock, async () => "entered"), "entered");
  // Current token: same PID, different process start.
  let token = "";
  await withFileLock(lock, async () => { token = await fs.readFile(lock, "utf8"); });
  if (process.platform === "linux") {
    await fs.writeFile(lock, token.replace(/\d+$/, "1"));
    assert.equal(await withFileLock(lock, async () => "entered"), "entered");
  }
});

test("a slow takeover of a dead lock cannot remove the next owner's lock", async t => {
  const lock = path.join(await tempDir(t), "tablet.lock");
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise(resolve => child.once("exit", resolve));
  await fs.writeFile(lock, `${child.pid}-${Date.now()}-deadbeef`);

  let inside = 0, peak = 0, stalled = false;
  let entered = () => {};
  const firstEntry = new Promise<void>(resolve => { entered = resolve; });
  const unlink = fs.unlink;
  t.mock.method(fs, "unlink", async (file: string) => {
    if (file === lock && !stalled) {
      stalled = true;
      await Promise.race([firstEntry, delay(400)]);
    }
    return unlink(file);
  });
  const work = () => withFileLock(lock, async () => {
    peak = Math.max(peak, ++inside);
    entered();
    await delay(150);
    inside--;
  });
  await Promise.all([work(), work(), work()]);
  assert.equal(peak, 1);
});

test("the lock timeout measures stalled ownership, not total queue time", async t => {
  const lock = path.join(await tempDir(t), "tablet.lock");
  const read = fs.readFile.bind(fs);
  let elapsed = 0;
  const start = Date.now();
  let step = 0;
  t.mock.method(performance, "now", () => (elapsed += step));
  t.mock.method(Date, "now", () => start + elapsed);
  let handoffs = 3;
  t.mock.method(fs, "readFile", async (file: string, encoding: BufferEncoding) => {
    if (file === lock && handoffs > 0) {
      elapsed += 4000;
      return `${process.pid}-${start}-deadbee${--handoffs}`;
    }
    return read(file, encoding);
  });
  assert.equal(await withFileLock(lock, async () => "entered"), "entered");
  assert.equal(elapsed, 12000);
  const holder = `${process.pid}-${start}-deadbeef`;
  await fs.writeFile(lock, holder);
  step = 9000;
  await assert.rejects(withFileLock(lock, async () => assert.fail("entered")), /lock timeout/);
  assert.equal(await read(lock, "utf8"), holder);
});

test("processes killed while holding the lock never cost another process its write", async t => {
  const dir = await tempDir(t);
  const lock = path.join(dir, "counter.lock");
  const counter = path.join(dir, "counter");
  await fs.writeFile(counter, "0");
  const script = `
    import fs from "node:fs/promises";
    import { withFileLock } from "${new URL("../core/lock.js", import.meta.url).href}";
    const [lock, counter] = process.argv.slice(1);
    for (let i = 0; i < 40; i++) {
      await withFileLock(lock, async () => {
        const n = Number(await fs.readFile(counter, "utf8"));
        if (Math.random() < 0.06) process.kill(process.pid, "SIGKILL");
        await fs.writeFile(counter, String(n + 1));
      });
      await new Promise(resolve => process.stdout.write("+", resolve));
    }`;
  let acknowledged = 0, crashes = 0;
  const run = async () => {
    for (let round = 0; round < 6; round++) {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, lock, counter]);
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => { acknowledged += chunk.length; });
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk; });
      const code = await new Promise(resolve => child.once("close", resolve));
      if (code !== 0) crashes++;
      assert.equal(stderr, "");
    }
  };
  await Promise.all(Array.from({ length: 8 }, run));
  assert.ok(crashes > 0);
  assert.equal(Number(await fs.readFile(counter, "utf8")), acknowledged);
});

test("an abandoned takeover is itself recovered", async t => {
  const lock = path.join(await tempDir(t), "tablet.lock");
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise(resolve => child.once("exit", resolve));
  for (const [i, file] of [lock, lock + ".reap", lock + ".reap.reap"].entries()) {
    await fs.writeFile(file, `${child.pid}-${Date.now()}-deadbee${i}`);
  }
  assert.equal(await withFileLock(lock, async () => "entered"), "entered");
  assert.deepEqual(await fs.readdir(path.dirname(lock)), []);
});

test("a living owner keeps its lock however long it takes, with or without hard links", async t => {
  const lock = path.join(await tempDir(t), "tablet.lock");
  if (process.platform !== "win32") {
    t.mock.method(fs, "link", async () => { throw Object.assign(new Error("no links"), { code: "EPERM" }); });
  }
  const order: string[] = [];
  let waiter: Promise<void> | undefined;
  await withFileLock(lock, async () => {
    waiter = withFileLock(lock, async () => { order.push("second"); });
    await delay(2500); // Past the start time lookup.
    order.push("first");
  });
  await waiter;
  assert.deepEqual(order, ["first", "second"]);
});

test("permanent deletion removes note text from the activity log and leftovers", async t => {
  const store = new CeraStore(await tempDir(t));
  const secret = "topsecret";
  await store.saveEntry({ tablet: "keep", text: "visible" });
  await store.saveEntry({ tablet: "gone", text: secret });
  await store.addHandoff({ tablet: "gone", from: "a", to: "b", task: secret });
  await fs.writeFile(path.join(store.tabletsDir, "gone.md.123.deadbeef.tmp"), secret);
  // A torn line from an interrupted append, then a valid one.
  await fs.appendFile(store.activityPath, `{"at":"x","agent":"a","action":"save","tablet":"gone","detail":"${secret}\n`);
  assert.equal(await store.deleteTablet("gone"), true);
  for (const entry of await fs.readdir(store.rootDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    assert.doesNotMatch(await fs.readFile(file, "utf8"), new RegExp(secret), file);
  }
  const events = await store.getActivity();
  assert.deepEqual(events.map(e => [e.action, e.tablet]), [["handoff", "gone"], ["save", "gone"], ["save", "keep"]]);
  assert.match(events[2].detail, /visible/);
});

test("a save still recording its usage cannot restore deleted text", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "gone", text: "first" });
  let save: Promise<unknown> | undefined, removal: Promise<unknown> | undefined;
  await withFileLock(path.join(store.locksDir, "metrics.lock"), async () => {
    save = store.saveEntry({ tablet: "gone", text: "topsecret" });
    while ((await store.getTablet("gone"))?.rev !== 2) await delay(5);
    removal = store.deleteTablet("gone");
    await delay(60);
  });
  await Promise.all([save, removal]);
  assert.doesNotMatch(await fs.readFile(store.activityPath, "utf8"), /topsecret/);
});

test("a deletion that fails leaves everything, or can be repeated", async t => {
  const store = new CeraStore(await tempDir(t));
  const first = await store.saveEntry({ tablet: "gone", text: "archived secret" });
  await store.saveEntry({ tablet: "gone", text: "active", resolveIds: [first.entry.id] });
  const busy = (method: "rename" | "unlink", matches: (file: string) => boolean) => {
    const original = fs[method] as (...args: string[]) => Promise<void>;
    return t.mock.method(fs, method, async (...args: string[]) => {
      if (matches(args[0])) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return original(...args);
    });
  };
  let failure = busy("rename", file => file.endsWith("gone.md"));
  await assert.rejects(store.deleteTablet("gone"), /busy/);
  failure.mock.restore();
  assert.deepEqual((await store.readArchive("gone")).map(e => e.text), ["archived secret"]);
  assert.equal((await store.getTablet("gone"))?.entries.length, 1);

  failure = busy("unlink", file => /gone\.jsonl.*tmp$/.test(file));
  await assert.rejects(store.deleteTablet("gone"), /busy/);
  failure.mock.restore();
  assert.equal(await store.deleteTablet("gone"), true);
  assert.deepEqual(await fs.readdir(store.archiveDir), []);
  assert.equal(await store.deleteTablet("gone"), false);
  // A new tablet with the same name must not inherit the deleted archive.
  assert.equal((await store.saveEntry({ tablet: "gone", text: "new" })).tablet.archivedCount, 0);
});

test("references returned by save resolve notes, and unmatched ones are reported", async t => {
  const store = new CeraStore(await tempDir(t));
  const first = await store.saveEntry({ tablet: "demo", text: "step one", kind: "next" });
  const second = await store.saveEntry({ tablet: "demo", text: "step two", kind: "next" });
  const other = `other#${second.entry.id}`;
  const done = await store.saveEntry({
    tablet: "demo", text: "done", resolveIds: [`demo#${first.entry.id}`, other, "ffffffffffff"],
  });
  assert.equal(done.resolvedCount, 1);
  assert.deepEqual(done.tablet.entries.map(e => e.text), ["step two", "done"]);
  assert.deepEqual((await store.readArchive("demo")).map(e => e.id), [first.entry.id]);
  assert.deepEqual(done.unresolvedIds, [other, "ffffffffffff"]);
  const last = await store.saveEntry({ tablet: "demo", text: "all", resolveIds: ["#" + second.entry.id] });
  assert.equal(last.resolvedCount, 1);
  assert.equal(last.unresolvedIds, undefined);
});

test("letter case does not split a Turkish name, and 0.1.2 IDs stay in use", async t => {
  const store = new CeraStore(await tempDir(t));
  for (const [a, b] of [["Işık", "ışık"], ["IŞIK", "ışık"], ["İstanbul", "istanbul"], ["ÖDEME", "ödeme"], ["Isparta", "isparta"]]) {
    assert.equal(slugify(a), slugify(b), a);
  }
  assert.notEqual(slugify("ılık"), slugify("ilik"));
  // 0.1.2 stored "İstanbul" under this ID.
  await store.saveEntry({ tablet: "istanbul-4a4df120f7d1", title: "İstanbul", text: "first" });
  assert.equal((await store.saveEntry({ tablet: "İstanbul", text: "second" })).tablet.id, "istanbul-4a4df120f7d1");
});

test("a save names the 0.1.0 tablet that may hold the earlier notes", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "a-r", text: "written by 0.1.0 without a title" });
  const saved = await store.saveEntry({ tablet: "Çağrı", text: "new" });
  assert.equal(saved.olderId, "a-r");
  assert.equal((await store.saveEntry({ tablet: "Çağrı", text: "next" })).olderId, undefined);
});

async function overflowing(store: CeraStore, tablet: string) {
  for (let i = 0; i < 20; i++) await store.saveEntry({ tablet, text: `${tablet} note ${i} ${"y".repeat(100)}` });
  return path.join(store.archiveDir, tablet + ".jsonl");
}

test("one damaged archive row cannot stop search in other tablets", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "healthy", text: "needle" });
  const file = await overflowing(store, "broken");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("note 1 ", "note 9 "));
  const found = await store.searchMemory("needle");
  assert.deepEqual(found.hits.map(h => h.tabletId), ["healthy"]);
  assert.match(found.wire, /UNREADABLE.*broken/);
});

test("an archive row that is not a record is skipped", async t => {
  const store = new CeraStore(await tempDir(t));
  await fs.appendFile(await overflowing(store, "demo"), "null\n");
  assert.ok((await store.openTablet("demo", { includeArchive: true }))!.wire);
  assert.ok((await store.searchMemory("note")).hits.length);
});

test("an encrypted home that lost its marker never falls back to plain text", async t => {
  const dir = await tempDir(t);
  const [plain, vault, key] = ["plain", "vault", "key"].map(name => path.join(dir, name));
  const source = new CeraStore(plain, undefined);
  await source.saveEntry({ tablet: "demo", text: "secret" });
  await source.backup(vault, false, key);
  await fs.unlink(path.join(vault, "cera-vault.json"));
  assert.throws(() => new CeraStore(vault, undefined), /Encrypted home without/);
});

test("permanent deletion also cleans the rotated and the encrypted log", async t => {
  const dir = await tempDir(t);
  const [plain, vault, key] = ["plain", "vault", "key"].map(name => path.join(dir, name));
  const source = new CeraStore(plain, undefined);
  await source.saveEntry({ tablet: "demo", text: "private words" });
  await source.saveEntry({ tablet: "keep", text: "other words" });
  await source.backup(vault, false, key);
  await fs.rename(source.activityPath, source.activityPath + ".previous");
  const encrypted = new CeraStore(vault, key);
  await encrypted.saveEntry({ tablet: "demo", text: "private words again" });
  for (const store of [source, encrypted]) {
    await store.deleteTablet("demo");
    assert.doesNotMatch(JSON.stringify(await store.getActivity(50)), /private words/);
  }
  assert.match(JSON.stringify(await source.getActivity(50)), /other words/);
});

test("a task for claude reaches the linked Claude Code session", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "demo", text: "x", agent: "codex" });
  const { handoff } = await store.addHandoff({ tablet: "demo", from: "codex", to: "claude", task: "finish it" });
  assert.match((await store.getMap({ agent: "claude-code" })).wire, /finish it/);
  assert.doesNotMatch((await store.getMap({ agent: "cursor" })).wire, /finish it/);
  await assert.rejects(store.completeHandoff({ tablet: "demo", handoffId: handoff.id, agent: "cursor" }), /assigned to claude/);
  assert.equal((await store.completeHandoff({ tablet: "demo", handoffId: handoff.id, agent: "claude-code" }))?.handoffs[0].status, "done");
});

test("an old tablet with the exact title wins over another project's plain name", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "i-stanbul", title: "İstanbul", text: "old" });
  await store.saveEntry({ tablet: "istanbul", text: "unrelated" });
  assert.equal((await store.saveEntry({ tablet: "İstanbul", text: "more" })).tablet.id, "i-stanbul");
  await assert.rejects(store.saveEntry({ tablet: "İSTANBUL", text: "x" }), /i-stanbul.*istanbul/);
  assert.equal((await store.getTablet("istanbul"))?.rev, 1);
});

test("a tablet that changes hands before the lock is not written to", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "a-r", title: "Çağrı", text: "old" });
  const inner = store as unknown as { resolveSlug(...args: unknown[]): Promise<string> };
  const resolve = inner.resolveSlug.bind(store);
  inner.resolveSlug = async (...args) => {
    const slug = await resolve(...args);
    inner.resolveSlug = resolve;
    await store.deleteTablet("a-r");
    await store.saveEntry({ tablet: "a-r", title: "Ağrı", text: "other project" });
    return slug;
  };
  await assert.rejects(store.saveEntry({ tablet: "Çağrı", text: "mine" }), /try again/);
  assert.deepEqual((await store.getTablet("a-r"))?.entries.map(e => e.text), ["other project"]);
});

test("a tablet that cannot be read for a moment keeps its slot", async t => {
  const store = new CeraStore(await tempDir(t));
  await store.saveEntry({ tablet: "first", text: "x" });
  const original = fs.readFile;
  const failure = t.mock.method(fs, "readFile", async (...args: Parameters<typeof original>) => {
    if (String(args[0]).endsWith("first.md")) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    return original(...args);
  });
  await assert.rejects(store.saveEntry({ tablet: "second", text: "y" }), /busy/);
  failure.mock.restore();
  assert.equal((await store.saveEntry({ tablet: "second", text: "y" })).tablet.slot, 2);
});

test("a store opened before its home was encrypted cannot write plain text", async t => {
  const dir = await tempDir(t);
  const [plain, vault, key] = ["plain", "vault", "key"].map(name => path.join(dir, name));
  const early = new CeraStore(vault, undefined);
  const source = new CeraStore(plain, undefined);
  await source.saveEntry({ tablet: "demo", text: "x" });
  await source.backup(vault, false, key);
  await assert.rejects(early.saveEntry({ tablet: "late", text: "secret" }), /encrypted/i);
  assert.deepEqual(await fs.readdir(path.join(vault, "tablets")), ["demo.md"]);
  const file = path.join(vault, "tablets", "demo.md");
  await fs.writeFile(file, " " + await fs.readFile(file, "utf8"));
  await fs.unlink(path.join(vault, "cera-vault.json"));
  assert.throws(() => new CeraStore(vault, undefined), /Encrypted home without/);
});
