// limits-probe — preloaded into every Node process and worker of one command (limits.mjs run, K137) to note the
// most of its V8 heap each one used. It reads the process's own heap limit, so no one has to say what it is.
// It never changes what the command does: any fault of its own is swallowed.
'use strict';
try {
  const dir = process.env.HARNESS_LIMITS_DIR;
  if (dir) {
    const v8 = require('node:v8');
    const fs = require('node:fs');
    const { threadId } = require('node:worker_threads');
    const file = require('node:path').join(dir, `${process.pid}-${threadId}.json`);
    // the limit a build is given is its old space; the heap's own figure adds the young space, which grows with the
    // machine and the Node version and would make the same build read lower. The configured number wins (the last one).
    const set = [...`${process.env.NODE_OPTIONS || ''} ${process.execArgv.join(' ')}`.matchAll(/--max[-_]old[-_]space[-_]size[= ](\d+)/g)].pop();
    const allowed = set ? Number(set[1]) * 1048576 : 0;
    let peak = 0, written = 0;
    const see = (n) => { if (n > peak) peak = n; };
    const write = () => {
      const h = v8.getHeapStatistics();
      see(h.used_heap_size);
      if (peak <= written) return;
      fs.writeFileSync(file, JSON.stringify({ used: peak, limit: allowed || h.heap_size_limit }));
      written = peak;
    };
    // a worker that is killed never says goodbye: keep what was seen while it ran
    setInterval(() => { try { const n = v8.getHeapStatistics().used_heap_size; if (n > written * 1.02) write(); } catch {} }, 500).unref();
    // at the end of a synchronous run (a type check) nothing was timed: what it used is still on the heap, for V8 does
    // not sweep for a program that is leaving. Nothing here grows with the run: no record of each collection is kept.
    process.on('exit', () => { try { write(); } catch {} });
  }
} catch {}
