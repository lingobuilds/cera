import { isUtf8 } from "node:buffer";
import { readUtf8, type Vault } from "./vault.js";
import path from "node:path";
import fs from "node:fs/promises";
import type { TabletEntry } from "./types.js";
import { syncParent, writeFileAtomic } from "./lock.js";
import { contentDigest, noteDigest } from "./format.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function rowLabel(file: string) {
  return "row/" + path.basename(file).replace(/\.previous$/, "");
}

function verifyRow<T>(row: T): T {
  if (row && typeof row === "object" && "rowDigest" in row) {
    const digest = row.rowDigest;
    Reflect.deleteProperty(row, "rowDigest");
    if (digest !== contentDigest(JSON.stringify(row))) throw new Error("Archive row integrity check failed.");
  }
  if (row && typeof row === "object" && "noteDigest" in row) {
    if (row.noteDigest !== noteDigest([row as unknown as TabletEntry])) {
      throw new Error("Archive note integrity check failed.");
    }
    Reflect.deleteProperty(row, "noteDigest");
  }
  return row;
}

// Caller holds the matching lock. Never join a new row to a valid or torn final line.
export async function appendRows(file: string, rows: unknown[], targetRev?: number, revisions = 1, vault?: Vault): Promise<void> {
  if (!rows.length) return;
  const handle = await fs.open(file, "a+", 0o600);
  try {
    const { size } = await handle.stat();
    const last = Buffer.alloc(1);
    if (size) await handle.read(last, 0, 1, size - 1);
    const separator = size && last[0] !== 10 ? "\n" : "";
    // Node's readLines also splits on these Unicode separators inside JSON strings.
    const data = separator + rows.map(row => vault ? vault.encode(rowLabel(file), JSON.stringify(row)) : JSON.stringify(row)).join("\n")
      .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") + "\n";
    if (targetRev !== undefined) {
      await writeFileAtomic(file + ".pending", JSON.stringify({ size, data, targetRev, revisions }));
    }
    await handle.appendFile(data, "utf8");
    await handle.sync();
    if (!size) await syncParent(file);
  } finally {
    await handle.close();
  }
}

// The atomic Markdown rename is the commit point. The tablet lock covers both files.
export async function persistOverflow(
  file: string, entries: TabletEntry[], targetRev: number, commit: () => Promise<void>, revisions = 1, vault?: Vault
): Promise<void> {
  // A previous process may have appended the batch but stopped before the Markdown rename.
  const tail = await readTail<TabletEntry>(file, entries.length, vault);
  const missing = entries.filter(e => !tail.some(old =>
    old?.id === e.id && old.at === e.at && old.agent === e.agent && old.text === e.text && old.kind === e.kind
  ));
  await appendRows(file, missing.map(e => {
    const row = { ...e, noteDigest: noteDigest([e]) };
    return { ...row, rowDigest: contentDigest(JSON.stringify(row)) };
  }), targetRev, revisions, vault);
  await commit();
  // A failed cleanup must not turn a committed write into a retry.
  if (missing.length) await fs.unlink(file + ".pending").catch(() => {});
}

export async function recoverOverflow(file: string, currentRev: () => Promise<number | undefined>): Promise<void> {
  const pending = file + ".pending";
  const raw = await readUtf8(pending).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (raw === null) return;
  const conflict = new Error(`Cannot safely recover archive ${file}. Files left unchanged.`);
  let journal: unknown;
  try { journal = JSON.parse(raw); } catch { throw conflict; }
  if (!isRecord(journal)) throw conflict;
  const { size, data, targetRev, revisions = 1 } = journal;
  const count = (value: unknown, min: number): value is number => Number.isSafeInteger(value) && (value as number) >= min;
  if (!count(size, 0) || typeof data !== "string" || !data ||
      !count(revisions, 1) || revisions > 128 || !count(targetRev, revisions)) throw conflict;
  const rev = (await currentRev()) ?? 0;
  if (rev !== targetRev && rev !== targetRev - revisions) throw conflict;

  const handle = await fs.open(file, "r+");
  try {
    const length = (await handle.stat()).size - size;
    const bytes = Buffer.from(data);
    // Never truncate unrelated edits. A crash can split even a UTF-8 character.
    if (length < 0 || length > bytes.length || (rev === targetRev && length !== bytes.length)) throw conflict;
    const suffix = Buffer.alloc(length);
    const { bytesRead } = await handle.read(suffix, 0, length, size);
    if (bytesRead !== length || !suffix.equals(bytes.subarray(0, length))) throw conflict;
    if (rev !== targetRev && length) {
      await handle.truncate(size);
      await handle.sync();
    }
  } finally {
    await handle.close();
  }
  await fs.unlink(pending);
}

