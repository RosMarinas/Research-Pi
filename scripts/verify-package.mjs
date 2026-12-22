import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cache = mkdtempSync(join(tmpdir(), "research-pi-npm-cache-"));
let output;
try {
	output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
		env: { ...process.env, npm_config_cache: cache },
	});
} finally {
	rmSync(cache, { recursive: true, force: true });
}
const manifest = JSON.parse(output)[0];
const files = manifest.files.map((entry) => entry.path);
const forbidden = files.filter((path) =>
	/(?:^|\/)(?:\.env|auth\.json|models-store\.json|sessions|subagents|traces|memory(?:-v\d+)?\.sqlite|codex\/jobs|capabilities)(?:$|\/)/.test(path),
);
assert.deepEqual(forbidden, [], `Sensitive runtime files would enter the npm package: ${forbidden.join(", ")}`);
assert.ok(!files.includes(".pi/config.json"), "The user-local Research Pi config would enter the npm package");
assert.ok(!files.some((path) => path.startsWith(".pi/agent/")), "Generated Pi agent state would enter the npm package");
assert.ok(!files.some((path) => path.startsWith(".pi/web/")), "Private resident Web access records would enter the npm package");
assert.ok(!files.some((path) => path.startsWith(".pi/web-ui/")), "Private Web UI access records would enter the npm package");
assert.ok(!files.some((path) => path.startsWith(".pi/memory/")), "Local personal memory would enter the npm package");
assert.ok(!files.some((path) => path.startsWith("web/.local/")), "Local Web UI scratch artifacts would enter the npm package");
for (const required of [
	"integrations/ghostty-ssh/bridge.py",
	"integrations/ghostty-ssh/install.sh",
	"integrations/ghostty-ssh/install.py",
	"integrations/ghostty-ssh/shell-integration.sh",
	"integrations/ghostty-ssh/README.md",
	".pi/lib/ghostty-ssh-bridge.mjs",
	"README.md",
	"README.zh-CN.md",
	"CHANGELOG.md",
	"docs/installation.md",
	"docs/troubleshooting.md",
	"web/index.html",
	"web/server.mjs",
	"web/host-bridge.mjs",
	"web/ui-cli.mjs",
	"web/ui-auth.mjs",
	"web/entry.js",
	"web/workspace.js",
	"web/live.js",
	"web/material.css",
	"web/base.css",
	"docs/mobile-web.md",
	".pi/extensions/research-web.ts",
	".pi/lib/web-launcher.mjs",
	".pi/lib/web-resident.mjs",
	".pi/lib/web-terminal.mjs",
	".pi/lib/web-dialogs.mjs",
	".pi/lib/web-tailscale.mjs",
	"scripts/prepare-web.mjs",
	"scripts/prepare-pi.mjs",
	".pi/lib/research-compaction-policy.mjs",
	".pi/extensions/cache-audit.ts",
	".pi/lib/cache-audit.mjs",
	"docs/cache-diagnostics.md",
	"docs/pi-1-migration.md",
	".pi/lib/research-extensions.mjs",
	".pi/lib/research-context.mjs",
	".pi/lib/sensitive-text.mjs",
	".pi/lib/subagent-message.mjs",
	".pi/vendor/pi-token-speed-0.11.0/index.ts",
	".pi/extensions/token-speed.ts",
	".pi/lib/performance-footer.mjs",
	".pi/vendor/pi-token-speed-0.11.0/src/config/settings.ts",
	".pi/vendor/pi-token-speed-0.11.0/LICENSE.md",
	".pi/vendor/pi-token-speed-0.11.0/NOTICE.md",
	".pi/lib/codex-collaboration.mjs",
	".pi/lib/codex-resources.mjs",
	"bin/pi.mjs",
	".pi/APPEND_SYSTEM.md",
	".pi/config.defaults.json",
	".pi/schemas/codex-advisor-result.json",
	".pi/schemas/research-pi-config.schema.json",
	".pi/themes/research-pi.json",
	".pi/extensions/research-config.ts",
	".pi/extensions/subagent-runners.ts",
	".pi/extensions/subagent-watch.ts",
	".pi/lib/runtime-subagents.mjs",
	".pi/lib/subagent-watch.mjs",
	".pi/lib/subagent-watch-ui.mjs",
	".pi/lib/subagent-activity.mjs",
	".pi/lib/research-config.mjs",
	".pi/lib/subagent-sessions.mjs",
	".pi/lib/subagent-native-process.mjs",
	".pi/lib/subagent-owner-events.mjs",
	".pi/lib/runtime-performance.mjs",
	".pi/extensions/runtime-performance.ts",
	".pi/lib/subagent-conversation-extension.mjs",
	"docs/subagent-conversations.md",
	".pi/lib/model-settings.mjs",
	".pi/lib/model-context.mjs",
	".pi/lib/model-picker.mjs",
	".pi/lib/web-tmux.mjs",
	".pi/lib/research-analysis-bridge.mjs",
	".pi/lib/research-mcp-server.mjs",
	".pi/lib/research-memory-service.mjs",
	"docs/configuration.md",
	".pi/extensions/project-boundary.ts",
	".pi/lib/project-boundary.mjs",
	".pi/skills/research-briefing/SKILL.md",
	".pi/skills/research-project-management/SKILL.md",
	".pi/skills/experiment-systems-optimization/SKILL.md",
	".pi/skills/subagent-steering/SKILL.md",
	".pi/skills/research-html/SKILL.md",
	".pi/skills/research-html/runtime/pack.mjs",
	".pi/skills/research-html/runtime/fonts.mjs",
	".pi/skills/research-html/runtime/fonts/manifest.json",
	".pi/skills/research-html/runtime/fonts/InterVariable.woff2",
	".pi/skills/research-html/runtime/fonts/JetBrainsMono-Regular.woff2",
	".pi/skills/research-html/runtime/fonts/han-400-000.woff2",
	".pi/skills/research-html/runtime/fonts/han-700-000.woff2",
	".pi/skills/research-html/runtime/fonts/source-han-sans-OFL.txt",
	".pi/skills/research-html/runtime/fonts/inter-OFL.txt",
	".pi/skills/research-html/runtime/fonts/JetBrainsMono-OFL.txt",
	".pi/skills/research-html/runtime/math/LICENSE",
	".pi/lib/research-prompts.mjs",
	".pi/lib/companion-twin.mjs",
	".pi/lib/companion-consolidate.mjs",
	".pi/lib/companion-consult.mjs",
	".pi/lib/companion-portfolio.mjs",
	".pi/lib/companion-mcp.mjs",
	".pi/lib/companion-cli.mjs",
	".pi/lib/companion-model.mjs",
	".pi/lib/companion-prompts.mjs",
	"web/companion.js",
	"web/companion-server.mjs",
	"web/companion.css",
	"web/dots-plugin.mjs",
	"integrations/dots/skills/research-pi/SKILL.md",
	"LICENSE",
	"SECURITY.md",
	"THIRD_PARTY_NOTICES.md",
	"docs/security-model.md",
]) {
	assert.ok(files.includes(required), `npm package is missing ${required}`);
}
process.stdout.write(`Package manifest verified: ${files.length} files, ${manifest.size} bytes.\n`);
