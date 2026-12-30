import { createHash } from "node:crypto";
import { EntryKind, Handoff, SearchHit, Tablet, TabletEntry, TabletView } from "./types.js";

export function contentDigest(content: string) {
  return createHash("sha256").update(content.replace(/\r\n/g, "\n")).digest("hex");
}

export function noteDigest(entries: TabletEntry[]) {
  return createHash("sha256").update(JSON.stringify(entries.map(e => [e.id, e.text]))).digest("base64");
}

/** Active notes and summary budget. Headers, tasks and archive are extra. */
export const MAX_TABLET_ACTIVE_CHARS = 1600;
export const MAX_SUMMARY_CHARS = 120;
/** Preview budget for notes. Full task text is available through the task list. */
export const MAX_ENTRY_CHARS = 220;
/** Largest note accepted on write. Longer notes saved by earlier versions stay readable. */
export const MAX_NOTE_CHARS = 65_536;

/**
 * Character-based estimate. Language, content and tokenizer change the actual count.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 3.8);
}

// "I" is the capital of "ı" in Turkish and of "i" elsewhere. ş, ğ, ı and İ mark a name as Turkish.
function lowerName(raw: string): string {
  const name = raw.trim().normalize("NFC");
  return (/[şŞğĞıİ]/.test(name) ? name.replace(/İ/g, "i").replace(/I/g, "ı") : name).toLowerCase();
}

function slugOf(name: string): string {
  // Keep existing ASCII IDs addressable. A suffix distinguishes lossy transliterations.
  const unicode = /[^\x00-\x7f]/.test(name) && /[\p{L}\p{N}]/u.test(name);
  const cleaned = name.normalize("NFKD").replace(/\p{M}/gu, "").replace(/ı/g, "i")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  if (unicode) {
    const suffix = createHash("sha256").update(name).digest("hex").slice(0, 12);
    return (cleaned.slice(0, 35).replace(/-+$/, "") || "tablet") + "-" + suffix;
  }
  return cleaned;
}

export function slugify(raw: string): string {
  const cleaned = slugOf(lowerName(raw));
  if (!cleaned) throw new Error("A tablet ID must include a letter (a-z), number or underscore.");
  return cleaned;
}

/** IDs that 0.1.2 ("Işık" and "ışık" differed) and 0.1.0 ("Çağrı" was a-r) gave this name. */
export function formerSlugs(raw: string): { hashed: string; lossy: string } {
  const lossy = raw.toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").slice(0, 48).replace(/-+$/, "");
  return { hashed: slugOf(raw.trim().normalize("NFC").toLowerCase()), lossy };
}

/** A lone surrogate has no UTF-8 form: it would be stored as U+FFFD and fail the next integrity check. */
export function assertStorable(...values: (string | undefined)[]): void {
  if (values.some(value => value !== undefined && /\p{Cs}/u.test(value))) {
    throw new Error("Text contains an unpaired surrogate (half of a split emoji). Nothing was saved.");
  }
}

export function clampText(text: string, maxChars: number): string {
  const normalized = text.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  let prefix = normalized.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "");
  // Prefer snapping back to a word boundary when a space sits near the end (avoids "Sir…" cutoffs).
  const nextChar = normalized[prefix.length];
  if (nextChar && !/\s/.test(nextChar)) {
    const lastSpace = prefix.lastIndexOf(" ");
    if (lastSpace >= Math.floor(prefix.length * 0.72)) {
      prefix = prefix.slice(0, lastSpace);
    }
  }
  return `${prefix.trimEnd()}…`;
}

/**
 * Normalizes text for fast diacritic-insensitive local search (Turkish + Latin + code tokens).
 */
const FOLDED: Record<string, string> = { ı: "i", ş: "s", ğ: "g", ü: "u", ö: "o", ç: "c" };

export function normalizeForSearch(text: string): string {
  const lower = String(text || "").toLowerCase();
  if (!/[^\x00-\x7f]/.test(lower)) return lower;
  const folded = lower.replace(/[ışğüöç]/g, letter => FOLDED[letter]);
  return /[^\x00-\x7f]/.test(folded) ? folded.normalize("NFD").replace(/[\u0300-\u036f]/g, "") : folded;
}

