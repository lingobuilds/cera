import { BlockCache, indexedSearch, stamp } from "./search-index.js";
import { Vault } from "./vault.js";
import { baseOf, isSyncBase, mergeTablet, stateDigest, SyncBase, SyncTablet } from "./merge.js";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import {
  ActivityEvent,
  CeraStats,
  EntryKind,
  Handoff,
  SaveResult,
  SearchHit,
  SearchResult,
  Tablet,
  TabletEntry,
  TabletView,
} from "./types.js";
import { persistOverflow, recoverOverflow, appendRows, ArchiveCounts, readAllArchive, readTail, redactActivity } from "./history.js";
import { computeHeat } from "./heat.js";
import { relatedTerms } from "./concepts.js";
import { createScorer, MAX_QUERY_CHARS, subjectTerms } from "./match.js";
import { similarities } from "./embedding.js";
import { recentProfile, resumeWire, ResumeState } from "./resume.js";
import {
  assertStorable,
  clampText,
  entryPreview,
  estimateTokens,
  isEntryKind,
  formerSlugs,
  sameAgent,
  MAX_SUMMARY_CHARS,
  MAX_TABLET_ACTIVE_CHARS,
  measureEntriesChars,
  normalizeForSearch,
  noteDigest,
  contentDigest,
  parseTabletMarkdown,
  renderMapWire,
  renderSearchWire,
  renderTabletWire,
  serializeTabletMarkdown,
  slugify,
  taskRoute,
} from "./format.js";
import { withFileLock, writeFileAtomic } from "./lock.js";

/**
 * Typical baseline overhead of a traditional 2nd-brain / Graph-RAG MCP server:
 * ~3,600 tokens for 20-30 tool schemas + full-note retrieval across all tablets & archives.
 */
const TRADITIONAL_TOOL_SCHEMA_TOKENS = 3600;
const CERA_TOOL_SCHEMA_TOKENS = 550;

export function getDefaultCeraHome(): string {
  return process.env.CERA_HOME || path.join(os.homedir(), ".cera");
}

function coolOverflow(tablet: Tablet): TabletEntry[] {
  const overflow: TabletEntry[] = [];
  while (tablet.entries.length > 1 &&
    measureEntriesChars(tablet.entries) + tablet.summary.length > MAX_TABLET_ACTIVE_CHARS) {
    // Keep the latest write and prefer retaining actionable next steps.
    const older = tablet.entries.slice(0, -1);
    let index = older.findIndex(e => e.kind === "fact");
    if (index < 0) index = older.findIndex(e => e.kind !== "next");
    if (index < 0) index = 0;
    overflow.push(...tablet.entries.splice(index, 1));
  }
  return overflow;
}

const DELETED_DETAIL = "(tablet deleted)";

/** A tablet that listings had to skip. Its files are left unchanged. */
export interface UnreadableTablet {
  id: string;
  error: string;
}

function unreadableNotice(items: UnreadableTablet[]): string {
  if (!items.length) return "";
  const more = items.length > 5 ? ` +${items.length - 5} more` : "";
  return `\nUNREADABLE (skipped, files unchanged): ${items.slice(0, 5).map(t => t.id).join(", ")}${more}`;
}

function agentName(value: string): string {
  const name = value.trim().toLowerCase();
  if (!name || name.length > 64 || /[|()\r\n]|->/.test(name)) throw new Error("Invalid agent name.");
  return name;
}

function shortId(): string {
  // References must stay useful beyond a tablet's small active window.
  return crypto.randomBytes(6).toString("hex");
}

export class CeraStore {
  readonly rootDir: string;
  readonly tabletsDir: string;
  readonly archiveDir: string;
  readonly locksDir: string;
  readonly statsPath: string;
  readonly activityPath: string;

  private readonly vault: Vault;

  constructor(rootDir = getDefaultCeraHome(), private readonly keyFile = process.env.CERA_KEY_FILE) {
    this.vault = Vault.open(rootDir, keyFile);
    this.rootDir = rootDir;
    this.tabletsDir = path.join(rootDir, "tablets");
    this.archiveDir = path.join(rootDir, "archive");
    this.locksDir = path.join(rootDir, ".locks");
    this.statsPath = path.join(rootDir, "stats.json");
    this.activityPath = path.join(rootDir, "activity.jsonl");
  }

  get encrypted(): boolean {
    return this.vault.encrypted;
  }

  async ensureDirs(): Promise<void> {
    await Promise.all([
      fs.mkdir(this.tabletsDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.archiveDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.locksDir, { recursive: true, mode: 0o700 }),
    ]);
  }

  /**
   * Maps a name to a tablet ID. Tablets keep the ID an earlier version gave them, but 0.1.0 dropped
   * non-ASCII letters, so unrelated names shared one ID. Such a tablet is only reused when its title
   * proves the name. Otherwise `hint.older` names it.
   */
  private async resolveSlug(name: string, creates = false, hint: { older?: string } = {}): Promise<string> {
    const slug = slugify(name);
    if (name.trim() === slug) return slug;
    // Damaged files count as existing. Direct access reports them.
    const find = (id: string) => this.readTablet(id).catch(() => undefined);
    const fits = (title: string) => {
      try { return slugify(title) === slug; } catch { return false; }
    };
    const { hashed, lossy } = formerSlugs(name);
    if (hashed && hashed !== slug && await find(hashed) !== null) return hashed;

    const current = await find(slug);
    if (current && !fits(current.title) && formerSlugs(current.title).lossy === slug) {
      throw new Error(`Tablet ${slug} belongs to "${current.title}". Use that exact ID or choose another name.`);
    }
    if (!lossy || lossy === slug) return slug;
    const old = await find(lossy);
    if (current !== null) {
      if (!old || !fits(old.title)) return slug;
      if (old.title.trim() === name.trim()) return lossy;
      // Both can claim the name. Guessing could write into the other project.
      throw new Error(`"${name}" matches both ${lossy} and ${slug}. Use the exact ID.`);
    }
    if (old === null) return slug;
    if (old && fits(old.title)) return lossy;
    if (old && old.title !== lossy) return slug; // Titled for something else.
    if (!creates) throw new Error(`No tablet ${slug}. An older version may have stored "${name}" as ${lossy}: use that exact ID to read it.`);
    hint.older = lossy;
    return slug;
  }

  /** Under the tablet lock: the tablet may have been replaced since its name was resolved to an old ID. */
  private confirmSlug(name: string, slug: string, tablet: Tablet | null): void {
    if (name.trim() === slug || slug === slugify(name) || slug === formerSlugs(name).hashed) return;
    if (!tablet || slugify(tablet.title) !== slugify(name)) {
      throw new Error(`Tablet ${slug} changed while "${name}" was being looked up. Nothing was written, try again.`);
    }
  }

  private tabletPath(id: string): string {
    return path.join(this.tabletsDir, `${slugify(id)}.md`);
  }

  private archivePath(id: string): string {
    return path.join(this.archiveDir, `${slugify(id)}.jsonl`);
  }

  private indexPath(id: string) {
    return path.join(this.rootDir, ".search", id + ".v1.idx");
  }

  private lockPath(name: string): string {
    return path.join(this.locksDir, `${name}.lock`);
  }

  private readonly archiveCounts = new ArchiveCounts();
  private readonly blockCache = new BlockCache();

  private withTabletLock<T>(slug: string, fn: () => Promise<T>): Promise<T> {
    return withFileLock(this.lockPath(`tablet-${slug}`), async () => {
      await recoverOverflow(this.archivePath(slug), async () => (await this.readTablet(slug))?.rev);
      return fn();
    });
  }

