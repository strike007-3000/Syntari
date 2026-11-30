import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "./store";
import { toMarkdown } from "./components/NotesDashboard";
import { notify } from "./components/ui";
import { FOLDER_KEY, fileName, withFrontmatter } from "./settings";

/** With a save folder set, writes the open meeting there as Markdown once recording has stopped and after every later edit. */
export function useAutoSave() {
  const { running, sessionId, notes, summary, summaryStale, transcript } = useStore();
  const seen = useRef<number | null>(null);
  useEffect(() => {
    const opened = seen.current !== sessionId; // merely opening a meeting must not rewrite its file
    seen.current = sessionId;
    const folder = localStorage.getItem(FOLDER_KEY);
    if (!folder || sessionId === null || running || opened) return;
    const t = setTimeout(() => {
      useStore.getState().sessionStart(sessionId)
        .then((at) => invoke("save_markdown", { folder, name: fileName(sessionId, at), content: withFrontmatter(sessionId, toMarkdown(notes, summary, summaryStale, transcript)) }))
        .catch((e) => notify(`Auto-save failed: ${e}`));
    }, 1500); // one write after a burst of edits
    return () => clearTimeout(t);
  }, [running, sessionId, notes, summary, summaryStale, transcript]);
}
