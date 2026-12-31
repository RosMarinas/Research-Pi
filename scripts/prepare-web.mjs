// node-pty 1.1.0 ships its macOS prebuilt spawn-helper without the executable
// bit. Its own install script only checks that the directory exists.
import { existsSync } from "node:fs";
import { chmod, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

if (process.platform === "darwin") {
	const helper = join(dirname(require.resolve("node-pty/package.json")), "prebuilds", "darwin-" + process.arch, "spawn-helper");
	try {
		const info = await stat(helper);
		if (!(info.mode & 0o100)) await chmod(helper, info.mode | 0o111);
	} catch (error) {
		if (error.code !== "ENOENT") throw error; // Source builds do not use this helper.
	}
}

// Build web/dist automatically on fresh git checkouts when esbuild is installed.
// Published npm tarballs already bundle web/dist via prepack and omit devDependencies.
const manifestPath = join(here, "..", "web", "dist", "manifest.json");
if (!existsSync(manifestPath)) {
	try {
		const { buildWebBundle } = await import("../web/build-bundle.mjs");
		await buildWebBundle();
	} catch (error) {
		if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
	}
}
