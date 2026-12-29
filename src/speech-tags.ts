export const INLINE_TAGS = [
  "pause", "long-pause", "hum-tune", "laugh", "chuckle", "giggle", "cry", "tsk",
  "tongue-click", "lip-smack", "breath", "inhale", "exhale", "sigh",
];

export const WRAPPING_TAGS = [
  "soft", "whisper", "loud", "build-intensity", "decrease-intensity", "higher-pitch",
  "lower-pitch", "slow", "fast", "sing-song", "singing", "emphasis",
];

const KNOWN_TAGS = new RegExp(`\\[(?:${INLINE_TAGS.join("|")})\\]|</?(?:${WRAPPING_TAGS.join("|")})>`, "gi");

/** Find the documented speech tags in a text. */
export function findSpeechTags(text: string): { start: number; end: number; inline: boolean }[] {
  return [...text.matchAll(KNOWN_TAGS)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    inline: match[0].startsWith("["),
  }));
}

/** Point out markup the API does not document, such as SSML, which may be read aloud or ignored. */
export function checkSpeechTags(text: string): string[] {
  const warnings = new Set<string>();
  for (const [, name] of text.matchAll(/\[([a-z]+(?:[- ][a-z]+)?)\]/gi)) {
    const tag = name!.toLowerCase();
    if (INLINE_TAGS.includes(tag)) continue;
    warnings.add(
      WRAPPING_TAGS.includes(tag)
        ? `[${name}] is a wrapping tag: write <${tag}>text</${tag}>.`
        : `[${name}] is not a documented speech tag.`,
    );
  }
  const open: string[] = [];
  for (const [, slash, name, rest] of text.matchAll(/<(\/?)([a-z][a-z-]*)((?:\s[^<>]*)?\/?)>/gi)) {
    const tag = name!.toLowerCase();
    if (!WRAPPING_TAGS.includes(tag)) {
      warnings.add(
        INLINE_TAGS.includes(tag)
          ? `<${name}> is an inline tag: write [${tag}].`
          : `<${slash}${name}> is not a documented speech tag${tag === "break" ? "; for silence use [pause] or [long-pause]" : ""}. SSML is not supported.`,
      );
    } else if (rest) {
      warnings.add(`<${name}> takes no attributes and cannot be self-closing.`);
    } else if (!slash) {
      open.push(tag);
    } else if (open.at(-1) === tag) {
      open.pop();
    } else {
      warnings.add(`</${tag}> does not match the last opened tag.`);
    }
  }
  for (const tag of open) warnings.add(`<${tag}> is never closed.`);
  return [...warnings];
}
