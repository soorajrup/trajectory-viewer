import { describe, expect, it } from 'vitest';
import { fileAtStep, fileChanges, indexFailures, readTrajectory } from '../src/index';
import type { FileChange, FileChangeSet } from '../src/index';
import { FIXTURES, claudeTrial, codexTrial, load, patch, sh, v2Text } from './helpers';

const brief = (c: FileChange): string => `${c.stepId} ${c.op} ${c.path} ${c.confidence} ${c.outcome}`;
const file = (set: FileChangeSet, path: string) => {
  const found = set.files.find((f) => f.path === path);
  if (!found) throw new Error(`no file ${path}`);
  return found;
};

describe('fileChanges on the fixtures', () => {
  it('Codex: exact patch, inferred here-document, touched sed -i, and a failed patch kept out', () => {
    const set = fileChanges(load(FIXTURES.codexFail));
    expect(set.changes.map(brief)).toEqual([
      '6 edit /app/calc.py exact applied',
      '8 create /app/notes.txt inferred applied',
      '9 edit /app/config.ini touched-unknown applied',
    ]);
    expect(set.attempted.map(brief)).toEqual(['7 edit /app/missing.py inferred attempted-not-applied']);
    expect(set.files.map((f) => [f.path, f.status, f.finalContentKnown])).toEqual([
      ['/app/calc.py', 'modified', false],
      ['/app/notes.txt', 'added', true],
      ['/app/config.ini', 'modified', false],
    ]);
    expect(set.files.some((f) => f.path === '/app/missing.py')).toBe(false);

    const [patched, heredoc, sed] = set.changes;
    // The patch envelope has no line numbers: the hunk is shown with its recorded lines only.
    expect(patched?.diff).toBe('--- a/app/calc.py\n+++ b/app/calc.py\n@@ -1,1 +1,1 @@ def add(a, b):\n-    return a - b\n+    return a + b');
    expect(patched).toMatchObject({ linesAdded: 1, linesDeleted: 1, lineNumbersKnown: false, actionId: 'call_patch1', via: 'arguments' });
    expect(heredoc?.diff).toBe('--- /dev/null\n+++ b/app/notes.txt\n@@ -0,0 +1,1 @@\n+fixed add');
    expect(heredoc).toMatchObject({ linesAdded: 1, linesDeleted: 0, lineNumbersKnown: true, via: 'shell' });
    expect(file(set, '/app/notes.txt').finalContent).toBe('fixed add\n');
    expect(sed?.diff).toBeUndefined();
    expect(sed?.note).toBe('sed -i');
  });

  it('Claude Code: failed edit attempted only, flagged edit exact, unflagged write labelled outcome-not-recorded', () => {
    const set = fileChanges(load(FIXTURES.claudeFail));
    expect(set.changes.map(brief)).toEqual([
      '6 edit /app/calc.py exact applied',
      '7 create /app/NOTES.md inferred outcome-not-recorded',
      '8 create /app/run.sh inferred applied',
    ]);
    expect(set.attempted.map(brief)).toEqual(['5 edit /app/calc.py inferred attempted-not-applied']);
    // An edit by old and new text: that hunk, no surrounding lines.
    expect(set.changes[0]?.diff).toBe('--- a/app/calc.py\n+++ b/app/calc.py\n@@ -1,1 +1,1 @@\n-    return a - b\n+    return a + b');
    expect(set.changes[0]?.lineNumbersKnown).toBe(false);
    expect(set.attempted[0]?.diff).toContain('-return a-b\n+return a + b');
    // calc.py was read before it was edited, so it was there from the start.
    expect(file(set, '/app/calc.py')).toMatchObject({ status: 'modified', finalContentKnown: false });
    expect(file(set, '/app/NOTES.md')).toMatchObject({ status: 'added', finalContent: '# Notes\nfixed add\n', finalContentKnown: true, dependsOnUnrecordedOutcome: true });
    expect(file(set, '/app/run.sh')).toMatchObject({ status: 'added', finalContent: '#!/bin/sh\npytest -q\n', dependsOnUnrecordedOutcome: false });
  });

  it('no outcome recorded: every change is shown, labelled, and none is exact', () => {
    for (const name of [FIXTURES.codexUnavailable, FIXTURES.claudeUnavailable, FIXTURES.terminus]) {
      const set = fileChanges(load(name));
      expect(set.changes.map((c) => `${c.op} ${c.path} ${c.confidence} ${c.outcome}`)).toEqual(['create /app/hello.txt inferred outcome-not-recorded']);
      expect(set.attempted).toEqual([]);
      expect(file(set, '/app/hello.txt')).toMatchObject({ status: 'added', finalContent: 'hello\n', dependsOnUnrecordedOutcome: true });
    }
  });

  it('v2.0: canonical write with diff, create, move, delete, write without diff, and an errored write', () => {
    const set = fileChanges(load(FIXTURES.v2Canonical));
    expect(set.changes.map(brief)).toEqual([
      '5 edit /workspace/app.py exact applied',
      '5 create /workspace/README.md exact applied',
      '7 move /workspace/legacy.py exact applied',
      '7 delete /workspace/tmp.log exact applied',
      '8 edit /workspace/legacy.py touched-unknown applied',
    ]);
    expect(set.attempted.map(brief)).toEqual(['6 edit /workspace/app.py inferred attempted-not-applied']);
    expect(set.changes[0]).toMatchObject({
      diff: "--- a/workspace/app.py\n+++ b/workspace/app.py\n@@ -2,1 +2,1 @@\n-    return 'helo'\n+    return 'hello'",
      linesAdded: 1,
      linesDeleted: 1,
      lineNumbersKnown: true,
      via: 'canonical',
    });
    expect(set.changes[2]).toMatchObject({ from: '/workspace/old.py' });
    expect(set.changes[4]?.diff).toBeUndefined();
    expect(set.changes[4]?.note).toBe('no diff recorded');
    // The errored write's bare hunk is shown with a file header, under "attempted".
    expect(set.attempted[0]?.diff).toBe('--- a/workspace/app.py\n+++ b/workspace/app.py\n@@ -1,1 +1,1 @@\n-def great():\n+def greet():');
    expect(set.files.map((f) => [f.path, f.status])).toEqual([
      ['/workspace/app.py', 'modified'],
      ['/workspace/README.md', 'added'],
      ['/workspace/legacy.py', 'added'],
      ['/workspace/old.py', 'deleted'],
      ['/workspace/tmp.log', 'deleted'],
    ]);
    expect(file(set, '/workspace/README.md').finalContent).toBe('# App\nSays hello.\n');
    expect(file(set, '/workspace/old.py').changes).toEqual([set.changes[2]]);
  });

  it('the reference fixture has no file changes', () => {
    expect(fileChanges(load(FIXTURES.v2Reference))).toEqual({ changes: [], files: [], attempted: [] });
  });
});

