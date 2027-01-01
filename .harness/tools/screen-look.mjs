#!/usr/bin/env node
// screen-look — a look at every finished screen before release (K134, .harness/screen-look.md). No
// dependencies of its own: `shoot` uses the Playwright the project already has.
//
//   node screen-look.mjs shoot --base http://127.0.0.1:4321 --page / --page /ar/ [--press /cart::button.buy]
//        [--state signed-in.json] --out .look            390 px and 1280 px pictures; a pressed button at 0.5 s
//   node screen-look.mjs prompt --about "<one sentence on the product>" --dir .look
//        the whole brief for the fresh reviewer: the pictures, the sentence and the questions, nothing else
//   node screen-look.mjs result --answers answers.txt --sha <head> [--round 1|2] [--fixed N]
//        reads the reviewer's answers and prints the `Look:` line for the pull request
//   node screen-look.mjs count [--root <dir>] [--base <ref>] [--head <ref>]
//        distinct text sizes, corner sizes and hard-coded colours in the profile's screen files
//   node screen-look.mjs tally --repo owner/name --since YYYY-MM-DD      what the looks caught (needs GH_TOKEN)

import { readFileSync, readdirSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ghClient, ghPages } from './lib.mjs';

export const QUESTIONS = [
  'Is the main action of each screen clear at a glance?',
  'Does every action appear only once on a screen?',
  'Is the screen free of a box inside a box?',
  'Is there no text that only explains a control or repeats its neighbour?',
  'Is every sentence true today (nothing promised, dated or left over)?',
  'Do buttons, corners and the accent colour match the other screens?',
  'Is it free of a stray "?", placeholder text and builder words (test, todo, sample, internal names)?',
  'Is nothing cut off, covered, or wrapped so that one word sits alone?',
  'Do rows and columns line up?',
  'With the logo covered, is this still clearly this product?',
  'In the picture taken just after a press, does the pressed thing show it is working? (n/a without such a picture)',
];
export const ROUNDS = 2;
export const WIDTHS = [{ name: 'phone', width: 390, height: 844 }, { name: 'desktop', width: 1280, height: 800 }];

// --- the reviewer -----------------------------------------------------------------------------------
export function prompt(about, pictures) {
  return [
    'You are looking at pictures of finished screens. You have not seen the code, and you will not: judge only what the pictures show.',
    `The product: ${about}`,
    'Pictures (open each one):',
    ...pictures.map((p) => `- ${p}`),
    'Answer every question with one line, "Q<n>: yes", "Q<n>: no — <picture>: <where on it, what>" (one line, several places separated by ";"), or "Q<n>: n/a — <why>". "yes" is good. Nothing else: no advice, no praise.',
    ...QUESTIONS.map((q, i) => `Q${i + 1}. ${q}`),
  ].join('\n');
}

/** The reviewer's answers (pure). Returns { noes: [{ q, where }], problems: [why] }. */
export function answers(text) {
  const got = new Map(), problems = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:[-*]\s+)?\**Q(\d{1,2})\**\s*[:.]\**\s*(yes|no|n\/a)\b\**\s*(?:[—–:,-]+\s*)?(.*)$/i);
    if (!m) continue;
    const q = Number(m[1]);
    if (q < 1 || q > QUESTIONS.length) continue;
    const a = m[2].toLowerCase(), where = m[3].trim();
    // two answers to one question: the "no" stands
    if (got.get(q)?.a !== 'no') got.set(q, { a, where });
  }
  for (let q = 1; q <= QUESTIONS.length; q++) {
    const g = got.get(q);
    if (!g) problems.push(`Q${q} has no answer`);
    else if (g.a === 'no' && !g.where) problems.push(`Q${q} says no without saying where`);
    else if (g.a === 'yes' && !/^[.!]?$/.test(g.where)) problems.push(`Q${q} says yes and then more: it is a plain yes, or a no with where`);
    else if (g.a === 'n/a' && q !== QUESTIONS.length) problems.push(`Q${q} cannot be n/a`);
  }
  const noes = [...got].filter(([, g]) => g.a === 'no').map(([q, g]) => ({ q, where: g.where })).sort((a, b) => a.q - b.q);
  return { noes, problems };
}

