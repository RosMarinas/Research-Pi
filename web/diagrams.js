// A single opaque-origin worker frame handles visible charts in this document.
let frame,
  ready = false,
  active;
const queue = new Set(),
  charts = new Set();
function pump() {
  if (!ready || active || !queue.size) return;
  const chart = queue.values().next().value;
  queue.delete(chart);
  const channel = crypto.randomUUID();
  active = { chart, channel, theme: chart.theme };
  const style = getComputedStyle(chart);
  frame.contentWindow.postMessage(
    {
      kind: "pi-render-diagram",
      channel,
      source: chart.source,
      dark: style.colorScheme === "dark",
      colors: [
        "--secondary-container",
        "--ink",
        "--primary",
        "--theme-link",
        "--primary-container",
        "--theme-compose",
      ].map((k) => style.getPropertyValue(k).trim()),
    },
    "*",
  );
}
window.addEventListener("message", (event) => {
  if (
    !active ||
    event.source !== frame?.contentWindow ||
    event.origin !== "null" ||
    event.data?.kind !== "pi-diagram" ||
    event.data.channel !== active.channel
  )
    return;
  const { chart, theme } = active;
  active = null;
  if (chart.isConnected && chart.theme === theme) chart.finish(event.data);
  pump();
});
window.addEventListener("rpi-theme-change", () => {
  for (const chart of charts) chart.request();
});
const visible = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      entry.target.visible = entry.isIntersecting;
      if (entry.isIntersecting) entry.target.request();
      else queue.delete(entry.target);
    }
  },
  { rootMargin: "300px" },
);
class PiDiagram extends HTMLElement {
  connectedCallback() {
    charts.add(this);
    this.preview = document.createElement("img");
    this.preview.alt = "Mermaid diagram";
    this.preview.hidden = true;
    this.details = document.createElement("details");
    const summary = document.createElement("summary"),
      code = document.createElement("pre");
    summary.textContent = "Mermaid source";
    code.textContent = this.source;
    this.details.append(summary, code);
    this.error = document.createElement("div");
    this.error.className = "diagram-error";
    this.replaceChildren(this.preview, this.error, this.details);
    visible.observe(this);
  }
  request() {
    this.theme =
      document.documentElement.dataset.mode +
      ":" +
      document.documentElement.dataset.palette;
    if (!this.visible || this.drawn === this.theme) return;
    if (!frame) {
      frame = document.createElement("iframe");
      frame.className = "diagram-service";
      frame.title = "Diagram renderer";
      frame.setAttribute("aria-hidden", "true");
      frame.tabIndex = -1;
      frame.sandbox = "allow-scripts";
      frame.referrerPolicy = "no-referrer";
      frame.onload = () => {
        ready = true;
        pump();
      };
      frame.src = new URL("./diagram.html", import.meta.url);
      document.body.append(frame);
    }
    queue.add(this);
    pump();
  }
  finish(result) {
    this.drawn = this.theme;
    if (result.type === "svg") {
      const svg = window.DOMPurify.sanitize(result.svg, {
        USE_PROFILES: { svg: true, svgFilters: true },
        FORBID_TAGS: [
          "foreignObject",
          "script",
          "image",
          "a",
          "animate",
          "set",
        ],
      });
      this.preview.src =
        "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      this.preview.hidden = false;
      this.error.textContent = "";
    } else {
      this.preview.hidden = true;
      this.error.textContent = "Mermaid · " + result.message;
      this.details.open = true;
    }
  }
  disconnectedCallback() {
    charts.delete(this);
    visible.unobserve(this);
    queue.delete(this);
    this.drawn = null;
    if (!charts.size) {
      frame?.remove();
      frame = null;
      ready = false;
      active = null;
    }
  }
}
customElements.define("pi-diagram", PiDiagram);
export function diagrams(fragment) {
  for (const code of fragment.querySelectorAll("pre > code.language-mermaid")) {
    const figure = document.createElement("pi-diagram");
    figure.source = code.textContent.trimEnd();
    code.parentElement.replaceWith(figure);
  }
}
