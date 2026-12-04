#!/usr/bin/env node
// impossible — what an agent tried and failed, kept to be tried again when a new model arrives (K092,
// roadmap#244 stage 8). No dependencies, no network.
//
//   node .harness/tools/impossible.mjs check [--root <dir>]            the entries are well formed
//   node .harness/tools/impossible.mjs due --model <id> [--root <dir>] [--json]
//                                    the entries not yet tried on <id>: run when a new model arrives
//
// The project's `.harness/impossible.json` (project-owned; a list, or { "entries": [...] }), one entry per task:
//   { "id": "B15", "task": "what was asked, enough to run it again", "check": "what decides pass or fail",
//     "tried": [{ "model": "<model id>", "on": "YYYY-MM-DD", "result": "failed" | "passed", "note": "…" }] }
// An entry stays while its newest try failed; one that passes is kept with that try, as the record of which
// model first did it. The event that re-runs the list is a new model in `.harness/models.md`, never a clock.

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plainFail } from './lib.mjs';

export const FILE = '.harness/impossible.json';
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The entries of an impossible list's text, and the problems that stop one being used. */
export function entriesOf(text) {
  let raw;
  try { raw = JSON.parse(text); } catch (e) { return { entries: [], problems: [`${FILE} is not JSON: ${e.message}`] }; }
  const list = Array.isArray(raw) ? raw : raw?.entries;
  if (!Array.isArray(list)) return { entries: [], problems: [`${FILE} holds no list of entries`] };
  const entries = [], problems = [], seen = new Set();
  for (const e of list) {
    const id = e?.id;
    if (typeof id !== 'string' || !/^[A-Za-z][\w.-]*$/.test(id)) { problems.push(`an entry has no plain id (${JSON.stringify(id)})`); continue; }
    if (seen.has(id)) problems.push(`entry ${id} is named twice`);
    seen.add(id);
    for (const k of ['task', 'check']) if (typeof e[k] !== 'string' || !e[k].trim()) problems.push(`entry ${id} has no ${k}`);
    if (!Array.isArray(e.tried) || !e.tried.length) { problems.push(`entry ${id} has no try: an entry is something an agent tried and failed`); continue; }
    for (const t of e.tried) {
      if (typeof t?.model !== 'string' || !t.model.trim()) problems.push(`entry ${id}: a try names no model`);
      if (typeof t?.on !== 'string' || !DAY.test(t.on)) problems.push(`entry ${id}: a try has no day (YYYY-MM-DD)`);
      if (t?.result !== 'failed' && t?.result !== 'passed') problems.push(`entry ${id}: a try's result is failed or passed`);
    }
    if (!e.tried.some((t) => t?.result === 'failed')) problems.push(`entry ${id} never failed: it does not belong on the list`);
    entries.push(e);
  }
  return { entries, problems };
}

/** The entries still open (newest try failed) that were never tried on `model`. */
export function due(entries, model) {
  return entries.filter((e) => {
    const last = [...e.tried].sort((a, b) => String(a.on).localeCompare(String(b.on))).at(-1);
    return last?.result === 'failed' && !e.tried.some((t) => t.model === model);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const root = resolve(opt('--root') || '.');
  const fail = (line) => { plainFail('impossible', line); process.exit(1); };
  const cmd = argv[0];
  if (cmd !== 'check' && cmd !== 'due') fail('usage: impossible.mjs check|due [--model <id>] [--root <dir>] [--json]');
  if (!existsSync(join(root, FILE))) fail(`${FILE} does not exist: write what an agent tried and failed (id, task, check, tried)`);
  const { entries, problems } = entriesOf(readFileSync(join(root, FILE), 'utf8'));
  if (problems.length) fail(problems.join('; '));
  if (cmd === 'check') { console.log(`impossible: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}, each with its task, its check and its tries`); process.exit(0); }
  const model = opt('--model');
  if (!model) fail('due needs --model <id>: the new model to try them on');
  const d = due(entries, model);
  if (argv.includes('--json')) { console.log(JSON.stringify(d)); process.exit(0); }
  console.log(d.length ? `impossible: ${d.length} of ${entries.length} to try on ${model}:\n${d.map((e) => `- ${e.id}: ${e.task} (passes when: ${e.check})`).join('\n')}` : `impossible: nothing open is untried on ${model}`);
}
