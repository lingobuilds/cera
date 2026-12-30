import { test, TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CeraStore } from "../core/store.js";
import { MAX_TABLET_ACTIVE_CHARS, measureEntriesChars } from "../core/format.js";
import { checkSyncTablet, mergeTablet, stateDigest, SyncTablet } from "../core/merge.js";
import { Handoff, Tablet, TabletEntry } from "../core/types.js";
import { localPeer, renderSyncReport, sshPeer, syncHomes, SyncPeer } from "../core/sync.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cera-sync-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function pair(t: TestContext) {
  const dir = await tempDir(t);
  const [pc, vds] = [new CeraStore(path.join(dir, "pc")), new CeraStore(path.join(dir, "vds"))];
  return { dir, pc, vds, sync: (opts = {}) => syncHomes(pc, localPeer(vds), opts) };
}
const states = async (s: CeraStore) => (await s.syncSnapshot()).map(x => x.tablet.id + " " + stateDigest(x)).sort();
const texts = async (s: CeraStore, id: string) => {
  const found = await s.getTabletWithArchive(id, Infinity);
  return found ? [...found.tablet.entries, ...found.archive].map(e => e.text).sort() : null;
};
const same = async (a: CeraStore, b: CeraStore) => assert.deepEqual(await states(a), await states(b));

test("a first sync joins both homes and a repeat changes nothing", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "ortak", text: "PC notu", agent: "claude" });
  await vds.saveEntry({ tablet: "ortak", text: "VDS notu\nikinci satır", agent: "codex", tags: ["x"] });
  await pc.saveEntry({ tablet: "Çağrı", text: ["bir", "iki", "üç"] });
  await vds.saveEntry({ tablet: "yalnız-vds", text: "uzak" });
  const dry = await sync({ dryRun: true });
  assert.equal(dry.here.created.length, 1);
  assert.equal((await vds.listTablets()).length, 2);
  await assert.rejects(fs.stat(path.join(pc.rootDir, "sync")), /ENOENT/);
  const report = await sync();
  assert.ok(report.backupHere && report.backupThere);
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "ortak"), ["PC notu", "VDS notu\nikinci satır"]);
  assert.deepEqual((await vds.getTablet("Çağrı"))!.entries.map(e => e.text), ["bir", "iki", "üç"]);
  const files = await fs.readFile(path.join(pc.tabletsDir, "ortak.md"), "utf8");
  const again = await sync();
  assert.deepEqual([again.here, again.there], [{ created: [], deleted: [], updated: [] }, { created: [], deleted: [], updated: [] }]);
  assert.equal(again.backupHere, null);
  assert.equal(await fs.readFile(path.join(pc.tabletsDir, "ortak.md"), "utf8"), files);
});

test("agents see notes that arrived by sync as new", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "p", text: "ilk", agent: "claude" });
  await sync();
  const seen = (await pc.getTablet("p"))!.rev;
  await vds.saveEntry({ tablet: "p", text: "uzaktan", agent: "codex" });
  await sync();
  const saved = await pc.saveEntry({ tablet: "p", text: "devam", agent: "claude", expectedRev: seen });
  assert.deepEqual(saved.concurrentUpdates.map(e => e.text), ["uzaktan"]);
});

test("resolved notes, task states and one-sided edits carry over", async t => {
  const { pc, vds, sync } = await pair(t);
  const old = await pc.saveEntry({ tablet: "p", text: "eski karar", kind: "decision", agent: "a" });
  const one = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "ortak iş" });
  const two = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "biten iş" });
  await sync();
  await pc.saveEntry({ tablet: "p", text: "yeni karar", kind: "decision", agent: "a", resolveIds: [old.entry.id] });
  await pc.setHandoffProgress({ tablet: "p", handoffId: one.handoff.id, agent: "a", stage: "working" });
  await new Promise(r => setTimeout(r, 5));
  await vds.saveEntry({ tablet: "p", text: "sonradan sıradan not", agent: "b" });
  await vds.setHandoffProgress({ tablet: "p", handoffId: one.handoff.id, agent: "b", stage: "working" });
  await vds.completeHandoff({ tablet: "p", handoffId: two.handoff.id, agent: "b" });
  const report = await sync();
  await same(pc, vds);
  const view = (await vds.getTablet("p"))!;
  assert.equal(view.summary, "yeni karar"); // The later write on the VDS did not touch the summary.
  assert.ok(!view.entries.some(e => e.text === "eski karar"));
  assert.equal(view.handoffs.find(h => h.id === one.handoff.id)?.progress?.owner, "a");
  assert.equal(view.handoffs.find(h => h.id === two.handoff.id)?.status, "done");
  assert.equal(report.conflicts.length, 1);
  assert.match(report.conflicts[0], /claimed on both/);
});

