# Intermittent prompt-cache misses

After updating/reloading the harness, enable diagnostics in the affected Session:

```text
/cache-audit on
```

Alternatively, start with `pi --cache-audit`. Continue normal work, then inspect the last completed request:

```text
/cache-audit status
```

Disable it with `/cache-audit off`. It is off by default; an explicit on/off choice is stored as a non-model-visible Session entry and survives reload. It does not edit prompts, cache keys, headers, model settings, or delivery behavior.

While enabled, each completed Leader response adds a `research-cache-audit` custom entry to the local Session JSONL. The entry is not model-visible context. It records:

- Request size, message count, and the first changed message index; whether observed system, tool schemas, or request settings changed.
- Whether the Go session header exists and matches the current Session, without storing its value or authorization headers.
- HTTP status and Pi's reported input/output/cache token counts.
- Request start, response end, generation/request duration, and idle time since the preceding completed response (v2). The first request after enabling/reloading has no idle comparison.

Only fingerprints are kept in memory for comparison; prompt bodies, tool results, credential values, and per-message hashes are not persisted. The observer runs after bundled payload transformations. A later user-supplied extension could still rewrite the request. It supports message-array payloads, including Chat Completions, Anthropic, and Responses; unsupported shapes have no comparison.

For Go Chat Completions, the separate transport observer also compares the final HTTP body and extracts only numerical usage fields from raw SSE, covering downstream transformations that the payload hook cannot see. Missing transport entries mean that boundary was not observed, not that it matched.

Interpret consecutive records together. An unchanged observed prefix plus a reported zero-cache response narrows the problem toward transport/backend behavior; an early changed message or changed tools/system identifies a client-side investigation target. Model changes, compaction, tree navigation, and explicit role changes can intentionally change the prefix. A setting change is recorded separately and is not automatically evidence of cache invalidation.