/** `reference` is the resolved tablet#ID when the query names one note, which is then shown in full. */
export function renderSearchWire(query: string, hits: SearchHit[], reference = query.toLowerCase()): string {
  if (hits.length === 0) {
    return `SEARCH "${query}" (0 hits — no matching notes in tablets or archive)`;
  }
  const single = hits.length === 1 && !/\s/.test(query);
  const lines: string[] = single ? [] : [`SEARCH "${query}" (${hits.length} ${hits.length === 1 ? "hit" : "hits"}):`];
  for (const h of hits) {
    const preview = clampText(h.text, 160);
    const term = normalizeForSearch(query);
    const tailMatch = !normalizeForSearch(preview).includes(term) && normalizeForSearch(h.text).includes(term);
    const body = tailMatch ? h.text : preview;
    if (single && h.entryId && !h.sealed && h.kind === "fact" && !query.includes("#")) {
      const archived = h.source === "archive" ? "|archive" : "";
      lines.push(`[${h.tabletId}#${h.entryId}${archived}] ${body}`);
      continue;
    }
    const tagParts = [h.tabletId];
    if (h.sealed) tagParts.push("sealed");
    if (h.source === "archive") {
      tagParts.push("archive");
      if (h.kind) tagParts.push(h.kind);
      if (h.at) tagParts.push(String(h.at).slice(0, 10));
    } else if (h.source === "entry") {
      if (h.kind) tagParts.push(h.kind);
    } else {
      tagParts.push(h.source);
    }
    if (h.entryId) tagParts.push(`#${h.entryId}`);
    const exact = h.entryId && reference === `${h.tabletId}#${h.entryId}`;
    lines.push(`- [${tagParts.join("|")}] ${exact ? h.text : body}`);
  }
  return lines.join("\n");
}

export function entryPreview(text: string): string {
  return clampText(text, MAX_ENTRY_CHARS);
}

export function measureEntriesChars(entries: TabletEntry[]): number {
  return entries.reduce((sum, e) => sum + entryPreview(e.text).length + e.agent.length + e.id.length + 16, 0);
}

/**
 * Serializes a Tablet into a clean, human-readable & Git-friendly Markdown (.md) file.
 */
export function serializeTabletMarkdown(tablet: Tablet): string {
  // Keep one physical line per entry, including when a note contains Markdown headings.
  const encoded = new Set(tablet.entries.filter(e => /[\r\n\u2028\u2029]/.test(e.text)).map(e => e.id));
  const meta = {
    id: tablet.id,
    title: tablet.title,
    summary: tablet.summary,
    slot: tablet.slot,
    pinned: tablet.pinned,
    sealed: tablet.sealed,
    rev: tablet.rev,
    entryRevs: Object.fromEntries(tablet.entries.map((entry) => [entry.id, entry.rev])),
    fileDigest: "",
    noteDigest: noteDigest(tablet.entries),
    ...(encoded.size && { jsonEntries: [...encoded] }),
    taskProgress: Object.fromEntries(tablet.handoffs.filter(h => h.progress).map(h => [h.id, h.progress])),
    tags: tablet.tags,
    createdAt: tablet.createdAt,
    updatedAt: tablet.updatedAt,
    lastTouchedAt: tablet.lastTouchedAt,
    touchCount: tablet.touchCount,
    activeAgent: tablet.activeAgent,
  };

  const lines: string[] = [
    "---",
    JSON.stringify(meta, null, 2),
    "---",
    "",
    `# ${tablet.title}`,
    "",
    `> ${tablet.summary || "(no summary yet)"}`,
    "",
    "## Entries",
  ];

  if (tablet.entries.length === 0) {
    lines.push("<!-- empty -->");
  } else {
    for (const e of tablet.entries) {
      const text = encoded.has(e.id) ? JSON.stringify(e.text).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") : e.text;
      lines.push(`- [${e.id}|${e.kind}|${e.agent}|${e.at}] ${text}`);
    }
  }

  lines.push("", "## Handoffs");
  if (tablet.handoffs.length === 0) {
    lines.push("<!-- none -->");
  } else {
    for (const h of tablet.handoffs) {
      const box = h.status === "done" ? "x" : " ";
      const doneSuffix = h.doneAt ? `|${h.doneAt}` : "";
      lines.push(`- [${box}] (${h.id}|${h.from}->${h.to}|${h.createdAt}${doneSuffix}) ${h.task}`);
    }
  }

  lines.push("");
  const raw = lines.join("\n");
  meta.fileDigest = contentDigest(raw);
  lines[1] = JSON.stringify(meta, null, 2);
  return lines.join("\n");
}

