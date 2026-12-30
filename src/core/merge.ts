import { contentDigest, parseTabletMarkdown, serializeTabletMarkdown, slugify } from "./format.js";
import type { Handoff, Tablet, TabletEntry } from "./types.js";

/** One tablet with its whole archive, as two homes exchange it. Slots and revisions stay local. */
export interface SyncTablet {
  tablet: Tablet;
  archive: TabletEntry[];
}

/**
 * The state both homes last agreed on. It holds digests and IDs only, so text of a deleted tablet
 * does not survive here. Comparing with it separates "deleted there" from "never arrived there".
 */
export interface SyncBase {
  state: string;
  createdAt: string;
  title: string;
  summary: string;
  pinned: boolean;
  sealed: boolean;
  handoffs: [id: string, progress: string][];
}

export interface MergeResult {
  value: SyncTablet | null;
  conflicts: string[];
}

const MAX_DONE = 10;
const digest = (value: string) => contentDigest(value).slice(0, 32);
const progressKey = (h: Handoff) => h.progress ? `${h.progress.owner}|${h.progress.stage}|${h.progress.at}` : "";
const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

/** Equal for two homes that hold the same memory. Heat, slots and revisions differ per device. */
export function stateDigest({ tablet: t, archive }: SyncTablet): string {
  const archived = new Set(archive.map(e => e.id));
  return digest(JSON.stringify([
    t.title, t.summary, t.pinned, t.sealed, [...t.tags].sort(), t.createdAt,
    t.entries.map(e => e.id).filter(id => !archived.has(id)).sort(), [...archived].sort(),
    t.handoffs.map(h => [h.id, h.status, h.status === "open" ? progressKey(h) : ""].join("|")).sort(),
  ]));
}

export function baseOf(value: SyncTablet): SyncBase {
  const t = value.tablet;
  return {
    state: stateDigest(value), createdAt: t.createdAt, title: digest(t.title), summary: digest(t.summary),
    pinned: t.pinned, sealed: t.sealed, handoffs: t.handoffs.map(h => [h.id, progressKey(h)]),
  };
}

const noteKey = (e: TabletEntry) => JSON.stringify([e.id, e.kind, e.text, e.agent, e.at]);

/** Rejects anything from a peer that this home could not store and read back unchanged. */
export function checkSyncTablet(value: SyncTablet): void {
  const id = value?.tablet?.id;
  const invalid = () => new Error(`The other device sent an invalid tablet${typeof id === "string" ? ` (${JSON.stringify(id.slice(0, 48))})` : ""}.`);
  if (typeof id !== "string" || !Array.isArray(value.archive) || !Array.isArray(value.tablet.entries)) throw invalid();
  let same = false;
  try {
    const all = { ...value.tablet, entries: [...value.tablet.entries, ...value.archive] };
    const read = parseTabletMarkdown(serializeTabletMarkdown(all), id);
    const view = (t: Tablet) => JSON.stringify([t.id, t.title, t.summary, t.pinned, t.sealed, t.tags,
      t.createdAt, t.updatedAt, t.lastTouchedAt, t.touchCount, t.entries.map(noteKey),
      t.handoffs.map(h => [h.id, h.from, h.to, h.task, h.status, h.createdAt, h.doneAt ?? null, progressKey(h)])]);
    const dates = [all.createdAt, all.updatedAt, all.lastTouchedAt, ...all.entries.map(e => e.at)];
    same = slugify(id) === id && view(read) === view(all) && dates.every(d => Number.isFinite(Date.parse(d)));
  } catch { /* Reported below without echoing peer content. */ }
  if (!same) throw invalid();
}

