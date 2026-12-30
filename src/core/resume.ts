import { addressedTo, clampText, MAX_SUMMARY_CHARS, taskRoute } from "./format.js";
import type { TabletView, Handoff } from "./types.js";

export interface ResumeState {
  tablet: TabletView;
  profile: string;
}

export function recentProfile(profile: TabletView | null): string {
  if (!profile || profile.sealed) return "";
  const latest = profile.entries.slice(-4).reverse().map(e => clampText(e.text, Infinity));
  const line = clampText(latest.join(" · "), 180);
  // Count a cut preference as left out, so the reader knows the line is not the full text.
  const whole = latest.filter((_, i) => line.startsWith(latest.slice(0, i + 1).join(" · "))).length;
  const hidden = profile.entries.length - whole;
  return line + (hidden ? ` (+${hidden} more: cera_map(q:"profile"))` : "");
}

function taskLine(h: Handoff) {
  return `#${h.id} ${taskRoute(h)}: ${clampText(h.task, 220)}`;
}

function brief({ tablet: t, profile }: ResumeState, agent: string) {
  const lines = [`${t.id} r${t.rev}`];
  if (profile) lines.push("Profile: " + profile);
  const newest = [...t.entries].reverse();
  const seen = new Set<string>();
  if (t.summary) lines.push(t.summary);
  for (const note of [newest[0], newest.find(e => e.kind === "decision"), newest.find(e => e.kind === "next"),
    newest.find(e => e.kind === "gotcha")]) {
    if (!note || seen.has(note.text)) continue;
    seen.add(note.text);
    if (clampText(note.text, MAX_SUMMARY_CHARS) === t.summary && note.kind !== "next" && note.kind !== "gotcha") continue;
    lines.push(`${note.kind}#${note.id} ${clampText(note.text, 110)}`);
  }
  const tasks = t.handoffs.filter(h => h.status === "open" && addressedTo(h, agent));
  const task = tasks.find(h => h.progress) ?? tasks[0];
  if (task) lines.push(taskLine(task) + (tasks.length > 1 ? ` (+${tasks.length - 1} tasks)` : ""));
  if (t.entries.length > seen.size || t.archivedCount) {
    lines.push(`${t.entries.length} notes, ${t.archivedCount} archived`);
  }
  return lines.join("\n");
}

// Comparison only uses a prior read by this agent on this server. Never infer
// completion from a missing task or return an empty diff after a server restart.
export function resumeWire(current: ResumeState, agent: string, since?: number, previous?: ResumeState): string {
  const t = current.tablet;
  if (since === undefined) return brief(current, agent);
  const old = previous?.tablet;
  if (!old || old.rev !== since || old.createdAt !== t.createdAt || t.rev < since) {
    return "RESET · brief\n" + brief(current, agent);
  }
  const changes: string[] = [];
  if (previous.profile !== current.profile) changes.push("Profile: " + (current.profile || "(cleared)"));
  if (t.title !== old.title) changes.push("Title: " + t.title);
  if (t.slot !== old.slot || t.pinned !== old.pinned) changes.push(`Slot ${t.slot ?? "-"} pinned ${t.pinned}`);
  const entries = new Map(old.entries.map(e => [e.id, e]));
  for (const e of t.entries) {
    if (entries.get(e.id)?.text !== e.text || entries.get(e.id)?.kind !== e.kind) {
      changes.push(`+${e.kind}#${e.id} ${e.agent}: ${e.text}`);
    }
    entries.delete(e.id);
  }
  if (old.summary !== t.summary && !changes.some(line => line.endsWith(": " + t.summary))) {
    changes.push("Summary: " + (t.summary || "(cleared)"));
  }
  if (entries.size) changes.push("Off active list: " + [...entries.keys()].join(","));
  if (t.archivedCount !== old.archivedCount) changes.push(`Archive: ${t.archivedCount}`);
  const tasks = new Map(old.handoffs.filter(h => addressedTo(h, agent)).map(h => [h.id, h]));
  for (const h of t.handoffs) {
    if (!addressedTo(h, agent)) continue;
    const before = tasks.get(h.id);
    tasks.delete(h.id);
    if (before && before.status === h.status && taskLine(before) === taskLine(h)) continue;
    changes.push(h.status === "done" ? `Done #${h.id}` : taskLine(h));
  }
  for (const id of tasks.keys()) changes.push(`Removed #${id}`);
  const header = `${t.id} r${t.rev}`;
  if (!changes.length) return header + (t.rev === since ? " unchanged" : " state refreshed");
  const delta = [header, ...changes].join("\n");
  return delta.length <= 1100 ? delta : "RESET · many changes, open for details\n" + brief(current, agent);
}
