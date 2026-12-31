import { api } from "./api.js";
import { copyToClipboard } from "./clipboard.js";
import { icon } from "./icons.js";
import { mountConversation } from "./live.js";
import { renderMarkdown } from "./render.js";
import { h } from "./ui.js";
import { openEventStream } from "./workspace-events.js";

const request = (action, params = {}) => api("/api/companion", { action, ...params });
const INSPECTOR_PREF_KEY = "rpi-companion-inspector-v4";
const TABS = [
	["inbox", "Inbox & Cards"],
	["vault", "Memory Vault"],
	["routines", "Routines & Scope"],
	["access", "Access"],
	["settings", "Settings & Dots"],
];
const LEGACY_TAB_MAP = {
	mind: "vault",
	memory: "vault",
	patrol: "routines",
	dots: "settings",
};

const glyph = (name) => {
	const box = h("span", { class: "cp-icon" });
	icon(box, name);
	return box;
};

const shortTime = (value) => {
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

const basenameOf = (path) => String(path || "").split(/[\\/]/).filter(Boolean).at(-1) || path;

export function mountCompanion(page, shell) {
	const savedOpen = localStorage.getItem(INSPECTOR_PREF_KEY);
	let inspectorOpen = savedOpen === null ? innerWidth > 720 : savedOpen === "1";
	let activeTab = "inbox";
	let data = null;
	let pulse = null;
	let pulseLoading = false;
	let searchQuery = "";
	let searchKind = "";
	let searchStatus = "";
	let searchHits = null;
	let searchTimer = null;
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
		{
			type: "button",
			class: "cp-reopen-btn",
			title: "Open Digital Twin Vault inspector",
			"aria-label": "Open Digital Twin Vault inspector",
		},
		glyph("panel"),
		" Vault",
	);
	chatPane.append(chatSurface, reopenBtn);

	const inspector = h("aside", { class: "cp-inspector" });
	const insTitle = h("span", { class: "cp-title" }, "Digital Twin Vault");
	const fedBadge = h("span", { class: "cp-badge", hidden: true });
	const refreshBtn = h("button", { type: "button", class: "cp-icon-btn", title: "Refresh" }, glyph("refresh"));
	const closeBtn = h("button", { type: "button", class: "cp-icon-btn", title: "Hide inspector" }, glyph("close"));
	const insHead = h(
		"header",
		{ class: "cp-ins-head" },
		h("div", { class: "cp-card-head" }, glyph("compass"), insTitle, fedBadge),
		h("div", { class: "cp-head-actions" }, refreshBtn, closeBtn),
	);
	const insTabs = h("nav", { class: "cp-ins-tabs", role: "tablist", "aria-label": "Vault sections" });
	const noticeEl = h("p", { class: "cp-notice", hidden: true });
	const insBody = h("div", { class: "cp-ins-body" });
	inspector.append(insHead, insTabs, noticeEl, insBody);

	const dialog = h("dialog", { class: "cp-dialog" });
	const dlgTitle = h("strong");
	const dlgClose = h("button", { type: "button", class: "cp-icon-btn", title: "Close" }, glyph("close"));
	const dlgBody = h("div", { class: "cp-dlg-body" });
	const dlgActions = h("footer", { class: "cp-dlg-actions" });
	dialog.append(h("header", { class: "cp-dlg-head" }, dlgTitle, dlgClose), dlgBody, dlgActions);
	dlgClose.onclick = () => dialog.close();
	dialog.onclick = (e) => {
		if (e.target === dialog) dialog.close();
	};

	layout.append(chatPane, inspector, dialog);
	page.replaceChildren(layout);

	function showNotice(msg, ms = 3600) {
		noticeEl.textContent = msg;
		noticeEl.hidden = !msg;
		if (ms > 0 && msg) {
			setTimeout(() => {
				if (noticeEl.textContent === msg) noticeEl.hidden = true;
			}, ms);
		}
	}

	function btn(label, onClick, variant = "", iconName = "") {
		const el = h("button", { type: "button", class: `cp-btn ${variant}`.trim() });
		if (iconName) el.append(glyph(iconName));
		el.append(label);
		el.onclick = async () => {
			el.disabled = true;
			try {
				await onClick();
			} catch (err) {
				showNotice(err?.message || "Action failed.", 5000);
			} finally {
				el.disabled = false;
			}
		};
		return el;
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
		localStorage.setItem(INSPECTOR_PREF_KEY, inspectorOpen ? "1" : "0");
		const nextLayout = {
			multiple: inspectorOpen,
			contextName: "Companion · Digital Twin",
			drawer: shell.needsMenu ? shell.needsMenu() : false,
		};
		chatSurface.layout = nextLayout;
		chatClient?.layout?.(nextLayout);
	}

	function toggleInspector(force) {
		inspectorOpen = typeof force === "boolean" ? force : !inspectorOpen;
		applySplitState();
		if (inspectorOpen && !data) void loadOverview();
	}
	reopenBtn.onclick = () => toggleInspector(true);

	function selectTab(key, { focus = false } = {}) {
		activeTab = key;
		insBody.scrollTop = 0;
		syncUrl();
		renderInspector();
		if (key === "routines" && !pulse) void loadPulse();
		if (focus) {
			insTabs.querySelector('[role="tab"][aria-selected="true"]')?.focus();
		}
	}

	function clickableProps(className, onActivate) {
		return {
			class: className,
			role: "button",
			tabIndex: 0,
			onclick: () => void onActivate(),
			onkeydown: (e) => {
				if (
					e.target !== e.currentTarget &&
					e.target?.closest?.("button, a, input, select, textarea")
				)
					return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					void onActivate();
				}
			},
		};
	}

	function renderTabs() {
		const keepFocus = document.activeElement?.parentElement === insTabs;
		insTabs.replaceChildren(
			...TABS.map(([key, label], index) =>
				h(
					"button",
					{
						type: "button",
						class: `cp-ins-tab ${activeTab === key ? "active" : ""}`.trim(),
						role: "tab",
						tabIndex: activeTab === key ? 0 : -1,
						"aria-selected": String(activeTab === key),
						onclick: () => selectTab(key),
						onkeydown: (e) => {
							let nextIndex = -1;
							if (e.key === "ArrowRight") nextIndex = (index + 1) % TABS.length;
							else if (e.key === "ArrowLeft")
								nextIndex = (index - 1 + TABS.length) % TABS.length;
							else if (e.key === "Home") nextIndex = 0;
							else if (e.key === "End") nextIndex = TABS.length - 1;
							if (nextIndex < 0) return;
							e.preventDefault();
							selectTab(TABS[nextIndex][0], { focus: true });
						},
					},
					label,
				),
			),
		);
		if (keepFocus) {
			insTabs.querySelector('[role="tab"][aria-selected="true"]')?.focus();
		}
	}

	function openModal(title, bodyNodes, actions = []) {
		dlgTitle.textContent = title;
		dlgBody.replaceChildren(...(Array.isArray(bodyNodes) ? bodyNodes : [bodyNodes]));
		dlgActions.replaceChildren(...actions);
		if (!dialog.open) dialog.showModal();
	}

	async function promptInChat(text) {
		const host = await ensureChatHost();
		const composer = chatSurface.shadowRoot?.querySelector("textarea");
		if (composer) {
			composer.value = text;
			composer.dispatchEvent(new Event("input", { bubbles: true }));
			composer.focus();
			composer.scrollIntoView({ block: "nearest" });
			showNotice("Prompt staged in Digital Twin chat composer.", 2400);
			return;
		}
		if (host?.id) {
			await copyToClipboard(text).catch(() => {});
			showNotice("Copied prompt to clipboard — paste into Companion chat.", 3000);
		}
	}

	async function runSearch() {
		const q = searchQuery.trim();
		if (!q && !searchKind && !searchStatus) {
			searchHits = null;
			if (activeTab === "vault") renderInspector();
			return;
		}
		const res = await request("search", {
			query: q,
			kinds: searchKind ? [searchKind] : undefined,
			statuses: searchStatus ? [searchStatus] : undefined,
			includeStale: true,
			limit: 30,
		});
		searchHits = res.hits || [];
		if (activeTab === "vault") renderInspector();
	}

	async function loadOverview() {
		data = await request("overview");
		if (searchHits !== null) {
			await runSearch().catch(() => {});
		}
		if (data.job?.busy) scheduleJobPoll();
		renderInspector();
	}

	async function loadPulse() {
		if (pulseLoading) return;
		pulseLoading = true;
		renderInspector();
		try {
			pulse = await request("pulse");
		} finally {
			pulseLoading = false;
			renderInspector();
		}
	}

	function scheduleJobPoll() {
		clearTimeout(pollTimer);
		if (!visible) return;
		pollTimer = setTimeout(async () => {
			try {
				const res = await request("job");
				if (data) data.job = res.job;
				if (res.job?.busy) {
					renderInspector();
					scheduleJobPoll();
				} else {
					await loadOverview();
					if (res.job?.error) showNotice(res.job.error, 6000);
					else if (res.job) showNotice(`Finished ${res.job.kind}.`, 2600);
				}
			} catch {
				// Retry only when refreshed manually.
			}
		}, 1500);
	}

	function closeChatStream() {
		chatEvents?.close();
		chatEvents = null;
	}

	function openChatStream(hostInfo) {
		closeChatStream();
		if (!hostInfo?.id || !visible) return;
		chatEvents = openEventStream(`/api/projects/${hostInfo.id}/events?stream=message`, {
			events: ["changed", "notice", "speed", "delta", "model-error", "tool"],
			onEvent(type, event) {
				chatClient?.event?.(type, event.data);
				if (type === "tool" || type === "changed") {
					try {
						const payload = type === "tool" ? JSON.parse(event.data) : null;
						if (type === "changed" || (payload?.phase === "completed" && /^twin_/.test(payload?.tool || ""))) {
							clearTimeout(toolRefreshTimer);
							toolRefreshTimer = setTimeout(() => {
								if (visible) void loadOverview();
							}, 450);
						}
					} catch {}
				}
			},
			onOpen() {
				chatClient?.event?.("changed", "{}");
			},
		});
	}

	async function reconnectChatHost(expectedInstance) {
		const res = await api("/api/companion/host", {
			reconnect: true,
			instance: expectedInstance,
		});
		if (!res?.connected) throw new Error("Companion Host is still reconnecting.");
		chatHost = res;
		if (!chatClient) await ensureChatHost();
		else chatClient.syncInstance?.(res);
		showNotice("Reconnected to Companion Host.", 2200);
	}

	async function ensureChatHost() {
		if (chatClient && chatHost) {
			if (!chatEvents) openChatStream(chatHost);
			applySplitState();
			return chatHost;
		}
		if (chatPromise) return chatPromise;
		chatPromise = (async () => {
			chatSurface.replaceChildren(
				h("div", { class: "cp-connecting" }, glyph("refresh"), h("p", { class: "cp-muted" }, "Connecting Digital Twin Host…")),
			);
			try {
				let host = await api("/api/companion/host", {});
				if (!host.connected) {
					host = await api("/api/companion/host", { reconnect: false });
				}
				chatHost = host;
				chatSurface.replaceChildren();
				chatClient = mountConversation(chatSurface, {
					workspace: {
						id: host.id,
						cwd: host.cwd,
						name: "Companion",
						companion: true,
						connected: host.connected,
						instance: host.instance,
					},
					actorId: "leader",
					paneId: "companion",
					actorLabel: (id) => (id === "leader" ? "Digital Twin" : id),
					canReveal: shell.canReveal !== false,
					poller: shell.poller,
					notifyShell(action) {
						if (action === "home") shell.home?.();
						else if (action === "menu") {
							shell.menu?.();
							applySplitState();
						} else if (action === "split") toggleInspector();
						else if (action === "reconnect") void reconnectChatHost(host.instance);
					},
				});
				applySplitState();
				openChatStream(host);
				return host;
			} catch (err) {
				chatSurface.replaceChildren(
					h(
						"div",
						{ class: "cp-error-state" },
						h("strong", null, "Companion Host offline"),
						h("p", { class: "cp-muted" }, err?.message || "Start the Companion Host from CLI or retry."),
						btn("Retry connection", async () => {
							chatPromise = null;
							chatClient = null;
							await ensureChatHost();
						}, "primary"),
					),
				);
				return null;
			} finally {
				chatPromise = null;
			}
		})();
		return chatPromise;
	}

	async function openDocModal(docPath) {
		const doc = await request("readDoc", { path: docPath });
		let editing = false;
		const isNote = /^notes\/[^/]+\.md$/i.test(docPath);
		const isMind = docPath === "MIND.md";

		const renderView = () => {
			if (!editing) {
				const mdWrap = h("div", { class: "cp-md markdown" });
				mdWrap.replaceChildren(renderMarkdown(doc.content || "*Empty document*", { showDiagrams: false }));
				const metaBar = doc.exists && isNote && doc.frontmatter
					? h(
						"div",
						{ class: "cp-pills" },
						h("span", { class: "cp-badge" }, doc.frontmatter.kind || "note"),
						h("span", { class: `cp-badge ${doc.frontmatter.status === "refuted" ? "warn" : "ok"}` }, doc.frontmatter.status || "active"),
						h("span", { class: "cp-badge" }, `conf ${Number(doc.frontmatter.confidence ?? 0.5).toFixed(2)}`),
						doc.frontmatter.stale_flag ? h("span", { class: "cp-badge warn" }, "stale watch") : null,
					)
					: null;
				const body = [metaBar, mdWrap].filter(Boolean);
				const actions = [
					btn("Edit", () => {
						editing = true;
						renderView();
					}, "outline"),
				];
				if (isNote && doc.exists) {
					actions.push(
						btn("Archive note", async () => {
							await request("deleteNote", { path: docPath, hard: false });
							dialog.close();
							showNotice(`Archived ${docPath}.`);
							await loadOverview();
						}, "quiet danger"),
					);
				}
				openModal(doc.path || docPath, body, actions);
				return;
			}

			const area = h("textarea", { class: "cp-editor-area", rows: 18 }, doc.content || "");
			const warn = isMind
				? h("p", { class: "cp-muted" }, "Direct edits here count as explicit user confirmation for MIND.md.")
				: null;
			openModal(
				`Edit ${doc.path || docPath}`,
				[warn, area].filter(Boolean),
				[
					btn("Cancel", () => {
						editing = false;
						renderView();
					}, "quiet"),
					btn("Save & Commit", async () => {
						await request("writeDoc", {
							path: doc.path || docPath,
							content: area.value,
							message: `Edit ${doc.path || docPath} via Web Vault`,
						});
						dialog.close();
						showNotice(`Saved ${doc.path || docPath}.`);
						await loadOverview();
					}, "primary"),
				],
			);
		};
		renderView();
	}

	async function openDiffModal(commit) {
		const res = await request("diff", { hash: commit.hash });
		const pre = h("pre", { class: "cp-pre cp-diff-pre" }, res.diff || "(empty diff)");
		openModal(
			`${commit.shortHash} — ${commit.subject}`,
			[h("p", { class: "cp-muted" }, `${commit.author || ""} · ${shortTime(commit.at)}`), pre],
			[
				btn("Revert commit", async () => {
					await request("revert", { hash: commit.hash });
					dialog.close();
					showNotice(`Reverted ${commit.shortHash}.`);
					await loadOverview();
				}, "danger outline"),
			],
		);
	}

	function openDismissDialog(card) {
		const categorySel = h(
			"select",
			{ class: "cp-scope-select" },
			...["already_known", "false_analogy", "wrong_timing", "stale_premise", "low_value", "noise", "other"].map((c) =>
				h("option", { value: c }, c),
			),
		);
		const reasonInput = h("textarea", {
			class: "cp-editor-area",
			rows: 3,
			placeholder: "Optional reason (saved into Taste Calibration so Future Dreamers avoid this)…",
		});
		openModal(
			`Dismiss: ${card.title}`,
			[
				h("label", { class: "cp-field" }, h("span", null, "Calibration Category"), categorySel),
				h("label", { class: "cp-field" }, h("span", null, "Reason"), reasonInput),
			],
			[
				btn("Cancel", () => dialog.close(), "quiet"),
				btn("Confirm Dismiss", async () => {
					await request("resolveCard", {
						id: card.id,
						decision: "dismiss",
						category: categorySel.value,
						reason: reasonInput.value.trim() || undefined,
					});
					dialog.close();
					showNotice("Dismissed & logged for taste calibration.");
					await loadOverview();
				}, "danger"),
			],
		);
	}

	// --- Tab 1: Inbox & Cards ---
	function renderInboxTab() {
		const settings = data.settings || {};
		const incognitoUntil = settings.incognitoUntil || null;
		const incognitoActive = incognitoUntil && Date.parse(incognitoUntil) > Date.now();
		const cards = data.cards || [];
		const signals = data.pendingSignals || [];
		const calibration = data.tasteCalibration || [];
		const activeJob = data.job;

		// Quick Capture + Incognito bar
		const noteBox = h("input", {
			type: "text",
			placeholder: "Capture thought, taste rule, or analogy (/twin)…",
			value: noteDraft,
			oninput: (e) => { noteDraft = e.target.value; },
			onkeydown: (e) => {
				if (e.key === "Enter" && noteDraft.trim()) void submitQuickSignal();
			},
		});
		const submitQuickSignal = async () => {
			const text = noteDraft.trim();
			if (!text) return;
			await request("capture", { text, kind: "user_thought", proposer: "user", quote: text, highTension: true });
			noteDraft = "";
			noteBox.value = "";
			showNotice("Signal captured into Digital Twin queue.");
			await loadOverview();
		};

		const controlsRow = h(
			"div",
			{ class: "cp-item-actions" },
			btn("Fast Dream (3m)", async () => {
				const res = await request("runDream", {});
				data.job = res.job;
				renderInspector();
				scheduleJobPoll();
			}, "xs primary", "refresh"),
			btn("Deep Synthesis (10m)", async () => {
				const res = await request("synthesize", { routineId: "cross-project-patrol" });
				data.job = res.job;
				renderInspector();
				scheduleJobPoll();
			}, "xs outline"),
			incognitoActive
				? btn(`Resume (${shortTime(incognitoUntil)})`, async () => {
					await request("setIncognito", { duration: "off" });
					showNotice("Incognito paused off.");
					await loadOverview();
				}, "xs warn")
				: btn("Mute 2h", async () => {
					await request("setIncognito", { duration: "2h" });
					showNotice("Incognito enabled for 2 hours.");
					await loadOverview();
				}, "xs quiet"),
		);

		const jobBanner = activeJob?.busy
			? h(
				"div",
				{ class: "cp-card cp-running" },
				h(
					"div",
					{ class: "cp-item-top" },
					h("strong", null, `Running ${activeJob.kind}…`),
					btn("Cancel", async () => {
						await request("cancelJob", { id: activeJob.id });
						await loadOverview();
					}, "xs danger"),
				),
				h("small", { class: "cp-muted" }, `Started ${shortTime(activeJob.started)}`),
			)
			: null;

		const captureSec = h(
			"section",
			{ class: "cp-section" },
			h("div", { class: "cp-capture-row" }, noteBox, btn("Save", submitQuickSignal, "primary")),
			controlsRow,
			jobBanner,
		);

		// Action Cards
		const cardsSec = h(
			"section",
			{ class: "cp-section" },
			h("div", { class: "cp-section-head" }, h("h3", null, `Action Cards & Briefings (${cards.length})`)),
			cards.length
				? h(
					"div",
					{ class: "cp-list" },
					...cards.map((card) => {
						const needsApproval = card.status === "pending_approval" || ["mind_proposal", "leader_proposal", "stale_warning"].includes(card.kind);
						return h(
							"div",
							{ class: `cp-item cp-briefing ${needsApproval ? "cp-approval-card" : ""}`.trim() },
							h(
								"div",
								{ class: "cp-item-top" },
								h("span", { class: `cp-badge ${needsApproval ? "warn" : "ok"}` }, `${card.kind} · ${card.status}`),
								h("small", { class: "cp-muted" }, shortTime(card.at)),
							),
							h("strong", null, card.title),
							h("p", { class: "cp-ev-text" }, card.summary),
							card.suggestedDiagnostic
								? h("p", { class: "cp-muted" }, `Diagnostic: ${card.suggestedDiagnostic}`)
								: null,
							card.projects?.length || card.originRefs?.length
								? h(
									"div",
									{ class: "cp-pills" },
									...(card.projects || []).map((p) => h("span", { class: "cp-tag" }, p)),
									card.originRefs?.length ? h("span", { class: "cp-tag" }, `origins: ${card.originRefs.length}`) : null,
								)
								: null,
							h(
								"div",
								{ class: "cp-item-actions" },
								needsApproval
									? btn("Approve", async () => {
										await request("resolveCard", { id: card.id, decision: "approve" });
										showNotice(`Approved: ${card.title}`);
										await loadOverview();
									}, "xs primary")
									: btn("Acknowledge", async () => {
										await request("resolveCard", { id: card.id, decision: "approve" });
										await loadOverview();
									}, "xs outline"),
								card.kind === "leader_proposal"
									? btn("Always allow", async () => {
										await request("resolveCard", { id: card.id, decision: "always_allow_project" });
										showNotice("Approved and enabled always_allow for Leader proposals.");
										await loadOverview();
									}, "xs outline")
									: null,
								btn("Discuss", () => promptInChat(`Let's discuss card "${card.title}" (${card.id}):\n${card.summary}`), "xs quiet"),
								btn("Dismiss", () => openDismissDialog(card), "xs quiet"),
							),
						);
					}),
				)
				: h("p", { class: "cp-muted" }, "Inbox clear — no pending Action Cards or proposals."),
		);

		// Pending Signals + Calibration
		const signalsSec = h(
			"details",
			{ class: "cp-sub-details", open: signals.length > 0 && cards.length === 0 },
			h("summary", null, `Pending Signals (${signals.length}) · Taste Calibration (${calibration.length})`),
			signals.length
				? h(
					"div",
					{ class: "cp-list" },
					...signals.map((s) =>
						h(
							"div",
							{ class: "cp-item compact" },
							h(
								"div",
								{ class: "cp-item-top" },
								h("span", { class: `cp-badge ${s.highTension ? "warn" : ""}` }, `${s.kind} · ${s.proposer}${s.highTension ? " · high" : ""}`),
								h("small", { class: "cp-muted" }, shortTime(s.at)),
							),
							h("p", { class: "cp-ev-text" }, s.text),
							s.pointer ? h("small", { class: "cp-muted cp-mono" }, s.pointer) : null,
						),
					),
				)
				: h("p", { class: "cp-muted" }, "No pending signals queued."),
		);

		insBody.replaceChildren(captureSec, cardsSec, signalsSec);
	}

	// --- Tab 2: Memory Vault ---
	function renderVaultTab() {
		const ov = data.overview || {};
		const notes = searchHits !== null
			? searchHits.filter((h) => h.docType === "note" || searchQuery.trim())
			: (ov.notes || []);
		const history = data.history || [];

		const qInput = h("input", {
			type: "search",
			placeholder: "Search MIND, THREADS, notes (SQLite trigram FTS5)…",
			value: searchQuery,
			oninput: (e) => {
				searchQuery = e.target.value;
				clearTimeout(searchTimer);
				searchTimer = setTimeout(() => void runSearch(), 220);
			},
		});
		const kindSel = h(
			"select",
			{
				class: "cp-scope-select",
				onchange: (e) => { searchKind = e.target.value; void runSearch(); },
			},
			h("option", { value: "", selected: !searchKind }, "All kinds"),
			...[
				"structure_mapping",
				"failed_analogy",
				"confounder_pattern",
				"diagnostic_recipe",
				"domain_bridge",
				"structural_motif",
				"cross_project_transfer",
			].map((k) => h("option", { value: k, selected: searchKind === k }, k)),
		);
		const statusSel = h(
			"select",
			{
				class: "cp-scope-select",
				onchange: (e) => { searchStatus = e.target.value; void runSearch(); },
			},
			h("option", { value: "", selected: !searchStatus }, "Active / All"),
			...["spark", "mapped", "diagnostic", "validated", "refuted", "superseded"].map((s) =>
				h("option", { value: s, selected: searchStatus === s }, s),
			),
		);

		const coreCards = h(
			"div",
			{ class: "cp-grid-2" },
			h(
				"div",
				clickableProps("cp-card cp-clickable", () => openDocModal("MIND.md")),
				h("div", { class: "cp-item-top" }, h("strong", null, "MIND.md"), h("span", { class: "cp-badge ok" }, "Approval-guarded")),
				h("p", { class: "cp-muted cp-note-preview" }, ov.mindPreview || "Core cognitive identity, abstractions & guardrails."),
			),
			h(
				"div",
				clickableProps("cp-card cp-clickable", () => openDocModal("THREADS.md")),
				h("div", { class: "cp-item-top" }, h("strong", null, "THREADS.md"), h("span", { class: "cp-badge" }, "Frontiers")),
				h("p", { class: "cp-muted cp-note-preview" }, ov.threadsPreview || "Active cross-project hypotheses & tensions."),
			),
		);

		const noteItems = notes.length
			? h(
				"div",
				{ class: "cp-list" },
				...notes.map((n) => {
					const docPath = n.path || `notes/${n.slug}.md`;
					const status = n.status || n.frontmatter?.status || "active";
					const conf = Number(n.confidence ?? n.frontmatter?.confidence ?? 0.5).toFixed(2);
					const origins = n.distinctOrigins ?? n.originRefs?.length ?? 1;
					const stale = Boolean(n.staleFlag || n.frontmatter?.stale_flag);
					return h(
						"div",
						clickableProps("cp-item cp-clickable", () => openDocModal(docPath)),
						h(
							"div",
							{ class: "cp-item-top" },
							h("strong", null, n.title || basenameOf(docPath)),
							h("span", { class: `cp-badge ${status === "refuted" || stale ? "warn" : "ok"}` }, `${status}${stale ? " · STALE" : ""}`),
						),
						h("small", { class: "cp-muted cp-mono" }, `${docPath} · conf=${conf} · origins=${origins}`),
						n.preview ? h("p", { class: "cp-muted cp-note-preview" }, n.preview) : null,
						(n.domains?.length || n.structuralMotifs?.length)
							? h(
								"div",
								{ class: "cp-pills" },
								...(n.domains || []).slice(0, 3).map((d) => h("span", { class: "cp-tag" }, d)),
								...(n.structuralMotifs || []).slice(0, 3).map((m) => h("span", { class: "cp-tag" }, m)),
							)
							: null,
					);
				}),
			)
			: h("p", { class: "cp-muted" }, "No matching notes in Vault.");

		const gitSec = h(
			"details",
			{ class: "cp-sub-details" },
			h("summary", null, `Git Evolution History (${history.length})`),
			history.length
				? h(
					"div",
					{ class: "cp-list" },
					...history.map((c) =>
						h(
							"div",
							clickableProps("cp-item compact cp-clickable", () => openDiffModal(c)),
							h("div", { class: "cp-item-top" }, h("strong", null, c.subject), h("small", { class: "cp-muted cp-mono" }, c.shortHash)),
							h("small", { class: "cp-muted" }, shortTime(c.at)),
						),
					),
				)
				: h("p", { class: "cp-muted" }, "No commits yet."),
		);

		insBody.replaceChildren(
			h("section", { class: "cp-section" }, h("div", { class: "cp-capture-row" }, qInput), h("div", { class: "cp-filter-row" }, kindSel, statusSel)),
			coreCards,
			h("section", { class: "cp-section" }, h("div", { class: "cp-section-head" }, h("h3", null, `Vault Notes (${notes.length})`)), noteItems),
			gitSec,
		);
	}

	// --- Tab 3: Routines & Scope ---
	function renderRoutinesTab() {
		const routines = data.routines || [];
		const logs = data.schedulerLogs || [];
		const ws = data.workspaces || { registered: [], discovered: [], modes: {}, nodes: [] };
		const fed = data.federation || {};
		const nodes = Array.isArray(ws.nodes) && ws.nodes.length
			? ws.nodes
			: [{
				nodeId: fed.nodeId || "local",
				nodeLabel: fed.nodeLabel || fed.nodeId || "local",
				role: fed.role || "standalone",
				isLocal: true,
				online: true,
				registered: ws.registered || [],
				discovered: ws.discovered || [],
				modes: ws.modes || {},
			}];

		const pulseByNodePath = new Map();
		for (const p of pulse?.projects || []) {
			const nid = p.nodeId || fed.nodeId || "local";
			if (p.workspaceRoot) pulseByNodePath.set(`${nid}\0${p.workspaceRoot}`, { project: p, branch: p.branches?.[0] ?? null });
			for (const b of p.branches || []) {
				if (b.workspaceRoot) pulseByNodePath.set(`${nid}\0${b.workspaceRoot}`, { project: p, branch: b });
			}
		}
		const liveByPath = new Map((shell.workspaces?.() || []).map((w) => [w.cwd, w]));

		const nodesSec = (nodes.length > 1 || fed.role !== "standalone")
			? h(
				"section",
				{ class: "cp-section" },
				h(
					"div",
					{ class: "cp-section-head" },
					h("h3", null, `Connected Nodes (${nodes.length})`),
					btn("Sync now", async () => {
						await request("syncNow");
						showNotice("Synced federation peers.");
						await loadOverview();
						void loadPulse();
					}, "xs outline"),
				),
				h(
					"div",
					{ class: "cp-list" },
					...nodes.map((n) => {
						const count = [...new Set([...(n.registered || []), ...(n.discovered || [])])].length;
						const statusText = n.online === false ? "offline (cached)" : (n.online === true ? "online" : "unknown");
						return h(
							"div",
							{ class: "cp-item compact" },
							h(
								"div",
								{ class: "cp-item-top" },
								h("strong", null, n.nodeLabel && n.nodeLabel !== n.nodeId ? `${n.nodeLabel} (${n.nodeId})` : n.nodeId),
								h("span", { class: `cp-badge ${n.online === false ? "warn" : "ok"}` }, `${n.role || "node"} · ${statusText}`),
							),
							h("small", { class: "cp-muted cp-mono" }, `${count} project(s)${n.lastSeenAt ? ` · seen ${shortTime(n.lastSeenAt)}` : ""}${n.url ? ` · ${n.url}` : ""}`),
						);
					}),
				),
			)
			: null;

		const routinesSec = h(
			"section",
			{ class: "cp-section" },
			h("div", { class: "cp-section-head" }, h("h3", null, `Scheduled Routines (${routines.length})`)),
			h(
				"div",
				{ class: "cp-list" },
				...routines.map((r) => {
					const trigText = r.trigger?.cron
						? `cron: ${r.trigger.cron}`
						: r.trigger?.onEvent
							? `event: ${r.trigger.onEvent}`
							: r.trigger?.type || "manual";
					const runInfo = r.runtime || {};
					return h(
						"div",
						{ class: "cp-item" },
						h(
							"div",
							{ class: "cp-item-top" },
							h("strong", null, r.label || r.id),
							h("span", { class: `cp-badge ${r.enabled ? "ok" : ""}` }, `Stage ${r.stage} · ${r.enabled ? "ON" : "OFF"}`),
						),
						h("small", { class: "cp-muted cp-mono" }, `${trigText}${runInfo.lastRunAt ? ` · last ${shortTime(runInfo.lastRunAt)} (${runInfo.lastStatus})` : ""}`),
						r.description ? h("p", { class: "cp-ev-text" }, r.description) : null,
						h(
							"div",
							{ class: "cp-item-actions" },
							btn(r.enabled ? "Disable" : "Enable", async () => {
								await request("toggleRoutine", { id: r.id, enabled: !r.enabled });
								await loadOverview();
							}, "xs outline"),
							btn("Run now", async () => {
								const res = await request(r.stage === 1 ? "runDream" : "runRoutine", { routineId: r.id });
								data.job = res.job;
								renderInspector();
								scheduleJobPoll();
							}, "xs primary"),
						),
					);
				}),
			),
		);

		let selectedAddNodeId = nodes[0]?.nodeId || "";
		const addNodeSel = nodes.length > 1
			? h(
				"select",
				{
					class: "cp-scope-select",
					onchange: (e) => { selectedAddNodeId = e.target.value; },
				},
				...nodes.map((n) => h("option", { value: n.nodeId }, n.nodeLabel || n.nodeId)),
			)
			: null;

		const addInput = h("input", {
			type: "text",
			placeholder: "/absolute/path/to/project",
			value: pathDraft,
			oninput: (e) => { pathDraft = e.target.value; },
		});
		const addProject = async (dir) => {
			const clean = String(dir ?? addInput.value).trim();
			if (!clean) return;
			await request("add", { path: clean, nodeId: selectedAddNodeId || undefined });
			pathDraft = "";
			addInput.value = "";
			showNotice(`Set scope=full for ${basenameOf(clean)}.`);
			await loadOverview();
			void loadPulse();
		};

		const scopeItems = [];
		for (const node of nodes) {
			const reg = node.registered || [];
			const disc = node.discovered || [];
			const pathsList = [...new Set([...reg, ...disc])];
			for (const dir of pathsList) {
				scopeItems.push({ node, dir, isRegistered: reg.includes(dir), isDiscovered: disc.includes(dir) });
			}
		}

		const scopeSec = h(
			"section",
			{ class: "cp-section" },
			h(
				"div",
				{ class: "cp-section-head" },
				h("h3", null, `Project Scope (${scopeItems.length})`),
				h(
					"div",
					{ class: "cp-card-actions" },
					nodes.some((n) => (n.discovered || []).some((d) => !(n.registered || []).includes(d)))
						? btn("Sync discovered", async () => {
							const res = await request("syncWorkspaces", { nodeId: selectedAddNodeId || undefined });
							showNotice(res.added?.length ? `Added ${res.added.length} discovered workspace(s).` : "Already synced.");
							await loadOverview();
						}, "xs outline")
						: null,
					btn("Refresh pulse", () => loadPulse(), "xs quiet"),
				),
			),
			h(
				"div",
				{ class: "cp-capture-row" },
				addNodeSel,
				addInput,
				shell.canPick
					? btn("Browse", async () => {
						const picked = await api("/api/choose-folder", {});
						if (picked?.path) {
							addInput.value = picked.path;
							pathDraft = picked.path;
						}
					}, "outline")
					: null,
				btn("Add (Full)", () => addProject(), "primary"),
			),
			pulseLoading && !pulse ? h("p", { class: "cp-muted" }, "Loading portfolio pulse…") : null,
			scopeItems.length
				? h(
					"div",
					{ class: "cp-list" },
					...scopeItems.map(({ node, dir }) => {
						const entry = node.modes?.[dir];
						const mode = entry?.mode || (node.discovered?.includes(dir) ? (data.settings?.scope?.defaultDiscoveredMode || "read_only") : "read_only");
						const match = pulseByNodePath.get(`${node.nodeId}\0${dir}`);
						const proj = match?.project;
						const branch = match?.branch;
						const live = node.isLocal && !fed.viewingViaSpoke ? liveByPath.get(dir) : null;
						const title = proj ? proj.projectName : basenameOf(dir);
						const askSelector = nodes.length > 1 ? `${node.nodeId}:${title}` : title;
						const modeSel = h(
							"select",
							{
								class: "cp-scope-select",
								onchange: async (e) => {
									await request("setScope", { nodeId: node.nodeId, path: dir, mode: e.target.value });
									showNotice(`${node.nodeId}:${title} -> ${e.target.value}`);
									await loadOverview();
								},
							},
							...["full", "read_only", "excluded"].map((m) =>
								h("option", { value: m, selected: mode === m }, m),
							),
						);
						return h(
							"div",
							{ class: "cp-item" },
							h(
								"div",
								{ class: "cp-item-top" },
								h("strong", null, title),
								h(
									"div",
									{ class: "cp-pills" },
									nodes.length > 1 ? h("span", { class: "cp-tag" }, node.nodeLabel || node.nodeId) : null,
									live ? h("span", { class: "cp-badge ok" }, "Online") : null,
									modeSel,
								),
							),
							h("small", { class: "cp-muted cp-mono" }, dir),
							branch?.currentQuestion ? h("p", { class: "cp-muted" }, branch.currentQuestion) : null,
							h(
								"div",
								{ class: "cp-item-actions" },
								live && shell.openProject ? btn("Open", () => shell.openProject(live), "xs outline") : null,
								mode !== "excluded"
									? btn("Ask Twin", () => promptInChat(`Please inspect project "${askSelector}" (${dir}) about its frontier, bottlenecks, and cross-project parallels.`), "xs outline")
									: null,
								entry ? btn("Unregister", async () => {
									await request("remove", { nodeId: node.nodeId, path: dir });
									await loadOverview();
								}, "xs quiet") : null,
							),
						);
					}),
				)
				: h("p", { class: "cp-muted" }, "No projects registered or discovered yet."),
		);

		const logsSec = h(
			"details",
			{ class: "cp-sub-details" },
			h("summary", null, `Recent Scheduler Runs (${logs.length})`),
			logs.length
				? h(
					"div",
					{ class: "cp-list" },
					...logs.map((l) =>
						h(
							"div",
							{ class: "cp-item compact" },
							h("div", { class: "cp-item-top" }, h("strong", null, `Stage ${l.stage} · ${l.routineId || l.trigger}`), h("small", { class: "cp-muted" }, shortTime(l.at))),
							h("small", { class: `cp-badge ${l.ok ? "ok" : "warn"}` }, `${l.ok ? "ok" : "error"} · ${l.durationMs ?? 0}ms`),
							l.error ? h("p", { class: "cp-ev-text" }, l.error) : null,
						),
					),
				)
				: h("p", { class: "cp-muted" }, "No scheduler runs logged yet."),
		);

		insBody.replaceChildren(...[nodesSec, routinesSec, scopeSec, logsSec].filter(Boolean));
	}

	// --- Tab 4: Settings & Dots ---
	function renderSettingsTab() {
		const s = data.settings || {};
		const budgets = s.compute?.budgets || {};
		const approvals = s.initiative?.approvals || {};
		const recall = s.recall || {};
		const dots = data.dots || {};

		const s1Sec = h("input", { type: "number", min: 30, max: 900, value: budgets.stage1TimeoutSec ?? 180 });
		const s2Sec = h("input", { type: "number", min: 60, max: 1800, value: budgets.stage2TimeBudgetSec ?? 600 });
		const s2Steps = h("input", { type: "number", min: 4, max: 50, value: budgets.stage2MaxSteps ?? 20 });
		const s2Cap = h("input", { type: "number", min: 1, max: 100, value: budgets.dailyStage2Cap ?? 8 });
		const cooldown = h("input", { type: "number", min: 1, max: 1440, value: budgets.cooldownMinutes ?? 20 });
		const maxCards = h("input", { type: "number", min: 1, max: 30, value: s.initiative?.maxCardsPerDay ?? 5 });

		const ambientSel = h(
			"select",
			{ class: "cp-scope-select" },
			...["off", "compact", "standard"].map((v) =>
				h("option", { value: v, selected: (recall.leaderAmbientLevel || "compact") === v }, v),
			),
		);
		const leaderPropSel = h(
			"select",
			{ class: "cp-scope-select" },
			...["always_ask", "always_allow"].map((v) =>
				h("option", { value: v, selected: (approvals.leaderProposals || "always_ask") === v }, v),
			),
		);

		const saveSettings = async () => {
			await request("updateSettings", {
				patch: {
					compute: {
						budgets: {
							stage1TimeoutSec: Number(s1Sec.value) || 180,
							stage2TimeBudgetSec: Number(s2Sec.value) || 600,
							stage2MaxSteps: Number(s2Steps.value) || 20,
							dailyStage2Cap: Number(s2Cap.value) || 8,
							cooldownMinutes: Number(cooldown.value) || 20,
						},
					},
					recall: { leaderAmbientLevel: ambientSel.value },
					initiative: {
						maxCardsPerDay: Number(maxCards.value) || 5,
						approvals: { leaderProposals: leaderPropSel.value },
					},
				},
			});
			showNotice("Saved Twin settings.");
			await loadOverview();
		};

		const settingsCard = h(
			"section",
			{ class: "cp-card" },
			h("div", { class: "cp-section-head" }, h("strong", null, "Compute, Recall & Approval Policies")),
			h(
				"div",
				{ class: "cp-grid-2" },
				h("label", { class: "cp-field" }, h("span", null, "Stage 1 Timeout (s)"), s1Sec),
				h("label", { class: "cp-field" }, h("span", null, "Stage 2 Budget (s)"), s2Sec),
				h("label", { class: "cp-field" }, h("span", null, "Stage 2 Max Steps"), s2Steps),
				h("label", { class: "cp-field" }, h("span", null, "Daily Stage 2 Cap"), s2Cap),
				h("label", { class: "cp-field" }, h("span", null, "Cooldown (min)"), cooldown),
				h("label", { class: "cp-field" }, h("span", null, "Max Cards / Day"), maxCards),
				h("label", { class: "cp-field" }, h("span", null, "Leader Ambient Recall"), ambientSel),
				h("label", { class: "cp-field" }, h("span", null, "Leader Proposals Gate"), leaderPropSel),
			),
			h(
				"div",
				{ class: "cp-item-actions" },
				btn("Save Settings", saveSettings, "xs primary"),
				btn("Rebuild SQLite Index", async () => {
					const res = await request("rebuildIndex");
					showNotice(`Rebuilt SQLite index (${res.indexedCount ?? res.synced ?? 0} docs).`);
					await loadOverview();
				}, "xs outline"),
			),
		);

		const mcpJson = JSON.stringify(dots.config || {}, null, 2);
		const snippetCard = (title, desc, bodyText) =>
			h(
				"section",
				{ class: "cp-card" },
				h(
					"div",
					{ class: "cp-item-top" },
					h("strong", null, title),
					btn("Copy", async () => {
						if (!(await copyToClipboard(bodyText || ""))) throw new Error("Copy failed.");
						showNotice(`Copied ${title}.`);
					}, "xs outline", "copy"),
				),
				h("small", { class: "cp-muted" }, desc),
				h("details", { class: "cp-sub-details" }, h("summary", null, "View text"), h("pre", { class: "cp-pre" }, bodyText || "")),
			);

		const dotsCard = h(
			"section",
			{ class: "cp-card" },
			h("strong", null, "OpenAI Dots & External MCP"),
			h("p", { class: "cp-muted" }, "15 symmetric MCP tools sharing your Git + SQLite Digital Twin Vault."),
			h(
				"div",
				{ class: "cp-item-actions" },
				h("a", { class: "cp-btn primary", href: "/api/companion/plugin.zip", download: "research-pi-companion.zip" }, glyph("download"), "Download Plugin (.zip)"),
				h("a", { class: "cp-btn outline", href: "https://learn.chatgpt.com/docs/dots/computers-and-apps", target: "_blank", rel: "noopener noreferrer" }, "Docs", glyph("open")),
			),
		);

		insBody.replaceChildren(
			settingsCard,
			dotsCard,
			snippetCard("Startup Prompt", "Paste into Dots after authorizing this computer.", dots.instruction),
			snippetCard("Scheduled Routine Prompt", "Use for periodic Dream/Patrol consolidation.", dots.followUp),
			snippetCard("MCP Config", "Stdio MCP configuration (no credentials stored inside).", mcpJson),
		);
	}

	async function renderAccess() {
		const panel = h("section", { class: "cp-section cp-access" });
		insBody.replaceChildren(panel);
		const muted = text => h("p", { class: "cp-muted" }, text);
		const name = p => p.nodeId + " · " + p.name + " / " + p.branch;
		const pair = item => h("strong", { title: item.source.ref + " → " + item.target.ref },
			name(item.source), " → ", name(item.target));
		const heading = (label, n) => h("div", { class: "cp-section-head" }, h("h3", null, label), h("small", null, String(n)));
		try {
			const { nodeId, grants, events, transfers } = await api("/api/project-access");
			panel.append(muted("Permissions granted on " + nodeId + ". Revoke here to block future requests. Access in the reverse direction requires a separate grant."),
				heading("Active permissions", grants.length));
			if (!grants.length) panel.append(muted("No active grants on this device."));
			for (const g of grants) {
				panel.append(h("article", { class: "cp-card" }, pair(g),
					muted(g.kind + (g.resource ? " · " + g.resource : "")),
					h("div", { class: "cp-section-head" },
						muted(g.expires ? "Session · until " + shortTime(g.expires) : "Until revoked"),
						btn("Revoke", async () => {
							await api("/api/project-access", { action: "revoke", id: g.id });
							showNotice("Permission revoked.");
							if (activeTab === "access") await renderAccess();
						}, "xs danger"))));
			}
			panel.append(heading("Transfer outcomes", transfers.length));
			for (const t of transfers) panel.append(h("details", { class: "cp-card" },
				h("summary", null, t.outcome + " · " + t.hypothesis), pair(t), muted(t.boundary),
				muted("Source · " + t.reference), muted("Local · " + t.localRef)));
			panel.append(heading("Recent access", events.length));
			for (const e of events) panel.append(h("details", { class: "cp-card" },
				h("summary", null, h("span", { class: "cp-badge " + (["served", "allowed"].includes(e.status) ? "ok" : "warn") }, e.status),
					e.op + " · " + shortTime(e.at)), pair(e), muted(e.reason),
				muted([e.resource, e.scope, e.requestId].filter(Boolean).join(" · ")),
				...e.references.map(muted)));
		} catch (err) { panel.replaceChildren(muted(err.message)); }
	}

	function renderInspector() {
		renderTabs();
		if (activeTab === "access") { fedBadge.hidden = true; void renderAccess(); return; }
		if (!data) {
			fedBadge.hidden = true;
			insBody.replaceChildren(h("p", { class: "cp-muted" }, "Loading Digital Twin Vault…"));
			return;
		}
		const fed = data.federation;
		if (fed?.viewingViaSpoke) {
			fedBadge.hidden = false;
			const hubLabel = fed.viewingViaSpoke.hubNodeId || fed.nodeId || "hub";
			fedBadge.className = `cp-badge ${fed.hubOnline === false ? "warn" : "ok"}`;
			fedBadge.textContent = fed.hubOnline === false ? `Hub offline (${hubLabel})` : `via Hub · ${hubLabel}`;
		} else if (fed?.role === "hub") {
			fedBadge.hidden = false;
			fedBadge.className = "cp-badge ok";
			fedBadge.textContent = `Hub · ${fed.nodeId || "primary"}`;
		} else {
			fedBadge.hidden = true;
		}
		if (activeTab === "inbox") renderInboxTab();
		else if (activeTab === "vault") renderVaultTab();
		else if (activeTab === "routines") renderRoutinesTab();
		else renderSettingsTab();
	}

	refreshBtn.onclick = () => {
		void loadOverview();
		if (activeTab === "routines") void loadPulse();
	};
	closeBtn.onclick = () => toggleInspector(false);
	applySplitState();

	return {
		async show() {
			visible = true;
			const rawTab = new URLSearchParams(location.search).get("tab");
			const mapped = LEGACY_TAB_MAP[rawTab] || rawTab;
			if (TABS.some(([key]) => key === mapped)) activeTab = mapped;
			syncUrl();
			applySplitState();
			renderInspector();
			const overviewTask = loadOverview();
			const hostTask = ensureChatHost();
			if (activeTab === "routines" && !pulse) void loadPulse();
			await Promise.all([overviewTask, hostTask]);
		},
		hide() {
			visible = false;
			clearTimeout(pollTimer);
			clearTimeout(toolRefreshTimer);
			clearTimeout(searchTimer);
			closeChatStream();
			if (dialog.open) dialog.close();
		},
	};
}
