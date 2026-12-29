export function $(id) { return document.getElementById(id); }

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Rebuilding a list drops keyboard focus to the page, so return it to the same control. */
export function keepFocus(render) {
  const old = document.activeElement;
  const rootId = old?.parentElement?.closest("[id]")?.id;
  const key = el => el.id || el.classList[0] + JSON.stringify(el.dataset);
  const wanted = old && key(old);
  render();
  if (!old || old.isConnected || !rootId) return;
  [...$(rootId).querySelectorAll(old.tagName)].find(el => key(el) === wanted)?.focus({ preventScroll: true });
}

/** An unreadable config means the link state is unknown, not "unlinked". */
export function agentState(agent, verified) {
  if (agent.configError) return "unreadable";
  if (agent.linked && verified?.ok && verified?.configLinked) return "verified";
  if (agent.linked) return "linked";
  if (agent.detected) return "detected";
  return "absent";
}

export function plural(n, word, many) {
  if (n === 1) return `${n} ${word}`;
  return `${n} ${many || (word.endsWith("y") ? word.slice(0, -1) + "ies" : `${word}s`)}`;
}

export function relTime(iso) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diffSec < 45) return "just now";
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day}d ago`;
  return iso.slice(0, 10);
}
