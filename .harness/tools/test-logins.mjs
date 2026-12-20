#!/usr/bin/env node
// test-logins — one test login per staff role in a project's test playground (K114). No dependencies.
//
// Agents sign in as each role on a throwaway database by themselves: no person makes a user, holds a
// password or reads a mailbox. The project lists its logins in `.harness/test-logins.json` (its own file):
//
//   { "file": ".playground/logins.json",           where the made logins are kept (git must ignore it)
//     "envPrefix": "E2E_TEST_",                     run's variable names: <prefix>EMAIL_<KEY>, <prefix>PASSWORD_<KEY>
//     "allowHosts": [],                             hosts beyond this machine (loopback) and *.test
//     "logins": [
//       { "key": "CASHIER", "email": "cashier@playground.test", "signIn": "password" | "code",
//         "userMetadata": {}, "appMetadata": {},
//         "steps": [ { "method": "POST", "path": "/rest/v1/user_roles?on_conflict=user_id,role_id",
//                      "prefer": "resolution=merge-duplicates",
//                      "body": { "user_id": "$USER_ID", "role_id": "…" } } ] } ] }
//
//   node .harness/tools/test-logins.mjs check                   the list is sound (no database needed)
//   node .harness/tools/test-logins.mjs make [--only K1,K2]     make or repair each login on the playground:
//        the user (email confirmed), a fresh password for a `password` login, then its steps (its role) through
//        the database's REST API, `$USER_ID` replaced; writes the file (mode 0600). Safe to run again.
//   node .harness/tools/test-logins.mjs run [--only K1,K2] -- <command…>
//        runs the command with each made login's email and password in its environment (key "" gives
//        <prefix>EMAIL and <prefix>PASSWORD); exits with the command's code
//   node .harness/tools/test-logins.mjs code <KEY>              prints a fresh one-time sign-in code for a
//        `code` login (the code the sign-in email would carry), read from the auth server's admin API
//
// The database: its URL in SUPABASE_URL (or NEXT_PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_URL), its service key in
// SUPABASE_SERVICE_ROLE_KEY (a local stack's own key, `supabase status -o env`). It refuses, before any write:
// a URL whose host is not this machine, a `.test` name or one in allowHosts or TEST_LOGINS_ALLOW_HOSTS (comma
// list, for a staging machine whose name stays out of the repository); any hosted Supabase project, always;
// an email outside the reserved test domains (.test, .invalid, .example, example.com/net/org), so no real
// person's account is ever made or changed; a logins file git does not ignore. Passwords are never printed,
// logged or committed; the file holds them only for `run`, on the machine that made them.

import { readFileSync, writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const CONFIG = '.harness/test-logins.json';
const URL_ENVS = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL', 'PUBLIC_SUPABASE_URL'];
const KEY_ENV = 'SUPABASE_SERVICE_ROLE_KEY';
const TEST_DOMAIN = /^[^\s@,;<>"\\]+@([a-z0-9-]+\.)*([a-z0-9-]+\.(test|invalid|example)|example\.(com|net|org))$/i;
const HOSTED = /(^|\.)supabase\.(co|com|in|net)$/;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

// --- the list ----------------------------------------------------------------------------------------
export function problems(cfg) {
  const out = [];
  if (!cfg || typeof cfg !== 'object') return ['the list is not a JSON object'];
  if (typeof cfg.file !== 'string' || !cfg.file) out.push('"file" names where the made logins are kept');
  if (cfg.envPrefix !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(cfg.envPrefix)) out.push('"envPrefix" is upper-case letters, digits and _');
  if (cfg.allowHosts !== undefined && !(Array.isArray(cfg.allowHosts) && cfg.allowHosts.every((h) => typeof h === 'string'))) out.push('"allowHosts" is a list of host names');
  if (!Array.isArray(cfg.logins) || !cfg.logins.length) { out.push('"logins" lists at least one login'); return out; }
  const keys = new Set();
  const emails = new Set();
  for (const [i, l] of cfg.logins.entries()) {
    const at = `logins[${i}]`;
    if (!l || typeof l !== 'object' || Array.isArray(l)) { out.push(`${at}: a login is an object`); continue; }
    if (typeof l.key !== 'string' || !/^([A-Z0-9_]*)$/.test(l.key)) { out.push(`${at}: "key" is upper-case letters, digits and _ ("" for the base login)`); continue; }
    if (keys.has(l.key)) out.push(`${at}: key "${l.key}" twice`);
    keys.add(l.key);
    if (typeof l.email !== 'string' || !TEST_DOMAIN.test(l.email)) out.push(`${at}: "${l.email}" is not on a reserved test domain (.test, .invalid, .example, example.com)`);
    else if (emails.has(l.email.toLowerCase())) out.push(`${at}: ${l.email} twice`);
    else emails.add(l.email.toLowerCase());
    if (!['password', 'code'].includes(l.signIn || 'password')) out.push(`${at}: "signIn" is "password" or "code"`);
    for (const f of ['password', 'pass', 'secret']) if (f in l) out.push(`${at}: a password is never written in the list (it is made fresh each time)`);
    if (l.steps !== undefined && !Array.isArray(l.steps)) { out.push(`${at}: "steps" is a list`); continue; }
    for (const [j, s] of (l.steps || []).entries()) {
      if (!s || typeof s !== 'object') { out.push(`${at}.steps[${j}]: a step is an object`); continue; }
      if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(s.method)) out.push(`${at}.steps[${j}]: "method" is POST, PATCH, PUT or DELETE`);
      if (!restPath(s.path)) out.push(`${at}.steps[${j}]: "path" is on the REST API (/rest/v1/…), with no dot segments or escapes`);
    }
  }
  return out;
}

// A step reaches the REST API only: the path as sent (fetch resolves dot segments) must still be under /rest/v1/.
export function restPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/rest/v1/')) return false;
  if (/\.\.|%2e|%2f|%5c|\\/i.test(path)) return false;
  try { return new URL(path, 'http://playground.test').pathname.startsWith('/rest/v1/'); } catch { return false; }
}

