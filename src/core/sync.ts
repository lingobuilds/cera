import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { slugify } from "./format.js";
import { baseOf, checkSyncTablet, isSyncBase, stateDigest, SyncBase, SyncTablet } from "./merge.js";
import { withFileLock, writeFileAtomic } from "./lock.js";
import { CeraStore } from "./store.js";

const VERSION = 1;
const PREFIX = "CERA-SYNC ";
const KEPT_BACKUPS = 3;
const ID_RE = /^[a-f0-9]{32}$/;

type Bases = [id: string, base: SyncBase][];

interface BaseFile {
  version: number;
  stamp: string;
  tablets: Bases;
}

export interface SyncDigests {
  version: number;
  home: string | null;
  stamp: string | null;
  tablets: [id: string, state: string][];
}

export interface SyncExport {
  version: number;
  home: string | null;
  /** Names the last agreement with the asking home. Both sides must hold the same one to use it. */
  stamp: string | null;
  tablets: SyncTablet[];
}

export interface SyncChange {
  id: string;
  value: SyncTablet | null;
  /** What this side held when the plan was made. Anything newer is merged, not overwritten. */
  expected: SyncBase | null;
}

export interface SyncImport {
  version: number;
  peer: string;
  stamp: string;
  /** The home the plan was made for. Older versions do not send it. */
  expectedHome?: string;
  changes: SyncChange[];
  agreed: Bases;
}

export interface SyncApplied {
  version: number;
  home: string;
  backup: string | null;
  conflicts: string[];
}

export interface SyncPeer {
  /** Null when the other device runs a version without it. Everything is then exported. */
  digests?(peer: string | null): Promise<SyncDigests | null>;
  export(peer: string | null, ids?: string[]): Promise<SyncExport>;
  apply(request: SyncImport): Promise<SyncApplied>;
}

export interface SideReport {
  created: string[];
  deleted: string[];
  updated: { id: string; notes: number }[];
}

export interface SyncReport {
  dryRun: boolean;
  here: SideReport;
  there: SideReport;
  conflicts: string[];
  backupHere: string | null;
  backupThere: string | null;
}

const syncDir = (store: CeraStore) => path.join(store.rootDir, "sync");
const syncLock = (store: CeraStore) => path.join(store.locksDir, "sync.lock");
const SAME_HOME = "Both sides have the same sync ID. This is the same home, or a copy of it: delete the sync folder in the copy.";
const CHANGED_HOME = "The other device changed during the sync. Please try again.";
const basePath = (store: CeraStore, peer: string) => path.join(syncDir(store), `base-${peer}.json`);

