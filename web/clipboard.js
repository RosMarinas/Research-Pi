import { icon } from "./icons.js";

export async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const fallback = document.createElement("textarea");
    fallback.value = text;
    fallback.readOnly = true;
    fallback.style.cssText = "position:fixed;opacity:0;pointer-events:none";
    let focused = document.activeElement;
    while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
    document.body.append(fallback);
    try {
      fallback.select();
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      fallback.remove();
      focused?.focus?.({ preventScroll: true });
    }
  }
}

export function messageCopyButton(getText) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-copy";
  button.title = "复制消息原文";
  const glyph = document.createElement("span");
  const label = document.createElement("span");
  label.setAttribute("aria-live", "polite");
  button.append(glyph, label);
  let timer;
  function show(symbol, text) {
    icon(glyph, symbol);
    label.textContent = text;
  }
  show("copy", "复制");
  button.onclick = async () => {
    const copied = await copyToClipboard(getText());
    clearTimeout(timer);
    show(copied ? "check" : "close", copied ? "已复制" : "复制失败");
    timer = setTimeout(() => show("copy", "复制"), 1600);
  };
  return button;
}
