/**
 * `readTrajectory`: text or parsed JSON in, one normalised `TrialModel` out.
 *
 * Format detection follows the order the ATIF v2.0 migration reference gives:
 *   1. line 1 is JSON with `type: "meta"`            → ATIF v2.0 NDJSON
 *   2. line 1 is JSON with `schema_version: ATIF-v1…` → ATIF v1.x on one line
 *   3. line 1 is JSON with `type: "event"`            → a headerless v2.0 events stream (not readable here)
 *   4. otherwise the whole text is one JSON document  → ATIF v1.x, pretty-printed
 */

import { ReadError } from './errors';
import type { TrialModel } from './model';
import { readV1 } from './read-v1';
import type { ReadHints } from './read-v1';
import { parseNdjson, readV2 } from './read-v2';
import { isObject } from './util';

function jsonErrorLine(text: string, error: unknown): number | undefined {
  const message = error instanceof Error ? error.message : String(error);
  const lineColumn = /line (\d+) column \d+/.exec(message);
  if (lineColumn) return Number(lineColumn[1]);
  const position = /position (\d+)/.exec(message);
  if (position) return text.slice(0, Number(position[1])).split('\n').length;
  if (/end of JSON input|Unterminated/i.test(message)) return text.replace(/\s+$/, '').split('\n').length;
  return undefined;
}

function readText(input: string, hints: ReadHints): TrialModel {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  if (text.trim() === '') throw new ReadError('input is empty', 1);

  const newline = text.indexOf('\n');
  const firstLine = (newline === -1 ? text : text.slice(0, newline)).trim();
  let first: unknown;
  try {
    first = JSON.parse(firstLine);
  } catch {
    first = undefined;
  }

  if (isObject(first)) {
    if (first.type === 'meta') return readV2(parseNdjson(text), hints);
    if (first.type === 'event') {
      throw new ReadError('this is an ATIF v2.0 events stream; only consolidated "trajectories" documents can be read', 1);
    }
    if (typeof first.schema_version === 'string' && first.schema_version.startsWith('ATIF-v1') && text.slice(newline === -1 ? text.length : newline).trim() === '') {
      return readV1(first, hints);
    }
  }

  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new ReadError(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`, jsonErrorLine(text, error));
  }
  if (!isObject(doc)) throw new ReadError('not an ATIF trajectory: the document is not a JSON object', 1);
  return readV1(doc, hints);
}

/**
 * Read an ATIF trajectory.
 *
 * `input` is the file's text, or the already-parsed value: an object for
 * ATIF v1.x, an array of records for ATIF v2.0.
 *
 * `hints.agentName` is used when the file does not name its agent, and to
 * find the agent's rules when the file's own name has none.
 *
 * Throws `ReadError` (with `.line` when known) for input that is not a
 * readable trajectory.
 */
export function readTrajectory(input: string | object, hints: ReadHints = {}): TrialModel {
  if (typeof input === 'string') return readText(input, hints);
  if (Array.isArray(input)) return readV2(input.map((record: unknown, index) => ({ record, line: index + 1 })), hints);
  if (isObject(input)) {
    if (input.type === 'meta') return readV2([{ record: input, line: 1 }], hints);
    return readV1(input, hints);
  }
  throw new ReadError('input is neither text nor a JSON object');
}
