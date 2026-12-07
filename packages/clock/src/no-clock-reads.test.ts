import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * No package reads the time except through `@birtalanrobert/clock`.
 *
 * A search rather than a convention, because the failure it prevents is
 * silent: one forgotten `new Date()` is a session that expires on the machine's
 * clock while every other one follows the product's, and nothing says so until
 * a test that fixed the time passes for the wrong reason. Tests and migrations
 * are not searched: a test may build its fixtures however it likes, and a
 * published migration is never edited.
 */
const packagesRoot = join(__dirname, '..', '..');

/** The only places a pattern may appear, each with the reason. */
const ALLOWED: Record<string, readonly string[]> = {
  // The machine's clock, the monotonic reading and real time are defined here.
  machineClock: [join('clock', 'src', 'time.ts')],
  // The column default kept for rows written by something other than the ORM.
  sqlClock: [join('database', 'src', 'timestamps.ts')],
};

function sourceFiles(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) {
      if (entry === 'migrations' || entry === 'node_modules' || entry === '__tests__') continue;
      found.push(...sourceFiles(path));
    } else if (
      entry.endsWith('.ts') &&
      !/\.(test|spec)\.ts$/.test(entry) &&
      !entry.endsWith('.d.ts')
    ) {
      found.push(path);
    }
  }
  return found;
}

/** The code with comments removed, keeping line numbers. */
function withoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** The contents of string and template literals, where SQL lives. */
function literals(code: string): string[] {
  return [...code.matchAll(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)].map(
    (match) => match[0],
  );
}

const files = readdirSync(packagesRoot)
  .filter((name) => statSync(join(packagesRoot, name, 'src'), { throwIfNoEntry: false }))
  .flatMap((name) => sourceFiles(join(packagesRoot, name, 'src')));

const allowed = (kind: keyof typeof ALLOWED, file: string) =>
  ALLOWED[kind]!.some((suffix) => file.endsWith(sep + suffix));

describe('reading the time', () => {
  it('searches a meaningful number of files', () => {
    // Guards the search itself: a wrong path would find nothing and pass.
    expect(files.length).toBeGreaterThan(200);
  });

  it('happens through the clock package and nowhere else', () => {
    const offenders: string[] = [];

    for (const file of files) {
      if (allowed('machineClock', file)) continue;
      const lines = withoutComments(readFileSync(file, 'utf8')).split('\n');

      lines.forEach((line, index) => {
        if (/Date\.now\(\)|new Date\(\s*\)|performance\.now\(\)/.test(line)) {
          offenders.push(`${relative(packagesRoot, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });

  it('never leaves a row’s time to the database', () => {
    const offenders: string[] = [];

    for (const file of files) {
      const code = withoutComments(readFileSync(file, 'utf8'));

      // TypeORM's own date columns are filled by PostgreSQL's clock.
      if (/@(CreateDateColumn|UpdateDateColumn)\b/.test(code)) {
        offenders.push(`${relative(packagesRoot, file)}: a TypeORM date column`);
      }

      if (allowed('sqlClock', file)) continue;
      for (const literal of literals(code)) {
        if (
          /\bnow\(\)|current_timestamp|clock_timestamp\(\)|statement_timestamp\(\)/i.test(literal)
        ) {
          offenders.push(`${relative(packagesRoot, file)}: ${literal.slice(0, 80)}`);
        }
      }
    }

    expect(offenders).toEqual([]);
  });
});
