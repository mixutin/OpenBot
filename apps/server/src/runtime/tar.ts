/**
 * Minimal streaming reader for .tar.gz files (npm package tarballs): pulls a
 * single regular file out without buffering the archive.
 */
import fs from "node:fs/promises";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

const BLOCK = 512;

function cString(buf: Buffer): string {
  const end = buf.indexOf(0);
  return buf.subarray(0, end === -1 ? buf.length : end).toString("utf8");
}

function parseSize(field: Buffer): number {
  // Base-256 encoding (GNU) for very large files.
  if (field[0]! & 0x80) {
    let n = 0;
    for (let i = 1; i < field.length; i++) n = n * 256 + field[i]!;
    return n;
  }
  const text = cString(field).trim();
  return text ? parseInt(text, 8) : 0;
}

/** The "path" record of a pax extended header. */
function paxPath(data: Buffer): string | null {
  let rest = data.toString("utf8");
  while (rest.length) {
    const space = rest.indexOf(" ");
    const len = parseInt(rest.slice(0, space), 10);
    if (!(len > 0) || space < 0) break;
    const record = rest.slice(space + 1, len - 1);
    const eq = record.indexOf("=");
    if (record.slice(0, eq) === "path") return record.slice(eq + 1);
    rest = rest.slice(len);
  }
  return null;
}

/**
 * Extract the first regular file whose path `wanted` accepts into `dest`
 * (created with `mode`). Resolves true when a file was extracted.
 */
export async function extractFileFromTarGz(input: Readable, wanted: (path: string) => boolean, dest: string, mode = 0o755): Promise<boolean> {
  const stream = input.pipe(zlib.createGunzip());
  let buf: Buffer = Buffer.alloc(0);
  let phase: "header" | "data" | "pad" = "header";
  let remaining = 0;
  let pad = 0;
  let target: "file" | "meta" | "skip" = "skip";
  let metaType = "";
  let meta: Buffer[] = [];
  let nextName: string | null = null;
  let file: fs.FileHandle | null = null;
  let found = false;

  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (phase === "header") {
          if (buf.length < BLOCK) break;
          const header = buf.subarray(0, BLOCK);
          buf = buf.subarray(BLOCK);
          if (header.every((b) => b === 0)) continue; // end-of-archive blocks
          const name = cString(header.subarray(0, 100));
          const prefix = cString(header.subarray(345, 500));
          const type = String.fromCharCode(header[156]!);
          const path = nextName ?? (prefix ? `${prefix}/${name}` : name);
          nextName = null;
          remaining = parseSize(header.subarray(124, 136));
          pad = (BLOCK - (remaining % BLOCK)) % BLOCK;
          if (type === "x" || type === "L") {
            target = "meta";
            metaType = type;
            meta = [];
          } else if ((type === "0" || type === "\0") && !found && wanted(path)) {
            target = "file";
            file = await fs.open(dest, "w", mode);
          } else {
            target = "skip";
          }
          phase = "data";
        }
        if (phase === "data") {
          if (remaining > 0) {
            if (!buf.length) break;
            const part = buf.subarray(0, Math.min(remaining, buf.length));
            buf = buf.subarray(part.length);
            remaining -= part.length;
            if (target === "file") await file!.write(part);
            else if (target === "meta") meta.push(Buffer.from(part));
            if (remaining > 0) continue;
          }
          if (target === "file") {
            await file!.close();
            file = null;
            found = true;
          } else if (target === "meta") {
            const data = Buffer.concat(meta);
            nextName = metaType === "L" ? cString(data) : paxPath(data);
          }
          phase = "pad";
        }
        if (phase === "pad") {
          const skip = Math.min(pad, buf.length);
          buf = buf.subarray(skip);
          pad -= skip;
          if (pad > 0) break;
          phase = "header";
          if (found) return true;
        }
      }
    }
    return found;
  } finally {
    if (file) await file.close().catch(() => undefined);
    stream.destroy();
    input.destroy();
  }
}
