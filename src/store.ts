import { ftsQuery, buildPassages, CONTEXT_LINES, Source, Hit, Line } from "./ask";
import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import { Note, NoteExpandedPayload, TranscriptChunk, parseShorthand, fmtClock } from "./types";

export type View = "notes" | "summary" | "markdown";

interface InsightItem {
  kind: string;
  text: string;
  owner?: string;
  due?: string;
}

export interface MeetingRow { id: number; started_at: number; summary: string | null; title: string | null; first_note: string | null; ended_at: number | null; last_ts: number | null }

interface State {
  running: boolean;
  sessionId: number | null;
  startedAt: number;
  sessionElapsedSeconds: number;
  notes: Note[];
  transcript: TranscriptChunk[];
  view: View;
  focusChunk: number | null;
  screen: "meetings" | "session";
  loaded: boolean; // current session came from history/stop, so Start continues it
  durationMs: number;
  setScreen: (s: "meetings" | "session") => void;
  newMeeting: () => void;
  summary: string;
  summarizing: boolean;
  summaryStale: boolean; // exclusions changed after the summary was written
  modelMsg: string | null; // status line for the one-time model download, or a load error
  modelsReady: boolean; // Start stays disabled until the backend reports the models loaded
  summarize: (reuse?: boolean) => Promise<void>; // reuse: take segment summaries made while recording (stop-time); the button regenerates
  setView: (v: View) => void;
  tickTimer: () => void;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  addLine: (line: string, explicitTs?: number) => Promise<void>;
  toggleDone: (id: string) => void;
  setKind: (id: string, kind: Note["kind"]) => void;
  applyExpansion: (e: NoteExpandedPayload) => void;
  failExpansion: (id: string) => void;
  pushChunk: (c: TranscriptChunk) => void;
  inspect: (chunkId: number | null) => void;
  toggleExcluded: (chunkId: number) => void;
  pushAutoNote: (item: InsightItem, tsMs: number) => void;
  acceptSuggestion: (id: string) => void;
  dismissSuggestion: (id: string) => void;
  listSessions: (q?: string) => Promise<MeetingRow[]>;
  loadSession: (id: number) => Promise<void>;
  dbError: string | null; // set when a write fails, so the UI can warn instead of silently losing data
  dismissDbError: () => void;
  deleteSession: (id: number) => Promise<void>;
  deleteNote: (id: string) => void;
  editNote: (id: string, text: string) => void;
  renameSession: (id: number, title: string) => Promise<void>;
  sessionStart: (id: number) => Promise<number>; // started_at, ms
  paused: boolean;
  pausedAt: number | null; // while paused the meeting clock stands still
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  backup: () => Promise<string>;
  retranscribe: () => Promise<void>;
  ask: (question: string) => Promise<{ answer: string; sources: Source[] }>;
  openSource: (s: Source) => Promise<void>;
}

/** Crash-safe recording is opt-in: raw audio is written to the app data folder while a meeting runs. */
export const RECORD_KEY = "syntari.recordAudio";
export const MIC_KEY = "syntari.mic";
/** The meeting clock: frozen while paused. */
export const clockNow = (s: { pausedAt: number | null }) => s.pausedAt ?? Date.now();

let db: Promise<Database> | null = null;
let insightInterval: ReturnType<typeof setInterval> | null = null;
// Transcript chunks already sent for insight extraction (an index into the backend's list).
let insightCursor = 0;
let insightRun: Promise<void> = Promise.resolve(); // one extraction at a time, so the cursor never reads a chunk twice
// The transcript as the summarizer sees it: excluded lines dropped, in time order.
const summaryChunks = (transcript: State["transcript"]) => transcript.filter((c) => !c.excluded)
  .sort((a, b) => a.ts - b.ts)
  .map((c) => ({ start: c.start ?? c.ts / 1000, end: c.end ?? c.ts / 1000, speaker: c.speaker, text: c.text }));
