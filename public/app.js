import { $, esc, relTime, agentState, keepFocus } from "./shared.js";
import { createOrbit, AGENT_GLYPHS } from "./orbit.js";
import { renderLedger } from "./ledger.js";
import { renderTabula } from "./tabula.js";

// `cera ui` opens a private link with the session in the fragment, which is never sent
// to a server. Keep it for this origin only and drop it from the address bar and history.
const SESSION_KEY = "cera-session";
const linked = /^#([a-f0-9]{64})$/.exec(location.hash)?.[1];
let session = linked ?? "";
try {
  if (linked) localStorage.setItem(SESSION_KEY, linked);
  else session = localStorage.getItem(SESSION_KEY) ?? "";
} catch { /* Storage can be blocked. The link still works for this tab. */ }
if (linked) history.replaceState(null, "", location.pathname + location.search);

const appState = {
  data: null,
  activityLimit: 25,
  activeView: "desk",
  featuredTabletId: null,
  openTabletId: null,
  openDetail: null,
  sheetTab: "notes",
  selectedAgentId: null,
  usageAgentFilter: "all",
  verifyingAgentId: null,
  verifiedMcp: { core: null, byAgent: {} },
  entryKind: "fact",
  editingMeta: false,
  openDroplet: null,
};

function spawnRipple(target) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const r = target?.getBoundingClientRect?.();
  if (!r) return;
  const ring = document.createElement("span");
  ring.className = "wax-ripple";
  ring.style.left = `${r.left + r.width / 2}px`;
  ring.style.top = `${r.top + r.height / 2}px`;
  document.body.append(ring);
  setTimeout(() => ring.remove(), 540);
}

function positionNavGlider() {
  const nav = $("mainNav");
  const glider = $("navGlider");
  const active = nav?.querySelector(".dock-btn.active");
  if (!nav || !glider || !active) return;
  if (!active.offsetWidth) return;
  glider.style.width = `${active.offsetWidth}px`;
  glider.style.transform = `translateX(${active.offsetLeft}px)`;
}

const orbit = createOrbit({
  selectAgent(id) {
    if (appState.selectedAgentId === id) return;
    appState.selectedAgentId = id;
    if (appState.activeView === "mesh") renderAgentBar();
  },
  manage(id) {
    if (id) appState.selectedAgentId = id;
    if (appState.activeView !== "mesh") setView("mesh");
  },
});

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("show");
  void el.offsetWidth;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), 2300);
}

function onAction(element, eventName, run) {
  element.addEventListener(eventName, async event => {
    event.preventDefault();
    if (element.hasAttribute("aria-busy")) return;
    element.setAttribute("aria-busy", "true");
    try {
      await run(event);
    } catch (error) {
      toast(error.message || "Action failed");
    } finally {
      element.removeAttribute("aria-busy");
    }
  });
}

async function api(path, opts) {
  const res = await fetch(path, { ...opts, headers: {
    "Content-Type": "application/json",
    "X-Cera-Session": session,
  } });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Request failed");
  return json;
}

