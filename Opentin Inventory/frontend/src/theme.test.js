import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

it('keeps semantic CSS variable references syntactically valid', () => {
  const directory = resolve(process.cwd(), 'src');
  const invalid = readdirSync(directory).filter(name => name.endsWith('.css')).flatMap(name =>
    readFileSync(resolve(directory, name), 'utf8').split('\n').flatMap((line, index) =>
      /var\(--[^\s:;)]*var\(/.test(line) ? [`${name}:${index + 1}`] : []));
  expect(invalid).toEqual([]);
});
