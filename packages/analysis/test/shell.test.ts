import { describe, expect, it } from 'vitest';
import { firstCommandWord, inferShellFileOps, statusCommandWord } from '../src/index';
import { parseApplyPatch } from '../src/patch';
import { parseShell, unwrapShell } from '../src/shell';

describe('parseShell', () => {
  it('splits commands and keeps quoting', () => {
    const commands = parseShell(`cd /app && FOO=1 grep -n "a b" 'c d' | wc -l; echo done`);
    expect(commands.map((c) => c.words.map((w) => w.text))).toEqual([['cd', '/app'], ['FOO=1', 'grep', '-n', 'a b', 'c d'], ['wc', '-l'], ['echo', 'done']]);
    expect(commands.map((c) => c.separatorBefore)).toEqual(['', '&&', '|', ';']);
  });

  it('reads here-documents, their delimiter quoting, and what follows them', () => {
    const [cat, next] = parseShell("cat > out.txt <<'EOF'\nline $one\nEOF\necho after");
    expect(cat?.heredoc).toEqual({ delimiter: 'EOF', quoted: true, body: 'line $one\n', terminated: true });
    expect(cat?.redirects).toEqual([{ fd: undefined, op: '>', target: { text: 'out.txt', dynamic: false, quoted: false } }]);
    expect(next?.words.map((w) => w.text)).toEqual(['echo', 'after']);
    expect(parseShell('cat <<-END\n\tindented\n\tEND')[0]?.heredoc?.body).toBe('indented\n');
    expect(parseShell('cat <<EOF\nnever closed')[0]?.heredoc?.terminated).toBe(false);
  });

  it('flags words the shell would compute', () => {
    const words = parseShell('echo $HOME "$(date)" `id` *.py plain \'$literal\'')[0]?.words ?? [];
    expect(words.map((w) => w.dynamic)).toEqual([false, true, true, true, true, false, false]);
  });

  it('reads redirects with descriptors without taking the descriptor for a word', () => {
    const [cmd] = parseShell('make build > build.log 2>&1');
    expect(cmd?.words.map((w) => w.text)).toEqual(['make', 'build']);
    expect(cmd?.redirects.map((r) => [r.fd, r.op, r.target.text])).toEqual([[undefined, '>', 'build.log']]);
    const [err] = parseShell('make 2> err.log');
    expect(err?.redirects.map((r) => [r.fd, r.op, r.target.text])).toEqual([['2', '>', 'err.log']]);
  });
});

describe('statusCommandWord', () => {
  it('is the main command, or the last part of its pipeline', () => {
    expect(statusCommandWord('grep foo bar')).toBe('grep');
    expect(statusCommandWord('cd /app && grep foo bar')).toBe('grep');
    expect(statusCommandWord('cd /app\nexport A=1\nsudo -n /usr/bin/diff a b')).toBe('diff');
    expect(statusCommandWord('VAR=1 diff a b')).toBe('diff');
    expect(statusCommandWord('cat log | grep ERROR')).toBe('grep');
    expect(statusCommandWord('cd /app && cat log | sort | grep -c ERROR')).toBe('grep');
    expect(statusCommandWord('grep foo bar | wc -l')).toBe('wc');
    expect(statusCommandWord("bash -lc 'cd /app && git diff | grep foo'")).toBe('grep');
  });

  it('does not look past the pipeline, and gives nothing for a name it cannot read', () => {
    expect(statusCommandWord('grep foo bar && make test')).toBe('grep');
    expect(statusCommandWord('cat log | $FILTER')).toBeUndefined();
    expect(statusCommandWord('$TOOL x')).toBeUndefined();
    expect(statusCommandWord('')).toBeUndefined();
    // Nothing but setup: its own first word.
    expect(statusCommandWord('cd /app')).toBe('cd');
  });
});

describe('firstCommandWord', () => {
  it('skips leading assignments and sudo, and takes the program name', () => {
    expect(firstCommandWord('grep foo bar')).toBe('grep');
    expect(firstCommandWord('LC_ALL=C PATH=/x grep foo bar')).toBe('grep');
    expect(firstCommandWord('sudo -n /usr/bin/diff a b')).toBe('diff');
    expect(firstCommandWord('sudo LC_ALL=C rg foo')).toBe('rg');
    expect(firstCommandWord('[ -f /app/x ]')).toBe('[');
    expect(firstCommandWord("bash -lc 'test -d /app'")).toBe('test');
    expect(firstCommandWord('cd /app && grep foo bar')).toBe('cd');
    expect(firstCommandWord('  \n')).toBeUndefined();
    expect(firstCommandWord('$TOOL --version')).toBeUndefined();
  });

  it('unwraps a shell wrapper only when it is the whole command', () => {
    expect(unwrapShell('bash -lc "cd /app && ls"')).toBe('cd /app && ls');
    expect(unwrapShell("sh -c 'bash -c \"pwd\"'")).toBe('pwd');
    expect(unwrapShell('bash script.sh')).toBe('bash script.sh');
    expect(unwrapShell('bash -c "ls" && echo x')).toBe('bash -c "ls" && echo x');
  });
});

