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

export function messageCopyButton(getText, options = {}) {
  const {
    labeled = false,
    label: idleLabel = "Copy",
    copiedLabel = "Copied",
    title = labeled ? "Copy response (Markdown)" : "Copy",
  } = options;
  const button = document.createElement("button");
  button.type = "button";
  button.className = labeled
    ? "message-copy message-copy-pill"
    : "message-copy icon-action";
  button.title = title;
  button.setAttribute("aria-label", title);
  const glyph = document.createElement("span");
  const textNode = document.createElement("span");
  textNode.className = "copy-label";
  textNode.setAttribute("aria-live", "polite");
  button.append(glyph, textNode);
  let timer;
  function show(symbol, text, copied = false) {
    icon(glyph, symbol);
    textNode.textContent = text;
    textNode.hidden = !text;
    if (copied) {
      button.dataset.copied = "true";
      button.setAttribute("aria-label", copiedLabel);
    } else {
      delete button.dataset.copied;
      button.setAttribute("aria-label", text === "Failed" ? "Copy failed" : title);
    }
  }
  show("copy", labeled ? idleLabel : "", false);
  button.onclick = async () => {
    const copied = await copyToClipboard(getText());
    clearTimeout(timer);
    show(copied ? "check" : "close", copied ? copiedLabel : "Failed", copied);
    timer = setTimeout(
      () => show("copy", labeled ? idleLabel : "", false),
      1600,
    );
    timer?.unref?.();
  };
  return button;
}
