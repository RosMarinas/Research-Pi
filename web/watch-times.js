import { icon } from "./icons.js";
import { openPaneDialog } from "./pane-dialog.js";
import { createDialogChrome, h, setText } from "./ui.js";
import { watchClock, watchInterval } from "./tool-activity.js";

const types = { timer: "Timer", slurm: "Slurm", file: "File", pid: "PID" };
const pad = n => String(n).padStart(2, "0");

function duration(seconds, countdown = false) {
  const hours = Math.floor(seconds / 3600);
  const mins = pad(Math.floor(seconds / 60) % 60), secs = pad(seconds % 60);
  if (countdown) return (hours ? hours + "h " : "") + mins + "m " + secs + "s";
  return (hours ? hours + ":" : "") + mins + ":" + secs;
}

export function watchTime(watch, now) {
  if (watch.at) {
    const left = Math.ceil((Date.parse(watch.at) - now) / 1000);
    return left > 0 ? "in " + duration(left, true) : "Due";
  }
  const elapsed = Math.max(0, Math.floor((now - Date.parse(watch.createdAt)) / 1000));
  return "Watching " + duration(elapsed);
}

export function mountWatchTimes(root, { actorId, actorLabel, poller, signal }) {
  const key = Symbol("watch times");
  const counter = h("span"), time = h("span", { className: "watch-target" }), more = h("span");
  const glyph = h("span");
  icon(glyph, "clock");
  const button = h("button", {
    className: "watch-summary", hidden: true, type: "button", "aria-haspopup": "dialog",
  }, glyph, counter, time, more);
  root.querySelector("#leader-dock").before(button);
  let watches = [], panel, clocks = [];

  function showDetails() {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    panel.titleEl.textContent = "Active watches · " + zone;
    clocks = [];
    panel.body.replaceChildren(...watches.map(w => {
      const owner = w.ownerActorId ? actorLabel?.(w.ownerActorId) || w.ownerActorId : "Leader";
      const schedule = w.at ? "Next " + new Date(w.at).toLocaleString() :
        "Started " + new Date(w.createdAt).toLocaleString();
      const repeat = w.everyMs ? " · Every " + watchInterval(w.everyMs) : "";
      const deadline = w.deadlineAt ? " · Timeout " + new Date(w.deadlineAt).toLocaleString() : "";
      const clock = h("span", { className: "watch-counter" }, watchTime(w, Date.now()));
      clocks.push(clock);
      return h("div", { className: "watch-entry" },
        h("div", null, types[w.kind] + " · " + owner, clock),
        h("strong", null, w.label),
        h("small", null, schedule + repeat + deadline));
    }));
    if (!watches.length) panel.body.textContent = "No active watches";
  }

  button.onclick = () => {
    panel = createDialogChrome({ className: "session-controls-dialog watch-panel", ariaLabel: "Active watches" });
    showDetails();
    root.querySelector(".tile-client").append(panel.dlg);
    panel.dlg.onclose = () => {
      panel.dlg.remove();
      panel = null;
      clocks = [];
    };
    openPaneDialog(panel.dlg);
    panel.closeBtn.focus();
  };

  // The Host advances or retires each watch. Only the relative text ticks locally.
  function tick() {
    const now = Date.now();
    setText(counter, watchTime(watches[0], now));
    clocks.forEach((node, i) => setText(node, watchTime(watches[i], now)));
    poller.schedule(key, key, tick, 1000);
  }
  signal.addEventListener("abort", () => poller.cancel(key), { once: true });
  return (rows = []) => {
    watches = actorId === "leader" ? rows : rows.filter(w => w.ownerActorId === actorId);
    if (panel) showDetails();
    button.hidden = !watches.length;
    if (button.hidden) {
      button.title = counter.textContent = time.textContent = more.textContent = "";
      return poller.cancel(key);
    }
    const first = watches[0];
    const target = first.at || first.deadlineAt;
    time.textContent = target ? (first.at ? "· " : "· timeout ") + watchClock(target) : "";
    more.textContent = watches.length > 1 ? "+" + (watches.length - 1) : "";
    button.title = "Active watches · " + first.label + (target ? " · " + new Date(target).toLocaleString() : "");
    tick();
  };
}
