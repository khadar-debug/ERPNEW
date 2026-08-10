#!/usr/bin/env node
// deploy-changes.sh runs `node --check` on every .js it ships, but NOT on .html — so a
// syntax error inside index.html's inline <script> sails through the deploy, passes the
// health check (the server is fine; it is the browser that breaks) and takes the whole UI
// down. This extracts each <script> block that has no src= and parses it.
//
// Usage: node scripts/check-inline-js.js [path-to-html ...]

const fs = require('fs');
const path = require('path');

const files = process.argv.slice(2);
if (!files.length) files.push(path.join(__dirname, '..', 'frontend', 'legacy', 'index.html'));

let bad = 0;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m, n = 0;
  while ((m = re.exec(src)) !== null) {
    if (/\bsrc\s*=/i.test(m[1])) continue;      // external file, nothing inline to parse
    if (/type\s*=\s*["'](?!text\/javascript|module)/i.test(m[1])) continue; // template block
    n++;
    const body = m[2];
    // Line number of the block's start, so a failure points at the real place in the file.
    const startLine = src.slice(0, m.index).split('\n').length;
    try {
      // A module-level `return` or an `import` would be a false alarm in Function(), so
      // use vm.Script, which parses as a plain script exactly like a browser would.
      new (require('vm').Script)(body, { filename: f + ' <script> @line ' + startLine });
    } catch (e) {
      bad++;
      console.log('FAIL  ' + f + '  <script> starting at line ' + startLine);
      console.log('      ' + e.message);
    }
  }
  console.log((bad ? 'CHECKED' : 'OK   ') + '  ' + f + '  (' + n + ' inline block' + (n === 1 ? '' : 's') + ')');
}
process.exit(bad ? 1 : 0);
