/** Small helpers shared by the readers and analyses. No dependencies. */

export type Json = Record<string, unknown>;

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Integer from a JSON number or a decimal string. ATIF v2.0 readers are asked
 * to accept quoted integers, which Proto3 JSON encoders write for int64.
 */
export function asInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return undefined;
}

export function asBool(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

/** First string found under any of the given keys. */
export function pickString(obj: unknown, keys: readonly string[]): string | undefined {
  if (!isObject(obj)) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string') return value;
  }
  return undefined;
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function splitLines(text: string): string[] {
  return text.split(/\r?\n/);
}

/** Number of lines in a block of text; a trailing newline does not add a line. */
export function countLines(text: string): number {
  if (text === '') return 0;
  const n = text.split('\n').length;
  return text.endsWith('\n') ? n - 1 : n;
}

const encoder = new TextEncoder();

export const ONE_MB = 1024 * 1024;

/** True when the UTF-8 encoding of `text` is longer than `limit` bytes. */
export function exceedsBytes(text: string, limit: number): boolean {
  if (text.length > limit) return true; // every UTF-16 unit is at least one byte
  if (text.length * 3 <= limit) return false; // and at most three
  return encoder.encode(text).length > limit;
}

/**
 * The text without its trailing slashes. A loop, not `/\/+$/`: that pattern
 * takes time that grows with the square of the length on a long run of
 * slashes that is not at the end, and trial text is not ours to trust.
 */
export function stripTrailingSlashes(text: string): string {
  let end = text.length;
  while (end > 0 && text.charCodeAt(end - 1) === 47) end -= 1;
  return end === text.length ? text : text.slice(0, end);
}

/** Join a relative POSIX path onto a directory and remove `.` and `..` parts. */
export function resolvePosix(path: string, cwd?: string): string {
  let full = path;
  if (cwd && !path.startsWith('/') && !path.startsWith('~')) full = `${stripTrailingSlashes(cwd)}/${path}`;
  const absolute = full.startsWith('/');
  const parts: string[] = [];
  for (const part of full.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (parts.length > 0 && parts[parts.length - 1] !== '..') parts.pop();
      else if (!absolute) parts.push('..');
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join('/');
  return absolute ? `/${joined}` : joined || '.';
}

export function basename(path: string): string {
  const trimmed = stripTrailingSlashes(path);
  const i = trimmed.lastIndexOf('/');
  return i === -1 ? trimmed : trimmed.slice(i + 1);
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Stable JSON text of a value, for comparing two recorded payloads. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (isObject(v)) {
      const sorted: Json = {};
      for (const k of Object.keys(v).sort()) sorted[k] = v[k];
      return sorted;
    }
    return v;
  }) ?? 'null';
}