test("a finished task that was dropped from the list does not reopen", async t => {
  const { pc, vds, sync } = await pair(t);
  const first = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "ilk iş" });
  await sync();
  await pc.completeHandoff({ tablet: "p", handoffId: first.handoff.id });
  for (let i = 0; i < 11; i++) {
    const { handoff } = await pc.addHandoff({ tablet: "p", from: "a", to: "any", task: "iş " + i });
    await new Promise(r => setTimeout(r, 2));
    await pc.completeHandoff({ tablet: "p", handoffId: handoff.id });
  }
  await vds.saveEntry({ tablet: "p", text: "iki taraf da değişti" });
  await sync();
  await same(pc, vds);
  assert.ok(!(await pc.getTablet("p"))!.handoffs.some(h => h.id === first.handoff.id));
});

test("deletions follow only an unchanged tablet, and leave no text in the agreement", async t => {
  const { pc, vds, sync } = await pair(t);
  for (const id of ["sil", "degisen", "a", "b", "c"]) await pc.saveEntry({ tablet: id, text: "gizli-" + id });
  await sync();
  await pc.deleteTablet("sil");
  await pc.deleteTablet("degisen");
  await vds.saveEntry({ tablet: "degisen", text: "yeni bilgi" });
  const report = await sync();
  await same(pc, vds);
  assert.equal(await vds.getTablet("sil"), null);
  assert.deepEqual(await texts(pc, "degisen"), ["gizli-degisen", "yeni bilgi"]);
  assert.match(report.conflicts.join(), /degisen was deleted/);
  for (const s of [pc, vds]) for (const f of await fs.readdir(path.join(s.rootDir, "sync"))) {
    if (f.startsWith("base-")) assert.doesNotMatch(await fs.readFile(path.join(s.rootDir, "sync", f), "utf8"), /gizli/);
  }
});

test("a tablet created again under the same name does not get its old notes back", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "p", text: "eski" });
  await sync();
  await pc.deleteTablet("p");
  await new Promise(r => setTimeout(r, 5));
  await pc.saveEntry({ tablet: "p", text: "yeni" });
  await sync();
  await same(pc, vds);
  assert.deepEqual(await texts(vds, "p"), ["yeni"]);
});

test("an emptied home cannot wipe the other one without permission", async t => {
  const { pc, vds, sync } = await pair(t);
  for (const id of ["a", "b", "c"]) await pc.saveEntry({ tablet: id, text: id });
  await sync();
  for (const id of ["a", "b", "c"]) await vds.deleteTablet(id);
  await assert.rejects(sync(), /would delete 3 of 3 tablets on this device/);
  assert.equal((await pc.listTablets()).length, 3);
  await sync({ allowDeletes: true });
  assert.equal((await pc.listTablets()).length, 0);
});

test("an interrupted sync loses nothing and the next one completes it", async t => {
  const { pc, vds } = await pair(t);
  await pc.saveEntry({ tablet: "a", text: "a" });
  await syncHomes(pc, localPeer(vds));
  await vds.saveEntry({ tablet: "yeni", text: "vds" });
  await pc.saveEntry({ tablet: "a", text: "a2" });
  const real = localPeer(vds);
  const lostReply: SyncPeer = { export: real.export, apply: async r => { await real.apply(r); throw new Error("connection lost"); } };
  await assert.rejects(syncHomes(pc, lostReply), /connection lost/);
  // The VDS already recorded an agreement this device never confirmed. Its tablet must not look deleted here.
  await syncHomes(vds, localPeer(pc));
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "yeni"), ["vds"]);
  assert.deepEqual(await texts(vds, "a"), ["a", "a2"]);
});

test("notes saved while a sync runs survive on both sides", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "p", text: "temel" });
  await pc.saveEntry({ tablet: "sil", text: "x" });
  await pc.saveEntry({ tablet: "dolgu", text: "x" });
  await sync();
  await pc.saveEntry({ tablet: "p", text: "pc" });
  await pc.deleteTablet("sil");
  const real = localPeer(vds);
  await syncHomes(pc, { export: real.export, apply: async r => {
    await vds.saveEntry({ tablet: "p", text: "arada vds" });
    await vds.saveEntry({ tablet: "sil", text: "arada" });
    const done = await real.apply(r);
    await pc.saveEntry({ tablet: "p", text: "arada pc" });
    return done;
  } });
  await sync();
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "p"), ["arada pc", "arada vds", "pc", "temel"]);
  assert.deepEqual(await texts(pc, "sil"), ["arada", "x"]);
});

