// Chat attachments: image files sent with a chat message. The type is read from the file's own bytes (never the filename or
// the client's content type), the size is capped, and the file is stored under a random server-made name, so nothing the
// client sends ever becomes a path. Files live on the data volume next to the database; they are served only through the
// authenticated API (app.ts), never as static files.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { Attachment, AttachmentType } from "../shared/types.js";

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const EXT: Record<AttachmentType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

const ascii = (b: Uint8Array, from: number, s: string) => [...s].every((ch, i) => b[from + i] === ch.charCodeAt(0));

/** the image type of these bytes (png, jpeg, gif, webp), or null for anything else */
export function sniffImage(b: Uint8Array): AttachmentType | null {
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a"))) return "image/gif";
  if (b.length >= 12 && ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return "image/webp";
  return null;
}

/** a display name from whatever the client called the file: no path, no control characters, at most 100 characters */
export function safeName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f<>"]/g, "").trim().slice(0, 100);
  return clean || "image";
}

export const ATTACHMENT_ID = /^[a-f0-9]{32}$/;

export type SaveResult = { ok: true; attachment: Attachment } | { ok: false; status: 400 | 413; error: string };

/**
 * The link a ticket or a relay carries for an attachment (issue #249): the hub's own address plus the member-only route. It is
 * a plain URL with no token or signature, so opening it takes a member's hub login (an unauthenticated request gets 401);
 * pasting it into a ticket or a relay shares nothing a non-member could use.
 */
export function attachmentLink(baseUrl: string, id: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/chat/attachments/${id}`;
}

/** validate and store one upload under `dir`; the stored name is `<random id>.<ext from the detected type>` */
export function saveAttachment(dir: string, bytes: Uint8Array, name: string): SaveResult {
  if (bytes.length === 0) return { ok: false, status: 400, error: "the file is empty" };
  if (bytes.length > MAX_ATTACHMENT_BYTES)
    return { ok: false, status: 413, error: `the file is too large: ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB at most` };
  const type = sniffImage(bytes);
  if (!type) return { ok: false, status: 400, error: "only png, jpg, gif and webp images can be attached" };
  const id = randomBytes(16).toString("hex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.${EXT[type]}`), bytes, { flag: "wx" });
  return { ok: true, attachment: { id, name: safeName(name), type, size: bytes.length } };
}

/** read a stored attachment's bytes; null when the file is gone */
export function readAttachment(dir: string, a: Attachment): Buffer | null {
  if (!ATTACHMENT_ID.test(a.id) || !(a.type in EXT)) return null;
  try {
    return readFileSync(join(dir, `${a.id}.${EXT[a.type]}`));
  } catch {
    return null;
  }
}
