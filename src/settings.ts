import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export const TERMS_KEY = "syntari.terms"; // word list: names and jargon the notes should spell right
export const FOLDER_KEY = "syntari.saveFolder"; // each meeting is also written here as Markdown
export const HIDE_KEY = "syntari.hideFromShare"; // keep the window out of screen sharing and screenshots

/** Pushes the saved settings to the backend and the window. Called at startup and after Settings saves. */
export const applySettings = () => {
  invoke("set_terms", { terms: localStorage.getItem(TERMS_KEY) ?? "" }).catch(() => {});
  getCurrentWindow().setContentProtected(localStorage.getItem(HIDE_KEY) === "1").catch(() => {});
};

/** File name for a meeting in the save folder. The date keeps a reused id (a restored database) from replacing an older meeting's file. */
export const fileName = (sessionId: number, startedAt: number) => `${new Date(startedAt).toLocaleDateString("sv")}-syntari-${sessionId}.md`;

/** Meeting file for a folder: front matter first, so Obsidian and agents can read it. */
export const withFrontmatter = (sessionId: number, body: string) => `---\nsource: syntari\nsyntari_id: ${sessionId}\n---\n\n${body}\n`;