test("damaged, encrypted, copied and invalid homes are refused before any change", async t => {
  const { dir, pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "a", text: "a" });
  await vds.saveEntry({ tablet: "b", text: "saglam metin" });
  const file = path.join(vds.tabletsDir, "b.md");
  const good = await fs.readFile(file, "utf8");
  await fs.writeFile(file, good.replaceAll("saglam metin", "bozuk"));
  await assert.rejects(sync(), /integrity/);
  assert.equal((await pc.listTablets()).length, 1);
  await fs.writeFile(file, good);
  await sync();
  await fs.cp(pc.rootDir, path.join(dir, "kopya"), { recursive: true });
  await assert.rejects(syncHomes(pc, localPeer(new CeraStore(path.join(dir, "kopya")))), /same sync ID/);
  await pc.backup(path.join(dir, "enc"), false, path.join(dir, "key"));
  await assert.rejects(syncHomes(pc, localPeer(new CeraStore(path.join(dir, "enc"), path.join(dir, "key")))), /encrypted/);
  await vds.saveEntry({ tablet: "b", text: "only changed tablets are sent" });
  const real = localPeer(vds);
  for (const break_ of [(x: any) => { x.tablet.id = "../../kacak"; }, (x: any) => { x.tablet.entries[0].agent = "a|b"; },
    (x: any) => { x.tablet.entries[0].at = "dün"; }, (x: any) => { x.tablet.title = "a\n## Entries"; }]) {
    await assert.rejects(syncHomes(pc, { ...real, export: async (p, ids) => {
      const e = structuredClone(await real.export(p, ids));
      break_(e.tablets[0]);
      return e;
    } }), /invalid tablet/);
  }
  assert.throws(() => sshPeer("-oProxyCommand=x"), /Expected an SSH host/);
});

test("random writes on both homes always converge without losing a note", async t => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const { pc, vds } = await pair(t);
  const homes = [pc, vds];
  const saved = new Map<string, Set<string>>([["a", new Set()], ["b", new Set()], ["c", new Set()]]);
  for (let round = 0; round < 12; round++) {
    for (let i = 0; i < 8; i++) {
      const [s, id] = [homes[random(2)], ["a", "b", "c"][random(3)]];
      const view = await s.getTablet(id);
      const open = view?.handoffs.filter(h => h.status === "open") ?? [];
      const action = random(6);
      if (action < 3 || !view) {
        const text = `not ${round}.${i} ` + "z".repeat(random(400));
        const resolveIds = view?.entries.length && random(3) === 0 ? [view.entries[0].id] : undefined;
        await s.saveEntry({ tablet: id, text, kind: random(2) ? "decision" : "fact", agent: "x" + random(3), resolveIds });
        saved.get(id)!.add(text.trim());
      } else if (action === 3) await s.addHandoff({ tablet: id, from: "x", to: "any", task: "iş " + round + i });
      else if (action === 4 && open.length) await s.completeHandoff({ tablet: id, handoffId: open[0].id });
      else await s.updateTabletState(id, random(2) ? { title: "Başlık " + i } : { pinned: Boolean(random(2)) });
    }
    const first = random(2);
    await syncHomes(homes[first], localPeer(homes[1 - first]));
    await same(pc, vds);
    for (const [id, notes] of saved) assert.deepEqual(await texts(pc, id) ?? [], [...notes].sort());
  }
});

test("cera sync works through ssh, ignores login output and explains an old remote", { skip: process.platform === "win32" }, async t => {
  const { dir, pc, vds } = await pair(t);
  await pc.saveEntry({ tablet: "a", text: "pc's \"not\"" });
  await vds.saveEntry({ tablet: "b", text: "vds" });
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url));
  const bin = path.join(dir, "bin");
  await fs.mkdir(bin);
  // Stands in for ssh: prints a login banner and runs the remote command line in a shell with the other home.
  await fs.writeFile(path.join(bin, "ssh"), `#!/bin/sh\n[ "$1 $2 $3" = "-T -- vds" ] || exit 9\necho Welcome\nexport CERA_HOME='${vds.rootDir}'\nexec sh -c "$4"\n`, { mode: 0o755 });
  await fs.writeFile(path.join(bin, "cera dir"), `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`, { mode: 0o755 });
  await fs.writeFile(path.join(bin, "old"), `#!/bin/sh\necho "cera error: Unknown command 'sync-peer'. Run 'cera help'." >&2\nexit 1\n`, { mode: 0o755 });
  const env = { ...process.env, CERA_HOME: pc.rootDir, HOME: dir, PATH: bin + path.delimiter + process.env.PATH };
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, "sync", ...args], { env });
  const { stdout } = await run("vds", "--remote-cera", path.join(bin, "cera dir"));
  assert.match(stdout, /SYNCED[\s\S]*\+ b \(new\)[\s\S]*vds:[\s\S]*\+ a \(new\)/);
  await same(pc, vds);
  await assert.rejects(run("vds", "--remote-cera", path.join(bin, "old")), /too old for sync/);
  await assert.rejects(run("vds", "--remote-cera", path.join(bin, "yok")), /not found on vds/);
  await assert.rejects(run("vds", "--dryrun"), /Use cera sync/);
});

