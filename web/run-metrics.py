"""Read a sampled scalar series through the provider's public Python API."""
import contextlib
import json
import math
import sys


def read_points(provider, path, key):
    if provider == "wandb.ai":
        import wandb
        run = wandb.Api(timeout=10).run(path)
        return [(r.get("_step"), r.get(key)) for r in run.history(samples=250, keys=[key], pandas=False)]
    import swanlab
    series = swanlab.Api().run(path).metrics(keys=[key], sample=250)
    return [(r.get("step", r.get("index")), r.get("value"))
            for group in series.get("list", []) for r in group.get("metrics", [])]


if __name__ == "__main__":
    provider, path, key = sys.argv[1:]
    with contextlib.redirect_stdout(sys.stderr):
        points = read_points(provider, path, key)
    print(json.dumps([{"step": x, key: y} for x, y in points
                      if all(isinstance(n, (int, float)) and math.isfinite(n) for n in (x, y))], allow_nan=False))
