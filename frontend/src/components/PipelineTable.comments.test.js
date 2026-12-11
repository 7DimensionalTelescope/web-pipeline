/**
 * Comment timestamps (auth-06): a stored datetime that is not a date must not
 * throw during render, or the whole Status tab falls to the error boundary for
 * every viewer of that row.
 */

import { formatCommentDatetime } from './PipelineTable';

// axios v1 ships ESM, which the CRA jest transform will not parse.
jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

test('a stored value that is not a date is shown as written', () => {
  expect(() => formatCommentDatetime('not-a-date')).not.toThrow();
  expect(formatCommentDatetime('not-a-date')).toBe('not-a-date');
});

test('the server stamp and the old client stamp both format', () => {
  for (const stamp of ['2026-12-11T03:04:05.123Z', '2025-01-01T00:00:00Z']) {
    expect(formatCommentDatetime(stamp)).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  }
});
