import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "./lock.js";

const marker = "cera-vault.json";
const prefix = "cera:v1:";

export class Vault {
  private constructor(private readonly key?: Buffer) {}

  static open(home: string, keyFile?: string) {
    let check: string;
    try {
      check = readFileSync(path.join(home, marker), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (keyFile) throw new Error("CERA_KEY_FILE requires an encrypted CERA_HOME.");
      return new Vault();
    }
    if (!keyFile) throw new Error("Encrypted home requires CERA_KEY_FILE.");
    const key = readFileSync(keyFile);
    if (key.length !== 32) throw new Error("Invalid Cera key file.");
    const vault = new Vault(key);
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
    const vault = new Vault(key);
    await vault.mark(home);
    Vault.open(home, keyFile);
  }

  async mark(home: string) {
    if (this.key) await this.write(path.join(home, marker), "Cera vault v1");
  }

  get encrypted() { return !!this.key; }

  encode(label: string, source: string) {
    if (!this.key) return source;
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
    return this.decode(path.basename(file), await fs.readFile(file, "utf8"));
  }

  async write(file: string, data: string) {
    return writeFileAtomic(file, this.encode(path.basename(file), data));
  }
}
