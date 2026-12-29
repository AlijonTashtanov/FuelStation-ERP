/**
 * Walk dist/ and obfuscate every .js file in-place.
 * Tuned for low-medium overhead (server-side); avoid extreme settings that break
 * decorators / dynamic require / TypeORM metadata.
 */
const fs = require('fs');
const path = require('path');
const obf = require('javascript-obfuscator');

const DIST = path.join(__dirname, '..', 'dist');

const opts = {
  compact: true,
  controlFlowFlattening: false,        // breaks some Nest reflection
  deadCodeInjection: false,
  identifierNamesGenerator: 'hexadecimal',
  renameGlobals: false,
  selfDefending: true,
  stringArray: true,
  stringArrayThreshold: 0.6,
  stringArrayEncoding: ['base64'],
  splitStrings: true,
  splitStringsChunkLength: 8,
  unicodeEscapeSequence: false,
  log: false,
};

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.isFile() && p.endsWith('.js')) out.push(p);
  }
  return out;
}

if (!fs.existsSync(DIST)) {
  console.error('dist/ not found, run `nest build` first');
  process.exit(1);
}

const files = walk(DIST);
console.log(`Obfuscating ${files.length} files...`);
let n = 0;
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const out = obf.obfuscate(src, opts).getObfuscatedCode();
  fs.writeFileSync(f, out);
  n++;
  if (n % 50 === 0) console.log(`  ${n}/${files.length}`);
}
console.log('Done.');
