/** Identity of the favorites category the server creates for every install. */
export const DEFAULT_SLASH_FAVORITE_CATEGORY_ID = "default";
/** Name the server stores for that category until the user renames it. */
export const DEFAULT_SLASH_FAVORITE_CATEGORY_NAME = "常用";

/**
 * Show the untouched default favorites category in the current UI language;
 * every other category keeps the name the user gave it.
 */
export function slashFavoriteCategoryLabel(category: { id: string; name: string }, defaultLabel: string): string {
  return category.id === DEFAULT_SLASH_FAVORITE_CATEGORY_ID && category.name === DEFAULT_SLASH_FAVORITE_CATEGORY_NAME
    ? defaultLabel
    : category.name;
}

/**
 * Display-only restoration for the exact envelope emitted by pi's
 * `_expandSkillCommand`. The expanded text remains the stored session input.
 */
const SKILL_RESOURCE_INDEX_RE = "(?:Bundled resources \\(load only when needed\\):\\n<skill_resources>\\n(?:  <file>[^\\n]*<\\/file>\\n)*<\\/skill_resources>\\n\\n)?";
const SKILL_EXPANSION_RE = new RegExp(`^<skill name="([^"\\n]+)" location="([^"\\n]+)">\\nReferences are relative to [^\\n]+\\.\\n\\n${SKILL_RESOURCE_INDEX_RE}([\\s\\S]*)\\n<\\/skill>(?:\\n\\n([\\s\\S]+))?$`);
const MULTI_SKILL_EXPANSION_RE = /^<skills names="([^"\n]+)">\n([\s\S]*)\n<\/skills>(?:\n\n([\s\S]+))?$/;

export interface SkillExpansionDisplay {
  names: string[];
  args: string;
  commandText: string;
}

/**
 * Parse the display form of a native or Reader-composed Skill expansion.
 *
 * A single native expansion keeps the SDK envelope. Reader's multi-Skill
 * envelope carries the selected names explicitly so a `/skill:` string inside
 * the user's arguments is never mistaken for another active Skill.
 */
export function parseSkillExpansionDisplay(text: string): SkillExpansionDisplay | null {
  const multi = text.match(MULTI_SKILL_EXPANSION_RE);
  if (multi) {
    const names = multi[1].split(",").filter(Boolean);
    if (names.length === 0) return null;
    const args = multi[3] ?? "";
    return {
      names,
      args,
      commandText: names.map((name) => `/skill:${name}`).join(" ") + (args ? ` ${args}` : ""),
    };
  }

  const single = text.match(SKILL_EXPANSION_RE);
  if (!single) return null;
  const name = single[1];
  const args = single[4] ?? "";
  return {
    names: [name],
    args,
    commandText: args ? `/skill:${name} ${args}` : `/skill:${name}`,
  };
}

/** Restore a complete Skill expansion to its compact command form. */
export function skillExpansionToCommand(text: string): string | null {
  return parseSkillExpansionDisplay(text)?.commandText ?? null;
}
