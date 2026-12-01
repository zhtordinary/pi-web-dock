import { join } from "node:path";

const configRoot = process.env.HOME ?? ".";

export const FAVORITES_FILE = process.env.PI_WEB_FAVORITES_FILE
  ?? join(configRoot, ".config", "pi-web-reader", "favorites.json");
export const SESSION_CATEGORIES_FILE = process.env.PI_WEB_SESSION_CATEGORIES_FILE
  ?? join(configRoot, ".config", "pi-web-reader", "session-categories.json");
export const SESSION_STORAGE_FILES = [FAVORITES_FILE, SESSION_CATEGORIES_FILE] as const;