describe('fileChanges: classes and outcomes', () => {
  it('an edit tool is exact only when its action is recorded as succeeded', () => {
    const trial = claudeTrial([
      { name: 'Write', args: { file_path: '/a.txt', content: 'x\n' }, content: 'ok', isError: false },
      { name: 'Write', args: { file_path: '/b.txt', content: 'x\n' }, content: 'ok' },
      { name: 'Write', args: { file_path: '/c.txt', content: 'x\n' }, content: 'denied', isError: true },
      { name: 'Write', args: { file_path: '/d.txt', content: 'x\n' }, noResult: true },
    ]);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => [c.path, c.confidence, c.outcome])).toEqual([
      ['/a.txt', 'exact', 'applied'],
      ['/b.txt', 'inferred', 'outcome-not-recorded'],
      ['/d.txt', 'inferred', 'outcome-not-recorded'],
    ]);
    expect(set.attempted.map((c) => [c.path, c.confidence, c.outcome])).toEqual([['/c.txt', 'inferred', 'attempted-not-applied']]);
  });

  it('a shell write from a failed command is attempted only; from a command with no status it is labelled', () => {
    const trial = codexTrial([sh("cat > /w/a.txt <<'EOF'\na\nEOF", 0), sh("cat > /w/b.txt <<'EOF'\nb\nEOF\nfalse", 1), sh("cat > /w/c.txt <<'EOF'\nc\nEOF")]);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => [c.path, c.confidence, c.outcome])).toEqual([
      ['/w/a.txt', 'inferred', 'applied'],
      ['/w/c.txt', 'inferred', 'outcome-not-recorded'],
    ]);
    expect(set.attempted.map((c) => [c.path, c.outcome])).toEqual([['/w/b.txt', 'attempted-not-applied']]);
    expect(set.files.map((f) => f.path)).toEqual(['/w/a.txt', '/w/c.txt']);
  });

  it('rebuilds content through create, edit, append, and shows real line numbers once the file is known', () => {
    const trial = claudeTrial([
      { name: 'Write', args: { file_path: '/p/main.py', content: 'import os\n\ndef main():\n    return 1\n' }, isError: false },
      { name: 'Edit', args: { file_path: '/p/main.py', old_string: 'return 1', new_string: 'return 2' }, isError: false },
      { name: 'Bash', args: { command: "echo '# end' >> /p/main.py" }, isError: false },
      { name: 'Write', args: { file_path: '/p/main.py', content: 'import os\n\ndef main():\n    return 3\n# end\n' }, isError: false },
    ]);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => [c.stepId, c.op, c.confidence])).toEqual([
      [2, 'create', 'exact'],
      [3, 'edit', 'exact'],
      [4, 'append', 'inferred'],
      [5, 'edit', 'exact'], // a whole-file write over a file that is already there
    ]);
    expect(set.changes[0]?.diff).toBe('--- /dev/null\n+++ b/p/main.py\n@@ -0,0 +1,4 @@\n+import os\n+\n+def main():\n+    return 1');
    expect(set.changes[1]).toMatchObject({ diff: '--- a/p/main.py\n+++ b/p/main.py\n@@ -4,1 +4,1 @@\n-    return 1\n+    return 2', lineNumbersKnown: true, linesAdded: 1, linesDeleted: 1 });
    expect(set.changes[2]).toMatchObject({ diff: '--- a/p/main.py\n+++ b/p/main.py\n@@ -4,0 +5,1 @@\n+# end', lineNumbersKnown: true });
    expect(set.changes[3]?.diff).toBe('--- a/p/main.py\n+++ b/p/main.py\n@@ -1,5 +1,5 @@\n import os\n \n def main():\n-    return 2\n+    return 3\n # end');
    expect(file(set, '/p/main.py')).toMatchObject({ status: 'added', finalContent: 'import os\n\ndef main():\n    return 3\n# end\n', finalContentKnown: true, dependsOnUnrecordedOutcome: false });
  });

  it('applies MultiEdit and replace_all, and gives up on content when the old text is not there', () => {
    const trial = claudeTrial([
      { name: 'Write', args: { file_path: '/m.txt', content: 'a a b\n' }, isError: false },
      { name: 'Edit', args: { file_path: '/m.txt', old_string: 'a', new_string: 'A', replace_all: true }, isError: false },
      { name: 'MultiEdit', args: { file_path: '/m.txt', edits: [{ old_string: 'A A', new_string: 'AA' }, { old_string: 'b', new_string: 'B' }] }, isError: false },
      { name: 'Edit', args: { file_path: '/m.txt', old_string: 'zzz', new_string: 'y' }, isError: false },
    ]);
    const set = fileChanges(trial);
    expect(fileAtStep(trial, '/m.txt', 3)).toEqual({ known: true, content: 'A A b\n', dependsOnUnrecordedOutcome: false });
    expect(fileAtStep(trial, '/m.txt', 4)).toEqual({ known: true, content: 'AA B\n', dependsOnUnrecordedOutcome: false });
    expect(fileAtStep(trial, '/m.txt', 5)).toEqual({ known: false, reason: 'content not recorded' });
    expect(set.changes[3]).toMatchObject({ lineNumbersKnown: false, note: 'old text not found in the rebuilt file; content after this step is not known' });
    expect(file(set, '/m.txt').finalContentKnown).toBe(false);
  });

  it('copies and moves carry content when the source is known, and are touched-unknown when it is not', () => {
    const trial = codexTrial([
      sh("printf 'one\\n' > /t/src.txt", 0),
      sh('cp /t/src.txt /t/copy.txt', 0),
      sh('mv /t/copy.txt /t/moved.txt', 0),
      sh('cp /t/unknown.bin /t/unknown-copy.bin', 0),
      sh('mv /t/other.txt /t/renamed.txt', 0),
      sh('rm /t/src.txt', 0),
    ]);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => `${c.op} ${c.path} ${c.confidence}`)).toEqual([
      'create /t/src.txt inferred',
      'create /t/copy.txt inferred',
      'move /t/moved.txt inferred',
      'create /t/unknown-copy.bin touched-unknown',
      'move /t/renamed.txt touched-unknown',
      'delete /t/src.txt inferred',
    ]);
    expect(set.changes[1]).toMatchObject({ from: '/t/src.txt', diff: '--- /dev/null\n+++ b/t/copy.txt\n@@ -0,0 +1,1 @@\n+one' });
    expect(set.changes[3]?.diff).toBeUndefined();
    expect(set.changes[3]?.note).toBe('copy of /t/unknown.bin, content not recorded');
    expect(set.changes[5]?.diff).toBe('--- a/t/src.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-one');
    expect(file(set, '/t/moved.txt')).toMatchObject({ status: 'added', finalContent: 'one\n' });
    expect(file(set, '/t/copy.txt').status).toBe('deleted');
    expect(file(set, '/t/src.txt').status).toBe('deleted');
    expect(file(set, '/t/renamed.txt')).toMatchObject({ status: 'added', finalContentKnown: false });
    expect(file(set, '/t/other.txt').status).toBe('deleted');
  });

  it('an apply_patch that adds, updates, moves and deletes yields one change per file', () => {
    const trial = codexTrial([
      patch('*** Begin Patch\n*** Add File: /r/new.py\n+a = 1\n+b = 2\n*** End Patch'),
      patch('*** Begin Patch\n*** Update File: /r/new.py\n*** Move to: /r/renamed.py\n@@\n a = 1\n-b = 2\n+b = 3\n*** Delete File: /r/old.py\n*** End Patch'),
    ]);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => `${c.stepId} ${c.op} ${c.path} ${c.confidence}`)).toEqual([
      '2 create /r/new.py exact',
      '3 move /r/renamed.py exact',
      '3 edit /r/renamed.py exact',
      '3 delete /r/old.py exact',
    ]);
    // The file's content is known from the first patch, so the second patch gets real line numbers.
    expect(set.changes[2]).toMatchObject({ diff: '--- a/r/renamed.py\n+++ b/r/renamed.py\n@@ -2,1 +2,1 @@\n-b = 2\n+b = 3', lineNumbersKnown: true });
    expect(file(set, '/r/renamed.py')).toMatchObject({ status: 'added', finalContent: 'a = 1\nb = 3\n' });
    expect(file(set, '/r/new.py').status).toBe('deleted');
    expect(file(set, '/r/old.py')).toMatchObject({ status: 'deleted', finalContentKnown: false });
  });

  it('binary content and content over 1 MB are listed without a diff', () => {
    const big = `${'x'.repeat(1023)}\n`.repeat(1025); // just over 1 MiB
    const trial = claudeTrial([
      { name: 'Write', args: { file_path: '/bin/blob', content: 'PK\u0000\u0003binary' }, isError: false },
      { name: 'Write', args: { file_path: '/big.txt', content: big }, isError: false },
      { name: 'Write', args: { file_path: '/small.txt', content: `${'y'.repeat(1000)}\n` }, isError: false },
    ]);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => [c.path, c.note, c.diff === undefined])).toEqual([
      ['/bin/blob', 'binary', true],
      ['/big.txt', 'large', true],
      ['/small.txt', undefined, false],
    ]);
    expect(set.changes[0]?.confidence).toBe('exact');
  });

  it('v2.0: a diff is applied to known content, and a write without a diff makes the content unknown', () => {
    const write = (path: string, operation: string, diff?: string) => ({
      name: 'edit',
      errored: false,
      arguments: { path },
      canonical: { type: 'file_write', file_write: { path, operation, ...(diff === undefined ? {} : { diff }) } },
    });
    const text = v2Text('acme-agent', [
      write('/v/a.txt', 'create', '+one\n+two\n+three'),
      write('/v/a.txt', 'edit', '@@ -2,1 +2,1 @@\n-two\n+TWO'),
      write('/v/a.txt', 'edit'),
      { ...write('/v/b.txt', 'create', '+b'), errored: undefined },
    ]);
    const trial = readTrajectory(text);
    const set = fileChanges(trial);
    expect(set.changes.map((c) => `${c.stepId} ${c.op} ${c.path} ${c.confidence} ${c.outcome}`)).toEqual([
      '2 create /v/a.txt exact applied',
      '3 edit /v/a.txt exact applied',
      '4 edit /v/a.txt touched-unknown applied',
      '5 create /v/b.txt inferred outcome-not-recorded',
    ]);
    expect(set.changes[0]).toMatchObject({ diff: '--- /dev/null\n+++ b/v/a.txt\n@@ -0,0 +1,3 @@\n+one\n+two\n+three', lineNumbersKnown: true });
    expect(fileAtStep(trial, '/v/a.txt', 2)).toEqual({ known: true, content: 'one\ntwo\nthree\n', dependsOnUnrecordedOutcome: false });
    expect(fileAtStep(trial, '/v/a.txt', 3)).toEqual({ known: true, content: 'one\nTWO\nthree\n', dependsOnUnrecordedOutcome: false });
    expect(fileAtStep(trial, '/v/a.txt', 4)).toEqual({ known: false, reason: 'content not recorded' });
  });
});