// Caller holds the metrics lock. Events and counts stay, text quoted from the tablet goes.
export async function redactActivity(file: string, tablet: string, detail: string, vault: Vault): Promise<void> {
  const raw = await fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  });
  const lines = raw.split("\n");
  const kept = lines.flatMap(line => {
    if (!line.trim() || (!vault.encrypted && !line.includes(JSON.stringify(tablet)))) return [line];
    try {
      const event = JSON.parse(vault.decode(rowLabel(file), line.trim()));
      return [event?.tablet === tablet ? vault.encode(rowLabel(file), JSON.stringify({ ...event, detail })) : line];
    } catch {
      // A torn plaintext row can still hold the text. A damaged encrypted one cannot be read by anyone.
      return vault.encrypted ? [line] : [];
    }
  });
  if (kept.length !== lines.length || kept.some((line, i) => line !== lines[i])) await writeFileAtomic(file, kept.join("\n"));
}

// Decode complete lines only. A chunk boundary can split a UTF-8 character.
// `accept` marks a log rather than an archive: unusable rows are skipped and do not count towards the limit.
export async function readTail<T>(file: string, limit: number, vault?: Vault, accept?: (row: T) => boolean): Promise<T[]> {
  if (limit <= 0) return [];
  const handle = await fs.open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!handle) return [];
  try {
    let end = (await handle.stat()).size;
    const result: T[] = [];
    let fragment = Buffer.alloc(0);
    while (end > 0 && result.length < limit) {
      const start = Math.max(0, end - 8192);
      const block = Buffer.alloc(end - start);
      const { bytesRead } = await handle.read(block, 0, block.length, start);
      const data = Buffer.concat([block.subarray(0, bytesRead), fragment]);
      let right = data.length;
      while (right > 0 && result.length < limit) {
        const newline = data.lastIndexOf(10, right - 1);
        if (newline < 0 && start > 0) break;
        const line = data.toString("utf8", newline + 1, right).trim();
        if (line) {
          const decode = () => vault ? vault.decode(rowLabel(file), line) : line;
          const decoded = accept ? undefined : decode(); // A damaged archive row must stop the read.
          try {
            const row: unknown = JSON.parse(decoded ?? decode());
            if (!isRecord(row)) throw new Error("Not a record");
            if (!accept || accept(row as T)) result.push(row as T);
          } catch {
            console.warn("Skipped invalid JSON record in " + file + " at byte " + (start + newline + 1));
          }
        }
        right = newline;
      }
      fragment = data.subarray(0, Math.max(0, right));
      end = start;
    }
    return result.reverse().map(verifyRow);
  } finally {
    await handle.close();
  }
}

export function decodeArchiveRow<T>(file: string, line: string, strict = false, vault?: Vault): T | undefined {
  const trimmed = line.trim();
  if (!trimmed) return;
  const decoded = vault ? vault.decode(rowLabel(file), trimmed) : trimmed;
  let row: T;
  try {
    row = JSON.parse(decoded);
    if (!isRecord(row)) throw new Error("Not a record");
  }
  catch {
    const message = "Invalid JSON record in " + file;
    if (strict) throw new Error(message);
    console.warn(message);
    return;
  }
  return verifyRow(row);
}

export async function readAllArchive<T>(file: string, strict = false, vault?: Vault): Promise<T[]> {
  const bytes = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!bytes) return [];
  // Decoded text cannot tell damaged bytes from a literal U+FFFD.
  if (strict && !isUtf8(bytes)) throw new Error("Invalid UTF-8 in " + file);
  const rows: T[] = [];
  for (const line of bytes.toString("utf8").split("\n")) {
    const row = decodeArchiveRow<T>(file, line, strict, vault);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

export class ArchiveCounts {
  private counts = new Map<string, { size: number; modified: number; count: number }>();

  async get(file: string): Promise<number> {
    try {
      const { size, mtimeMs } = await fs.stat(file);
      const cached = this.counts.get(file);
      if (cached && cached.size === size && cached.modified === mtimeMs) return cached.count;

      const handle = await fs.open(file, "r");
      let count = 0;
      try {
        for await (const line of handle.readLines()) {
          if (!line.trim()) continue;
          try {
            const row: unknown = JSON.parse(line);
            // Encrypted rows are JSON strings.
            if (!isRecord(row) && !(typeof row === "string" && row.startsWith("cera:v1:"))) throw new Error("Not a record");
            count++;
          } catch {
            console.warn("Skipped invalid JSON record in " + file);
          }
        }
      } finally {
        await handle.close();
      }
      this.counts.set(file, { size, modified: mtimeMs, count });
      return count;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.counts.delete(file);
      return 0;
    }
  }
}
