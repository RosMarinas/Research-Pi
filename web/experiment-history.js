import {evidenceList} from "./evidence.js";
import { skeleton } from "./ui.js";
import { actionIcon } from "./icons.js";
import { drawTracks, compareExperiments } from "./experiment-views.js";
function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
}
const judgments = { valid: "Valid", invalid: "Invalid", inconclusive: "Inconclusive" };
const date = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
  hour12: false,
});
export function mountExperimentHistory(root, fetchHistory, context) {
  const tools = node("div", "", "experiment-tools");
  const track = node("select");
  track.setAttribute("aria-label", "Research track");
  const search = node("input");
  search.type = "search";
  search.placeholder = "Search question, conclusion, or run ID";
  search.setAttribute("aria-label", search.placeholder);
  const refresh = actionIcon(node("button"), "refresh", "Refresh experiments");
  const list = node("div", "", "experiment-list");
  const mode = node("select");
  mode.setAttribute("aria-label", "Ledger view");
  mode.append(
    new Option("Timeline", "list"),
    new Option("Tracks", "graph"),
    new Option("Compare", "compare"),
  );
  mode.onchange = draw;
  tools.append(track, mode, refresh, search);
  root.append(tools, list);
  let records,
    loading = false,
    limit = 25;
  const expanded = new Set();
  const question = node("select");
  question.setAttribute("aria-label","Research question");
  question.hidden = true;
  tools.prepend(question);
  let target = "";
  const relations={test:"直接检验",context:"背景",origin:"引出问题",dependency:"影响前提",review:"判断依据"};
  function draw() {
    const term = search.value.trim().toLowerCase();
    const matches = (records || []).filter(
      (r) =>
        (!question.value || (question.value==="__none" ? r.kind==="experiment" && !r.links?.length : r.links?.some(x=>x.ref===question.value))) &&
        (!track.value ||
          track.value === r.track ||
          track.value === r.previousTrack ||
          (track.value === "__none" && !r.track)) &&
        (!term ||
          [r.title, r.trackLabel, r.id, ...r.fields.map(([, v]) => v)]
            .join(" ")
            .toLowerCase()
            .includes(term)),
    );
    if(target) {
      const index=matches.findIndex(r=>r.id===target);
      if(index>0)matches.unshift(...matches.splice(index,1));
    }
    list.replaceChildren();
    if (!matches.length) {
      list.append(
        node(
          "p",
          records?.length ? "No matching records" : "No experiment records in this worktree yet",
        ),
      );
      return;
    }
    if (mode.value === "graph") {
      const authoritativeTrack = (records || []).find(
        (r) => typeof r?.activeTrackRef === "string",
      )?.activeTrackRef;
      return drawTracks(list, matches, { activeTrack: authoritativeTrack });
    }
    if (mode.value === "compare") return compareExperiments(list, matches);
    for (const r of matches.slice(0, limit)) {
      const item = node("details", "", "experiment-event");
      const key = r.kind + ":" + r.id;
      item.open = expanded.has(key);
      const summary = node("summary");
      const at = Date.parse(r.at);
      const judgmentKey =
        r.kind === "transition"
          ? "transition"
          : Object.hasOwn(judgments, r.judgment)
            ? r.judgment
            : "";
      const judgmentLabel =
        r.kind === "transition"
          ? "Track pivot"
          : judgments[r.judgment] || "Experiment";
      const meta = node("small", "", "experiment-meta");
      if (Number.isFinite(at))
        meta.append(node("span", date.format(at), "experiment-date"));
      const badge = node("span", judgmentLabel, "experiment-judgment");
      if (judgmentKey) {
        badge.dataset.judgment = judgmentKey;
        item.dataset.judgment = judgmentKey;
      }
      meta.append(badge);
      if(r.evidenceMode)meta.append(node("small",r.evidenceMode));
      summary.append(meta, node("strong", r.title));
      if(r.links?.length && context?.openQuestion){
        const refs=node("span","","rf-links");
        for(const x of r.links) {
          const btn=node("button",(relations[x.role]||x.role)+" · "+(x.key||x.ref)+" ↗");
          btn.title=x.question;
          btn.onclick=e=>{e.preventDefault();e.stopPropagation();context.openQuestion(x.ref)};
          refs.append(btn);
        }
        summary.append(refs);
      }
      const takeaway = r.fields.find(
        ([label]) => label === (r.kind === "transition" ? "Pivot reason" : "Conclusion"),
      );
      if (takeaway)
        summary.append(node("span", takeaway[1], "experiment-takeaway"));
      const metrics = Object.entries(r.metrics || {}).filter(([, value]) => Number.isFinite(value));
      if (metrics.length) {
        const values = node("span", "", "experiment-metrics");
        for (const [label, value] of metrics.slice(0, 4)) {
          const field = node("span", label + " ");
          field.append(node("b", String(value)));
          values.append(field);
        }
        summary.append(values);
      }
      const content = node("dl");
      function fill() {
        if (content.childElementCount) return;
        for (const [label, value] of r.fields) {
          if(context && ["Artifacts","Registration","Authority"].includes(label)){
            const dd=node("dd");dd.append(evidenceList(Array.isArray(value)?value:[value],context.project,context.openFile));
            content.append(node("dt",label),dd);continue;
          }
          content.append(
            node("dt", label),
            node("dd", Array.isArray(value) ? value.join("\n") : value),
          );
        }
      }
      if (item.open) fill();
      item.ontoggle = () => {
        if (!item.isConnected) return;
        if (item.open) {
          expanded.add(key);
          fill();
        } else expanded.delete(key);
      };
      item.append(summary, content);
      list.append(item);
    }
    if (limit < matches.length) {
      const more = node("button", "Show more · " + (matches.length - limit));
      more.onclick = () => {
        limit += 25;
        draw();
      };
      list.append(more);
    }
  }
  track.onchange = question.onchange = search.oninput = () => {
    target="";
    limit = 25;
    draw();
  };
  async function load(force = false) {
    if (loading || (records && !force)) return;
    loading = true;
    refresh.disabled = true;
    if (!records) skeleton(list);
    try {
      records = await fetchHistory();
      const q=question.value;
      const questions=new Map(records.flatMap(r=>(r.links||[]).map(x=>[x.ref,x.question])));
      question.replaceChildren(new Option("全部问题",""),...[...questions].map(([id,title])=>new Option(id+" · "+title.slice(0,60),id)),new Option("未关联","__none"));
      question.hidden=!questions.size;
      question.value=questions.has(q)||q==="__none"?q:"";
      const selected = track.value;
      const names = new Map();
      for (const r of records) {
        const key = r.track || "__none";
        if (!names.has(key))
          names.set(
            key,
            r.trackLabel === "initial project track" ||
              r.track === "project:initial"
              ? "Initial track"
              : r.trackLabel || r.track || "Unlabeled track",
          );
      }
      track.replaceChildren(
        new Option("All tracks", ""),
        ...[...names].map(([k, v]) => new Option(v, k)),
      );
      track.value = names.has(selected) ? selected : "";
      draw();
    } catch (err) {
      list.textContent = err.message;
    } finally {
      refresh.disabled = false;
      loading = false;
    }
  }
  refresh.onclick = () => load(true);
  load.focus = async ({id,ref})=>{
    await load(true);
    target=id||"";
    question.value=ref||"";
    if(id)expanded.add("experiment:"+id);
    track.value=search.value="";
    mode.value="list";limit=25;draw();root.scrollTop=0;
  };
  return load;
}