  // Per-tablet snapshot. Publish the manifest last so partial backups cannot be restored.
  async backup(directory: string, restore = false, newKey?: string): Promise<number> {
    const manifest = "cera-backup.json";
    const expected = restore ? JSON.parse(await fs.readFile(path.join(this.rootDir, manifest), "utf8")) : null;
    if (restore && (expected?.version !== 1 || !Array.isArray(expected.files))) throw new Error("Invalid backup");
    if (newKey && (restore || this.vault.encrypted)) throw new Error("Encrypt a plaintext home only.");
    if (newKey) {
      const parent = await fs.realpath(path.dirname(path.resolve(newKey)));
      await this.ensureDirs();
      const destination = path.join(await fs.realpath(path.dirname(path.resolve(directory))), path.basename(path.resolve(directory)));
      for (const home of [await fs.realpath(this.rootDir), destination]) {
        const relative = path.relative(home, parent);
        if (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative)) {
          throw new Error("Keep the key outside the source and destination homes.");
        }
      }
    }
    const files: { id: string; digest: string }[] = [];
    const ids = [];
    for await (const id of this.tabletIds()) ids.push(id);
    ids.sort();
    if (restore && JSON.stringify(ids) !== JSON.stringify(expected.files.map((f: { id: string }) => f.id))) {
      throw new Error("Backup tablet list mismatch");
    }
    await fs.mkdir(directory, { mode: 0o700 });
    if (newKey) await Vault.create(directory, newKey);
    else await this.vault.mark(directory);
    const target = new CeraStore(directory, newKey ?? this.keyFile);
    await target.ensureDirs();
    for (const id of ids) {
      await this.withTabletLock(id, async () => {
        const md = await fs.readFile(this.tabletPath(id), "utf8");
        if (parseTabletMarkdown(this.vault.decode(id + ".md", md), id).id !== id) throw new Error("Unexpected tablet ID");
        const file = this.archivePath(id);
        await readAllArchive(file, true, this.vault);
        const log = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        const digest = contentDigest(JSON.stringify([md, log]));
        if (restore && expected.files[files.length].digest !== digest) throw new Error("Backup mismatch for " + id);
        if (newKey) {
          await target.vault.write(target.tabletPath(id), md);
          const rows = log.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
          await appendRows(target.archivePath(id), rows, undefined, 1, target.vault);
          const copied = await target.getTabletWithArchive(id, Infinity);
          if (!copied || copied.archive.length !== rows.length) throw new Error("Incomplete encrypted copy.");
        } else {
          await writeFileAtomic(target.tabletPath(id), md);
          if (log) await writeFileAtomic(target.archivePath(id), log);
        }
        files.push({ id, digest });
      });
    }
    if (!restore && !newKey) await writeFileAtomic(path.join(directory, manifest), JSON.stringify({ version: 1, files }));
    return files.length;
  }

  async readArchive(id: string, limit = 20): Promise<TabletEntry[]> {
    const slug = await this.resolveSlug(id);
    return this.withTabletLock(slug, () => readTail<TabletEntry>(this.archivePath(slug), limit, this.vault));
  }

  private async toView(tablet: Tablet, knownCount?: number): Promise<TabletView> {
    const { heat, band } = computeHeat(tablet);
    const activeChars = measureEntriesChars(tablet.entries) + tablet.summary.length;
    const archivedCount = knownCount ?? await this.archiveCounts.get(this.archivePath(tablet.id));
    return {
      ...tablet,
      heat,
      band,
      activeChars,
      activeTokens: estimateTokens(
        tablet.summary + "\n" + tablet.entries.map((e) => `${e.kind} ${e.agent} ${entryPreview(e.text)}`).join("\n")
      ),
      archivedCount,
    };
  }

  private async readTablet(id: string, listing = false): Promise<Tablet | null> {
    try {
      const raw = await this.vault.read(this.tabletPath(id));
      if (!/^\uFEFF?---/.test(raw)) {
        // Listings skip the user's own Markdown, but an empty or cut-off tablet must not vanish silently.
        const foreign = raw.trim() && !raw.includes("\0") && !/^## (Entries|Handoffs)\s*$/m.test(raw);
        if (listing && foreign) return null;
        throw new Error(`Missing tablet metadata in ${id}. File left unchanged.`);
      }
      const tablet = parseTabletMarkdown(raw, id);
      // Older writers truncated the metadata ID before a second slug pass on the filename.
      if (tablet.id.length === 48 && tablet.id.endsWith("-") && tablet.id.replace(/-+$/, "") === id) {
        tablet.id = id;
      }
      if (tablet.id !== id) throw new Error(`Tablet ID does not match file name: ${id}`);
      return tablet;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  private async *tabletIds() {
    await this.ensureDirs();
    for (const file of await fs.readdir(this.tabletsDir)) {
      if (!file.endsWith(".md")) continue;
      const id = file.slice(0, -3);
      if (!/^[a-z0-9_][a-z0-9_-]{0,47}$/.test(id) || id.endsWith("-")) continue;
      yield id;
    }
  }

  // Reuse verified archives within one process. File identity and change time
  // cover replacement and same-length edits by other writers.
  private readonly archiveCache = new Map<string, { stamp: string; bytes: number; rows: TabletEntry[] }>();

  private async cachedArchive(id: string): Promise<TabletEntry[]> {
    const file = this.archivePath(id);
    const stat = await fs.stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    const previous = this.archiveCache.get(id);
    this.archiveCache.delete(id);
    if (!stat) return [];
    const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    if (previous?.stamp === stamp) {
      this.archiveCache.set(id, previous);
      return previous.rows;
    }
    const rows = await readAllArchive<TabletEntry>(file, false, this.vault);
    const bytes = Number(stat.size);
    const budget = 16 * 1024 * 1024;
    if (bytes <= budget && rows.length) {
      let used = bytes;
      for (const entry of this.archiveCache.values()) used += entry.bytes;
      for (const [key, entry] of this.archiveCache) {
        if (used <= budget && this.archiveCache.size < 64) break;
        used -= entry.bytes;
        this.archiveCache.delete(key);
      }
      this.archiveCache.set(id, { stamp, bytes, rows });
    }
    return rows;
  }

  private async snapshot(id: string, limit: number, listing = false, reuse = false) {
    return this.withTabletLock(id, async () => {
      const tablet = await this.readTablet(id, listing);
      if (!tablet) return null;
      const archive = limit === Infinity
        ? reuse ? await this.cachedArchive(id) : await readAllArchive<TabletEntry>(this.archivePath(id), false, this.vault)
        : await readTail<TabletEntry>(this.archivePath(id), limit, this.vault);
      return { tablet: await this.toView(tablet), archive };
    });
  }

  async listTablets(): Promise<TabletView[]> {
    return (await this.inspectTablets()).tablets;
  }

  /** Lists every healthy tablet and names the ones that could not be read. */
  async inspectTablets(): Promise<{ tablets: TabletView[]; unreadable: UnreadableTablet[] }> {
    const views: TabletView[] = [];
    const unreadable: UnreadableTablet[] = [];
    for await (const id of this.tabletIds()) {
      try {
        const item = await this.snapshot(id, 0, true);
        if (item) views.push(item.tablet);
      } catch (error) {
        unreadable.push({ id, error: (error as Error).message });
      }
    }
    views.sort((a, b) => {
      if (a.slot !== null && b.slot === null) return -1;
      if (a.slot === null && b.slot !== null) return 1;
      if (a.slot !== null && b.slot !== null && a.slot !== b.slot) return a.slot - b.slot;
      return b.heat - a.heat;
    });
    return { tablets: views, unreadable };
  }

  async getTablet(id: string): Promise<TabletView | null> {
    return (await this.snapshot(await this.resolveSlug(id), 0))?.tablet ?? null;
  }

  async getTabletWithArchive(id: string, limit: number) {
    return this.snapshot(await this.resolveSlug(id), limit);
  }

  // Caller holds the tablet lock. Only allocation needs the shared deck lock.
  private async persistTablet(
    tablet: Tablet, requested?: number | null | "auto", overflow: TabletEntry[] = [], revisions = 1
  ): Promise<void> {
    const persist = async () => {
      const commit = () => this.vault.write(this.tabletPath(tablet.id), serializeTabletMarkdown(tablet));
      if (!overflow.length) return commit();
      await persistOverflow(this.archivePath(tablet.id), overflow, tablet.rev, commit, revisions, this.vault);
    };
    if (requested === undefined || requested === null || tablet.sealed) {
      if (requested === null || tablet.sealed) tablet.slot = null;
      return persist();
    }
    const slots = [1, 2, 3, 4, 5, 6];
    if (requested !== "auto" && !slots.includes(requested)) throw new Error("Choose a slot from 1 to 6.");
    await withFileLock(this.lockPath("deck"), async () => {
      // Only committed slot metadata matters here. Never acquire tablet locks inside the deck lock.
      const used = new Set<number>();
      for await (const id of this.tabletIds()) {
        if (id === tablet.id) continue;
        // A damaged tablet cannot claim a slot, and must not block every new tablet.
        const other = await this.readTablet(id, true).catch((error: NodeJS.ErrnoException) => {
          if (error.code) throw error; // Busy or locked, not damaged: its slot is unknown for now.
          return null;
        });
        if (other && !other.sealed && other.slot !== null) used.add(other.slot);
      }
      if (requested === "auto") {
        tablet.slot = slots.find((slot) => !used.has(slot)) ?? null;
      } else {
        if (used.has(requested)) throw new Error(`Slot ${requested} is already occupied.`);
        tablet.slot = requested;
      }
      await persist();
    });
  }

  /**
   * Computes honest baseline token estimate for all stored knowledge if loaded the traditional way.
   */
  private async estimateTotalCorpusTokens(tablets: Pick<TabletView, "activeTokens" | "archivedCount">[]): Promise<number> {
    let total = 0;
    for (const t of tablets) {
      // Traditional Markdown notes are typically ~4x verbose + include full archive history.
      total += Math.max(250, t.activeTokens * 3 + t.archivedCount * 90);
    }
    return Math.max(1200, total);
  }

  /**
   * Fast, zero-vector-DB local search across all tablets (warm, cold & sealed) and full cold archives.
   */
  async searchMemory(
    query: string,
    opts: { agent?: string; limit?: number; recordUsage?: boolean; page?: number; tablet?: string } = {}
  ): Promise<SearchResult> {
    const caller = opts.agent ? agentName(opts.agent) : undefined;
    const semantic = /^~\s*\S/.test(query.trim());
    const fullQuery = clampText(semantic ? query.trim().slice(1) : query, MAX_QUERY_CHARS);
    const rawQuery = clampText(fullQuery, 120); // Only shortens what is echoed back.
    const scope = opts.tablet === undefined ? undefined : await this.resolveSlug(opts.tablet);
    const normQuery = normalizeForSearch(fullQuery);
    const reference = /^([a-z0-9_][a-z0-9_-]{0,47})#([a-f0-9]{6}|[a-f0-9]{12})$/.exec(normQuery);
    const backlink = /^\[\[[a-z0-9_][a-z0-9_-]{0,47}\]\]$/.test(normQuery);
    const terms = Array.from(
      new Set(normQuery.split(/[^a-z0-9_#-]+/).filter((t) => t.length >= 2 || /^\d$/.test(t)))
    );
    const tablets: Pick<TabletView, "activeTokens" | "archivedCount">[] = [];
    const related = relatedTerms(terms, !!scope);
    const rank = semantic && !reference && !backlink;
    const limit = Math.max(1, Math.min(20, opts.limit ?? (scope || rank ? 2 : 8)));
    const page = opts.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) throw new Error("Expected a positive page number.");

    const wanted = subjectTerms(terms);
    const lookup = reference ? ["!" + reference[2]] : backlink ? [normQuery] : [...wanted, ...(related?.roots ?? [])];
    const items: { tablet: TabletView; archive: TabletEntry[] }[] = [];
    const unreadable: UnreadableTablet[] = [];
    let noteCount = 0;
    for await (const id of scope ? [scope] : this.tabletIds()) {
      if (reference && reference[1] !== id) continue;
      try {
        if (rank) {
          const item = await this.snapshot(id, Infinity, !scope, true);
          if (!item) continue;
          tablets.push(item.tablet);
          noteCount += item.tablet.entries.length + item.archive.length;
          items.push(item);
          continue;
        }
        const item = await this.withTabletLock(id, () => indexedSearch(
          id, this.tabletPath(id), this.archivePath(id), this.indexPath(id), this.vault, lookup,
          async count => {
            const tablet = await this.readTablet(id, !scope);
            return tablet ? this.toView(tablet, count) : null;
          }, this.blockCache
        ));
        if (!item) continue;
        tablets.push(item.stats);
        noteCount += item.stats.activeCount + item.stats.archivedCount;
        if (item.tablet) items.push({ tablet: item.tablet, archive: item.archive });
      } catch (error) {
        if (scope) throw error;
        unreadable.push({ id, error: (error as Error).message });
      }
    }
    // Every note that can match a term is loaded, so the counts are exact without reading the rest.
    const corpus = reference || backlink ? [] : items.flatMap(({ tablet: t, archive }) =>
      [...t.entries, ...archive.filter(a => typeof a?.text === "string")].map(e => (scope ? "" : t.id + " ") + e.text));
    const score = createScorer(normQuery, wanted, corpus, noteCount, related?.score);
    const scoreText = (haystack: string, entryId?: string, labels?: string): number => {
      if (reference) return entryId === reference[2] ? 1 : 0;
      if (backlink) return normalizeForSearch(haystack).includes(normQuery) ? 1 : 0;
      return score(haystack, labels);
    };

    let hits: SearchHit[] = [];
    for (const { tablet: t, archive: archived } of items) {
      const metaText = scope ? t.summary : `${t.id} ${t.title} ${t.summary} ${t.tags.join(" ")}`;
      const prefix = scope ? "" : t.id + " ";
      const metaScore = scoreText(metaText);
      const start = hits.length;

      for (const e of t.entries) {
        const s = scoreText(prefix + e.text, e.id, `${e.kind} ${e.agent}`);
        if (s > 0 || rank) {
          hits.push({
            tabletId: t.id,
            tabletTitle: t.title,
            source: "entry",
            entryId: e.id,
            kind: e.kind,
            agent: e.agent,
            at: e.at,
            sealed: t.sealed,
            text: e.text,
            score: s ? s + 0.8 : 0,
          });
        }
      }

      for (const h of t.handoffs) {
        const s = scoreText(prefix + h.task, h.id, taskRoute(h));
        if (s > 0) {
          hits.push({
            tabletId: t.id,
            tabletTitle: t.title,
            source: "handoff",
            entryId: h.id,
            agent: h.progress?.owner ?? h.to,
            at: h.createdAt,
            sealed: t.sealed,
            text: `[${h.status}] ${taskRoute(h)}: ${h.task}`,
            score: s + (h.status === "open" ? 1 : 0),
          });
        }
      }

      for (const a of archived) {
        if (!a || typeof a.text !== "string") continue;
        const s = scoreText(prefix + a.text, a.id, `${a.kind || ""} ${a.agent || ""}`);
        if (s > 0 || rank) {
          hits.push({
            tabletId: t.id,
            tabletTitle: t.title,
            source: "archive",
            entryId: a.id,
            kind: a.kind,
            agent: a.agent,
            at: a.at,
            sealed: t.sealed,
            text: a.text,
            score: s,
          });
        }
      }

      // Prefer a matching source over its generated summary, before sorting and paging.
      if (metaScore > 0 && !hits.slice(start).some(hit => backlink ||
        (hit.source !== "handoff" && clampText(hit.text, MAX_SUMMARY_CHARS) === t.summary))) {
        hits.push({
          tabletId: t.id,
          tabletTitle: t.title,
          source: "summary",
          at: t.updatedAt,
          sealed: t.sealed,
          text: t.summary || t.title,
          score: metaScore + 2,
        });
      }
    }

    let warning = "";
    if (rank && hits.length) {
      try {
        const scores = await similarities(this.vault.encrypted ? null : this.rootDir, fullQuery, hits.map(h => h.text));
        hits = hits.filter((hit, i) => {
          if (hit.score < 8 && scores[i] < 0.35) return false;
          hit.score = Math.min(1, hit.score / 16) + scores[i] * 2 + (hit.kind === "decision" ? 0.05 : 0);
          return true;
        });
      } catch {
        hits = hits.filter(h => h.score > 0);
        warning = "MiniLM unavailable. Keyword results only.\n";
      }
    }
    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.at || "").localeCompare(a.at || "");
    });
    const top = hits.slice((page - 1) * limit, page * limit);
    const hasMore = page * limit < hits.length;
    const wire = warning + (page > 1 && !top.length ? "SEARCH: (no more results)" : renderSearchWire(rawQuery, top))
      + (hasMore ? `\nMORE: page=${page + 1}` : "") + unreadableNotice(unreadable);
    const tokensSent = estimateTokens(wire) + CERA_TOOL_SCHEMA_TOKENS;
    const corpusTokens = await this.estimateTotalCorpusTokens(tablets);
    const baseline = TRADITIONAL_TOOL_SCHEMA_TOKENS + corpusTokens;
    const tokensSaved = Math.max(0, baseline - tokensSent);

    if (opts.recordUsage !== false) await this.recordMetric({
      agent: caller || "user",
      action: "map",
      detail: `search "${clampText(rawQuery, 40)}" (${top.length} hits)`,
      tokensSent,
      tokensSaved,
    });

    return { query: rawQuery, hits: top, hasMore, unreadable, wire, tokensSent, tokensSaved };
  }

  async getMap(opts: { agent?: string; includeCold?: boolean; query?: string; page?: number } = {}): Promise<{
    wire: string;
    tablets: TabletView[];
    tokensSent: number;
    tokensSaved: number;
    hits?: SearchHit[];
  }> {
    if (opts.query && opts.query.trim()) {
      const res = await this.searchMemory(opts.query, { agent: opts.agent, page: opts.page });
      return {
        wire: res.wire,
        tablets: await this.listTablets(),
        tokensSent: res.tokensSent,
        tokensSaved: res.tokensSaved,
        hits: res.hits,
      };
    }

    const caller = opts.agent ? agentName(opts.agent) : undefined;
    const { tablets, unreadable } = await this.inspectTablets();
    const wire = renderMapWire(tablets, {
      forAgent: caller,
      includeCold: opts.includeCold,
      page: opts.page,
    }) + unreadableNotice(unreadable);
    const tokensSent = estimateTokens(wire) + CERA_TOOL_SCHEMA_TOKENS;
    const corpusTokens = await this.estimateTotalCorpusTokens(tablets);
    const baseline = TRADITIONAL_TOOL_SCHEMA_TOKENS + corpusTokens;
    const tokensSaved = Math.max(0, baseline - tokensSent);

    await this.recordMetric({
      agent: caller || "user",
      action: "map",
      detail: `${tablets.filter((t) => t.band !== "cold").length} warm tablets`,
      tokensSent,
      tokensSaved,
    });

    return { wire, tablets, tokensSent, tokensSaved };
  }

  private readonly recentReads = new Map<string, ResumeState>();
  private readonly batches = new Map<string, { slug: string; ids: string[]; rev: number; hashes: (string | null)[] }>();

  // A revision alone cannot prove this agent has seen these sources on this server.
  async readNotes(id: string | undefined, refs: string[] | string, agent?: string, since?: number) {
    const caller = agentName(agent || "user");
    const tablet = id === undefined ? undefined : await this.resolveSlug(id);
    const watch = typeof refs === "string" ? refs
      : "@" + crypto.createHash("sha256").update(JSON.stringify([tablet, refs])).digest("base64url").slice(0, 12);
    const key = JSON.stringify([caller, watch]);
    const cached = agent ? this.batches.get(key) : undefined;
    const slug = typeof refs === "string" ? cached?.slug : tablet;
    const ids = typeof refs === "string" ? cached?.ids : refs;
    if (!ids || !slug || (tablet && tablet !== slug)) throw new Error("RESET: resend tablet and note IDs.");
    if (!ids.length || ids.length > 128 || ids.some(ref => !/^(?:[a-f0-9]{6}|[a-f0-9]{12})$/.test(ref))) {
      throw new Error("Expected 1–128 note IDs.");
    }
    const data = await this.snapshot(slug, Infinity, false, true);
    if (!data) {
      this.batches.delete(key);
      throw new Error("Tablet not found.");
    }
    const notes = new Map([...data.archive, ...data.tablet.entries].map(e => [e.id, e]));
    const rows = ids.map(ref => notes.get(ref));
    const hashes = rows.map(e => e ? noteDigest([e]) : null);
    const previous = since !== undefined ? cached : undefined;
    const rev = data.tablet.rev;
    const items = rows.map(e => e?.text ?? null);
    let wire: string;
    if (previous && previous.rev === since && rev >= since) {
      const delta = Object.fromEntries(items.flatMap((text, i) =>
        hashes[i] === previous.hashes[i] ? [] : [[i, text]]));
      wire = rev === since && !Object.keys(delta).length ? "=" : JSON.stringify({ rev, delta });
    } else {
      wire = JSON.stringify({ rev, items, ...(agent && { watch }) });
    }
    if (agent) {
      this.batches.delete(key);
      this.batches.set(key, { slug, ids: [...ids], rev, hashes });
      if (this.batches.size > 64) this.batches.delete(this.batches.keys().next().value!);
    }
    await this.recordMetric({ agent: caller, action: "map", tablet: slug, detail: `sources ×${ids.length}`,
      tokensSent: estimateTokens(wire) + CERA_TOOL_SCHEMA_TOKENS });
    return wire;
  }

  async resumeTablet(id: string, opts: { agent?: string; since?: number } = {}): Promise<string> {
    const slug = await this.resolveSlug(id);
    const agent = agentName(opts.agent || "user");
    if (opts.since !== undefined && (!Number.isSafeInteger(opts.since) || opts.since < 0)) {
      throw new Error("Expected a non-negative revision.");
    }
    const key = JSON.stringify([agent, slug]);
    const tablet = await this.getTablet(slug);
    if (!tablet || tablet.sealed) {
      this.recentReads.delete(key);
      return tablet ? `${slug} sealed` : `${slug} not found`;
    }
    const unreadable: UnreadableTablet[] = [];
    const profile = slug === "profile" ? "" : recentProfile(await this.getTablet("profile").catch((error: Error) => {
      unreadable.push({ id: "profile", error: error.message });
      return null;
    }));
    const state = { tablet, profile };
    const wire = resumeWire(state, agent, opts.since, this.recentReads.get(key)) + unreadableNotice(unreadable);
    this.recentReads.delete(key);
    this.recentReads.set(key, state);
    if (this.recentReads.size > 32) this.recentReads.delete(this.recentReads.keys().next().value!);
    const tokensSent = estimateTokens(wire) + CERA_TOOL_SCHEMA_TOKENS;
    const baseline = TRADITIONAL_TOOL_SCHEMA_TOKENS + await this.estimateTotalCorpusTokens([tablet]);
    await this.recordMetric({ agent, action: "map", tablet: slug, detail: `brief r${tablet.rev}`,
      tokensSent, tokensSaved: Math.max(0, baseline - tokensSent) });
    return wire;
  }

  async openTablet(
    id: string,
    opts: { agent?: string; includeArchive?: boolean } = {}
  ): Promise<{
    tablet: TabletView;
    wire: string;
    tokensSent: number;
    tokensSaved: number;
  } | null> {
    const caller = agentName(opts.agent || "user");
    const slug = await this.resolveSlug(id);
    const updated = await this.withTabletLock(slug, async () => {
      await this.ensureDirs();
      const tablet = await this.readTablet(slug);
      if (!tablet) return null;
      const now = new Date().toISOString();
      tablet.lastTouchedAt = now;
      tablet.touchCount += 1;
      if (tablet.sealed) {
        // Explicit open re-warms a sealed tablet automatically.
        tablet.sealed = false;
      }
      await this.vault.write(this.tabletPath(slug), serializeTabletMarkdown(tablet));
      const archiveTail = opts.includeArchive ? await readTail<TabletEntry>(this.archivePath(slug), 15, this.vault) : undefined;
      return { view: await this.toView(tablet), archiveTail };
    });

    if (!updated) return null;
    const { view, archiveTail } = updated;
    const { tablets: allTablets, unreadable } = await this.inspectTablets();
    const wire = renderTabletWire(view, { archiveTail, forAgent: caller }) + unreadableNotice(unreadable);
    const tokensSent = estimateTokens(wire) + CERA_TOOL_SCHEMA_TOKENS;
    const baseline =
      TRADITIONAL_TOOL_SCHEMA_TOKENS + (await this.estimateTotalCorpusTokens(allTablets));
    const tokensSaved = Math.max(0, baseline - tokensSent);

    await this.recordMetric({
      agent: caller,
      action: "open",
      tablet: slug,
      detail: `rev ${view.rev} (${view.activeTokens} tok)`,
      tokensSent,
      tokensSaved,
    });

    return { tablet: view, wire, tokensSent, tokensSaved };
  }

  /**
   * Append-only / patch-based write under an atomic per-tablet lock.
   * Never overwrites another agent's entries; returns concurrentUpdates if expectedRev lags behind.
   */
  async saveEntry(params: {
    coalesceRetry?: boolean;
    createOnly?: boolean;
    requireOpen?: boolean;
    tablet: string;
    text: string | string[];
    kind?: EntryKind;
    agent?: string;
    summary?: string;
    title?: string;
    expectedRev?: number;
    resolveIds?: string[];
    tags?: string[];
    slot?: number | null;
  }): Promise<SaveResult & { unresolvedIds?: string[]; olderId?: string }> {
    const hint: { older?: string } = {};
    const slug = await this.resolveSlug(params.tablet, !params.requireOpen, hint);
    const agent = agentName(params.agent || "agent");
    const kind = params.kind ?? "fact";
    if (!isEntryKind(kind)) throw new Error("Expected kind fact, decision, next or gotcha.");
    const batch = Array.isArray(params.text);
    const texts = (typeof params.text === "string" ? [params.text] : params.text).map(t => t.trim());
    if (!texts.length || texts.some(t => !t)) throw new Error("Entry text cannot be empty.");
    if (texts.length > 128) throw new Error("At most 128 notes per batch.");
    assertStorable(...texts, agent, params.summary, params.title, ...(params.tags ?? []));
    const text = texts[0];
    // Accepts an ID, #ID or the tablet#ID reference that save returns. A reference to another tablet never matches.
    const resolveRefs = (params.resolveIds || []).map((id) => id.trim()).filter(Boolean);
    const resolveId = (ref: string) => ref.startsWith(slug + "#") ? ref.slice(slug.length + 1) : ref.replace(/^#/, "");
    const resolveSet = new Set(resolveRefs.map(resolveId));

    const result = await this.withTabletLock(slug, async () => {
      await this.ensureDirs();
      const now = new Date().toISOString();
      const existing = await this.readTablet(slug);
      this.confirmSlug(params.tablet, slug, existing);
      if (params.requireOpen && !existing) throw new Error("Tablet no longer exists.");
      if (params.requireOpen && existing?.sealed) throw new Error("Unseal this tablet before writing.");
      if (existing && params.createOnly) throw new Error("This tablet ID already exists. Choose another title.");
      const tablet: Tablet = existing ?? {
        id: slug,
        title: params.title?.trim() || slug,
        summary: clampText(params.summary || text, MAX_SUMMARY_CHARS),
        slot: null,
        pinned: slug === "profile",
        sealed: false,
        rev: 0,
        tags: params.tags || [],
        createdAt: now,
        updatedAt: now,
        lastTouchedAt: now,
        touchCount: 0,
        activeAgent: null,
        entries: [],
        handoffs: [],
      };

      // Detect concurrent entries added by other agents since caller's expectedRev.
      const expected = params.expectedRev ?? tablet.rev;
      const concurrentUpdates = tablet.entries.filter((entry) =>
        entry.agent !== agent && entry.rev !== undefined && entry.rev > expected
      );

      // Only coalesce an immediate retry. Matching text after a different event can be intentional.
      const last = tablet.entries.at(-1);
      const age = last ? Date.now() - Date.parse(last.at) : Infinity;
      if (!batch && params.coalesceRetry && age >= 0 && age <= 60_000 &&
        last && last.rev === tablet.rev && !tablet.sealed && last.agent === agent && last.kind === kind &&
        last.text === text && !resolveSet.size &&
        params.slot === undefined && !params.tags && !params.title &&
        (!params.summary || clampText(params.summary, MAX_SUMMARY_CHARS) === tablet.summary)) {
        return { tablet: await this.toView(tablet), entry: last, duplicate: true,
          archivedThisWrite: 0, resolvedCount: 0, concurrentUpdates };
      }

      // Cleanly archive any resolved/superseded entries (e.g. finished `next` notes) to keep active budget fresh.
      const resolved: TabletEntry[] = [];
      if (resolveSet.size > 0) {
        const remaining: TabletEntry[] = [];
        for (const e of tablet.entries) {
          if (resolveSet.has(e.id)) resolved.push(e);
          else remaining.push(e);
        }
        tablet.entries = remaining;
        if (resolved.some(e => tablet.summary === clampText(e.text, MAX_SUMMARY_CHARS))) {
          tablet.summary = "";
        }
      }

      const unresolvedIds = resolveRefs.filter(ref => !resolved.some(e => e.id === resolveId(ref)));

      const entries = texts.map((body, i) => ({
        id: shortId(), rev: tablet.rev + i + 1, kind, text: body, agent, at: now,
      }));
      const entry = entries[entries.length - 1];
      const overflow: TabletEntry[] = [];
      for (const note of entries) {
        tablet.entries.push(note);
        if (params.summary || !tablet.summary || kind === "next" || kind === "decision") {
          tablet.summary = clampText(params.summary || note.text, MAX_SUMMARY_CHARS);
        }
        overflow.push(...coolOverflow(tablet));
      }
      if (params.title) tablet.title = clampText(params.title, 64) || existing?.title || slug;
      if (params.tags && params.tags.length > 0) {
        tablet.tags = Array.from(new Set([...tablet.tags, ...params.tags])).slice(0, 8);
      }

      tablet.sealed = false;
      tablet.rev += entries.length;
      tablet.updatedAt = now;
      tablet.lastTouchedAt = now;
      tablet.touchCount += 1;
      tablet.activeAgent = { agent, note: clampText(entry.text, 72), at: now };

      const toArchive = [...resolved, ...overflow];
      const requested = !existing && params.slot === undefined ? "auto" : params.slot;
      await this.persistTablet(tablet, requested, toArchive, entries.length);
      return {
        tablet: await this.toView(tablet),
        entry,
        ...(batch && { batch: entries }),
        archivedThisWrite: overflow.length,
        resolvedCount: resolved.length,
        ...(unresolvedIds.length && { unresolvedIds }),
        ...(hint.older && { olderId: hint.older }),
        concurrentUpdates,
      };
    });

    if (result.duplicate) return result;
    const tokensSent = estimateTokens(texts.join("\n")) + 40;
    await this.recordMetric({
      agent,
      action: "save",
      tablet: slug,
      detail: `[${kind}]${batch ? " ×" + texts.length : ""} ${clampText(text, 64)}`,
      tokensSent,
      tokensSaved: 450,
    }, result.tablet.createdAt);

    return result;
  }

  async addHandoff(params: {
    tablet: string;
    from: string;
    requireOpen?: boolean;
    to: string;
    task: string;
  }): Promise<{ tablet: TabletView; handoff: Handoff }> {
    const slug = await this.resolveSlug(params.tablet, !params.requireOpen);
    const from = agentName(params.from || "agent");
    const to = agentName(params.to || "any");
    assertStorable(params.task, from, to);
    const task = params.task.trim().replace(/\s+/g, " ");
    if (task.length > 4096) throw new Error("Task exceeds 4096 characters. Split it into smaller tasks.");
    if (!task) throw new Error("Handoff task cannot be empty.");

    const out = await this.withTabletLock(slug, async () => {
      await this.ensureDirs();
      const now = new Date().toISOString();
      const existing = await this.readTablet(slug);
      this.confirmSlug(params.tablet, slug, existing);
      if (params.requireOpen && !existing) throw new Error("Tablet no longer exists.");
      if (params.requireOpen && existing?.sealed) throw new Error("Unseal this tablet before writing.");
      const tablet: Tablet = existing ?? {
        id: slug,
        title: slug,
        summary: clampText(`Handoff -> ${to}: ${task}`, MAX_SUMMARY_CHARS),
        slot: null,
        pinned: false,
        sealed: false,
        rev: 0,
        tags: [],
        createdAt: now,
        updatedAt: now,
        lastTouchedAt: now,
        touchCount: 0,
        activeAgent: null,
        entries: [],
        handoffs: [],
      };

      const handoff: Handoff = {
        id: shortId(),
        from,
        to,
        task,
        status: "open",
        createdAt: now,
      };
      tablet.handoffs.push(handoff);
      tablet.sealed = false;
      tablet.rev += 1;
      tablet.updatedAt = now;
      tablet.lastTouchedAt = now;
      tablet.touchCount += 1;
      await this.vault.write(this.tabletPath(slug), serializeTabletMarkdown(tablet));
      return { tablet: await this.toView(tablet), handoff };
    });

    await this.recordMetric({
      agent: from,
      action: "handoff",
      tablet: slug,
      detail: `${from} -> ${to}: ${clampText(task, 60)}`,
      tokensSent: estimateTokens(task) + 35,
      tokensSaved: 800,
    }, out.tablet.createdAt);

    return out;
  }

  async setHandoffProgress(params: {
    tablet: string; handoffId: string; agent: string; stage: "received" | "working" | "release";
  }): Promise<TabletView> {
    const slug = await this.resolveSlug(params.tablet);
    const agent = agentName(params.agent);
    const { handoffId, stage } = params;
    if (agent === "any" || !["received", "working", "release"].includes(stage)) {
      throw new Error("Provide an individual agent and a valid task stage.");
    }
    const result = await this.withTabletLock(slug, async () => {
      const tablet = await this.readTablet(slug);
      const task = tablet?.handoffs.find(h => h.id === handoffId);
      if (!tablet || tablet.sealed || !task || task.status !== "open") throw new Error("No such open task on an unsealed tablet.");
      const owner = task.progress?.owner ?? task.to;
      if (owner !== "any" && !sameAgent(owner, agent)) throw new Error(`Task assigned to ${owner}.`);
      if (stage === (task.progress?.stage ?? "release")) return { view: await this.toView(tablet), changed: false };
      if (stage === "received" && task.progress?.stage === "working") throw new Error("Task already in progress.");
      const at = new Date().toISOString();
      if (stage === "release") delete task.progress;
      else task.progress = { owner: agent, stage, at };
      tablet.updatedAt = tablet.lastTouchedAt = at;
      tablet.rev++;
      await this.persistTablet(tablet);
      return { view: await this.toView(tablet), changed: true };
    });
    if (result.changed) await this.recordMetric({ agent, action: "handoff", tablet: slug, detail: `${stage} #${handoffId}` });
    return result.view;
  }

  async completeHandoff(params: {
    tablet: string;
    handoffId: string;
    agent?: string;
    consoleOverride?: boolean;
  }): Promise<TabletView | null> {
    const slug = await this.resolveSlug(params.tablet);
    const agent = agentName(params.agent || "agent");
    const updated = await this.withTabletLock(slug, async () => {
      const tablet = await this.readTablet(slug);
      if (!tablet) return null;
      const target = tablet.handoffs.find((h) => h.id === params.handoffId);
      if (!target) return null;
      if (target.status === "done") return { tablet: await this.toView(tablet), changed: false };
      const owner = target.progress?.owner ?? target.to;
      if (owner !== "any" && !sameAgent(owner, agent) && !params.consoleOverride) {
        throw new Error(`Task assigned to ${owner}.`);
      }
      const now = new Date().toISOString();
      target.status = "done";
      target.doneAt = now;
      // Retain the most recently completed tasks, even when completed out of order.
      const expired = new Set(tablet.handoffs
        .filter(h => h.status === "done" && h !== target)
        .sort((a, b) => (b.doneAt ?? "").localeCompare(a.doneAt ?? ""))
        .slice(9));
      tablet.handoffs = tablet.handoffs.filter(h => !expired.has(h));
      if (tablet.summary === clampText(`Handoff -> ${target.to}: ${target.task}`, MAX_SUMMARY_CHARS)) {
        tablet.summary = "";
      }
      tablet.rev += 1;
      tablet.updatedAt = now;
      tablet.lastTouchedAt = now;
      await this.vault.write(this.tabletPath(slug), serializeTabletMarkdown(tablet));
      return { tablet: await this.toView(tablet), changed: true };
    });

    if (!updated) return null;
    if (!updated.changed) return updated.tablet;
    await this.recordMetric({
      agent,
      action: "done",
      tablet: slug,
      detail: `completed handoff #${params.handoffId}`,
    });
    return updated.tablet;
  }

  async updateTabletState(
    id: string,
    patch: {
      slot?: number | null;
      pinned?: boolean;
      sealed?: boolean;
      reheat?: boolean;
      resolveNext?: string;
      title?: string;
      summary?: string;
    }
  ): Promise<TabletView | null> {
    assertStorable(patch.title, patch.summary);
    const slug = await this.resolveSlug(id);
    const updated = await this.withTabletLock(slug, async () => {
      const tablet = await this.readTablet(slug);
      if (!tablet) return null;
      const now = new Date().toISOString();
      const resolved: TabletEntry[] = [];
      if (patch.resolveNext) {
        const index = tablet.entries.findIndex(e => e.id === patch.resolveNext && e.kind === "next");
        if (index < 0) throw new Error("Next step is no longer active.");
        const [entry] = tablet.entries.splice(index, 1);
        resolved.push(entry);
        if (tablet.activeAgent?.at === entry.at && tablet.activeAgent.agent === entry.agent) {
          const last = tablet.entries.at(-1);
          tablet.activeAgent = last ? { agent: last.agent, at: last.at, note: clampText(last.text, 72) } : null;
        }
        if (tablet.summary === clampText(entry.text, MAX_SUMMARY_CHARS)) tablet.summary = "";
      }
      if (patch.pinned !== undefined) tablet.pinned = patch.pinned;
      if (patch.sealed !== undefined) {
        tablet.sealed = patch.sealed;
        if (patch.sealed) tablet.slot = null;
      }
      if (patch.reheat) {
        tablet.sealed = false;
        tablet.lastTouchedAt = now;
        tablet.touchCount += 1;
      }
      if (patch.title !== undefined) tablet.title = clampText(patch.title, 64) || tablet.title;
      if (patch.summary !== undefined) tablet.summary = clampText(patch.summary, MAX_SUMMARY_CHARS);
      tablet.rev += 1;
      tablet.updatedAt = now;
      if (patch.summary !== undefined) resolved.push(...coolOverflow(tablet));
      await this.persistTablet(tablet, patch.slot, resolved);
      return this.toView(tablet);
    });

    if (!updated) return null;
    if (patch.sealed !== undefined) {
      await this.recordMetric({
        agent: "console",
        action: patch.sealed ? "seal" : "reheat",
        tablet: slug,
        detail: patch.sealed ? "tablet sealed (0 tokens)" : "tablet unsealed",
      });
    } else if (patch.reheat) {
      await this.recordMetric({
        agent: "console",
        action: "reheat",
        tablet: slug,
        detail: "tablet reheated",
      });
    } else if (patch.slot !== undefined) {
      await this.recordMetric({
        agent: "console",
        action: "slot",
        tablet: slug,
        detail: patch.slot ? `mounted in slot ${patch.slot}` : "ejected to shelf",
      });
    }
    return updated;
  }

  // Caller holds the tablet lock.
  private async readForSync(id: string): Promise<SyncTablet | null> {
    const tablet = await this.readTablet(id);
    if (!tablet) return null;
    const rows = await readAllArchive<TabletEntry>(this.archivePath(id), true, this.vault);
    return { tablet, archive: [...new Map(rows.map(e => [e.id, e])).values()] };
  }

  /** Every tablet with its whole archive. A damaged one stops the sync, so it never looks deleted. */
  async syncSnapshot(ids?: string[]): Promise<SyncTablet[]> {
    const result: SyncTablet[] = [];
    const wanted = ids && new Set(ids);
    for await (const id of this.tabletIds()) {
      if (wanted && !wanted.has(id)) continue;
      const item = await this.withTabletLock(id, () => this.readForSync(id));
      if (item) result.push(item);
    }
    return result;
  }

  /** The state of every tablet. Files that did not change since the last call are not read again. */
  async syncDigests(): Promise<Map<string, SyncBase>> {
    const file = path.join(this.rootDir, ".search", "sync.v1.json");
    let cached: Record<string, [stamp: string, base: SyncBase]> = {};
    try {
      const raw = await fs.readFile(file, "utf8");
      if (contentDigest(raw.slice(65)) === raw.slice(0, 64)) cached = JSON.parse(raw.slice(65));
    } catch { /* Missing or damaged cache. */ }
    const next: typeof cached = Object.create(null);
    const files = async (id: string) => (await Promise.all([stamp(this.tabletPath(id)), stamp(this.archivePath(id))])).join(" ");
    let changed = false;
    for await (const id of this.tabletIds()) {
      const old = Object.hasOwn(cached, id) ? cached[id] : undefined;
      if (Array.isArray(old) && isSyncBase(old[1]) && old[0] === await files(id)) {
        next[id] = old;
        continue;
      }
      changed = true;
      await this.withTabletLock(id, async () => {
        const seen = await files(id);
        const item = await this.readForSync(id);
        if (item) next[id] = [seen, baseOf(item)];
      });
    }
    if (changed || Object.keys(next).length !== Object.keys(cached).length) {
      const raw = JSON.stringify(next);
      await writeFileAtomic(file, contentDigest(raw) + "\n" + raw, false).catch(() => {}); // Only costs time.
    }
    return new Map(Object.entries(next).map(([id, [, base]]) => [id, base]));
  }

  mergeForSync(a: SyncTablet | null, b: SyncTablet | null, base: SyncBase | null) {
    return mergeTablet(a, b, base, coolOverflow);
  }

  /**
   * Brings one tablet to the merged state. `expected` is what this home held when the plan was made:
   * writes since then are merged in, and a tablet that changed since then is not deleted.
   */
  async applySync(id: string, incoming: SyncTablet | null, expected: SyncBase | null): Promise<string[]> {
    if (slugify(id) !== id) throw new Error("Invalid tablet ID in sync.");
    const outcome = await this.withTabletLock(id, async () => {
      await this.ensureDirs();
      const live = await this.readForSync(id);
      const { value, conflicts } = this.mergeForSync(live, incoming, expected);
      if (!value) return { conflicts, remove: live };
      if (live && stateDigest(live) === stateDigest(value)) return { conflicts };
      const kept = new Set([...value.tablet.entries, ...value.archive].map(e => e.id));
      // Merging only adds notes. Missing ones mean the tablet was deleted and created again elsewhere.
      if (live && [...live.tablet.entries, ...live.archive].some(e => !kept.has(e.id))) return { conflicts, remove: live, again: true };

      const rev = (live?.tablet.rev ?? 0) + 1;
      const own = new Map(live?.tablet.entries.map(e => [e.id, e.rev]));
      const stored = new Set(live?.archive.map(e => e.id));
      // Revisions count this home's writes. Arriving notes get the new one, so agents here see them as new.
      const localRev = (e: TabletEntry): TabletEntry => {
        const { rev: _, ...note } = e;
        const known = own.has(e.id) ? own.get(e.id) : rev;
        return known === undefined ? note : { ...note, rev: known };
      };
      const tablet: Tablet = {
        ...value.tablet, id, rev, slot: live?.tablet.slot ?? null, entries: value.tablet.entries.map(localRev),
      };
      await this.persistTablet(tablet, undefined, value.archive.filter(e => !stored.has(e.id)).map(localRev));
      return { conflicts };
    });
    if (outcome.remove) {
      const state = stateDigest(outcome.remove);
      const unchanged = async () => {
        const live = await this.readForSync(id);
        return !live || stateDigest(live) === state;
      };
      await this.deleteTablet(id, { when: unchanged });
      if (outcome.again || await this.withTabletLock(id, () => this.readTablet(id))) {
        return [...outcome.conflicts, ...await this.applySync(id, incoming, outcome.again ? null : expected)];
      }
    }
    return outcome.conflicts;
  }

  /** A damaged tablet is evidence, so removing one takes an explicit `damaged` request. */
  async deleteTablet(id: string, opts: { damaged?: boolean; when?: () => Promise<boolean> } = {}): Promise<boolean> {
    const slug = slugify(id);
    if (slug !== id) throw new Error("Use the exact tablet ID to delete it.");
    const forget = () => withFileLock(this.lockPath("metrics"), async () => {
      for (const log of [this.activityPath + ".previous", this.activityPath]) {
        await redactActivity(log, slug, DELETED_DETAIL, this.vault);
      }
    });
    const file = this.tabletPath(slug), archive = this.archivePath(slug), index = this.indexPath(slug);
    const missingIsFine = (error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; };
    /** Removes what this or an interrupted deletion or write left behind. */
    const clean = async () => {
      let found = false;
      const leftover = new RegExp(`^${slug}\\.(?:md|jsonl|jsonl\\.pending|v1\\.idx)\\.\\d+\\.[a-f0-9]{8}\\.tmp$`);
      for (const dir of [this.archiveDir, this.tabletsDir, path.dirname(index)]) {
        for (const name of await fs.readdir(dir).catch(missingIsFine) ?? []) {
          if (!leftover.test(name)) continue;
          await fs.unlink(path.join(dir, name)).catch(missingIsFine);
          found = true;
        }
      }
      await forget();
      return found;
    };
    const remove = async () => {
      // Checked under the lock, so a note saved in between is not lost.
      if (opts.when && !await opts.when()) return false;
      const exists = opts.damaged ? await fs.stat(file).catch(() => null) : await this.readTablet(slug);
      // An earlier deletion may have stopped halfway.
      if (!exists) return clean();
      const suffix = `.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      const hadArchive = await fs.rename(archive, archive + suffix).then(() => true, missingIsFine);
      try {
        await fs.rename(file, file + suffix); // From here on the tablet is gone.
      } catch (error) {
        if (hadArchive) await fs.rename(archive + suffix, archive);
        throw error;
      }
      for (const target of [index, archive + ".pending"]) await fs.unlink(target).catch(missingIsFine);
      await clean();
      return true;
    };
    // Recovery of an interrupted write needs a readable tablet, so a damaged one skips it.
    return opts.damaged ? withFileLock(this.lockPath(`tablet-${slug}`), remove) : this.withTabletLock(slug, remove);
  }

  async getStats(): Promise<CeraStats> {
    await this.ensureDirs();
    try {
      const raw = await this.vault.read(this.statsPath);
      const stats = JSON.parse(raw.replace(/^\uFEFF/, "")) as CeraStats;
      const valid = (n: number) => Number.isFinite(n) && n >= 0;
      if (!stats || (stats.mcp !== undefined && (!stats.mcp ||
        ![stats.mcp.calls, stats.mcp.arguments, stats.mcp.replies].every(valid))) ||
        ![stats.totalCalls, stats.ceraTokensSent, stats.baselineTokensEstimated,
        stats.tokensSaved, stats.savingsPct].every(valid) || !stats.byAgent ||
        typeof stats.byAgent !== "object" || Array.isArray(stats.byAgent) ||
        Object.values(stats.byAgent).some(m => !m ||
          ![m.reads, m.writes, m.handoffs, m.tokensSent, m.tokensSaved].every(valid))) {
        throw new Error("Invalid stats");
      }
      return stats;
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      return {
        ...(!missing && { warning: "Usage unavailable. Could not read stats.json. File left unchanged." }),
        totalCalls: 0,
        ceraTokensSent: 0,
        baselineTokensEstimated: 0,
        tokensSaved: 0,
        savingsPct: 0,
        byAgent: {},
        updatedAt: new Date().toISOString(),
      };
    }
  }

  private async appendActivity(event: ActivityEvent) {
    const size = await fs.stat(this.activityPath).then(s => s.size).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return 0;
    });
    if (size >= 4 * 1024 * 1024) {
      await fs.rename(this.activityPath, this.activityPath + ".previous");
    }
    await appendRows(this.activityPath, [event], undefined, 1, this.vault);
  }

  async getActivity(limit = 30): Promise<ActivityEvent[]> {
    // Rotation between the two reads would return the same rows twice.
    return withFileLock(this.lockPath("metrics"), async () => {
      const recent = (await readTail<ActivityEvent>(this.activityPath, limit, this.vault)).reverse();
      if (recent.length >= limit) return recent;
      const older = await readTail<ActivityEvent>(this.activityPath + ".previous", limit - recent.length, this.vault);
      return recent.concat(older.reverse());
    });
  }

  // Separate from modeled savings and legacy operation counts. Never persist argument text here.
  async recordMcpPayload(args: object, text: string): Promise<void> {
    const { countTokens } = await import("./tokens.js");
    const input = countTokens(JSON.stringify(args));
    const output = countTokens(text);
    await withFileLock(this.lockPath("metrics"), async () => {
      const stats = await this.getStats();
      if (stats.warning) return;
      const totals = stats.mcp ??= { calls: 0, arguments: 0, replies: 0 };
      totals.calls++;
      totals.arguments += input;
      totals.replies += output;
      stats.updatedAt = new Date().toISOString();
      await this.vault.write(this.statsPath, JSON.stringify(stats, null, 2));
    });
  }

  private async recordMetric(evt: Omit<ActivityEvent, "at">, createdAt?: string): Promise<void> {
    const now = new Date().toISOString();
    const fullEvt: ActivityEvent = { at: now, ...evt };

    await withFileLock(this.lockPath("metrics"), async () => {
      await this.ensureDirs();
      // The tablet may have been deleted since this event. Its text must not come back through the log.
      if (evt.tablet && await fs.access(this.tabletPath(evt.tablet)).then(() => false, e => e.code === "ENOENT")) {
        fullEvt.detail = DELETED_DETAIL;
      } else if (evt.tablet && createdAt) {
        // Same ID, but another tablet: it was deleted and created again in between.
        const current = await this.readTablet(evt.tablet).catch(() => undefined);
        if (current === null || (current && current.createdAt !== createdAt)) fullEvt.detail = DELETED_DETAIL;
      }
      const stats = await this.getStats();
      if (stats.warning) {
        console.warn(stats.warning);
        await this.appendActivity(fullEvt);
        return;
      }
      stats.totalCalls += 1;
      const sent = evt.tokensSent || 0;
      const saved = evt.tokensSaved || 0;
      stats.ceraTokensSent += sent;
      stats.tokensSaved += saved;
      stats.baselineTokensEstimated += sent + saved;
      stats.savingsPct =
        stats.baselineTokensEstimated > 0
          ? Math.round((stats.tokensSaved / stats.baselineTokensEstimated) * 1000) / 10
          : 0;
      stats.updatedAt = now;

      const key = !Object.hasOwn(stats.byAgent, evt.agent) && Object.keys(stats.byAgent).length >= 256
        ? "(other)" : evt.agent;
      const ag = Object.hasOwn(stats.byAgent, key) ? stats.byAgent[key] : {
        reads: 0,
        writes: 0,
        handoffs: 0,
        tokensSent: 0,
        tokensSaved: 0,
        lastSeen: now,
      };
      if (evt.action === "map" || evt.action === "open") ag.reads += 1;
      if (evt.action === "save") ag.writes += 1;
      if (evt.action === "handoff" || evt.action === "done") ag.handoffs += 1;
      ag.tokensSent += sent;
      ag.tokensSaved += saved;
      ag.lastSeen = now;
      stats.byAgent = { ...stats.byAgent, [key]: ag };

      await this.vault.write(this.statsPath, JSON.stringify(stats, null, 2));
      await this.appendActivity(fullEvt);
    }).catch((error: NodeJS.ErrnoException) => {
      // A caller retrying an already committed save would duplicate the entry.
      console.warn(`Could not record Cera usage (${error.code || "metrics error"}).`);
    });
  }
}
