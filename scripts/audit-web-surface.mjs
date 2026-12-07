// Inventory the installed Pi version. A discoverable command is not evidence
// that its dialogs, state changes or cancellation work in a browser.
import { readdir, readFile } from "node:fs/promises";
import { BUILTIN_SLASH_COMMANDS } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js";
import { KEYBINDINGS } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";

import { webCoreCommands } from "../web/commands.js";

const root = new URL("../", import.meta.url);
const read = path => readFile(new URL(path, root), "utf8");
const groups = {
  "Equivalent browser action (not command)": ["quit"],
  "Missing command workflow": ["settings","scoped-models","export","import","share","bug","changelog","hotkeys","fork","clone","trust","login","logout","reload"],
};
const classification = new Map(Object.entries(groups).flatMap(([group,names]) => names.map(n => [n,group])));
for (const command of webCoreCommands) classification.set(command.name, command.route);
const commands = BUILTIN_SLASH_COMMANDS.map(({name}) => ({name, route: classification.get(name) || "Needs review"}));
const uiTypes = await read("node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts");
const uiInterface = uiTypes.split("export interface ExtensionUIContext {")[1].split("\n}")[0].replace(/\/\*[\s\S]*?\*\//g,"");
const uiMethods = [...new Set([...uiInterface.matchAll(/^    (\w+)(?:<[^>]+>)?\(/gm)].map(m=>m[1]))];
const extensions = [], nativeUI = [], tools = [];
for (const dir of [".pi/extensions",".pi/lib",".pi/vendor"]) {
  for (const file of (await readdir(new URL(dir,root),{recursive:true})).sort()) {
    if (!/\.(?:ts|m?js)$/.test(file) || file.endsWith(".d.ts")) continue;
    const path = dir+"/"+file, lines=(await read(path)).split("\n");
    for (const [i,line] of lines.entries()) {
      if (/\bregisterTool\(\s*\{/.test(line)) {
        const name = /\bname:\s*["']([^"']+)/.exec(lines.slice(i,i+6).join("\n"))?.[1];
        tools.push({name:name ?? "(dynamic)", source:path+":"+(i+1)});
      }
      const registration = /\bregisterCommand\(\s*["']([^"']+)["']/.exec(line);
      if (registration) extensions.push({name:registration[1],source:path+":"+(i+1)});
      const call = /\bui\??\.(custom|editor|onTerminalInput|setWidget|setEditorText|setFooter|setHeader)\b/.exec(line);
      if (call) nativeUI.push({operation:call[1],source:path+":"+(i+1)});
    }
  }
}
const keybindings = Object.entries(KEYBINDINGS).map(([action,{defaultKeys,description}])=>({action,defaultKeys,description}));
const version=JSON.parse(await read("node_modules/@earendil-works/pi-coding-agent/package.json")).version;
const report={version,commands,keybindings,extensions,tools,uiMethods,nativeUI};
if(process.argv.includes("--json")) console.log(JSON.stringify(report,null,2));
else {
  console.log("Pi Core",version,"·",commands.length,"built-ins ·",keybindings.length,"keybindings ·",extensions.length,"literal command registrations ·",nativeUI.length,"UI call sites");
  for (const group of new Set(commands.map(c=>c.route))) console.log(group, commands.filter(c=>c.route===group).map(c=>"/"+c.name).join(" "));
  console.log("Use --json for individual keys and extension source locations.");
}
if(commands.some(c=>!classification.has(c.name))) process.exitCode=1;
