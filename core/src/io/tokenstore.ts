// The long-lived Claude sign-in token (#426), kept on this machine only: macOS Keychain, a 0600 file on Linux, a
// Windows DPAPI (current user) ciphertext file. The token goes in and out of every command on stdin or stdout, never
// in argv (ps shows argv), and no error text here ever carries it. The token's dates (not secret) live beside the
// hive's other cache files so check A07 reads them without touching the keychain.
import { join } from "node:path";
import type { Paths } from "../paths.js";
import { err, ok, type Result } from "../result.js";
import { readJson, writeJson, type Io } from "./types.js";

/** what `claude setup-token` prints: sk-ant-oat01-… (any version), url-safe characters only */
export const TOKEN_RE = /^sk-ant-[A-Za-z0-9_-]{20,}$/;
/** a GitHub login: it names a keychain account and a file, so nothing else may through */
export const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
/** the one command that fixes a sign-in, as every check and message names it */
export const tokenCommand = (login: string) => `hive token --account ${login}`;
export const KEYCHAIN_SERVICE = "Claude Hive long-lived token";
/** setup-token's token lasts a year; it prints no end date, so the end is an estimate from the day it was made */
export const TOKEN_LIFETIME_MS = 365 * 86_400_000;

export interface TokenMeta {
  version: 1;
  issuedAt: number;
  /** when this record was written (every cache file carries its fetched-at) */
  fetchedAt?: number;
  /** estimated: issuedAt plus a year */
  endsAt: number;
}

const WIN_PUT = "$t=[Console]::In.ReadLine(); ConvertFrom-SecureString (ConvertTo-SecureString $t -AsPlainText -Force)";
const WIN_GET = "$c=[Console]::In.ReadLine(); $s=ConvertTo-SecureString $c; [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($s))";
/** a fixed script, sent encoded, so the secret is never in script text (script-block logging) or argv */
const winArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];

const fileFor = (io: Io, p: Paths, login: string) => join(p.secrets, `${login.toLowerCase()}.${io.platform === "win32" ? "dpapi" : "token"}`);

/** the dates of the login's stored token; null when none is stored, an error when the record is unreadable */
export function tokenMeta(io: Io, p: Paths, login: string): Result<TokenMeta | null> {
  const f = p.tokenMeta(login);
  if (!io.exists(f)) return ok(null);
  const r = readJson<TokenMeta>(io, f);
  if (!r.ok) return r;
  const m = r.value;
  if (typeof m !== "object" || m === null || m.version !== 1 || !Number.isFinite(m.issuedAt) || !Number.isFinite(m.endsAt)) return err(`${f}: not a token record`);
  return ok(m);
}

async function readSecret(io: Io, p: Paths, login: string): Promise<Result<string | null>> {
  const name = login.toLowerCase();
  if (io.platform === "darwin") {
    const r = await io.run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"]);
    if (!r.ok) return err(`cannot read the keychain: ${r.error}`);
    if (r.value.code === 44) return ok(null);
    if (r.value.code !== 0) return err(`the keychain refused the long-lived token for ${login} (security exited ${r.value.code}; is it locked?)`);
    return ok(r.value.stdout.trim());
  }
  const f = fileFor(io, p, login);
  if (!io.exists(f)) return ok(null);
  const raw = io.readFile(f);
  if (!raw.ok) return raw;
  if (io.platform !== "win32") return ok(raw.value.trim());
  const r = await io.run("powershell", winArgs(WIN_GET), { input: raw.value.trim() + "\n" });
  if (!r.ok) return err(`cannot read the long-lived token: ${r.error}`);
  if (r.value.code !== 0) return err(`Windows could not decrypt the long-lived token for ${login} (made by another Windows user?)`);
  return ok(r.value.stdout.trim());
}

