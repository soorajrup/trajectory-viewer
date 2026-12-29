import { describe, expect, it } from 'vitest';

import { artifactPathFor, parseArtifactManifest } from '../src/index';

const manifest = parseArtifactManifest(
  JSON.stringify([
    { source: '/logs/artifacts', destination: 'artifacts', type: 'directory', status: 'ok' },
    { source: '/app/out/model.bin', destination: 'artifacts/model.bin', type: 'file', status: 'ok' },
    { source: '/app/out', destination: 'artifacts/out', type: 'directory', status: 'ok' },
    { source: '/app/missing', destination: 'artifacts/missing', type: 'directory', status: 'failed' },
  ]),
);

describe('artifact manifest', () => {
  it('keeps ok entries and drops failed ones', () => {
    expect(manifest.map((entry) => entry.source)).toEqual(['/logs/artifacts', '/app/out/model.bin', '/app/out']);
  });

  it('maps a file inside a saved directory', () => {
    expect(artifactPathFor(manifest, '/logs/artifacts/report.md')).toBe('artifacts/report.md');
    expect(artifactPathFor(manifest, '/logs/artifacts/sub/a.txt')).toBe('artifacts/sub/a.txt');
  });

  it('prefers the most specific entry', () => {
    expect(artifactPathFor(manifest, '/app/out/model.bin')).toBe('artifacts/model.bin');
    expect(artifactPathFor(manifest, '/app/out/log.txt')).toBe('artifacts/out/log.txt');
  });

  it('does not map a path no entry covers, a sibling with a shared prefix, or a failed entry', () => {
    expect(artifactPathFor(manifest, '/app/train.py')).toBeUndefined();
    expect(artifactPathFor(manifest, '/logs/artifacts-old/x')).toBeUndefined();
    expect(artifactPathFor(manifest, '/app/missing/x')).toBeUndefined();
  });

  it('never maps a relative path', () => {
    expect(artifactPathFor(manifest, 'report.md')).toBeUndefined();
  });

  it('reads an unreadable or empty manifest as no entries', () => {
    expect(parseArtifactManifest('not json')).toEqual([]);
    expect(parseArtifactManifest('{"a":1}')).toEqual([]);
    expect(parseArtifactManifest(null)).toEqual([]);
  });
});
