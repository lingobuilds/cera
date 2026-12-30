import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { contentDigest, normalizeForSearch, taskRoute } from "./format.js";
import { decodeArchiveRow } from "./history.js";
import type { TabletEntry, TabletView } from "./types.js";
import type { Vault } from "./vault.js";

type Index = {
  tabletStamp: string;
  archiveStamp: string;
  activeTokens: number;
  archivedCount: number;
  activeCount: number;
  active: string[];
  offsets: number[];
  blocks: Record<string, number[]>;
  /** Hash of the indexed archive bytes. Older versions ignore it, so both can share one index. */
  archiveDigest?: string;
  /** Notes before the last block, when that block can still grow. */
  openFrom?: number;
};

/** Verified archive blocks of one store. A changed file drops its blocks. */
export class BlockCache {
  private files = new Map<string, { stamp: string; bytes: number; blocks: Map<number, TabletEntry[]> }>();

  open(file: string, stamp: string) {
    let entry = this.files.get(file);
    if (entry?.stamp !== stamp) this.files.set(file, entry = { stamp, bytes: 0, blocks: new Map() });
    return entry!;
  }

  drop(file: string) { this.files.delete(file); }

  trim() {
    let bytes = 0;
    for (const entry of this.files.values()) bytes += entry.bytes;
    if (bytes > 16 * 1024 * 1024) this.files.clear();
  }
}

