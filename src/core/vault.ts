import { isUtf8 } from "node:buffer";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./lock.js";

const marker = "cera-vault.json";
const prefix = "cera:v1:";

/** Decoding damaged bytes would replace them for good on the next write. */
export async function readUtf8(file: string): Promise<string> {
  const bytes = await fs.readFile(file);
  if (!isUtf8(bytes)) throw new Error("Invalid UTF-8 in " + file);
  return bytes.toString("utf8");
}

function holdsCiphertext(home: string): boolean {
  const start = '"' + prefix;
  const names = (dir: string) => {
    try { return readdirSync(path.join(home, dir)).filter(name => /\.(?:md|jsonl|idx)$/.test(name)).map(name => path.join(dir, name)); }
    catch { return []; }
  };
  return ["stats.json", "activity.jsonl", "activity.jsonl.previous", ...names("tablets"), ...names("archive"), ...names(".search")].some(name => {
    let fd: number | undefined;
    try {
      fd = openSync(path.join(home, name), "r");
      const head = Buffer.alloc(256);
      const length = readSync(fd, head, 0, head.length, 0);
      return head.toString("utf8", 0, length).trimStart().startsWith(start);
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
}

export class Vault {
  private constructor(private readonly home: string, private readonly key?: Buffer) {}

  static open(home: string, keyFile?: string) {
    let check: string;
    try {
      check = readFileSync(path.join(home, marker), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (keyFile) throw new Error("CERA_KEY_FILE requires an encrypted CERA_HOME.");
      // Without the marker an encrypted home looks like a plain one, and new notes would be stored readable.
      if (holdsCiphertext(home)) throw new Error(`Encrypted home without ${marker}. Restore that file from a backup. Nothing was changed.`);
      return new Vault(home);
    }
    if (!keyFile) throw new Error("Encrypted home requires CERA_KEY_FILE.");
    const key = readFileSync(keyFile);
    if (key.length !== 32) throw new Error("Invalid Cera key file.");
    const vault = new Vault(home, key);
    if (vault.decode(marker, check) !== "Cera vault v1") throw new Error("Invalid vault marker.");
    return vault;
  }

  static async create(home: string, keyFile: string) {
    const key = randomBytes(32);
    const file = await fs.open(keyFile, "wx", 0o600);
    try {
      await file.writeFile(key);
      await file.sync();
    } finally { await file.close(); }
    const vault = new Vault(home, key);
    await vault.mark(home);
    Vault.open(home, keyFile);
  }

  async mark(home: string) {
    if (this.key) await this.write(path.join(home, marker), "Cera vault v1");
  }

  get encrypted() { return !!this.key; }

  encode(label: string, source: string) {
    if (!this.key) {
      // Another process may have encrypted this home since it was opened.
      if (existsSync(path.join(this.home, marker))) throw new Error("This home is encrypted now. Restart Cera with CERA_KEY_FILE.");
      return source;
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(label));
    const data = Buffer.concat([cipher.update(source, "utf8"), cipher.final()]);
    return JSON.stringify(prefix + Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64"));
  }

  decode(label: string, source: string): string {
    if (!this.key) return source;
    try {
      const value = JSON.parse(source);
      if (typeof value !== "string" || !value.startsWith(prefix)) throw new Error();
      const data = Buffer.from(value.slice(prefix.length), "base64");
      if (data.length < 28) throw new Error();
      const decipher = createDecipheriv("aes-256-gcm", this.key, data.subarray(0, 12));
      decipher.setAAD(Buffer.from(label));
      decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      throw new Error("Cera vault authentication failed. Check the key and file integrity.");
    }
  }

  async read(file: string) {
    return this.decode(path.basename(file), await readUtf8(file));
  }

  async write(file: string, data: string) {
    return writeFileAtomic(file, this.encode(path.basename(file), data));
  }
}
