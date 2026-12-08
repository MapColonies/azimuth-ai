import { describe, it, expect } from 'vitest';
import { AnswerTextFilter } from '@src/answering/answerTextFilter';

/** Feeds the deltas and returns what the client would have received, plus the filter. */
function run(deltas: string[], validIds = [1, 2, 3]): { text: string; filter: AnswerTextFilter; emissions: string[] } {
  const filter = new AnswerTextFilter(new Set(validIds));
  const emissions = deltas.map((delta) => filter.push(delta));
  emissions.push(filter.end());
  return { text: emissions.join(''), filter, emissions };
}

describe('AnswerTextFilter', () => {
  describe('citations', () => {
    it('should record cited ids deduplicated, in order of first citation', () => {
      const { text, filter } = run(['Use POST [2]. The body lists positions [1][2]. See [2] again.']);

      expect(text).toBe('Use POST [2]. The body lists positions [1][2]. See [2] again.');
      expect(filter.citedIds).toEqual([2, 1]);
    });

    it('should drop citations of unknown sources', () => {
      const { text, filter } = run(['Heights come from DTMs [7] and DSMs [3].'], [3]);

      expect(text).toBe('Heights come from DTMs  and DSMs [3].');
      expect(filter.citedIds).toEqual([3]);
    });

    it('should normalize lists of known ids and leave other bracketed numbers alone', () => {
      const { text, filter } = run(['Both work [1, 3]. The bbox is [34, 31].']);

      expect(text).toBe('Both work [1][3]. The bbox is [34, 31].');
      expect(filter.citedIds).toEqual([1, 3]);
    });

    it('should drop made-up ids from a list of citations but keep lists that look like data', () => {
      const { text, filter } = run(['See [2, 7] and [3,6]. The range is [2, 99] and the bbox [34, 31].']);

      expect(text).toBe('See [2] and [3]. The range is [2, 99] and the bbox [34, 31].');
      expect(filter.citedIds).toEqual([2, 3]);
    });

    it('should collapse a citation repeated right after itself, also across deltas and lists', () => {
      const { text, filter } = run(['Done [3][1]', '[1]. Also [1, 1] and [2][9][2] but [2] [2] stays.']);

      expect(text).toBe('Done [3][1]. Also [1] and [2] but [2] [2] stays.');
      expect(filter.citedIds).toEqual([3, 1, 2]);
    });

    it('should not collapse a citation repeated after code', () => {
      const { text } = run(['Call `get` [1]`x`[1].']);

      expect(text).toBe('Call `get` [1]`x`[1].');
    });

    it('should handle a citation split across deltas', () => {
      const { text, filter, emissions } = run(['Send the request [', '1', '] and read', ' it.']);

      expect(text).toBe('Send the request [1] and read it.');
      expect(filter.citedIds).toEqual([1]);
      // the unfinished "[" is held back until it is complete
      expect(emissions[0]).toBe('Send the request ');
    });

    it('should turn lenticular citations, also with a †-suffix, into [n] and record them', () => {
      const { text, filter } = run(['Send POST /points 【2】 with a token 【1】【6】. Errors are listed 【3†L4-L9】 and 【1, 3】.']);

      expect(text).toBe('Send POST /points [2] with a token [1]. Errors are listed [3] and [1][3].');
      expect(filter.citedIds).toEqual([2, 1, 3]);
    });

    it('should hold a lenticular citation split across deltas until it closes', () => {
      const { text, emissions, filter } = run(['Up to 250 points 【', '2†L1', '0-L12】 per request.']);

      expect(emissions.slice(0, 2)).toEqual(['Up to 250 points ', '']);
      expect(text).toBe('Up to 250 points [2] per request.');
      expect(filter.citedIds).toEqual([2]);
    });

    it('should collapse a repeated lenticular citation and leave lenticular data, code and an unclosed bracket alone', () => {
      const { text, filter } = run(['Twice 【1】【1】, data 【34, 31】, code `【2】`, and a stray 【 at the end']);

      expect(text).toBe('Twice [1], data 【34, 31】, code `【2】`, and a stray 【 at the end');
      expect(filter.citedIds).toEqual([1]);
    });

    it('should not touch bracketed numbers inside code', () => {
      const { text, filter } = run(['Example [1]:\n```json\n{"positions": [9]}\n```\nand `arr[5]` [2]']);

      expect(text).toBe('Example [1]:\n```json\n{"positions": [9]}\n```\nand `arr[5]` [2]');
      expect(filter.citedIds).toEqual([1, 2]);
    });

    it('should track a code fence split across deltas', () => {
      const { text } = run(['Run [1]:\n``', '`bash\necho [8]\n``', '`\ndone [9]'], [1]);

      expect(text).toBe('Run [1]:\n```bash\necho [8]\n```\ndone ');
    });
  });

  describe('the not-covered sentinel', () => {
    it('should report notCovered and emit nothing when the answer is only the sentinel', () => {
      const { text, filter } = run(['NOT_', 'COVERED']);

      expect(text).toBe('');
      expect(filter.notCovered).toBe(true);
    });

    it('should recognize a decorated sentinel', () => {
      const { text, filter } = run(['<<NOT_COVERED>>']);

      expect(text).toBe('');
      expect(filter.notCovered).toBe(true);
    });

    it('should remove a sentinel that follows a real answer and keep the answer', () => {
      const { text, filter } = run(['Use the points endpoint [1]. ', 'NOT_COVERED']);

      expect(text).toBe('Use the points endpoint [1]. ');
      expect(filter.notCovered).toBe(false);
    });

    it('should drop whatever the model writes after a leading sentinel', () => {
      const { text, filter } = run(['NOT_COVERED', '\n\nThe docs say nothing [1].']);

      expect(text).toBe('');
      expect(filter.notCovered).toBe(true);
    });

    it('should release text that only looked like the start of the sentinel', () => {
      const { text, filter, emissions } = run(['The answer is NO', 'T what you think.']);

      expect(emissions[0]).toBe('The answer is ');
      expect(text).toBe('The answer is NOT what you think.');
      expect(filter.notCovered).toBe(false);
    });
  });

  describe('the refused and hand-off sentinels', () => {
    it.each([
      ['REFUSED', 'refused'],
      ['HANDOFF', 'handoff'],
      ['NOT_COVERED', 'not_covered'],
    ])('should decide %s as the verdict and emit nothing', (sentinel, verdict) => {
      const { text, filter } = run([sentinel]);

      expect(text).toBe('');
      expect(filter.verdict).toBe(verdict);
    });

    it.each(['REFUSED', 'HANDOFF', 'NOT_COVERED'])(
      'should hold back %s however it is split across deltas, and never emit a piece of it',
      (sentinel) => {
        // every way to cut the word into two and into single characters
        const splits = [
          ...Array.from({ length: sentinel.length - 1 }, (_, index) => [sentinel.slice(0, index + 1), sentinel.slice(index + 1)]),
          [...sentinel],
        ];

        for (const deltas of splits) {
          const { text, filter, emissions } = run(deltas);

          expect(text).toBe('');
          expect(emissions.every((emission) => emission === '')).toBe(true);
          expect(filter.verdict).toBe(sentinel === 'REFUSED' ? 'refused' : sentinel === 'HANDOFF' ? 'handoff' : 'not_covered');
        }
      }
    );

    it('should recognize a decorated or punctuated sentinel, also split inside its decoration', () => {
      expect(run(['**HANDOFF**']).filter.verdict).toBe('handoff');
      expect(run(['`', 'REFUS', 'ED`.']).filter.verdict).toBe('refused');
      expect(run(['<<', 'HAND', 'OFF', '>>']).filter.verdict).toBe('handoff');
      expect(run(['\n  REFUSED\n']).filter.verdict).toBe('refused');
    });

    it('should drop the explanation a model adds after the sentinel', () => {
      const { text, filter } = run(['HANDOFF', ': please ask the team for an API key [1].']);

      expect(text).toBe('');
      expect(filter.verdict).toBe('handoff');
    });

    it('should keep the first verdict when the model names several', () => {
      expect(run(['REFUSED HANDOFF']).filter.verdict).toBe('refused');
    });

    it('should not take a longer word for a sentinel, also when the word is split across deltas', () => {
      for (const deltas of [['ECONNREFUSED is raised'], ['ECONN', 'REFUSED is raised'], ['REFUSED_CONNECTIONS are counted'], ['HANDOFFS are rare']]) {
        const { text, filter } = run(deltas);

        expect(text).toBe(deltas.join(''));
        expect(filter.verdict).toBeUndefined();
      }
    });

    it('should release a held sentinel-like start that turns out to be a longer word', () => {
      const { text, emissions, filter } = run(['REFUSED', '_CONNECTIONS are counted']);

      expect(emissions[0]).toBe('');
      expect(text).toBe('REFUSED_CONNECTIONS are counted');
      expect(filter.verdict).toBeUndefined();
    });

    it('should leave REFUSED and HANDOFF alone in the middle of an answer, but still remove NOT_COVERED there', () => {
      const answer = 'A connection can end in REFUSED when the host rejects it [1]. HANDOFF is not a status.';
      const { text, filter } = run([answer.slice(0, 20), answer.slice(20)]);

      expect(text).toBe(answer);
      expect(filter.verdict).toBeUndefined();
      expect(run(['Use the endpoint [1]. NOT_COVERED']).text).toBe('Use the endpoint [1]. ');
    });

    it('should never show a REFUSED or HANDOFF that ends the answer or has a line of its own, and keep the answer before it', () => {
      for (const word of ['REFUSED', 'HANDOFF']) {
        expect(run([`Use the endpoint [1]. ${word}`]).text).toBe('Use the endpoint [1]. ');
        expect(run(['Use the token [1].', `\n\n${word}`]).text).toBe('Use the token [1].\n\n');
        expect(run([`Use the token [1].\n**${word}**\nMore text [2].`]).text).toBe('Use the token [1].\n\nMore text [2].');
        // split across deltas
        expect(run(['Use the token [1]. ', word.slice(0, 3), `${word.slice(3)}`]).text).toBe('Use the token [1]. ');
        expect(run([`# ${word}`]).filter.verdict).toBeDefined();
      }
    });

    it('should make a trailing or own-line sentinel the verdict when no citation came before it', () => {
      for (const deltas of [
        ['I cannot help with that. ', 'REFUSED'],
        ['\u05E9\u05DC\u05D5\u05DD HANDOFF'],
        ['Sorry.\n\nHANDOFF\n'],
        ['# HANDOFF'],
        ['Sorry', '\n> ', '**REFUSED**'],
      ]) {
        const { filter } = run(deltas);

        expect(filter.verdict).toBe(deltas.join('').includes('HANDOFF') ? 'handoff' : 'refused');
      }
    });

    it('should keep a REFUSED or HANDOFF that is a word inside a sentence, also at the end of an answer', () => {
      for (const answer of ['The status was REFUSED', 'A reply of REFUSED. HANDOFF is a word [1]', 'Ends with the word HANDOFF [1] and goes on']) {
        const { text, filter } = run([answer]);

        expect(text).toBe(answer);
        expect(filter.verdict).toBeUndefined();
      }
    });

    it('should take a bare sentinel word in any case, with quotes, as the verdict, but only when it opens the answer', () => {
      expect(run(['Handoff']).filter.verdict).toBe('handoff');
      expect(run(['handoff.']).filter.verdict).toBe('handoff');
      expect(run(['"HANDOFF"']).filter.verdict).toBe('handoff');
      expect(run(['Refused', '.\n']).filter.verdict).toBe('refused');
      expect(run(['Not_covered']).filter.verdict).toBe('not_covered');

      for (const answer of ['Refused connections are counted in the log [1].', 'handoff is also a word here [1].', 'It was handoff']) {
        const { text, filter } = run([answer]);

        expect(text).toBe(answer);
        expect(filter.verdict).toBeUndefined();
      }
    });

    it('should hold back leading whitespace and markers while the answer could still open with a sentinel', () => {
      const { emissions, filter } = run(['  \n', 'HANDOFF']);

      expect(emissions.every((emission) => emission === '')).toBe(true);
      expect(filter.verdict).toBe('handoff');

      // and release them when the answer turns out to be one
      const answer = run(['\n\n# ', 'Title [1]']);

      expect(answer.text).toBe('\n\n# Title [1]');
      expect(answer.emissions[0]).toBe('');
    });

    it('should decide a sentinel that is flushed by end() while waiting for more text', () => {
      const filter = new AnswerTextFilter(new Set([1]));

      expect(filter.push('HANDOFF')).toBe('');
      expect(filter.verdict).toBeUndefined();
      expect(filter.end()).toBe('');
      expect(filter.verdict).toBe('handoff');
    });

    it('should not take a sentinel inside a real answer for a verdict', () => {
      const { filter } = run(['According to the docs, REFUSED is a DNS status [1].']);

      expect(filter.verdict).toBeUndefined();
    });
  });
});