async function stamp(file: string) {
  try {
    const s = await fs.stat(file, { bigint: true });
    return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

// A substring always contains its first three characters. Short queries use
// pairs or digits. The original scorer verifies candidates, including synonyms.
function keys(text: string, set: Set<string>, seen: Set<string>) {
  const normalized = normalizeForSearch(text);
  for (const link of normalized.match(/\[\[[a-z0-9_-]+\]\]/g) ?? []) set.add(link);
  for (const word of normalized.match(/[a-z0-9_#-]+/g) ?? []) {
    if (seen.has(word)) continue;
    seen.add(word);
    for (let i = 0; i < word.length; i++) {
      if (/\d/.test(word[i])) set.add(word[i]);
      if (i + 1 < word.length) set.add(word.slice(i, i + 2));
      if (i + 2 < word.length) set.add(word.slice(i, i + 3));
    }
  }
}

function activeKeys(t: TabletView) {
  const set = new Set<string>();
  const seen = new Set<string>();
  keys([t.id, t.title, t.summary, ...t.tags].join(" "), set, seen);
  for (const e of t.entries) {
    set.add("!" + e.id);
    keys([e.kind, e.agent, e.text].join(" "), set, seen);
  }
  for (const h of t.handoffs) {
    set.add("!" + h.id);
    keys(taskRoute(h) + " " + h.task, set, seen);
  }
  return [...set];
}

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

// Archives mostly grow at the end. While the indexed bytes are unchanged, only the last open block is read again.
async function buildArchive(file: string, vault: Vault, index: Index, id: string) {
  const bytes = index.archiveStamp ? await fs.readFile(file) : Buffer.alloc(0);
  const known = index.offsets.at(-1) ?? 0;
  if (known && index.archiveDigest && known <= bytes.length && hash(bytes.subarray(0, known)) === index.archiveDigest) {
    if (index.openFrom !== undefined) {
      index.offsets.pop();
      const block = index.offsets.length - 1;
      for (const [key, list] of Object.entries(index.blocks)) {
        if (list.at(-1) === block) list.pop();
        if (!list.length) delete index.blocks[key];
      }
      index.archivedCount = index.openFrom;
    }
  } else {
    index.blocks = Object.create(null);
    index.offsets = [0];
    index.archivedCount = 0;
  }
  index.openFrom = undefined;
  index.archiveDigest = hash(bytes);
  const set = new Set<string>();
  const seen = new Set<string>();
  let offset = index.offsets.at(-1)!;
  let from = index.archivedCount;
  function finish() {
    const block = index.offsets.length - 1;
    for (const key of set) (index.blocks[key] ??= []).push(block);
    index.offsets.push(offset);
    set.clear();
    seen.clear();
    from = index.archivedCount;
  }
  while (offset < bytes.length) {
    const start = offset;
    const end = bytes.indexOf(10, start);
    offset = end < 0 ? bytes.length : end + 1;
    const row = decodeArchiveRow<TabletEntry>(file, bytes.toString("utf8", start, offset), false, vault);
    if (row && typeof row.text === "string") {
      set.add("!" + row.id);
      keys([id, row.kind, row.agent, row.text].join(" "), set, seen);
      index.archivedCount++;
      if (index.archivedCount - from === 32) finish();
    }
  }
  if (index.offsets.at(-1) !== offset) {
    const openFrom = from;
    finish();
    index.openFrom = openFrom;
  }
}

// Called under the tablet lock. Derived files are disposable and encrypted
// with the same vault as the source. A stale or damaged index is rebuilt.
export async function indexedSearch(
  id: string, md: string, archive: string, file: string, vault: Vault, terms: string[],
  load: (count: number) => Promise<TabletView | null>, cache = new BlockCache()
) {
  const [tabletStamp, archiveStamp] = await Promise.all([stamp(md), stamp(archive)]);
  if (!tabletStamp) return null;
  let index: Index | undefined;
  try {
    const raw = await vault.read(file);
    if (raw[64] === "\n" && contentDigest(raw.slice(65)) === raw.slice(0, 64)) index = JSON.parse(raw.slice(65));
  } catch { /* Missing or unreadable cache. */ }
  let tablet: TabletView | null = null;
  if (!index || index.tabletStamp !== tabletStamp || index.archiveStamp !== archiveStamp || index.activeCount === undefined) {
    const rebuild = !index || index.archiveStamp !== archiveStamp;
    index = { activeTokens: 0, activeCount: 0, archivedCount: 0, offsets: [], active: [], blocks: {}, ...index, tabletStamp, archiveStamp };
    if (rebuild) await buildArchive(archive, vault, index, id);
    tablet = await load(index.archivedCount);
    if (!tablet) return null;
    index.activeTokens = tablet.activeTokens;
    index.activeCount = tablet.entries.length;
    index.active = activeKeys(tablet);
    const raw = JSON.stringify(index);
    await vault.write(file, contentDigest(raw) + "\n" + raw).catch(() => console.warn("Search index could not be saved."));
  }
  const stats = { activeTokens: index.activeTokens, archivedCount: index.archivedCount, activeCount: index.activeCount };
  const candidates = new Set<number>();
  let active = false;
  for (const term of terms) {
    const key = term.startsWith("!") || term.startsWith("[[") ? term : term.slice(0, 3);
    if (index.active.includes(key)) active = true;
    for (const block of index.blocks[key] ?? []) candidates.add(block);
  }
  const rows: TabletEntry[] = [];
  if (!active && !candidates.size) return { stats, tablet: null, archive: rows };
  tablet ??= await load(index.archivedCount);
  if (tablet && candidates.size) {
    const known = cache.open(archive, archiveStamp);
    const handle = await fs.open(archive, "r");
    try {
      for (const block of [...candidates].sort((a, b) => a - b)) {
        const ready = known.blocks.get(block);
        if (ready) {
          rows.push(...ready);
          continue;
        }
        const read: TabletEntry[] = [];
        const offset = index.offsets[block];
        const bytes = Buffer.alloc(index.offsets[block + 1] - offset);
        let pos = 0;
        while (pos < bytes.length) {
          const { bytesRead } = await handle.read(bytes, pos, bytes.length - pos, offset + pos);
          if (!bytesRead) throw new Error("Archive changed during search.");
          pos += bytesRead;
        }
        for (const line of bytes.toString("utf8").split("\n")) {
          const row = decodeArchiveRow<TabletEntry>(archive, line, false, vault);
          if (row) read.push(row);
        }
        known.blocks.set(block, read);
        known.bytes += bytes.length;
        rows.push(...read);
      }
    } finally { await handle.close(); }
    cache.trim();
  }
  return { stats, tablet, archive: rows };
}
