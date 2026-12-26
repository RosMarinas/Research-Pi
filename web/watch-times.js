import { icon } from "./icons.js";
import { openPaneDialog } from "./pane-dialog.js";
import { createDialogChrome, h, setText } from "./ui.js";
import { watchClock, watchInterval } from "./tool-activity.js";

const types = { timer: "Timer", command: "Command", slurm: "Slurm", file: "File", pid: "PID" };
const pad = n => String(n).padStart(2, "0");

function duration(seconds, countdown = false) {
  const hours = Math.floor(seconds / 3600);
  const mins = pad(Math.floor(seconds / 60) % 60), secs = pad(seconds % 60);
  if (countdown) return (hours ? hours + "h " : "") + mins + "m " + secs + "s";
  return (hours ? hours + ":" : "") + mins + ":" + secs;
}

function nextCheck(watch) {
  return watch.nextCheckAt && (!watch.deadlineAt || watch.nextCheckAt <= watch.deadlineAt) ? watch.nextCheckAt : undefined;
}

function watchIssue(watch, now) {
  if (watch.lastError) return watch.deliveryState === "pending" || watch.kind === "timer" ? "Delivery failed" : "Probe failed";
  if (watch.deliveryState === "queued" || watch.deliveryState === "pending")
    return now - Date.parse(watch.settledAt || watch.createdAt) >= 60000 ? "Delivery delayed" : "";
  if (watch.at) return now - Date.parse(watch.at) >= 60000 ? "Overdue" : "";
  if (watch.intervalMs && watch.nextCheckAt)
    return now - Date.parse(nextCheck(watch) || watch.deadlineAt) >= 120000 ? "No recent probe" : "";
  return now - Date.parse(watch.lastCheckedAt || watch.createdAt) >= 120000 ? "No recent probe" : "";
}

export function watchTime(watch, now) {
  const issue = watchIssue(watch, now);
  if (issue) return issue;
  if (watch.deliveryState === "pending" || watch.deliveryState === "queued") return "Awaiting delivery";
  const scheduled = watch.at || nextCheck(watch);
  if (scheduled) {
    const left = Math.ceil((Date.parse(scheduled) - now) / 1000);
    return left > 0 ? "in " + duration(left, true) : "Due";
  }
  if (!watch.lastCheckedAt) return "Registered";
  return watch.slurmState || "Watching";
}

export function mountWatchTimes(root, { actorId, actorLabel, poller, signal }) {
  const key = Symbol("watch times");
  const counter = h("span"), time = h("span", { className: "watch-target" }), more = h("span");
  const glyph = h("span");
  icon(glyph, "clock");
  const button = h("button", {
    className: "watch-summary", hidden: true, type: "button", "aria-haspopup": "dialog", "aria-live": "off",
  }, glyph, counter, time, more);
  root.querySelector("#leader-dock").before(button);
  let watches = [], panel, clocks = [];

  function showDetails() {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    panel.titleEl.textContent = "Active watches · " + zone;
    clocks = [];
    panel.body.replaceChildren(...watches.map(w => {
      const owner = w.ownerActorId ? actorLabel?.(w.ownerActorId) || w.ownerActorId : "Leader";
      const schedule = w.deliveryState ? "Waiting since " + new Date(w.settledAt || w.createdAt).toLocaleString() :
        w.at ? "Next " + new Date(w.at).toLocaleString() :
        nextCheck(w) ? "Next check " + new Date(w.nextCheckAt).toLocaleString() :
        "Started " + new Date(w.createdAt).toLocaleString();
      const repeat = w.everyMs || w.intervalMs ? " · Every " + watchInterval(w.everyMs || w.intervalMs) : "";
      const attempts = w.runs != null ? " · Checks " + w.runs + (w.maxRuns ? "/" + w.maxRuns : "") : "";
      const deadline = w.deadlineAt ? " · Timeout " + new Date(w.deadlineAt).toLocaleString() : "";
      const clock = h("span", { className: "watch-counter" }, watchTime(w, Date.now()));
      clocks.push(clock);
      const cluster = w.kind === "slurm" || w.kind === "command" ? " · " + (w.sshTarget || "local") + (w.jobId ? " / " + w.jobId : "") : "";
      return h("div", { className: "watch-entry" },
        h("div", null, types[w.kind] + cluster + " · " + owner, clock),
        h("strong", null, w.label),
        w.lastError && h("small", {className:"watch-error"}, w.lastError),
        w.lastCheckedAt && h("small", null, "Last checked " + new Date(w.lastCheckedAt).toLocaleString()),
        h("small", null, schedule + repeat + attempts + deadline));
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
    const problem = watches.find(w => w.lastError) || watches.find(w => watchIssue(w, now));
    const first = problem || watches[0];
    const target = !first.deliveryState && (first.at || nextCheck(first) || first.deadlineAt);
    button.classList.toggle("watch-alert", !!problem);
    setText(counter, watchTime(first, now));
    setText(time, problem ? "· " + (first.sshTarget || types[first.kind]) :
      target ? (first.at ? "· " : nextCheck(first) ? "· check " : "· timeout ") + watchClock(target) : "");
    button.title = [counter.textContent, first.label, first.lastError || (target && new Date(target).toLocaleString())].filter(Boolean).join(" · ");
    clocks.forEach((node, i) => {
      node.classList.toggle("watch-error", !!watchIssue(watches[i], now));
      setText(node, watchTime(watches[i], now));
    });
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
    more.textContent = watches.length > 1 ? "+" + (watches.length - 1) : "";
    tick();
  };
}
