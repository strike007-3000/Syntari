import { it, expect, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import { useStore, pollInsights, clockNow } from "./store";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/plugin-sql", () => ({ default: { load: vi.fn() } }));

it("drops a queued insight poll once another meeting is open", async () => {
  useStore.setState({ sessionId: 1 });
  const queued = pollInsights();
  useStore.setState({ sessionId: 2 });
  await queued;
  expect(invoke).not.toHaveBeenCalled();
});

it("freezes the meeting clock while paused and does not count the pause on resume", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  useStore.setState({ running: true, paused: false, pausedAt: null, startedAt: 4_000 });
  await useStore.getState().pause();
  vi.setSystemTime(70_000);
  expect(clockNow(useStore.getState()) - useStore.getState().startedAt).toBe(6_000); // frozen at the pause
  await useStore.getState().resume();
  const s = useStore.getState();
  expect(s.paused).toBe(false);
  expect(clockNow(s) - s.startedAt).toBe(6_000); // the 60 s pause is gone
  vi.setSystemTime(75_000);
  expect(clockNow(useStore.getState()) - useStore.getState().startedAt).toBe(11_000);
  vi.useRealTimers();
});

it("sends the model a hit with its neighbouring lines, merged, not a lone line", async () => {
  const lines = [1, 2, 3, 4, 5, 6].map((rn) => ({ rn, cid: rn, ts: rn * 1000, speaker: rn % 2 ? "You" : "Remote", text: rn === 3 ? "agreed, Friday" : `line ${rn}` }));
  const select = vi.fn(async (sql: string, args: unknown[]) => {
    if (sql.includes("fts_transcript")) return [{ sid: 1, cid: 3, title: "Plan", started_at: 0 }, { sid: 1, cid: 5, title: "Plan", started_at: 0 }];
    if (sql.includes("ROW_NUMBER")) return lines.filter((l) => Math.abs(l.rn - (args[1] as number)) <= 2);
    return [];
  });
  vi.mocked(Database.load).mockResolvedValue({ select } as never);
  vi.mocked(invoke).mockResolvedValue("Friday [1]");
  const res = await useStore.getState().ask("when did we agree on the deadline");
  const [, { passages }] = vi.mocked(invoke).mock.lastCall as unknown as [string, { passages: [number, string][] }];
  expect(passages).toHaveLength(1);
  expect(passages[0][1]).toContain("You: line 1\nRemote: line 2\nYou: agreed, Friday\nRemote: line 4\nYou: line 5\nRemote: line 6");
  expect(res.sources).toHaveLength(1);
  expect(res.sources[0]).toMatchObject({ n: 1, chunkId: 3, text: "agreed, Friday" });
});

it("pre-summarizes the live transcript after a poll, without excluded lines", async () => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (cmd: string) => (cmd === "extract_insights" ? [[], 0] : 0));
  useStore.setState({
    running: true, sessionId: 7, startedAt: 0, paused: false, pausedAt: null,
    transcript: [
      { id: "a", ts: 2000, speaker: "A", text: "second" },
      { id: "b", ts: 1000, speaker: "A", text: "first" },
      { id: "c", ts: 3000, speaker: "A", text: "dropped", excluded: true },
    ] as never,
  });
  await pollInsights();
  const call = vi.mocked(invoke).mock.calls.find((c) => c[0] === "presummarize_transcript");
  expect((call?.[1] as { chunks: { text: string }[] }).chunks.map((c) => c.text)).toEqual(["first", "second"]);
  useStore.setState({ running: false });
});
