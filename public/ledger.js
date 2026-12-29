import { $, esc, relTime, keepFocus } from "./shared.js";
import { AGENT_GLYPHS } from "./orbit.js";

const LABELS = {
  map: "Checked map", open: "Opened", save: "Saved", handoff: "Task",
  done: "Completed", seal: "Sealed", reheat: "Reheated", slot: "Moved",
};

const AGENT_NAMES = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  antigravity: "Antigravity",
  "gemini-cli": "Gemini CLI",
  windsurf: "Windsurf",
  console: "Console",
  cli: "CLI",
};

const BEAM_HALF = 154;
const PIVOT_Y = -78;

let engraved = false;
let displayedPct = null;
let pctFrame = 0;

// Real damped spring-pendulum physics state for the Roman Libra
const phys = {
  angle: 0,
  target: 0,
  vel: 0,
  sway: 0,
  swayVel: 0,
  running: false,
  lastTime: 0,
  rafId: 0,
};

function engraveLibraBackdrop() {
  if (engraved) return;
  const root = $("libraEngraving");
  if (!root) return;
  engraved = true;

  // Delicate brass plumb-arc centered at fulcrum (0, PIVOT_Y), spanning -24° to +24°
  const ticks = [];
  for (let d = -24; d <= 24; d += 3) {
    const major = d % 12 === 0;
    const len = major ? 7.5 : 4;
    const op = major ? 0.68 : 0.34;
    ticks.push(
      `<line x1="0" y1="-58" x2="0" y2="${-58 + len}" stroke-width="${major ? 1.15 : 0.75}" opacity="${op}" transform="rotate(${d})"/>`
    );
  }

  // Whisper-quiet neoclassical celestial arch framing the scale (ties visually to the Astrolabe)
  root.innerHTML = `
    <g fill="none" stroke="currentColor" stroke-width=".75">
      <path d="M -185 110 A 196 196 0 0 1 185 110" opacity=".20" stroke-dasharray="2 6"/>
      <path d="M -154 68 A 164 164 0 0 1 154 68" opacity=".13"/>
      <g transform="translate(0,${PIVOT_Y})">
        <path d="M -25.4 -52.1 A 58 58 0 0 1 25.4 -52.1" opacity=".52"/>
        <path d="M -22.8 -46.7 A 52 52 0 0 1 22.8 -46.7" opacity=".26" stroke-dasharray="1.5 4"/>
        <path d="M 0 -67 l 2.8 5.2 l -2.8 5.2 l -2.8 -5.2 Z" fill="currentColor" opacity=".5"/>
        ${ticks.join("")}
      </g>
    </g>`;
}

function applyLibraPose(angleDeg, panSwayDeg) {
  const beam = $("libraBeam");
  const leftPan = $("libraLeftPan");
  const rightPan = $("libraRightPan");
  if (!beam || !leftPan || !rightPan) return;

  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Exact world coordinates of the left & right beam hooks
  const lx = (-BEAM_HALF * cos).toFixed(2);
  const ly = (PIVOT_Y - BEAM_HALF * sin).toFixed(2);
  const rx = (BEAM_HALF * cos).toFixed(2);
  const ry = (PIVOT_Y + BEAM_HALF * sin).toFixed(2);

  beam.setAttribute("transform", `translate(0,${PIVOT_Y}) rotate(${angleDeg.toFixed(3)})`);
  leftPan.setAttribute("transform", `translate(${lx},${ly}) rotate(${panSwayDeg.toFixed(3)})`);
  rightPan.setAttribute("transform", `translate(${rx},${ry}) rotate(${panSwayDeg.toFixed(3)})`);
}

function stepPhysics(now) {
  if (document.body.dataset.view !== "ledger" || document.hidden) {
    phys.running = false;
    return;
  }

  const dt = Math.min(0.04, phys.lastTime ? (now - phys.lastTime) / 1000 : 0.016);
  phys.lastTime = now;

  // Whisper-soft living equilibrium breath (±0.42° gentle suspension drift)
  const breath = Math.sin(now / 1550) * 0.42;
  const goal = phys.target + breath;

  // Damped harmonic spring for beam tilt
  const k = 28;
  const c = 5.4;
  const acc = (goal - phys.angle) * k - phys.vel * c;
  phys.vel += acc * dt;
  phys.angle += phys.vel * dt;

  // Secondary hanging-pan pendulum lag when beam accelerates
  const swayAcc = (-phys.vel * 0.34 - phys.sway) * 34 - phys.swayVel * 6.2;
  phys.swayVel += swayAcc * dt;
  phys.sway += phys.swayVel * dt;

  applyLibraPose(phys.angle, phys.sway);
  phys.rafId = requestAnimationFrame(stepPhysics);
}

