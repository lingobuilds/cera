import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const DIST_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../cli.js");

test("doctor reports a memory home or key file that other accounts can access", { skip: process.platform === "win32" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cera-access-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, "plain home");
  await fs.mkdir(home);
  const doctor = async (env: Record<string, string>) => (await execFileAsync(process.execPath, [DIST_CLI, "doctor"], {
    env: { ...process.env, HOME: root, USERPROFILE: root, APPDATA: path.join(root, "AppData"), CERA_KEY_FILE: "", ...env },
  })).stdout;

  // A home made by 0.1.0 or by hand keeps its wider mode. Cera only narrows what it creates.
  await fs.chmod(home, 0o755);
  const open = await doctor({ CERA_HOME: home });
  assert.ok(open.includes(`warning: other accounts can access the memory home (mode 755). Run: chmod -R go-rwx ${JSON.stringify(home)}`));
  assert.equal((await fs.stat(home)).mode & 0o777, 0o755);

  await fs.chmod(home, 0o700);
  assert.ok(!(await doctor({ CERA_HOME: home })).includes("warning: other accounts"));

  const vault = path.join(root, "vault");
  const key = path.join(root, "cera.key");
  await execFileAsync(process.execPath, [DIST_CLI, "encrypt", vault, key], { env: { ...process.env, CERA_HOME: home, CERA_KEY_FILE: "" } });
  assert.ok(!(await doctor({ CERA_HOME: vault, CERA_KEY_FILE: key })).includes("warning: other accounts"));
  await fs.chmod(key, 0o644);
  const copied = await doctor({ CERA_HOME: vault, CERA_KEY_FILE: key });
  assert.ok(copied.includes(`warning: other accounts can access the key file (mode 644). Run: chmod 600 ${JSON.stringify(key)}`));
  assert.ok(!copied.includes("memory home"));
});
