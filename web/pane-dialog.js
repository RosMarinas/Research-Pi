// Only this conversation becomes inert; other tiles remain usable.
export function openPaneDialog(dialog) {
  const surface = dialog.parentElement;
  const previous = surface.getRootNode().activeElement;
  const scrim = document.createElement("div");
  scrim.className = "pane-scrim";
  const siblings = [...surface.children].filter(
    (node) => node !== dialog && !node.inert,
  );
  for (const node of siblings) node.inert = true;
  surface.insertBefore(scrim, dialog);
  const escape = (event) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true })))
      dialog.close("");
  };
  dialog.addEventListener("keydown", escape);
  dialog.addEventListener(
    "close",
    () => {
      scrim.remove();
      for (const node of siblings) node.inert = false;
      dialog.removeEventListener("keydown", escape);
      if (
        document.activeElement === document.body ||
        document.activeElement === surface.getRootNode().host
      )
        previous?.focus({ preventScroll: true });
    },
    { once: true },
  );
  dialog.show();
}
