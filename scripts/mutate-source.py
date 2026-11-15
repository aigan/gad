#!/usr/bin/env python3
"""Which mistakes in protocol/source.py the tests in test/test_source.py catch.

Each entry of test/support/source-mutants.json replaces one piece of the library's text. This
script applies one entry at a time to a copy of the library in a temporary directory, runs the
copied test file against it, and reports the entry as killed (a test failed), survived (every
test passed) or not run (its text is no longer in the library). The checkout is never written.

    python3 scripts/mutate-source.py                    every entry
    python3 scripts/mutate-source.py --only ID [ID ...]  the entries named
    python3 scripts/mutate-source.py --batch owner       one batch
    python3 scripts/mutate-source.py --out FILE          also write every result as JSON

An entry may carry `class` and `why`, written by whoever judged it: `equivalent`, `invalid`,
`out-of-scope` or `behaviour`. The exit status is 0 when the unmutated tests pass, every entry
marked `control` is killed, the three files read are unchanged at the end, and every entry that was
not killed has a class other than `behaviour`.
"""
import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIBRARY = ROOT / 'protocol' / 'source.py'
TESTS = ROOT / 'test' / 'test_source.py'
REPLAY = ROOT / 'protocol' / 'replay.py'
MUTANTS = ROOT / 'test' / 'support' / 'source-mutants.json'
CLASSES = ('equivalent', 'invalid', 'out-of-scope', 'behaviour')
TIMEOUT_S = 30
# A mutant may loop or start threads without end, on a machine others use: each run of the tests gets
# 1 GiB of address space, which holds some hundred threads, and 30 s of processor time.
CHILD = '''import resource, unittest
resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
resource.setrlimit(resource.RLIMIT_CPU, (30, 30))
unittest.main(module=None, argv=['unittest', 'discover', '-s', 'test', '-p', 'test_source.py'])
'''


def blob(path):
    """The hash `git hash-object` gives the file."""
    data = path.read_bytes()
    return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()


def mutate(text, edits):
    """returns (the mutated text, None) or (None, why the entry cannot run)."""
    for e in edits:
        n = text.count(e['old'])
        nth = e.get('nth')
        if n == 0:
            return None, 'gone'
        if nth is None and n != 1:
            return None, 'ambiguous'
        if nth is not None and nth >= n:
            return None, 'gone'
        at = -1
        for _ in range((nth or 0) + 1):
            at = text.index(e['old'], at + 1)
        text = text[:at] + e['new'] + text[at + len(e['old']):]
    return text, None


def run_tests(root):
    """One run of the copied test file in `root`. returns (passed, failing test names, the run's summary)."""
    try:
        res = subprocess.run([sys.executable, '-B', '-c', CHILD], cwd=root, capture_output=True, text=True, timeout=TIMEOUT_S,
                             env={**os.environ, 'PYTHONDONTWRITEBYTECODE': '1'})
    except subprocess.TimeoutExpired:
        return False, ['(timeout)'], f'no answer in {TIMEOUT_S} s'
    failed = sorted(set(re.findall(r'^(?:FAIL|ERROR): (\S+)', res.stderr, re.M)))
    ran = re.search(r'^Ran (\d+) tests?', res.stderr, re.M)
    lines = res.stderr.strip().splitlines()
    last = f'{ran.group(1) if ran else "?"} tests, {lines[-1] if lines else "no output"}'
    if res.returncode and not failed:
        failed = ['(crash)']
    return res.returncode == 0, failed, last


class Bench:
    """A copy of what the tests read, taken once, and a directory for each mutant made from it."""

    def __init__(self):
        self.dir = Path(tempfile.mkdtemp(prefix='mutate-source-'))
        self.base = self.dir / 'base'
        shutil.copytree(ROOT / 'protocol', self.base / 'protocol', ignore=shutil.ignore_patterns('__pycache__'))
        (self.base / 'test').mkdir()
        shutil.copy(TESTS, self.base / 'test' / 'test_source.py')
        self.text = (self.base / 'protocol' / 'source.py').read_text()

    def make(self, name, text):
        root = self.dir / name
        (root / 'protocol').mkdir(parents=True)
        (root / 'test').mkdir()
        for f in (self.base / 'protocol').iterdir():
            if f.name != 'source.py':
                os.symlink(f, root / 'protocol' / f.name)
        (root / 'protocol' / 'source.py').write_text(text)
        os.symlink(self.base / 'test' / 'test_source.py', root / 'test' / 'test_source.py')
        return root

    def close(self):
        shutil.rmtree(self.dir, ignore_errors=True)


