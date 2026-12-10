#!/usr/bin/env node
// start — a listed workflow in one of the owner's repositories, started by the hands App (K105). No dependencies.
//
//   node .harness/tools/start.mjs check [root]          root/hands-start.json is a valid list (hands-check runs it
//                                                       through `hands.mjs control-check`); no file passes
//   node .harness/tools/start.mjs run --name <entry> [--inputs <JSON object>] [--root <dir>]
//                                                       in Actions only (the control repository's hands-start job,
//                                                       with an App token for that one repository): one dispatch
//                                                       of the entry's workflow on the entry's ref, with only the
//                                                       inputs the entry names, each value matching its pattern
//
// Why. A repository can let a workflow run only when the hands App started it (its job checks the sender), for a
// step that must not start from the owner's account, which agents also act through. The control repository's own
// list, `hands-start.json` beside HANDS_KIT_VERSION, says which workflows the App may start and with which inputs;
// it changes only by a reviewed pull request there. Whoever may dispatch hands-start picks an entry's name and the
// values of its inputs: never a repository, a workflow or a ref. The list:
//
//   { "<entry>": { "repo": "<owner>/<name>", "workflow": "<file>.yml", "ref": "<branch>",
//                  "inputs": { "<input>": "^<pattern>$", ... } }, ... }
//
// Each pattern is anchored (^…$) and a value must match it whole; an input the entry does not name is refused, one
// it names but the caller leaves out is not sent (the workflow's default applies). The repository must be the
// control repository's own owner's. The answer is one line, `RESULT: OK started …` or `RESULT: REFUSED …` (exit 1);
// what the started workflow then did is read where it ran, by whoever asked: this job only starts it.

import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ghClient } from './lib.mjs';

export const LIST = 'hands-start.json';
const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const INPUT = /^[A-Za-z_][A-Za-z0-9_-]{0,39}$/;
const REPO = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
const WORKFLOW = /^[A-Za-z0-9_.-]{1,80}\.ya?ml$/;
const REF = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._/-]{1,100}$/;
export const MAX_INPUTS = 10, MAX_VALUE = 200, MAX_ARG = 2000;

/** A list pattern as matched: its own ^…$ plus the tool's own anchors around the whole, so a top-level alternation
 *  (`^a|b$`) still matches only a whole value, never a value that merely starts or ends with one branch. */
export const whole = (p) => new RegExp(`^(?:${p})$`);

/** The problems of a parsed list (an empty array when it is valid). */
export function listProblems(list) {
  if (!list || typeof list !== 'object' || Array.isArray(list)) return [`${LIST}: not a JSON object of entries`];
  const out = [];
  for (const [name, e] of Object.entries(list)) {
    const at = `${LIST}: ${NAME.test(name) ? name : JSON.stringify(name.slice(0, 40))}`;
    if (!NAME.test(name)) out.push(`${at}: an entry's name is lower-case letters, digits and dashes, at most 40`);
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.push(`${at}: not an object`); continue; }
    const extra = Object.keys(e).filter((k) => !['repo', 'workflow', 'ref', 'inputs'].includes(k));
    if (extra.length) out.push(`${at}: unknown key(s) ${extra.join(', ')}`);
    if (typeof e.repo !== 'string' || !REPO.test(e.repo)) out.push(`${at}: repo must be owner/name`);
    if (typeof e.workflow !== 'string' || !WORKFLOW.test(e.workflow)) out.push(`${at}: workflow must be a file name ending .yml or .yaml`);
    if (typeof e.ref !== 'string' || !REF.test(e.ref)) out.push(`${at}: ref must be a branch name`);
    const inputs = e.inputs ?? {};
    if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) { out.push(`${at}: inputs must be an object of patterns`); continue; }
    if (Object.keys(inputs).length > MAX_INPUTS) out.push(`${at}: more than ${MAX_INPUTS} inputs`);
    for (const [k, p] of Object.entries(inputs)) {
      if (!INPUT.test(k)) out.push(`${at}: input ${JSON.stringify(k.slice(0, 40))} is not an input name`);
      if (typeof p !== 'string' || !p.startsWith('^') || !p.endsWith('$') || p.endsWith('\\$')) { out.push(`${at}: input ${k}: the pattern must be a string anchored ^…$`); continue; }
      // compiled alone too: an unbalanced ")" could otherwise close the tool's own wrapper group (^a)|(b$)
      try { new RegExp(p); whole(p); } catch { out.push(`${at}: input ${k}: the pattern does not compile`); }
    }
  }
  return out;
}