function setLibraTarget(pct, kick = false) {
  // Negative angle = left side sinks heavy (Classic raw memory), right side rises light (Cera)
  const targetDeg = -(Math.max(0, Math.min(100, pct)) / 100) * 19.2;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  phys.target = targetDeg;

  if (reduced) {
    cancelAnimationFrame(phys.rafId);
    phys.running = false;
    phys.angle = targetDeg;
    phys.vel = 0;
    phys.sway = 0;
    applyLibraPose(targetDeg, 0);
    return;
  }

  if (kick) {
    // Gentle impulse so switching agents or opening Usage gives an unmistakable tactile weigh-in
    phys.vel += (targetDeg - phys.angle) * 0.65 || -6;
  }

  if (!phys.running) {
    phys.running = true;
    phys.lastTime = 0;
    phys.rafId = requestAnimationFrame(stepPhysics);
  }
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && document.body.dataset.view === "ledger" && !phys.running) {
    setLibraTarget((-phys.target / 19.2) * 100, false);
  }
});

function renderHeavyStack(pct, hasData) {
  const el = $("libraHeavyStack");
  if (!el) return;
  // Number of heavy dark parchment/stone slabs reflects relative weight (3–6 slabs)
  const count = !hasData ? 1 : pct >= 85 ? 5 : pct >= 65 ? 4 : pct >= 40 ? 3 : 2;
  const slabs = [];
  for (let i = 0; i < count; i++) {
    const w = 52 - i * 3;
    const x = -w / 2 + (i % 2 === 0 ? -0.8 : 0.8);
    const y = 76 - i * 9.5;
    slabs.push(
      `<g transform="translate(${x.toFixed(1)},${y.toFixed(1)})">
        <rect width="${w}" height="8.5" rx="2.4" fill="url(#obsidianSlab)" stroke="rgba(213,178,114,0.34)" stroke-width="0.7"/>
        <line x1="6" y1="4.2" x2="${w - 10}" y2="4.2" stroke="rgba(255,248,230,0.22)" stroke-width="0.8" stroke-linecap="round"/>
      </g>`
    );
  }
  el.innerHTML = slabs.join("");
}

function animatePct(el, targetPct, hasData) {
  cancelAnimationFrame(pctFrame);
  if (!hasData) {
    displayedPct = null;
    el.textContent = "—";
    return;
  }
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    displayedPct = targetPct;
    el.textContent = `${targetPct.toFixed(1)}%`;
    return;
  }
  const from = displayedPct ?? 0;
  const start = performance.now();
  const dur = 640;
  const step = now => {
    const t = Math.min(1, (now - start) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    const val = from + (targetPct - from) * eased;
    displayedPct = val;
    el.textContent = `${val.toFixed(1)}%`;
    if (t < 1) pctFrame = requestAnimationFrame(step);
    else displayedPct = targetPct;
  };
  pctFrame = requestAnimationFrame(step);
}

function cleanDetail(a) {
  let d = String(a.detail || "").trim();
  if (!d) return "";
  d = d.replace(/^\[(decision|fact|next|gotcha)\]\s*/i, "");
  d = d.replace(/^[a-z0-9_-]+\s*->\s*([a-z0-9_-]+):\s*/i, (_, to) => `→ ${to} · `);
  d = d.replace(/\s*->\s*/g, " → ");
  return d;
}

function compactNum(v) {
  if (v >= 100000) return `${(v / 1000).toFixed(0)}k`;
  if (v >= 10000) return `${(v / 1000).toFixed(1)}k`;
  return v.toLocaleString("en-US");
}

function agentLabel(id, agentsList) {
  const known = agentsList?.find(a => a.id === id);
  if (known) return known.label;
  return AGENT_NAMES[id] || id;
}

function getAgentBreakdowns(stats, agentsList) {
  const byAgent = stats?.byAgent || {};
  return Object.entries(byAgent)
    .map(([id, s]) => {
      const sent = Number(s?.tokensSent || 0);
      const saved = Number(s?.tokensSaved || 0);
      const baseline = sent + saved;
      const calls = Number(s?.reads || 0) + Number(s?.writes || 0) + Number(s?.handoffs || 0);
      const pct = baseline > 0 ? (100 * saved) / baseline : 0;
      return { id, label: agentLabel(id, agentsList), sent, saved, baseline, calls, pct };
    })
    .filter(a => a.baseline > 0)
    .sort((a, b) => b.saved - a.saved);
}

