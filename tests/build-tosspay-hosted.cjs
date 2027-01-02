// Generate an isolated HTTPS TEST checkout outside dist. No credentials are accepted.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

function build(project, origin, output) {
  if (!/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(project) ||
      project === 'https://ygovjotfqiawjidbvsya.supabase.co') throw new Error('Expected a separate Supabase TEST project URL.');
  if (!/^https:\/\/[a-z0-9.-]+$/.test(origin) || origin === 'https://twigly-official.github.io' ||
      new URL(origin).origin !== origin || !new URL(origin).hostname.includes('.') || /^https:\/\/[0-9.]+$/.test(origin))
    throw new Error('Expected a separate HTTPS TEST checkout origin.');
  if (!output) throw new Error('Specify a new output folder.');
  const root = path.resolve(__dirname, '../dist');
  const target = path.resolve(output);
  if (target === root || target.startsWith(root + path.sep) || fs.existsSync(target))
    throw new Error('Use a new output folder outside dist.');
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const script = read('pay/toss-pay.js');
  const sessionStart = script.indexOf('const SESSION =');
  if (sessionStart < 0) throw new Error('Unrecognized checkout module.');
  const hosted = `const localTest = true;
const API = '${project}/functions/v1/twigly-api/v1/payments/tosspay/';
` + script.slice(sessionStart).replace(
    'if (!SESSION.test(session)',
    `if (location.origin !== '${origin}' || location.pathname !== '/Twigly/pay/' || !SESSION.test(session)`
  );
  if (!hosted.includes("location.origin !== '" + origin + "'")) throw new Error('Missing TEST host guard.');
  const html = read('pay/index.html')
    .replace(/<script src="pay\.js\?v=\d+" defer><\/script>/, '<script src="toss-pay.js" type="module"></script>')
    // The isolated checkout has no site navigation. Policy links point to the published documents.
    .replace(/href="\.\.\/(?=policies\.html|#faq|")/g, 'href="https://twigly-official.github.io/Twigly/')
    .replace(/<section class="footer-business[\s\S]*?<\/section>/, '');
  if (!html.includes('src="toss-pay.js"')) throw new Error('Missing TEST checkout entry point.');
  const site = path.join(target, 'Twigly');
  fs.mkdirSync(path.join(site, 'pay'), { recursive: true });
  for (const file of ['landing.css', 'footer.css', 'pay/pay.css', 'assets/menu-icon/MenuIcon.png',
    'assets/fonts/PretendardVariable.woff2', 'assets/brand/twigly-logo-mark.png', 'assets/twigly-logo.png']) {
    const destination = path.join(site, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(root, file), destination);
  }
  for (const file of fs.readdirSync(path.join(root, 'assets')).filter(name => /^native-photo-\d\d\.png$/.test(name)))
    fs.copyFileSync(path.join(root, 'assets', file), path.join(site, 'assets', file));
  fs.writeFileSync(path.join(site, 'pay/index.html'), html);
  fs.writeFileSync(path.join(site, 'pay/toss-pay.js'), hosted);
}

if (require.main === module) build(...process.argv.slice(2));
module.exports = { build };