/** Read and check root/hands-start.json: `{ list, problems }`; no file is `{ list: null, problems: [] }`. */
export function readList(root) {
  const f = join(root, LIST);
  if (!existsSync(f)) return { list: null, problems: [] };
  let list;
  try { list = JSON.parse(readFileSync(f, 'utf8')); } catch (e) { return { list: null, problems: [`${LIST}: not JSON (${e.message})`] }; }
  return { list, problems: listProblems(list) };
}

/**
 * The one dispatch an ask may make, or why not: `{ call: { repo, workflow, body } }` or `{ refused }`.
 * `owner` is the control repository's owner; `inputs` the caller's object (values strings, numbers or booleans).
 */
export function plan(list, { name, inputs = {}, owner }) {
  if (!list) return { refused: `no ${LIST} in the control repository: nothing may be started` };
  if (typeof name !== 'string' || !NAME.test(name)) return { refused: 'the entry name is not a name' };
  if (!Object.hasOwn(list, name)) return { refused: `${name} is not on ${LIST}` };
  const e = list[name];
  if (!owner || e.repo.split('/')[0].toLowerCase() !== String(owner).toLowerCase()) return { refused: `${name}: ${e.repo} is not this owner's repository` };
  if (!inputs || typeof inputs !== 'object' || Array.isArray(inputs)) return { refused: 'the inputs must be a JSON object' };
  const allowed = e.inputs ?? {}, sent = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (!Object.hasOwn(allowed, k)) return { refused: `${name} takes no input ${INPUT.test(k) ? k : JSON.stringify(k.slice(0, 40))}` };
    if (!['string', 'number', 'boolean'].includes(typeof v)) return { refused: `${name}: input ${k} must be a plain value` };
    const s = String(v);
    if (s.length > MAX_VALUE || !whole(allowed[k]).test(s)) return { refused: `${name}: input ${k} does not match ${allowed[k]}` };
    sent[k] = s;
  }
  return { call: { repo: e.repo, workflow: e.workflow, body: { ref: e.ref, inputs: sent } } };
}

/** Start it: one POST, sent once (a write, K075). Returns the RESULT line. */
export async function run(call, list, ask) {
  const p = plan(list, ask);
  if (p.refused) return { ok: false, line: `RESULT: REFUSED ${p.refused}; nothing was started` };
  const { repo, workflow, body } = p.call;
  await call('POST', `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, body);
  const shown = Object.entries(body.inputs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  return { ok: true, line: `RESULT: OK started ${workflow} on ${repo}@${body.ref} (${ask.name}${shown ? `; ${shown}` : ''})` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const [cmd] = argv;
  try {
    if (cmd === 'check') {
      const root = resolve(argv[1] && !argv[1].startsWith('--') ? argv[1] : '.');
      const { list, problems } = readList(root);
      for (const p of problems) console.log(`start: FAIL ${p}`);
      if (problems.length) process.exit(1);
      console.log(list ? `start: ${LIST} lists ${Object.keys(list).length} workflow(s)` : `start: no ${LIST}; nothing may be started`);
    } else if (cmd === 'run') {
      const { list, problems } = readList(resolve(opt('--root') || '.'));
      const text = opt('--inputs') ?? '{}';
      let inputs, line, ok = false;
      if (problems.length) line = `RESULT: REFUSED ${problems[0]}; nothing was started`;
      else if (text.length > MAX_ARG) line = 'RESULT: REFUSED the inputs are too long; nothing was started';
      else {
        try { inputs = JSON.parse(text || '{}'); } catch { inputs = undefined; }
        if (inputs === undefined) line = 'RESULT: REFUSED the inputs are not JSON; nothing was started';
        else ({ ok, line } = await run(ghClient('harness-start'), list, { name: opt('--name'), inputs, owner: process.env.GITHUB_REPOSITORY_OWNER }));
      }
      console.log(line);
      if (!ok) process.exit(1);
    } else { console.error('usage: start.mjs check [root] | run --name <entry> [--inputs <JSON>] [--root <dir>]'); process.exit(2); }
  } catch (e) { console.log(`RESULT: FAILED ${String(e.message).replace(/\s+/g, ' ').slice(0, 300)}`); process.exit(1); }
}
