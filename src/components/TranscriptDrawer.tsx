import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ChevronLeft, ArrowDown, Play, Square } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { useStore } from "../store";
import { fmtClock } from "../types";
import { notify } from "./ui";

const CLIP_SECS = 300; // shortcut: plays five minutes from the clicked line, then stops; click another line to carry on

/** Plays a meeting's saved audio from a given moment. `now` is the meeting time (ms) being heard, null when silent. */
function useClipPlayer(sessionId: number | null, enabled: boolean) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const turn = useRef(0); // a slower earlier click must not start after a later one
  const [now, setNow] = useState<number | null>(null);
  const stop = useCallback(() => {
    turn.current++;
    const a = audio.current;
    if (a) { a.ontimeupdate = a.onended = null; a.pause(); URL.revokeObjectURL(a.src); audio.current = null; } // pause fires a last timeupdate that would otherwise bring the "playing" state back
    setNow(null);
  }, []);
  useEffect(() => stop, [sessionId, enabled, stop]); // leaving the meeting, or starting to record, ends playback
  const play = async (startMs: number) => {
    stop();
    const mine = turn.current;
    try {
      const wav = await invoke<ArrayBuffer>("recording_clip", { sessionId, startMs, secs: CLIP_SECS });
      if (mine !== turn.current) return;
      const a = new Audio(URL.createObjectURL(new Blob([wav], { type: "audio/wav" })));
      a.ontimeupdate = () => setNow(startMs + a.currentTime * 1000);
      a.onended = stop;
      audio.current = a;
      setNow(startMs);
      await a.play();
    } catch (e) {
      if (mine === turn.current) stop();
      notify(`Cannot play audio: ${e}`);
    }
  };
  return { now, play, stop };
}

export default function TranscriptDrawer() {
  const { transcript: raw, focusChunk, toggleExcluded, running, summarizing, sessionId } = useStore();
  const transcript = useMemo(() => [...raw].sort((a, b) => a.ts - b.ts), [raw]); // mic and system chunks arrive out of order
  const stick = useRef(true); // follow the live tail only while the user hasn't scrolled up
  const [away, setAway] = useState(false); // scrolled up: offer a jump back to the live tail
  const [open, setOpen] = useState(() => window.innerWidth >= 1100); // narrow windows start with the notes, transcript one click away
  const endRef = useRef<HTMLDivElement>(null);
  const [hasAudio, setHasAudio] = useState(false); // saved audio exists for this meeting
  useEffect(() => {
    if (sessionId === null || running) return setHasAudio(false);
    invoke<number>("recording_size", { sessionId }).then((b) => setHasAudio(b > 0)).catch(() => setHasAudio(false));
  }, [sessionId, running]);
  const { now, play, stop } = useClipPlayer(sessionId, hasAudio);
  const playing = now === null ? null : transcript.reduce<number | null>((id, c) => (c.ts <= now ? c.id : id), null); // the line being heard
  useEffect(() => { if (playing !== null) document.getElementById(`chunk-${playing}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }); }, [playing]);

  useEffect(() => {
    if (focusChunk !== null) {
      setOpen(true);
      requestAnimationFrame(() => document.getElementById(`chunk-${focusChunk}`)?.scrollIntoView({ block: "center", behavior: "smooth" }));
    } else if (stick.current) endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [focusChunk, transcript.length]);

  if (!open)
    return (
      <button onClick={() => setOpen(true)} aria-label="Open transcript" className="flex h-full flex-col items-center gap-2 px-2 py-3 text-xs font-semibold uppercase tracking-wider text-slate-400 hover:text-slate-200">
        <ChevronLeft size={16} />
        <span className="[writing-mode:vertical-rl]">Transcript</span>
        {running && <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" title="Live" />}
      </button>
    );

  return (
    <aside className="relative flex h-full flex-col" aria-label="Transcript">
      <button onClick={() => setOpen(false)} aria-label="Collapse transcript" className="flex h-11 shrink-0 items-center gap-1 border-b border-ink-700 px-3 text-xs font-semibold uppercase tracking-wider text-slate-400 hover:text-slate-200">
        <ChevronRight size={14} /> Transcript
      </button>
      <div
        onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; setAway(!stick.current); }}
        aria-live={running ? "polite" : "off"}
        className="flex-1 space-y-2 overflow-y-auto p-3 text-sm"
      >
        {transcript.length === 0 && <p className="text-xs text-slate-400">Live transcript appears here once you start.</p>}
        {transcript.map((c) => (
          <p key={c.id} id={`chunk-${c.id}`} className={`group relative rounded p-1 ${c.id === focusChunk ? "bg-accent/20" : c.id === playing ? "bg-accent/10" : ""}`}>
            {/* only the text is dimmed, so the "include" button on an excluded line stays readable */}
            <span className={c.excluded ? "opacity-40 line-through" : ""}>
              {hasAudio ? (
                <button onClick={() => (c.id === playing ? stop() : play(c.ts))} aria-label={c.id === playing ? "Stop playback" : `Play from ${fmtClock(c.ts)}`} title={c.id === playing ? "Stop" : "Play the saved audio from here"} className="mr-1.5 inline-flex items-center gap-1 rounded font-mono text-xs text-slate-400 hover:text-accent">
                  {c.id === playing ? <Square size={9} /> : <Play size={9} />}{fmtClock(c.ts)}
                </button>
              ) : <span className="mr-1.5 font-mono text-xs text-slate-400">{fmtClock(c.ts)}</span>}
              <b className={`mr-1 font-semibold ${c.speaker === "You" ? "text-emerald-400" : "text-accent"}`}>{c.speaker}</b> {c.text}
            </span>
            {!running && !summarizing && (
              // absolutely positioned so the hidden button never wraps onto its own line and adds blank height
              <button onClick={() => toggleExcluded(c.id)} title={c.excluded ? "Include in summary again" : "Exclude from summary (e.g. an ad)"} className="absolute right-1 top-1 rounded bg-ink-800 px-1.5 py-0.5 text-xs text-slate-400 opacity-0 shadow hover:text-slate-200 focus:opacity-100 group-hover:opacity-100">
                {c.excluded ? "↩ include" : "✕ exclude"}
              </button>
            )}
          </p>
        ))}
        <div ref={endRef} />
      </div>
      {away && transcript.length > 0 && (
        <button
          onClick={() => { stick.current = true; setAway(false); endRef.current?.scrollIntoView({ behavior: "smooth" }); }}
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-semibold text-ink-950 shadow-lg"
        >
          <ArrowDown size={12} /> {running ? "Jump to live" : "Jump to end"}
        </button>
      )}
    </aside>
  );
}
