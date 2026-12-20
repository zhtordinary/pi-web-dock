import { readFavoriteState, replaceFavoriteState, type FavoriteState } from "./favorite-state.ts";
import { readSessionCategoryState, replaceSessionCategoryState, type SessionCategoryState, type SessionStorageCategory } from "./session-category-state.ts";
import { HIDDEN_FILE, readHiddenState, replaceHiddenState, visibleSessionStorageState } from "./hidden-state.ts";
import { SESSION_STORAGE_FILES } from "./session-storage-files.ts";
import { withStateFilesTransaction } from "./state-file-transaction.ts";
import { emitActivityEvent } from "./activity-events.ts";

const CATEGORIES = ["to_discuss", "to_revise", "to_verify", "completed"] as const;

type StorageState = { favorites: FavoriteState; categories: SessionCategoryState };
type Change = { apply: () => void; rollback: () => void };

function readStorage(): StorageState {
  return { favorites: readFavoriteState(), categories: readSessionCategoryState() };
}

function storageChanges(previous: StorageState, next: StorageState): Change[] {
  const changes: Change[] = [];
  if (next.favorites !== previous.favorites) {
    changes.push({ apply: () => replaceFavoriteState(next.favorites), rollback: () => replaceFavoriteState(previous.favorites) });
  }
  if (next.categories !== previous.categories) {
    changes.push({ apply: () => replaceSessionCategoryState(next.categories), rollback: () => replaceSessionCategoryState(previous.categories) });
  }
  return changes;
}

function commitStorage(changes: Change[], ids: Iterable<string>): void {
  const attempted: Change[] = [];
  try {
    for (const change of changes) {
      // An atomic replacement can fail after its rename (for example a directory sync).
      attempted.push(change);
      change.apply();
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const change of attempted.reverse()) {
      try { change.rollback(); } catch (rollbackError) { failures.push(rollbackError); }
    }
    if (failures.length) throw new AggregateError([error, ...failures], "Session storage rollback failed", { cause: error });
    throw error;
  }
  if (changes.length) for (const sessionId of ids) emitActivityEvent({ kind: "session", sessionId });
}

export function setSessionStorage(
  id: string,
  scope: "favorites" | SessionStorageCategory,
  target: { deviceId: string; projectKey: string },
): StorageState | null {
  return withStateFilesTransaction([...SESSION_STORAGE_FILES, HIDDEN_FILE], () => {
    const hidden = readHiddenState();
    if (hidden.devices.includes(target.deviceId)) return null;
    const previous = readStorage();
    const wantedFavorite = scope === "favorites";
    const next = { ...previous };
    if (previous.favorites.sessions.includes(id) !== wantedFavorite) {
      next.favorites = { sessions: wantedFavorite ? [...previous.favorites.sessions, id] : previous.favorites.sessions.filter(value => value !== id) };
    }
    for (const category of CATEGORIES) {
      const before = previous.categories[category];
      if (before.includes(id) === (scope === category)) continue;
      next.categories = { ...next.categories, [category]: scope === category ? [...before, id] : before.filter(value => value !== id) };
    }
    const changes = storageChanges(previous, next);
    const visible = visibleSessionStorageState(hidden, id, target.projectKey);
    if (visible !== hidden) changes.push({ apply: () => replaceHiddenState(visible), rollback: () => replaceHiddenState(hidden) });
    commitStorage(changes, [id]);
    return next;
  });
}

export function clearSessionStorage(sessionIds: readonly string[]): void {
  const ids = new Set(sessionIds.map((id) => id.trim()).filter(Boolean));
  if (ids.size === 0) return;
  withStateFilesTransaction(SESSION_STORAGE_FILES, () => {
    const previous = readStorage();
    const next = { ...previous };
    const sessions = previous.favorites.sessions.filter(id => !ids.has(id));
    if (sessions.length !== previous.favorites.sessions.length) next.favorites = { sessions };
    for (const category of CATEGORIES) {
      const before = previous.categories[category];
      const after = before.filter(id => !ids.has(id));
      if (after.length !== before.length) next.categories = { ...next.categories, [category]: after };
    }
    commitStorage(storageChanges(previous, next), ids);
  });
}
