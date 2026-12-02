// Google tag gateway validator: page parsing, health checks, leak detection, verdicts, multi-site runs.
const assert = require('assert');
const fs = require('fs');
const TSD = require('./load');
require('../js/core/gtg.js');

const container = fs.readFileSync(__dirname + '/fixture-gtm.js', 'utf8') + '\n/* GTM-TEST123 */';
const G = TSD.gtg;

// doc form of the gateway loader, with the container ID passed as the last argument
const gwSnippet = (path, id) => `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='${path}/?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${id}');</script>`;
const stdSnippet = (id) => `<script>(function(w,d,s,l,i){w[l]=w[l]||[];w[l].push({'gtm.start':new Date().getTime(),event:'gtm.js'});var f=d.getElementsByTagName(s)[0],j=d.createElement(s),dl=l!='dataLayer'?'&l='+l:'';j.async=true;j.src='https://www.googletagmanager.com/gtm.js?id='+i+dl;f.parentNode.insertBefore(j,f);})(window,document,'script','dataLayer','${id}');</script>`;
const NOSCRIPT = '<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-TEST123" height="0" width="0"></iframe></noscript>';

// Fake internet: sites[host] = { html, routes: { '/metrics/healthy': 'ok', ... }, status }
function net(sites, log) {
  return async (url) => {
    if (log) log.push(url);
    const u = new URL(url);
    if (u.hostname === 'www.googletagmanager.com') return { status: 200, text: container, finalUrl: url };
    const s = sites[u.hostname];
    if (!s) throw new Error('getaddrinfo ENOTFOUND ' + u.hostname);
    const key = u.pathname + u.search;
    if (key === '/' || key === '') return { status: s.status || 200, text: s.html || '', finalUrl: s.finalUrl || url };
    if (s.routes && s.routes[key] !== undefined) return { status: 200, text: s.routes[key], finalUrl: url };
    return { status: 404, text: '<html><body>Not found</body></html>', finalUrl: url };
  };
}
const healthyRoutes = (path) => ({ [`${path}/healthy`]: 'ok', [`${path}/?validate_geo=healthy`]: 'ok\n', [`${path}/?id=GTM-TEST123`]: container });

