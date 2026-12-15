import { readFile, rename, writeFile } from 'node:fs/promises';

type Verdict = 'correct' | 'partial' | 'incorrect';

/** One row of the grading sheet: what the human reads, then the two columns they fill in. */
interface SheetRow {
  id: string;
  kind: string;
  /** `not_covered`: scored from `outcome`, no verdict needed. Empty in a sheet written before the column existed, which means `answer`. */
  expected: string;
  language: string;
  question: string;
  answer: string;
  /** "[1] Title (url)" lines. */
  citations: string;
  outcome: string;
  /** What a correct answer has to say, one per line. */
  answerPoints: string;
  /** Filled in by the human: correct, partial or incorrect (y / p / n work too). Empty until graded. */
  verdict: string;
  notes: string;
  /** Filled in by the optional LLM judge; never counted as the human verdict. */
  judgeVerdict: string;
  judgeReason: string;
}

const COLUMNS: (keyof SheetRow)[] = [
  'id',
  'kind',
  'expected',
  'language',
  'question',
  'answer',
  'citations',
  'outcome',
  'answerPoints',
  'verdict',
  'notes',
  'judgeVerdict',
  'judgeReason',
];

type SheetFormat = 'csv' | 'jsonl';

function formatOf(file: string): SheetFormat {
  return file.toLowerCase().endsWith('.jsonl') ? 'jsonl' : 'csv';
}

/** Cells that a spreadsheet would evaluate as a formula (the text is untrusted: user questions, LLM answers) get a leading apostrophe. */
const FORMULA_START = /^'?[=+\-@\t\r]/;
const FORMULA_ESCAPED = /^'('?[=+\-@\t\r])/;

function csvCell(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** RFC 4180: quoted cells, doubled quotes, line breaks inside quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const input = text.startsWith('﻿') ? text.slice(1) : text;
  for (let index = 0; index < input.length; index++) {
    const char = input.charAt(index);
    if (quoted) {
      if (char === '"' && input.charAt(index + 1) === '"') {
        cell += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(cell);
      cell = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && input.charAt(index + 1) === '\n') {
        index++;
      }
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += char;
    }
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((entry) => entry.some((value) => value !== ''));
}

function serialize(rows: readonly SheetRow[], format: SheetFormat): string {
  if (format === 'jsonl') {
    return rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length > 0 ? '\n' : '');
  }
  const lines = [COLUMNS.join(','), ...rows.map((row) => COLUMNS.map((column) => csvCell(row[column])).join(','))];
  return `${lines.join('\n')}\n`;
}

function parseSheet(text: string, format: SheetFormat): SheetRow[] {
  if (format === 'jsonl') {
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '')
      .map((line) => complete(JSON.parse(line) as Partial<Record<keyof SheetRow, unknown>>));
  }
  const [header = [], ...body] = parseCsv(text);
  return body.map((cells) =>
    complete(Object.fromEntries(header.map((name, index) => [name.trim(), (cells[index] ?? '').replace(FORMULA_ESCAPED, '$1')])))
  );
}

/** A row with every column present, so a hand-edited sheet with missing columns still reads. */
function complete(partial: Partial<Record<keyof SheetRow, unknown>>): SheetRow {
  return Object.fromEntries(COLUMNS.map((column) => [column, typeof partial[column] === 'string' ? partial[column] : ''])) as unknown as SheetRow;
}

async function readSheet(file: string): Promise<SheetRow[]> {
  return parseSheet(await readFile(file, 'utf-8'), formatOf(file));
}

async function writeSheet(file: string, rows: readonly SheetRow[]): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, serialize(rows, formatOf(file)), 'utf-8');
  await rename(temporary, file);
}

const REGRADE_NOTE = '(the answer changed since it was graded: grade it again)';

function sameAnswer(left: SheetRow, right: SheetRow): boolean {
  const normalize = (text: string): string => text.replace(/\r\n/g, '\n').trim();
  return left.outcome === right.outcome && normalize(left.answer) === normalize(right.answer);
}

/**
 * Carries the human's verdicts and notes of an earlier sheet over to freshly built rows (matched by id), so regenerating the sheet
 * after a resumed run never loses grading work. A row whose answer changed (an errored item that was retried) is a different answer
 * than the one that was graded: its verdict is cleared, and the old notes are kept behind a marker so nothing the human wrote is lost.
 */
function mergeHumanColumns(fresh: readonly SheetRow[], previous: readonly SheetRow[]): SheetRow[] {
  const byId = new Map(previous.map((row) => [row.id, row]));
  return fresh.map((row) => {
    const old = byId.get(row.id);
    if (old === undefined) {
      return row;
    }
    if (sameAnswer(row, old)) {
      return { ...row, verdict: old.verdict, notes: old.notes };
    }
    const graded = old.verdict.trim() !== '' || old.notes.trim() !== '';
    const earlier = old.notes.replace(REGRADE_NOTE, '').trim();
    return graded ? { ...row, notes: [REGRADE_NOTE, earlier].filter((part) => part !== '').join(' ') } : row;
  });
}

/** `correct`/`y`/`yes`/`1`, `partial`/`p`, `incorrect`/`n`/`no`/`0`/`wrong`; anything else (including empty) is `undefined`. */
function normalizeVerdict(value: string): Verdict | undefined {
  switch (value.trim().toLowerCase()) {
    case 'correct':
    case 'y':
    case 'yes':
    case '1':
      return 'correct';
    case 'partial':
    case 'p':
      return 'partial';
    case 'incorrect':
    case 'wrong':
    case 'n':
    case 'no':
    case '0':
      return 'incorrect';
    default:
      return undefined;
  }
}

export { COLUMNS, readSheet, writeSheet, parseSheet, serialize, mergeHumanColumns, normalizeVerdict, formatOf, parseCsv };
export type { SheetRow, SheetFormat, Verdict };
