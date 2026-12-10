if (parent !== window && new URLSearchParams(location.search).has("pane")) {
  // An already open pre-component workspace can still request its old iframe URL.
  const reload = document.createElement("button");
  reload.textContent = "UI updated · Reload workspace";
  reload.onclick = () => parent.location.reload();
  document.body.replaceChildren(reload);
} else {
  await import("./workspace.js");
}
