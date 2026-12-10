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
  try {
    return pathToFileURL(
      createRequire(join(install, "package.json")).resolve("shiki"),
    ).href;
  } catch {
    return pathToFileURL(
      join(install, ".pi/agent/oracle-runtime/node_modules/shiki/dist/index.mjs"),
    ).href;
  }
}

export function createShikiService(install) {
  const entry = resolveShikiEntry(install);
  let engine;
  const languages = new Map();
  const cache = new Map();
  const maxCache = 256;
  return async ({ code, language }) => {
    if (
      typeof code !== "string" ||
      Buffer.byteLength(code) > 96 * 1024 ||
      typeof language !== "string" ||
      language.length > 50
    )
      throw Error("Invalid code block");
    if (code.split("\n").some((line) => line.length > 8192))
      return { plain: true };
    const lang = language.toLowerCase();
    const cacheKey =
      lang + "\0" + createHash("sha256").update(code).digest("base64url");
    if (cache.has(cacheKey)) {
      const cached = cache.get(cacheKey);
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      return cached;
    }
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
    const { tokens } = highlighter.codeToTokens(code, {
      lang,
      theme: theme.name,
    });
    const result = {
      lines: tokens.map((line) =>
        line.map(({ content, color, fontStyle }) => ({
          content,
          role: roles.get(color?.toLowerCase()) || "plain",
          fontStyle,
        })),
      ),
    };
    cache.set(cacheKey, result);
    if (cache.size > maxCache) cache.delete(cache.keys().next().value);
    return result;
  };
}