test("sync preserves batch note order when both devices change a tablet and stays commutative", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "batch", text: "seed" });
  await sync();

  // Save a 12-note batch on PC (all share the same timestamp with random IDs) while VDS also writes.
  const steps = Array.from({ length: 12 }, (_, i) => `step-${String(i).padStart(2, "0")}`);
  await pc.saveEntry({ tablet: "batch", text: steps, agent: "claude" });
  await vds.saveEntry({ tablet: "batch", text: "vds-side", agent: "codex" });
  await sync();
  await same(pc, vds);

  for (const home of [pc, vds]) {
    const snap = (await home.getTabletWithArchive("batch", Infinity))!;
    const ordered = [...snap.archive, ...snap.tablet.entries].map(e => e.text).filter(txt => txt.startsWith("step-"));
    assert.deepEqual(ordered, steps);
  }

  // Same-timestamp batches from both devices preserve each batch's internal order and merge commutatively.
  const now = "2026-12-30T00:00:00.000Z";
  const make = (entries: TabletEntry[]): SyncTablet => ({
    tablet: {
      id: "demo", title: "Demo", summary: "S", slot: null, pinned: false, sealed: false, rev: 1,
      tags: [], createdAt: now, updatedAt: now, lastTouchedAt: now, touchCount: 1,
      activeAgent: null, entries, handoffs: [],
    },
    archive: [],
  });
  const note = (id: string, text: string): TabletEntry => ({ id, kind: "fact", agent: "a", at: now, text });
  const left = make([note("ffffffffffff", "L1"), note("111111111111", "L2"), note("888888888888", "L3")]);
  const right = make([note("eeeeeeeeeeee", "R1"), note("222222222222", "R2")]);
  const cool = (tablet: Tablet): TabletEntry[] => {
    const overflow: TabletEntry[] = [];
    while (tablet.entries.length > 1 && measureEntriesChars(tablet.entries) + tablet.summary.length > MAX_TABLET_ACTIVE_CHARS) {
      overflow.push(...tablet.entries.splice(0, 1));
    }
    return overflow;
  };
  const ab = mergeTablet(structuredClone(left), structuredClone(right), null, cool).value!;
  const ba = mergeTablet(structuredClone(right), structuredClone(left), null, cool).value!;
  assert.equal(stateDigest(ab), stateDigest(ba));
  assert.deepEqual(ab.tablet.entries.map(e => e.id), ba.tablet.entries.map(e => e.id));
  const labels = ab.tablet.entries.map(e => e.text);
  assert.deepEqual(labels.filter(x => x.startsWith("L")), ["L1", "L2", "L3"]);
  assert.deepEqual(labels.filter(x => x.startsWith("R")), ["R1", "R2"]);
});