/** whether the store holds the token (the secret is not read, so the keychain does not prompt): false when it is gone */
export async function tokenInStore(io: Io, p: Paths, login: string): Promise<Result<boolean>> {
  if (io.platform === "darwin") {
    const r = await io.run("security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", login.toLowerCase()]);
    if (!r.ok) return err(`cannot read the keychain: ${r.error}`);
    if (r.value.code === 44) return ok(false);
    return r.value.code === 0 ? ok(true) : err(`the keychain refused (security exited ${r.value.code}; is it locked?)`);
  }
  return ok(io.exists(fileFor(io, p, login)));
}

/** the stored token (null when none), checked to look like one; the value is the secret: pass it on only through an environment */
export async function getToken(io: Io, p: Paths, login: string): Promise<Result<string | null>> {
  if (!LOGIN_RE.test(login)) return err(`${login} is not a GitHub login`);
  const meta = tokenMeta(io, p, login);
  if (!meta.ok) return meta;
  if (meta.value === null) return ok(null);
  const s = await readSecret(io, p, login);
  if (!s.ok) return s;
  if (s.value === null) return err(`the long-lived token for ${login} is recorded but missing from the store: run \`hive token --account ${login}\``);
  if (!TOKEN_RE.test(s.value)) return err(`the stored long-lived token for ${login} is damaged: run \`hive token --account ${login}\``);
  return ok(s.value);
}

/** store the token, read it back to prove it, and record its dates; on any failure nothing is left recorded */
export async function putToken(io: Io, p: Paths, login: string, token: string): Promise<Result<TokenMeta>> {
  if (!LOGIN_RE.test(login)) return err(`${login} is not a GitHub login`);
  if (!TOKEN_RE.test(token)) return err("that is not a Claude token");
  const name = login.toLowerCase();
  let w: Result<void> = ok(undefined);
  if (io.platform === "darwin") {
    // `security -i` reads its command from stdin, so the token is not in argv; the token's characters need no quoting
    const r = await io.run("security", ["-i"], { input: `add-generic-password -U -s "${KEYCHAIN_SERVICE}" -a "${name}" -w "${token}"\n` });
    if (!r.ok) w = err(`cannot write the keychain: ${r.error}`);
    else if (r.value.code !== 0) w = err(`the keychain refused the token (security exited ${r.value.code})`);
  } else if (io.platform === "win32") {
    const r = await io.run("powershell", winArgs(WIN_PUT), { input: token + "\n" });
    if (!r.ok) w = err(`cannot encrypt the token: ${r.error}`);
    else if (r.value.code !== 0 || !r.value.stdout.trim()) w = err(`Windows could not encrypt the token (powershell exited ${r.value.code})`);
    else w = io.writeSecret(fileFor(io, p, login), r.value.stdout.trim() + "\n");
  } else w = io.writeSecret(fileFor(io, p, login), token + "\n");
  if (!w.ok) return err(w.error.split(token).join("[token]"));
  const back = await readSecret(io, p, login);
  if (!back.ok || back.value !== token) return err("the token was written but could not be read back, so it was not recorded");
  const meta: TokenMeta = { version: 1, fetchedAt: io.now(), issuedAt: io.now(), endsAt: io.now() + TOKEN_LIFETIME_MS };
  const m = writeJson(io, p.tokenMeta(login), meta);
  return m.ok ? ok(meta) : err(m.error);
}

/** remove the stored token and its record (it stays valid at Anthropic until revoked there) */
export async function forgetToken(io: Io, p: Paths, login: string): Promise<Result<void>> {
  if (!LOGIN_RE.test(login)) return err(`${login} is not a GitHub login`);
  if (io.platform === "darwin") {
    const r = await io.run("security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", login.toLowerCase()]);
    if (!r.ok) return err(`cannot write the keychain: ${r.error}`);
    if (r.value.code !== 0 && r.value.code !== 44) return err(`the keychain refused (security exited ${r.value.code})`);
  } else {
    const d = io.remove(fileFor(io, p, login));
    if (!d.ok) return d;
  }
  return io.remove(p.tokenMeta(login));
}