export function loadConfig(root = process.cwd(), file = CONFIG) {
  const p = resolve(root, file);
  if (!existsSync(p)) throw new Error(`test-logins: no ${file} in ${root}`);
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  const bad = problems(cfg);
  if (bad.length) throw new Error(`test-logins: ${file}:\n  ${bad.join('\n  ')}`);
  return cfg;
}

// --- the guard: a playground, never a live database ----------------------------------------------------
export function target(cfg, env = process.env) {
  const name = URL_ENVS.find((n) => env[n]);
  if (!name) throw new Error(`test-logins: set the playground's URL in ${URL_ENVS.join(' or ')}`);
  const key = env[KEY_ENV];
  if (!key) throw new Error(`test-logins: set ${KEY_ENV} (a local stack's own: supabase status -o env)`);
  let url;
  try { url = new URL(env[name]); } catch { throw new Error(`test-logins: ${name} is not a URL`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`test-logins: ${name} is not an http(s) URL`);
  const host = url.hostname.toLowerCase().replace(/\.+$/, ''); // a trailing dot names the same host
  if (HOSTED.test(host)) {
    throw new Error(`test-logins: refused: ${name} is a hosted Supabase project; test logins are made only on a playground`);
  }
  const extra = [...(cfg.allowHosts || []), ...String(env.TEST_LOGINS_ALLOW_HOSTS || '').split(',')].map((h) => h.trim().toLowerCase().replace(/\.+$/, '')).filter(Boolean);
  const ok = LOOPBACK.has(host) || host.endsWith('.localhost') || host.endsWith('.test') || extra.includes(host);
  if (!ok) throw new Error(`test-logins: refused: ${host} is not this machine, a .test name or an allowed host (allowHosts, TEST_LOGINS_ALLOW_HOSTS)`);
  return { base: url.origin, key };
}

function ignoredByGit(root, file) {
  const r = spawnSync('git', ['check-ignore', '-q', file], { cwd: root, encoding: 'utf8' });
  if (r.status === 0) return true;
  // only "not a git repository" means nothing could commit it; any other failure (a path through a link,
  // a checkout git will not read) is not proof that it is ignored
  return r.status === 128 && /not a git repository/i.test(r.stderr || '');
}

// --- the auth server and the REST API ------------------------------------------------------------------
async function call(t, method, path, body, extra = {}) {
  const res = await fetch(t.base + path, {
    method,
    headers: { apikey: t.key, Authorization: `Bearer ${t.key}`, 'Content-Type': 'application/json', ...extra },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`test-logins: ${method} ${path.split('?')[0]} answered ${res.status}${json?.msg || json?.message ? `: ${json.msg || json.message}` : ''}`);
  return json;
}

async function findUser(t, email) {
  for (let page = 1; page <= 50; page++) {
    const r = await call(t, 'GET', `/auth/v1/admin/users?page=${page}&per_page=200`);
    const users = Array.isArray(r) ? r : r?.users || [];
    const u = users.find((x) => (x.email || '').toLowerCase() === email.toLowerCase());
    if (u) return u;
    if (users.length < 200) return null;
  }
  return null;
}

function fill(value, id) {
  if (typeof value === 'string') return value.split('$USER_ID').join(id);
  if (Array.isArray(value)) return value.map((v) => fill(v, id));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, id)]));
  return value;
}

function pick(cfg, only) {
  if (!only) return cfg.logins;
  const want = only.split(',').map((s) => s.trim());
  const unknown = want.filter((k) => !cfg.logins.some((l) => l.key === k));
  if (unknown.length) throw new Error(`test-logins: no login ${unknown.join(', ')} in the list`);
  return cfg.logins.filter((l) => want.includes(l.key));
}

