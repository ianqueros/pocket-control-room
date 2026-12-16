import type { CheckGroup, CheckStatus } from "./api";

type Preference = { status: CheckStatus; open: boolean };
export type GroupPreferences = Record<string, Preference>;

export function isGroupOpen(group: CheckGroup, preferences: GroupPreferences) {
  const preference = preferences[group.name];
  return preference?.status === group.status ? preference.open : group.status !== "ok";
}

export function discardChangedPreferences(groups: CheckGroup[], preferences: GroupPreferences) {
  let next = preferences;
  for (const { name, status } of groups) {
    if (Object.hasOwn(preferences, name) && preferences[name]?.status !== status) {
      if (next === preferences) next = { ...preferences };
      delete next[name];
    }
  }
  return next;
}