describe('fileChanges: an action that was not allowed to run', () => {
  it('lists a rejected v2.0 write as attempted, and marks nothing as a failure', () => {
    const text = v2Text('acme-agent', [
      {
        name: 'Write',
        errored: false,
        arguments: { path: '/x.txt' },
        approval: { decision: 'rejected', authority: 'user' },
        canonical: { type: 'file_write', file_write: { path: '/x.txt', operation: 'create', diff: '+x' } },
      },
    ]);
    const trial = readTrajectory(text);
    expect(trial.steps[1]?.actions[0]?.outcome).toBe('failed');
    const set = fileChanges(trial);
    expect(set.changes).toEqual([]);
    expect(set.attempted.map((c) => [c.path, c.outcome, c.confidence])).toEqual([['/x.txt', 'attempted-not-applied', 'inferred']]);
    expect(indexFailures(trial).marks).toEqual([]);
  });
});

describe('fileAtStep', () => {
  const trial = claudeTrial([
    { name: 'Read', args: { file_path: '/f/keep.txt' }, content: 'x' },
    { name: 'Write', args: { file_path: '/f/a.txt', content: 'v1\n' }, isError: false },
    { name: 'Bash', args: { command: 'ls' }, content: '', isError: false },
    { name: 'Write', args: { file_path: '/f/a.txt', content: 'v2\n' } },
    { name: 'Bash', args: { command: 'rm /f/a.txt' }, content: '', isError: false },
    { name: 'Edit', args: { file_path: '/f/keep.txt', old_string: 'x', new_string: 'y' }, isError: false },
  ]);

  it('gives the content as it stood after the step, when it is known', () => {
    expect(fileAtStep(trial, '/f/a.txt', 3)).toEqual({ known: true, content: 'v1\n', dependsOnUnrecordedOutcome: false });
    expect(fileAtStep(trial, '/f/a.txt', 4)).toEqual({ known: true, content: 'v1\n', dependsOnUnrecordedOutcome: false });
    // The second write's outcome is not recorded: the content is offered, and marked as resting on it.
    expect(fileAtStep(trial, '/f/a.txt', 5)).toEqual({ known: true, content: 'v2\n', dependsOnUnrecordedOutcome: true });
    expect(fileAtStep(trial, '/f/../f/./a.txt', 3)).toMatchObject({ known: true });
  });

  it('says why when it is not known', () => {
    expect(fileAtStep(trial, '/f/a.txt', 2)).toEqual({ known: false, reason: 'no recorded change to this file at or before step 2' });
    expect(fileAtStep(trial, '/f/a.txt', 6)).toEqual({ known: false, reason: 'file removed at step 6' });
    expect(fileAtStep(trial, '/f/a.txt', 7)).toEqual({ known: false, reason: 'file removed at step 6' });
    expect(fileAtStep(trial, '/f/keep.txt', 7)).toEqual({ known: false, reason: 'content not recorded' });
    expect(fileAtStep(trial, '/f/never.txt', 7)).toEqual({ known: false, reason: 'no recorded change to this file' });
    expect(fileAtStep(trial, '/f/a.txt', 99)).toEqual({ known: false, reason: 'no step 99 in this trial' });
  });

  it('leaves a failed write out of the rebuilt file', () => {
    const failing = claudeTrial([
      { name: 'Write', args: { file_path: '/g.txt', content: 'good\n' }, isError: false },
      { name: 'Write', args: { file_path: '/g.txt', content: 'never written\n' }, content: 'permission denied', isError: true },
    ]);
    expect(fileAtStep(failing, '/g.txt', 3)).toEqual({ known: true, content: 'good\n', dependsOnUnrecordedOutcome: false });
    expect(fileChanges(failing).attempted[0]?.diff).toBe('--- a/g.txt\n+++ b/g.txt\n@@ -1,1 +1,1 @@\n-good\n+never written');
  });
});