describe('inferShellFileOps', () => {
  it('reads a here-document write, quoted or not, create or append', () => {
    expect(inferShellFileOps("cat > /app/a.txt <<'EOF'\nprice: $5\nEOF")).toEqual([{ op: 'create', path: '/app/a.txt', via: 'shell', content: 'price: $5\n' }]);
    expect(inferShellFileOps('cat >> notes.md <<EOF\nmore\nEOF', '/app')).toEqual([{ op: 'append', path: '/app/notes.md', via: 'shell', content: 'more\n' }]);
    expect(inferShellFileOps('cat <<EOF > b.txt\nx\nEOF')).toEqual([{ op: 'create', path: 'b.txt', via: 'shell', content: 'x\n' }]);
  });

  it('does not claim content the shell would expand', () => {
    const [op] = inferShellFileOps('cat > a.txt <<EOF\nhome is $HOME\nEOF');
    expect(op).toMatchObject({ op: 'create', path: 'a.txt', touchedOnly: true });
    expect(op?.content).toBeUndefined();
    expect(inferShellFileOps('echo "$USER" > who.txt')[0]).toMatchObject({ touchedOnly: true });
    expect(inferShellFileOps('cat > a.txt <<EOF\nnever closed')[0]).toMatchObject({ touchedOnly: true });
  });

  it('reads echo, printf and tee', () => {
    expect(inferShellFileOps('echo hello world > /tmp/h.txt')[0]).toMatchObject({ op: 'create', path: '/tmp/h.txt', content: 'hello world\n' });
    expect(inferShellFileOps("echo -n 'no newline' >> h.txt")[0]).toMatchObject({ op: 'append', content: 'no newline' });
    expect(inferShellFileOps("echo -e 'a\\tb' > h.txt")[0]).toMatchObject({ content: 'a\tb\n' });
    expect(inferShellFileOps("echo 'a\\nb' > h.txt")[0]).toMatchObject({ touchedOnly: true });
    expect(inferShellFileOps("printf 'x=%s\\n' 1 2 > vars")[0]).toMatchObject({ content: 'x=1\nx=2\n' });
    expect(inferShellFileOps("printf '%5.2f' 3 > n")[0]).toMatchObject({ touchedOnly: true });
    expect(inferShellFileOps("echo 'k=v' | tee -a .env other.env")).toEqual([
      { op: 'append', path: '.env', via: 'shell', content: 'k=v\n' },
      { op: 'append', path: 'other.env', via: 'shell', content: 'k=v\n' },
    ]);
    expect(inferShellFileOps("tee conf.yaml <<'EOF'\na: 1\nEOF")[0]).toMatchObject({ op: 'create', path: 'conf.yaml', content: 'a: 1\n' });
    expect(inferShellFileOps('make | tee build.log')[0]).toMatchObject({ op: 'create', path: 'build.log', touchedOnly: true, note: 'tee' });
  });

  it('reads rm, mv and cp', () => {
    expect(inferShellFileOps('rm -rf build/ dist/out.js')).toEqual([
      { op: 'delete', path: 'build', via: 'shell' },
      { op: 'delete', path: 'dist/out.js', via: 'shell' },
    ]);
    expect(inferShellFileOps('mv a.py b.py')).toEqual([{ op: 'move', path: 'b.py', from: 'a.py', via: 'shell' }]);
    expect(inferShellFileOps('mv a.py b.py lib/')).toEqual([
      { op: 'move', path: 'lib/a.py', from: 'a.py', via: 'shell' },
      { op: 'move', path: 'lib/b.py', from: 'b.py', via: 'shell' },
    ]);
    expect(inferShellFileOps('cp -p src.txt dst.txt')).toEqual([{ op: 'create', path: 'dst.txt', from: 'src.txt', via: 'shell' }]);
    expect(inferShellFileOps('cp -r src out')[0]).toMatchObject({ op: 'create', path: 'out', touchedOnly: true });
    // Paths the shell would compute are not guessed.
    expect(inferShellFileOps('rm *.pyc "$TMP/x"')).toEqual([]);
  });

  it('lists sed -i, touch and redirects from other programs as touched only', () => {
    expect(inferShellFileOps("sed -i 's/a/b/' one.txt two.txt")).toEqual([
      { op: 'edit', path: 'one.txt', via: 'shell', touchedOnly: true, note: 'sed -i' },
      { op: 'edit', path: 'two.txt', via: 'shell', touchedOnly: true, note: 'sed -i' },
    ]);
    expect(inferShellFileOps("sed -i '' -e 's/a/b/' mac.txt").map((op) => op.path)).toEqual(['mac.txt']);
    expect(inferShellFileOps("sed -n '1,5p' read-only.txt")).toEqual([]);
    expect(inferShellFileOps('touch stamp')[0]).toMatchObject({ path: 'stamp', touchedOnly: true, note: 'touch' });
    expect(inferShellFileOps('python gen.py > out.csv 2> err.log')).toEqual([
      { op: 'create', path: 'out.csv', via: 'shell', touchedOnly: true, note: 'output of python' },
      { op: 'create', path: 'err.log', via: 'shell', touchedOnly: true, note: 'output of python' },
    ]);
    expect(inferShellFileOps('make > /dev/null 2>&1')).toEqual([]);
    expect(inferShellFileOps('pip install requests && python train.py')).toEqual([]);
  });

  it('follows cd within the command and looks inside a shell wrapper', () => {
    expect(inferShellFileOps('cd /srv/app && echo ok > status.txt').map((op) => op.path)).toEqual(['/srv/app/status.txt']);
    expect(inferShellFileOps('cd sub && rm x', '/app').map((op) => op.path)).toEqual(['/app/sub/x']);
    expect(inferShellFileOps(`bash -lc "cd /w && echo hi > f.txt"`)).toEqual([{ op: 'create', path: '/w/f.txt', via: 'shell', content: 'hi\n' }]);
    expect(inferShellFileOps('cd "$DIR" && rm x').map((op) => op.path)).toEqual(['x']);
  });

  it('reads apply_patch given through a here-document', () => {
    const ops = inferShellFileOps("apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: new.txt\n+hello\n*** Delete File: old.txt\n*** End Patch\nPATCH", '/repo');
    expect(ops).toEqual([
      { op: 'create', path: '/repo/new.txt', via: 'shell', content: 'hello\n', linesAdded: 1, linesDeleted: 0 },
      { op: 'delete', path: '/repo/old.txt', via: 'shell' },
    ]);
  });
});

