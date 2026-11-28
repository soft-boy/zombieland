// Writes public/config.js from the SERVER_URL env var.
// Used when the frontend is deployed on its own (e.g. a Render Static Site).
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
