import { element } from "./ui.js";
let pending;
export function stageStarter(project, pane, prompt) {
  pending = { project, pane, prompt };
}
export function takeStarter(project, pane) {
  if (pending?.project !== project || pending.pane !== pane) return "";
  const prompt = pending.prompt;
  pending = undefined;
  return prompt;
}
export function starterCards(select) {
  const cards = element("div", "", "starter-cards");
  for (const text of [
    "Summarize this project's current research goals",
    "Review recent experiments and conclusions",
    "List currently running tasks",
  ]) {
    const b = element("button", text);
    b.onclick = () => select(text);
    cards.append(b);
  }
  cards.append(element("small", "⌘K Quick Jump · Esc Esc History"));
  return cards;
}