describe('parseApplyPatch', () => {
  it('reads add, delete, update and move sections', () => {
    const ops = parseApplyPatch(
      [
        '*** Begin Patch',
        '*** Add File: docs/new.md',
        '+# Title',
        '+',
        '+Body',
        '*** Delete File: old.md',
        '*** Update File: src/a.py',
        '*** Move to: src/b.py',
        '@@ def f():',
        ' def f():',
        '-    return 1',
        '+    return 2',
        '@@',
        '-x = 1',
        '*** End Patch',
      ].join('\n'),
    );
    expect(ops).toEqual([
      { op: 'create', path: 'docs/new.md', content: '# Title\n\nBody\n', linesAdded: 3, linesDeleted: 0 },
      { op: 'delete', path: 'old.md' },
      { op: 'move', path: 'src/b.py', from: 'src/a.py' },
      {
        op: 'edit',
        path: 'src/b.py',
        edits: [
          { oldText: 'def f():\n    return 1', newText: 'def f():\n    return 2' },
          { oldText: 'x = 1', newText: '' },
        ],
        oldText: 'def f():\n    return 1',
        newText: 'def f():\n    return 2',
        diff: '@@ -1,2 +1,2 @@ def f():\n def f():\n-    return 1\n+    return 2\n@@ -1,1 +1,0 @@\n-x = 1',
        linesAdded: 1,
        linesDeleted: 2,
      },
    ]);
  });

  it('returns nothing for text that is not a patch envelope', () => {
    expect(parseApplyPatch('just some text')).toBeUndefined();
    expect(parseApplyPatch('*** Begin Patch\n*** End Patch')).toBeUndefined();
  });
});

describe('robustness', () => {
  it('reads any text without throwing or hanging', () => {
    // A fixed pseudo-random sequence over the characters the reader has rules for.
    const alphabet = ['a', 'b', ' ', '\n', '\t', '"', "'", '\\', '$', '(', ')', '`', '<', '>', '|', '&', ';', '#', '-', '=', '/', '*', '2', 'EOF', 'cat', 'rm', 'mv', 'sed', '-i', 'tee', 'echo', 'printf', '%s'];
    let seed = 12345;
    const next = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed;
    };
    for (let round = 0; round < 3000; round += 1) {
      let text = '';
      const length = next() % 24;
      for (let k = 0; k < length; k += 1) text += alphabet[next() % alphabet.length];
      expect(() => {
        parseShell(text);
        firstCommandWord(text);
        inferShellFileOps(text, '/cwd');
      }).not.toThrow();
    }
  });
});