test("mergeTablet breaks same-timestamp overflow ties commutatively", () => {
  const now = "2026-12-30T00:00:00.000Z";
  const makeTablet = (entries: TabletEntry[]): SyncTablet => {
    const tablet: Tablet = {
      id: "demo",
      title: "Demo",
      summary: "Summary",
      slot: null,
      pinned: false,
      sealed: false,
      rev: 1,
      tags: [],
      createdAt: now,
      updatedAt: now,
      lastTouchedAt: now,
      touchCount: 1,
      activeAgent: null,
      entries,
      handoffs: [],
    };
    return { tablet, archive: [] };
  };
  const note = (id: string, label: string): TabletEntry => ({
    id,
    kind: "fact",
    agent: "codex",
    at: now,
    text: `${label} ${"x".repeat(200)}`,
  });
  // Together these 10 notes exceed MAX_TABLET_ACTIVE_CHARS and all share the same timestamp.
  const left = makeTablet([
    note("000000000001", "L1"),
    note("000000000003", "L2"),
    note("000000000005", "L3"),
    note("000000000007", "L4"),
    note("000000000009", "L5"),
  ]);
  const right = makeTablet([
    note("000000000002", "R1"),
    note("000000000004", "R2"),
    note("000000000006", "R3"),
    note("000000000008", "R4"),
    note("00000000000a", "R5"),
  ]);
  const cool = (tablet: Tablet): TabletEntry[] => {
    const overflow: TabletEntry[] = [];
    while (tablet.entries.length > 1 && measureEntriesChars(tablet.entries) + tablet.summary.length > MAX_TABLET_ACTIVE_CHARS) {
      overflow.push(...tablet.entries.splice(0, 1));
    }
    return overflow;
  };

  const ab = mergeTablet(structuredClone(left), structuredClone(right), null, cool);
  const ba = mergeTablet(structuredClone(right), structuredClone(left), null, cool);
  assert.ok(ab.value && ba.value);
  assert.ok(ab.value.archive.length > 0, "test setup must trigger overflow");
  assert.equal(stateDigest(ab.value), stateDigest(ba.value));
});

test("concurrent initial syncs on the same home agree on one sync ID", async t => {
  const dir = await tempDir(t);
  const pc = new CeraStore(path.join(dir, "pc"));
  const vdsA = new CeraStore(path.join(dir, "vds-a"));
  const vdsB = new CeraStore(path.join(dir, "vds-b"));
  await vdsA.saveEntry({ tablet: "a", text: "from a" });
  await vdsB.saveEntry({ tablet: "b", text: "from b" });

  // Align both syncs right after export so both enter homeId(pc, true) concurrently.
  let waiting = 2;
  let release = () => {};
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const aligned = (store: CeraStore) => {
    const peer = localPeer(store);
    return {
      ...peer,
      export: async (id: string | null) => {
        const res = await peer.export(id);
        if (--waiting === 0) release();
        await barrier;
        return res;
      },
    };
  };

  await Promise.all([
    syncHomes(pc, aligned(vdsA)),
    syncHomes(pc, aligned(vdsB)),
  ]);

  const pcId = (await fs.readFile(path.join(pc.rootDir, "sync", "id"), "utf8")).trim();
  const baseA = await fs.readdir(path.join(vdsA.rootDir, "sync"));
  const baseB = await fs.readdir(path.join(vdsB.rootDir, "sync"));
  assert.ok(baseA.includes(`base-${pcId}.json`), `vdsA base files (${baseA.join(", ")}) must match pc sync/id ${pcId}`);
  assert.ok(baseB.includes(`base-${pcId}.json`), `vdsB base files (${baseB.join(", ")}) must match pc sync/id ${pcId}`);
});

test("mergeTablet breaks same-millisecond completed handoff expiration ties commutatively", () => {
  const now = "2026-12-30T00:00:00.000Z";
  const makeHandoff = (id: string): Handoff => ({
    id, from: "claude", to: "codex", task: `task ${id}`, status: "done", createdAt: now, doneAt: now,
  });
  const makeTablet = (handoffs: Handoff[]): SyncTablet => ({
    tablet: {
      id: "ho", title: "ho", summary: "s", slot: null, pinned: false, sealed: false, rev: 1,
      tags: [], createdAt: now, updatedAt: now, lastTouchedAt: now, touchCount: 1, activeAgent: null,
      entries: [], handoffs,
    },
    archive: [],
  });
  const left = makeTablet(Array.from({ length: 8 }, (_, i) => makeHandoff(`a0000${i}`)));
  const right = makeTablet(Array.from({ length: 8 }, (_, i) => makeHandoff(`b0000${i}`)));
  const ab = mergeTablet(structuredClone(left), structuredClone(right), null, () => []);
  const ba = mergeTablet(structuredClone(right), structuredClone(left), null, () => []);
  assert.ok(ab.value && ba.value);
  assert.equal(ab.value.tablet.handoffs.length, 10);
  assert.equal(stateDigest(ab.value), stateDigest(ba.value));
});