export async function make({ root = process.cwd(), env = process.env, only, log = console.log } = {}) {
  const cfg = loadConfig(root);
  const t = target(cfg, env);
  const file = resolve(root, cfg.file);
  if (!ignoredByGit(root, cfg.file)) throw new Error(`test-logins: refused: git does not ignore ${cfg.file}; add it to .gitignore first`);
  const kept = existsSync(file) ? readMade(file, cfg.file) : {};
  const out = { base: t.base, logins: kept.base === t.base ? { ...(kept.logins || {}) } : {} };
  for (const l of pick(cfg, only)) {
    const signIn = l.signIn || 'password';
    const password = signIn === 'password' ? randomBytes(18).toString('base64url') : undefined;
    const fields = { email: l.email, email_confirm: true, user_metadata: l.userMetadata || {}, app_metadata: l.appMetadata || {}, ...(password ? { password } : {}) };
    const found = await findUser(t, l.email);
    if (found && !/^[A-Za-z0-9_-]+$/.test(String(found.id))) throw new Error(`test-logins: refused: the auth server gave ${l.email} an id that is not an id`);
    const user = found ? await call(t, 'PUT', `/auth/v1/admin/users/${found.id}`, fields) : await call(t, 'POST', '/auth/v1/admin/users', fields);
    const id = user?.id || found?.id;
    if (!id || !/^[A-Za-z0-9_-]+$/.test(String(id))) throw new Error(`test-logins: refused: the auth server gave ${l.email} no usable id`);
    for (const s of l.steps || []) if (!restPath(fill(s.path, id))) throw new Error(`test-logins: refused: a step of ${l.key || '(base)'} leaves the REST API`);
    for (const s of l.steps || []) await call(t, s.method, fill(s.path, id), s.body === undefined ? undefined : fill(s.body, id), s.prefer ? { Prefer: s.prefer } : {});
    out.logins[l.key] = { email: l.email, id, signIn, ...(password ? { password } : {}) };
    log(`test-logins: ${l.key || '(base)'} ${l.email} ${found ? 'repaired' : 'made'} (${signIn}${l.steps?.length ? `, ${l.steps.length} step(s)` : ''})`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return out;
}

function readMade(file, name) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error(`test-logins: ${name} is damaged: delete it and run make again`); }
}

export function environment(cfg, made, only) {
  const prefix = cfg.envPrefix || 'E2E_TEST_';
  const vars = {};
  for (const l of pick(cfg, only)) {
    const m = made.logins?.[l.key];
    if (!m) throw new Error(`test-logins: ${l.key || '(base)'} is not made yet: run make first`);
    const suffix = l.key ? `_${l.key}` : '';
    vars[`${prefix}EMAIL${suffix}`] = m.email;
    if (m.password) vars[`${prefix}PASSWORD${suffix}`] = m.password;
  }
  return vars;
}

export async function code({ root = process.cwd(), env = process.env, key }) {
  const cfg = loadConfig(root);
  const l = cfg.logins.find((x) => x.key === key);
  if (!l) throw new Error(`test-logins: no login ${key} in the list`);
  if ((l.signIn || 'password') !== 'code') throw new Error(`test-logins: ${key} signs in with a password; use run`);
  const t = target(cfg, env);
  const r = await call(t, 'POST', '/auth/v1/admin/generate_link', { type: 'magiclink', email: l.email });
  const otp = r?.email_otp ?? r?.properties?.email_otp;
  if (!otp) throw new Error('test-logins: the auth server gave no one-time code');
  return otp;
}

// --- command line ---------------------------------------------------------------------------------------
async function main(argv) {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const [cmd, ...rest] = head;
  const opt = (n) => { const i = rest.indexOf(`--${n}`); return i === -1 ? undefined : rest[i + 1]; };
  if (cmd === 'check') {
    const cfg = loadConfig();
    console.log(`test-logins: ${CONFIG} OK · ${cfg.logins.length} login(s)`);
    return 0;
  }
  if (cmd === 'make') { await make({ only: opt('only') }); return 0; }
  if (cmd === 'code') {
    if (!rest[0]) throw new Error('test-logins: code <KEY>');
    console.log(await code({ key: rest[0] }));
    return 0;
  }
  if (cmd === 'run') {
    if (sep === -1 || sep === argv.length - 1) throw new Error('test-logins: run [--only K1,K2] -- <command…>');
    const cfg = loadConfig();
    const file = resolve(process.cwd(), cfg.file);
    if (!existsSync(file)) throw new Error(`test-logins: no ${cfg.file}: run make first`);
    const vars = environment(cfg, readMade(file, cfg.file), opt('only'));
    const [c, ...a] = argv.slice(sep + 1);
    const r = spawnSync(c, a, { stdio: 'inherit', env: { ...process.env, ...vars } });
    if (r.error) throw new Error(`test-logins: could not start ${c}: ${r.error.message}`);
    return r.status ?? 1;
  }
  console.error('usage: test-logins.mjs check | make [--only K1,K2] | run [--only K1,K2] -- <command…> | code <KEY>');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(1); });
}
