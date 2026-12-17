#!/usr/bin/env node
// Turns the Three.js ES modules in node_modules into one plain script, js/vendor/three.js,
// that sets window.THREE. The game loads its scripts with ordinary <script> tags (so it runs
// straight from index.html with no server and no build step), and ES modules can't do that.
// Run it again after changing the three version:  node tools/vendor-three.js
'use strict';
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dir = path.join(root, 'node_modules', 'three', 'build');
const version = require(path.join(root, 'node_modules', 'three', 'package.json')).version;
let core = fs.readFileSync(path.join(dir, 'three.core.js'), 'utf8');
let mod = fs.readFileSync(path.join(dir, 'three.module.js'), 'utf8');

// "a, b as c" -> [['a','a'], ['b','c']]
const names = (list) => list.split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
  const m = s.split(/\s+as\s+/);
  return [m[0], m[1] || m[0]];
});
const objectOf = (pairs) => '{ ' + pairs.map(([a, b]) => (a === b ? a : `${b}: ${a}`)).join(', ') + ' }';

// Core: one export list at the end.
const coreExports = [...core.matchAll(/^export \{([^}]*)\};?\s*$/gm)];
if (coreExports.length !== 1) throw new Error('Expected one export list in three.core.js, found ' + coreExports.length);
core = core.replace(coreExports[0][0], 'return ' + objectOf(names(coreExports[0][1])) + ';');

// Module: one import from core, one re-export from core, one export list of its own.
const imp = mod.match(/^import \{([^}]*)\} from '\.\/three\.core\.js';\s*$/m);
const reexp = mod.match(/^export \{([^}]*)\} from '\.\/three\.core\.js';\s*$/m);
if (!imp || !reexp) throw new Error('three.module.js no longer starts with an import and a re-export from three.core.js');
mod = mod.replace(imp[0], 'const { ' + names(imp[1]).map(([a, b]) => (a === b ? a : `${a}: ${b}`)).join(', ') + ' } = __core;');
mod = mod.replace(reexp[0], '');
const own = [...mod.matchAll(/^export \{([^}]*)\};?\s*$/gm)];
if (own.length !== 1) throw new Error('Expected one export list in three.module.js, found ' + own.length);
const re = names(reexp[1]).map(([a, b]) => `${b}: __core.${a}`).join(', ');
mod = mod.replace(own[0][0], `return Object.assign({ ${re} }, ${objectOf(names(own[0][1]))});`);

for (const [name, src] of [['core', core], ['module', mod]]) {
  if (/^(import|export)\s/m.test(src)) throw new Error(`An import or export statement is left in the ${name} file`);
}

const out = `/**
 * three.js ${version}, bundled into one plain script by tools/vendor-three.js. Do not edit by hand.
 * @license
 * Copyright 2010-2026 Three.js Authors
 * SPDX-License-Identifier: MIT
 */
(function () {
'use strict';
const __core = (function () {
${core}
})();
window.THREE = (function () {
${mod}
})();
})();
`;
if (out.includes('</script')) throw new Error('The bundle contains "</script", which would break tools/build.js');
const dest = path.join(root, 'js', 'vendor');
fs.mkdirSync(dest, { recursive: true });
fs.writeFileSync(path.join(dest, 'three.js'), out);
console.log(`Wrote js/vendor/three.js (three ${version}, ${(out.length / 1024).toFixed(0)} KB)`);
