import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FOLDER_KEY, HIDE_KEY, TERMS_KEY, applySettings } from "../settings";
import { btn, notify } from "./ui";

const field = "w-full rounded border border-ink-700 bg-ink-900 px-2 py-1.5 text-sm text-slate-200 outline-none focus:border-accent/60";

export default function SettingsDialog({ onClose }: { onClose: () => void }) {
  const [terms, setTerms] = useState(() => localStorage.getItem(TERMS_KEY) ?? "");
  const [folder, setFolder] = useState(() => localStorage.getItem(FOLDER_KEY) ?? "");
  const [hide, setHide] = useState(() => localStorage.getItem(HIDE_KEY) === "1");
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);

  const save = async () => {
    const dir = folder.trim();
    try {
      if (dir) await invoke("check_folder", { folder: dir }); // a bad path is caught now, not on the first silent failed save
    } catch (e) {
      return notify(e);
    }
    localStorage.setItem(TERMS_KEY, terms);
    localStorage.setItem(FOLDER_KEY, dir);
    localStorage.setItem(HIDE_KEY, hide ? "1" : "0");
    applySettings();
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div role="dialog" aria-modal="true" aria-label="Settings" className="w-full max-w-lg space-y-4 rounded-xl border border-ink-700 bg-ink-800 p-5 shadow-2xl">
        <h2 className="text-base font-semibold text-slate-100">Settings</h2>
        <label className="block space-y-1 text-sm text-slate-300">
          Word list
          <textarea value={terms} onChange={(e) => setTerms(e.target.value)} rows={4} placeholder="Names and jargon, separated by commas or new lines" className={field} />
          <span className="block text-xs text-slate-400">Helps the notes and summaries spell these correctly. It does not change how speech is recognized.</span>
        </label>
        <label className="block space-y-1 text-sm text-slate-300">
          Also save each meeting as Markdown in this folder
          <input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="Full path, e.g. /Users/you/Notes/Meetings (empty: off)" className={field} />
          <span className="block text-xs text-slate-400">One file per meeting, updated after you stop and after later edits made while the meeting is open. Plain text, so choose a folder you trust: it may be synced or backed up elsewhere.</span>
        </label>
        <label className="flex items-start gap-2 text-sm text-slate-300">
          <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} className="mt-1" />
          <span>Hide this window from screen sharing and screenshots<span className="block text-xs text-slate-400">Turn off while demoing the app.</span></span>
        </label>
        <div className="flex justify-end gap-2">
          <button onClick={onClose} className={btn.secondary}>Cancel</button>
          <button onClick={save} className={btn.primary}>Save</button>
        </div>
      </div>
    </div>
  );
}
