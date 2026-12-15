import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
const run = promisify(execFile);
let pending = false;
export async function chooseFolder() {
  if (process.platform !== "darwin") return { available: false };
  if (pending) throw Error("Folder picker is already open");
  pending = true;
  try {
    const { stdout } = await run(
      "/usr/bin/osascript",
      [
        "-e",
        "activate",
        "-e",
        'POSIX path of (choose folder with prompt "Choose Research Pi project folder")',
      ],
      { timeout: 120_000, maxBuffer: 64 * 1024 },
    );
    return {
      available: true,
      path: await realpath(stdout.replace(/\r?\n$/, "")),
    };
  } catch (e) {
    if (/\(-128\)/.test(e.stderr || "")) return { available: true, path: null };
    throw Error("Unable to open system picker; drop a folder or enter a path");
  } finally {
    pending = false;
  }
}
// macOS browsers sometimes expose only the directory name of a Finder drop.
// Consult the drag pasteboard only on drop and accept a single matching directory.
const dragScript = `ObjC.import("AppKit");function run(argv){
 const p=$.NSPasteboard.pasteboardWithName($.NSPasteboardNameDrag);
 const items=p.pasteboardItems;if(!items||Number(items.count)!==1)return "";
 const uri=items.objectAtIndex(0).stringForType($("public.file-url"));if(!ObjC.unwrap(uri))return "";
 const u=$.NSURL.URLWithString(uri);if(!u.isFileURL)return "";
 return ObjC.unwrap(u.lastPathComponent)===argv[0]?ObjC.unwrap(u.path):"";
}`;
export async function droppedFolder(name) {
  if (
    process.platform !== "darwin" ||
    typeof name !== "string" ||
    !name ||
    name !== basename(name)
  )
    return { path: null };
  try {
    const { stdout } = await run(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", dragScript, "--", name],
      { timeout: 4000 },
    );
    const raw = stdout.replace(/\r?\n$/, "");
    if (!raw || basename(raw) !== name) return { path: null };
    const path = await realpath(raw);
    return { path: (await stat(path)).isDirectory() ? path : null };
  } catch {
    return { path: null };
  }
}
