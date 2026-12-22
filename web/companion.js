import { api } from "./api.js";
import { copyToClipboard } from "./clipboard.js";
import { icon } from "./icons.js";
import { mountConversation } from "./live.js";
import { renderMarkdown } from "./render.js";
import { h } from "./ui.js";
import { openEventStream } from "./workspace-events.js";

const request = (action, params = {}) => api("/api/companion", { action, ...params });
const INSPECTOR_PREF_KEY = "rpi-companion-inspector-v2";
const TABS = [
	["memory", "Memory"],
	["inbox", "Inbox & Projects"],
	["dots", "Dots"],
];

const glyph = name => {
	const box = h("span", { class: "cp-icon" });
	icon(box, name);
	return box;
};

const shortTime = value => {
	if (!value) return "";
	const d = new Date(value);
	if (Number.isNaN(d.getTime())) return "";
	return d.toLocaleString("en-US", {
		month: "short",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hour12: false,
	});
};

const basenameOf = path => String(path || "").split(/[\\/]/).filter(Boolean).at(-1) || path;

export function mountCompanion(page, shell) {
	const savedOpen = localStorage.getItem(INSPECTOR_PREF_KEY);
	let inspectorOpen = savedOpen === null ? innerWidth > 720 : savedOpen === "1";
	let activeTab = "memory";
	let data = null;
	let pulse = null;
	let pulseLoading = false;
	let chatHost = null;
	let chatClient = null;
	let chatEvents = null;
	let chatPromise = null;
	let pollTimer = null;
	let toolRefreshTimer = null;
	let visible = false;
	let noteDraft = "";
	let pathDraft = "";

	const layout = h("div", { class: "cp-shell" });
	const chatPane = h("div", { class: "cp-chat-pane" });
	const chatSurface = h("section", { class: "cp-chat-host conversation" });
	const reopenBtn = h(
		"button",
		{ type: "button", class: "cp-reopen-btn", title: "Show Companion Inspector", "aria-label": "Show Companion Inspector", onclick: () => toggleInspector(true) },
		glyph("◫"),
		"Inspector",
	);
	chatPane.append(chatSurface, reopenBtn);

	const inspector = h("section", { class: "cp-inspector", "aria-label": "Companion Inspector" });
	const insHeader = h("header", { class: "cp-ins-head" });
	const insTitle = h("strong", null, "Companion Inspector");
	const refreshBtn = h("button", { type: "button", class: "cp-icon-btn", title: "Refresh", "aria-label": "Refresh Inspector" }, glyph("refresh"));
	const closeBtn = h("button", { type: "button", class: "cp-icon-btn", title: "Hide Inspector", "aria-label": "Hide Inspector" }, "×");
	const insTabs = h("div", { class: "cp-ins-tabs", role: "tablist" });
	const notice = h("div", { class: "cp-notice", role: "status", hidden: true });
	const insBody = h("div", { class: "cp-ins-body" });
	const dialog = h("dialog", { class: "cp-dialog" });

	insHeader.append(insTitle, h("div", { class: "cp-head-actions" }, refreshBtn, closeBtn));
	inspector.append(insHeader, insTabs, notice, insBody);
	layout.append(chatPane, inspector);
	page.replaceChildren(layout, dialog);

	function setNotice(message, isError = false) {
		notice.hidden = !message;
		notice.classList.toggle("error", Boolean(isError));
		if (!message) {
			notice.replaceChildren();
			return;
		}
		const dismiss = h("button", { type: "button", class: "cp-icon-btn", "aria-label": "Dismiss notice", onclick: () => setNotice("") }, "×");
		notice.replaceChildren(h("span", null, message), dismiss);
	}

	const runSafe = fn => async (...args) => {
		try {
			await fn(...args);
		} catch (error) {
			setNotice(error instanceof Error ? error.message : String(error), true);
		}
	};

	function btn(label, onClick, variant = "", iconName = null, titleText = "") {
		const node = h(
			"button",
			{
				type: "button",
				class: `cp-btn ${variant}`.trim(),
				title: titleText || label,
				"aria-label": titleText || label,
				onclick: runSafe(async event => {
					if (node.disabled) return;
					node.disabled = true;
					try {
						await onClick(event);
					} finally {
						node.disabled = false;
					}
				}),
			},
			iconName && glyph(iconName),
			label,
		);
		return node;
	}

	function syncUrl() {
		const url = new URL(location.href);
		url.searchParams.set("companion", "1");
		url.searchParams.set("tab", activeTab);
		history.replaceState(null, "", url);
	}

	function applySplitState() {
		layout.classList.toggle("inspector-closed", !inspectorOpen);
		inspector.hidden = !inspectorOpen;
		reopenBtn.hidden = inspectorOpen || Boolean(chatClient);
		const nextLayout = {
			multiple: inspectorOpen,
			contextName: "Companion · Local Twin",
			drawer: shell.needsMenu ? shell.needsMenu() : false,
		};
		chatSurface.layout = nextLayout;
		chatClient?.layout(nextLayout);
	}

	function toggleInspector(force) {
		inspectorOpen = typeof force === "boolean" ? force : !inspectorOpen;
		localStorage.setItem(INSPECTOR_PREF_KEY, inspectorOpen ? "1" : "0");
		applySplitState();
		if (inspectorOpen && !data) void loadOverview();
	}

	function prefillChat(promptText) {
		const shadow = chatSurface.shadowRoot;
		const textarea = shadow?.querySelector("textarea");
		if (!textarea) {
			setNotice("Companion chat is still connecting.", true);
			return;
		}
		if (innerWidth <= 720) toggleInspector(false);
		const prefix = textarea.value.trim() ? `${textarea.value.trimEnd()}\n\n` : "";
		textarea.value = prefix + promptText;
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.focus();
	}

	function previewDoc(docPath) {
		if (!chatClient?.openFile) {
			setNotice("Connect the Companion Host to preview files.", true);
			return;
		}
		chatClient.openFile(docPath);
	}

	function openDocEditor(docPath) {
		return runSafe(async () => {
			const doc = await request("doc", { path: docPath });
			const textarea = h("textarea", {
				class: "cp-editor-area",
				rows: 16,
				"aria-label": docPath,
				value: doc.content,
			});
			const reasonInput = h("input", {
				type: "text",
				placeholder: `Updated ${docPath} from Companion Inspector`,
				"aria-label": "Change reason",
			});
			const save = btn(
				"Save",
				async () => {
					await request("saveDoc", {
						path: docPath,
						content: textarea.value,
						reason: reasonInput.value.trim() || `Edited ${docPath} in Companion`,
					});
					dialog.close();
					setNotice(`Saved ${docPath}.`);
					await loadOverview();
				},
				"primary",
				"check",
			);
			const cancel = btn("Cancel", () => dialog.close(), "quiet");
			const head = h(
				"header",
				{ class: "cp-dlg-head" },
				h("strong", null, `Edit ${docPath}`),
				h("button", { type: "button", class: "cp-icon-btn", "aria-label": "Close dialog", onclick: () => dialog.close() }, "×"),
			);
			const body = h(
				"div",
				{ class: "cp-dlg-body" },
				textarea,
				h("label", { class: "cp-field" }, h("span", null, "Reason"), reasonInput),
				h("div", { class: "cp-dlg-actions" }, cancel, save),
			);
			dialog.replaceChildren(head, body);
			dialog.showModal();
			textarea.focus();
		})();
	}

	function closeChatStream() {
		chatEvents?.close?.();
		chatEvents = null;
	}

	function openChatStream(hostInfo) {
		closeChatStream();
		if (!hostInfo?.id || !visible) return;
		chatEvents = openEventStream(`/api/projects/${hostInfo.id}/events?stream=message`, {
			events: ["changed", "notice", "speed", "delta", "model-error", "tool"],
			onEvent: (type, event) => {
				chatClient?.event(type, event.data);
				if (type === "tool") {
					try {
						const payload = JSON.parse(event.data);
						if (payload?.phase === "completed" && /^twin_/.test(payload?.tool || "")) {
							clearTimeout(toolRefreshTimer);
							toolRefreshTimer = setTimeout(() => {
								if (visible) void loadOverview();
							}, 400);
						}
					} catch {}
				}
			},
			onOpen: () => chatClient?.event("changed", "{}"),
		});
	}

	async function ensureChatHost() {
		if (chatClient && chatHost) {
			if (!chatEvents) openChatStream(chatHost);
			applySplitState();
			return;
		}
		if (chatPromise) return await chatPromise;
		chatPromise = (async () => {
			chatSurface.replaceChildren(h("div", { class: "cp-connecting" }, "Starting Companion Host…"));
			const hostInfo = await api("/api/companion/host", {});
			if (!visible && page.hidden) return;
			chatHost = hostInfo;
			chatSurface.replaceChildren();
			chatClient = mountConversation(chatSurface, {
				workspace: hostInfo,
				actorId: "leader",
				paneId: "companion",
				actorLabel: id => id,
				poller: shell.poller,
				canReveal: shell.canReveal !== false,
				notifyShell(action) {
					if (action === "menu") {
						shell.menu();
						applySplitState();
					} else if (action === "split") {
						toggleInspector();
					} else if (action === "focus") {
						// Companion stays focused inside its own view.
					}
				},
			});
			applySplitState();
			openChatStream(hostInfo);
		})()
			.catch(error => {
				chatClient = null;
				chatHost = null;
				const retry = btn("Retry connection", () => ensureChatHost(), "primary", "refresh");
				chatSurface.replaceChildren(
					h(
						"div",
						{ class: "cp-error-state" },
						h("strong", null, "Unable to connect Companion Host"),
						h("p", null, error instanceof Error ? error.message : String(error)),
						retry,
					),
				);
			})
			.finally(() => {
				chatPromise = null;
			});
		return await chatPromise;
	}

	function watchJob(job) {
		clearTimeout(pollTimer);
		if (!job?.busy || !visible) return;
		pollTimer = setTimeout(async () => {
			if (!visible) return;
			try {
				const { job: next } = await request("job");
				if (data) data.job = next;
				if (next?.busy) {
					renderInspector();
					watchJob(next);
				} else {
					await loadOverview();
					if (next?.cancelled) setNotice("Consolidation cancelled.");
					else if (next?.error) setNotice(next.error, true);
					else if (next?.result?.skipped) setNotice(`Consolidation skipped (${next.result.skipped}).`);
					else setNotice("Consolidation finished.");
				}
			} catch (error) {
				setNotice(error instanceof Error ? error.message : String(error), true);
			}
		}, 1500);
	}

	async function loadPulse() {
		if (pulseLoading) return;
		pulseLoading = true;
		try {
			pulse = await request("pulse");
			if (activeTab === "inbox") renderInspector();
		} catch (error) {
			setNotice(error instanceof Error ? error.message : String(error), true);
		} finally {
			pulseLoading = false;
		}
	}

	async function loadOverview() {
		try {
			data = await request("overview");
			renderInspector();
			if (data.job?.busy) watchJob(data.job);
		} catch (error) {
			setNotice(error instanceof Error ? error.message : String(error), true);
		}
	}

	function renderTabs() {
		insTabs.replaceChildren(
			...TABS.map(([key, label]) =>
				h(
					"button",
					{
						type: "button",
						role: "tab",
						class: "cp-ins-tab",
						"aria-selected": String(activeTab === key),
						onclick: () => {
							activeTab = key;
							syncUrl();
							renderInspector();
							if (key === "inbox" && !pulse) void loadPulse();
						},
					},
					label,
					key === "inbox" && data?.core?.pending?.pendingCount > 0
						? h("span", { class: "cp-badge warn" }, String(data.core.pending.pendingCount))
						: null,
				),
			),
		);
	}

	function renderMarkdownSnippet(markdown, maxHeightClass = "") {
		const content = String(markdown || "").trim();
		if (!content) return h("p", { class: "cp-muted" }, "Empty.");
		return h("div", { class: `cp-md markdown ${maxHeightClass}`.trim() }, renderMarkdown(content, { showDiagrams: false }));
	}

	function renderMemoryTab() {
		const { core, changes = [] } = data;
		const captureInput = h("input", {
			type: "text",
			placeholder: "Capture a research note, taste, or cross-project idea…",
			"aria-label": "Quick capture",
			value: noteDraft,
			oninput: event => { noteDraft = event.target.value; },
		});
		const doCapture = async () => {
			const text = captureInput.value.trim();
			if (!text) return;
			const res = await request("capture", { text, kind: "note" });
			noteDraft = "";
			captureInput.value = "";
			setNotice(res.duplicate ? "Already captured in inbox." : "Captured into inbox for consolidation.");
			await loadOverview();
		};
		captureInput.onkeydown = event => {
			if (event.key === "Enter" && !event.isComposing) {
				event.preventDefault();
				void runSafe(doCapture)();
			}
		};

		const stats = h(
			"div",
			{ class: "cp-stats" },
			h("span", { class: "cp-stat" }, `Casebook · ${core.casebook.length}`),
			h(
				"span",
				{ class: "cp-stat" },
				`Claims · ${core.claims.open} open / ${core.claims.supported} supported / ${core.claims.refuted} refuted`,
			),
		);

		const docCard = (titleText, docPath, markdown, openDefault = false) =>
			h(
				"details",
				{ class: "cp-card", open: openDefault },
				h(
					"summary",
					{ class: "cp-card-head" },
					h("strong", null, titleText),
					h("small", null, docPath),
					h(
						"span",
						{ class: "cp-card-actions", onclick: e => e.stopPropagation() },
						btn("Preview", () => previewDoc(docPath), "xs quiet"),
						btn("Edit", () => openDocEditor(docPath), "xs outline"),
					),
				),
				renderMarkdownSnippet(markdown),
			);

		const caseList = h(
			"section",
			{ class: "cp-section" },
			h("div", { class: "cp-section-head" }, h("h3", null, "Casebook")),
			core.casebook.length
				? h(
						"div",
						{ class: "cp-list" },
						...core.casebook.map(item =>
							h(
								"div",
								{ class: "cp-item" },
								h(
									"div",
									{ class: "cp-item-top" },
									h("strong", null, item.title),
									h("span", { class: `cp-badge ${item.status === "refuted" ? "err" : item.status === "validated" ? "ok" : ""}` }, item.status),
								),
								item.oneLine ? h("p", { class: "cp-muted" }, item.oneLine) : null,
								h(
									"div",
									{ class: "cp-item-actions" },
									btn("Preview", () => previewDoc(`CASEBOOK/${item.slug}.md`), "xs quiet"),
									btn(
										"Discuss",
										() => prefillChat(`Let's examine CASEBOOK/${item.slug}.md ("${item.title}") and see how its structure applies to my current work.`),
										"xs outline",
									),
								),
							),
						),
					)
				: h("p", { class: "cp-muted" }, "No Casebook entries yet. Consolidate ideas or ask Companion to create one."),
		);

		const changeList = h(
			"section",
			{ class: "cp-section" },
			h("div", { class: "cp-section-head" }, h("h3", null, "Recent Changes")),
			changes.length
				? h(
						"div",
						{ class: "cp-list" },
						...changes.slice(0, 12).map(ch =>
							h(
								"div",
								{ class: `cp-item ${ch.reverted ? "is-reverted" : ""}` },
								h(
									"div",
									{ class: "cp-item-top" },
									h("strong", null, ch.reason),
									h("span", { class: "cp-badge" }, ch.holder || "system"),
								),
								h(
									"small",
									{ class: "cp-muted" },
									[shortTime(ch.at), ch.files?.length ? ch.files.map(f => f.path).join(", ") : "no files"].join(" · "),
								),
								!ch.reverted
									? h(
											"div",
											{ class: "cp-item-actions" },
											btn(
												"Revert",
												async () => {
													await request("revert", { changeId: ch.changeId });
													setNotice(`Reverted ${ch.changeId}.`);
													await loadOverview();
												},
												"xs quiet",
											),
										)
									: h("small", { class: "cp-muted" }, "Reverted"),
							),
						),
					)
				: h("p", { class: "cp-muted" }, "No consolidation changes recorded yet."),
		);

		insBody.replaceChildren(
			h("div", { class: "cp-capture-row" }, captureInput, btn("Capture", doCapture, "primary")),
			stats,
			docCard("Profile", "PROFILE.md", core.profile, true),
			docCard("Open Threads", "THREADS.md", core.threads, false),
			caseList,
			changeList,
		);
	}

	function renderInboxTab() {
		const { core, pendingEvents = [], workspaces = {}, job } = data;
		const count = core.pending?.pendingCount ?? 0;
		const leaseText = core.pending?.lease
			? `Leased by ${core.pending.lease.holder}`
			: "Idle";

		const queueCard = h(
			"section",
			{ class: "cp-card cp-queue-card" },
			h(
				"div",
				{ class: "cp-item-top" },
				h("strong", null, "Consolidation Queue"),
				h("span", { class: `cp-badge ${count > 0 ? "warn" : "ok"}` }, count > 0 ? `${count} pending` : "Up to date"),
			),
			h(
				"small",
				{ class: "cp-muted" },
				[
					`Status: ${leaseText}`,
					core.pending?.oldestAt ? `Oldest: ${shortTime(core.pending.oldestAt)}` : null,
				]
					.filter(Boolean)
					.join(" · "),
			),
			h(
				"div",
				{ class: "cp-item-actions" },
				job?.busy
					? [
							h("span", { class: "cp-running" }, "Consolidating…"),
							btn("Stop", async () => { await request("cancel", { id: job.id }); }, "xs outline"),
						]
					: btn(
							"Consolidate now",
							async () => {
								const model = chatClient?.getModelId?.() || undefined;
								const res = await request("consolidate", model ? { preferredModel: model } : {});
								data.job = res.job;
								renderInspector();
								watchJob(res.job);
							},
							"primary",
							"play",
						),
			),
			pendingEvents.length
				? h(
						"details",
						{ class: "cp-sub-details" },
						h("summary", null, `Pending events (${pendingEvents.length})`),
						h(
							"div",
							{ class: "cp-list" },
							...pendingEvents.map(ev =>
								h(
									"div",
									{ class: "cp-item compact" },
									h(
										"div",
										{ class: "cp-item-top" },
										h("span", { class: "cp-badge" }, `${ev.kind} · ${ev.proposer}`),
										h("small", { class: "cp-muted" }, shortTime(ev.at)),
									),
									h("p", { class: "cp-ev-text" }, ev.text),
								),
							),
						),
					)
				: null,
		);

		const registered = workspaces.registered || [];
		const discovered = workspaces.discovered || [];
		const pulseByCwd = new Map();
		for (const p of pulse?.projects || []) {
			if (p.workspaceRoot && !pulseByCwd.has(p.workspaceRoot)) {
				pulseByCwd.set(p.workspaceRoot, { project: p, branch: p.branches?.[0] ?? null });
			}
			for (const b of p.branches || []) {
				if (b.workspaceRoot) {
					pulseByCwd.set(b.workspaceRoot, { project: p, branch: b });
				}
			}
		}

		const pathInput = h("input", {
			type: "text",
			placeholder: "/absolute/path/to/project",
			"aria-label": "Project directory path",
			value: pathDraft,
			oninput: event => { pathDraft = event.target.value; },
		});
		const addProject = async targetPath => {
			const clean = String(targetPath ?? pathInput.value).trim();
			if (!clean) return;
			await request("add", { path: clean });
			pathDraft = "";
			pathInput.value = "";
			setNotice(`Added ${basenameOf(clean)}.`);
			await loadOverview();
			void loadPulse();
		};

		const liveByCwd = new Map((shell.workspaces?.() || []).map(w => [w.cwd, w]));

		const portfolioSection = h(
			"section",
			{ class: "cp-section" },
			h(
				"div",
				{ class: "cp-section-head" },
				h("h3", null, `Portfolio Workspaces (${registered.length})`),
				h(
					"div",
					{ class: "cp-card-actions" },
					discovered.some(p => !registered.includes(p))
						? btn(
								"Sync discovered",
								async () => {
									const res = await request("syncWorkspaces");
									setNotice(res.added.length ? `Synced ${res.added.length} workspace(s).` : "All discovered workspaces are already registered.");
									await loadOverview();
									void loadPulse();
								},
								"xs outline",
							)
						: null,
					btn("Refresh pulse", () => loadPulse(), "xs quiet"),
				),
			),
			h(
				"div",
				{ class: "cp-capture-row" },
				pathInput,
				shell.canPick
					? btn(
							"Browse",
							async () => {
								const picked = await api("/api/choose-folder", {});
								if (picked?.path) {
									pathInput.value = picked.path;
									pathDraft = picked.path;
								}
							},
							"outline",
						)
					: null,
				btn("Add", () => addProject(), "primary"),
			),
			pulseLoading && !pulse ? h("p", { class: "cp-muted" }, "Loading portfolio pulse…") : null,
			registered.length
				? h(
						"div",
						{ class: "cp-list" },
						...registered.map(cwd => {
							const pName = basenameOf(cwd);
							const hit = pulseByCwd.get(cwd);
							const info = hit?.project ?? null;
							const branch = hit?.branch ?? null;
							const displayTitle = info
								? (branch?.branchName
									&& branch.branchName !== info.projectName
									&& branch.branchName !== "legacy"
									&& branch.branchName !== "main"
									? `${info.projectName} · ${branch.branchName}`
									: info.projectName)
								: pName;
							const askTarget = info
								? (branch?.branchName
									&& branch.branchName !== "legacy"
									? `"${info.projectName}" (branch "${branch.branchName}")`
									: `"${info.projectName}"`)
								: `"${pName}"`;
							const liveProject = liveByCwd.get(cwd);
							return h(
								"div",
								{ class: "cp-item" },
								h(
									"div",
									{ class: "cp-item-top" },
									h("strong", null, displayTitle),
									liveProject ? h("span", { class: "cp-badge ok" }, "Online") : null,
								),
								h("small", { class: "cp-muted cp-mono" }, cwd),
								branch?.currentQuestion
									? h("p", { class: "cp-muted" }, branch.currentQuestion)
									: null,
								branch?.openBottlenecks?.length
									? h("p", { class: "cp-bottleneck" }, `Bottleneck: ${branch.openBottlenecks[0]}`)
									: null,
								h(
									"div",
									{ class: "cp-item-actions" },
									liveProject && shell.openProject
										? btn("Open", () => shell.openProject(liveProject), "xs outline")
										: null,
									btn(
										"Ask",
										() => prefillChat(`Please consult project ${askTarget} about its current frontier and open bottlenecks.`),
										"xs outline",
									),
									btn(
										"Remove",
										async () => {
											await request("remove", { path: cwd });
											setNotice(`Removed ${pName}.`);
											await loadOverview();
										},
										"xs quiet",
									),
								),
							);
						}),
					)
				: h("p", { class: "cp-muted" }, "No portfolio workspaces registered yet."),
		);

		insBody.replaceChildren(queueCard, portfolioSection);
	}

	function renderDotsTab() {
		const dots = data.dots || {};
		const mcpJson = JSON.stringify(dots.config || {}, null, 2);

		const copyRow = (label, hintText, text) =>
			h(
				"section",
				{ class: "cp-card" },
				h(
					"div",
					{ class: "cp-item-top" },
					h("strong", null, label),
					btn(
						"Copy",
						async () => {
							const ok = await copyToClipboard(text || "");
							if (!ok) throw new Error("Copy failed. Select and copy manually.");
							setNotice(`Copied ${label}.`);
						},
						"xs outline",
						"copy",
					),
				),
				h("small", { class: "cp-muted" }, hintText),
				h(
					"details",
					{ class: "cp-sub-details" },
					h("summary", null, "View text"),
					h("pre", { class: "cp-pre" }, text || ""),
				),
			);

		insBody.replaceChildren(
			h(
				"section",
				{ class: "cp-card" },
				h("strong", null, "Connect OpenAI Dots"),
				h(
					"p",
					{ class: "cp-muted" },
					"Use dots as your primary proactive reasoning & consolidation surface while keeping Research Pi as the local memory layer.",
				),
				h(
					"div",
					{ class: "cp-item-actions" },
					h(
						"a",
						{ class: "cp-btn primary", href: "/api/companion/plugin.zip", download: "research-pi-companion.zip" },
						glyph("download"),
						"Download Plugin (.zip)",
					),
					h(
						"a",
						{
							class: "cp-btn outline",
							href: "https://learn.chatgpt.com/docs/dots/computers-and-apps",
							target: "_blank",
							rel: "noopener noreferrer",
						},
						"Docs",
						glyph("open"),
					),
				),
			),
			copyRow("Startup Prompt", "Paste into dots after importing the plugin or authorizing this computer.", dots.instruction),
			copyRow("Heartbeat Prompt", "Schedule periodic inbox consolidation and high-signal alerts.", dots.followUp),
			copyRow("MCP Config", "Local stdio MCP server configuration (no credentials included).", mcpJson),
		);
	}

	function renderInspector() {
		renderTabs();
		if (!data) {
			insBody.replaceChildren(h("p", { class: "cp-muted" }, "Loading Companion memory…"));
			return;
		}
		if (activeTab === "memory") renderMemoryTab();
		else if (activeTab === "inbox") renderInboxTab();
		else renderDotsTab();
	}

	refreshBtn.onclick = () => {
		void loadOverview();
		if (activeTab === "inbox") void loadPulse();
	};
	closeBtn.onclick = () => toggleInspector(false);
	applySplitState();

	return {
		async show() {
			visible = true;
			const paramTab = new URLSearchParams(location.search).get("tab");
			if (TABS.some(([key]) => key === paramTab)) activeTab = paramTab;
			syncUrl();
			applySplitState();
			renderInspector();
			const overviewTask = loadOverview();
			const hostTask = ensureChatHost();
			if (activeTab === "inbox" && !pulse) void loadPulse();
			await Promise.all([overviewTask, hostTask]);
		},
		hide() {
			visible = false;
			clearTimeout(pollTimer);
			clearTimeout(toolRefreshTimer);
			closeChatStream();
			if (dialog.open) dialog.close();
		},
	};
}
