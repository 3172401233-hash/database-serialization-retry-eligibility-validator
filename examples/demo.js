import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { evaluateBatch, formatReport } from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const inputPath = path.join(here, 'cases.json');
const payload = JSON.parse(await readFile(inputPath, 'utf8'));

const report = evaluateBatch(payload.cases, {
  now: payload.options?.now,
  policy: payload.options?.policy,
  rng: () => 0.5,
});

console.log(formatReport(report));
console.log('JSON 摘要:');
console.log(JSON.stringify(report.summary, null, 2));