test("sync validates deletion IDs before mutating tablets", async t => {
  const dir = await tempDir(t);
  const src = new CeraStore(path.join(dir, "src"));
  const dst = new CeraStore(path.join(dir, "dst"));
  await src.saveEntry({ tablet: "good", text: "hello", agent: "codex" });
  const [snap] = await src.syncSnapshot();

  // An invalid deletion ID later in the batch must fail before writing earlier tablets or backups.
  await assert.rejects(
    localPeer(dst).apply({
      version: 1,
      peer: "a".repeat(32),
      stamp: "b".repeat(32),
      changes: [
        { id: "good", value: snap, expected: null },
        { id: "../evil", value: null, expected: null },
      ],
      agreed: [],
    }),
    /Invalid/
  );
  assert.equal(await dst.getTablet("good"), null, "first tablet must not be partially applied");
  assert.deepEqual(await fs.readdir(path.join(dst.rootDir, "sync", "backups")).catch(() => []), []);
});

test("sync recovers from a corrupted base file", async t => {
  const dir = await tempDir(t);
  const src = new CeraStore(path.join(dir, "src"));
  const dst = new CeraStore(path.join(dir, "dst"));
  await src.saveEntry({ tablet: "good", text: "hello", agent: "codex" });
  // A corrupted sync/base-*.json (e.g. non-array handoffs) must fall back to a full merge instead of crashing.
  await syncHomes(src, localPeer(dst));
  const syncFiles = await fs.readdir(path.join(src.rootDir, "sync"));
  const baseFile = path.join(src.rootDir, "sync", syncFiles.find(f => f.startsWith("base-"))!);
  const parsed = JSON.parse(await fs.readFile(baseFile, "utf8"));
  parsed.tablets[0][1].handoffs = 123;
  await fs.writeFile(baseFile, JSON.stringify(parsed));

  await src.saveEntry({ tablet: "good", text: "from src", agent: "codex" });
  await dst.saveEntry({ tablet: "good", text: "from dst", agent: "claude" });
  await syncHomes(src, localPeer(dst));
  const merged = await dst.getTablet("good");
  assert.ok(merged?.entries.some(e => e.text === "from src"));
  assert.ok(merged?.entries.some(e => e.text === "from dst"));
});

test("sync refuses syncing a fresh home with itself before creating a self-referential base", async t => {
  const dir = await tempDir(t);
  const fresh1 = new CeraStore(path.join(dir, "fresh1"));
  await fresh1.saveEntry({ tablet: "demo", text: "only home", agent: "codex" });

  await assert.rejects(syncHomes(fresh1, localPeer(fresh1)), /same sync ID/i);
  const syncFiles1 = await fs.readdir(path.join(fresh1.rootDir, "sync")).catch(() => []);
  assert.ok(
    !syncFiles1.some(f => f.startsWith("base-")),
    `self-sync must not write a base file, found: ${syncFiles1.join(", ")}`
  );

  // Also test the legacy export-only peer path (no digests method).
  const fresh2 = new CeraStore(path.join(dir, "fresh2"));
  await fresh2.saveEntry({ tablet: "demo", text: "only home", agent: "codex" });
  const peer2 = localPeer(fresh2);
  const legacySelf: SyncPeer = { export: peer2.export, apply: peer2.apply };
  await assert.rejects(syncHomes(fresh2, legacySelf), /same sync ID/i);
  const syncFiles2 = await fs.readdir(path.join(fresh2.rootDir, "sync")).catch(() => []);
  assert.ok(
    !syncFiles2.some(f => f.startsWith("base-")),
    `legacy self-sync must not write a base file, found: ${syncFiles2.join(", ")}`
  );
});

test("checkSyncTablet rejects unpaired surrogates and invalid handoff timestamps before sync can brick a tablet", async t => {
  const dir = await tempDir(t);
  const src = new CeraStore(path.join(dir, "src"));
  const dst = new CeraStore(path.join(dir, "dst"));
  const first = await src.saveEntry({ tablet: "demo", text: "archived note", agent: "codex" });
  await src.saveEntry({ tablet: "demo", text: "active note", resolveIds: [first.entry.id], agent: "codex" });
  await src.addHandoff({ tablet: "demo", from: "claude", to: "codex", task: "ship" });
  const [snap] = await src.syncSnapshot();

  // Lone surrogate in active note text must be rejected before applySync writes UTF-8 U+FFFD and breaks noteDigest.
  const badActive = structuredClone(snap);
  badActive.tablet.entries[0].text = "broken \ud83e";
  assert.throws(() => checkSyncTablet(badActive), /invalid tablet/i);
  await assert.rejects(
    localPeer(dst).apply({
      version: 1, peer: "a".repeat(32), stamp: "b".repeat(32),
      changes: [{ id: "demo", value: badActive, expected: null }], agreed: [],
    }),
    /invalid tablet/i
  );
  assert.equal(await dst.getTablet("demo"), null);

  // Lone surrogate in archive text, title, summary, or handoff task must also be rejected.
  const badArchive = structuredClone(snap);
  badArchive.archive[0].text = "bad archive \ud83e";
  assert.throws(() => checkSyncTablet(badArchive), /invalid tablet/i);

  const badTitle = structuredClone(snap);
  badTitle.tablet.title = "Title \ud83e";
  assert.throws(() => checkSyncTablet(badTitle), /invalid tablet/i);

  const badHandoffDate = structuredClone(snap);
  badHandoffDate.tablet.handoffs[0].createdAt = "not-a-date";
  assert.throws(() => checkSyncTablet(badHandoffDate), /invalid tablet/i);
});

