import fs from "node:fs/promises";
import { readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";

const LOCK_RETRY_MS = 18;
const LOCK_TIMEOUT_MS = 8000;
const STALE_LOCK_MS = 15000;
/** How long the same live-looking owner is watched before paying for a process start time lookup. */
const START_LOOKUP_AFTER_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// pid-time-random, then what identifies the process beyond its reusable PID:
// Linux: PID namespace, boot and start tick. Elsewhere "m": time is monotonic since the process began.
// Tokens written by 0.1.0 have no fourth part.
const TOKEN_RE = /^(\d+)-(\d+)-[a-f0-9]{8}(?:-([\w.]+))?$/;

function linuxProcess(pid: number | "self"): { start: string; exited: boolean } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The process name can contain spaces and parentheses.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (!/^\d+$/.test(fields[19])) return undefined;
    return { start: fields[19], exited: fields[0] === "Z" || fields[0] === "X" };
  } catch {
    return undefined;
  }
}

function describeSelf(): { namespace: string; boot: string; start: string } | undefined {
  try {
    const namespace = readlinkSync("/proc/self/ns/pid").replace(/\D/g, "");
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").replace(/\W/g, "");
    const start = linuxProcess("self")?.start;
    return namespace && boot && start ? { namespace, boot, start } : undefined;
  } catch {
    return undefined;
  }
}

const self = process.platform === "linux" ? describeSelf() : undefined;

function newToken(): string {
  // Never earlier than this process, even if the system clock is set back while it runs.
  const now = Math.floor(performance.timeOrigin + performance.now());
  const identity = self ? `-${self.namespace}.${self.boot}.${self.start}`
    : process.platform === "linux" ? "" : "-m";
  return `${process.pid}-${now}-${crypto.randomBytes(4).toString("hex")}${identity}`;
}

/** Wall-clock start of a process, or undefined when the system does not say. */
async function processStartTime(pid: number): Promise<number | undefined> {
  if (process.platform === "linux") {
    try {
      const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))?.[1];
      const start = linuxProcess(pid)?.start;
      return boot && start ? Number(boot) * 1000 + Number(start) * 10 : undefined;
    } catch {
      return undefined;
    }
  }
  const [command, args] = process.platform === "win32"
    ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `([DateTimeOffset](Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`]] as const
    : ["ps", ["-o", "lstart=", "-p", String(pid)]] as const;
  const output = await new Promise<string>(resolve => {
    execFile(command, [...args], { timeout: 5000, windowsHide: true, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
      (error, stdout) => resolve(error ? "" : String(stdout).trim()));
  });
  const time = process.platform === "win32" ? Number(output || NaN) : Date.parse(output + " UTC");
  return Number.isFinite(time) ? time : undefined;
}

/**
 * True only with proof: the PID is gone, or it now belongs to a process that cannot have taken this lock.
 * Anything unknown counts as alive. Age alone is never proof.
 */
