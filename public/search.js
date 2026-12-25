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

  const LINK_MARKUP = /\[\[([^\]\n]+)\]\]/g;
  // Blanks out code, keeping every other character in its place.
  const withoutCode = (text) => {
    const blank = (code) => " ".repeat(code.length);
    return text.replace(/^[ \t]*(`{3,}|~{3,})[\s\S]*?(?:^[ \t]*\1|$(?![\s\S]))/gm, blank).replace(/`[^`\n]*`/g, blank);
  };

  const LINK = /\[\[([^\]\n]+)\]\]|\]\(\s*(?:<([^>\n]+\.md(?:#[^>\n]*)?)>|([^\s()]+\.md(?:#[^\s()]*)?))(?:\s+"[^"\n]*")?\s*\)/gi;

  // The note a link text points to, without heading or label. Empty for links to the web or the same note.
  function linkTarget(wikilink, mdLink) {
    let target = wikilink !== undefined ? wikilink.replaceAll("\\|", "|").split("|")[0] : mdLink;
    if (wikilink === undefined) {
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) return "";
      try {
        target = decodeURIComponent(target);
      } catch {}
    }
    return target.split("#")[0].replaceAll("\\", "/").trim();
  }

  // Targets of all links to other files in a note.
  function extractLinks(text) {
    const targets = new Set();
    for (const [, wikilink, angled, plain] of withoutCode(text).matchAll(LINK)) {
      const target = linkTarget(wikilink, angled ?? plain);
      if (target) targets.add(target);
    }
    return targets;
  }

  // Files are looked up by name first: lower case, without folder and ".md".
  const linkKey = (target) => target.slice(target.lastIndexOf("/") + 1).replace(/\.md$/i, "").toLowerCase();

  // Which of the files with the right name a link in "from" means, or null.
  function resolveLink(from, target, candidates) {
    const folder = from.slice(0, Math.max(0, from.lastIndexOf("/")));
    const normalize = (path) => {
      const parts = [];
      for (const part of path.split("/")) {
        if (part === "..") parts.pop();
        else if (part && part !== ".") parts.push(part);
      }
      return parts.join("/").replace(/\.md$/i, "").toLowerCase();
    };
    const find = (wanted) => candidates.find((path) => normalize(path) === wanted);
    const nearby = normalize(`${folder}/${target}`);
    const fromRoot = normalize(target);
    if (/^\.\.?\//.test(target)) return find(nearby) || null;
    const exact = target.includes("/") ? find(fromRoot) || find(nearby) : find(nearby) || find(fromRoot);
    if (exact) return exact;
    // Like Obsidian: anywhere in the vault, the least deep one first.
    const depth = (path) => path.split("/").length;
    const anywhere = candidates.filter((path) => `/${normalize(path)}`.endsWith(`/${fromRoot}`));
    return anywhere.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1))[0] || null;
  }

  // How a link in "from" should name the note at "path", given all files with that name. Null if it can't:
  // these characters have a meaning inside [[links]].
  function wikiTarget(from, path, candidates, { full = false } = {}) {
    const target = path.replace(/\.md$/i, "");
    if (/[#|^[\]\\]/.test(target)) return null;
    const name = target.slice(target.lastIndexOf("/") + 1);
    // A leading slash means the top of the vault, for a note that has a namesake nearby.
    return (full ? [target, `/${target}`] : [name, target, `/${target}`]).find((t) => resolveLink(from, t, candidates) === path) || null;
  }

  function markdownTarget(from, path, candidates) {
    const folders = from.split("/").slice(0, -1);
    const parts = path.split("/");
    while (folders.length && parts.length > 1 && folders[0] === parts[0]) {
      folders.shift();
      parts.shift();
    }
    const relative = "../".repeat(folders.length) + parts.join("/");
    const target = [relative, `./${relative}`].find((t) => resolveLink(from, t, candidates) === path);
    return target ? encodeURI(target).replace(/[()#?]/g, (c) => `%${c.charCodeAt(0).toString(16)}`) : null;
  }

  // Replaces the targets of links and keeps their headings and labels.
  // "changes" maps an old target to { wiki, markdown }; code is left alone.
  function rewriteLinks(text, changes) {
    let result = "";
    let done = 0;
    for (const found of withoutCode(text).matchAll(LINK)) {
      const isWiki = found[1] !== undefined;
      const mdLink = found[2] ?? found[3];
      const target = linkTarget(found[1], mdLink);
      const replacement = target && Object.hasOwn(changes, target) && changes[target][isWiki ? "wiki" : "markdown"];
      if (!replacement) continue;
      const old = isWiki ? found[1] : mdLink;
      const rest = isWiki ? /^[^#|\\]*(?:\\(?!\|)[^#|\\]*)*/.exec(old)[0].length : old.split("#")[0].length;
      const start = found.index + found[0].indexOf(old);
      result += text.slice(done, start) + replacement;
      done = start + rest;
    }
    return result + text.slice(done);
  }

  // The text around the first link that "isMatch" accepts, or null.
  function makeLinkSnippet(text, isMatch) {
    for (const found of withoutCode(text).matchAll(LINK)) {
      const target = linkTarget(found[1], found[2] ?? found[3]);
      if (!target || !isMatch(target)) continue;
      const lineStart = text.lastIndexOf("\n", found.index) + 1;
      let start = found.index;
      let label = found[1]?.replaceAll("\\|", "|").split("|").slice(1).join("|").trim() || target;
      if (found[1] === undefined) {
        start = text.lastIndexOf("[", found.index);
        if (start < lineStart) continue;
        label = text.slice(start + 1, found.index);
      }
      const end = found.index + found[0].length;
      const lineEnd = text.indexOf("\n", end);
      const clean = (s) => s.replace(LINK_MARKUP, (_m, wikilink) => wikilink.split("|").pop()).replace(/\s+/g, " ");
      const before = clean(text.slice(lineStart, start)).replace(/^\s*(?:[-*+>]\s+|#+\s+|\d+[.)]\s+)*(?:\[.\]\s+)?/, "");
      return {
        before: before.length > 60 ? `…${before.slice(-60)}` : before,
        match: label,
        after: clean(text.slice(end, lineEnd === -1 ? undefined : lineEnd)).slice(0, 140).trimEnd()
      };
    }
    return null;
  }

  function extractTags(text) {
    const { frontmatter, body } = splitFrontmatter(text);
    const tags = new Set();
    const property = /^tags?:(.*(?:\r?\n[ \t]*-[ \t].*)*)/im.exec(frontmatter);
    for (const tag of property?.[1].split(/[\s,[\]"'#]+/) || []) if (tag && tag !== "-") tags.add(tag.toLowerCase());
    const prose = withoutCode(body)
      .replace(/https?:\/\/\S+|\[\[[^\]]*\]\]/g, " ");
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

  return {
    TAG_PATTERN,
    UNSPACED,
    parseQuery,
    splitFrontmatter,
    extractTags,
    extractLinks,
    linkKey,
    resolveLink,
    wikiTarget,
    markdownTarget,
    rewriteLinks,
    makeLinkSnippet,
    termPattern,
    makeSnippet,
    matches
  };
});