/* ---------------- VIEWS (Horizontal 3-Slide Gallery) ---------------- */
function setView(viewName) {
  const prev = appState.activeView;
  appState.activeView = viewName;
  document.body.dataset.view = viewName;
  document.querySelectorAll(".dock-btn").forEach(b => {
    const act = b.dataset.view === viewName;
    b.classList.toggle("active", act);
    if (act) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  document.querySelectorAll(".stage-slide").forEach(slide => {
    const act = slide.dataset.slide === viewName;
    slide.classList.toggle("active", act);
    if (act) slide.removeAttribute("inert");
    else slide.setAttribute("inert", "");
  });
  positionNavGlider();
  renderView({ enteringLedger: viewName === "ledger" && prev !== "ledger" });
}

function setSheetTab(tabName) {
  appState.sheetTab = tabName;
  document.querySelectorAll(".sheet-tab").forEach(b => {
    const act = b.dataset.stab === tabName;
    b.classList.toggle("active", act);
    b.setAttribute("aria-selected", String(act));
  });
  document.querySelectorAll(".sheet-pane").forEach(p => {
    p.classList.toggle("active", p.id === `stab-${tabName}`);
  });
}

function closeTabletMenu() {
  $("tabletMenuPopover")?.classList.add("hidden");
  $("btnTabletMenu")?.setAttribute("aria-expanded", "false");
}

function renderView({ enteringLedger = false } = {}) {
  if (!appState.data) return;
  const agents = appState.data.agents || [];
  if (agents.length && !agents.some(a => a.id === appState.selectedAgentId)) {
    appState.selectedAgentId = (agents.find(a => a.linked) || agents.find(a => a.detected) || agents[0]).id;
  }
  // Keep all 3 gallery slides hydrated so lateral glides never pass over a blank stage!
  keepFocus(() => {
    renderMemory();
    orbit(appState.data, appState.selectedAgentId, appState.verifiedMcp.byAgent);
    renderAgentBar();
    renderLedger(appState, openTablet, { enterKick: enteringLedger });
  });
}

/* ---------------- REFRESH ---------------- */
let generation = 0;
let lastSync;
let detailGeneration = 0;

async function refresh({ forceAll = false } = {}) {
  const req = ++generation;
  try {
    const data = await api("/api/state?activity=" + appState.activityLimit);
    if (req !== generation) return;
    $("syncError").hidden = !data.stats.warning;
    $("syncMessage").textContent = data.stats.warning || "";
    $("btnNewTablet").disabled = $("btnCommand").disabled = false;
    $("stageViewport").hidden = false;
    $("loadingState").hidden = true;
    lastSync = new Date().toLocaleTimeString();
    const prev = appState.data;
    if (!data.stats.totalCalls) data.stats.updatedAt = null;
    if (!forceAll && prev && JSON.stringify(prev) === JSON.stringify(data)) {
      document.querySelectorAll("time[datetime]").forEach(el => { el.textContent = relTime(el.dateTime); });
      return;
    }
    for (const agent of data.agents) {
      if (!agent.linked) delete appState.verifiedMcp.byAgent[agent.id];
    }
    appState.data = data;

    const linkedCount = (data.agents || []).filter(a => a.linked).length;
    const pill = $("navLinkedPill");
    if (pill) {
      pill.textContent = `${linkedCount}/${(data.agents || []).length}`;
      pill.classList.toggle("has-links", linkedCount > 0);
    }

    appState.selectedAgentId ??= (data.agents.find(a => a.linked) || data.agents.find(a => a.detected) || data.agents[0])?.id;
    if (!prev || JSON.stringify(prev.agents) !== JSON.stringify(data.agents)) {
      const recipients = [{ id: "any", label: "Any agent" }, ...data.agents, { id: "claude", label: "Claude · generic" }];
      for (const select of [$("handoffTo"), $("assignAgent")]) {
        const current = select.value;
        select.replaceChildren(...recipients.map(a => new Option(
          a.label + (a.linked === undefined ? "" : a.configError ? " · config unreadable" : a.linked ? " · linked" : " · unlinked"), a.id
        )));
        select.value = current || "any";
      }
    }
    renderView();
    positionNavGlider();

    const id = appState.openTabletId;
    if (id) {
      const next = data.tablets.find(t => t.id === id);
      if (!next) closeTablet();
      else if (forceAll || JSON.stringify(next) !== JSON.stringify(appState.openDetail?.tablet)) await loadDetail(id);
    }
  } catch (err) {
    if (req !== generation) return;
    $("syncMessage").textContent = "Unable to refresh · " + err.message +
      (lastSync ? " · Last updated " + lastSync : "");
    if (!lastSync) $("loadingState").textContent = "Memory unavailable";
    $("syncError").hidden = false;
  }
}

const isOpen = h => h.status === "open";
function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

/* ---------------- MEMORY (GRAND SIGILLUM + ROOTED DROPLET PANELS) ---------------- */
function dropTabletHtml(t) {
  const summary = t.summary || t.entries.at(-1)?.text || "";
  return `<button type="button" class="drop-t-item ${appState.featuredTabletId === t.id ? "selected" : ""} ${esc(t.band)} ${t.sealed ? "sealed" : ""}" data-open="${esc(t.id)}">
    <span class="dt-top">
      <span class="dt-dot"><i></i>${t.sealed ? "Sealed" : `${t.heat}°`}</span>
      <span>~${t.activeTokens} tok</span>
    </span>
    <strong>${esc(t.title)}</strong>
    ${summary ? `<p>${esc(summary)}</p>` : ""}
  </button>`;
}

function dropHandoffHtml({ t, h }) {
  return `<div class="drop-h-item">
    <button type="button" class="h-check" data-tablet="${esc(t.id)}" data-finish="${esc(h.id)}"
      aria-label="Complete task" title="Complete">${icon("check")}</button>
    <button type="button" class="h-body" data-open-handoff="${esc(t.id)}">
      <span class="h-text">${esc(h.task)}</span>
      <span class="h-meta"><b>${esc(h.from)}→${esc(h.progress?.owner ?? h.to)}</b>${h.progress ? " · " + esc(h.progress.stage) : ""} · ${esc(t.title)}${t.sealed ? " · Sealed" : ""}</span>
    </button>
  </div>`;
}

function bindFinishButtons(root) {
  root.querySelectorAll("[data-finish]").forEach(btn => {
    onAction(btn, "click", async () => {
      spawnRipple(btn);
      await completeHandoff(btn.dataset.tablet, btn.dataset.finish);
    });
  });
}

function renderDroplets() {
  const { tablets } = appState.data || { tablets: [] };
  const tBody = $("dropletTabletsBody");
  if (tBody) {
    tBody.innerHTML = tablets.length
      ? `<div class="drop-list">${tablets.map(dropTabletHtml).join("")}</div>`
      : `<div class="drop-empty">No tablets yet.</div>`;
  }

  const hBody = $("dropletHandoffsBody");
  if (hBody) {
    const tasks = tablets
      .flatMap(t => t.handoffs.filter(isOpen).map(h => ({ t, h })))
      .sort((a, b) => b.h.createdAt.localeCompare(a.h.createdAt));
    const visible = tasks.filter(item => !item.t.sealed);
    const sealed = tasks.filter(item => item.t.sealed);
    hBody.innerHTML = visible.length
      ? `<div class="drop-list">${visible.map(dropHandoffHtml).join("")}</div>`
      : '<div class="drop-empty">No open tasks.<br>Use + to assign the next step.</div>';
    if (sealed.length) {
      hBody.insertAdjacentHTML("beforeend", `<details class="sealed-tasks">
        <summary>Sealed · ${sealed.length} off the default map</summary>
        <div class="drop-list">${sealed.map(dropHandoffHtml).join("")}</div>
      </details>`);
    }
    bindFinishButtons(hBody);
  }
}

const wideDesk = matchMedia("(min-width: 1100px)");
function syncLists() {
  for (const id of ["dropletTablets", "dropletHandoffs"]) {
    const panel = $(id);
    panel.setAttribute("role", wideDesk.matches ? "region" : "dialog");
    panel.setAttribute("aria-hidden", String(!wideDesk.matches && !panel.classList.contains("open")));
  }
}
wideDesk.addEventListener("change", () => { closeDroplets(); syncLists(); });

let focusOrigin;
function enterDialog(panel, target) {
  focusOrigin = document.activeElement;
  if (!panel.classList.contains("droplet-pop")) {
    $("stageViewport").inert = true;
    document.querySelector(".float-mast").inert = true;
  }
  target.focus();
}

function leaveDialog() {
  if (!focusOrigin) return;
  $("stageViewport").inert = false;
  document.querySelector(".float-mast").inert = false;
  const target = focusOrigin.isConnected && focusOrigin.getClientRects().length ? focusOrigin : $("tabulaTablet");
  focusOrigin = null;
  target.focus({ preventScroll: true });
}

function setDroplet(mode) {
  appState.openDroplet = appState.openDroplet === mode ? null : mode;
  const isT = appState.openDroplet === "tablets";
  const isH = appState.openDroplet === "handoffs";

  $("dropletTablets")?.classList.toggle("open", isT);
  $("dropletTablets")?.setAttribute("aria-hidden", String(!isT));
  $("btnMobileTablets")?.classList.toggle("is-open", isT);
  $("btnMobileTablets")?.setAttribute("aria-expanded", String(isT));

  $("dropletHandoffs")?.classList.toggle("open", isH);
  $("dropletHandoffs")?.setAttribute("aria-hidden", String(!isH));
  $("btnMobileHandoffs")?.classList.toggle("is-open", isH);
  $("btnMobileHandoffs")?.setAttribute("aria-expanded", String(isH));

  if (appState.openDroplet) {
    renderDroplets();
    const panel = isT ? $("dropletTablets") : $("dropletHandoffs");
    enterDialog(panel, panel.querySelector(".drop-t-item, .h-body") || panel.querySelector("button"));
  } else leaveDialog();
}

function closeDroplets() {
  if (!appState.openDroplet) return;
  appState.openDroplet = null;
  leaveDialog();
  for (const [popId, btnId] of [["dropletTablets", "btnMobileTablets"], ["dropletHandoffs", "btnMobileHandoffs"]]) {
    $(popId)?.classList.remove("open");
    $(popId)?.setAttribute("aria-hidden", "true");
    $(btnId)?.classList.remove("is-open");
    $(btnId)?.setAttribute("aria-expanded", "false");
  }
}

function renderMemory() {
  const { tablets } = appState.data;
  const openCount = tablets.reduce((n, t) => n + t.handoffs.filter(isOpen).length, 0);
  syncLists();
  $("mobileDock").hidden = tablets.length === 0;
  $("tabletTotal").textContent = $("mobileTabletsCount").textContent = String(tablets.length);
  const sealedCount = tablets.filter(t => t.sealed).reduce((n, t) => n + t.handoffs.filter(isOpen).length, 0);
  $("taskTotal").textContent = $("mobileHandoffsCount").textContent = String(openCount - sealedCount);
  $("mobileHandoffsCount").title = `${sealedCount} sealed tasks excluded`;

  const damaged = appState.data?.unreadable || [];
  $("damagedNotice").classList.toggle("hidden", !damaged.length);
  $("damagedNotice").textContent = damaged.length
    ? `Unreadable, files left unchanged: ${damaged.map(d => `${d.id} (${d.error})`).join(" · ")}` : "";

  renderTabula(appState, { openTablet, openNewModal });
  renderDroplets();
}

/* ---------------- AGENTS (ONE SINGLE FLOATING PILL BAR!) ---------------- */
function renderAgentBar() {
  const agents = appState.data?.agents || [];
  if (!agents.length) return;
  const agent = agents.find(a => a.id === appState.selectedAgentId) || agents[0];
  appState.selectedAgentId = agent.id;

  const unlinked = agents.filter(a => a.detected && !a.linked && !a.configError).length;
  $("agentCounts").textContent = [
    agents.length + " supported", agents.filter(a => a.detected).length + " detected",
    agents.filter(a => a.linked).length + " linked",
  ].join(" · ");
  const linkAllBtn = $("btnLinkAllDetected");
  linkAllBtn.disabled = unlinked === 0;
  linkAllBtn.textContent = `Link all (${unlinked})`;

  const core = appState.verifiedMcp.core;
  $("testCore").disabled = !!appState.verifyingAgentId;
  $("coreResult").textContent = appState.verifyingAgentId === "__core__" ? "Testing…" :
    core ? (core.ok ? `Server ready · ${core.latencyMs} ms` : "Server test failed") : "";
  const v = appState.verifiedMcp.byAgent[agent.id];
  const probing = appState.verifyingAgentId === agent.id;
  const stClass = agentState(agent, v);
  const stText = probing ? "Testing configuration…" :
    agent.configError ? "Config unreadable" :
    !agent.linked ? (agent.detected ? "Detected · not linked" : "Not detected") :
    v?.ok && v.configLinked ? `Config tested · ${v.latencyMs} ms` :
    v ? "Configuration test failed" : "Linked · untested";

  $("agentSpecSheet").innerHTML = `
    <div class="ab-id">
      <span class="ab-glyph">${AGENT_GLYPHS[agent.id] || ""}</span>
      <div>
        <div class="ab-name">${esc(agent.label)}</div>
        <span class="ab-state ${stClass}">${esc(stText)}</span>
        ${agent.configError ? `<p class="ab-error">${esc(agent.configError)}</p>` : ""}
      </div>
    </div>
    <div class="ab-btns">
      <button type="button" class="${agent.linked ? "ab-ghost" : "ab-primary"}" id="btnToggleAgent">
        ${agent.linked ? "Unlink" : "Link"}
      </button>
      <button type="button" class="ab-ghost" id="btnVerifyAgentMcp" ${!agent.linked || appState.verifyingAgentId ? "disabled" : ""} title="${agent.linked ? "Test the saved MCP configuration" : "Link this agent before testing its configuration"}">
        ${probing ? "Testing…" : "Test"}
      </button>
    </div>`;

  onAction($("btnToggleAgent"), "click", async e => {
    spawnRipple(e.currentTarget);
    await toggleAgent(agent.id, !agent.linked);
  });
  onAction($("btnVerifyAgentMcp"), "click", () => verifyMcp(agent.id));
}

/* ---------------- OPEN TABLET SHEET ---------------- */
const KIND_LABELS = {
  fact: "Note",
  decision: "Decision",
  next: "Next",
  gotcha: "Warning",
};

async function openTablet(id, { tab = "notes", hit } = {}) {
  closeModals();
  closeTabletMenu();
  appState.featuredTabletId = id;
  renderTabula(appState, { openTablet, openNewModal });
  appState.openTabletId = id;
  appState.editingMeta = false;
  appState.openDetail = null;
  $("tabletInfo").open = hit?.source === "summary" && !!hit.text;
  appState.archiveLimit = tab === "archive"
    ? Math.max(30, appState.data.tablets.find(t => t.id === id)?.archivedCount || 0) : 30;
  const draft = drafts.get(id);
  $("entryInput").value = draft?.note || "";
  $("entryKindSelect").value = draft?.kind || "fact";
  $("handoffInput").value = draft?.task || "";
  $("handoffTo").value = draft?.to || "any";
  setSheetTab(tab);
  await loadDetail(id);
  if (appState.openTabletId !== id) return;
  enterDialog($("diptychOverlay"), $("btnCloseDiptych"));
  const pane = $("stab-" + tab);
  const scroll = pane.querySelector(".ts-scroll");
  if (scroll) scroll.scrollTop = 0;
  if (hit?.entryId) {
    const row = [...pane.querySelectorAll("[data-record]")].find(el => el.dataset.record === hit.entryId);
    if (row) {
      const group = row.closest("details");
      if (group) group.open = true;
      row.classList.add("match");
      row.scrollIntoView({ block: "center" });
    }
  }
}

// Keep drafts in this tab only. A delayed response must never clear a newer draft.
const drafts = new Map();
function rememberDraft() {
  const id = appState.openTabletId;
  if (!id) return;
  drafts.set(id, {
    note: $("entryInput").value, kind: $("entryKindSelect").value,
    task: $("handoffInput").value, to: $("handoffTo").value,
  });
}

function clearSent(id, field, value) {
  const draft = drafts.get(id);
  if (draft?.[field] !== value) return;
  draft[field] = "";
  if (id === appState.openTabletId) $(field === "note" ? "entryInput" : "handoffInput").value = "";
}

function closeTablet() {
  closeTabletMenu();
  appState.openTabletId = null;
  appState.openDetail = null;
  appState.editingMeta = false;
  $("diptychOverlay").classList.add("hidden");
  leaveDialog();
}

async function loadDetail(id) {
  const req = ++detailGeneration;
  try {
    const detail = await api(`/api/tablets/${encodeURIComponent(id)}?archive=${appState.archiveLimit}`);
    if (req !== detailGeneration || appState.openTabletId !== id) return;
    appState.openDetail = detail;
    keepFocus(renderTabletSheet);
    $("diptychOverlay").classList.remove("hidden");
  } catch (err) {
    if (req !== detailGeneration || appState.openTabletId !== id) return;
    if (!appState.openDetail) closeTablet();
    toast(err.message);
  }
}

function renderTabletSheet() {
  const detail = appState.openDetail;
  if (!detail?.tablet) return;
  const t = detail.tablet;

  $("inspTitle").textContent = t.title;
  $("inspHeadingDisplay").classList.toggle("hidden", appState.editingMeta);
  $("metaEditorForm").classList.toggle("hidden", !appState.editingMeta);
  $("btnActSealLabel").textContent = t.sealed ? "Unseal tablet" : "Seal tablet";

  const left = appState.data.activeCharLimit - t.activeChars;
  $("tabletOverview").textContent = [
    t.sealed ? "Sealed" : t.heat + "°", t.pinned ? "Pinned" : "", t.slot ? "Slot " + t.slot : "Shelf",
    "Rev " + t.rev, left + " chars left",
  ].filter(Boolean).join(" · ");
  $("tabletFacts").textContent = [
    t.summary, t.activeAgent?.agent && "Last writer · " + t.activeAgent.agent,
    t.tags.length && t.tags.map(tag => "#" + tag).join(" "), "MCP response · ~" + detail.wireTokens + " tokens",
  ].filter(Boolean).join("\n");
  $("togglePin").textContent = t.pinned ? "Unpin" : "Pin tablet";
  const slots = $("slotSelect");
  slots.disabled = t.sealed;
  slots.replaceChildren(new Option("Shelf", ""));
  for (let i = 1; i <= 6; i++) {
    const owner = appState.data.tablets.find(item => item.id !== t.id && item.slot === i);
    const option = new Option("Slot " + i + (owner ? " · occupied" : ""), i);
    option.disabled = !!owner;
    slots.add(option);
  }
  slots.value = t.slot || "";
  $("sealedHint").hidden = !t.sealed;
  $("entryForm").hidden = $("handoffForm").hidden = t.sealed;
  $("stNotesCount").textContent = String(t.entries.length);
  $("stArchiveCount").textContent = String(t.archivedCount);
  $("moreArchive").hidden = detail.archive.length >= t.archivedCount;
  $("archiveList").innerHTML = detail.archive.slice().reverse().map(e => `
    <article class="note-row" data-record="${esc(e.id)}">
      <div class="note-text">${esc(e.text)}</div>
      <div class="note-foot">${esc(e.agent)} · ${esc(KIND_LABELS[e.kind] || e.kind)}
        <time datetime="${esc(e.at)}">${esc(e.at?.slice(0, 10))}</time>
      </div>
    </article>`).join("") || '<p class="wax-empty">No archived notes.</p>';
  const newestFirst = [...t.entries].reverse();
  $("entriesList").innerHTML = newestFirst.length
    ? `<div class="note-list">${newestFirst
        .map(
          e => `<article class="note-row ${esc(e.kind)}" data-record="${esc(e.id)}">
          <div class="note-text">${esc(e.text)}</div>
          ${e.kind === "next" ? `<button type="button" class="resolve-next" data-resolve="${esc(e.id)}">Finish &amp; archive</button>` : ""}
          <div class="note-foot">
            <span class="note-meta-l">
              ${e.kind !== "fact" ? `<span class="note-tag ${esc(e.kind)}">${esc(KIND_LABELS[e.kind] || e.kind)}</span><span>·</span>` : ""}
              <span>${esc(e.agent)}</span>
            </span>
            <time datetime="${esc(e.at)}">${relTime(e.at)}</time>
          </div>
        </article>`
        )
        .join("")}</div>`
    : `<div class="wax-empty">No notes yet. Write one below.</div>`;

  $("entriesList").querySelectorAll("[data-resolve]").forEach(button => {
    onAction(button, "click", async () => {
      await mutateTablet(t.id, { resolveNext: button.dataset.resolve });
      toast("Next step archived");
    });
  });

  const openItems = t.handoffs.filter(isOpen).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  const doneItems = t.handoffs.filter(h => !isOpen(h)).sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
  $("stHandoffsCount").textContent = String(openItems.length);

  const hoEl = $("handoffsList");
  if (!t.handoffs.length) {
    hoEl.innerHTML = `<div class="wax-empty">No tasks yet. Assign a next step below.</div>`;
  } else {
    const renderHo = h => `<div class="ho-card ${h.status}" data-record="${esc(h.id)}">
      ${
        h.status === "open"
          ? `<button type="button" class="h-check" data-done-id="${esc(h.id)}" aria-label="Complete task" title="Complete">${icon("check")}</button>`
          : `<span class="ho-done-mark" aria-hidden="true">${icon("check")}</span>`
      }
      <div class="ho-body">
        <div class="ho-task">${esc(h.task)}</div>
        <div class="ho-meta">
          <span class="ho-route">${esc(h.from)} → ${esc(h.progress?.owner ?? h.to)} · ${h.status === "done" ? "Completed" : esc(h.progress?.stage ?? "Saved · receipt unknown")}</span>
          ${h.createdAt ? `<time datetime="${esc(h.createdAt)}">${relTime(h.createdAt)}</time>` : ""}
        </div>
      </div>
    </div>`;
    hoEl.innerHTML = `<div class="ho-list">
      ${openItems.length ? openItems.map(renderHo).join("") : `<div class="wax-empty">No open tasks.</div>`}
      ${
        doneItems.length
          ? `<details class="ho-done-group"><summary>Completed (${doneItems.length})</summary><div class="ho-done-items">${doneItems.map(renderHo).join("")}</div></details>`
          : ""
      }
    </div>`;
    hoEl.querySelectorAll("[data-done-id]").forEach(b => {
      onAction(b, "click", async () => {
        spawnRipple(b);
        await completeHandoff(t.id, b.dataset.doneId);
      });
    });
  }
}

/* ---------------- MODALS & SEARCH ---------------- */
function openNewModal() {
  closeModals();
  $("newTitle").value = "";
  $("newText").value = "";
  $("modalNew").classList.remove("hidden");
  enterDialog($("modalNew"), $("newTitle"));
}

function openAssignModal() {
  closeModals();
  const tablets = appState.data?.tablets || [];
  if (!tablets.length) return toast("Create a tablet first");
  $("assignTablet").replaceChildren(...tablets.map(t => {
    const option = new Option(t.title + (t.sealed ? " · sealed" : ""), t.id);
    option.disabled = t.sealed;
    return option;
  }));
  $("assignTablet").value = appState.featuredTabletId;
  if ($("assignTablet").selectedOptions[0]?.disabled) {
    $("assignTablet").selectedIndex = -1;
    toast("Selected tablet is sealed. Unseal it or choose another tablet.");
  }
  $("assignText").value = "";
  $("modalAssign").classList.remove("hidden");
  enterDialog($("modalAssign"), $("assignText"));
}

function openSearch() {
  const open = !$("modalCmd").classList.contains("hidden");
  closeModals();
  if (open) return;
  $("cmdInput").value = "";
  $("modalCmd").classList.remove("hidden");
  renderSearch("");
  enterDialog($("modalCmd"), $("cmdInput"));
}

function openActivitySheet() {
  closeModals();
  if (!appState.data?.activity?.length) return;
  $("modalActivity").classList.remove("hidden");
  enterDialog($("modalActivity"), $("modalActivity").querySelector("button"));
}

function closeModals() {
  closeDroplets();
  $("modalNew").classList.add("hidden");
  $("modalAssign").classList.add("hidden");
  $("modalActivity").classList.add("hidden");
  appState.activityLimit = 25;
  $("modalCmd").classList.add("hidden");
  leaveDialog();
  clearTimeout(searchTimer);
  searchGeneration++;
  $("cmdResults").innerHTML = "";
}

let searchGeneration = 0;
let searchTimer;
function renderSearch(query, page = 1, previous = []) {
  clearTimeout(searchTimer);
  const req = ++searchGeneration;
  const q = query.trim().toLowerCase();
  const list = $("cmdResults");
  if (page === 1) {
    list._items = [];
    list.innerHTML = '<p class="wax-empty">Searching…</p>';
  }
  if (!q) return showResults(q, (appState.data?.tablets || []).map(t => ({
    tabletId: t.id, tabletTitle: t.title, sealed: t.sealed, text: t.summary, source: "summary",
  })));
  searchTimer = setTimeout(async () => {
    try {
      const { hits, hasMore, unreadable } = await api("/api/search?q=" + encodeURIComponent(query.trim()) + "&page=" + page);
      if (req !== searchGeneration) return;
      if (page === 1 && unreadable.length) toast(`Not searched, unreadable: ${unreadable.map(u => u.id).join(", ")}`);
      const combined = previous.concat(hits);
      showResults(q, combined, hasMore ? () => renderSearch(query, page + 1, combined) : null);
      if (previous.length && hits.length) list.children[previous.length]?.focus();
    } catch (err) {
      if (req !== searchGeneration) return;
      if (previous.length) toast(err.message);
      else list.textContent = err.message;
    }
  }, page === 1 ? 160 : 0);
}

function showResults(q, hits, loadMore) {
  const items = hits.map(hit => {
    const tab = hit.source === "archive" ? "archive" : hit.source === "handoff" ? "handoffs" : "notes";
    return {
      glyph: icon(hit.sealed ? "lock" : "slot"),
      label: hit.tabletTitle,
      text: hit.text,
      sub: hit.source === "handoff" ? "task" : hit.source,
      run: () => { closeModals(); setView("desk"); openTablet(hit.tabletId, { tab, hit }); },
    };
  });
  if (loadMore) items.push({ glyph: icon("more"), label: "More results", text: "", sub: "", run: loadMore });
  for (const a of appState.data?.agents || []) {
    if (!q || a.label.toLowerCase().includes(q) || a.id.includes(q)) {
      items.push({
        isAgent: true,
        glyph: AGENT_GLYPHS[a.id],
        label: a.label,
        sub: a.configError ? "Config unreadable" : a.linked ? "Linked" : a.detected ? "Detected" : "Agent",
        run: () => { closeModals(); appState.selectedAgentId = a.id; setView("mesh"); },
      });
    }
  }
  const list = $("cmdResults");
  list._items = items;
  list.innerHTML = items.length
    ? items
        .map(
          (it, i) => `<button type="button" class="cmd-item ${i === 0 ? "focused" : ""}" data-cmd-idx="${i}">
            <span class="result-icon ${it.isAgent ? "is-agent" : ""}">${it.glyph}</span>
            <span>${esc(it.label)}<small>${esc(it.text)}</small></span>
            <span class="cmd-sub">${esc(it.sub)}</span>
          </button>`
        )
        .join("")
    : `<p class="wax-empty">No matches.</p>`;
}

/* ---------------- MUTATIONS ---------------- */
async function mutateTablet(id, patch) {
  await api("/api/tablet/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, ...patch }),
  });
  await refresh();
}

async function completeHandoff(tablet, doneId) {
  await api("/api/handoff", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tablet, doneId, agent: "console" }),
  });
  toast("Completed");
  await refresh();
}

