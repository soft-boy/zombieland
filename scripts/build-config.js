// Writes public/config.js from the SERVER_URL env var and vendors the three.js ES module
// build into public/vendor/three/. Used when the frontend is deployed on its own
// (e.g. a Render Static Site), where there is no Node server to serve node_modules.
const fs = require('fs');
const path = require('path');

const url = (process.env.SERVER_URL || '').trim().replace(/\/+$/, '');
if (url && !/^https?:\/\//.test(url)) {
  console.error(`SERVER_URL must start with http:// or https:// (got "${url}")`);
  process.exit(1);
}
const out = path.join(__dirname, '..', 'public', 'config.js');
fs.writeFileSync(out, `window.ZL_CONFIG = { SERVER_URL: ${JSON.stringify(url)} };\n`);
console.log(`Wrote ${out} with SERVER_URL=${url || '(same origin)'}`);

const THREE_BUILD = path.join(__dirname, '..', 'node_modules', 'three', 'build');
const VENDOR_OUT = path.join(__dirname, '..', 'public', 'vendor', 'three');
// index.html's import map points at three.module.js, which imports ./three.core.js.
const THREE_FILES = ['three.module.js', 'three.core.js'];
fs.mkdirSync(VENDOR_OUT, { recursive: true });
for (const f of THREE_FILES) {
  const src = path.join(THREE_BUILD, f);
  if (!fs.existsSync(src)) {
    console.error(`Missing ${src} — run npm install first.`);
    process.exit(1);
  }
  fs.copyFileSync(src, path.join(VENDOR_OUT, f));
}
console.log(`Vendored ${THREE_FILES.join(', ')} into ${VENDOR_OUT}`);
