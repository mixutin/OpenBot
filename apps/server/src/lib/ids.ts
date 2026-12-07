/**
 * Time-sortable ids: 10 chars of millisecond timestamp + 16 random chars,
 * Crockford base32 (ULID layout). Sorting ids sorts by creation time.
 * Ids made within the same millisecond increment the random part, so they
 * stay strictly increasing within this process.
 */
import { randomBytes } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LEN = 10;
const RANDOM_LEN = 16;

let lastTime = -1;
let lastRandom: number[] = [];

function randomDigits(): number[] {
  const bytes = randomBytes(RANDOM_LEN);
  return Array.from(bytes, (b) => b & 31);
}

/** Add one to a base32 digit array. Returns false on overflow. */
function increment(digits: number[]): boolean {
  for (let i = digits.length - 1; i >= 0; i--) {
    const d = digits[i]!;
    if (d < 31) {
      digits[i] = d + 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

function encodeTime(ms: number): string {
  let out = "";
  let t = ms;
  for (let i = 0; i < TIME_LEN; i++) {
    out = ALPHABET[t % 32]! + out;
    t = Math.floor(t / 32);
  }
  return out;
}

export function newId(now: number = Date.now()): string {
  // Never go backwards, even if the clock does.
  let time = Math.max(now, lastTime);
  if (time === lastTime) {
    if (!increment(lastRandom)) {
      time += 1;
      lastRandom = randomDigits();
    }
  } else {
    lastRandom = randomDigits();
  }
  lastTime = time;
  return encodeTime(time) + lastRandom.map((d) => ALPHABET[d]).join("");
}

/** Timestamp (ms) encoded in an id. */
export function idTime(id: string): number {
  let t = 0;
  for (const ch of id.slice(0, TIME_LEN)) t = t * 32 + ALPHABET.indexOf(ch);
  return t;
}

export const ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