export const pollInsights = () => {
  // bound to the meeting it was queued for: by the time it runs, another one may be open while the backend still holds this one's transcript
  const { sessionId, startedAt } = useStore.getState();
  return (insightRun = insightRun.then(async () => {
    if (useStore.getState().sessionId !== sessionId) return;
    const nowMs = clockNow(useStore.getState()) - startedAt;
    try {
      const [items, next] = await invoke<[InsightItem[], number]>("extract_insights", { from: insightCursor });
      if (useStore.getState().sessionId !== sessionId) return; // another meeting was opened while the model ran
      insightCursor = next;
      for (const item of items) useStore.getState().pushAutoNote(item, nowMs);
    } catch (e) {
      console.error("extract_insights failed:", e);
    }
    // while recording, the idle model pre-summarizes finished windows so the stop-time summary only does the tail
    const { running, transcript } = useStore.getState();
    if (running && useStore.getState().sessionId === sessionId && transcript.some((c) => !c.excluded)) {
      await invoke("presummarize_transcript", { chunks: summaryChunks(transcript) }).catch((e) => console.error("presummarize failed:", e));
    }
  }));
};
// Dedup set so repeated extractions don't push duplicate notes.
const seenInsightTexts = new Set<string>();
// Notes whose category the user typed (dec:/act:/risk:); the model must not re-bucket these.
const typedKinds = new Set<string>();
const editedNotes = new Set<string>(); // manual text edits must survive a late model expansion
const getDb = () => {
  if (!db) {
    db = Database.load("sqlite:syntari.db");
  }
  return db;
};
const persist = (fn: (d: Database) => Promise<unknown>) =>
  getDb().then(fn).catch((e) => {
    console.error("db", e);
    db = null; // allow a retry if opening the database was what failed
    useStore.setState({ dbError: String(e) });
  });

