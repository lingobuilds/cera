export type EntryKind = "fact" | "decision" | "next" | "gotcha";

export interface TabletEntry {
  id: string;
  kind: EntryKind;
  rev?: number; // Absent on entries created before per-entry revisions.
  text: string;
  agent: string;
  at: string; // ISO-8601
}

export interface Handoff {
  id: string;
  from: string;
  to: string;
  task: string;
  status: "open" | "done";
  progress?: { owner: string; stage: "received" | "working"; at: string };
  createdAt: string;
  doneAt?: string;
}

export interface ActiveAgentState {
  agent: string;
  note: string;
  at: string;
}

export interface Tablet {
  id: string;
  title: string;
  summary: string;
  slot: number | null; // 1..6 = mounted in console deck; null = shelf
  pinned: boolean;
  sealed: boolean; // manually frozen (0 tokens)
  rev: number;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  lastTouchedAt: string;
  touchCount: number;
  activeAgent: ActiveAgentState | null;
  entries: TabletEntry[];
  handoffs: Handoff[];
}

export type HeatBand = "hot" | "warm" | "cool" | "cold";

export interface TabletView extends Tablet {
  heat: number; // 0..100
  band: HeatBand;
  activeChars: number;
  activeTokens: number;
  archivedCount: number;
}

export interface AgentMetrics {
  reads: number;
  writes: number;
  handoffs: number;
  tokensSent: number;
  tokensSaved: number;
  lastSeen: string;
}

export interface CeraStats {
  mcp?: { calls: number; arguments: number; replies: number };
  warning?: string;
  totalCalls: number;
  ceraTokensSent: number;
  baselineTokensEstimated: number;
  tokensSaved: number;
  savingsPct: number;
  byAgent: Record<string, AgentMetrics>;
  updatedAt: string;
}

export interface ActivityEvent {
  at: string;
  agent: string;
  action: "map" | "open" | "save" | "handoff" | "done" | "seal" | "reheat" | "slot";
  tablet?: string;
  detail: string;
  tokensSent?: number;
  tokensSaved?: number;
}

export interface SaveResult {
  batch?: TabletEntry[];
  duplicate?: boolean;
  tablet: TabletView;
  entry: TabletEntry;
  archivedThisWrite: number;
  resolvedCount: number;
  concurrentUpdates: TabletEntry[];
}

export interface SearchHit {
  tabletId: string;
  tabletTitle: string;
  source: "summary" | "entry" | "archive" | "handoff";
  entryId?: string;
  kind?: EntryKind;
  agent?: string;
  at?: string;
  sealed?: boolean;
  text: string;
  score: number;
}

export interface SearchResult {
  query: string;
  hits: SearchHit[];
  /** Tablets left out because their files are damaged. */
  unreadable: { id: string; error: string }[];
  hasMore: boolean;
  wire: string;
  tokensSent: number;
  tokensSaved: number;
}