export function renderLedger(appState, openTablet, { enterKick = false } = {}) {
  engraveLibraBackdrop();

  const { stats, tablets, activity, agents } = appState.data;
  const num = v => v.toLocaleString("en-US");
  const meter = $("mcpMeter");
  meter.hidden = !stats.mcp || (appState.usageAgentFilter && appState.usageAgentFilter !== "all");
  if (stats.mcp) {
    meter.textContent = `Measured MCP · o200k_base · ${num(stats.mcp.arguments)} argument + ${num(stats.mcp.replies)} reply tokens`;
  }
  const breakdowns = getAgentBreakdowns(stats, agents);
  const filter = appState.usageAgentFilter || "all";
  const activeAgent = filter !== "all" ? breakdowns.find(a => a.id === filter) : null;
  if (filter !== "all" && !activeAgent) appState.usageAgentFilter = "all";

  const sent = activeAgent ? activeAgent.sent : stats.ceraTokensSent;
  const saved = activeAgent ? activeAgent.saved : stats.tokensSaved;
  const baseline = activeAgent ? activeAgent.baseline : (stats.baselineTokensEstimated || sent + saved);
  const calls = activeAgent ? activeAgent.calls : Object.values(stats.byAgent).reduce(
    (total, s) => total + s.reads + s.writes + s.handoffs, 0
  );
  const pct = baseline > 0 ? Math.max(0, Math.min(100, (100 * saved) / baseline)) : 0;

  const onLedger = document.body.dataset.view === "ledger";
  const isFirst = displayedPct === null && baseline > 0;
  $("libraScopeLabel").textContent = activeAgent ? activeAgent.label.toUpperCase() : "ALL AGENTS";
  if (onLedger) animatePct($("saveRate"), pct, baseline > 0);
  else if (baseline > 0) $("saveRate").textContent = `${pct.toFixed(1)}%`;

  const multEl = $("libraMultiplier");
  if (baseline > 0 && sent > 0) {
    const ratio = baseline / sent;
    multEl.textContent = `${ratio >= 10 ? ratio.toFixed(0) : ratio.toFixed(1)}× lighter`;
  } else {
    multEl.textContent = "saved";
  }

  $("savings").textContent = baseline ? compactNum(saved) : "—";
  $("sent").textContent = baseline ? compactNum(sent) : "—";
  $("usageCalls").textContent = calls ? calls.toLocaleString("en-US") : "—";

  // Pan labels: Heavy Classic baseline vs Feather-light Cera sent
  $("libraClassicTok").textContent = baseline ? `${compactNum(baseline)} tok` : "—";
  $("libraCeraTok").textContent = baseline ? `${compactNum(sent)} tok` : "—";
  renderHeavyStack(pct, baseline > 0);

  if (onLedger) {
    if (enterKick) {
      // Gentle lateral-arrival momentum as the Libra glides into view!
      phys.vel += 14;
    }
    setLibraTarget(pct, isFirst || enterKick);
  } else {
    // Keep resting pose hydrated while off-screen so it looks balanced during the glide
    const restDeg = -(pct / 100) * 19.2;
    phys.target = restDeg;
    phys.angle = restDeg;
    applyLibraPose(restDeg, 0);
  }

  // Clicking the scale cycles through All -> Agent 1 -> Agent 2 -> All (and gently tips the beam)
  const stage = $("libraStage");
  if (stage) {
    const cycle = () => {
      if (breakdowns.length < 1) {
        phys.vel -= 12;
        setLibraTarget(pct, false);
        return;
      }
      const order = ["all", ...breakdowns.map(b => b.id)];
      const idx = order.indexOf(appState.usageAgentFilter || "all");
      appState.usageAgentFilter = order[(idx + 1) % order.length];
      phys.vel += 14;
      renderLedger(appState, openTablet);
    };
    stage.onclick = cycle;
    stage.onkeydown = e => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        cycle();
      }
    };
  }

  // Interactive Agent Filter Chips
  const chipsEl = $("usageAgentChips");
  if (chipsEl) {
    if (breakdowns.length >= 2) {
      chipsEl.classList.remove("hidden");
      const allBase = stats.baselineTokensEstimated || stats.ceraTokensSent + stats.tokensSaved;
      const allPct = allBase ? (100 * stats.tokensSaved) / allBase : 0;
      const chips = [
        `<button type="button" class="ca-chip ${!activeAgent ? "active" : ""}" data-usage-agent="all">
          <span class="ca-chip-dot" aria-hidden="true"></span>
          <span>All</span>
          <span class="ca-chip-pct">${allPct.toFixed(0)}%</span>
        </button>`,
        ...breakdowns.map(a => {
          const g = AGENT_GLYPHS[a.id];
          return `<button type="button" class="ca-chip ${activeAgent?.id === a.id ? "active" : ""}" data-usage-agent="${esc(a.id)}">
            ${g ? `<span class="ca-chip-glyph" aria-hidden="true">${g}</span>` : `<span class="ca-chip-dot" aria-hidden="true"></span>`}
            <span>${esc(a.label)}</span>
            <span class="ca-chip-pct">${a.pct.toFixed(0)}%</span>
          </button>`;
        }),
      ];
      chipsEl.innerHTML = chips.join("");
      chipsEl.querySelectorAll("[data-usage-agent]").forEach(btn => {
        btn.addEventListener("click", () => {
          if (appState.usageAgentFilter === btn.dataset.usageAgent) return;
          appState.usageAgentFilter = btn.dataset.usageAgent;
          phys.vel += 16;
          keepFocus(() => renderLedger(appState, openTablet));
        });
      });
    } else {
      chipsEl.classList.add("hidden");
      chipsEl.innerHTML = "";
    }
  }

  // Update floating Usage Activity pill (twin of Agents pill)
  const filteredActivity = activeAgent
    ? activity.filter(a => a.agent === activeAgent.id)
    : activity;
  const latest = filteredActivity[0];
  const countEl = $("usageActivityCount");
  const btn = $("btnOpenActivity");
  if (countEl) countEl.textContent = String(filteredActivity.length);
  if (btn) btn.disabled = activity.length === 0;
  $("activitySheetCount").textContent = `${activeAgent?.label || "All"} · ${filteredActivity.length} of last ${activity.length}`;

  const dot = $("usageLatestDot");
  if (latest) {
    const tablet = tablets.find(t => t.id === latest.tablet);
    const verb = LABELS[latest.action] || latest.action;
    $("usageLatestTitle").textContent = tablet ? `${verb} ${tablet.title}` : verb;
    const subParts = [latest.agent];
    if (latest.tokensSaved) subParts.push(`~${num(latest.tokensSaved)} saved`);
    subParts.push(relTime(latest.at));
    $("usageLatestSub").textContent = subParts.join(" · ");
    if (dot) dot.className = `ub-dot ${latest.action}`;
  } else {
    $("usageLatestTitle").textContent = activeAgent ? "No recent events" : "No activity yet";
    $("usageLatestSub").textContent = activeAgent?.label || "Waiting for agent calls";
    if (dot) dot.className = "ub-dot";
  }

  // Render full journal inside Rising Activity Sheet
  $("olderEvents").hidden = !appState.data.moreActivity;
  const tl = $("timelineList");
  if (!filteredActivity.length) {
    tl.innerHTML = `<div class="wax-empty">No activity yet.</div>`;
    return;
  }

  tl.innerHTML = filteredActivity.map(a => {
    const tablet = tablets.find(t => t.id === a.tablet);
    const detail = cleanDetail(a);
    return `<div class="ch-row">
      <span class="ch-dot ${esc(a.action)}" aria-hidden="true"></span>
      <div class="ch-main">
        <div class="event-action">
          <span class="event-verb">${esc(LABELS[a.action] || a.action)}</span>
          ${tablet ? `<button type="button" class="ch-tablet-btn" data-open-tablet="${esc(tablet.id)}">${esc(tablet.title)}</button>` : ""}
          <span class="event-agent">· ${esc(a.agent)}</span>
        </div>
        ${detail ? `<div class="event-info">${esc(detail)}</div>` : ""}
      </div>
      <div class="ch-right">
        ${a.tokensSaved ? `<span class="ch-saved">~${num(a.tokensSaved)} saved</span>` : ""}
        <time datetime="${esc(a.at)}">${relTime(a.at)}</time>
      </div>
    </div>`;
  }).join("");

  tl.querySelectorAll("[data-open-tablet]").forEach(b => {
    b.addEventListener("click", () => openTablet(b.dataset.openTablet));
  });
}