export const useStore = create<State>((set, get) => ({
  running: false,
  paused: false,
  pausedAt: null,
  sessionId: null,
  startedAt: 0,
  sessionElapsedSeconds: 0,
  notes: [],
  transcript: [],
  view: "notes",
  focusChunk: null,
  screen: "meetings",
  loaded: false,
  durationMs: 0,
  setScreen: (screen) => set({ screen }),
  newMeeting: () => {
    if (get().running) return;
    set({ screen: "session", sessionId: null, loaded: false, durationMs: 0, sessionElapsedSeconds: 0, notes: [], transcript: [], summary: "", summaryStale: false, view: "notes" });
  },
  summary: "",
  summarizing: false,
  summaryStale: false,
  modelMsg: null,
  modelsReady: false,
  setView: (view) => set({ view }),

  tickTimer: () => {
    const { running, startedAt } = get();
    if (running && startedAt > 0) {
      if (!get().paused) set({ sessionElapsedSeconds: Math.floor((Date.now() - startedAt) / 1000) });
    }
  },

  async start() {
    // A loaded past session is continued in place; otherwise a new one is created.
    const { loaded, sessionId: prevId, durationMs, notes: prevNotes } = get();
    const resume = loaded && prevId !== null;
    let offset = resume ? durationMs : 0;
    let startedAt = Date.now() - offset;
    // Create the DB session first so no note/chunk can be saved with a null sessionId
    // Best-effort: capture must still work when the keychain/SQL plugin is unavailable (sessionId stays null)
    let db: Database | null = null;
    let sessionId: number | null = resume ? prevId : null;
    if (!resume) {
      try {
        db = await getDb();
        sessionId = (await db.execute("INSERT INTO sessions (started_at) VALUES (?)", [startedAt])).lastInsertId ?? null;
      } catch (e) {
        console.error("db", e);
        set({ dbError: String(e) });
      }
    }
    if (localStorage.getItem(RECORD_KEY) === "1" && sessionId === null) throw new Error("Cannot save audio: the database is unavailable. Turn off Save audio to record anyway.");
    try {
      // chunks carry only their start time; reuse it as both bounds for the lookback window
      const prior = resume ? get().transcript.map((c) => ({ start: c.ts / 1000, end: c.ts / 1000, speaker: c.speaker, text: c.text })) : [];
      // the backend may move the start later, to the end of the saved audio
      offset = await invoke<number>("start_syntari_session", { offsetMs: offset, prior, recordSession: localStorage.getItem(RECORD_KEY) === "1" ? sessionId : null, mic: localStorage.getItem(MIC_KEY) ?? "" });
      startedAt = Date.now() - offset;
    } catch (e) {
      if (db && !resume && sessionId !== null) await db.execute("DELETE FROM sessions WHERE id=?", [sessionId]).catch(() => {});
      throw e;
    }
    if (resume && get().summary) { // new talk makes the old summary stale
      set({ summaryStale: true });
      persist((d) => d.execute("UPDATE sessions SET summary_stale=1 WHERE id=?", [sessionId]));
    }
    insightCursor = resume ? get().transcript.length : 0; // a resumed session seeds the backend with the earlier transcript
    seenInsightTexts.clear();
    if (resume) prevNotes.forEach((n) => seenInsightTexts.add(`${n.kind}:${(n.expanded ?? n.raw).toLowerCase().trim()}`));
    set({
      running: true,
      startedAt,
      sessionElapsedSeconds: Math.floor(offset / 1000),
      sessionId,
      loaded: sessionId !== null,
      ...(resume ? {} : { notes: [], transcript: [], summary: "" }),
    });
    // Poll for insights every 30s
    insightInterval = setInterval(() => { if (get().running) pollInsights(); }, 30_000);
  },

  async pause() {
    if (!get().running || get().paused) return;
    await invoke("set_paused", { paused: true });
    set({ paused: true, pausedAt: Date.now() });
  },

  async resume() {
    const { paused, pausedAt, startedAt } = get();
    if (!paused || pausedAt === null) return;
    await invoke("set_paused", { paused: false });
    set({ paused: false, pausedAt: null, startedAt: startedAt + (Date.now() - pausedAt) }); // the pause does not count towards the meeting's time
  },

  async stop() {
    if (insightInterval) { clearInterval(insightInterval); insightInterval = null; }
    await invoke("stop_syntari_session");
    const { sessionId, startedAt } = get();
    set({ running: false, durationMs: clockNow(get()) - startedAt, paused: false, pausedAt: null });
    if (sessionId) persist((d) => d.execute("UPDATE sessions SET ended_at=? WHERE id=?", [Date.now(), sessionId]));
    if (get().transcript.some((c) => !c.excluded)) get().summarize(true).catch(() => {}); // auto-summary reuses the rolling cache; the button regenerates
    pollInsights(); // the tail since the last poll, where the action items usually are
  },

  async summarize(reuse = false) {
    const { transcript, sessionId } = get();
    if (!transcript.some((c) => !c.excluded)) throw new Error("No transcript to summarize");
    set({ summarizing: true });
    try {
      const chunks = summaryChunks(transcript);
      const summary = await invoke<string>("summarize_transcript", { chunks, reuse });
      // the user may have opened another meeting during a slow summary: save it, but don't show it there
      // if recording resumed meanwhile, this summary misses the new talk: keep it stale
      const stale = get().running && get().sessionId === sessionId ? 1 : 0;
      if (get().sessionId === sessionId) set({ summary, summaryStale: !!stale, view: "summary" });
      if (sessionId) persist((d) => d.execute("UPDATE sessions SET summary=?, summary_stale=? WHERE id=?", [summary, stale, sessionId]));
    } finally {
      set({ summarizing: false });
    }
  },

  async addLine(line, explicitTs) {
    const { running, startedAt, sessionId, transcript, sessionElapsedSeconds } = get();
    if (!line.trim()) return;

    let ts = explicitTs;
    if (ts === undefined) {
      if (running && startedAt > 0) {
        // the clock, not the last chunk: after a silence the last chunk can be minutes old
        ts = Math.max(0, clockNow(get()) - startedAt);
      } else if (transcript.length > 0) {
        // chunk ids are random, so never trust array order for "latest"
        ts = Math.max(...transcript.map((c) => (c.end !== undefined ? c.end * 1000 : c.ts)));
      } else if (sessionElapsedSeconds > 0) {
        ts = sessionElapsedSeconds * 1000;
      } else {
        ts = 0;
      }
    }

    const p = parseShorthand(line);
    const note: Note = {
      id: crypto.randomUUID(),
      kind: p.kind,
      raw: p.text,
      ts,
      status: "pending",
      owner: p.owner,
      due: p.due,
    };

    if (/^(dec|act|risk):/i.test(line.trim())) typedKinds.add(note.id);
    set((s) => ({ notes: [...s.notes, note] }));

    persist((d) =>
      d.execute(
        "INSERT INTO notes (id, session_id, kind, raw, ts_ms, owner, due) VALUES (?,?,?,?,?,?,?)",
        [note.id, sessionId, note.kind, note.raw, ts, note.owner ?? null, note.due ?? null],
      ),
    );

    invoke<Omit<NoteExpandedPayload, "id">>("expand_note", {
      text: note.raw,
      tsMs: ts,
      // reviewing a stored meeting: Rust holds no transcript, so send it (ignored while recording)
      context: running ? null : transcript.map((c) => ({ start: c.ts / 1000, end: c.ts / 1000, speaker: c.speaker, text: c.text })),
    })
      .then((res) => {
        if (res) get().applyExpansion({ ...res, id: note.id });
      })
      .catch((err) => {
        console.error("expand_note failed:", err);
        get().failExpansion(note.id);
      });
  },

  setKind(id, kind) {
    typedKinds.add(id); // a manual choice beats a late model answer
    set((s) => ({ notes: s.notes.map((n) => (n.id === id ? { ...n, kind } : n)) }));
    persist((d) => d.execute("UPDATE notes SET kind=? WHERE id=?", [kind, id]));
  },

  toggleDone(id) {
    set((s) => ({ notes: s.notes.map((n) => (n.id === id ? { ...n, done: !n.done } : n)) }));
    const n = get().notes.find((x) => x.id === id);
    if (n) persist((d) => d.execute("UPDATE notes SET done=? WHERE id=?", [n.done ? 1 : 0, id]));
  },

  applyExpansion(e) {
    if (!get().notes.some((n) => n.id === e.id)) return; // note was deleted while the model ran
    set((s) => ({
      notes: s.notes.map((n) =>
        n.id === e.id
          ? {
              ...n,
              kind: e.category && !typedKinds.has(n.id) ? e.category : n.kind,
              owner: n.owner ?? e.owner ?? undefined,
              due: n.due ?? e.due ?? undefined,
              status: "completed",
              expanded: editedNotes.has(n.id) ? n.expanded : e.enhanced_text || n.raw,
              citation: e.citation_quote
                ? {
                    quote: e.citation_quote,
                    start: e.citation_start,
                    end: e.citation_end,
                  }
                : undefined,
            }
          : n,
      ),
    }));

    persist((d) =>
      d.execute(
        "UPDATE notes SET expanded=COALESCE(?, expanded), citation_quote=?, citation_start=?, kind=COALESCE(?, kind), owner=COALESCE(owner, ?), due=COALESCE(due, ?) WHERE id=?",
        [editedNotes.has(e.id) ? null : e.enhanced_text, e.citation_quote ?? null, e.citation_start ?? null, typedKinds.has(e.id) ? null : e.category ?? null, e.owner ?? null, e.due ?? null, e.id],
      ),
    );
  },

  failExpansion(id) {
    set((s) => ({
      notes: s.notes.map((n) =>
        n.id === id ? { ...n, status: "failed", expanded: editedNotes.has(id) ? n.expanded : n.raw } : n,
      ),
    }));
  },

  pushChunk(c) {
    set((s) => ({ transcript: [...s.transcript, c] }));
    const { sessionId } = get();
    persist((d) =>
      d.execute(
        "INSERT INTO transcript (session_id, chunk_id, speaker, text, ts_ms) VALUES (?,?,?,?,?)",
        [sessionId, c.id, c.speaker, c.text, c.ts],
      ),
    );
  },

  pushAutoNote(item, tsMs) {
    const key = `${item.kind}:${item.text.toLowerCase().trim()}`;
    if (seenInsightTexts.has(key)) return;
    seenInsightTexts.add(key);
    const note: Note = {
      id: crypto.randomUUID(),
      kind: item.kind as Note["kind"],
      raw: item.text,
      ts: tsMs,
      status: "suggested",
      auto: true,
      owner: item.owner,
      due: item.due,
    };
    set((s) => ({ notes: [...s.notes, note] }));
  },

  acceptSuggestion(id) {
    const note = get().notes.find((n) => n.id === id);
    if (!note) return;
    set((s) => ({ notes: s.notes.map((n) => n.id === id ? { ...n, status: "completed", expanded: n.raw } : n) }));
    const { sessionId } = get();
    persist((d) =>
      d.execute(
        "INSERT INTO notes (id, session_id, kind, raw, ts_ms, owner, due, expanded, auto) VALUES (?,?,?,?,?,?,?,?,1)",
        [note.id, sessionId, note.kind, note.raw, note.ts, note.owner ?? null, note.due ?? null, note.raw],
      ),
    );
  },

  dismissSuggestion(id) {
    set((s) => ({ notes: s.notes.filter((n) => n.id !== id) }));
  },

  async listSessions(q = "") {
    const like = `%${q.trim()}%`;
    return (await getDb()).select(
      `SELECT id, started_at, summary, title, ended_at,
         CASE WHEN ended_at IS NULL THEN (SELECT MAX(ts_ms) FROM transcript t WHERE t.session_id = s.id) END AS last_ts,
         (SELECT COALESCE(expanded, raw) FROM notes n WHERE n.session_id = s.id ORDER BY ts_ms LIMIT 1) AS first_note
       FROM sessions s WHERE ?1 = '%%' OR summary LIKE ?1 OR title LIKE ?1
         OR EXISTS (SELECT 1 FROM notes n WHERE n.session_id = s.id AND (n.raw LIKE ?1 OR n.expanded LIKE ?1))
         OR EXISTS (SELECT 1 FROM transcript t WHERE t.session_id = s.id AND t.text LIKE ?1)
       ORDER BY started_at DESC LIMIT 200`,
      [like],
    );
  },

  async loadSession(id) {
    if (get().running) return;
    const d = await getDb();
    const rows = await d.select<any[]>("SELECT * FROM notes WHERE session_id=? ORDER BY ts_ms", [id]);
    const chunks = await d.select<any[]>("SELECT * FROM transcript WHERE session_id=? ORDER BY ts_ms, rowid", [id]);
    const sum = await d.select<{ summary: string | null; summary_stale: number }[]>("SELECT summary, summary_stale FROM sessions WHERE id=?", [id]);
    const durationMs = Math.max(0, ...chunks.map((r) => r.ts_ms), ...rows.map((r) => r.ts_ms));
    set({
      screen: "session",
      loaded: true,
      durationMs,
      sessionElapsedSeconds: Math.floor(durationMs / 1000),
      sessionId: id,
      summary: sum[0]?.summary ?? "",
      summaryStale: !!sum[0]?.summary_stale,
      notes: rows.map((r) => ({
        id: r.id, kind: r.kind, raw: r.raw, ts: r.ts_ms, status: "completed", expanded: r.expanded ?? undefined,
        owner: r.owner ?? undefined, due: r.due ?? undefined, done: !!r.done, auto: !!r.auto,
        citation: r.citation_quote ? { quote: r.citation_quote, start: r.citation_start ?? undefined } : undefined,
      })),
      transcript: chunks.map((r) => ({ id: r.chunk_id, speaker: r.speaker, text: r.text, ts: r.ts_ms, excluded: !!r.excluded })),
    });
  },

  dbError: null,
  dismissDbError: () => set({ dbError: null }),

  async deleteSession(id) {
    const d = await getDb();
    await invoke("delete_recording", { sessionId: id }); // a recording that cannot be removed keeps its meeting, so no audio is orphaned
    await d.execute("DELETE FROM sessions WHERE id=?", [id]); // notes and transcript go with it via ON DELETE CASCADE, atomically
    if (get().sessionId === id) set({ sessionId: null, loaded: false, durationMs: 0, sessionElapsedSeconds: 0, notes: [], transcript: [], summary: "" });
  },

  editNote(id, text) {
    typedKinds.add(id);
    editedNotes.add(id);
    set((s) => ({ notes: s.notes.map((n) => (n.id === id ? { ...n, expanded: text } : n)) }));
    persist((d) => d.execute("UPDATE notes SET expanded=? WHERE id=?", [text, id]));
  },

  async sessionStart(id) {
    return (await (await getDb()).select<{ started_at: number }[]>("SELECT started_at FROM sessions WHERE id=?", [id]))[0]?.started_at ?? 0;
  },

  async renameSession(id, title) {
    await (await getDb()).execute("UPDATE sessions SET title=? WHERE id=?", [title.trim() || null, id]);
  },

  deleteNote(id) {
    set((s) => ({ notes: s.notes.filter((n) => n.id !== id) }));
    persist((d) => d.execute("DELETE FROM notes WHERE id=?", [id]));
  },

  async retranscribe() {
    const { sessionId, running, summary } = get();
    if (sessionId === null || running) return;
    const chunks = await invoke<{ start: number; end: number; speaker: "You" | "Remote"; text: string }[]>("retranscribe", { sessionId });
    if (get().sessionId !== sessionId) return; // another meeting was opened while it ran
    if (get().running) throw new Error("A session started while re-transcribing; the existing transcript was kept");
    if (!chunks.length) throw new Error("No speech found in the saved audio; the existing transcript was kept");
    // New rows go below every existing id (live ids are positive, an earlier re-transcription used negatives), so they never
    // collide; one delete then removes everything older, and a failed insert removes only the new rows.
    const d = await getDb();
    const [{ lowest }] = await d.select<{ lowest: number }[]>("SELECT COALESCE(MIN(chunk_id), 0) AS lowest FROM transcript WHERE session_id=?", [sessionId]);
    const floor = Math.min(0, lowest);
    // lines the user excluded from the summary stay excluded when a new line covers the same moment
    const hidden = get().transcript.filter((c) => c.excluded);
    const transcript = chunks.map((c, i) => ({
      id: floor - (i + 1), speaker: c.speaker, text: c.text, ts: Math.round(c.start * 1000), start: c.start, end: c.end,
      excluded: hidden.some((h) => h.speaker === c.speaker && h.ts >= c.start * 1000 && h.ts <= c.end * 1000),
    }));
    try {
      for (const c of transcript) await d.execute("INSERT INTO transcript (session_id, chunk_id, speaker, text, ts_ms, excluded) VALUES (?,?,?,?,?,?)", [sessionId, c.id, c.speaker, c.text, c.ts, c.excluded ? 1 : 0]);
      await d.execute("DELETE FROM transcript WHERE session_id=? AND chunk_id>=?", [sessionId, floor]);
    } catch (e) {
      await d.execute("DELETE FROM transcript WHERE session_id=? AND chunk_id<?", [sessionId, floor]).catch(() => {});
      throw e;
    }
    if (summary) await d.execute("UPDATE sessions SET summary_stale=1 WHERE id=?", [sessionId]).catch(() => {});
    if (get().sessionId === sessionId) set({ transcript, summaryStale: !!summary });
  },

  async ask(question) {
    const match = ftsQuery(question);
    if (!match) return { answer: "Ask about something specific, like a person, a decision or a date.", sources: [] };
    const d = await getDb();
    const hitsSql = `SELECT s.id AS sid, x.chunk_id AS cid, s.title, s.started_at FROM fts_transcript f JOIN transcript x ON x.rowid = f.rowid JOIN sessions s ON s.id = x.session_id WHERE fts_transcript MATCH ?1 ORDER BY f.rank LIMIT 10`;
    // the hit's line and CONTEXT_LINES on each side, by position in the meeting (ids can be negative after a re-transcription)
    const windowSql = `WITH o AS (SELECT chunk_id AS cid, ts_ms AS ts, speaker, text, ROW_NUMBER() OVER (ORDER BY ts_ms, chunk_id) AS rn FROM transcript WHERE session_id = ?1) SELECT cid, ts, speaker, text, rn FROM o WHERE rn BETWEEN (SELECT rn FROM o WHERE cid = ?2) - ${CONTEXT_LINES} AND (SELECT rn FROM o WHERE cid = ?2) + ${CONTEXT_LINES} ORDER BY rn`;
    const noteSql = `SELECT s.id AS sid, s.title, s.started_at, x.ts_ms AS ts, COALESCE(x.expanded, x.raw) AS text FROM fts_notes f JOIN notes x ON x.rowid = f.rowid JOIN sessions s ON s.id = x.session_id WHERE fts_notes MATCH ?1 ORDER BY f.rank LIMIT 5`;
    const summarySql = `SELECT s.id AS sid, s.title, s.started_at, s.summary AS text FROM fts_summary f JOIN sessions s ON s.rowid = f.rowid WHERE fts_summary MATCH ?1 ORDER BY f.rank LIMIT 2`;
    const hits: Hit[] = [];
    for (const h of await d.select<any[]>(hitsSql, [match])) {
      const lines = await d.select<Line[]>(windowSql, [h.sid, h.cid]);
      hits.push({ sid: h.sid, cid: h.cid, title: h.title ?? "", startedAt: h.started_at, lines });
    }
    const label = (title: string, startedAt: number) => title || new Date(startedAt).toLocaleDateString();
    const sources: Source[] = [];
    const prompt: [number, string][] = [];
    const add = (s: Omit<Source, "n">, passage: string) => {
      const n = sources.length + 1;
      sources.push({ n, ...s });
      prompt.push([n, passage]);
    };
    for (const p of buildPassages(hits)) {
      add({ sessionId: p.sid, chunkId: p.cid, title: p.title, startedAt: p.startedAt, ts: p.ts, speaker: p.speaker, text: p.hitText }, `(${label(p.title, p.startedAt)} at ${fmtClock(p.startTs)})\n${p.context}`);
    }
    for (const r of await d.select<any[]>(noteSql, [match])) {
      const text = String(r.text).slice(0, 500);
      add({ sessionId: r.sid, title: r.title ?? "", startedAt: r.started_at, ts: r.ts, text }, `(${label(r.title ?? "", r.started_at)} at ${fmtClock(r.ts)}) ${text}`);
    }
    for (const r of await d.select<any[]>(summarySql, [match])) {
      const text = String(r.text).slice(0, 500);
      add({ sessionId: r.sid, title: r.title ?? "", startedAt: r.started_at, ts: 0, summary: true, text }, `(${label(r.title ?? "", r.started_at)} summary) ${text}`);
    }
    if (!sources.length) return { answer: "I found nothing about that in your meetings.", sources };
    const answer = await invoke<string>("ask_meetings", { question, passages: prompt });
    return { answer, sources };
  },

  async openSource(s) {
    await get().loadSession(s.sessionId);
    if (s.summary) return set({ view: "summary" });
    if (s.chunkId !== undefined) return set({ focusChunk: s.chunkId });
    // a note or summary: focus the transcript line nearest its moment
    const near = get().transcript.reduce<TranscriptChunk | undefined>((b, c) => (!b || Math.abs(c.ts - s.ts) < Math.abs(b.ts - s.ts) ? c : b), undefined);
    set({ focusChunk: near?.id ?? null });
  },

  async backup() {
    const path = await invoke<string>("backup_path");
    await (await getDb()).execute("VACUUM INTO ?", [path]);
    await invoke("reveal_path", { path });
    return path;
  },

  inspect: (focusChunk) => set({ focusChunk }),
  toggleExcluded(chunkId) {
    const c = get().transcript.find((x) => x.id === chunkId);
    if (!c) return;
    const excluded = !c.excluded;
    set((s) => ({ summaryStale: !!s.summary, transcript: s.transcript.map((x) => (x.id === chunkId ? { ...x, excluded } : x)) }));
    const { sessionId, summary } = get();
    persist((d) => d.execute("UPDATE transcript SET excluded=? WHERE session_id=? AND chunk_id=?", [excluded ? 1 : 0, sessionId, chunkId]));
    if (summary) persist((d) => d.execute("UPDATE sessions SET summary_stale=1 WHERE id=?", [sessionId]));
  },
}));
