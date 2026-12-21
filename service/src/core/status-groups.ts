/**
 * Neutral lead status groups (plan N2).
 *
 * Every CRM names its lead statuses its own way. The rules (Needs action, old leads, Today, the sales report, daily research)
 * ask only "is this lead untouched / unreachable / in follow-up / dead / lost?", so they read the group, never the CRM's word.
 * Which word goes in which group is the CRM's mapping file (Zoho: config/zoho-mapping.yaml `leadStatusGroups`); the defaults
 * below are Zoho's words as this org uses them (counted 21 Dec 2026).
 *
 * Matching is exact (case and spaces as the CRM sends them). A word in no group is "other"; a blank status is null.
 * Filters that run in the database or in the CRM still need the CRM's words: use rawStatusesFor(group) there.
 */
export const STATUS_GROUPS = ["untouched", "unreachable", "followup", "progressing", "dead", "lost", "junk", "other"] as const;
export type StatusGroup = (typeof STATUS_GROUPS)[number];

/** group -> the CRM's words. */
export type StatusGroupMap = Partial<Record<Exclude<StatusGroup, "other">, string[]>>;

export const DEFAULT_STATUS_GROUPS: Required<StatusGroupMap> = {
  untouched: ["Untouched Lead"],
  unreachable: ["Not Reachable"],
  followup: ["Follow-up"],
  progressing: ["Semi-Qualified Lead", "Qualified", "Contacted", "Updated Prospectives"],
  dead: ["Dead Lead"],
  lost: ["Lead Lost"],
  junk: ["Looking For Job", "Junk Lead"],
};

let byWord = new Map<string, StatusGroup>();
let byGroup: Required<StatusGroupMap> = DEFAULT_STATUS_GROUPS;

/** Sets the word -> group map (once, when the app starts). A word listed in two groups is refused. */
export function setStatusGroups(map: StatusGroupMap | undefined): void {
  const merged: Required<StatusGroupMap> = { ...DEFAULT_STATUS_GROUPS, ...(map ?? {}) };
  const next = new Map<string, StatusGroup>();
  for (const [g, words] of Object.entries(merged) as Array<[StatusGroup, string[]]>) {
    for (const w of words) {
      const prev = next.get(w);
      if (prev && prev !== g) throw new Error(`lead status "${w}" is in two groups (${prev}, ${g})`);
      next.set(w, g);
    }
  }
  byWord = next;
  byGroup = merged;
}
setStatusGroups(undefined);

/** The group of a CRM status word; null when the lead has no status. */
export function statusGroup(raw: string | null | undefined): StatusGroup | null {
  if (!raw) return null;
  return byWord.get(raw) ?? "other";
}

/** The CRM's words for a group (for filters that run in the database or the CRM). Empty for "other". */
export function rawStatusesFor(group: StatusGroup): string[] {
  return group === "other" ? [] : [...byGroup[group]];
}

/** The first (main) CRM word of a group, for a filter that takes one word. */
export function rawStatusOf(group: Exclude<StatusGroup, "other">): string {
  return byGroup[group][0]!;
}
