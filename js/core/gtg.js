// Google tag gateway (GTG) validator engine. Pure logic, no DOM: give it a site and a fetch function.
// Rules come from Google's setup guide (developers.google.com/tag-platform/tag-manager/gateway/setup-guide):
//   - a measurement path per container / standalone tag: not "/", max 100 characters, not already in use
//   - health checks: https://DOMAIN/PATH/healthy and https://DOMAIN/PATH/?validate_geo=healthy must both read "ok"
//   - GTM loader: /PATH/?id=GTM-XXXX (and &l=NAME for a custom data layer); standalone gtag: <script async src="/PATH/">
//   - the <noscript> snippet is not supported by the gateway and keeps pointing to www.googletagmanager.com
(function (root) {
  const TSD = (root.TSD = root.TSD || {});
  const COMMON_PATHS = ['metrics', 'gtm', 'gtg', 'analytics', 'tag', 'tags', 'scripts', 'stats', 'insights', 'gtag'];
  const VERDICTS = {
    healthy: { label: 'Healthy', tone: 'ok', rank: 0 },
    fixes: { label: 'Needs fixes', tone: 'warn', rank: 1 },
    unused: { label: 'Set up, not used', tone: 'warn', rank: 2 },
    broken: { label: 'Broken', tone: 'error', rank: 3 },
    none: { label: 'Not set up', tone: 'none', rank: 4 },
    error: { label: 'Could not check', tone: 'error', rank: 5 },
  };
  const ID_RE = /^(GTM|G|GT|AW|DC|MC)-[A-Z0-9]{4,15}$/i;
  const GOOGLE_HOSTS = /(?:www\.)?(?:googletagmanager\.com|google-analytics\.com|analytics\.google\.com|googleadservices\.com|googleads\.g\.doubleclick\.net|stats\.g\.doubleclick\.net|region\d+\.google-analytics\.com|fps\.goog)/gi;
  const uniq = (a) => [...new Set(a)];

  function rootDomain(host) {
    const p = String(host || '').toLowerCase().split('.');
    if (p.length <= 2) return p.join('.');
    const second = p[p.length - 2];
    return (p[p.length - 1].length === 2 && ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu'].includes(second) ? p.slice(-3) : p.slice(-2)).join('.');
  }
  const bare = (h) => String(h || '').toLowerCase().replace(/^www\./, '');

  // ---------- input ----------
  function normalizePath(p) {
    let s = String(p || '').trim();
    if (!s) return '';
    s = '/' + s.replace(/^\/+|\/+$/g, '');
    return s === '/' ? '' : s;
  }

  // "example.com", "https://example.com/page", "example.com | /metrics", "example.com, metrics"
  function parseLines(text) {
    const seen = new Set();
    const out = [];
    String(text || '').split(/\r?\n/).forEach((raw) => {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      const parts = line.split(/\s*[|,\t]\s*|\s+/).filter(Boolean);
      const site = parts[0];
      let url;
      try { url = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`); } catch (e) { url = null; }
      if (!url || !url.hostname.includes('.')) { out.push({ raw: line, error: `"${site}" isn't a website address.` }); return; }
      const path = normalizePath(parts[1]);
      const key = `${url.href}|${path}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ raw: line, url: url.href, host: url.hostname, path });
    });
    return out;
  }

  // ---------- page parsing ----------
  function attr(tag, name) {
    const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return m ? (m[2] != null ? m[2] : m[3] != null ? m[3] : m[4]) : null;
  }

  function classify(u, pageUrl, hasAsync) {
    const host = u.hostname.toLowerCase();
    const id = (u.searchParams.get('id') || '').toUpperCase();
    if (/(^|\.)googletagmanager\.com$/.test(host)) {
      if (/\/gtm\.js$/i.test(u.pathname)) return { kind: 'gtm', mode: 'standard', id };
      if (/\/gtag\/js$/i.test(u.pathname)) return { kind: 'gtag', mode: 'standard', id };
      return null;
    }
    if (/(^|\.)google-analytics\.com$/.test(host) && /\/(analytics|ga)\.js$/i.test(u.pathname)) return { kind: 'ua', mode: 'standard', id: '' };
    if (/(^|\.)googleadservices\.com$/.test(host) && /conversion/i.test(u.pathname)) return { kind: 'ads-legacy', mode: 'standard', id: '' };
    const page = new URL(pageUrl);
    if (bare(host) === bare(page.hostname)) {
      const p = u.pathname.replace(/\/+$/, '');
      if (/^(GTM|G|GT|AW|DC)-/i.test(id) && !/\.js$/i.test(u.pathname)) {
        return { kind: /^GTM-/.test(id) ? 'gtm' : 'gtag', mode: 'gateway', id, path: p };
      }
      if (/(gtm|gtag)(\/js)?(\.js)?$/i.test(u.pathname) || (/\.js$/i.test(u.pathname) && /^(GTM|G|GT|AW)-/i.test(id))) {
        return { kind: /^GTM-/.test(id) || /gtm/i.test(u.pathname) ? 'gtm' : 'gtag', mode: 'custom', id, path: p };
      }
      if (hasAsync && /^\/[\w-]+(\/[\w-]+)*\/$/.test(u.pathname) && !u.search) return { kind: 'gtag', mode: 'possible', id: '', path: p };
      return null;
    }
    if (rootDomain(host) === rootDomain(page.hostname) && (/^(GTM|G|GT|AW|DC)-/i.test(id) || /(gtm|gtag)/i.test(u.pathname))) {
      return { kind: /^GTM-/.test(id) || /gtm/i.test(u.pathname) ? 'gtm' : 'gtag', mode: 'subdomain', id, path: u.pathname.replace(/\/+$/, ''), host };
    }
    return null;
  }

  function parsePage(html, pageUrl) {
    const refs = [];
    const configs = [];
    const noscript = [];
    const add = (r, src, where) => refs.push({ ...r, src, where });
    const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = scriptRe.exec(html))) {
      const attrs = m[1];
      const body = m[2];
      const src = attr(attrs, 'src');
      if (src) {
        let u;
        try { u = new URL(src.replace(/&amp;/g, '&'), pageUrl); } catch (e) { continue; }
        const c = classify(u, pageUrl, /\basync\b/i.test(attrs));
        if (c) add(c, src, 'script tag');
        continue;
      }
      if (!body.trim()) continue;
      // GTM loader snippet (standard or gateway form): ...j.src='PREFIX'+i+dl...
      const srcAssign = /\.src\s*=\s*(['"])([^'"]*)\1\s*\+/.exec(body);
      if (srcAssign && /gtm\.start|dataLayer/.test(body)) {
        const call = /\(\s*window\s*,\s*document\s*,\s*['"]script['"]\s*,\s*['"][^'"]+['"]\s*,\s*['"]([^'"]*)['"]\s*\)/.exec(body);
        const idMatch = (call && call[1]) || (/GTM-[A-Z0-9]{4,12}/.exec(body) || [''])[0];
        const id = String(idMatch || '').toUpperCase();
        let u = null;
        try { u = new URL(srcAssign[2], pageUrl); } catch (e) { u = null; }
        if (u) {
          if (/googletagmanager\.com$/i.test(u.hostname)) add({ kind: 'gtm', mode: 'standard', id }, srcAssign[2] + (id || ''), 'inline snippet');
          else if (bare(u.hostname) === bare(new URL(pageUrl).hostname)) add({ kind: 'gtm', mode: 'gateway', id, path: u.pathname.replace(/\/+$/, '') }, srcAssign[2] + (id || ''), 'inline snippet');
          else add({ kind: 'gtm', mode: 'subdomain', id, path: u.pathname.replace(/\/+$/, ''), host: u.hostname }, srcAssign[2], 'inline snippet');
        }
      }
      // gtag/js injected from script code
      const inj = /googletagmanager\.com\/gtag\/js\?id=([A-Za-z0-9-]+)/g;
      let k;
      while ((k = inj.exec(body))) add({ kind: 'gtag', mode: 'standard', id: k[1].toUpperCase() }, `https://www.googletagmanager.com/gtag/js?id=${k[1]}`, 'inline script');
      const cfg = /gtag\(\s*['"]config['"]\s*,\s*['"]([^'"]+)['"]/g;
      while ((k = cfg.exec(body))) configs.push(k[1].toUpperCase());
    }
    const ifr = /<iframe\b[^>]*\bsrc\s*=\s*["']([^"']*ns\.html[^"']*)["']/gi;
    while ((m = ifr.exec(html))) {
      let u;
      try { u = new URL(m[1].replace(/&amp;/g, '&'), pageUrl); } catch (e) { continue; }
      noscript.push({ host: u.hostname, id: (u.searchParams.get('id') || '').toUpperCase(), firstParty: !/googletagmanager\.com$/i.test(u.hostname), src: m[1] });
    }
    const seen = new Set();
    const unique = refs.filter((r) => { const key = [r.kind, r.mode, r.path || '', r.id, r.src].join('|'); if (seen.has(key)) return false; seen.add(key); return true; });
    const hosts = uniq((html.match(GOOGLE_HOSTS) || []).map((h) => h.toLowerCase().replace(/^www\./, '')));
    return { refs: unique, configs: uniq(configs), noscript, hosts };
  }

  // ---------- network checks ----------
  async function get(fetchText, url) {
    try {
      const r = await fetchText(url);
      const text = r.text || '';
      return { url, status: r.status || 0, finalUrl: r.finalUrl || url, text, body: text.trim().slice(0, 160) };
    } catch (e) {
      return { url, status: 0, finalUrl: url, text: '', body: '', error: e.message };
    }
  }
  const isOk = (r) => r.status === 200 && r.text.trim().toLowerCase() === 'ok';
  const looksHtml = (t) => /<\s*(html|!doctype|body|head)\b/i.test(t.slice(0, 2000));

  function whyDown(r) {
    if (r.error) return `The check could not be made (${r.error}).`;
    if (/cloudflare|captcha|access denied|attention required|just a moment/i.test(r.text.slice(0, 3000)) && r.status >= 400) return `HTTP ${r.status} from the site's bot protection. Open the URL in a normal browser to confirm.`;
    if (r.status === 404) return 'HTTP 404: the path is not routed to Google (rule missing, or a lower priority than the default rule).';
    if (r.status >= 500) return `HTTP ${r.status}: the CDN could not reach the gateway origin (wrong origin host or Host header override).`;
    if (r.status >= 400) return `HTTP ${r.status}.`;
    if (looksHtml(r.text)) return 'The site answered with a normal web page instead of "ok": the path is not routed to Google.';
    return `Answered "${r.body.slice(0, 60)}" instead of "ok".`;
  }

  async function checkPath(fetchText, origin, path) {
    const [h, g] = await Promise.all([get(fetchText, `${origin}${path}/healthy`), get(fetchText, `${origin}${path}/?validate_geo=healthy`)]);
    const healthy = isOk(h);
    const geo = isOk(g);
    return {
      path, healthy: { ok: healthy, url: h.url, status: h.status, finalUrl: h.finalUrl, body: h.body, why: healthy ? '' : whyDown(h) },
      geo: { ok: geo, url: g.url, status: g.status, finalUrl: g.finalUrl, body: g.body, why: geo ? '' : whyDown(g) },
      state: healthy && geo ? 'healthy' : healthy ? 'geo' : 'down',
    };
  }

  async function pool(items, size, fn) {
    const out = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
    }));
    return out;
  }

  const BYPASS = [
    [/googletagmanager\.com\/(?:gtag\/js|gtm\.js)/i, 'loads a Google tag or container from googletagmanager.com'],
    [/google-analytics\.com\/(?:analytics|ga)\.js/i, 'loads the legacy analytics.js / ga.js from google-analytics.com'],
    [/googleadservices\.com\/pagead\/conversion/i, 'loads the legacy Ads conversion script from googleadservices.com'],
  ];

  function inspectContainer(text, id) {
    const info = { id, ok: false, ids: [], bypass: [], tagCount: 0, error: '' };
    try {
      const data = TSD.parser.extractContainerData(text);
      const c = TSD.decoder.decodeContainer(data, { containerId: id, kind: 'gtm', weightBytes: text.length });
      info.ok = true;
      info.tagCount = c.tags.length;
      const ids = [];
      c.tags.forEach((t) => {
        if (t.paused) return;
        const flat = JSON.stringify(t.paramsObj || {});
        (flat.match(/\b(?:GT?|MC|DC)-[A-Z0-9]{6,12}\b|\bAW-\d{6,12}\b/g) || []).forEach((x) => ids.push(x));
        if (t.fn === '__awct' && t.paramsObj && t.paramsObj.conversionId) ids.push(`AW-${String(t.paramsObj.conversionId).replace(/\D/g, '')}`);
        if (t.html) {
          BYPASS.forEach(([re, why]) => { if (re.test(t.html)) info.bypass.push({ tag: (t.names && (t.names.clean || t.names.spy || Object.values(t.names)[0])) || t.fn, why }); });
        }
      });
      info.ids = uniq(ids.map((x) => x.toUpperCase()));
    } catch (e) {
      info.error = e.message;
    }
    return info;
  }

  // Host-level bot walls (free hosts, Sucuri, Cloudflare, Incapsula...) answer scripts with a tiny challenge page.
  function challenge(text) {
    const t = String(text || '');
    if (t.length > 9000) return '';
    if (/slowAES|aes\.js|toNumbers\(/i.test(t)) return 'The host serves a JavaScript cookie challenge (common on free hosting).';
    if (/just a moment|checking your browser|cf-browser-verification|challenge-platform|_Incapsula_|sucuri|attention required|captcha|verify you are (a )?human/i.test(t)) return 'A bot-protection page was returned.';
    if (/enable javascript/i.test(t) && !/googletagmanager|<script[^>]+src/i.test(t)) return 'The page needs JavaScript to load.';
    return '';
  }

  const F = (sev, code, title, detail, fix, evidence) => ({ sev, code, title, detail: detail || '', fix: fix || '', evidence: evidence || [] });

  // ---------- one site ----------
  async function auditSite(entry, fetchText, opts) {
    const o = Object.assign({ probe: true }, opts);
    const res = {
      input: entry.raw, site: entry.url, host: entry.host, origin: '', verdict: 'error', summary: '', refs: [], paths: [], containers: [],
      hardcodedIds: [], hosts: [], findings: [], checks: [], scannedAt: Date.now(),
    };
    const add = (f) => res.findings.push(f);
    if (entry.error) { add(F('fail', 'input', 'Not a website address', entry.error)); res.summary = entry.error; return finish(res); }

    const page = await get(fetchText, entry.url);
    if (page.error || page.status >= 400 || !page.text) {
      const why = page.error || (page.status ? `HTTP ${page.status}. The site may block automated requests.` : 'Empty response.');
      add(F('fail', 'fetch', 'Page could not be read', why, 'Retry, or confirm the site is reachable and does not block automated requests.'));
      res.summary = why;
      return finish(res);
    }
    const wall = challenge(page.text);
    if (wall) {
      add(F('fail', 'challenge', 'The site answered with a browser check instead of its page', `${wall} The validator cannot see the real HTML, so it cannot tell whether the gateway is set up. This is not a "Not set up" result.`, 'Check this site in your own browser instead: open DevTools > Network, filter by the gateway path (for example /metrics/?id=GTM-), or use Tag Assistant. If you control the site, allow the validator through the bot protection.'));
      res.summary = 'Blocked by a browser check (JavaScript challenge). Could not read the real page.';
      return finish(res);
    }
    let finalUrl = page.finalUrl || entry.url;
    let origin;
    try { origin = new URL(finalUrl).origin; } catch (e) { origin = new URL(entry.url).origin; finalUrl = entry.url; }
    res.origin = origin;
    res.checks.push({ label: 'Home page', url: entry.url, status: page.status, ok: true, detail: finalUrl !== entry.url ? `Redirected to ${finalUrl}` : 'Read' });
    if (bare(new URL(finalUrl).hostname) !== bare(entry.host)) add(F('info', 'redirect', 'Site redirects to another domain', `${entry.host} redirected to ${new URL(finalUrl).hostname}. All checks ran on ${origin}.`));

    const parsed = parsePage(page.text, finalUrl);
    res.refs = parsed.refs;
    res.hosts = parsed.hosts;
    const gw = parsed.refs.filter((r) => r.mode === 'gateway');
    const possible = parsed.refs.filter((r) => r.mode === 'possible');
    const standard = parsed.refs.filter((r) => r.mode === 'standard' && (r.kind === 'gtm' || r.kind === 'gtag'));
    const legacy = parsed.refs.filter((r) => r.mode === 'standard' && (r.kind === 'ua' || r.kind === 'ads-legacy'));
    const sub = parsed.refs.filter((r) => r.mode === 'subdomain' || r.mode === 'custom');

    // paths to check
    const sources = new Map();
    const want = (p, why) => { if (p && !sources.has(p)) sources.set(p, why); };
    gw.forEach((r) => want(r.path, 'page'));
    possible.forEach((r) => want(r.path, 'page-possible'));
    if (entry.path) want(entry.path, 'manual');
    let probed = false;
    if (!sources.size && o.probe) {
      probed = true;
      COMMON_PATHS.forEach((p) => want(`/${p}`, 'probe'));
    }
    const list = [...sources.keys()];
    let results;
    if (probed) {
      const quick = await pool(list, 5, async (p) => { const h = await get(fetchText, `${origin}${p}/healthy`); return { p, ok: isOk(h) }; });
      results = await pool(quick.filter((x) => x.ok).map((x) => x.p), 3, (p) => checkPath(fetchText, origin, p));
      res.checks.push({ label: 'Probe common paths', url: `${origin}/{${COMMON_PATHS.join(',')}}/healthy`, status: 200, ok: true, detail: results.length ? `${results.length} path(s) answered "ok"` : 'None answered "ok"' });
    } else {
      results = await pool(list, 3, (p) => checkPath(fetchText, origin, p));
    }
    results.forEach((r) => { r.source = sources.get(r.path); res.paths.push(r); });
    res.paths.forEach((p) => {
      res.checks.push({ label: `${p.path}/healthy`, url: p.healthy.url, status: p.healthy.status, ok: p.healthy.ok, detail: p.healthy.ok ? 'ok' : p.healthy.why });
      res.checks.push({ label: `${p.path}/?validate_geo=healthy`, url: p.geo.url, status: p.geo.status, ok: p.geo.ok, detail: p.geo.ok ? 'ok' : p.geo.why });
    });
    const stateOf = (p) => (res.paths.find((x) => x.path === p) || {}).state || 'down';
    const confirmedPossible = possible.filter((r) => stateOf(r.path) !== 'down');
    possible.filter((r) => stateOf(r.path) === 'down').forEach((r) => { r.mode = 'unrelated'; });
    const gateway = gw.concat(confirmedPossible);

    // loaders served through the gateway + container internals
    const loaderText = {};
    for (const r of gateway.filter((x) => stateOf(x.path) !== 'down')) {
      const url = r.kind === 'gtm' && r.id ? `${origin}${r.path}/?id=${r.id}` : `${origin}${r.path}/`;
      const l = await get(fetchText, url);
      const good = l.status === 200 && l.text.length > 800 && !looksHtml(l.text) && /dataLayer|google_tag_manager|gtag|GTM-|G-[A-Z0-9]/.test(l.text);
      const matches = !r.id || l.text.toUpperCase().includes(r.id);
      r.loader = { url, status: l.status, ok: good, idFound: matches, bytes: l.text.length };
      res.checks.push({ label: `Loader ${r.kind === 'gtm' ? r.id : 'gtag'} via ${r.path}`, url, status: l.status, ok: good, detail: good ? (matches ? `${l.text.length} bytes of Google tag code` : 'JavaScript served, but the container ID was not found in it') : whyDown(l) });
      if (good && r.kind === 'gtm' && r.id) loaderText[r.id] = l.text;
    }

    const gtmIds = uniq(parsed.refs.filter((r) => r.kind === 'gtm' && r.id && /^GTM-/.test(r.id) && r.mode !== 'unrelated').map((r) => r.id));
    for (const id of gtmIds.slice(0, 5)) {
      let text = loaderText[id];
      let via = 'gateway';
      if (!text) {
        const std = await get(fetchText, `https://www.googletagmanager.com/gtm.js?id=${id}`);
        text = std.status === 200 ? std.text : '';
        via = 'google';
      }
      const info = text ? inspectContainer(text, id) : { id, ok: false, ids: [], bypass: [], tagCount: 0, error: 'Container could not be read.' };
      info.via = via;
      res.containers.push(info);
    }

    // hardcoded IDs: standalone Google tags and gtag('config') calls on the page itself
    const pageIds = uniq(parsed.configs.concat(parsed.refs.filter((r) => r.kind === 'gtag' && r.id).map((r) => r.id)));
    res.hardcodedIds = pageIds;

    // ---------- findings ----------
    const healthyPaths = res.paths.filter((p) => p.state === 'healthy').map((p) => p.path);
    const referenced = uniq(gateway.map((r) => r.path));
    const used = referenced.filter((p) => stateOf(p) !== 'down');

    referenced.forEach((p) => {
      const pr = res.paths.find((x) => x.path === p);
      const why = pr.source === 'manual' ? 'entered by you' : 'found in the page code';
      if (pr.state === 'healthy') add(F('pass', 'health-ok', `Health checks pass on ${p}`, `Both ${p}/healthy and ${p}/?validate_geo=healthy read "ok" (path ${why}).`, '', [`${pr.healthy.url} -> ${pr.healthy.status} "${pr.healthy.body}"`, `${pr.geo.url} -> ${pr.geo.status} "${pr.geo.body}"`]));
      if (pr.state === 'down') add(F('fail', 'health-down', `${p}/healthy does not read "ok"`, `The page loads Google tags from ${p}/, but the health check fails. ${pr.healthy.why}`, `On the CDN: add an origin for the tag's .fps.goog host, override the Host header to it, forward cookies and query strings, and add a path rule ${p}/* with higher priority than the default rule.`, [`${pr.healthy.url} -> ${pr.healthy.status} "${pr.healthy.body}"`]));
      if (pr.state === 'geo') add(F('fail', 'geo-down', `${p}/?validate_geo=healthy does not read "ok"`, `The gateway is reachable but visitor location is not reaching it. ${pr.geo.why}`, 'Pass X-Forwarded-CountryRegion (for example US-CA), or both X-Forwarded-Country and X-Forwarded-Region, from the CDN to the gateway origin.', [`${pr.geo.url} -> ${pr.geo.status} "${pr.geo.body}"`]));
    });

    gateway.forEach((r) => {
      if (r.loader && !r.loader.ok) add(F('fail', 'loader-bad', `${r.kind === 'gtm' ? r.id : 'Tag'} loader on ${r.path}/ did not return Google tag code`, `${r.loader.url} answered HTTP ${r.loader.status}${r.loader.bytes ? ` with ${r.loader.bytes} bytes that are not a Google tag` : ''}.`, 'Check that the path is bound to this container or tag ID and that query strings are forwarded.', [r.loader.url]));
      else if (r.loader && !r.loader.idFound) add(F('warn', 'loader-id', `${r.path}/ serves code, but ${r.id} was not found in it`, 'The path may be configured for a different container or tag.', 'Confirm the .fps.goog origin matches this ID.', [r.loader.url]));
      else if (r.loader && r.loader.ok) add(F('pass', 'loader-ok', `${r.kind === 'gtm' ? r.id : 'Google tag'} loads through ${r.path}/`, `${r.loader.url} returned ${r.loader.bytes} bytes of Google tag code.`));
    });

    // the same path serving two IDs
    const byPath = {};
    gateway.forEach((r) => { if (r.id) (byPath[r.path] = byPath[r.path] || new Set()).add(r.id); });
    Object.entries(byPath).forEach(([p, ids]) => { if (ids.size > 1) add(F('fail', 'path-shared', `${p}/ is used for ${ids.size} different IDs`, [...ids].join(', '), 'Each container or standalone tag needs its own unique measurement path.')); });

    // leaks to Google's own domain
    const googleGtm = uniq(standard.filter((r) => r.kind === 'gtm').map((r) => r.id || 'container'));
    const googleGtag = uniq(standard.filter((r) => r.kind === 'gtag').map((r) => r.id || 'tag'));
    const gatewayActive = used.length > 0;
    if (googleGtm.length) add(F(gatewayActive ? 'fail' : 'info', 'std-gtm', `GTM still loads from googletagmanager.com: ${googleGtm.join(', ')}`, gatewayActive ? 'The gateway works for other tags, but this container still loads (and fires) through Google\'s domain.' : 'The standard GTM loader is in use.', `Replace the loader URL with ${used[0] || '/PATH'}/?id=${googleGtm[0] === 'container' ? 'GTM-XXXX' : googleGtm[0]}.`, standard.filter((r) => r.kind === 'gtm').map((r) => `${r.where}: ${r.src}`)));
    if (googleGtag.length) add(F(gatewayActive ? 'fail' : 'info', 'std-gtag', `Hardcoded Google tag loads from googletagmanager.com: ${googleGtag.join(', ')}`, gatewayActive ? 'These hardcoded tags keep firing to a third-party domain even though the gateway is set up.' : 'A standalone gtag.js is loaded the standard way.', 'Move the tag into the gateway container, or give it its own measurement path and point <script async src="/PATH/"> at it.', standard.filter((r) => r.kind === 'gtag').map((r) => `${r.where}: ${r.src}`)));
    const hardcodedConfigs = parsed.configs.filter((id) => !gateway.some((r) => r.id === id));
    if (hardcodedConfigs.length && gatewayActive && !googleGtag.length) add(F('warn', 'inline-config', `Hardcoded gtag('config') calls: ${hardcodedConfigs.join(', ')}`, 'These run in the page code. If their gtag.js loads from Google\'s domain they fire to a third party.', 'Remove the hardcoded config calls and manage these IDs inside the GTM container, or load them through a gateway path.'));
    if (legacy.length) add(F('warn', 'legacy', 'Legacy Google scripts on the page', legacy.map((r) => r.src).join(', '), 'analytics.js, ga.js and conversion.js are not served by the gateway. Migrate to GA4 / Google tag.', legacy.map((r) => r.src)));

    // container internals
    res.containers.forEach((c) => {
      if (!c.ok) { add(F('warn', 'container-read', `${c.id} could not be inspected`, c.error)); return; }
      if (c.bypass.length && gatewayActive) add(F('fail', 'container-bypass', `${c.id} has Custom HTML that loads Google scripts directly`, c.bypass.map((b) => `${b.tag}: ${b.why}`).join('; '), 'Replace those tags with the built-in Google tag / Ads tags, which load through the gateway.'));
      const dupes = c.ids.filter((id) => pageIds.includes(id));
      if (dupes.length) add(F('warn', 'duplicate-ids', `${dupes.join(', ')} is in ${c.id} and also hardcoded on the page`, 'The same ID loaded twice can double count events, and the hardcoded copy fires to Google\'s own domain.', 'Keep it in one place, preferably inside the container.'));
    });

    if (gtmIds.length > 1) add(F('warn', 'multi-gtm', `${gtmIds.length} GTM containers on the page: ${gtmIds.join(', ')}`, 'Each container needs its own measurement path and gateway origin.', 'Confirm every container is routed, or consolidate to one.'));
    if (sub.length) add(F('warn', 'custom-loader', 'Tags load from a custom first-party loader, not a gateway path', sub.map((r) => `${r.where}: ${r.src}`).join(', '), 'A subdomain or custom loader (for example server-side GTM) is not the path-based Google tag gateway. Confirm which one the client intends.', sub.map((r) => r.src)));

    parsed.noscript.forEach((n) => {
      if (n.firstParty) add(F('warn', 'noscript', '<noscript> snippet points to the first-party domain', n.src, 'The gateway does not support <noscript>. Keep the standard ns.html iframe pointing to www.googletagmanager.com.'));
      else add(F('info', 'noscript-ok', '<noscript> iframe uses googletagmanager.com', 'Expected: Google tag gateway does not support the noscript snippet, so this stays on Google\'s domain.'));
    });
    const other = parsed.hosts.filter((h) => !/^googletagmanager\.com$/.test(h) || false);
    if (other.length) add(F('info', 'other-hosts', `Other Google hosts in the page code: ${other.join(', ')}`, 'Present in the HTML. Not every reference means a live request.', ''));

    if (!gw.length && !confirmedPossible.length && !healthyPaths.length) add(F('fail', 'none', 'No Google tag gateway found', `No tag is loaded from a first-party measurement path${probed ? ', and none of the common paths answered "ok"' : ''}.`, 'Follow the setup guide: choose a measurement path, route it on the CDN, then update the loader.'));
    if (!used.length && healthyPaths.length) add(F('warn', 'unused-path', `${healthyPaths.join(', ')} answers "ok", but the page does not use it`, 'The CDN side looks configured, yet the site still loads tags from Google\'s domain.', `Update the loader: GTM to ${healthyPaths[0]}/?id=GTM-XXXX, or standalone gtag to <script async src="${healthyPaths[0]}/">.`));
    if (!parsed.refs.length && !parsed.configs.length) add(F('info', 'no-tags', 'No Google tag loader in the page HTML', 'Tags injected after JavaScript runs (or by a consent tool) cannot be seen in static HTML.', 'Check in Tag Assistant: hits should be sent to the measurement path.'));
    add(F('info', 'static', 'Static check', 'This check reads the HTML and the published container. Scripts added after page load are not visible. In Tag Assistant, Summary > Output > Hits Sent should show hits routed to the measurement path.'));

    // ---------- verdict ----------
    const fails = res.findings.filter((f) => f.sev === 'fail');
    const brokenRef = gateway.some((r) => stateOf(r.path) === 'down' || (r.loader && !r.loader.ok));
    if (used.length && !brokenRef && !fails.length) { res.verdict = 'healthy'; res.summary = `Gateway on ${used.join(', ')} is healthy and nothing loads from Google's domain.`; }
    else if (used.length && !brokenRef) { res.verdict = 'fixes'; res.summary = fails[0].title; }
    else if (gateway.length) { res.verdict = 'broken'; res.summary = (fails[0] || {}).title || 'The gateway path in the page does not work.'; }
    else if (healthyPaths.length) { res.verdict = 'unused'; res.summary = `${healthyPaths[0]} answers "ok" but the site does not load tags through it.`; }
    else { res.verdict = 'none'; res.summary = sub.length ? 'Uses a custom first-party loader, not the Google tag gateway.' : 'No Google tag gateway setup found.'; }
    return finish(res);
  }

  function finish(res) {
    const order = { fail: 0, warn: 1, info: 2, pass: 3 };
    res.findings.sort((a, b) => order[a.sev] - order[b.sev]);
    if (res.verdict === 'error' || !VERDICTS[res.verdict]) res.verdict = 'error';
    res.counts = { fail: 0, warn: 0, info: 0, pass: 0 };
    res.findings.forEach((f) => { res.counts[f.sev]++; });
    return res;
  }

  async function runAll(entries, fetchText, opts, onProgress) {
    const o = Object.assign({ concurrency: 3 }, opts);
    let done = 0;
    return pool(entries, o.concurrency, async (entry, index) => {
      let r;
      try { r = await auditSite(entry, fetchText, o); } catch (e) { r = finish({ input: entry.raw, site: entry.url, host: entry.host, verdict: 'error', summary: e.message, findings: [F('fail', 'crash', 'Check failed', e.message)], refs: [], paths: [], containers: [], checks: [], hardcodedIds: [], hosts: [], scannedAt: Date.now() }); }
      done++;
      if (onProgress) onProgress(done, entries.length, r, index);
      return r;
    });
  }

  // ---------- export ----------
  const tone = (v) => (VERDICTS[v] || VERDICTS.error).tone;
  const cellTone = (t) => (t === 'ok' ? 'ok' : t === 'warn' ? 'warn' : t === 'error' ? 'error' : 'missing');
  function workbook(results) {
    const when = new Date().toLocaleString();
    const pathText = (r) => uniq(r.paths.filter((p) => p.state !== 'down' || p.source !== 'probe').map((p) => p.path)).join(', ') || '-';
    const mark = (ok) => ({ v: ok ? 'ok' : 'FAIL', s: ok ? 'ok' : 'error' });
    const summary = {
      name: 'Summary', title: 'Google tag gateway validator', note: `Checked ${when}. Health URLs: DOMAIN/PATH/healthy and DOMAIN/PATH/?validate_geo=healthy must both read "ok".`,
      header: ['Site', 'Verdict', 'Gateway path', '/healthy', 'validate_geo', 'GTM containers', 'Hardcoded Google IDs', 'Failures', 'Warnings', 'Summary'],
      widths: [30, 16, 18, 11, 13, 26, 26, 10, 10, 60],
      rows: results.map((r) => {
        const used = r.paths.find((p) => p.state !== 'down') || r.paths[0];
        return [r.host || r.input, { v: (VERDICTS[r.verdict] || VERDICTS.error).label, s: cellTone(tone(r.verdict)) }, pathText(r),
          used ? mark(used.healthy.ok) : '-', used ? mark(used.geo.ok) : '-', r.containers.map((c) => c.id).join(', ') || '-', r.hardcodedIds.join(', ') || '-',
          r.counts ? r.counts.fail : 0, r.counts ? r.counts.warn : 0, r.summary];
      }),
    };
    const findings = {
      name: 'Findings', header: ['Site', 'Severity', 'Code', 'Finding', 'Detail', 'Fix', 'Evidence'], widths: [28, 10, 16, 44, 56, 56, 60],
      rows: results.flatMap((r) => r.findings.filter((f) => f.sev !== 'pass' || true).map((f) => [r.host || r.input, { v: f.sev.toUpperCase(), s: f.sev === 'fail' ? 'error' : f.sev === 'warn' ? 'warn' : f.sev === 'pass' ? 'ok' : 'info' }, f.code, f.title, f.detail, f.fix, f.evidence.join('\n')])),
    };
    const checks = {
      name: 'Checks run', header: ['Site', 'Check', 'URL', 'HTTP', 'Result', 'Detail'], widths: [28, 34, 70, 8, 10, 70],
      rows: results.flatMap((r) => r.checks.map((c) => [r.host || r.input, c.label, c.url, c.status, mark(c.ok), c.detail])),
    };
    return [summary, findings, checks];
  }

  TSD.gtg = { parseLines, parsePage, auditSite, runAll, workbook, normalizePath, checkPath, COMMON_PATHS, VERDICTS, rootDomain };
})(typeof globalThis !== 'undefined' ? globalThis : window);
