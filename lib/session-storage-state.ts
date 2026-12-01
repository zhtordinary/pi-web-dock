import { readFavoriteState, replaceFavoriteState, type FavoriteState } from "./favorite-state.ts";
import { readSessionCategoryState, replaceSessionCategoryState, type SessionCategoryState } from "./session-category-state.ts";
import { SESSION_STORAGE_FILES } from "./session-storage-files.ts";
import { withStateFilesTransaction } from "./state-file-transaction.ts";
import { emitActivityEvent } from "./activity-events.ts";

export function clearSessionStorage(sessionIds: readonly string[]): void {
  const ids = new Set(sessionIds.map((id) => id.trim()).filter(Boolean));
  if (ids.size === 0) return;
  withStateFilesTransaction(SESSION_STORAGE_FILES, () => {
    const favorites = readFavoriteState();
    const categories = readSessionCategoryState();
    const nextFavorites: FavoriteState = {
      sessions: favorites.sessions.filter((id) => !ids.has(id)),
    };
    const nextCategories: SessionCategoryState = {
      to_discuss: categories.to_discuss.filter((id) => !ids.has(id)),
      to_revise: categories.to_revise.filter((id) => !ids.has(id)),
      completed: categories.completed.filter((id) => !ids.has(id)),
    };
    const favoritesChanged = nextFavorites.sessions.length !== favorites.sessions.length;
    const categoriesChanged = nextCategories.to_discuss.length !== categories.to_discuss.length
      || nextCategories.to_revise.length !== categories.to_revise.length
      || nextCategories.completed.length !== categories.completed.length;
    try {
      if (favoritesChanged) replaceFavoriteState(nextFavorites);
      if (categoriesChanged) replaceSessionCategoryState(nextCategories);
    } catch (error) {
      // The files cannot be committed as one filesystem rename. Restore the
      // first write while both domain locks are still held before reporting the
      // failure, so a 500 does not intentionally leave half-cleared state.
      try {
        if (favoritesChanged) replaceFavoriteState(favorites);
        if (categoriesChanged) replaceSessionCategoryState(categories);
      } catch (rollbackError) {
        throw new Error(`Session storage rollback failed: ${String(rollbackError)}`, { cause: error });
      }
      throw error;
    }
    if (favoritesChanged || categoriesChanged) {
      for (const sessionId of ids) emitActivityEvent({ kind: "session", sessionId });
    }
  });
}
