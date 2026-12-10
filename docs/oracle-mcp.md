# Consult web GPT-6 Pro from Research Pi

Oracle runs as a local MCP server and uses a signed-in Chromium browser to submit
a question and selected context to ChatGPT, then returns the answer to Pi.
The Leader keeps its own model. Oracle is an on-demand second opinion.

## Local setup example

The `pi` command on this Mac resolves to this checkout's `run-pi.sh`.
Its native Pi configuration is `.pi/agent/mcp.json`, not `~/.pi/agent/mcp.json`.
Oracle 0.22.0 is installed separately under `.pi/agent/oracle-runtime`; its config,
sessions and private Edge profile are under `.pi/agent/oracle`. These directories
are ignored by Git. The installation does not alter Research Pi dependencies.

The MCP entry runs Oracle's installed `dist/bin/oracle-mcp.js` with:

- `ORACLE_ENGINE=browser`
- `ORACLE_HOME_DIR=<agentDir>/oracle`
- `ORACLE_BROWSER_PROFILE_DIR=<agentDir>/oracle/browser-profile`
- `CHROME_PATH=<agentDir>/oracle/edge-proxy.sh`
- `ORACLE_PROXY_SERVER=http://127.0.0.1:7897`

Oracle's `config.json` sets `model: "gpt-6-pro"`, `browser.thinkingTime: "pro"`,
`browser.modelStrategy: "select"`, and `browser.manualLogin: true`.
Cookie copying is disabled. Conversations are retained with
`browser.archiveConversations: "never"`; `sessionRetentionHours: 0` disables
automatic local session pruning.

### Oracle-only Clash Verge proxy

This Mac's Clash Verge mixed port is `7897`, verified by an HTTP CONNECT request.
Oracle's `browser.chromePath` and the MCP `CHROME_PATH` both point to the local
`edge-proxy.sh` launcher. It starts the installed Edge binary with
`--proxy-server=http://127.0.0.1:7897`, then forwards Oracle's browser arguments.
The script also defaults to that address when `ORACLE_PROXY_SERVER` is absent,
so CLI and manual login launches use the same proxy as MCP.

This changes only Oracle's browser launch. macOS HTTP, HTTPS, SOCKS and PAC
proxy settings remain disabled; normal Edge uses its existing configuration.
Clash remains in rule mode, so the configured Clash rules decide the upstream
route. Keep Clash Verge running when using Oracle. If its port changes, update
the local wrapper default and the `ORACLE_PROXY_SERVER` value in `mcp.json`.
Reconnect `/mcp` after changing MCP environment values. An already-open dedicated
Edge process must be closed before starting it with changed proxy arguments.

Research Pi now loads native MCP support by default. An already-running Host
keeps its original extension loadout: finish active work, run `pi stop`, then
start `pi` again. `/reload` alone cannot add an extension absent from the Host's
original loadout. `/mcp` should list `oracle` as connected with five tools.

## First login

Sign into ChatGPT in the dedicated Edge profile, then close that dedicated
window before Oracle launches it. Ordinary Edge windows use another profile.
The browser account must have access to the requested GPT-6 Pro selection.

For this source checkout, open the login window with:

```sh
./.pi/agent/oracle/edge-proxy.sh \
  --user-data-dir="$PWD/.pi/agent/oracle/browser-profile" https://chatgpt.com
```

Run this command from the Research Pi checkout root.

## Asking from Pi

For example:

> 请用 Oracle 问网页 GPT-6 Pro：这份实验设计是否能区分假设 A 和 B？
> 整理必要背景，只附上我指定的实验方案和结果；拿到回答后指出哪些建议可验证。

Pi discovers the Oracle tools through codemode or tool search. The intended
consult request is:

```json
{
  "prompt": "The question and necessary background",
  "files": ["/absolute/path/to/selected-experiment.md"],
  "engine": "browser",
  "model": "gpt-6-pro",
  "browserThinkingTime": "pro",
  "browserModelStrategy": "select",
  "browserArchive": "never",
  "waitForCompletion": false
}
```

Omit `files` for a text-only consultation. Start with `dryRun: true` to preview
the resolved request. Do not use `preset: "chatgpt-pro-heavy"` for this target:
the installed 0.22.0 preset still selects `gpt-5.5-pro` and `extended`.

For a live request, remove `dryRun`. Keep the returned `sessionId`, then call
`wait` with `{"id":"<sessionId>","timeoutMs":60000}`. A wait timeout does not
cancel the consultation. Inspect `sessions` and wait on the same ID before
considering another submission. The MCP request timeout is 120 seconds.
Oracle saves the selected prompt, response and session metadata locally.

Only send the relevant question and selected materials; Oracle does not
automatically receive the entire Pi conversation. Its answer is external advice,
not experimental evidence. Do not infer successful GPT-6 Pro selection from a
configuration preview alone: the live browser must select the model and Pro tier
and return a completed answer.
