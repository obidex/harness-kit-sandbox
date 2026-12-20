#!/usr/bin/env node
// slow-net — a slow-internet mode for a project's test playground (K114). No dependencies, no network of its own.
//
// Agents prove a screen works on a slow, high-latency line that drops now and then, without a person on one.
// Two ways in, same profiles:
//
//   node .harness/tools/slow-net.mjs profiles                       the named profiles (JSON)
//   node .harness/tools/slow-net.mjs proxy --to <host:port> [--listen <port>] [--profile <name>]
//        [--latency <ms>] [--down <kbit/s>] [--up <kbit/s>] [--drop-every <s>] [--drop-for <s>]
//                                         a TCP proxy that slows everything through it: point the browser or
//                                         a test's base URL at http://127.0.0.1:<listen> (default 8090).
//                                         Bandwidth is one shared link per direction (as a real line is),
//                                         latency is one way per direction (RTT/2), byte order is kept.
//                                         With drops, every <drop-every> s each open connection is cut and
//                                         new ones are refused for <drop-for> s. It listens on 127.0.0.1 only,
//                                         prints one line `slow-net: listening on <port> (<settings>)`
//                                         and runs until stopped.
//
//   import { slowPage, profileFromEnv } from './.harness/tools/slow-net.mjs'
//   await slowPage(page, 'syria-slow')    Chromium only: the page's requests (every origin, the database's
//                                         API included) at the profile, through the DevTools protocol;
//                                         returns stop(). Drops toggle the page offline. WebSockets, service
//                                         workers and popups are not slowed: use the proxy for those.
//   profileFromEnv()                      the profile named in SLOW_NET (or null): a project's test
//                                         fixture calls slowPage only when it is set, so one variable
//                                         turns slow mode on for a whole run.
//
// The figures are test settings for a poor line, not measurements of one; a project may pass its own
// with --latency/--down/--up, or a profile object to slowPage.

import net from 'node:net';
import { pathToFileURL } from 'node:url';

export const PROFILES = Object.freeze({
  // a usable but slow line: a good evening on a crowded mobile network
  'syria-good': { latencyMs: 150, downKbps: 4000, upKbps: 1000, dropEverySec: 0, dropForSec: 0 },
  // the everyday case to design for: slow, high latency
  'syria-slow': { latencyMs: 400, downKbps: 1000, upKbps: 256, dropEverySec: 0, dropForSec: 0 },
  // a bad line: very slow, very high latency, and it drops for a few seconds now and then
  'syria-bad': { latencyMs: 1000, downKbps: 256, upKbps: 64, dropEverySec: 45, dropForSec: 5 },
});

export function profile(nameOrObject) {
  if (nameOrObject && typeof nameOrObject === 'object') return check({ ...PROFILES['syria-slow'], ...nameOrObject });
  const p = PROFILES[nameOrObject];
  if (!p) throw new Error(`slow-net: no profile "${nameOrObject}" (have: ${Object.keys(PROFILES).join(', ')})`);
  return { ...p };
}

function check(p) {
  for (const k of ['latencyMs', 'downKbps', 'upKbps', 'dropEverySec', 'dropForSec']) {
    if (!Number.isFinite(p[k]) || p[k] < 0) throw new Error(`slow-net: ${k} must be a number >= 0`);
  }
  if (p.downKbps === 0 || p.upKbps === 0) throw new Error('slow-net: a bandwidth of 0 is offline; use drops');
  if (p.dropEverySec > 0 && p.dropForSec >= p.dropEverySec) throw new Error('slow-net: a drop must be shorter than the time between drops');
  return p;
}

export function profileFromEnv(env = process.env) {
  const v = (env.SLOW_NET || '').trim();
  return v && v !== 'off' && v !== '0' ? profile(v) : null;
}

export function describe(p) {
  return `${p.latencyMs} ms one way, ${p.downKbps} kbit/s down, ${p.upKbps} kbit/s up` +
    (p.dropEverySec ? `, drops ${p.dropForSec} s every ${p.dropEverySec} s` : '');
}

// --- the link: one per direction, shared by every connection --------------------------------------
// Each chunk is sent when the link is free, takes bytes*8/rate to cross, and arrives latency later.
// A connection's chunks never overtake each other.
export function makeLink(kbps, latencyMs, now = () => performance.now()) {
  let freeAt = 0;
  return {
    arrival(bytes, lastArrival = 0) {
      const t = now();
      const start = Math.max(t, freeAt);
      freeAt = start + (bytes * 8) / kbps; // kbit/s = bits per ms
      return Math.max(freeAt + latencyMs, lastArrival);
    },
  };
}

const HIGH_WATER = 256 * 1024; // queued bytes per direction before the sender is paused

