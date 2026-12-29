/**
 * Plain text search within one trial: message text, reasoning, tool-call
 * arguments and tool output. One hit per place the text occurs in (a step's
 * message, one action's output, …), with how many times it occurs there.
 */

import type { TrialModel } from './model';
import { isObject } from './util';

export interface SearchHit {
  stepId: number;
  actionId?: string;
  field: 'text' | 'reasoning' | 'arguments' | 'output';
  /** Text around the first occurrence, on one line. */
  snippet: string;
  /** Occurrences within this field. */
  matchCount: number;
}

export interface SearchOptions {
  caseSensitive?: boolean;
  /** Most hits to return. Default 500. */
  limit?: number;
}

const CONTEXT = 40;

/** Arguments as searchable text: every string and number in them, one per line, with its key. */
export function argumentsText(value: unknown): string {
  if (typeof value === 'string') return value;
  const lines: string[] = [];
  const walk = (v: unknown, key: string): void => {
    if (v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      lines.push(key === '' ? String(v) : `${key}: ${String(v)}`);
    } else if (Array.isArray(v)) {
      v.forEach((item) => walk(item, key));
    } else if (isObject(v)) {
      for (const [k, item] of Object.entries(v)) walk(item, key === '' ? k : `${key}.${k}`);
    }
  };
  walk(value, '');
  return lines.join('\n');
}

function find(haystack: string, needle: string, caseSensitive: boolean): { snippet: string; matchCount: number } | undefined {
  if (haystack === '') return undefined;
  const source = caseSensitive ? haystack : haystack.toLowerCase();
  const first = source.indexOf(needle);
  if (first === -1) return undefined;
  let matchCount = 0;
  for (let at = first; at !== -1; at = source.indexOf(needle, at + needle.length)) matchCount += 1;
  // Lower-casing can change a string's length for a few characters; clamp so the snippet stays inside the text.
  const start = Math.max(0, Math.min(first, haystack.length) - CONTEXT);
  const end = Math.min(haystack.length, first + needle.length + CONTEXT);
  const snippet = `${start > 0 ? '…' : ''}${haystack.slice(start, end).replace(/\s+/g, ' ')}${end < haystack.length ? '…' : ''}`;
  return { snippet, matchCount };
}

export function searchTrial(trial: TrialModel, query: string, opts: SearchOptions = {}): SearchHit[] {
  if (query === '') return [];
  const caseSensitive = opts.caseSensitive === true;
  const needle = caseSensitive ? query : query.toLowerCase();
  const limit = opts.limit ?? 500;
  const hits: SearchHit[] = [];

  const add = (stepId: number, actionId: string | undefined, field: SearchHit['field'], text: string): boolean => {
    const found = find(text, needle, caseSensitive);
    if (found) hits.push(actionId === undefined ? { stepId, field, ...found } : { stepId, actionId, field, ...found });
    return hits.length >= limit;
  };

  for (const step of trial.steps) {
    if (add(step.stepId, undefined, 'text', step.text)) return hits;
    if (add(step.stepId, undefined, 'reasoning', step.reasoning)) return hits;
    for (const action of step.actions) {
      if (add(step.stepId, action.id, 'arguments', argumentsText(action.arguments))) return hits;
      if (add(step.stepId, action.id, 'output', action.outputText)) return hits;
    }
    if (add(step.stepId, undefined, 'output', step.detachedOutput)) return hits;
  }
  return hits;
}
