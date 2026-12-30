import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { CeraStore } from "../core/store.js";
import { entryPreview, renderTabletWire, sameAgent } from "../core/format.js";

// Sent once per session. Reaches clients that have no managed rule file, so keep it short.
const INSTRUCTIONS =
  "Shared project memory. Start with cera_map(agent,tablet). After key decisions or milestones, and before stopping, cera_save one concise line.";

/**
 * Ultra-lightweight MCP server (4 compact tools).
 */
export function createCeraMcpServer(store = new CeraStore(), lite = false, identity?: string): McpServer {
  const server = new McpServer(
    { name: "cera", version: "0.1.2" },
    { instructions: lite ? `${INSTRUCTIONS} First call cera_map(full:true) to enable cera_save.` : INSTRUCTIONS }
  );

  function caller(value?: string) {
    const name = value?.trim().toLowerCase();
    const bound = identity?.trim().toLowerCase();
    if (name === "console" || bound === "console") throw new Error("Reserved console identity.");
    if (bound && name && !sameAgent(name, bound)) throw new Error("This MCP session belongs to " + bound);
    return bound || name;
  }

  async function reply(args: object, text: string) {
    // A metrics failure must never make an already committed write look retryable.
    await store.recordMcpPayload(args, text).catch(() => console.warn("MCP token count unavailable."));
    return { content: [{ type: "text" as const, text }] };
  }

  server.tool(
    "cera_map",
    "q: search, ~semantic, IDs or @watch. since: rev. full: enable tools.",
    {
      agent: z.string().optional(),
      q: z.union([z.string(), z.array(z.string())]).optional(),
      tablet: z.string().optional(),
      since: z.number().int().nonnegative().optional(),
      cold: z.boolean().optional(),
      full: z.boolean().optional(),
      page: z.number().int().positive().optional(),
    },
    async args => {
      const agent = caller(args.agent);
      const { q, cold, page, tablet, since } = args;
      if (Array.isArray(q) || (q && /^@[\w-]{12}$/.test(q) && agent)) {
        if (page || cold || args.full) throw new Error("Use tablet and note IDs only, optionally agent/since.");
        return reply(args, await store.readNotes(tablet, q, agent, since));
      }
      if (args.full) {
        for (const tool of extraTools) if (!tool.enabled) tool.enable();
        if (tablet === undefined && !q && page === undefined && !cold && since === undefined) {
          return reply(args, "Enabled cera_open, cera_save, cera_handoff. Refresh tools/list.");
        }
      }
      if (since !== undefined && (tablet === undefined || q?.trim())) throw new Error("Use since with a tablet brief.");
      if (tablet !== undefined && !q?.trim()) {
        if (page && page > 1) throw new Error("Use page with the index or a search.");
        return reply(args, await store.resumeTablet(tablet, { agent, since }));
      }
      const res = q?.trim()
        ? await store.searchMemory(q, { agent, page, tablet })
        : await store.getMap({ agent, includeCold: cold, page });
      return reply(args, res.wire);
    }
  );

  const open = server.tool(
    "cera_open",
    "Open and unseal.",
    {
      tablet: z.string(),
      agent: z.string().optional(),
      archive: z.boolean().optional(),
    },
    async args => {
      const agent = caller(args.agent);
      const { tablet, archive } = args;
      const res = await store.openTablet(tablet, { agent, includeArchive: archive });
      return reply(args, res?.wire ?? `Tablet '${tablet}' not found. Use cera_save to create it.`);
    }
  );

  const save = server.tool(
    "cera_save",
    "Append 1–128 notes.",
    {
      tablet: z.string(),
      text: z.union([z.string(), z.array(z.string())]),
      kind: z.enum(["fact", "decision", "next", "gotcha"]).optional(),
      agent: z.string().optional(),
      summary: z.string().optional(),
      rev: z.number().optional(),
      resolveId: z.string().optional().describe("Archive IDs"),
    },
    async args => {
      const agent = caller(args.agent);
      const { tablet, text, kind, summary, rev, resolveId } = args;
      const resolveIds = resolveId
        ? resolveId.split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      const res = await store.saveEntry({
        coalesceRetry: !!agent,
        tablet,
        text,
        kind,
        agent,
        summary,
        expectedRev: rev,
        resolveIds,
      });

      const metaParts: string[] = [];
      if (res.duplicate) metaParts.push("already saved");
      if (res.resolvedCount > 0) metaParts.push(`resolved ${res.resolvedCount}`);
      if (res.archivedThisWrite > 0) metaParts.push(`cooled ${res.archivedThisWrite}`);
      const meta = metaParts.length ? " (" + metaParts.join(", ") + ")" : "";
      const refs = res.batch ? res.batch.map(e => e.id).join(" ") : `${res.tablet.id}#${res.entry.id}`;
      const lines = [`SAVED ${res.tablet.id} rev:${res.tablet.rev}${meta} ${refs}`];
      if (res.olderId) lines.push(`OLDER TABLET ${res.olderId} may hold earlier notes under this name.`);
      if (res.unresolvedIds) lines.push("NOT RESOLVED (not active here): " + res.unresolvedIds.join(", "));
      if (res.concurrentUpdates.length > 0) {
        lines.push("CONCURRENT UPDATES FROM OTHER AGENTS:");
        for (const u of res.concurrentUpdates) {
          lines.push(`+ [${u.id}|${u.kind}|${u.agent}] ${entryPreview(u.text)}`);
        }
      }
      return reply(args, lines.join("\n"));
    }
  );

  const handoff = server.tool(
    "cera_handoff",
    "Send/list tasks, doneId or claim via stage.",
    {
      tablet: z.string(),
      from: z.string().optional(),
      to: z.string().optional(),
      task: z.string().optional(),
      doneId: z.string().optional(),
      id: z.string().optional(),
      stage: z.enum(["received", "working", "release"]).optional(),
    },
    async args => {
      const from = caller(args.from);
      const { tablet, to, task, doneId, stage, id } = args;
      if (stage !== undefined || id !== undefined) {
        if (!stage || !id || !from || task || doneId || to) throw new Error("Use tablet, id, stage and from together.");
        const view = await store.setHandoffProgress({ tablet, handoffId: id, agent: from, stage });
        return reply(args, `${stage} #${id} on ${view.id} r${view.rev}`);
      }
      if (doneId) {
        const updated = await store.completeHandoff({ tablet, handoffId: doneId, agent: from });
        if (!updated) {
          return reply(args, `Handoff #${doneId} not found on '${tablet}'.`);
        }
        return reply(args, `DONE handoff #${doneId.slice(doneId.indexOf("#") + 1)} on ${updated.id} (rev:${updated.rev})`);
      }
      if (!task) {
        const view = await store.getTablet(tablet);
        return reply(args, view ? renderTabletWire(view, { allTasks: true }) : `Tablet '${tablet}' not found.`);
      }
      const res = await store.addHandoff({
        tablet,
        from: from || "agent",
        to: to || "any",
        task,
      });
      return reply(args, `HANDOFF #${res.handoff.id} on ${res.tablet.id}: ${res.handoff.from} -> ${res.handoff.to}: ${res.handoff.task}`);
    }
  );

  const extraTools = [open, save, handoff];
  if (lite) for (const tool of extraTools) tool.disable();
  return server;
}

export async function runMcpStdio(store = new CeraStore(), lite = false, identity?: string): Promise<void> {
  const server = createCeraMcpServer(store, lite, identity);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
