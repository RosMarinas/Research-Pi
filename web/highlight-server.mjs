import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// TextMate assigns scopes; the browser resolves their colors against its own
// palette. Switching theme does not retokenize the message.
const groups = {
  comment: ["comment", "punctuation.definition.comment"],
  string: ["string", "markup.inline.raw", "markup.fenced_code"],
  literal: ["constant", "constant.numeric", "support.constant"],
  keyword: ["keyword", "storage", "entity.name.tag", "storage.type"],
  function: [
    "entity.name.function",
    "support.function",
    "meta.function-call entity.name",
  ],
  type: [
    "support.type",
    "entity.name.type",
    "entity.name.class",
    "support.class",
  ],
  property: [
    "variable.other.property",
    "support.type.property-name",
    "meta.object-literal.key",
    "meta.mapping.key",
  ],
  punctuation: ["punctuation", "keyword.operator"],
};
const roles = new Map();
const tokenColors = Object.entries(groups).map(([role, scope], i) => {
  const color = "#" + (0x202021 + i).toString(16);
  roles.set(color, role);
  return {
    scope,
    settings: {
      foreground: color,
      ...(role === "comment" ? { fontStyle: "italic" } : {}),
    },
  };
});
const theme = {
  name: "research-semantic",
  type: "light",
  colors: { "editor.foreground": "#202020", "editor.background": "#ffffff" },
  tokenColors,
};
function resolveShikiEntry(install) {
  return pathToFileURL(
    createRequire(join(install, "package.json")).resolve("shiki"),
  ).href;
}

function hasOverlongLine(code, maxLineLen = 8192) {
  let start = 0;
  for (let nl = code.indexOf("\n"); nl >= 0; nl = code.indexOf("\n", start)) {
    if (nl - start > maxLineLen) return true;
    start = nl + 1;
  }
  return code.length - start > maxLineLen;
}

function estimateTokenBytes(result) {
  if (!result?.lines) return 128;
  let bytes = 128;
  for (const line of result.lines) {
    bytes += 64;
    for (const token of line) {
      bytes += 96 + (token.content?.length || 0) * 2;
    }
  }
  return bytes;
}

export function createShikiService(install) {
  const entry = resolveShikiEntry(install);
  let engine;
  const languages = new Map();
  const cache = new Map();
  const inFlight = new Map();
  const maxCacheEntries = 256;
  const maxCacheBytes = 24 * 1024 * 1024;
  let totalCacheBytes = 0;
  let queueTail = Promise.resolve();

  function setCache(cacheKey, result) {
    const bytes = estimateTokenBytes(result);
    const prev = cache.get(cacheKey);
    if (prev) {
      totalCacheBytes -= prev.bytes;
      cache.delete(cacheKey);
    }
    cache.set(cacheKey, { result, bytes });
    totalCacheBytes += bytes;
    while (
      cache.size > maxCacheEntries ||
      (totalCacheBytes > maxCacheBytes && cache.size > 1)
    ) {
      const oldestKey = cache.keys().next().value;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      totalCacheBytes -= oldest?.bytes || 0;
    }
  }

  function enqueueTokenize(fn) {
    const runTask = queueTail.then(async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return fn();
    });
    queueTail = runTask.then(
      () => {},
      () => {},
    );
    return runTask;
  }

  const MAX_BATCH_ITEMS = 24;
  const MAX_BATCH_BYTES = 512 * 1024;
  const MAX_ITEM_BYTES = 96 * 1024;

  const highlightOne = async ({ code, language }) => {
    if (
      typeof code !== "string" ||
      Buffer.byteLength(code) > MAX_ITEM_BYTES ||
      typeof language !== "string" ||
      language.length > 50
    )
      throw Error("Invalid code block");
    if (hasOverlongLine(code, 8192)) return { plain: true };
    const lang = language.toLowerCase();
    const cacheKey =
      lang + "\0" + createHash("sha256").update(code).digest("base64url");
    if (cache.has(cacheKey)) {
      const cached = cache.get(cacheKey);
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached.result;
    }
    if (inFlight.has(cacheKey)) {
      return await inFlight.get(cacheKey);
    }
    const task = (async () => {
      engine ??= import(entry)
        .then(async (mod) => ({
          registry: { ...mod.bundledLanguages, ...mod.bundledLanguagesAlias },
          highlighter: await mod.createHighlighter({
            langs: [],
            themes: [theme],
          }),
        }))
        .catch((e) => {
          engine = null;
          throw e;
        });
      const { registry, highlighter } = await engine;
      if (!Object.hasOwn(registry, lang)) return { plain: true };
      if (!languages.has(lang))
        languages.set(
          lang,
          highlighter.loadLanguage(lang).catch((e) => {
            languages.delete(lang);
            throw e;
          }),
        );
      await languages.get(lang);
      const result = await enqueueTokenize(() => {
        if (cache.has(cacheKey)) {
          const cached = cache.get(cacheKey);
          cache.delete(cacheKey);
          cache.set(cacheKey, cached);
          return cached.result;
        }
        const { tokens } = highlighter.codeToTokens(code, {
          lang,
          theme: theme.name,
        });
        const built = {
          lines: tokens.map((line) =>
            line.map(({ content, color, fontStyle }) => ({
              content,
              role: roles.get(color?.toLowerCase()) || "plain",
              fontStyle,
            })),
          ),
        };
        setCache(cacheKey, built);
        return built;
      });
      return result;
    })().finally(() => {
      if (inFlight.get(cacheKey) === task) inFlight.delete(cacheKey);
    });
    inFlight.set(cacheKey, task);
    return await task;
  };

  highlightOne.batch = async (input) => {
    const items = input?.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > MAX_BATCH_ITEMS) {
      throw Object.assign(
        new Error(`Expected 1 to ${MAX_BATCH_ITEMS} highlight items`),
        { status: 400 },
      );
    }
    let totalBytes = 0;
    const normalized = new Array(items.length);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.code !== "string" ||
        typeof item.language !== "string" ||
        item.language.length > 50
      ) {
        throw Object.assign(new Error("Invalid code block"), { status: 400 });
      }
      const itemBytes = Buffer.byteLength(item.code);
      if (itemBytes > MAX_ITEM_BYTES) {
        throw Object.assign(new Error("Invalid code block"), { status: 400 });
      }
      totalBytes += itemBytes;
      if (totalBytes > MAX_BATCH_BYTES) {
        throw Object.assign(
          new Error("Highlight batch exceeds 512 KiB limit"),
          { status: 400 },
        );
      }
      normalized[i] = {
        language: item.language.toLowerCase(),
        code: item.code,
      };
    }
    const dedup = new Map();
    const promises = normalized.map(({ language, code }) => {
      const key = language + "\0" + code;
      let promise = dedup.get(key);
      if (!promise) {
        promise = highlightOne({ code, language });
        dedup.set(key, promise);
      }
      return promise;
    });
    const results = await Promise.all(promises);
    return { results };
  };

  return highlightOne;
}