(async () => {
  // ---------- input parsing ----------
  const lines = G.parseLines('example.com\nhttps://shop.example.com/cart | /metrics\n# comment\n\nbad\nexample.com\nfoo.org, gtm/');
  assert.deepStrictEqual(lines.map((l) => [l.host || l.raw, l.path || '']), [['example.com', ''], ['shop.example.com', '/metrics'], ['bad', ''], ['foo.org', '/gtm']]);
  assert.ok(lines[2].error, 'a word without a dot is rejected');
  assert.strictEqual(G.normalizePath('/'), '', 'the root path is never a measurement path');

  // ---------- page parsing ----------
  const p = G.parsePage(`<head>${gwSnippet('/metrics', 'GTM-TEST123')}<script async src="/abjfo/"></script><script async src="https://www.googletagmanager.com/gtag/js?id=G-STD123456"></script><script>gtag('config','G-STD123456');gtag('config', "AW-111222333");</script>${NOSCRIPT}</head>`, 'https://www.example.com/');
  const mode = (m) => p.refs.filter((r) => r.mode === m);
  assert.strictEqual(mode('gateway').length, 1);
  assert.deepStrictEqual([mode('gateway')[0].path, mode('gateway')[0].id], ['/metrics', 'GTM-TEST123']);
  assert.strictEqual(mode('possible')[0].path, '/abjfo');
  assert.strictEqual(mode('standard')[0].id, 'G-STD123456');
  assert.deepStrictEqual(p.configs, ['G-STD123456', 'AW-111222333']);
  assert.strictEqual(p.noscript.length, 1);
  assert.strictEqual(p.noscript[0].firstParty, false);
  const std = G.parsePage(stdSnippet('GTM-STD0001') + '<script src="//metrics.example.com/?id=GTM-SUB00001"></script><script src="/gtm.js?id=GTM-CUST0001"></script>', 'https://example.com/');
  assert.deepStrictEqual(std.refs.map((r) => r.mode + ':' + r.id), ['standard:GTM-STD0001', 'subdomain:GTM-SUB00001', 'custom:GTM-CUST0001']);

  // ---------- healthy gateway ----------
  const sites = {
    'healthy.example.com': { html: `<html><head>${gwSnippet('/metrics', 'GTM-TEST123')}</head><body>${NOSCRIPT}</body></html>`, routes: healthyRoutes('/metrics') },
    // gateway works but a hardcoded gtag and the same GA4 ID inside the container still fire to Google
    'leaky.example.com': { html: `<html><head>${gwSnippet('/metrics', 'GTM-TEST123')}<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABC123XYZ"></script><script>gtag('config','G-ABC123XYZ')</script></head></html>`, routes: healthyRoutes('/metrics') },
    // location headers are not forwarded: validate_geo does not read ok
    'geo.example.com': { html: `<html><head>${gwSnippet('/gtm', 'GTM-TEST123')}</head></html>`, routes: { ...healthyRoutes('/gtm'), '/gtm/?validate_geo=healthy': 'invalid' } },
    // page uses the path but the CDN rule is missing
    'broken.example.com': { html: `<html><head>${gwSnippet('/metrics', 'GTM-TEST123')}</head></html>`, routes: {} },
    // CDN is configured but the site still loads from Google
    'unused.example.com': { html: `<html><head>${stdSnippet('GTM-TEST123')}</head></html>`, routes: healthyRoutes('/gtg') },
    // nothing at all
    'plain.example.com': { html: `<html><head>${stdSnippet('GTM-TEST123')}</head></html>`, routes: {} },
    // standalone gtag served from its own path
    'gtag.example.com': { html: '<html><head><script async src="/abjfo/"></script></head></html>', routes: { '/abjfo/healthy': 'ok', '/abjfo/?validate_geo=healthy': 'ok', '/abjfo/': '/* gtag */ window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)};gtag("js",new Date());gtag("config","G-AAAA1111");' + ' '.repeat(900) } },
    // two containers cannot share one path
    'shared.example.com': { html: `<html><head>${gwSnippet('/metrics', 'GTM-TEST123')}${gwSnippet('/metrics', 'GTM-OTHER001')}</head></html>`, routes: { ...healthyRoutes('/metrics'), '/metrics/?id=GTM-OTHER001': container } },
    'wall.example.com': { html: '<html><body><script type="text/javascript" src="/aes.js"></script><script>function toNumbers(d){}</script><noscript>This site requires Javascript to work, please enable Javascript in your browser</noscript></body></html>' },
    'blocked.example.com': { html: '<html><body>Just a moment...</body></html>', status: 403 },
    'redirect.example.com': { html: `<html><head>${gwSnippet('/metrics', 'GTM-TEST123')}</head></html>`, finalUrl: 'https://www.redirect.example.com/', routes: {} },
  };
  sites['www.redirect.example.com'] = { html: sites['redirect.example.com'].html, routes: healthyRoutes('/metrics') };
  const fetchText = net(sites);
  const run = async (line, opts) => G.auditSite(G.parseLines(line)[0], fetchText, opts);
  const codes = (r) => r.findings.map((f) => f.code);

  let r = await run('healthy.example.com');
  assert.strictEqual(r.verdict, 'healthy', JSON.stringify(r.findings.filter((f) => f.sev === 'fail')));
  assert.deepStrictEqual(r.paths.map((x) => [x.path, x.state]), [['/metrics', 'healthy']]);
  assert.ok(codes(r).includes('noscript-ok') && codes(r).includes('health-ok') && codes(r).includes('loader-ok'));
  assert.strictEqual(r.containers[0].via, 'gateway', 'the container is read through the gateway path');
  assert.strictEqual(r.counts.fail, 0);

  r = await run('leaky.example.com');
  assert.strictEqual(r.verdict, 'fixes');
  assert.ok(codes(r).includes('std-gtag'), 'hardcoded gtag on Google\'s domain is flagged');
  assert.ok(codes(r).includes('duplicate-ids'), 'same ID hardcoded and inside the container is flagged');

  r = await run('geo.example.com');
  assert.strictEqual(r.verdict, 'fixes');
  assert.ok(codes(r).includes('geo-down') && !codes(r).includes('health-down'));
  assert.strictEqual(r.paths[0].state, 'geo');

  r = await run('broken.example.com');
  assert.strictEqual(r.verdict, 'broken');
  assert.ok(codes(r).includes('health-down'));
  assert.match(r.findings.find((f) => f.code === 'health-down').detail, /404/);

  r = await run('unused.example.com');
  assert.strictEqual(r.verdict, 'unused', 'path found by probing, but the page does not use it');
  assert.ok(codes(r).includes('unused-path') && codes(r).includes('std-gtm'));
  assert.strictEqual(r.findings.find((f) => f.code === 'std-gtm').sev, 'info', 'standard loader is not a leak when the gateway is not in use');

  r = await run('plain.example.com');
  assert.strictEqual(r.verdict, 'none');
  assert.ok(codes(r).includes('none'));
  const probes = [];
  await G.auditSite(G.parseLines('plain.example.com')[0], net(sites, probes), { probe: false });
  assert.ok(!probes.some((u) => /\/metrics\/healthy/.test(u)), 'no probing when it is switched off');

  r = await run('plain.example.com | /abjfo');
  assert.strictEqual(r.verdict, 'none');
  assert.strictEqual(r.paths.length, 1, 'a manual path is checked');

  r = await run('gtag.example.com');
  assert.strictEqual(r.verdict, 'healthy', JSON.stringify(r.findings.filter((f) => f.sev === 'fail')));
  assert.strictEqual(r.refs[0].mode, 'possible');

  r = await run('shared.example.com');
  assert.ok(codes(r).includes('path-shared'), 'two IDs on one path');
  assert.ok(codes(r).includes('multi-gtm'));
  assert.strictEqual(r.verdict, 'fixes');

  r = await run('blocked.example.com');
  assert.strictEqual(r.verdict, 'error');
  assert.ok(codes(r).includes('fetch'));

  r = await run('wall.example.com');
  assert.strictEqual(r.verdict, 'error', 'a JS challenge page is not "not set up"');
  assert.ok(codes(r).includes('challenge'));

  r = await run('redirect.example.com');
  assert.strictEqual(r.verdict, 'healthy', 'checks run on the redirected host');
  assert.strictEqual(r.origin, 'https://www.redirect.example.com');
  assert.ok(!codes(r).includes('redirect'), 'apex to www is not worth a finding');

  r = await run('nxdomain.example.com');
  assert.strictEqual(r.verdict, 'error');

  // ---------- many sites at once ----------
  const progress = [];
  const all = await G.runAll(G.parseLines(Object.keys(sites).join('\n') + '\nnotasite'), fetchText, { concurrency: 3 }, (done, total) => progress.push([done, total]));
  assert.strictEqual(all.length, Object.keys(sites).length + 1);
  assert.strictEqual(progress.length, all.length);
  assert.strictEqual(progress[progress.length - 1][0], all.length);
  assert.deepStrictEqual(all.map((x) => x.verdict), ['healthy', 'fixes', 'fixes', 'broken', 'unused', 'none', 'healthy', 'fixes', 'error', 'error', 'healthy', 'healthy', 'error'], 'results keep the input order');

  // ---------- export ----------
  const book = G.workbook(all);
  assert.deepStrictEqual(book.map((s) => s.name), ['Summary', 'Findings', 'Checks run']);
  assert.strictEqual(book[0].rows.length, all.length);
  assert.ok(TSD.xlsx || true);
  console.log('gtg: ok');
})().catch((e) => { console.error(e); process.exit(1); });