async function ownerIsDead(token: string, watchedMs: number): Promise<boolean> {
  const pid = Number(token.split("-", 1)[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true;
  const match = TOKEN_RE.exec(token);
  const identity = match?.[3];
  if (identity?.includes(".")) {
    if (!self) return false;
    const [namespace, boot] = identity.split(".");
    if (boot !== self.boot) return true;
    // A PID from another container means nothing here, not even when it looks unused.
    if (namespace !== self.namespace) return false;
  }
  try {
    process.kill(pid, 0); // Existence check only, no signal is sent.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
  }
  if (!match) return false;
  if (identity?.includes(".")) {
    if (!self) return false;
    const owner = linuxProcess(pid);
    return owner !== undefined && (owner.exited || owner.start !== identity.split(".")[2]);
  }
  if (watchedMs < START_LOOKUP_AFTER_MS) return false;
  // A process that started after the lock was taken is not its owner. Tokens from 0.1.0 used the
  // adjustable clock, so they need a margin wider than an ordinary clock correction.
  const started = await processStartTime(pid);
  return started !== undefined && started > Number(match[2]) + (identity ? 2000 : 3_600_000);
}

/** Null when there is no lock, undefined when it exists but cannot be read right now. */
async function readLock(file: string): Promise<string | null | undefined> {
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
  }
}

async function outlivedGrace(file: string): Promise<boolean> {
  const stat = await fs.stat(file).catch(() => null);
  return stat !== null && Date.now() - stat.mtimeMs > STALE_LOCK_MS;
}

async function isAbandoned(file: string, token: string, watchedMs: number): Promise<boolean> {
  // A partial token may still be being written. After the grace period no live writer owns it.
  if (!TOKEN_RE.test(token)) return outlivedGrace(file);
  return ownerIsDead(token, watchedMs);
}

async function releaseOwned(file: string, token: string): Promise<void> {
  try {
    if (await fs.readFile(file, "utf8") === token) await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Creates the lock with its complete token in one step. False when somebody else holds it. */
async function tryCreate(file: string, token: string): Promise<boolean> {
  const tmp = `${file}.${token}.tmp`;
  try {
    await fs.writeFile(tmp, token, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await fs.link(tmp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    // Some file systems have no hard links. The exclusive create below reports any other problem.
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }

  let handle;
  try {
    handle = await fs.open(file, "wx", 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows can still have a delete-pending handle after another writer released the lock.
    if (code === "EEXIST" || (process.platform === "win32" && (code === "EPERM" || code === "EBUSY"))) return false;
    throw error;
  }
  try {
    await handle.writeFile(token, "utf8");
  } finally {
    await handle.close();
  }
  return await readLock(file) === token;
}

/**
 * Removes a lock whose owner is dead. Reading and removing are two steps, so a second lock guards them:
 * without it a slow waiter could remove the lock of whoever took over first. The guard can be abandoned
 * too, and is then recovered the same way. False when somebody else is already on it.
 */
async function removeAbandoned(file: string, token: string): Promise<boolean> {
  const guard = file + ".reap";
  const guardToken = newToken();
  const holder = await readLock(guard);
  if (typeof holder === "string") {
    return await isAbandoned(guard, holder, START_LOOKUP_AFTER_MS) && await removeAbandoned(guard, holder);
  }
  if (holder === undefined || !await tryCreate(guard, guardToken)) return false;
  try {
    if (await readLock(file) === token && (TOKEN_RE.test(token) || await outlivedGrace(file))) await fs.unlink(file);
    return true;
  } catch {
    return false;
  } finally {
    await releaseOwned(guard, guardToken).catch(() => {});
  }
}

/**
 * Cross-process file lock. Safe for 5+ concurrent AI agents writing simultaneously without native addons.
 */
export async function withFileLock<T>(
  lockFilePath: string,
  fn: () => Promise<T>
): Promise<T> {
  await fs.mkdir(path.dirname(lockFilePath), { recursive: true, mode: 0o700 });
  // Time out a stalled lock, not a queue that is still handing ownership to new writers.
  let lastProgress = performance.now();
  const token = newToken();
  let watched: string | undefined;
  let since = 0;

  while (true) {
    const owner = await readLock(lockFilePath);
    if (owner === null && await tryCreate(lockFilePath, token)) break;
    const now = performance.now();
    if (typeof owner === "string" && owner !== watched && TOKEN_RE.test(owner)) lastProgress = now;
    if (now - lastProgress > LOCK_TIMEOUT_MS) throw new Error(`cera lock timeout waiting for ${lockFilePath}`);
    if (typeof owner === "string") {
      if (owner !== watched) {
        watched = owner;
        since = performance.now();
      }
      const watchedMs = performance.now() - since;
      if (await isAbandoned(lockFilePath, owner, watchedMs) && await removeAbandoned(lockFilePath, owner)) continue;
      // The start time lookup can run a command. Once per interval is enough.
      if (watchedMs >= START_LOOKUP_AFTER_MS) since = performance.now();
    }
    // Small jitter avoids thundering herd across 5 concurrent agents.
    await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * 14));
  }

  try {
    return await fn();
  } finally {
    await releaseOwned(lockFilePath, token).catch(() => {});
  }
}

// Windows does not support opening directory handles through fs.open.
export async function syncParent(file: string): Promise<void> {
  if (process.platform === "win32") return;
  const dir = await fs.open(path.dirname(file), "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

/**
 * Atomic temp-file write + rename with Windows EPERM/EBUSY retry handling.
 */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const handle = await fs.open(tmpPath, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return syncParent(filePath);
    } catch (err: unknown) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EPERM" || code === "EBUSY" || code === "EACCES") {
        await sleep(15 * (attempt + 1));
        continue;
      }
      break;
    }
  }
  await fs.unlink(tmpPath).catch(() => {});
  throw lastErr;
}
