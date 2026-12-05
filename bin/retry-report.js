#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { evaluateBatch, formatReport } from '../src/index.js';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseArgs(argv) {
  const args = { json: false, inputPath: null, now: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--now') args.now = argv[++i];
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (!arg.startsWith('--')) args.inputPath = arg;
  }
  return args;
}

function printHelp() {
  console.log(`用法:
  node bin/retry-report.js [cases.json] [--json] [--now <ISO时间>]
  echo '{"cases":[...]}' | node bin/retry-report.js --json

输入可以是用例数组，或 { "options": { "now": ..., "policy": {...} }, "cases": [...] }。
本工具只做内存判定，不连接任何数据库。`);
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  printHelp();
  process.exit(0);
}

let rawText;
if (args.inputPath) {
  rawText = await readFile(args.inputPath, 'utf8');
} else if (!process.stdin.isTTY) {
  rawText = await readStdin();
} else {
  printHelp();
  process.exit(1);
}

let payload;
try {
  payload = JSON.parse(rawText);
} catch (error) {
  console.error(`输入 JSON 解析失败: ${error.message}`);
  process.exit(2);
}

const cases = Array.isArray(payload) ? payload : payload.cases ?? [];
const options = {
  now: args.now ?? (Array.isArray(payload) ? undefined : payload.options?.now),
  policy: Array.isArray(payload) ? undefined : payload.options?.policy,
};

const report = evaluateBatch(cases, options);
process.stdout.write(args.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
