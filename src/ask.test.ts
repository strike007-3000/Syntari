import { it, expect } from "vitest";
import { ftsQuery } from "./ask";

it("keeps the meaningful words of a question", () => {
  expect(ftsQuery("What did we decide about the pricing launch?")).toBe('"decide" OR "pricing" OR "launch"');
});

it("drops duplicates and short words, and gives null when nothing is left", () => {
  expect(ftsQuery("pricing, Pricing, and it is on")).toBe('"pricing"');
  expect(ftsQuery("what is it?")).toBeNull();
});

it("never lets a quote through into the MATCH expression", () => {
  expect(ftsQuery('say "hello" now')).toBe('"hello" OR "now"');
});

import { buildPassages, CONTEXT_BUDGET, Hit, Line } from "./ask";

const meeting = (n: number): Line[] => Array.from({ length: n }, (_, i) => ({ rn: i + 1, cid: 100 + i, ts: i * 1000, speaker: i % 2 ? "Remote" : "You", text: `line ${i + 1}` }));
const hit = (sid: number, rn: number, total = 20, title = "Sync"): Hit => ({
  sid, cid: 100 + rn - 1, title, startedAt: 0,
  lines: meeting(total).filter((l) => Math.abs(l.rn - rn) <= 2),
});

it("gives a hit its two neighbours either side", () => {
  const [p] = buildPassages([hit(1, 10)]);
  expect(p.context.split("\n")).toEqual(["Remote: line 8", "You: line 9", "Remote: line 10", "You: line 11", "Remote: line 12"].map((l) => l));
  expect(p.hitText).toBe("line 10");
  expect(p.cid).toBe(109);
});

it("merges overlapping and adjacent hits in a meeting into one passage", () => {
  const out = buildPassages([hit(1, 10), hit(1, 12), hit(1, 15)]);
  expect(out).toHaveLength(1); // 8-12 and 10-14 overlap, 13-17 touches
  expect(out[0].context.split("\n")).toHaveLength(10); // lines 8-17
  expect(out[0].cid).toBe(109); // best-ranked hit is the one cited
});

it("keeps hits from different meetings, or far apart, separate and ranked", () => {
  const out = buildPassages([hit(2, 5), hit(1, 5), hit(1, 15)]);
  expect(out.map((p) => [p.sid, p.cid])).toEqual([[2, 104], [1, 104], [1, 114]]);
});

it("stays inside the context budget, dropping the lowest-ranked passages", () => {
  const long = (rn: number, sid: number): Hit => ({ ...hit(sid, rn), lines: hit(sid, rn).lines.map((l) => ({ ...l, text: "x".repeat(400) })) });
  const out = buildPassages([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((sid) => long(10, sid)));
  expect(out.reduce((n, p) => n + p.context.length, 0)).toBeLessThanOrEqual(CONTEXT_BUDGET);
  expect(out.length).toBeLessThan(10);
  expect(out[0].sid).toBe(1);
});

it("trims a long passage towards the hit, not an arbitrary end", () => {
  const h = hit(1, 10);
  h.lines = h.lines.map((l) => ({ ...l, text: "y".repeat(300) }));
  const [p] = buildPassages([h], 700);
  expect(p.context.length).toBeLessThanOrEqual(700);
  expect(p.context.split("\n").length).toBeLessThan(5);
});

it("clips at the start and end of a meeting", () => {
  expect(buildPassages([hit(1, 1)])[0].context.split("\n")).toHaveLength(3);
  expect(buildPassages([hit(1, 20)])[0].context.split("\n")).toHaveLength(3);
});

it("keeps the cited, best-ranked hit when trimming a merged passage", () => {
  // six matches 5 lines apart merge into one passage that is too long to keep whole; the line-28 hit ranks first
  const withText = (rn: number): Hit => ({ ...hit(1, rn, 30), lines: hit(1, rn, 30).lines.map((l) => ({ ...l, text: `L${l.rn} ${"z".repeat(290)}` })) });
  const out = buildPassages([28, 23, 18, 13, 8, 3].map(withText));
  expect(out).toHaveLength(1);
  expect(out[0].cid).toBe(127);
  expect(out[0].context).toContain("L28 ");
  expect(out[0].context).toContain("L23 "); // next-best match kept over the weaker ones
  expect(out[0].context).not.toContain("L3 ");
});

it("reports the hit's own time, and the passage start separately", () => {
  const [p] = buildPassages([hit(1, 10)]);
  expect(p.ts).toBe(9000);
  expect(p.startTs).toBe(7000);
});
