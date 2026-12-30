import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { CeraStore } from "../core/store.js";
import { writeFileAtomic } from "../core/lock.js";
import { estimateTokens, MAX_TABLET_ACTIVE_CHARS, renderTabletWire } from "../core/format.js";
import {
  AgentId,
  getAgentTargets,
  inspectAgents,
  linkAgent,
  unlinkAgent,
  verifyMcpConnection,
} from "../integrator/agents.js";
import { EntryKind } from "../core/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Converting a wrong type would act on something the caller never named. */
function checkBody(body: Record<string, unknown>, types: Record<string, "string" | "number" | "boolean">, required: string[] = []): void {
  for (const [key, type] of Object.entries(types)) {
    const value = body[key];
    if (value === undefined ? required.includes(key) : typeof value !== type && !(key === "slot" && value === null)) {
      throw new Error(`Expected ${key} to be a ${type}.`);
    }
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 512_000) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        const body: unknown = JSON.parse(raw);
        if (!body || typeof body !== "object" || Array.isArray(body)) return reject(new Error("Expected a JSON object"));
        resolve(body as Record<string, unknown>);
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const STATIC_MIME: Record<string, string> = {
  ".woff2": "font/woff2",
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export interface UiServerHandle {
  url: string;
  /** Private link that carries the session in its fragment. Treat it like a password. */
  openUrl: string;
  port: number;
  headers: Record<string, string>;
  close: () => Promise<void>;
}

export interface UiSessionInfo {
  url: string;
  port: number;
  pid: number;
  startedAt: string;
  token: string;
}

const LOCAL_UI_URL_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}\/?$/;

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const SESSION_RE = /^[a-f0-9]{64}$/;
const NONCE_RE = /^[a-f0-9]{32}$/;

/** The page itself is public. Only this link, or the owner-only ui.json, carries the session. */
export function consoleLink(info: { url: string; token: string }): string {
  return `${info.url.replace(/\/$/, "")}/#${info.token}`;
}

function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Lets the CLI recognise its own console without sending the session to whatever owns the port.
function sessionProof(token: string, nonce: string, home: string): string {
  return createHmac("sha256", token).update(nonce + "\n" + normalizePathForCompare(home)).digest("hex");
}

function getUiSessionPath(storeRootDir: string): string {
  return path.join(storeRootDir, "ui.json");
}

async function writeUiSession(storeRootDir: string, info: UiSessionInfo): Promise<void> {
  try {
    await fs.mkdir(storeRootDir, { recursive: true, mode: 0o700 });
    // Replace rather than rewrite, so a file left by an older version cannot keep wider permissions.
    await writeFileAtomic(getUiSessionPath(storeRootDir), JSON.stringify(info, null, 2));
  } catch {
    // Best-effort runtime discovery file; never block server startup.
  }
}

async function removeUiSessionIfOwned(storeRootDir: string, pid: number, port: number): Promise<void> {
  const sessionPath = getUiSessionPath(storeRootDir);
  try {
    const raw = await fs.readFile(sessionPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<UiSessionInfo>;
    if (parsed.pid === pid && parsed.port === port) {
      await fs.unlink(sessionPath);
    }
  } catch {
    // Ignore missing or already-replaced session file.
  }
}

export async function findRunningUiServer(
  storeRootDir: string,
  timeoutMs = 500
): Promise<UiSessionInfo | null> {
  const sessionPath = getUiSessionPath(storeRootDir);
  let parsed: Partial<UiSessionInfo>;
  try {
    const raw = await fs.readFile(sessionPath, "utf8");
    parsed = JSON.parse(raw) as Partial<UiSessionInfo>;
  } catch {
    return null;
  }

  if (
    typeof parsed.url !== "string" ||
    !LOCAL_UI_URL_RE.test(parsed.url) ||
    typeof parsed.port !== "number" ||
    typeof parsed.pid !== "number" ||
    typeof parsed.token !== "string" ||
    !SESSION_RE.test(parsed.token)
  ) {
    await fs.unlink(sessionPath).catch(() => undefined);
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = parsed.url.replace(/\/$/, "");
    const nonce = randomBytes(16).toString("hex");
    const res = await fetch(`${base}/api/proof?nonce=${nonce}`, { signal: controller.signal, redirect: "error" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { proof?: unknown };
    if (!sameSecret(data.proof, sessionProof(parsed.token, nonce, storeRootDir))) {
      throw new Error("Unverified console");
    }
    return {
      url: parsed.url.replace(/\/$/, ""),
      port: parsed.port,
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      token: parsed.token,
    };
  } catch {
    await fs.unlink(sessionPath).catch(() => undefined);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function openInBrowser(url: string): boolean {
  // A console link is a local console URL plus the session fragment. Nothing else is opened.
  if (!LOCAL_UI_URL_RE.test(url.replace(/#[a-f0-9]{64}$/, ""))) return false;
  try {
    let child;
    if (process.platform === "win32") {
      child = spawn("cmd.exe", ["/c", "start", "", url], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
    } else if (process.platform === "darwin") {
      // Other accounts can read process arguments. Pass the private link on stdin instead.
      child = spawn("osascript", [], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(`open location "${url}"\n`);
    } else {
      child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
    }
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

// Fetch blocks these ports even on loopback. Windows can allocate them for listen(0).
const BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161,
  179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563,
  587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060,
  5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

export async function listenForBrowser(server: http.Server, host: string, preferred: number): Promise<number> {
  // Use the dynamic/private range when the requested port is blocked, occupied or unspecified.
  for (let attempt = 0; ; attempt++) {
    const port = attempt === 0 && preferred !== 0 && !BLOCKED_PORTS.has(preferred)
      ? preferred : randomInt(49152, 65536);
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => { server.off("listening", ready); reject(error); };
        const ready = () => { server.off("error", failed); resolve(); };
        server.once("error", failed);
        server.once("listening", ready);
        server.listen(port, host);
      });
      return port;
    } catch (error) {
      if (attempt >= 16 || !["EADDRINUSE", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
}

export async function startUiServer(opts: {
  store: CeraStore;
  cliEntryAbsPath: string;
  port?: number;
  host?: string;
  agentHome?: string;
  agentEnv?: NodeJS.ProcessEnv;
}): Promise<UiServerHandle> {
  const host = opts.host || "127.0.0.1";
  const urlHost = host.includes(":") ? `[${host}]` : host;
  const desiredPort = opts.port ?? 4173;
  const publicDir = path.resolve(__dirname, "../../public");
  const indexHtmlPath = path.join(publicDir, "index.html");

  const session = randomBytes(32).toString("hex");
  let verifying = false;
  const server = http.createServer(async (req, res) => {
    try {
      // Both names lead to this computer. Any other Host means DNS rebinding.
      const authority = [urlHost, "localhost"].map(name => `${name}:${req.socket.localPort}`)
        .find(name => name === req.headers.host?.toLowerCase());
      if (!authority || (req.headers.origin !== undefined && req.headers.origin.toLowerCase() !== `http://${authority}`)) {
        return sendJson(res, 403, { error: "Invalid console origin" });
      }
      res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const urlObj = new URL(req.url || "/", `http://${urlHost}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (method === "GET" && pathname === "/api/proof") {
        const nonce = urlObj.searchParams.get("nonce") ?? "";
        if (!NONCE_RE.test(nonce)) return sendJson(res, 400, { error: "Invalid nonce" });
        return sendJson(res, 200, { proof: sessionProof(session, nonce, opts.store.rootDir) });
      }

      if (pathname.startsWith("/api/")) {
        if (!sameSecret(req.headers["x-cera-session"], session)) {
          return sendJson(res, 403, { error: "Console session missing or expired. Run 'cera ui' to open the console." });
        }
        if (method !== "GET" && req.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json") {
          return sendJson(res, 415, { error: "Expected application/json" });
        }
      }
      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = await fs.readFile(indexHtmlPath, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        // Never embed the session here. Any local program or account can request this page.
        res.end(html);
        return;
      }

      if (method === "GET" && !pathname.startsWith("/api/")) {
        const safeRel = pathname.replace(/^\/+/, "");
        const candidate = path.resolve(publicDir, safeRel);
        const relCheck = path.relative(publicDir, candidate);
        const ext = path.extname(candidate).toLowerCase();
        if (
          !relCheck.startsWith("..") &&
          !path.isAbsolute(relCheck) &&
          STATIC_MIME[ext]
        ) {
          try {
            const content = await fs.readFile(candidate);
            res.writeHead(200, {
              "Content-Type": STATIC_MIME[ext],
              "Cache-Control": "no-store",
            });
            res.end(content);
            return;
          } catch {
            // fall through to 404
          }
        }
      }

      if (method === "GET" && pathname === "/api/search") {
        const query = urlObj.searchParams.get("q")?.trim();
        if (!query) throw new Error("Missing search query.");
        const page = Number(urlObj.searchParams.get("page") ?? 1);
        const { hits, hasMore, unreadable } = await opts.store.searchMemory(query, { page, limit: 20, recordUsage: false });
        return sendJson(res, 200, { hits, hasMore, unreadable });
      }

      if (method === "GET" && pathname === "/api/state") {
        const activityLimit = Number(urlObj.searchParams.get("activity") || 25);
        if (!Number.isSafeInteger(activityLimit) || activityLimit < 1) throw new Error("Invalid activity limit.");
        const [{ tablets, unreadable }, stats, activity, agents] = await Promise.all([
          opts.store.inspectTablets(),
          opts.store.getStats(),
          opts.store.getActivity(activityLimit + 1),
          inspectAgents(opts.agentHome, opts.agentEnv),
        ]);
        sendJson(res, 200, {
          home: opts.store.rootDir,
          activeCharLimit: MAX_TABLET_ACTIVE_CHARS,
          tablets,
          unreadable,
          stats,
          activity: activity.slice(0, activityLimit),
          moreActivity: activity.length > activityLimit,
          agents,
        });
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/tablets/")) {
        const id = decodeURIComponent(pathname.slice("/api/tablets/".length));
        const limit = Number(urlObj.searchParams.get("archive") || 30);
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("Invalid archive size.");
        const snapshot = await opts.store.getTabletWithArchive(id, limit);
        if (!snapshot) return sendJson(res, 404, { error: "Not found" });
        const { tablet, archive } = snapshot;
        const wire = renderTabletWire(tablet);
        sendJson(res, 200, {
          tablet,
          archive,
          wire,
          wireTokens: estimateTokens(wire),
        });
        return;
      }

      if (method === "POST" && pathname === "/api/save") {
        const body = await readJsonBody(req);
        checkBody(body, {
          tablet: "string", text: "string", kind: "string", agent: "string", title: "string", summary: "string", slot: "number",
          createOnly: "boolean", requireOpen: "boolean",
        }, ["tablet", "text"]);
        const resSave = await opts.store.saveEntry({
          coalesceRetry: body.requireOpen === true,
          createOnly: body.createOnly === true,
          requireOpen: body.requireOpen === true,
          tablet: String(body.tablet || ""),
          text: String(body.text || ""),
          kind: (body.kind as EntryKind) || "fact",
          agent: String(body.agent || "console"),
          title: typeof body.title === "string" ? body.title : undefined,
          summary: typeof body.summary === "string" ? body.summary : undefined,
          slot: body.slot === null || typeof body.slot === "number" ? body.slot : undefined,
        });
        sendJson(res, 200, resSave);
        return;
      }

      if (method === "POST" && pathname === "/api/handoff") {
        const body = await readJsonBody(req);
        checkBody(body, {
          tablet: "string", doneId: "string", task: "string", from: "string", to: "string", requireOpen: "boolean",
        }, body.doneId ? ["tablet"] : ["tablet", "task"]);
        if (typeof body.doneId === "string" && body.doneId) {
          const updated = await opts.store.completeHandoff({
            tablet: String(body.tablet || ""),
            handoffId: body.doneId,
            agent: "console", consoleOverride: true,
          });
          if (!updated) return sendJson(res, 404, { error: "Handoff not found" });
          sendJson(res, 200, { tablet: updated });
          return;
        }
        const created = await opts.store.addHandoff({
          tablet: String(body.tablet || ""),
          from: String(body.from || "console"),
          requireOpen: body.requireOpen === true,
          to: String(body.to || "any"),
          task: String(body.task || ""),
        });
        sendJson(res, 200, created);
        return;
      }

      if (method === "POST" && pathname === "/api/tablet/state") {
        const body = await readJsonBody(req);
        checkBody(body, {
          id: "string", slot: "number", pinned: "boolean", sealed: "boolean", reheat: "boolean",
          resolveNext: "string", title: "string", summary: "string",
        }, ["id"]);
        const id = String(body.id || "");
        const updated = await opts.store.updateTabletState(id, {
          slot: body.slot === null || typeof body.slot === "number" ? body.slot : undefined,
          pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
          sealed: typeof body.sealed === "boolean" ? body.sealed : undefined,
          reheat: Boolean(body.reheat),
          resolveNext: typeof body.resolveNext === "string" ? body.resolveNext : undefined,
          title: typeof body.title === "string" ? body.title : undefined,
          summary: typeof body.summary === "string" ? body.summary : undefined,
        });
        if (!updated) return sendJson(res, 404, { error: "Tablet not found" });
        sendJson(res, 200, { tablet: updated });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/tablets/")) {
        const id = decodeURIComponent(pathname.slice("/api/tablets/".length));
        const ok = await opts.store.deleteTablet(id);
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      if (method === "POST" && pathname === "/api/agents/toggle") {
        const body = await readJsonBody(req);
        checkBody(body, { id: "string", enable: "boolean" }, ["id", "enable"]);
        const id = String(body.id || "");
        const enable = Boolean(body.enable);
        const allTargets = getAgentTargets(opts.agentHome, opts.agentEnv);
        const target = allTargets.find((t) => t.id === id);
        if (!target) return sendJson(res, 404, { error: "Unknown agent" });
        if (enable) {
          await linkAgent(target, opts.cliEntryAbsPath);
        } else {
          await unlinkAgent(target, { sharedTargets: allTargets });
        }
        sendJson(res, 200, { agents: await inspectAgents(opts.agentHome, opts.agentEnv) });
        return;
      }

      if (method === "POST" && pathname === "/api/agents/link-all") {
        const statuses = await inspectAgents(opts.agentHome, opts.agentEnv);
        const targets = getAgentTargets(opts.agentHome, opts.agentEnv);
        const errors: { id: string; label: string; error: string }[] = [];
        for (const s of statuses) {
          const t = targets.find((x) => x.id === s.id);
          if (!t || !s.detected || s.linked) continue;
          try {
            await linkAgent(t, opts.cliEntryAbsPath);
          } catch (error) {
            errors.push({ id: t.id, label: t.label, error: error instanceof Error ? error.message : String(error) });
          }
        }
        sendJson(res, 200, { agents: await inspectAgents(opts.agentHome, opts.agentEnv), errors });
        return;
      }

      if (method === "POST" && pathname === "/api/agents/verify") {
        const body = await readJsonBody(req);
        checkBody(body, { id: "string" });
        const rawId = typeof body.id === "string" ? body.id.trim() : "";
        let agentId: AgentId | undefined;
        if (rawId) {
          const target = getAgentTargets(opts.agentHome, opts.agentEnv).find((t) => t.id === rawId);
          if (!target) return sendJson(res, 404, { error: "Unknown agent" });
          agentId = target.id;
        }
        if (verifying) return sendJson(res, 429, { error: "Verification already running" });
        verifying = true;
        const report = await verifyMcpConnection({
          agentId,
          cliEntryAbsPath: opts.cliEntryAbsPath,
          home: opts.agentHome,
          env: opts.agentEnv,
        }).finally(() => { verifying = false; });
        sendJson(res, 200, report);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: msg });
    }
  });

  const actualPort = await listenForBrowser(server, host, desiredPort);
  const url = `http://${urlHost}:${actualPort}`;
  await writeUiSession(opts.store.rootDir, {
    url,
    port: actualPort,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token: session,
  });

  let closed = false;
  return {
    url,
    openUrl: consoleLink({ url, token: session }),
    port: actualPort,
    headers: { "X-Cera-Session": session, "Content-Type": "application/json" },
    close: async () => {
      if (closed) return;
      closed = true;
      await removeUiSessionIfOwned(opts.store.rootDir, process.pid, actualPort);
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
