import { element } from "./ui.js";
import { api } from "./api.js";
const memory = /^P:[^/]+(?:\/B:[^/]+)?\/S:[^/]+\/E:[^/\s]+$/;
export function evidenceList(values, project, openFile) {
  const box = element("div", "", "evidence-list");
  for (const value of values) {
    const ref = String(value);
    if (memory.test(ref)) {
      const details = element("details"),
        body = element("p");
      details.append(
        element("summary", "Memory · " + ref.split("/E:").at(-1)),
        body,
      );
      details.ontoggle = async () => {
        if (!details.open || body.textContent) return;
        body.textContent = "Loading…";
        try {
          body.textContent = (
            await api(
              "/api/worktrees/" +
                project.id +
                "/memory-entry?ref=" +
                encodeURIComponent(ref),
            )
          )
            .map((e) => e.text)
            .join("\n");
        } catch (e) {
          body.textContent = e.message;
        }
      };
      box.append(details);
      continue;
    }
    if (/^https?:\/\//i.test(ref)) {
      const a = element("a", ref);
      a.href = ref;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      box.append(a);
      continue;
    }
    const mediaHash = /#(?:t=(\d+(?:\.\d+)?)|(?:tick|frame)=(\d+))$/i;
    if (
      !ref.includes("\n") &&
      /\.[a-z\d]{1,8}(?:#(?:L\d+(?:-L?\d+)?|t=\d+(?:\.\d+)?|tick=\d+|frame=\d+))?$/i.test(
        ref,
      ) &&
      !/^\w+:\/\//.test(ref)
    ) {
      const b = element("button", ref.split("/").at(-1));
      b.title = ref;
      const match = ref.match(mediaHash);
      if (match) {
        const cleanPath = ref.slice(0, match.index);
        const opts = match[1]
          ? { videoTime: match[1] }
          : { videoTick: match[2] };
        b.onclick = () => openFile(cleanPath, opts);
      } else {
        b.onclick = () => openFile(ref);
      }
      box.append(b);
      continue;
    }
    box.append(element("span", ref));
  }
  return box;
}
