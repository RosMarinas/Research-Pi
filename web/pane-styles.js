let sheets;
export function adoptPaneStyles(root) {
  sheets ??= Array.from(
    document.querySelectorAll("link[data-pane-style]"),
    (link) => {
      const sheet = new CSSStyleSheet({ baseURL: link.href });
      sheet.replaceSync(
        Array.from(link.sheet.cssRules, (rule) => rule.cssText).join("\n"),
      );
      return sheet;
    },
  );
  root.adoptedStyleSheets = sheets;
}
