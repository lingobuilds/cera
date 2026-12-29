import { $, esc, agentState } from "./shared.js";

const glyph = shape => `<svg viewBox="0 0 32 32" aria-hidden="true" fill="none">${shape}</svg>`;
const sun = Array.from({ length: 12 }, (_, i) =>
  `<path transform="rotate(${i * 30} 16 16)" d="M15 16 14 3 17 ${i % 2 ? 1 : 3} 17.2 16Z"/>`).join("");

export const AGENT_GLYPHS = {
  "claude-code": glyph(`<g fill="#f49467">${sun}</g>`),
  "claude-desktop": glyph(`<rect x="2" y="4" width="28" height="20" rx="4" stroke="#f6b68a" stroke-width="2"/><path d="M16 24v4m-6 0h12" stroke="#f6b68a" stroke-width="2"/><g fill="#f49467" transform="translate(8 6) scale(.5)">${sun}</g>`),
  codex: glyph('<path d="m10 9-7 7 7 7m12-14 7 7-7 7M18.5 6l-5 20" stroke="#fff7e7" stroke-width="2.7" stroke-linecap="round" stroke-linejoin="round"/>'),
  cursor: glyph('<path d="M16 1 29 9 16 16 3 9Z" fill="#fff9ef"/><path d="M3 9 16 16V31L3 23Z" fill="#ada99f"/><path d="M16 31 29 9v14Z" fill="#fff9ef"/><path d="M3 9 21 19 16 31Z" fill="#444340"/>'),
  antigravity: glyph('<path fill="url(#cera-spectrum)" d="M1 26C9 25 9 4 16 4s7 21 15 22v2C19 28 19 14 16 14S13 28 1 28Z"/>'),
  "gemini-cli": glyph('<path d="M16 0Q18 14 32 16 18 18 16 32 14 18 0 16 14 14 16 0" fill="url(#cera-iris)"/>'),
  windsurf: glyph('<path d="M3 9v11c0 5 6 6 8 1l5-10c2-5 8-4 8 1v8c0 4 5 4 5 0V9" stroke="#9bd9c7" stroke-width="3" stroke-linecap="round"/>'),
};

function engrave() {
  const repeat = (n, draw) => Array.from({ length: n }, (_, i) =>
    `<g transform="rotate(${(360 * i) / n})">${draw(i)}</g>`).join("");
  const ticks = repeat(180, i =>
    `<path d="M0 -236v${i % 15 === 0 ? 11 : i % 5 ? 3 : 7}" opacity="${i % 5 ? 0.28 : 0.72}"/>`);
  const rose = repeat(24, i => i % 6 === 0
    ? '<path d="M0-251l4.5 13-4.5 14-4.5-14Z" fill="#eaeee7" stroke="currentColor" stroke-width=".75"/><path d="M0-251v27l-4.5-14Z" fill="currentColor" opacity=".72"/>'
    : '<path d="M0-239l1.8 3-1.8 3-1.8-3Z" fill="currentColor" opacity=".48"/>');
  const petals = repeat(14, () => '<path d="M0-68Q-46-108 0-148Q46-108 0-68Z"/>');
  const rays = repeat(96, i => `<path d="M0-74v-${i % 4 === 0 ? 24 : i % 2 ? 8 : 14}"/>`);

  $("engraving").innerHTML = `
    <g fill="none" stroke="currentColor" stroke-width=".7">
      <circle r="240" opacity=".36"/><circle r="236" opacity=".62"/>
      <circle r="222" opacity=".28"/><circle r="218" opacity=".16"/>
      ${ticks}${rose}
      <circle r="181" opacity=".68"/><circle r="176" stroke-dasharray="1.4 5" opacity=".46"/>
      <circle r="149" opacity=".18"/><circle r="136" opacity=".22" stroke-dasharray="2 6"/>
      <g class="petals-drift" opacity=".16">${petals}</g>
      <circle r="108" opacity=".22"/>
      <circle r="102" stroke-dasharray="1.2 4.5" opacity=".42"/>
      <g opacity=".36">${rays}</g>
      <circle r="70" opacity=".65"/><circle r="65" opacity=".32"/>
      <g class="satellites">${repeat(7, () => '<path d="M0-156l2.6 4.6-2.6 4.6-2.6-4.6Z" fill="#c4452b" opacity=".56"/><circle cy="-112" r="1.9" fill="#8f774d"/>')}</g>
    </g>`;
}

