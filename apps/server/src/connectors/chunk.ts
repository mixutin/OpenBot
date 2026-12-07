/** Split a long answer into platform-sized messages without breaking code blocks. */

const FENCE = /^\s*(```|~~~)(.*)$/;

export interface ChunkOptions {
  /** Longest single message. */
  maxLength: number;
  /** Longest total answer; longer answers are cut with a note. */
  maxTotal?: number;
}

export const TRUNCATION_NOTE = "\n…(answer shortened)";

/** Cut `text` to at most `max` characters, preferring a line or word boundary. */
export function truncate(text: string, max: number, note = TRUNCATION_NOTE): string {
  if (text.length <= max) return text;
  const room = Math.max(0, max - note.length);
  let cut = text.slice(0, room);
  const nl = cut.lastIndexOf("\n");
  const sp = cut.lastIndexOf(" ");
  const boundary = nl > room * 0.6 ? nl : sp > room * 0.6 ? sp : -1;
  if (boundary > 0) cut = cut.slice(0, boundary);
  // Close an open code fence so the note renders as text.
  const fences = cut.split("\n").filter((l) => FENCE.test(l)).length;
  if (fences % 2 === 1) cut += "\n```";
  return (cut.trimEnd() + note).slice(0, Math.max(max, note.length));
}

/**
 * Split text into chunks of at most `maxLength` characters. Splits at blank
 * lines, then lines, then spaces. A code block that spans chunks is closed at
 * the end of one chunk and reopened (same language) at the start of the next.
 */
export function chunkMessage(text: string, opts: ChunkOptions): string[] {
  const { maxLength } = opts;
  if (maxLength < 20) throw new Error("maxLength too small");
  let body = text.replace(/\r\n/g, "\n").trim();
  if (!body) return [];
  if (opts.maxTotal && body.length > opts.maxTotal) body = truncate(body, opts.maxTotal);

  const chunks: string[] = [];
  let current = "";
  let openFence: string | null = null; // e.g. "```ts"
  // Room needed to close a fence at the end of a chunk.
  const closeCost = 4;

  const flush = () => {
    let out = current;
    if (openFence) out += "\n```";
    if (out.trim()) chunks.push(out.trimEnd());
    current = openFence ? openFence + "\n" : "";
  };

  const lines = body.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    let line = lines[idx]!;
    const sep = current && !current.endsWith("\n") ? "\n" : "";
    const budget = maxLength - (openFence ? closeCost : 0);

    if (current.length + sep.length + line.length <= budget) {
      current += sep + line;
    } else {
      // Line does not fit. Flush what we have if it holds real content.
      const onlyFenceHeader = openFence !== null && current === openFence + "\n";
      if (current && !onlyFenceHeader) {
        flush();
      }
      // Hard-split lines that are longer than a whole chunk.
      const room = () => maxLength - (openFence ? closeCost : 0) - current.length - (current && !current.endsWith("\n") ? 1 : 0);
      while (line.length > room()) {
        const r = room();
        let cut = line.lastIndexOf(" ", r);
        if (cut < r * 0.5) cut = r;
        const s2 = current && !current.endsWith("\n") ? "\n" : "";
        current += s2 + line.slice(0, cut);
        line = line.slice(cut).replace(/^ /, "");
        flush();
      }
      const s3 = current && !current.endsWith("\n") ? "\n" : "";
      current += s3 + line;
    }

    const m = FENCE.exec(line);
    if (m) openFence = openFence ? null : "```" + m[2]!.trim();
  }
  if (current.trim() && current !== (openFence ? openFence + "\n" : "")) {
    // Final chunk: an unclosed fence in the source stays as the author wrote it.
    chunks.push(current.trimEnd());
  }
  return chunks;
}
