# Contributing & Source Development

## Running from Source

```sh
git clone https://github.com/RosMarinas/Research-Pi.git
cd Research-Pi
npm ci --ignore-scripts
./run-pi.sh setup
./run-pi.sh paths
```

For source checkouts launched via `./run-pi.sh`, put provider API keys in `.env` at the **Research Pi repository root** (not inside the target research project). Then launch against any project:

```sh
./run-pi.sh --workspace /path/to/research-project
```

`node bin/pi.mjs` uses user-level configuration (`~/.config/research-pi/`) by default, whereas `./run-pi.sh` enables source mode (`.pi/` and `.env` inside this checkout). Use the same entrypoint for `setup`, `paths`, and launch.

## Verification

```sh
npm run check
npm run check:package
node --test web/*.test.mjs
```

- `pi-raw` runs the pinned upstream Pi Core directly for baseline comparison.
- Local `tests/` and fixtures are intentionally excluded from the repository and npm package; keep only actively maintained tests in your local workspace and rely on `npm run check` and `npm run check:package` for package integrity.
- Passing syntax and packaging checks does not imply all provider accounts or research tasks have been verified end-to-end.
