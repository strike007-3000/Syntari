/** Words too common to search on. */
const STOP = new Set("a an and are as at be but by did do does for from had has have how i in is it its me my of on or our say said so than that the their them then there these they this to us was we were what when where which who why will with would you your about tell any all".split(" "));

/** An FTS5 MATCH expression for a question: its meaningful words, quoted and OR'd (the index stems them). Null when none are left. */
export function ftsQuery(question: string): string | null {
  const words = [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).filter((w) => !STOP.has(w)))].slice(0, 12);
  return words.length ? words.map((w) => `"${w}"`).join(" OR ") : null;
}

export interface Source {
  n: number;
  sessionId: number;
  chunkId?: number;
  title: string;
  startedAt: number;
  ts: number;
  speaker?: string;
  summary?: boolean; // from the meeting's summary, not a timestamped line
  text: string;
}

/** Transcript lines on each side of a search hit that are read along with it. */
export const CONTEXT_LINES = 2;
const LINE_CHARS = 300;
const PASSAGE_CHARS = 1500;
/** Total characters of transcript context sent to the model, so the prompt stays inside the small model's limit. */
export const CONTEXT_BUDGET = 6000;

export interface Line { rn: number; cid: number; ts: number; speaker: string; text: string }
/** A transcript search hit with its neighbouring lines (rn is the line's position in the meeting, in time order). */
export interface Hit { sid: number; cid: number; title: string; startedAt: number; lines: Line[] }
export interface Passage { sid: number; cid: number; title: string; startedAt: number; ts: number; startTs: number; speaker: string; hitText: string; context: string }

const render = (l: Line) => `${l.speaker}: ${l.text.slice(0, LINE_CHARS)}`;

/**
 * Turns ranked hits into passages: hits in the same meeting whose windows overlap or touch become one passage, each passage
 * is capped, and the lot is cut to the budget in rank order. Passages come back best-ranked first.
 */
export function buildPassages(hits: Hit[], budget = CONTEXT_BUDGET): Passage[] {
  type Cluster = { hit: Hit; rank: number; lines: Map<number, Line>; hits: Map<number, number>; hitLine: Line; lo: number; hi: number };
  const clusters: Cluster[] = [];
  const bySession = new Map<number, { hit: Hit; rank: number; hitLine: Line }[]>();
  hits.forEach((hit, rank) => {
    const hitLine = hit.lines.find((l) => l.cid === hit.cid);
    if (!hitLine) return;
    bySession.set(hit.sid, [...(bySession.get(hit.sid) ?? []), { hit, rank, hitLine }]);
  });
  for (const list of bySession.values()) {
    list.sort((a, b) => a.hitLine.rn - b.hitLine.rn);
    let cur: Cluster | undefined;
    for (const { hit, rank, hitLine } of list) {
      const lo = hitLine.rn - CONTEXT_LINES, hi = hitLine.rn + CONTEXT_LINES;
      if (cur && lo <= cur.hi + 1) {
        cur.hi = Math.max(cur.hi, hi);
        if (rank < cur.rank) { cur.rank = rank; cur.hit = hit; cur.hitLine = hitLine; }
      } else {
        cur = { hit, rank, lines: new Map(), hits: new Map(), hitLine, lo, hi };
        clusters.push(cur);
      }
      cur.hits.set(hitLine.rn, rank);
      for (const l of hit.lines) cur.lines.set(l.rn, l);
    }
  }
  const out: Passage[] = [];
  let left = budget;
  for (const c of clusters.sort((a, b) => a.rank - b.rank)) {
    let lines = [...c.lines.values()].filter((l) => l.rn >= c.lo && l.rn <= c.hi).sort((a, b) => a.rn - b.rn);
    const dist = (l: Line) => Math.min(...[...c.hits.keys()].map((h) => Math.abs(h - l.rn)));
    const size = () => lines.reduce((n, l) => n + render(l).length + 1, 0);
    const cap = Math.min(PASSAGE_CHARS, left);
    // over the cap: drop context before other matches (furthest from a match first) and weaker matches before stronger ones;
    // the cited hit is never dropped, so the source always points at text the model received
    const dropOrder = (a: Line, b: Line) => {
      const ra = c.hits.get(a.rn), rb = c.hits.get(b.rn);
      if ((ra === undefined) !== (rb === undefined)) return ra === undefined ? -1 : 1;
      if (ra !== undefined && rb !== undefined) return rb - ra || b.rn - a.rn;
      return dist(b) - dist(a) || b.rn - a.rn;
    };
    while (lines.length > 1 && size() > cap) {
      const far = lines.filter((l) => l.rn !== c.hitLine.rn).sort(dropOrder)[0];
      if (!far) break;
      lines = lines.filter((l) => l !== far);
    }
    let context = lines.map(render).join("\n");
    if (context.length > cap) context = context.slice(0, cap);
    if (!context || (out.length && cap < LINE_CHARS)) continue; // too little budget left to be useful
    left -= context.length;
    out.push({ sid: c.hit.sid, cid: c.hitLine.cid, title: c.hit.title, startedAt: c.hit.startedAt, ts: c.hitLine.ts, startTs: lines[0].ts, speaker: c.hitLine.speaker, hitText: c.hitLine.text.slice(0, 500), context });
  }
  return out;
}
