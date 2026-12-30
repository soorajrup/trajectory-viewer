import { describe, expect, it } from 'vitest';

import { resultFromHarbor, verifierDigest } from '../src/index';

describe('resultFromHarbor', () => {
  it('reads reward, exception and whether the verifier ran', () => {
    expect(resultFromHarbor({ verifier_result: { rewards: { reward: 1 } }, exception_info: null })).toEqual({
      reward: { reward: 1 },
      exceptionType: null,
      exceptionMessage: null,
      verifierRan: true,
    });
    expect(
      resultFromHarbor({ verifier_result: null, exception_info: { exception_type: 'AgentTimeoutError', exception_message: 'too slow' } }),
    ).toEqual({ reward: null, exceptionType: 'AgentTimeoutError', exceptionMessage: 'too slow', verifierRan: false });
    expect(resultFromHarbor(null)).toBeUndefined();
    expect(resultFromHarbor({})).toEqual({ reward: null, exceptionType: null, exceptionMessage: null, verifierRan: false });
  });
});

describe('verifierDigest', () => {
  const ctrf = JSON.stringify({
    results: {
      summary: { tests: 3, passed: 1, failed: 2 },
      tests: [
        { name: 'test_a', status: 'passed' },
        { name: 'test_b', status: 'failed', message: '\nAssertionError: wrong\nmore' },
        { name: 'test_c', status: 'failed' },
      ],
    },
  });

  it('lists failed tests from structured results, ignoring the noisy log', () => {
    expect(verifierDigest({ stdout: 'Hit:1 http://deb.debian.org\nReading package lists...', ctrf })).toBe(
      'Verifier tests: 2 failed, 1 passed of 3\nFAILED test_b - AssertionError: wrong\nFAILED test_c',
    );
  });

  it('falls back to the last lines of the log', () => {
    const stdout = ['setup 1', 'setup 2', '', 'a', 'b', 'c', 'd', '1 failed, 2 passed in 0.10s', ''].join('\n');
    expect(verifierDigest({ stdout, ctrf: null })).toBe('a\nb\nc\nd\n1 failed, 2 passed in 0.10s');
    expect(verifierDigest({ stdout, ctrf: 'not json' })).toBe('a\nb\nc\nd\n1 failed, 2 passed in 0.10s');
    expect(verifierDigest({ stdout, ctrf: '{"results":{}}' })).toBe('a\nb\nc\nd\n1 failed, 2 passed in 0.10s');
  });

  it('has nothing to say when there is no output', () => {
    expect(verifierDigest(null)).toBeUndefined();
    expect(verifierDigest({ stdout: null, ctrf: null })).toBeUndefined();
    expect(verifierDigest({ stdout: '  \n', ctrf: null })).toBeUndefined();
  });
});