test("checkSyncTablet rejects conflicting duplicate note IDs within a peer payload", async t => {
  const dir = await tempDir(t);
  const src = new CeraStore(path.join(dir, "src"));
  await src.saveEntry({ tablet: "dup", text: "original text", agent: "codex" });
  const [snap] = await src.syncSnapshot();

  // Same ID in active entries and archive with differing text must be rejected.
  const crossDup = structuredClone(snap);
  crossDup.archive = [{ ...crossDup.tablet.entries[0], text: "mutated text" }];
  assert.throws(() => checkSyncTablet(crossDup), /invalid tablet/i);

  // Duplicate ID inside archive with differing text must also be rejected.
  const archiveDup = structuredClone(snap);
  const note = archiveDup.tablet.entries[0];
  archiveDup.tablet.entries = [];
  archiveDup.archive = [
    { ...note, text: "first copy" },
    { ...note, text: "second copy" },
  ];
  assert.throws(() => checkSyncTablet(archiveDup), /invalid tablet/i);
});

test("export-only fallback sync rejects duplicate tablet IDs before mutating either home", async t => {
  const dir = await tempDir(t);
  const storeA = new CeraStore(path.join(dir, "a"));
  const storeB = new CeraStore(path.join(dir, "b"));
  await storeA.saveEntry({ tablet: "demo", text: "from A", agent: "codex" });
  await storeB.saveEntry({ tablet: "demo", text: "from B", agent: "claude" });

  const realPeer = localPeer(storeB);
  const legacyDupPeer: SyncPeer = {
    async export(peer) {
      const res = await realPeer.export(peer);
      return { ...res, tablets: [...res.tablets, res.tablets[0]] };
    },
    apply: req => realPeer.apply(req),
  };

  await assert.rejects(syncHomes(storeA, legacyDupPeer), /duplicate tablet|inconsistent sync snapshot/i);
  assert.equal((await storeA.getTablet("demo"))?.entries.length, 1);
  assert.equal((await storeB.getTablet("demo"))?.entries.length, 1);
});

test("one-sided selective sync reports accurate new note counts", async t => {
  const dir = await tempDir(t);
  const pc = new CeraStore(path.join(dir, "pc"));
  const vds = new CeraStore(path.join(dir, "vds"));
  await pc.saveEntry({ tablet: "proj", text: "seed", agent: "codex" });
  await syncHomes(pc, localPeer(vds));

  await vds.saveEntry({ tablet: "proj", text: ["n1", "n2", "n3"], agent: "claude" });
  const repRemote = await syncHomes(pc, localPeer(vds));
  assert.deepEqual(repRemote.here.updated, [{ id: "proj", notes: 3 }]);
  assert.match(renderSyncReport(repRemote, "vds"), /~ proj \(3 new notes\)/);

  await pc.saveEntry({ tablet: "proj", text: ["n4", "n5"], agent: "codex" });
  const repLocal = await syncHomes(pc, localPeer(vds));
  assert.deepEqual(repLocal.there.updated, [{ id: "proj", notes: 2 }]);
  assert.match(renderSyncReport(repLocal, "vds"), /~ proj \(2 new notes\)/);
});