async function assignTask(tablet, to, task) {
  await api("/api/handoff", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tablet, from: "console", to, task, requireOpen: true }),
  });
  toast(`Task saved for ${to} · receipt unknown`);
  await refresh();
}

async function toggleAgent(id, enable) {
  await api("/api/agents/toggle", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, enable }),
  });
  delete appState.verifiedMcp.byAgent[id];
  toast(enable ? `Linked ${id}` : `Unlinked ${id}`);
  await refresh({ forceAll: true });
}

async function verifyMcp(agentId) {
  appState.verifyingAgentId = agentId || "__core__";
  if (appState.activeView === "mesh") renderAgentBar();
  try {
    const report = await api("/api/agents/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(agentId ? { id: agentId } : {}),
    });
    if (agentId) appState.verifiedMcp.byAgent[agentId] = report;
    else appState.verifiedMcp.core = report;
    const label = agentId ? appState.data.agents.find(a => a.id === agentId)?.label : "Cera server";
    const passed = report.ok && (!agentId || report.configLinked);
    toast(passed ? `${label} · Test passed (${report.latencyMs} ms)` : `${label} · ${report.error || "Configuration unavailable"}`);
  } finally {
    appState.verifyingAgentId = null;
    if (appState.activeView === "mesh") {
      renderView();
      // The button is disabled while testing, which drops its focus.
      if (agentId && document.activeElement === document.body) $("btnVerifyAgentMcp")?.focus();
    }
  }
}

