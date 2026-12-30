/**
 * Where a file inside the task container was saved in the trial folder.
 *
 * Harbor writes `artifacts/manifest.json`: a list of what it copied out of the
 * container, each entry giving the container path (`source`) and the path
 * under the trial folder it was saved to (`destination`). A rebuilt file can
 * be checked against the saved copy only when the manifest covers its path.
 */

import { stripTrailingSlashes } from './util';

export interface ArtifactManifestEntry {
  source: string;
  destination: string;
  type?: string;
  status?: string;
}

function isEntry(value: unknown): value is ArtifactManifestEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.source === 'string' && typeof entry.destination === 'string';
}

/** The usable entries of a manifest. Anything unreadable gives an empty list. */
export function parseArtifactManifest(text: string | null | undefined): ArtifactManifestEntry[] {
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isEntry).filter((entry) => entry.status === undefined || entry.status === 'ok');
  } catch {
    return [];
  }
}

const trimSlash = (path: string) => (path.length > 1 ? stripTrailingSlashes(path) || '/' : path);

/**
 * The path under the trial folder where `containerPath` was saved, or
 * undefined when no manifest entry covers it. A relative container path is
 * never mapped: the trajectory does not record what it is relative to.
 */
export function artifactPathFor(entries: readonly ArtifactManifestEntry[], containerPath: string): string | undefined {
  if (!containerPath.startsWith('/')) return undefined;
  const target = trimSlash(containerPath);
  let best: { length: number; path: string } | undefined;
  for (const entry of entries) {
    const source = trimSlash(entry.source);
    const destination = trimSlash(entry.destination);
    if (!source.startsWith('/')) continue;
    let path: string | undefined;
    if (target === source) path = destination;
    else if (target.startsWith(source === '/' ? '/' : `${source}/`)) {
      path = `${destination}/${target.slice(source === '/' ? 1 : source.length + 1)}`;
    }
    if (path !== undefined && (!best || source.length > best.length)) best = { length: source.length, path };
  }
  return best?.path;
}
