// Search rules shared by the browser (window.vaultSearch) and search-index.js (require).
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.vaultSearch = factory();
})(this, () => {
  const TAG_CHARS = "[\\p{L}\\p{N}_/-]";
  // Like Obsidian, a tag needs at least one character that is not a digit.
  const TAG_PATTERN = `(^|[^\\p{L}\\p{N}_/&#])#(${TAG_CHARS}*[\\p{L}_]${TAG_CHARS}*)`;

  // words, "a phrase", -without, path:folder, tag:name
  function parseQuery(input) {
    const terms = [];
    for (const [, minus, field, phrase, word] of (input || "").matchAll(/(-?)(?:(path|tag):)?(?:"([^"]*)"|(\S+))/gi)) {
      const type = (field || "text").toLowerCase();
      let value = (phrase ?? word).replaceAll('"', "").trim().toLowerCase();
      if (type === "tag") value = value.replace(/^#/, "").replace(/\/+$/, "");
      if (!value || value === "-") continue;
      // One letter starts too many words to be useful, so it only matches as a word of its own.
      terms.push({ type, value, exact: phrase !== undefined || value.length === 1, exclude: minus === "-" });
    }
    return terms;
  }

  function splitFrontmatter(text) {
    const match = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/.exec(text);
    return match ? { frontmatter: match[1] || "", body: text.slice(match[0].length) } : { frontmatter: "", body: text };
  }

  function extractTags(text) {
    const { frontmatter, body } = splitFrontmatter(text);
    const tags = new Set();
    const property = /^tags?:(.*(?:\r?\n[ \t]*-[ \t].*)*)/im.exec(frontmatter);
    for (const tag of property?.[1].split(/[\s,[\]"'#]+/) || []) if (tag && tag !== "-") tags.add(tag.toLowerCase());
    const prose = body
      .replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1|$(?![\s\S]))/gm, " ")
      .replace(/`[^`\n]*`|https?:\/\/\S+|\[\[[^\]]*\]\]/g, " ");
    for (const [, , tag] of prose.matchAll(new RegExp(TAG_PATTERN, "gu"))) tags.add(tag.toLowerCase());
    return tags;
  }

  const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // Where a term is found: at the start of a word, or anywhere in languages written without spaces.
  const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
  function termPattern({ value, exact }, flags = "iu") {
    if (UNSPACED.test(value)) return new RegExp(`()(${escapeRegExp(value)})`, flags);
    const start = /^[\p{L}\p{N}]/u.test(value) ? "(^|[^\\p{L}\\p{N}])" : "()";
    return new RegExp(`${start}(${escapeRegExp(value).replace(/\s+/g, "\\s+")})${exact ? "(?![\\p{L}\\p{N}])" : ""}`, flags);
  }

  // The text around the first match, or null.
  function makeSnippet(text, terms) {
    const { body } = splitFrontmatter(text);
    for (const source of [body, text]) {
      let best = null;
      for (const term of terms) {
        if (term.exclude || term.type === "path") continue;
        const found = termPattern(term.type === "tag" ? { value: `#${term.value}` } : term).exec(source);
        if (found && (!best || found.index < best.index)) best = { index: found.index + found[1].length, match: found[2] };
      }
      if (!best) continue;
      const end = best.index + best.match.length;
      const clean = (s) => s.replace(/\s+/g, " ");
      const from = Math.max(0, best.index - 40);
      return {
        before: (from ? "…" : "") + clean(source.slice(from, best.index)).trimStart(),
        match: clean(best.match),
        after: clean(source.slice(end, end + 140)).trimEnd()
      };
    }
    return null;
  }

  // Does a file match? "text" is null for files that are only searched by name.
  function matches(terms, path, text) {
    const lowerPath = path.toLowerCase();
    const name = lowerPath.slice(lowerPath.lastIndexOf("/") + 1).replace(/\.md$/, "");
    let tags = null;
    for (const term of terms) {
      let hit;
      if (term.type === "path") hit = lowerPath.includes(term.value);
      else if (term.type === "tag") {
        tags ??= text === null ? new Set() : extractTags(text);
        hit = [...tags].some((tag) => tag === term.value || tag.startsWith(`${term.value}/`));
      } else hit = name.includes(term.value) || (text !== null && termPattern(term).test(text));
      if (hit === term.exclude) return null;
    }
    const words = terms.filter((t) => t.type === "text" && !t.exclude);
    return { inName: words.length > 0 && words.every((t) => name.includes(t.value)) };
  }

  return { TAG_PATTERN, UNSPACED, parseQuery, splitFrontmatter, extractTags, termPattern, makeSnippet, matches };
});
