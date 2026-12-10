# Troubleshooting

## Distinguishing Native Pi from Research Pi Launchers

Both native Pi and Research Pi can use the command name `pi`. Shell aliases, functions, and `PATH` order determine which binary runs (`pi --version` only reports the underlying Core version).

```sh
type -a pi
npm list -g --depth=0
```

| Launch route | Actual entrypoint | Config & state directories |
|---|---|---|
| Native Pi | Native installer or `@earendil-works/pi-coding-agent` | `~/.pi/agent/` |
| Research Pi (npm) | `@rosmarinas/research-pi/bin/pi.mjs` | `~/.config/research-pi/` & `~/.local/state/research-pi/` |
| Research Pi (source) | `./run-pi.sh` in this checkout | `<repo>/.pi/` & `<repo>/.env` |

When the command name is ambiguous, invoke the Research Pi launcher directly:

```sh
research_pi_cli="$(npm root -g)/@rosmarinas/research-pi/bin/pi.mjs"
node "$research_pi_cli" setup
node "$research_pi_cli" paths
node "$research_pi_cli" --workspace /path/to/research-project
```

Note: Native Pi discovering `.pi/extensions` in this repository only loads extensions—it does not run the Research Pi launcher or apply the full Harness startup configuration.

## Missing Models or Updated API Keys

1. Run `pi paths` and confirm you edited the exact `credentialsPath` for your launch mode (`~/.config/research-pi/credentials.env` for npm installs; `<repo>/.env` for `./run-pi.sh`).
2. Check that keys are formatted as `NAME=key` with comments on separate lines, and restart the owning Runtime Host (`pi restart`) so the new environment loads.
3. Check `/scoped-models` inside Pi and run `pi update --models` in your terminal to refresh model catalogs.
4. For more details on credential precedence (`/login` vs `credentials.env`), see [Configuration](configuration.md#api-keys-one-file-for-all-three-providers).