export function createOrbit({ manage, selectAgent }) {
  engrave();
  let items = [], angle = 0, selected = "", snapshot = "";
  const nodeLayer = $("nodes");
  const dial = $("sky");
  const hub = $("spin");
  const isMesh = () => document.body.dataset.view === "mesh";

  function pulseHub() {
    hub.classList.remove("pulsing");
    void hub.offsetWidth;
    hub.classList.add("pulsing");
  }

  function turn(index) {
    if (index < 0 || !items.length) return;
    const step = 360 / items.length;
    const diff = -index * step - angle;
    angle += diff - 360 * Math.round(diff / 360);
    dial.style.setProperty("--angle", angle + "deg");
    selected = items[index].id;
    [...nodeLayer.children].forEach((node, i) => {
      node.classList.toggle("chosen", i === index);
      node.setAttribute("aria-pressed", String(i === index));
      $("spokes").children[i]?.classList.toggle("chosen", i === index);
    });
    selectAgent(selected);
  }

  function render(data, agentId, verifiedMap = {}) {
    items = data.agents || [];
    const verKey = Object.entries(verifiedMap).map(([k, v]) => `${k}:${v?.ok ? 1 : 0}:${v?.configLinked ? 1 : 0}`).join("|");
    const key = JSON.stringify([items, verKey]);
    if (snapshot === key) {
      if (selected !== agentId) turn(items.findIndex(a => a.id === agentId));
      return;
    }
    snapshot = key;

    const spokes = [];
    nodeLayer.innerHTML = items.map((agent, i) => {
      const deg = (360 * i) / items.length;
      const kind = agentState(agent, verifiedMap[agent.id]);
      spokes.push(`<g class="${kind}" transform="rotate(${deg})">
        <path d="M0 -68Q-19 -130 0 -180"/><circle r="2.3" cx="-9" cy="-126"/></g>`);
      return `<button type="button" class="orb ${kind}" style="--phase:${deg}deg"
        aria-label="${esc(agent.label)} · ${kind}" title="${esc(agent.label)}" data-index="${i}">
        <span class="socket">${AGENT_GLYPHS[agent.id]}</span>
        <span class="orb-label">${esc(agent.label)}</span></button>`;
    }).join("");
    $("spokes").innerHTML = spokes.join("");

    turn(Math.max(0, items.findIndex(a => a.id === agentId)));
  }

  function step(dir) {
    if (items.length < 2) return;
    const i = items.findIndex(a => a.id === selected);
    pulseHub();
    turn((i + dir + items.length) % items.length);
  }

  hub.onclick = () => step(1);

  dial.addEventListener("keydown", e => {
    if (!["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    step(e.key === "ArrowLeft" ? -1 : 1);
  });

  let lastWheel = -Infinity;
  dial.addEventListener("wheel", e => {
    if (window.innerWidth <= 720 || e.ctrlKey || Math.abs(e.deltaY) < 12 || !items.length) return;
    e.preventDefault();
    if (performance.now() - lastWheel < 300) return;
    lastWheel = performance.now();
    step(Math.sign(e.deltaY));
  }, { passive: false });

  nodeLayer.onclick = e => {
    const btn = e.target.closest("[data-index]");
    if (!btn) return;
    const i = Number(btn.dataset.index);
    pulseHub();
    turn(i);
    if (!isMesh()) manage(items[i].id);
  };

  return render;
}
