const drawing = document.querySelector("#drawing");
let revision = 0,
  channel;
function report(type, details) {
  parent.postMessage({ kind: "pi-diagram", channel, type, ...details }, "*");
}
window.addEventListener("message", async (event) => {
  if (
    event.source !== parent ||
    event.data?.kind !== "pi-render-diagram" ||
    typeof event.data.source !== "string"
  )
    return;
  const input = event.data;
  channel = input.channel;
  const current = ++revision;
  try {
    if (input.source.length > 50000) throw Error("Diagram exceeds 50,000 characters");
    const colors =
      Array.isArray(input.colors) &&
      input.colors.length === 6 &&
      input.colors.every((c) => /^#[a-f0-9]{6}$/i.test(c))
        ? input.colors
        : null;
    const themeVariables = colors
      ? {
          primaryColor: colors[0],
          primaryTextColor: colors[1],
          primaryBorderColor: colors[2],
          lineColor: colors[3],
          secondaryColor: colors[4],
          tertiaryColor: colors[5],
          darkMode: input.dark,
        }
      : {};
    window.mermaid.initialize({
      startOnLoad: false,
      theme: colors ? "base" : input.dark ? "dark" : "default",
      securityLevel: "strict",
      suppressErrorRendering: true,
      htmlLabels: false,
      flowchart: { htmlLabels: false, useMaxWidth: true },
      themeVariables: {
        ...themeVariables,
        fontFamily: "system-ui, sans-serif",
      },
    });
    const { svg } = await window.mermaid.render("drawing-" + current, input.source);
    if (revision !== current) return;
    const template = document.createElement("template");
    template.innerHTML = svg;
    const root = template.content.querySelector("svg");
    if (!root) throw Error("No SVG generated");
    root
      .querySelectorAll("script,iframe,object,embed,foreignObject,image")
      .forEach((n) => n.remove());
    root.querySelectorAll("a").forEach((a) => a.replaceWith(...a.childNodes));
    for (const n of [root, ...root.querySelectorAll("*")])
      for (const attr of [...n.attributes])
        if (/^on/i.test(attr.name)) n.removeAttribute(attr.name);
    report("svg", { svg: new XMLSerializer().serializeToString(root) });
  } catch (e) {
    if (current === revision) {
      drawing.replaceChildren();
      report("error", {
        message: String(e.message || "Unable to parse diagram syntax").slice(0, 450),
      });
    }
  }
});
