import { icon } from "./icons.js";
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
const DEFAULT_STARTERS = [
  ["folder", "Summarize this project's current research goals"],
  ["layers", "Review recent experiments and conclusions"],
  ["play", "List currently running tasks"],
];
export function starterCards(select, heading = "Start a conversation", items = DEFAULT_STARTERS) {
  const cards = element("section", "", "starter-cards");
  cards.append(element("h2", heading));
  for (const [glyph, text] of items) {
    const button = element("button");
    const mark = element("span"), arrow = element("span");
    icon(mark, glyph);
    icon(arrow, "next");
    button.append(mark, element("span", text), arrow);
    button.onclick = () => select(text);
    cards.append(button);
  }
  return cards;
}