function pipe(from, to, link, state) {
  let last = 0;
  let queued = 0;
  from.on('data', (chunk) => {
    const at = link.arrival(chunk.length, last);
    last = at;
    state.lastAt = Math.max(state.lastAt, at);
    queued += chunk.length;
    if (queued > HIGH_WATER) from.pause();
    setTimeout(() => {
      queued -= chunk.length;
      if (!to.destroyed) to.write(chunk);
      if (queued <= HIGH_WATER && from.isPaused()) from.resume();
    }, Math.max(0, at - performance.now()));
  });
  from.on('end', () => setTimeout(() => { if (!to.destroyed) to.end(); }, Math.max(0, last - performance.now())));
  from.on('error', () => state.close());
}

export function startProxy({ to, listen = 8090, settings }) {
  const p = check({ ...settings });
  const [host, portText] = to.includes(':') ? [to.slice(0, to.lastIndexOf(':')), to.slice(to.lastIndexOf(':') + 1)] : ['127.0.0.1', to];
  const port = Number(portText);
  if (!host || !Number.isInteger(port) || port <= 0) throw new Error(`slow-net: --to must be host:port, got "${to}"`);
  const down = makeLink(p.downKbps, p.latencyMs); // target -> client
  const up = makeLink(p.upKbps, p.latencyMs);     // client -> target
  const open = new Set();
  let refusingUntil = 0;

  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    if (performance.now() < refusingUntil) { client.destroy(); return; }
    const target = net.connect({ host, port, allowHalfOpen: true });
    const state = { lastAt: 0, close() { client.destroy(); target.destroy(); open.delete(state); } };
    // a side that closes takes the other with it once what it sent has arrived
    const later = () => setTimeout(() => state.close(), Math.max(0, state.lastAt - performance.now()) + 50);
    open.add(state);
    pipe(client, target, up, state);
    pipe(target, client, down, state);
    client.on('close', later);
    target.on('close', later);
  });

  let timer = null;
  if (p.dropEverySec > 0) {
    timer = setInterval(() => {
      refusingUntil = performance.now() + p.dropForSec * 1000;
      for (const s of [...open]) s.close();
    }, p.dropEverySec * 1000);
    timer.unref();
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listen, '127.0.0.1', () => resolve({
      port: server.address().port,
      address: server.address().address,
      settings: p,
      close: () => new Promise((r) => { if (timer) clearInterval(timer); for (const s of [...open]) s.close(); server.close(() => r()); }),
    }));
  });
}

// --- Playwright, Chromium: the page's whole network at the profile ----------------------------------
export async function slowPage(page, nameOrObject) {
  const p = profile(nameOrObject);
  const cdp = await page.context().newCDPSession(page);
  const conditions = (offline) => ({
    offline,
    latency: p.latencyMs * 2, // DevTools takes the round trip
    downloadThroughput: (p.downKbps * 1000) / 8, // bytes/s
    uploadThroughput: (p.upKbps * 1000) / 8,
  });
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', conditions(false));
  let timer = null;
  if (p.dropEverySec > 0) {
    timer = setInterval(async () => {
      try {
        await cdp.send('Network.emulateNetworkConditions', conditions(true));
        setTimeout(() => cdp.send('Network.emulateNetworkConditions', conditions(false)).catch(() => {}), p.dropForSec * 1000);
      } catch { clearInterval(timer); }
    }, p.dropEverySec * 1000);
    timer.unref?.(); // a fixture that forgets stop() does not keep the run alive
  }
  return async function stop() {
    if (timer) clearInterval(timer);
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }).catch(() => {});
    await cdp.detach().catch(() => {});
  };
}

// --- command line ----------------------------------------------------------------------------------
function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) throw new Error(`slow-net: unexpected "${argv[i]}"`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`slow-net: ${argv[i]} needs a value`);
    o[argv[i].slice(2)] = v;
    i++;
  }
  return o;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'profiles') { console.log(JSON.stringify(PROFILES, null, 2)); return; }
  if (cmd !== 'proxy') {
    console.error('usage: slow-net.mjs profiles | proxy --to <host:port> [--listen <port>] [--profile <name>] [--latency <ms>] [--down <kbit/s>] [--up <kbit/s>] [--drop-every <s>] [--drop-for <s>]');
    process.exit(2);
  }
  const o = args(rest);
  if (!o.to) throw new Error('slow-net: proxy needs --to <host:port>');
  const known = new Set(['to', 'listen', 'profile', 'latency', 'down', 'up', 'drop-every', 'drop-for']);
  for (const k of Object.keys(o)) if (!known.has(k)) throw new Error(`slow-net: unknown option --${k}`);
  const num = (k) => (o[k] === undefined ? undefined : Number(o[k]));
  const s = profile(o.profile || 'syria-slow');
  for (const [opt, key] of [['latency', 'latencyMs'], ['down', 'downKbps'], ['up', 'upKbps'], ['drop-every', 'dropEverySec'], ['drop-for', 'dropForSec']]) {
    if (o[opt] !== undefined) s[key] = num(opt);
  }
  const proxy = await startProxy({ to: o.to, listen: o.listen === undefined ? 8090 : Number(o.listen), settings: s });
  console.log(`slow-net: listening on ${proxy.port} (${describe(proxy.settings)}) -> ${o.to}`);
  const stop = () => proxy.close().then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