async function readOptional(file: string): Promise<string | null> {
  return fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

// Creating an ID needs the sync lock, or two first syncs can each write their own.
async function homeId(store: CeraStore, create: true): Promise<string>;
async function homeId(store: CeraStore, create: boolean): Promise<string | null>;
async function homeId(store: CeraStore, create: boolean): Promise<string | null> {
  const file = path.join(syncDir(store), "id");
  const id = (await readOptional(file))?.trim();
  if (id !== undefined) {
    if (!ID_RE.test(id)) throw new Error(`Invalid sync ID in ${file}.`);
    return id;
  }
  if (!create) return null;
  const fresh = crypto.randomBytes(16).toString("hex");
  await writeFileAtomic(file, fresh + "\n");
  return fresh;
}

function validTabletId(id: unknown): id is string {
  try { return typeof id === "string" && slugify(id) === id; } catch { return false; }
}

function validBases(value: unknown): value is Bases {
  return Array.isArray(value) && value.every(pair =>
    Array.isArray(pair) && pair.length === 2 && validTabletId(pair[0]) && isSyncBase(pair[1]));
}

async function readBase(store: CeraStore, peer: string | null): Promise<BaseFile | null> {
  if (!peer) return null;
  if (!ID_RE.test(peer)) throw new Error("Invalid sync ID from the other device.");
  const raw = await readOptional(basePath(store, peer));
  if (raw === null) return null;
  try {
    const base = JSON.parse(raw) as BaseFile;
    if (base.version === VERSION && typeof base.stamp === "string" && validBases(base.tablets)) return base;
  } catch { /* Without a usable base the merge keeps everything. */ }
  return null;
}

async function backUp(store: CeraStore): Promise<string> {
  const parent = path.join(syncDir(store), "backups");
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(2).toString("hex")}`;
  const target = path.join(parent, name);
  await store.backup(target);
  const own = (await fs.readdir(parent)).filter(n => /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9]{4}$/.test(n)).sort();
  for (const old of own.slice(0, -KEPT_BACKUPS)) await fs.rm(path.join(parent, old), { recursive: true, force: true });
  return target;
}

function assertPlain(store: CeraStore): void {
  if (store.encrypted) throw new Error("Sync does not support encrypted homes yet.");
}

/** Direct access to a home on this machine. The remote side of an SSH sync runs this too. */
export function localPeer(store: CeraStore): SyncPeer {
  return {
    async digests(peer) {
      assertPlain(store);
      const base = await readBase(store, peer);
      const tablets = [...await store.syncDigests()].map(([id, b]): [string, string] => [id, b.state]);
      return { version: VERSION, home: await homeId(store, false), stamp: base?.stamp ?? null, tablets };
    },
    async export(peer, ids) {
      assertPlain(store);
      const base = await readBase(store, peer);
      return { version: VERSION, home: await homeId(store, false), stamp: base?.stamp ?? null, tablets: await store.syncSnapshot(ids) };
    },
    async apply(request) {
      assertPlain(store);
      if (request?.version !== VERSION) throw new Error("The other device uses another sync version. Update Cera on both.");
      if (!ID_RE.test(request.peer) || typeof request.stamp !== "string" || !Array.isArray(request.changes) || !validBases(request.agreed)) {
        throw new Error("Invalid sync request.");
      }
      for (const change of request.changes) {
        if (!validTabletId(change?.id) || (change.expected !== null && !isSyncBase(change.expected))) throw new Error("Invalid sync request.");
        if (change.value !== null) checkSyncTablet(change.value);
        if (change.value && change.value.tablet.id !== change.id) throw new Error("Invalid sync request.");
      }
      return withFileLock(syncLock(store), async () => {
        const current = await homeId(store, false);
        if (current === request.peer) throw new Error(SAME_HOME);
        if (request.expectedHome !== undefined && request.expectedHome !== current) throw new Error(CHANGED_HOME);
        const home = current ?? await homeId(store, true);
        const backup = request.changes.length ? await backUp(store) : null;
        const conflicts: string[] = [];
        for (const change of request.changes) {
          conflicts.push(...await store.applySync(change.id, change.value, change.expected));
        }
        // Written last. An interrupted sync leaves two different stamps, and the next one then deletes nothing.
        const base: BaseFile = { version: VERSION, stamp: request.stamp, tablets: request.agreed };
        await writeFileAtomic(basePath(store, request.peer), JSON.stringify(base));
        return { version: VERSION, home, backup, conflicts };
      });
    },
  };
}

function describe(changes: SyncChange[], before: Map<string, SyncTablet>): SideReport {
  const report: SideReport = { created: [], deleted: [], updated: [] };
  for (const { id, value } of changes) {
    const old = before.get(id);
    if (!value) report.deleted.push(id);
    else if (!old) report.created.push(id);
    else {
      const known = new Set([...old.tablet.entries, ...old.archive].map(e => e.id));
      const notes = [...value.tablet.entries, ...value.archive].filter(e => !known.has(e.id)).length;
      report.updated.push({ id, notes });
    }
  }
  return report;
}

function checkDigests(value: SyncDigests): Map<string, string> {
  if (value.version !== VERSION || !Array.isArray(value.tablets)) {
    throw new Error("The other device uses another sync version. Update Cera on both.");
  }
  const states = new Map(value.tablets);
  if (states.size !== value.tablets.length || [...states].some(([id, state]) => !validTabletId(id) || typeof state !== "string")) {
    throw new Error("The other device sent an invalid tablet list.");
  }
  return states;
}

export async function syncHomes(
  store: CeraStore, peer: SyncPeer, opts: { dryRun?: boolean; allowDeletes?: boolean } = {}
): Promise<SyncReport> {
  assertPlain(store);
  const own = await homeId(store, false);
  // Tablets with the same state on both sides are neither read nor sent.
  const listed = await peer.digests?.(own) ?? null;
  const theirs = listed && checkDigests(listed);
  const ours = listed && await store.syncDigests();
  const agreed: Bases = [];
  let wantHere: string[] | undefined;
  let wantThere: string[] | undefined;
  if (theirs && ours) {
    for (const [id, base] of ours) if (theirs.get(id) === base.state) agreed.push([id, base]);
    const same = new Set(agreed.map(([id]) => id));
    wantHere = [...ours.keys()].filter(id => !same.has(id));
    wantThere = [...theirs.keys()].filter(id => !same.has(id));
  }
  const remote: SyncExport = listed && !wantThere?.length ? { ...listed, tablets: [] } : await peer.export(own, wantThere);
  if (remote?.version !== VERSION || !Array.isArray(remote.tablets)) {
    throw new Error("The other device uses another sync version. Update Cera on both.");
  }
  if (own && own === remote.home) {
    throw new Error(SAME_HOME);
  }
  if (listed && (remote.home !== listed.home || remote.stamp !== listed.stamp)) throw new Error(CHANGED_HOME);
  remote.tablets.forEach(checkSyncTablet);

  const known = await readBase(store, remote.home);
  const base = new Map(known && known.stamp === remote.stamp ? known.tablets : []);
  const here = new Map((wantHere?.length === 0 ? [] : await store.syncSnapshot(wantHere)).map(t => [t.tablet.id, t]));
  const there = new Map(remote.tablets.map(t => [t.tablet.id, t]));
  if (there.size !== remote.tablets.length) throw new Error("The other device sent a duplicate tablet.");
  // A tablet that vanished in between would look deleted, and an extra one was never compared.
  for (const [side, wanted] of [[here, wantHere], [there, wantThere]] as const) {
    if (wanted && (side.size !== wanted.length || wanted.some(id => !side.has(id)))) throw new Error(CHANGED_HOME);
  }

  const conflicts: string[] = [];
  const forHere: SyncChange[] = [];
  const forThere: SyncChange[] = [];
  for (const id of [...new Set([...here.keys(), ...there.keys()])].sort()) {
    const merged = store.mergeForSync(here.get(id) ?? null, there.get(id) ?? null, base.get(id) ?? null);
    conflicts.push(...merged.conflicts);
    const target = merged.value && stateDigest(merged.value);
    if (merged.value) agreed.push([id, baseOf(merged.value)]);
    for (const [side, changes] of [[here, forHere], [there, forThere]] as const) {
      const old = side.get(id);
      if ((old ? stateDigest(old) : null) !== target) changes.push({ id, value: merged.value, expected: old ? baseOf(old) : null });
    }
  }

  agreed.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);

  for (const [changes, total, name] of [
    [forHere, ours?.size ?? here.size, "this device"], [forThere, theirs?.size ?? there.size, "the other device"],
  ] as const) {
    const deletes = changes.filter(c => !c.value).length;
    if (!opts.dryRun && !opts.allowDeletes && deletes > 1 && deletes * 2 > total) {
      throw new Error(`This would delete ${deletes} of ${total} tablets on ${name}. Nothing was changed. Check with --dry-run, then use --allow-deletes if that is right.`);
    }
  }

  const report: SyncReport = {
    dryRun: Boolean(opts.dryRun), here: describe(forHere, here), there: describe(forThere, there),
    conflicts, backupHere: null, backupThere: null,
  };
  if (opts.dryRun) return report;
  if (!forHere.length && !forThere.length && known && known.stamp === remote.stamp &&
      JSON.stringify(known.tablets) === JSON.stringify(agreed)) return report;

  // The other side goes first: if it is out of reach, this home is still untouched.
  const stamp = crypto.randomBytes(16).toString("hex");
  const request = { version: VERSION, stamp, agreed };
  const self = await withFileLock(syncLock(store), () => homeId(store, true));
  const applied = await peer.apply({
    ...request, peer: self, changes: forThere, ...(remote.home ? { expectedHome: remote.home } : {}),
  });
  if (applied?.version !== VERSION || !ID_RE.test(applied.home)) throw new Error("Unexpected reply from the other device.");
  if (applied.home === self) throw new Error(SAME_HOME);
  if (remote.home && applied.home !== remote.home) throw new Error(CHANGED_HOME);
  const local = await localPeer(store).apply({ ...request, peer: applied.home, changes: forHere });
  report.backupThere = applied.backup;
  report.backupHere = local.backup;
  report.conflicts.push(...applied.conflicts, ...local.conflicts);
  return report;
}

export function renderSyncReport(report: SyncReport, name: string): string {
  const side = (label: string, s: SideReport, backup: string | null) => {
    const lines = [
      ...s.created.map(id => `  + ${id} (new)`),
      ...s.updated.map(u => `  ~ ${u.id}${u.notes ? ` (${u.notes} new ${u.notes === 1 ? "note" : "notes"})` : ""}`),
      ...s.deleted.map(id => `  - ${id} (deleted)`),
    ];
    return [`${label}: ${lines.length ? "" : "up to date"}`.trimEnd(), ...lines, ...(backup ? [`  backup: ${backup}`] : [])];
  };
  return [
    report.dryRun ? "DRY RUN, nothing was changed." : "SYNCED",
    ...side("this device", report.here, report.backupHere),
    ...side(name, report.there, report.backupThere),
    ...(report.conflicts.length ? ["CHECK THESE:", ...report.conflicts.map(c => `  ! ${c}`)] : []),
  ].join("\n");
}

async function readInput(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/** Serves one request of `cera sync` from another machine over stdin and stdout. */
export async function runSyncPeer(store: CeraStore, action: string, peer?: string): Promise<void> {
  let reply: SyncDigests | SyncExport | SyncApplied;
  if (action === "digests") reply = (await localPeer(store).digests!(peer ?? null))!;
  else if (action === "export") {
    const input = await readInput(); // Older versions send nothing and get everything.
    const ids: unknown = input ? JSON.parse(input) : undefined;
    if (ids !== undefined && !(Array.isArray(ids) && ids.every(validTabletId))) throw new Error("Invalid sync request.");
    reply = await localPeer(store).export(peer ?? null, ids);
  }
  else if (action === "apply") {
    reply = await localPeer(store).apply(JSON.parse(await readInput()));
  } else throw new Error("cera sync-peer is started by cera sync.");
  await new Promise<void>((resolve, reject) =>
    process.stdout.write(`\n${PREFIX}${JSON.stringify(reply)}\n`, error => error ? reject(error) : resolve()));
}

const quote = (value: string) => /^[A-Za-z0-9_./~-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;

export function sshPeer(host: string, opts: { command?: string } = {}): SyncPeer {
  // A leading dash would be read as an SSH option.
  if (!host || host.startsWith("-") || /[\s\0]/.test(host)) throw new Error("Expected an SSH host such as vds or user@example.com.");
  const cera = quote(opts.command ?? "cera");

  const call = async <T>(action: string, input?: string): Promise<T> => {
    const child = spawn("ssh", ["-T", "--", host, `${cera} sync-peer ${action}`], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let errors = "";
    child.stdout.on("data", chunk => out.push(chunk));
    child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-2000); });
    // A peer that exits early closes the pipe. Its exit code tells more than EPIPE.
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", error => reject(new Error(`Could not start ssh: ${error.message}`)));
      child.on("close", resolve);
    });
    const detail = errors.trim();
    if (code !== 0) {
      if (/Unknown command 'sync-peer'/.test(detail)) throw new Error(`Cera on ${host} is too old for sync. Update it there first.`);
      if (code === 127) throw new Error(`Cera was not found on ${host}. Install it there, or pass its full path with --remote-cera.`);
      throw new Error(`Sync with ${host} failed${code === 255 ? " (SSH connection)" : ""}: ${detail || `exit code ${code}`}`);
    }
    // Login scripts can print their own lines first.
    const line = Buffer.concat(out).toString("utf8").split("\n").filter(l => l.startsWith(PREFIX)).at(-1);
    if (!line) throw new Error(`Cera on ${host} sent no sync reply.`);
    return JSON.parse(line.slice(PREFIX.length)) as T;
  };
  return {
    async digests(peer) {
      try {
        return await call<SyncDigests>(peer ? `digests ${peer}` : "digests");
      } catch (error) {
        if (/cera sync-peer is started by cera sync/.test((error as Error).message)) return null; // An older version.
        throw error;
      }
    },
    export: (peer, ids) => call<SyncExport>(peer ? `export ${peer}` : "export", ids && JSON.stringify(ids)),
    apply: request => call<SyncApplied>("apply", JSON.stringify(request)),
  };
}
