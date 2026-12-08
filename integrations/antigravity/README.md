# Native ACP subagent quota policy

`flash-subagents.cjs` implements the documented Antigravity `PreToolUse` contract. For `invoke_subagent` calls whose transcript/artifact path belongs to `antigravity-acp`, it rewrites each spec's `Model` to `flash`, including omitted, inherit and pro selections. It preserves other arguments and does not change the parent model. This is a Flash-tier policy, not a guarantee of a particular resolved model version. It does not change already-running agents.

Install as a named entry in `~/.gemini/config/hooks.json`:

```json
{
  "research-pi-acp-flash-subagents": {
    "PreToolUse": [{
      "matcher": "invoke_subagent",
      "hooks": [{"type": "command", "command": "node /absolute/path/to/Pi/integrations/antigravity/flash-subagents.cjs", "timeout": 5}]
    }]
  }
}
```

Merge with existing entries. Disable this entry with `enabled: false` to restore native behavior. The global discovery file is shared across Antigravity surfaces, but this handler only rewrites ACP calls identified by their transcript/artifact path. Custom GEMINI_HOME layouts with a different surface directory are not covered.

Offline tests verify the handler contract. Live ACP hook loading and the concrete model selected by the Flash tier require a subsequent native invocation and transcript inspection. Do not label the policy as confirmed effective from installation alone. No background polling, disk logging or model requests are performed by this hook.

Protocol reference: https://antigravity.google/docs/hooks#pretooluse
