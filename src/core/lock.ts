import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

const LOCK_RETRY_MS = 18;
const LOCK_TIMEOUT_MS = 8000;
const STALE_LOCK_MS = 15000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ownerIsAlive(token: string): boolean {
  const pid = Number(token.split("-", 1)[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    process.kill(pid, 0); // Existence check only, no signal is sent.
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function releaseOwned(file: string, token: string): Promise<void> {
  try {
    if (await fs.readFile(file, "utf8") === token) await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Cross-process atomic file lock using O_CREAT | O_EXCL ('wx').
 * Safe for 5+ concurrent AI agents writing simultaneously without native addons.
 */
export async function withFileLock<T>(
  lockFilePath: string,
  fn: () => Promise<T>
): Promise<T> {
  await fs.mkdir(path.dirname(lockFilePath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;

  while (true) {
    let handle;
    try {
      handle = await fs.open(lockFilePath, "wx", 0o600);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // Windows can still have a delete-pending handle after another writer released the lock.
      if (process.platform === "win32" && (code === "EPERM" || code === "EBUSY") && Date.now() < deadline) {
        await sleep(LOCK_RETRY_MS);
        continue;
      }
      if (code !== "EEXIST") throw err;
      if (Date.now() > deadline) throw new Error(`cera lock timeout waiting for ${lockFilePath}`);

      // Clear stale lock left by a crashed process.
      try {
        const owner = await fs.readFile(lockFilePath, "utf8");
        const st = await fs.stat(lockFilePath);
        // A crashed writer with a complete token can be recovered before the wait timeout.
        // Empty or partial tokens still need the grace period while the owner writes them.
        const complete = /^\d+-\d+-[a-f0-9]{8}$/.test(owner);
        if ((complete || Date.now() - st.mtimeMs > STALE_LOCK_MS) && !ownerIsAlive(owner)) {
          await releaseOwned(lockFilePath, owner);
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      }

      // Small jitter avoids thundering herd across 5 concurrent agents.
      await sleep(LOCK_RETRY_MS + Math.floor(Math.random() * 14));
      continue;
    }
    try {
      await handle.writeFile(token, "utf8");
    } finally {
      await handle.close();
    }
    break;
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
