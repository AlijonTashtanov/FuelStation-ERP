import fs from "fs";
import path from "path";
import obf from "javascript-obfuscator";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, "..", "dist", "assets");

const opts = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.4,
  deadCodeInjection: true,
  deadCodeInjectionThreshold: 0.2,
  identifierNamesGenerator: "hexadecimal",
  renameGlobals: false,
  selfDefending: true,
  stringArray: true,
  stringArrayThreshold: 0.75,
  stringArrayEncoding: ["base64"],
  splitStrings: true,
  splitStringsChunkLength: 10,
  unicodeEscapeSequence: false,
  log: false,
};

if (!fs.existsSync(DIST)) {
  console.error("dist/assets not found, run vite build first");
  process.exit(1);
}

const files = fs.readdirSync(DIST).filter((f) => f.endsWith(".js"));
console.log(`Obfuscating ${files.length} chunks...`);
for (const f of files) {
  const p = path.join(DIST, f);
  const src = fs.readFileSync(p, "utf8");
  const out = obf.obfuscate(src, opts).getObfuscatedCode();
  fs.writeFileSync(p, out);
}
console.log("Done.");