export function lookLine({ sha, noes, round = 1, fixed = 0 }) {
  return `Look: ${String(sha).slice(0, 7)} ${noes ? 'HOLD' : 'PASS'} (round ${round}, ${noes} no, ${fixed} fixed)`;
}

// --- which files are screens ------------------------------------------------------------------------
/** A profile path pattern as a regular expression: `**` any depth, `*` within a folder. */
export function glob(pattern) {
  const body = String(pattern).split(/(\*\*\/|\*\*|\*)/).map((p) => (p === '**/' ? '(?:.*/)?' : p === '**' ? '.*' : p === '*' ? '[^/]*' : p.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${body}$`);
}
const NOT_A_SCREEN = /(^|\/)(tests?|__tests__|e2e|fixtures)\/|\.(test|spec)\.[cm]?[jt]sx?$/;
export const isScreen = (file, paths) => !NOT_A_SCREEN.test(file) && (paths || []).some((p) => glob(p).test(file));

// --- the style count --------------------------------------------------------------------------------
export const KINDS = [['text', 'text sizes'], ['corner', 'corner sizes'], ['colour', 'hard-coded colours']];
const STYLED = /\.(css|scss|sass|less|astro|vue|svelte|html|[cm]?[jt]sx?)$/;
/** The distinct values of one file (a heuristic, the same on both sides of a comparison). */
export function styleValues(source, into = { text: new Set(), corner: new Set(), colour: new Set() }) {
  const src = String(source || '').replace(/\/\*[\s\S]*?\*\//g, ' ');
  const norm = (v) => v.trim().toLowerCase().replace(/\s*!important$/, '').replace(/\s+/g, ' ');
  for (const [kind, re] of [['text', /(?<![\w-])(?:font-size|fontSize)\s*:\s*['"]?([^;'"}\n,]+)/g], ['corner', /(?<![\w-])(?:border(?:-[a-z]+){0,2}-radius|borderRadius)\s*:\s*['"]?([^;'"}\n,]+)/g]]) {
    for (const m of src.matchAll(re)) { const v = norm(m[1]); if (v && !/^(inherit|initial|unset|0|var\(.*\))$/.test(v)) into[kind].add(v); }
  }
  // utility classes (Tailwind's names)
  for (const m of src.matchAll(/(?<![\w-])text-(xs|sm|base|lg|[2-9]?xl|\[\d[\d.]*(?:px|r?em)\])(?![\w-])/g)) into.text.add(`text-${m[1]}`);
  for (const m of src.matchAll(/(?<=[\s"'`:])rounded(?:-(?:[trblse]{1,2}))?(-(?:sm|md|lg|[23]?xl|full|\[[^\]\s]+\]))?(?=[\s"'`])/g)) into.corner.add(`rounded${m[1] || ''}`);
  // a colour in a token's own definition is where it belongs
  for (const line of src.replace(/(?<![\w-])(--|\$)[\w-]+\s*:[^;{}\n]*/g, ' ').split('\n')) {
    for (const m of line.matchAll(/(?<=[\s:(,'"=[])#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![\w-])/g)) if (!/^\d{4}$/.test(m[1])) into.colour.add(`#${m[1].toLowerCase()}`);
    for (const m of line.matchAll(/(?<![\w-])(rgba?|hsla?|oklch|oklab)\(\s*[\d.][^)]*\)/g)) into.colour.add(norm(m[0]).replace(/\s/g, ''));
  }
  return into;
}

/** Counts of the screen files at one ref of a checkout (no ref: the working tree). */
export function countAt(dir, ref, paths) {
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const files = (ref ? git('ls-tree', '-r', '-z', '--name-only', ref) : git('ls-files', '-z', '--cached', '--others', '--exclude-standard'))
    .split('\0').filter((f) => f && STYLED.test(f) && isScreen(f, paths));
  const all = { text: new Set(), corner: new Set(), colour: new Set() };
  for (const f of files) {
    if (!ref && !existsSync(join(dir, f))) continue;
    styleValues(ref ? git('show', `${ref}:${f}`) : readFileSync(join(dir, f), 'utf8'), all);
  }
  return { files: files.length, text: all.text.size, corner: all.corner.size, colour: all.colour.size };
}
export const countLine = (c) => `${c.text} text sizes, ${c.corner} corner sizes, ${c.colour} hard-coded colours in ${c.files} screen files`;
/** What went up (pure): a count may go down, never up. */
export const rises = (before, after) => KINDS.filter(([k]) => after[k] > before[k]).map(([k, name]) => `${name} went from ${before[k]} to ${after[k]}: use one the screens already have`);

// --- pictures ---------------------------------------------------------------------------------------
/**
 * Put on a context BEFORE its page loads: everything passes until `press()`, nothing after it. A request is then
 * never answered and a socket, open already or opened by the press, gets no message through.
 */
export async function holdAfterPress(context) {
  let pressed = false;
  await context.route('**/*', (route) => (pressed ? undefined : route.continue()));
  if (context.routeWebSocket) {
    await context.routeWebSocket(/.*/, (ws) => {
      if (pressed) return;
      const server = ws.connectToServer();
      ws.onMessage((m) => { if (!pressed) server.send(m); });
    });
  }
  return () => { pressed = true; };
}
async function playwright() {
  const req = createRequire(join(process.cwd(), 'package.json'));
  for (const name of ['playwright', '@playwright/test', 'playwright-core']) {
    let at;
    try { at = req.resolve(name); } catch { continue; }
    const m = await import(pathToFileURL(at));
    const chromium = m.chromium || m.default?.chromium;
    if (chromium) return chromium;
  }
  throw new Error('shoot needs the project\'s own Playwright: run it from a folder that has it installed (no new package is added by the look)');
}
const fileName = (page, i, width, press) => `${String(i + 1).padStart(2, '0')}-${page.replace(/[^\w]+/g, '-').replace(/^-|-$/g, '') || 'home'}-${width}${press ? '-pressed' : ''}.png`;

async function shoot({ base, pages, presses, out, state }) {
  const chromium = await playwright();
  const browser = await chromium.launch(existsSync('/opt/pw-browsers/chromium') ? { executablePath: '/opt/pw-browsers/chromium' } : {});
  mkdirSync(out, { recursive: true });
  const shots = [...pages.map((p) => ({ page: p })), ...presses.map((p) => { const [page, selector] = p.split('::'); if (!selector) throw new Error(`--press takes <page>::<selector>, not ${p}`); return { page, selector }; })];
  const done = [], failed = [];
  for (const [i, s] of shots.entries()) {
    for (const w of WIDTHS) {
      // a service worker would answer past the request hold below
      const context = await browser.newContext({ viewport: { width: w.width, height: w.height }, serviceWorkers: 'block', ...(state ? { storageState: state } : {}) });
      try {
        if (s.selector && !context.routeWebSocket) throw new Error('this Playwright cannot hold a socket: a press is not pictured with it');
        const press = s.selector ? await holdAfterPress(context) : null;
        const page = await context.newPage();
        const res = await page.goto(new URL(s.page, base).href, { waitUntil: 'load', timeout: 30000 });
        if (res && res.status() >= 500) throw new Error(`answered ${res.status()}`);
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        const file = join(out, fileName(s.page, i, w.width, s.selector));
        if (s.selector) {
          // from here nothing reaches the server: requests and socket messages are held, so the press changes nothing
          press();
          // the browser's own capture: Playwright's waits for a navigation the hold never answers
          const cdp = await context.newCDPSession(page);
          await page.click(s.selector, { timeout: 10000, noWaitAfter: true });
          await page.waitForTimeout(500);
          const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
          writeFileSync(file, Buffer.from(data, 'base64'));
        } else await page.screenshot({ path: file, fullPage: true });
        done.push(file);
      } catch (e) {
        failed.push(`${s.page} at ${w.width} px${s.selector ? ' (pressed)' : ''}: ${String(e.message).split('\n')[0]}`);
      } finally { await context.close(); }
    }
  }
  await browser.close();
  return { done, failed };
}

// --- the tally --------------------------------------------------------------------------------------
export function tallyOf(bodies) {
  const t = { releases: 0, noes: 0, fixed: 0, held: 0, after: 0 };
  for (const body of bodies) {
    const lines = [...String(body || '').matchAll(/^\s*Look: [0-9a-f]{7,40} (PASS|HOLD|AFTER)\b(.*)$/gim)];
    if (!lines.length) continue;
    t.releases++;
    for (const [, verdict, rest] of lines) {
      if (verdict.toUpperCase() === 'AFTER') t.after++;
      if (verdict.toUpperCase() === 'HOLD') t.held++;
      t.noes += Number(rest.match(/(\d+) no\b/)?.[1] || 0);
      t.fixed += Number(rest.match(/(\d+) fixed\b/)?.[1] || 0);
    }
  }
  return t;
}

// --- command line -----------------------------------------------------------------------------------
async function main(argv) {
  const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
  const many = (n) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1]] : []));
  const need = (n) => { const v = opt(n); if (!v) throw new Error(`${argv[0]} needs ${n}`); return v; };
  if (argv[0] === 'shoot') {
    const pages = many('--page'), presses = many('--press');
    if (!pages.length && !presses.length) throw new Error('shoot needs a --page or a --press');
    const { done, failed } = await shoot({ base: need('--base'), pages, presses, out: resolve(need('--out')), state: opt('--state') });
    for (const f of done) console.log(f);
    for (const f of failed) console.log(`screen-look: FAIL ${f}`);
    if (failed.length) process.exitCode = 1;
    return;
  }
  if (argv[0] === 'prompt') {
    const dir = resolve(need('--dir'));
    const pictures = readdirSync(dir).filter((f) => /\.(png|jpe?g|webp)$/i.test(f)).sort().map((f) => join(dir, f));
    if (!pictures.length) throw new Error(`no picture in ${dir}`);
    console.log(prompt(need('--about'), pictures));
    return;
  }
  if (argv[0] === 'result') {
    const { noes, problems } = answers(readFileSync(need('--answers'), 'utf8'));
    if (problems.length) { for (const p of problems) console.log(`screen-look: FAIL ${p}: ask the reviewer again`); process.exitCode = 1; return; }
    const round = Number(opt('--round') || 1), fixed = Number(opt('--fixed') || 0);
    console.log(lookLine({ sha: need('--sha'), noes: noes.length, round, fixed }));
    for (const n of noes) console.log(`- Q${n.q} ${QUESTIONS[n.q - 1]} no: ${n.where}`);
    if (noes.length && round >= ROUNDS) console.log(`screen-look: round ${round} of ${ROUNDS}: fix the worst, file one card for the rest, then write the line as PASS with the card's number`);
    if (noes.length) process.exitCode = 1;
    return;
  }
  if (argv[0] === 'count') {
    const root = resolve(opt('--root') || '.');
    const profile = existsSync(join(root, '.harness/profile.json')) ? JSON.parse(readFileSync(join(root, '.harness/profile.json'), 'utf8')) : {};
    const paths = many('--path').length ? many('--path') : profile.screens?.paths;
    if (!paths?.length) throw new Error('count needs the profile\'s screens.paths, or --path <pattern>');
    const now = countAt(root, opt('--head'), paths);
    console.log(`screen-look count: ${countLine(now)}`);
    if (opt('--base')) {
      const up = rises(countAt(root, opt('--base'), paths), now);
      for (const u of up) console.log(`screen-look: FAIL ${u}`);
      if (up.length) process.exitCode = 1;
    }
    return;
  }
  if (argv[0] === 'tally') {
    const repo = need('--repo'), since = need('--since');
    const gh = ghClient('screen-look');
    const { items, cut } = await ghPages(gh, `/repos/${repo}/pulls?state=closed&sort=updated&direction=desc`, { max: 5 });
    const t = tallyOf(items.filter((p) => p.merged_at && p.merged_at >= since).map((p) => p.body));
    console.log(`screen-look tally: ${repo} since ${since}: ${t.releases} releases looked at, ${t.noes} "no", ${t.fixed} fixed, ${t.held} left held, ${t.after} looked at after release${cut ? ' (only the newest closed pull requests were read)' : ''}`);
    return;
  }
  throw new Error('usage: screen-look.mjs shoot | prompt | result | count | tally (see the head of the file)');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.log(`screen-look: FAIL ${e.message}`); process.exit(1); });
}
