# Updating Research Pi to Pi 1.x

Restart Research Pi after updating dependencies. Keep existing Sessions and Runtime records.

## GPT and subscription login

The two execution paths have separate authentication stores:

| Path | Login | Model selection |
|---|---|---|
| Pi Leader using the existing Codex subscription provider | `/login openai-codex` inside Pi | `/model`; saved native defaults are preserved |
| Pi Leader using the new subscription path | `/login openai` → Sign in with ChatGPT | Select the matching `openai` model in `/model` |
| Codex subagent backend | `codex login` in the terminal | `config.json` → `subagents.<role>`, `/models`, or an Action override |
| Antigravity subagent backend | launch `agy` interactively once to establish its cached sign-in | `subagents.environment` by default, or `/models` |
| Pi subagent backend | same native Pi `agentDir` and `/login` as Leader | `subagents.general`; independent model/thinking via `/models` |

Pi labels `openai-codex` as **legacy** starting in 0.99.0, but still supports it. There is no need to move existing OAuth tokens or supply an OpenAI API key to use a subscription. Switching the Leader's model does not silently change delegated workers' configured models or existing Codex threads. `/model` exposes the authenticated native catalog; Research Pi does not install a second GPT catalog.

`pi paths` identifies the actual `agentDir`. Source development (`run-pi.sh`) and installed-package mode have separate settings and authentication. Signing in to one does not sign in to the other. Check readiness without printing credentials using `pi auth check --provider openai-codex --no-refresh --json` (or `--provider openai` for the new path).

## Upstream references

- [Pi 1.0 release](https://github.com/earendil-works/pi/releases/tag/v1.0.0)
- [Pi changelog, including 0.87 transcript and 0.99 authentication changes](https://github.com/earendil-works/pi/blob/v1.0.0/packages/coding-agent/CHANGELOG.md)
- [Pi provider authentication](https://github.com/earendil-works/pi/blob/v1.0.0/packages/coding-agent/docs/providers.md)
- [Pi codemode](https://github.com/earendil-works/pi/blob/v1.0.0/packages/coding-agent/docs/codemode.md)
- [Pi extension API](https://github.com/earendil-works/pi/blob/v1.0.0/packages/coding-agent/docs/extensions.md)
- [OpenAI's Codex authentication guidance](https://developers.openai.com/codex/auth/)
