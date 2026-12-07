/**
 * The server secret (dataDir/secret.key, 32 random bytes, owner-only file)
 * and AES-256-GCM helpers for secrets stored in the database.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const FILE = "secret.key";
const PREFIX = "v1:";

/** Read the server secret, creating it (mode 0600) on first run. */
export function loadOrCreateSecret(dataDir: string): Buffer {
  const file = path.join(dataDir, FILE);
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const key = Buffer.from(fs.readFileSync(file, "utf8").trim(), "base64");
    if (key.length !== 32) throw new Error(`${file} is damaged: expected 32 bytes of base64. Restore it from a backup.`);
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const key = randomBytes(32);
  try {
    // "wx" fails if another process created it in the meantime.
    fs.writeFileSync(file, key.toString("base64") + "\n", { mode: 0o600, flag: "wx" });
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return loadOrCreateSecret(dataDir);
    throw err;
  }
}

/** Encrypts small strings with a key derived from the server secret. */
export class SecretBox {
  private readonly key: Buffer;

  constructor(
    private readonly serverSecret: Buffer,
    purpose = "openbot:settings",
  ) {
    this.key = Buffer.from(hkdfSync("sha256", serverSecret, Buffer.alloc(0), purpose, 32));
  }

  /** A box for another purpose; keys for different purposes are independent. */
  derive(purpose: string): SecretBox {
    return new SecretBox(this.serverSecret, purpose);
  }

  /** Derive raw key material (e.g. for HMAC signing) for a purpose. */
  deriveKey(purpose: string, length = 32): Buffer {
    return Buffer.from(hkdfSync("sha256", this.serverSecret, Buffer.alloc(0), purpose, length));
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
  }

  decrypt(sealed: string): string {
    if (!sealed.startsWith(PREFIX)) throw new Error("Unknown secret format.");
    const buf = Buffer.from(sealed.slice(PREFIX.length), "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.key, buf.subarray(0, 12));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
  }
}