/* ---------------- EVENTS ---------------- */
function bindEvents() {
  onAction($("retrySync"), "click", () => refresh({ forceAll: true }));
  $("brandHome").addEventListener("click", () => { closeTablet(); closeModals(); setView("desk"); });
  document.querySelectorAll(".dock-btn").forEach(b => {
    b.addEventListener("click", () => { closeTablet(); closeModals(); setView(b.dataset.view); });
  });
  window.addEventListener("resize", positionNavGlider);
  document.fonts?.ready?.then(positionNavGlider);
  if (typeof ResizeObserver === "function" && $("mainNav")) {
    const scheduleGlider = () => requestAnimationFrame(positionNavGlider);
    const navRo = new ResizeObserver(scheduleGlider);
    navRo.observe($("mainNav"));
    $("mainNav").querySelectorAll(".dock-btn").forEach(b => navRo.observe(b));
  }

  $("btnCommand").addEventListener("click", openSearch);
  $("btnNewTablet").addEventListener("click", openNewModal);

  onAction($("olderEvents"), "click", async () => {
    appState.activityLimit += 25;
    await refresh();
  });
  $("btnOpenActivity").addEventListener("click", openActivitySheet);
  $("btnMobileTablets").addEventListener("click", e => { e.stopPropagation(); closeTablet(); setDroplet("tablets"); });
  $("btnMobileHandoffs").addEventListener("click", e => { e.stopPropagation(); closeTablet(); setDroplet("handoffs"); });
  $("btnDropletAddTablet").addEventListener("click", e => { e.stopPropagation(); closeDroplets(); openNewModal(); });
  $("btnDropletAddHandoff").addEventListener("click", e => { e.stopPropagation(); closeDroplets(); openAssignModal(); });
  document.querySelectorAll("[data-close-droplet]").forEach(b => b.addEventListener("click", e => { e.stopPropagation(); closeDroplets(); }));
  document.addEventListener("click", e => {
    if (appState.openDroplet && !e.target.closest(".dock-anchor")) closeDroplets();
  });

  $("universe").addEventListener("click", e => {
    const btn = e.target.closest("button");
    if (!btn) return;
    if (btn.dataset.open) openTablet(btn.dataset.open);
    if (btn.dataset.openHandoff) openTablet(btn.dataset.openHandoff, { tab: "handoffs" });
  });

  onAction($("testCore"), "click", () => verifyMcp());
  onAction($("btnLinkAllDetected"), "click", async e => {
    spawnRipple(e.currentTarget);
    const { errors = [] } = await api("/api/agents/link-all", { method: "POST" });
    appState.verifiedMcp.byAgent = {};
    toast(errors.length ? "Not linked · " + errors.map(e => `${e.label}: ${e.error}`).join(" ") : "Linked all detected");
    await refresh({ forceAll: true });
  });

  onAction($("moreArchive"), "click", async () => {
    appState.archiveLimit += 30;
    await loadDetail(appState.openTabletId);
  });
  $("btnCloseDiptych").addEventListener("click", closeTablet);
  $("diptychOverlay").addEventListener("click", e => {
    if (e.target === $("diptychOverlay")) return closeTablet();
    if (!e.target.closest(".ts-menu-wrap")) closeTabletMenu();
  });
  document.querySelectorAll(".sheet-tab").forEach(b => b.addEventListener("click", () => setSheetTab(b.dataset.stab)));

  $("btnTabletMenu").addEventListener("click", e => {
    e.stopPropagation();
    const pop = $("tabletMenuPopover");
    const willOpen = pop.classList.contains("hidden");
    pop.classList.toggle("hidden", !willOpen);
    $("btnTabletMenu").setAttribute("aria-expanded", String(willOpen));
  });

  $("btnEditMeta").addEventListener("click", () => {
    const t = appState.openDetail?.tablet;
    if (!t) return;
    closeTabletMenu();
    appState.editingMeta = true;
    $("editTitleInput").value = t.title;
    $("editSummaryInput").value = t.summary || "";
    renderTabletSheet();
    $("editTitleInput").focus();
  });
  $("btnCancelMeta").addEventListener("click", () => { appState.editingMeta = false; renderTabletSheet(); });
  onAction($("metaEditorForm"), "submit", async () => {
    const t = appState.openDetail?.tablet;
    if (!t) return;
    const title = $("editTitleInput").value.trim();
    if (!title) return;
    await mutateTablet(t.id, { title, summary: $("editSummaryInput").value.trim() });
    appState.editingMeta = false;
    renderTabletSheet();
    toast("Updated");
  });

  onAction($("btnCopyWireInline"), "click", async () => {
    if (!appState.openDetail) return;
    await navigator.clipboard.writeText(appState.openDetail.wire);
    closeTabletMenu();
    toast("Copied MCP wire");
  });

  onAction($("togglePin"), "click", () => {
    const t = appState.openDetail.tablet;
    return mutateTablet(t.id, { pinned: !t.pinned });
  });
  onAction($("slotSelect"), "change", async e => {
    const t = appState.openDetail.tablet;
    try {
      await mutateTablet(t.id, { slot: Number(e.target.value) || null });
    } catch (error) {
      e.target.value = t.slot || "";
      throw error;
    }
  });

  onAction($("btnActSeal"), "click", async () => {
    const t = appState.openDetail?.tablet;
    if (!t) return;
    closeTabletMenu();
    await mutateTablet(t.id, { sealed: !t.sealed });
    toast(t.sealed ? "Unsealed" : "Sealed");
  });

  onAction($("btnActDelete"), "click", async () => {
    const t = appState.openDetail?.tablet;
    if (!t) return;
    closeTabletMenu();
    const details = [t.entries.length + " active notes", t.archivedCount + " archived notes", t.handoffs.length + " tasks"];
    if (!window.confirm(`Permanently delete “${t.title}” (${t.id})?\n\n${details.join(", ")}.\nThis cannot be undone.`)) return;
    await api(`/api/tablets/${encodeURIComponent(t.id)}`, { method: "DELETE" });
    drafts.delete(t.id);
    closeTablet();
    toast("Deleted");
    await refresh({ forceAll: true });
  });

  for (const id of ["entryInput", "handoffInput", "entryKindSelect", "handoffTo"]) {
    $(id).addEventListener("input", rememberDraft);
  }
  $("entryKindSelect").addEventListener("change", e => {
    appState.entryKind = e.target.value;
  });

  onAction($("entryForm"), "submit", async e => {
    const id = appState.openTabletId;
    const value = $("entryInput").value;
    const text = value.trim();
    const submitBtn = e.currentTarget?.querySelector("button[type=submit]");
    if (!id || !text) return;
    const saved = await api("/api/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tablet: id, requireOpen: true, text, kind: $("entryKindSelect").value || "fact", agent: "console" }),
    });
    spawnRipple(submitBtn);
    clearSent(id, "note", value);
    toast(saved.duplicate ? "Already saved" : "Saved");
    await refresh({ forceAll: true });
  });

  onAction($("handoffForm"), "submit", async () => {
    const id = appState.openTabletId;
    const value = $("handoffInput").value;
    const task = value.trim();
    if (!id || !task) return;
    await assignTask(id, $("handoffTo").value, task);
    clearSent(id, "task", value);
  });

  onAction($("newTabletForm"), "submit", async () => {
    const title = $("newTitle").value.trim();
    const text = $("newText").value.trim();
    if (!title || !text) return;
    // The server owns the ID rules, so the console never guesses them.
    const saved = await api("/api/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tablet: title, title, text, createOnly: true, kind: "fact", agent: "console" }),
    });
    closeModals();
    setView("desk");
    toast(`Created "${title}"`);
    await refresh({ forceAll: true });
    await openTablet(saved.tablet.id);
  });

  onAction($("assignForm"), "submit", async () => {
    const task = $("assignText").value.trim();
    if (!task) return;
    await assignTask($("assignTablet").value, $("assignAgent").value, task);
    closeModals();
  });

  const results = $("cmdResults");
  results.addEventListener("focusin", e => {
    results.querySelector(".focused")?.classList.remove("focused");
    e.target.closest(".cmd-item")?.classList.add("focused");
  });
  results.onclick = e => {
    const btn = e.target.closest(".cmd-item");
    if (btn) results._items[Number(btn.dataset.cmdIdx)].run();
  };
  $("cmdInput").addEventListener("input", e => renderSearch(e.target.value));
  $("modalCmd").addEventListener("keydown", e => {
    const cur = e.target.closest(".cmd-item") || results.querySelector(".focused");
    if (!cur) return;
    if (e.key === "Enter") { e.preventDefault(); cur.click(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? cur.nextElementSibling : cur.previousElementSibling;
      if (!next) return;
      cur.classList.remove("focused");
      next.classList.add("focused");
      if (e.target !== $("cmdInput")) next.focus();
      next.scrollIntoView({ block: "nearest" });
    }
  });

  document.querySelectorAll("[data-close-modal]").forEach(b => b.addEventListener("click", closeModals));
  document.querySelectorAll(".sheet-veil:not(#diptychOverlay), .search-veil").forEach(bg => {
    bg.addEventListener("click", e => { if (e.target === bg) closeModals(); });
  });

  document.addEventListener("keydown", e => {
    if (e.key === "Tab") {
      const dialog = document.querySelector(".sheet-veil:not(.hidden), .drawer-veil:not(.hidden), .search-veil:not(.hidden), .droplet-pop.open");
      if (!dialog) return;
      const stops = [...dialog.querySelectorAll("button, input, select, textarea, summary")]
        .filter(el => !el.disabled && el.getClientRects().length);
      const edge = e.shiftKey ? stops[0] : stops.at(-1);
      if (document.activeElement === edge || !dialog.contains(document.activeElement)) {
        e.preventDefault();
        (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
      }
      return;
    }
    if (e.key === "Escape") {
      if (appState.openDroplet) return closeDroplets();
      if (!$("tabletMenuPopover").classList.contains("hidden")) { closeTabletMenu(); return $("btnTabletMenu").focus(); }
      if (document.querySelector(".sheet-veil:not(#diptychOverlay):not(.hidden), .search-veil:not(.hidden)")) return closeModals();
      if (appState.openTabletId) return closeTablet();
    }
    if (appState.openTabletId || document.querySelector(".sheet-veil:not(.hidden)")) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openSearch(); }
    const tag = document.activeElement?.tagName;
    if (e.key === "/" && tag !== "INPUT" && tag !== "TEXTAREA") { e.preventDefault(); openSearch(); }
  });
}

bindEvents();
positionNavGlider();
refresh({ forceAll: true });
setInterval(() => { if (!document.hidden) refresh(); }, 4000);