def judge(bench, n, entry, runs):
    """Runs one entry. returns its result: status, the failing tests, and its class when it has one."""
    out = {k: entry[k] for k in ('id', 'batch', 'what', 'class', 'why', 'note', 'control') if k in entry}
    text, problem = mutate(bench.text, entry['edits'])
    if problem is None and text == bench.text:
        problem = 'no-change'
    if problem is None:
        try:
            compile(text, 'source.py', 'exec')
        except SyntaxError:
            problem = 'syntax'
    if problem:
        return {**out, 'status': problem}
    root = bench.make(f'm{n}', text)
    try:
        passed, failed, _ = run_tests(root)
        # A survivor, and a kill that rests on one test, is run again: a test that only sometimes fails kills nothing.
        again = runs - 1 if passed or len(failed) == 1 else 0
        outcomes = [passed] + [run_tests(root)[0] for _ in range(again)]
    finally:
        shutil.rmtree(root, ignore_errors=True)
    if all(outcomes):
        return {**out, 'status': 'survived'}
    if any(outcomes):
        return {**out, 'status': 'flaky', 'failed': failed, 'passed_runs': sum(outcomes), 'runs': len(outcomes)}
    return {**out, 'status': 'timeout' if failed == ['(timeout)'] else 'killed', 'failed': failed}


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--list', type=Path, default=MUTANTS, help='the entries to run')
    ap.add_argument('--only', nargs='+', default=[], metavar='ID')
    ap.add_argument('--batch', action='append', default=[])
    ap.add_argument('--out', type=Path, help='write every result here as JSON')
    ap.add_argument('--jobs', type=int, default=min(8, os.cpu_count() or 2))
    ap.add_argument('--runs', type=int, default=3, help='runs of a survivor, and of a kill by one test')
    args = ap.parse_args()

    entries = json.loads(args.list.read_text())
    ids = [e['id'] for e in entries]
    assert len(ids) == len(set(ids)), 'two entries share an id'
    unknown = set(args.only) - set(ids)
    if unknown:
        sys.exit(f'no such entry: {", ".join(sorted(unknown))}')
    chosen = [e for e in entries if (not args.only or e['id'] in args.only) and (not args.batch or e['batch'] in args.batch)]

    watched = (LIBRARY, TESTS, REPLAY)
    before = {str(p.relative_to(ROOT)): blob(p) for p in watched}
    bench = Bench()
    problems = []
    try:
        passed, failed, last = run_tests(bench.base)
        baseline = last
        print(f'unmutated: {baseline}', flush=True)
        if not passed:
            sys.exit(f'the unmutated tests fail: {", ".join(failed)}')
        with ThreadPoolExecutor(args.jobs) as pool:
            results = list(pool.map(lambda ne: judge(bench, ne[0], ne[1], args.runs), enumerate(chosen)))
    finally:
        bench.close()
    after = {str(p.relative_to(ROOT)): blob(p) for p in watched}
    if after != before:
        problems.append('a file read changed during the run: ' + ', '.join(k for k in before if before[k] != after[k]))

    counts = {}
    for r in results:
        counts.setdefault(r['batch'], Counter())[r['status']] += 1
        cls = r.get('class')
        if cls is not None and cls not in CLASSES:
            problems.append(f'{r["id"]}: no such class {cls}')
        if r.get('control'):
            if r['status'] not in ('killed', 'timeout'):
                problems.append(f'{r["id"]}: a control was not killed ({r["status"]})')
        elif r['status'] not in ('killed', 'timeout'):
            if cls is None:
                problems.append(f'{r["id"]}: {r["status"]}, and not classed')
            elif cls == 'behaviour':
                problems.append(f'{r["id"]}: {r["status"]}, and it changes supported behaviour')
            elif not r.get('why'):
                problems.append(f'{r["id"]}: classed {cls} with no reason')
    for r in results:
        if r['status'] not in ('killed', 'timeout') or r.get('control'):
            continue
        if r.get('class') in ('equivalent', 'invalid'):
            print(f'note: {r["id"]} is classed {r["class"]} and a test fails on it: {", ".join(r["failed"][:3])}')

    statuses = ['killed', 'timeout', 'survived', 'flaky', 'gone', 'ambiguous', 'no-change', 'syntax']
    print(f'{"batch":12}' + ''.join(f'{s:>10}' for s in ['entries'] + statuses))
    for batch, c in counts.items():
        print(f'{batch:12}{sum(c.values()):>10}' + ''.join(f'{c[s]:>10}' for s in statuses))
    for r in results:
        if r['status'] not in ('killed', 'timeout'):
            print(f'{r["status"]:10} {r["id"]:28} {r.get("class", "-"):12} {r["what"][:90]}')
    if args.out:
        args.out.write_text(json.dumps({
            'python': sys.version.split()[0], 'files': before, 'unmutated': baseline, 'runs': args.runs,
            'counts': {b: dict(c) for b, c in counts.items()}, 'entries': results}, indent=1, ensure_ascii=False) + '\n')
    for p in problems:
        print(f'problem: {p}', file=sys.stderr)
    sys.exit(1 if problems else 0)


if __name__ == '__main__':
    main()
