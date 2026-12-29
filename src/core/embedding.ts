import { execFile } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const worker = fileURLToPath(new URL("../../scripts/embed.py", import.meta.url));

export function similarities(home: string | null, query: string, texts: string[]): Promise<number[]> {
  const root = process.env.CERA_MODEL_DIR || path.join(homedir(), ".cache", "cera", "minilm");
  const python = path.join(root, "env", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
  return new Promise((resolve, reject) => {
    const proc = execFile(python, ["-I", "-X", "utf8", worker, root, home ? path.join(home, "minilm-v1.sqlite") : ":memory:"],
      { windowsHide: true, timeout: 45000, maxBuffer: 4096 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try {
          const scores = JSON.parse(stdout);
          if (!Array.isArray(scores) || scores.length !== texts.length || !scores.every(Number.isFinite)) {
            throw new Error("Invalid local scores.");
          }
          resolve(scores);
        } catch (err) { reject(err); }
      });
    proc.stdin?.on("error", reject);
    proc.stdin?.end(JSON.stringify([query, ...texts]));
  });
}