const ENTRY_RE = /^- \[([^|]+)\|([^|]+)\|([^|]+)\|([^\]]+)\]\s+(.*)$/;
const HANDOFF_RE = /^- \[( |x)\] \(([^|]+)\|([^|]+?)->([^|]+)\|([^|)]+)(?:\|([^)]+))?\)\s+(.*)$/;

export function parseTabletMarkdown(raw: string, fallbackId: string): Tablet {
  raw = raw.replace(/^\uFEFF/, "");
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/);
  let meta: Record<string, unknown> = {};
  if (fmMatch) {
    try {
      meta = JSON.parse(fmMatch[1]) as Record<string, unknown>;
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error();
    } catch {
      throw new Error(`Invalid metadata for tablet ${fallbackId}`);
    }
  } else if (raw) {
    throw new Error(`Incomplete metadata for tablet ${fallbackId}`);
  }

  if (meta.fileDigest !== undefined &&
      meta.fileDigest !== contentDigest(raw.replace(/"fileDigest": "[a-f0-9]{64}"/, '"fileDigest": ""'))) {
    throw new Error("Tablet integrity check failed for " + fallbackId + ". File left unchanged.");
  }
  const now = new Date().toISOString();
  const entries: TabletEntry[] = [];
  const handoffs: Handoff[] = [];

  let section: "" | "entries" | "handoffs" = "";
  const invalidBody = () => new Error(`Unrecognized content in tablet ${fallbackId}. File left unchanged.`);
  const body = fmMatch ? raw.slice(fmMatch[0].length) : raw;

  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === "## Entries") {
      if (section) throw invalidBody();
      section = "entries";
      continue;
    }
    if (trimmed === "## Handoffs") {
      if (section !== "entries") throw invalidBody();
      section = "handoffs";
      continue;
    }
    if (section === "entries") {
      if (trimmed === "<!-- empty -->") continue;
      const m = trimmed.match(ENTRY_RE);
      if (m) {
        if (!isEntryKind(m[2])) throw invalidBody();
        const kind = m[2];
        const rev = (meta.entryRevs as Record<string, unknown> | undefined)?.[m[1]];
        const text = Array.isArray(meta.jsonEntries) && meta.jsonEntries.includes(m[1]) ? JSON.parse(m[5]) : m[5];
        if (typeof text !== "string") throw invalidBody();
        entries.push({ id: m[1], kind, agent: m[3], at: m[4], text,
          ...(typeof rev === "number" ? { rev } : {}) });
      } else throw invalidBody();
    } else if (section === "handoffs") {
      if (trimmed === "<!-- none -->") continue;
      const m = trimmed.match(HANDOFF_RE);
      if (m) {
        const progress = (meta.taskProgress as Record<string, Handoff["progress"]> | undefined)?.[m[2]];
        if (progress !== undefined && (!progress || typeof progress.owner !== "string" || !progress.owner ||
          !["received", "working"].includes(progress.stage) || typeof progress.at !== "string")) throw invalidBody();
        handoffs.push({
          ...(progress && { progress }),
          id: m[2],
          from: m[3],
          to: m[4],
          createdAt: m[5],
          doneAt: m[6] || undefined,
          status: m[1] === "x" ? "done" : "open",
          task: m[7],
        });
      } else throw invalidBody();
    } else if (!trimmed.startsWith("# ") && !trimmed.startsWith("> ")) {
      throw invalidBody();
    }
  }
  if (fmMatch && section !== "handoffs") throw invalidBody();

  if (meta.noteDigest !== undefined && meta.noteDigest !== noteDigest(entries)) {
    throw new Error(`Note integrity check failed for ${fallbackId}. File left unchanged.`);
  }
  return {
    id: typeof meta.id === "string" ? meta.id : fallbackId,
    title: typeof meta.title === "string" ? meta.title : fallbackId,
    summary: typeof meta.summary === "string" ? meta.summary : "",
    slot: typeof meta.slot === "number" ? meta.slot : null,
    pinned: Boolean(meta.pinned),
    sealed: Boolean(meta.sealed),
    rev: typeof meta.rev === "number" ? meta.rev : 1,
    tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
    createdAt: typeof meta.createdAt === "string" ? meta.createdAt : now,
    updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : now,
    lastTouchedAt: typeof meta.lastTouchedAt === "string" ? meta.lastTouchedAt : now,
    touchCount: typeof meta.touchCount === "number" ? meta.touchCount : 1,
    activeAgent:
      meta.activeAgent &&
      typeof meta.activeAgent === "object" &&
      !Array.isArray(meta.activeAgent) &&
      typeof (meta.activeAgent as Record<string, unknown>).agent === "string" &&
      typeof (meta.activeAgent as Record<string, unknown>).note === "string" &&
      typeof (meta.activeAgent as Record<string, unknown>).at === "string"
        ? {
            agent: (meta.activeAgent as Record<string, string>).agent,
            note: (meta.activeAgent as Record<string, string>).note,
            at: (meta.activeAgent as Record<string, string>).at,
          }
        : null,
    entries,
    handoffs,
  };
}