function mergeHandoffs(a: SyncTablet, b: SyncTablet, base: SyncBase | null, conflicts: string[]): Handoff[] {
  const known = new Map(base?.handoffs);
  const left = new Map(a.tablet.handoffs.map(h => [h.id, h]));
  const right = new Map(b.tablet.handoffs.map(h => [h.id, h]));
  const merged: Handoff[] = [];
  for (const id of new Set([...left.keys(), ...right.keys()])) {
    const x = left.get(id), y = right.get(id);
    if (!x || !y) {
      // Tasks only leave a tablet after completion, so a known one that is gone was finished there.
      if (!known.has(id)) merged.push((x ?? y)!);
      continue;
    }
    if (x.status === "done" || y.status === "done") {
      const done = [x, y].filter(h => h.status === "done").sort((p, q) => byText(p.doneAt ?? "", q.doneAt ?? ""));
      merged.push(done[0]);
      continue;
    }
    const [p, q] = [progressKey(x), progressKey(y)];
    if (p === q || known.get(id) === q) merged.push(x);
    else if (known.get(id) === p) merged.push(y);
    else if (!x.progress || !y.progress) merged.push(x.progress ? x : y);
    else {
      const sorted = [x, y].sort((m, n) => byText(m.progress!.at, n.progress!.at) || byText(progressKey(m), progressKey(n)));
      if (x.progress.owner === y.progress.owner) merged.push(sorted[1]);
      else {
        merged.push(sorted[0]);
        conflicts.push(`${a.tablet.id}#${id} was claimed on both devices. ${sorted[0].progress!.owner} claimed it first and keeps it, not ${sorted[1].progress!.owner}.`);
      }
    }
  }
  const done = merged.filter(h => h.status === "done").sort((p, q) => byText(q.doneAt ?? "", p.doneAt ?? ""));
  const expired = new Set(done.slice(MAX_DONE));
  return merged.filter(h => !expired.has(h)).sort((p, q) => byText(p.createdAt, q.createdAt) || byText(p.id, q.id));
}

/**
 * Three-way merge of one tablet. Without a base nothing is ever treated as deleted.
 * `cool` moves notes over the active budget out of the tablet and returns them.
 */
export function mergeTablet(
  a: SyncTablet | null, b: SyncTablet | null, base: SyncBase | null, cool: (tablet: Tablet) => TabletEntry[]
): MergeResult {
  const conflicts: string[] = [];
  if (!a || !b) {
    const left = a ?? b;
    if (!left || !base) return { value: left, conflicts };
    if (stateDigest(left) === base.state) return { value: null, conflicts };
    conflicts.push(`${left.tablet.id} was deleted on one device and changed on the other. The changed copy was kept.`);
    return { value: left, conflicts };
  }
  const [stateA, stateB] = [stateDigest(a), stateDigest(b)];
  if (stateA === stateB || stateB === base?.state) return { value: a, conflicts };
  if (stateA === base?.state) return { value: b, conflicts };

  const [s, t] = [a.tablet, b.tablet];
  // One of them was deleted and created again, so the old agreement says nothing about it.
  if (base && (s.createdAt !== base.createdAt || t.createdAt !== base.createdAt)) base = null;

  const notes = new Map<string, TabletEntry>();
  for (const e of [...s.entries, ...a.archive, ...t.entries, ...b.archive]) {
    const old = notes.get(e.id);
    if (old && noteKey(old) !== noteKey(e)) throw new Error(`Note ${s.id}#${e.id} differs between the devices. Nothing was changed.`);
    if (!old) notes.set(e.id, e);
  }
  // A note that one device resolved or cooled is no longer active on either.
  const archived = new Set([...a.archive, ...b.archive].map(e => e.id));
  const oldestFirst = (list: TabletEntry[]) => list.sort((x, y) => byText(x.at, y.at));

  const newer = (byText(s.updatedAt, t.updatedAt) || byText(stateA, stateB)) >= 0 ? s : t;
  const pick = <T>(get: (x: Tablet) => T, before: T | undefined, seen: (v: T) => T): T =>
    before !== undefined && seen(get(s)) === before ? get(t)
      : before !== undefined && seen(get(t)) === before ? get(s) : get(newer);
  const itself = <T>(v: T) => v;
  const latest = (x: string, y: string) => x > y ? x : y;

  const tablet: Tablet = {
    ...newer,
    title: pick(x => x.title, base?.title, digest),
    summary: pick(x => x.summary, base?.summary, digest),
    pinned: pick(x => x.pinned, base?.pinned, itself),
    sealed: pick(x => x.sealed, base?.sealed, itself),
    tags: [...new Set([...s.tags, ...t.tags])].sort().slice(0, 8),
    createdAt: s.createdAt < t.createdAt ? s.createdAt : t.createdAt,
    updatedAt: latest(s.updatedAt, t.updatedAt),
    lastTouchedAt: latest(s.lastTouchedAt, t.lastTouchedAt),
    touchCount: Math.max(s.touchCount, t.touchCount),
    entries: oldestFirst([...notes.values()].filter(e => !archived.has(e.id))),
    handoffs: mergeHandoffs(a, b, base, conflicts),
  };
  const cooled = cool(tablet);
  return {
    value: { tablet, archive: oldestFirst([...[...notes.values()].filter(e => archived.has(e.id)), ...cooled]) },
    conflicts,
  };
}