test("selective sync aborts before mutating either home when remote home ID changes between digests() and apply()", async t => {
  const dir = await tempDir(t);
  const pc = new CeraStore(path.join(dir, "pc"));
  const vds = new CeraStore(path.join(dir, "vds"));
  const impostor = new CeraStore(path.join(dir, "impostor"));

  await pc.saveEntry({ tablet: "shared", text: "seed", agent: "codex" });
  await syncHomes(pc, localPeer(vds));

  // Impostor is a different home that happens to hold a tablet with the same name & state.
  await impostor.saveEntry({ tablet: "shared", text: "seed", agent: "codex" });
  await syncHomes(impostor, localPeer(new CeraStore(path.join(dir, "other"))));

  // PC deletes 'shared' locally, so selective sync goes straight from digests() to apply() (del-there) without export().
  await pc.deleteTablet("shared");

  const vdsPeer = localPeer(vds);
  const impPeer = localPeer(impostor);
  const swappedPeer: SyncPeer = {
    digests: p => vdsPeer.digests!(p),
    export: (p, ids) => vdsPeer.export(p, ids),
    apply: req => impPeer.apply(req),
  };

  await assert.rejects(syncHomes(pc, swappedPeer), /changed during the sync/);
  assert.ok(await impostor.getTablet("shared"), "impostor home must not be mutated or deleted when remote home ID changed");
});

test("selective sync skips no-op updates when a changed tablet reverts to base before export", async t => {
  const dir = await tempDir(t);
  const pc = new CeraStore(path.join(dir, "pc"));
  const vds = new CeraStore(path.join(dir, "vds"));
  await pc.saveEntry({ tablet: "flip", text: "seed", agent: "codex" });
  await syncHomes(pc, localPeer(vds));

  // Pin on VDS so digests() sees a remote-only change, then unpin before export() runs.
  await vds.updateTabletState("flip", { pinned: true });
  const inner = localPeer(vds);
  const revertingRemote: SyncPeer = {
    digests: p => inner.digests!(p),
    export: async (p, ids) => {
      await vds.updateTabletState("flip", { pinned: false });
      return inner.export(p, ids);
    },
    apply: req => inner.apply(req),
  };

  const rep = await syncHomes(pc, revertingRemote);
  assert.deepEqual(rep.here, { created: [], deleted: [], updated: [] }, "reverted tablet must not report a spurious update");
  assert.equal(rep.backupHere, null, "no-op revert must not trigger a local backup");
});

test("an unchanged sync exchanges digests only, and an older peer still gets everything", async t => {
  const { pc, vds } = await pair(t);
  for (const id of ["a", "b", "c"]) await pc.saveEntry({ tablet: id, text: "note " + id });
  await syncHomes(pc, localPeer(vds));
  const inner = localPeer(vds);
  const asked: (string[] | undefined)[] = [];
  let applied = 0;
  const watched: SyncPeer = {
    digests: p => inner.digests!(p),
    export: (p, ids) => { asked.push(ids); return inner.export(p, ids); },
    apply: r => { applied++; return inner.apply(r); },
  };
  await syncHomes(pc, watched);
  assert.deepEqual([asked, applied], [[], 0]);
  await vds.saveEntry({ tablet: "b", text: "more" });
  await syncHomes(pc, watched);
  assert.deepEqual([asked, applied], [[["b"]], 1]);
  await same(pc, vds);

  await vds.saveEntry({ tablet: "c", text: "from an older version" });
  await syncHomes(pc, { export: p => inner.export(p), apply: r => inner.apply(r) });
  await same(pc, vds);
  assert.deepEqual(await texts(pc, "c"), ["from an older version", "note c"]);
});

test("a tablet that vanishes while a sync runs stops it, and the next one deletes the copy", async t => {
  const { pc, vds, sync } = await pair(t);
  await pc.saveEntry({ tablet: "ghost", text: "original" });
  await sync();
  await vds.saveEntry({ tablet: "ghost", text: "remote edit" });
  const inner = localPeer(vds);
  await assert.rejects(syncHomes(pc, { ...inner, export: async (p, ids) => {
    await vds.deleteTablet("ghost");
    return inner.export(p, ids);
  } }), /changed during the sync/);
  assert.ok(await pc.getTablet("ghost"));
  await sync();
  assert.equal(await pc.getTablet("ghost"), null);
});

test("digests notice every change, also with a damaged cache", async t => {
  const { pc } = await pair(t);
  const fresh = async () => (await pc.syncSnapshot()).map(x => [x.tablet.id, stateDigest(x)]).sort();
  const listed = async () => [...await pc.syncDigests()].map(([id, b]) => [id, b.state]).sort();
  for (let i = 0; i < 12; i++) {
    await pc.saveEntry({ tablet: "t" + i % 3, text: `${i} ` + "long text ".repeat(30) });
    assert.deepEqual(await listed(), await fresh());
  }
  await pc.updateTabletState("t1", { pinned: true });
  assert.deepEqual(await listed(), await fresh());
  await pc.deleteTablet("t0");
  await fs.writeFile(path.join(pc.rootDir, ".search", "sync.v1.json"), "damaged");
  assert.deepEqual(await listed(), await fresh());
});