export function isEntryKind(value: unknown): value is EntryKind {
  return value === "fact" || value === "decision" || value === "next" || value === "gotcha";
}

export const MAX_MAP_CHARS = 960;

export function addressedTo(h: Handoff, agent?: string): boolean {
  const target = h.progress?.owner ?? h.to.toLowerCase();
  return !agent || target === "any" || sameAgent(target, agent);
}

const AGENT_FAMILIES: Record<string, string[]> = { claude: ["claude-code", "claude-desktop"], gemini: ["gemini-cli"] };

/** `cera init` binds IDs such as claude-code, while people and other agents write "claude". */
export function sameAgent(name: string, agent: string): boolean {
  const [a, b] = [name.toLowerCase(), agent.toLowerCase()];
  return a === b || Boolean(Object.hasOwn(AGENT_FAMILIES, a) && AGENT_FAMILIES[a].includes(b));
}

export function taskRoute(h: Handoff): string {
  return `${h.from}->${h.progress?.owner ?? h.to}` + (h.progress && h.status === "open" ? ` (${h.progress.stage})` : "");
}

/** Keep the first read small. More results stay accessible without opening every tablet. */
export function renderMapWire(
  tablets: TabletView[],
  opts: { forAgent?: string; includeCold?: boolean; page?: number } = {}
): string {
  const page = opts.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1) throw new Error("Expected a positive page number.");
  const profile = tablets.find(t => t.id === "profile" && !t.sealed && t.entries.length);
  const visible = opts.includeCold ? tablets : tablets.filter(t => t.band !== "cold");
  const coldCount = tablets.length - visible.length;
  const projects = visible.filter(t => t !== profile);
  const lines: string[] = [];
  if (profile) {
    lines.push("PROFILE:");
    let used = 0;
    let shown = 0;
    for (const e of profile.entries.slice(-4).reverse()) {
      const item = clampText(e.text, 120);
      if (used + item.length > 360) break;
      lines.push(`- ${item}`);
      used += item.length;
      shown += 1;
    }
    const hidden = profile.entries.length - shown;
    if (hidden) lines.push(`(+${hidden} more: cera_map(q:"profile"))`);
  }

  const tasks: string[] = [];
  for (const t of visible) {
    for (const h of t.handoffs) {
      if (h.status !== "open") continue;
      if (!addressedTo(h, opts.forAgent)) continue;
      tasks.push(`- [${t.id}#${h.id}] ${taskRoute(h)}: ${entryPreview(h.task)}`);
    }
  }
  const summaries = projects.map(t => {
    const slot = t.slot ? `S${t.slot}` : "--";
    const active = t.activeAgent && Date.now() - Date.parse(t.activeAgent.at) < 3_600_000
      ? ` | active:${t.activeAgent.agent}` : "";
    const summary = clampText(t.summary || t.entries.at(-1)?.text || "empty", MAX_SUMMARY_CHARS);
    return `- ${t.id} [${slot} ${t.heat}° r${t.rev}] ${summary}${active}`;
  });
  const header = `MAP (${projects.length} ${opts.includeCold ? "total" : "warm"}${coldCount ? `, ${coldCount} cold/0-tok` : ""}):`;

  // Alternate the two queues so a busy inbox cannot bury the project index.
  let task = 0, project = 0;
  for (let current = 1; ; current++) {
    const result = current === 1 ? [...lines] : [];
    const inbox: string[] = [], index: string[] = [];
    const overhead = `\nHANDOFFS:\n${header}\nMORE: page=${current + 1}`;
    let space = MAX_MAP_CHARS - result.join("\n").length - overhead.length;
    while (task < tasks.length || project < summaries.length) {
      const isTask = task < tasks.length && (project === summaries.length || inbox.length <= index.length);
      const line = isTask ? tasks[task] : summaries[project];
      if (line.length + 1 > space && (inbox.length || index.length)) break;
      if (isTask) inbox.push(tasks[task++]);
      else index.push(summaries[project++]);
      space -= line.length + 1;
    }
    const more = task < tasks.length || project < summaries.length;
    if (current === page) {
      if (inbox.length) result.push("HANDOFFS:", ...inbox);
      if (index.length) result.push(header, ...index);
      if (!result.length) result.push("MAP: (empty — use save() to create your first wax tablet)");
      if (more) result.push(`MORE: page=${page + 1}`);
      return result.join("\n");
    }
    if (!more) return "MAP: (no more results)";
  }
}

