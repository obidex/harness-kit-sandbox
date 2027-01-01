#!/usr/bin/env node
// principles — holds docs/PRODUCT.md, docs/DESIGN.md and docs/SECURITY.md to one shape (K129, principles.md).
//   node .harness/tools/principles.mjs check [--root .] [--dir docs] [--rules CLAUDE.md,AGENTS.md]
// Exit 0 the three hold, 1 something does not (one line each), 2 usage. No network, no dependencies.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 6144;
export const COPIED = 12;
export const SHAPE = {
  'PRODUCT.md': ['Who it is for', 'What it must do', 'What it is not', 'How we know'],
  'DESIGN.md': ['Principles', 'Patterns', 'Words', 'Not allowed'],
  'SECURITY.md': ['What we protect', 'Who could harm it', 'Threats', 'When something is wrong'],
};
const words = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ');

/** What is wrong with one file. `exists` answers for a link target relative to the file; `rules` are rulebook texts. */
export function problems(name, text, { exists = () => true, rules = [] } = {}) {
  const out = [];
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BYTES) out.push(`${bytes} bytes, over ${MAX_BYTES}`);
  const parts = [...text.matchAll(/^## +(.+?)\s*$/gm)].map((m, i, all) => ({ h: m[1], body: text.slice(m.index + m[0].length, all[i + 1]?.index).trim() }));
  const got = parts.map((p) => p.h).filter((h) => SHAPE[name].includes(h));
  if (got.join('|') !== SHAPE[name].join('|')) out.push(`headings are "${got.join(', ') || 'none'}", not "${SHAPE[name].join(', ')}" once each, in that order`);
  for (const p of parts) if (SHAPE[name].includes(p.h) && !p.body) out.push(`"${p.h}" is empty`);
  const prose = text.replace(/`[^`\n]*`/g, '').replace(/<!--[\s\S]*?-->/g, '');
  for (const m of prose.matchAll(/<(?!https?:)([a-z][^<>\n]* [^<>\n]*)>/gi)) out.push(`a placeholder is left: <${m[1].slice(0, 40)}>`);
  for (const m of prose.matchAll(/\]\(\s*<?([^)\s>]+)/g)) {
    if (/^([a-z][a-z0-9+.-]*:|#)/i.test(m[1])) continue;
    if (!exists(m[1].split(/[?#]/)[0])) out.push(`the link ${m[1]} leads nowhere`);
  }
  if (name === 'SECURITY.md') {
    const lines = (parts.find((p) => p.h === 'Threats')?.body || '').split('\n').filter((l) => /^\s*\|/.test(l));
    const cells = (l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
    if (!lines.length || cells(lines[0]).join('|') !== 'Threat|Guard|Proof|Left open') out.push('"Threats" has no table "Threat | Guard | Proof | Left open"');
    else {
      const rows = lines.slice(2).map(cells);
      if (rows.length < 3) out.push(`${rows.length} threats, fewer than 3`);
      for (const r of rows) if (r.length !== 4 || r.some((c) => !c)) out.push(`the threat "${(r[0] || '?').slice(0, 50)}" has an empty or missing cell`);
    }
  }
  const mine = words(text);
  for (const [file, rule] of rules) {
    const w = words(rule), seen = new Set();
    for (let i = 0; i + COPIED <= w.length; i++) seen.add(w.slice(i, i + COPIED).join(' '));
    const i = mine.findIndex((_, k) => k + COPIED <= mine.length && seen.has(mine.slice(k, k + COPIED).join(' ')));
    if (i >= 0) out.push(`repeats ${file}: "${mine.slice(i, i + COPIED).join(' ')}": link to it instead`);
  }
  return out;
}

export function main(argv, log = console.log) {
  const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
  if (argv[0] !== 'check') { console.error('usage: principles.mjs check [--root .] [--dir docs] [--rules CLAUDE.md,AGENTS.md]'); return 2; }
  const root = resolve(opt('--root', '.')), dir = opt('--dir', 'docs');
  const rules = opt('--rules', 'CLAUDE.md,AGENTS.md').split(',').filter((f) => existsSync(join(root, f))).map((f) => [f, readFileSync(join(root, f), 'utf8')]);
  let bad = 0;
  for (const name of Object.keys(SHAPE)) {
    const file = join(root, dir, name);
    const p = existsSync(file) ? problems(name, readFileSync(file, 'utf8'), { rules, exists: (l) => existsSync(l.startsWith('/') ? join(root, l) : join(dirname(file), decodeURI(l))) }) : ['missing'];
    for (const l of p) log(`principles: ${dir}/${name}: ${l}`);
    bad += p.length;
  }
  log(bad ? `PRINCIPLES: ${bad} to fix` : 'PRINCIPLES: OK');
  return bad ? 1 : 0;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
