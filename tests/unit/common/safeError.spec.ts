import { describe, it, expect } from 'vitest';
import { describeError } from '@common/safeError';

describe('describeError', () => {
  it('should describe an error by its name, code, status and stack frames, never its message', () => {
    const error = Object.assign(new TypeError('Failing row contains (marker phrase)'), { code: '23514', status: 400 });

    const described = describeError(error);

    expect(described).toMatchObject({ name: 'TypeError', code: '23514', status: 400 });
    expect(described.frames.length).toBeGreaterThan(0);
    expect(JSON.stringify(described)).not.toContain('marker phrase');
  });

  it('should describe the causes the same way', () => {
    const error = new Error('outer quotes the prompt', { cause: new RangeError('inner quotes the prompt') });

    const described = describeError(error);

    expect(described.cause?.name).toBe('RangeError');
    expect(JSON.stringify(described)).not.toContain('quotes the prompt');
  });

  it('should describe a thrown non-error by its type only', () => {
    expect(describeError('a string with a marker phrase')).toEqual({ name: 'string', frames: [] });
  });
});