/**
 * Layer 2 wire format for a single tablet.
 */
export function renderTabletWire(
  tablet: TabletView,
  opts: { concurrentUpdates?: TabletEntry[]; archiveTail?: TabletEntry[]; allTasks?: boolean; forAgent?: string } = {}
): string {
  const lines: string[] = [
    `TABLET ${tablet.id} (${tablet.title}) | rev:${tablet.rev} | heat:${tablet.heat}° (${tablet.band})${tablet.slot ? ` | slot:${tablet.slot}` : ""}`,
  ];
  if (tablet.summary) lines.push(`SUMMARY: ${tablet.summary}`);
  if (tablet.activeAgent) {
    lines.push(`ACTIVE: ${tablet.activeAgent.agent} (${tablet.activeAgent.note})`);
  }

  if (tablet.entries.length > 0) {
    lines.push("ENTRIES:");
    for (const e of tablet.entries) {
      lines.push(`- [${e.id}|${e.kind}|${e.agent}] ${entryPreview(e.text)}`);
    }
  } else {
    lines.push("ENTRIES: (none)");
  }

  const openHandoffs = tablet.handoffs.filter((h) => h.status === "open");
  if (opts.forAgent) {
    const addressed = (h: Handoff) => Number(addressedTo(h, opts.forAgent));
    openHandoffs.sort((a, b) => addressed(b) - addressed(a));
  }
  if (openHandoffs.length > 0) {
    lines.push("OPEN HANDOFFS:");
    let used = 0;
    for (const [i, h] of openHandoffs.entries()) {
      const line = `- [${h.id}] ${taskRoute(h)}: ${opts.allTasks ? h.task : entryPreview(h.task)}`;
      if (!opts.allTasks && i && used + line.length > 320) {
        lines.push(`+${openHandoffs.length - i} more: cera_handoff(tablet) lists all`);
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
  }

  if (opts.concurrentUpdates && opts.concurrentUpdates.length > 0) {
    lines.push("NEW FROM OTHER AGENTS SINCE YOUR LAST READ:");
    for (const u of opts.concurrentUpdates) {
      lines.push(`+ [${u.id}|${u.kind}|${u.agent}] ${entryPreview(u.text)}`);
    }
  }

  if (opts.archiveTail && opts.archiveTail.length > 0) {
    lines.push(`ARCHIVE (${opts.archiveTail.length} older shown):`);
    for (const a of opts.archiveTail) {
      if (typeof a.text !== "string") continue;
      lines.push(`~ [${a.id}|${a.kind}|${a.agent}|${String(a.at ?? "").slice(0, 10)}] ${entryPreview(a.text)}`);
    }
  } else if (tablet.archivedCount > 0) {
    lines.push(`ARCHIVE: ${tablet.archivedCount} cooled entries (pass archive:true to inspect)`);
  }

  return lines.join("\n");
}
