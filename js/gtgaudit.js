// GTG Validator screen: paste many websites, check each for Google tag gateway, filter and export.
(function (root) {
  const TSD = (root.TSD = root.TSD || {});
  const G = () => TSD.gtg;
  const KEY = 'dl-gtg-sites';
  const MAX_SITES = 50;
  const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const store = (v) => { try { if (v === undefined) return localStorage.getItem(KEY) || ''; localStorage.setItem(KEY, v); } catch (e) {} return ''; };
  const ICON = { fail: '✕', warn: '!', info: 'i', pass: '✓' };
  const ORDER = ['healthy', 'fixes', 'unused', 'broken', 'none', 'error'];

  const S = { el: null, text: store(), probe: true, running: false, done: 0, total: 0, entries: [], results: [], filter: 'all', open: new Set(), notice: '' };

  function render(el) {
    S.el = el;
    el.innerHTML = `
      <section class="gtg">
        <div class="module-kicker">GOOGLE TAG GATEWAY</div>
        <h1 class="gtg-title">GTG Validator</h1>
        <p class="gtg-lead">Check many websites at once: is Google tag gateway really set up, do both health URLs read <b>ok</b>, and do any tags still fire to Google's own domain?</p>
        <div class="gtg-card">
          <label for="gtgSites" class="gtg-label">Websites, one per line</label>
          <textarea id="gtgSites" rows="6" spellcheck="false" placeholder="example.com&#10;shop.example.com | /metrics&#10;https://another-client.com/landing"></textarea>
          <div class="gtg-hint">Optional: add <code>| /path</code> to test a measurement path the page does not show.</div>
          <div class="gtg-row">
            <label class="gtg-check"><input type="checkbox" id="gtgProbe"> Probe common paths (/metrics, /gtm, /gtg, /analytics...) when the page shows none</label>
            <span class="gtg-spacer"></span>
            <button type="button" class="btn-outline" data-act="clear">Clear</button>
            <button type="button" class="btn-primary" id="gtgRun" data-act="run">Validate sites</button>
          </div>
          <details class="gtg-how"><summary>What is checked</summary>
            <ul>
              <li>Health URLs <code>DOMAIN/PATH/healthy</code> and <code>DOMAIN/PATH/?validate_geo=healthy</code>: both must read <b>ok</b>.</li>
              <li>How GTM loads: <code>/PATH/?id=GTM-XXXX</code> is the gateway form; <code>googletagmanager.com/gtm.js</code> is the standard form.</li>
              <li>How each Google tag loads: <code>&lt;script async src="/PATH/"&gt;</code> against <code>googletagmanager.com/gtag/js</code>, hardcoded <code>gtag('config')</code> calls and legacy scripts.</li>
              <li>Inside the published container: Custom HTML that loads Google scripts directly, and IDs also hardcoded on the page.</li>
              <li>Several containers, one path used twice, <code>&lt;noscript&gt;</code> use, custom subdomain loaders.</li>
              <li>This is a static check of the page HTML. Scripts added after the page loads are not visible; confirm in Tag Assistant.</li>
            </ul>
          </details>
        </div>
        <div id="gtgNotice" class="gtg-notice" hidden></div>
        <div id="gtgOut"></div>
      </section>`;
    el.querySelector('#gtgSites').value = S.text;
    el.querySelector('#gtgProbe').checked = S.probe;
    bind(el);
    paintOut();
  }

  function bind(el) {
    const ta = el.querySelector('#gtgSites');
    ta.addEventListener('input', () => { S.text = ta.value; store(S.text); });
    el.querySelector('#gtgProbe').addEventListener('change', (e) => { S.probe = e.target.checked; });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'run') run();
      if (act === 'clear') { S.text = ''; store(''); S.results = []; S.entries = []; S.notice = ''; ta.value = ''; paintOut(); notice(''); }
      if (act === 'filter') { S.filter = b.dataset.v; paintOut(); }
      if (act === 'toggle') { const i = b.dataset.i; if (S.open.has(i)) S.open.delete(i); else S.open.add(i); paintOut(); }
      if (act === 'recheck') recheck(Number(b.dataset.i));
      if (act === 'xlsx') TSD.xlsx.download('Digital Lens - GTG validation.xlsx', G().workbook(done()));
      if (act === 'csv') download('Digital Lens - GTG validation.csv', csv(done()), 'text/csv');
      if (act === 'json') copy(JSON.stringify(done().map(slim), null, 2), b);
    });
  }

  const done = () => S.results.filter(Boolean);
  function notice(msg) { const n = S.el && S.el.querySelector('#gtgNotice'); if (!n) return; n.hidden = !msg; n.textContent = msg || ''; }

  async function run() {
    if (S.running) return;
    const ta = S.el.querySelector('#gtgSites');
    S.text = ta.value; store(S.text);
    let entries = G().parseLines(S.text);
    if (!entries.length) { notice('Enter at least one website.'); return; }
    if (entries.length > MAX_SITES) { notice(`Checking the first ${MAX_SITES} of ${entries.length} sites.`); entries = entries.slice(0, MAX_SITES); } else notice('');
    const backend = await TSD.net.detect();
    if (backend.mode === 'direct') { notice('The validator needs the hosted proxy or the local server to read other websites. Add your proxy URL in Settings, or run node server.js.'); return; }
    S.running = true; S.entries = entries; S.results = new Array(entries.length); S.done = 0; S.total = entries.length; S.open = new Set(); S.filter = 'all';
    S.el.querySelector('#gtgRun').disabled = true; S.el.querySelector('#gtgRun').textContent = 'Validating...';
    paintOut();
    await G().runAll(entries, TSD.net.fetchText, { probe: S.probe, concurrency: 3 }, (n, total, r, index) => { S.done = n; S.results[index] = r; paintOut(); });
    S.running = false;
    const btn = S.el && S.el.querySelector('#gtgRun');
    if (btn) { btn.disabled = false; btn.textContent = 'Validate sites'; }
    paintOut();
  }

  async function recheck(i) {
    const entry = S.entries[i];
    if (!entry || S.running) return;
    S.results[i] = Object.assign({}, S.results[i], { verdict: 'error', summary: 'Checking again...', findings: [], counts: { fail: 0, warn: 0, info: 0, pass: 0 }, paths: [], checks: [], refs: [], containers: [], hardcodedIds: [] });
    paintOut();
    S.results[i] = await G().auditSite(entry, TSD.net.fetchText, { probe: S.probe });
    paintOut();
  }

  // ---------- results ----------
  function paintOut() {
    const out = S.el && S.el.querySelector('#gtgOut');
    if (!out) return;
    if (!S.total) { out.innerHTML = ''; return; }
    const res = done();
    const count = (v) => res.filter((r) => r.verdict === v).length;
    const chip = (v, label, n) => `<button type="button" class="gtg-chip ${S.filter === v ? 'on' : ''} ${v === 'all' ? '' : G().VERDICTS[v].tone}" data-act="filter" data-v="${v}">${label} <b>${n}</b></button>`;
    const shown = res.map((r, i) => [r, S.results.indexOf(r)]).filter(([r]) => S.filter === 'all' || r.verdict === S.filter);
    out.innerHTML = `
      ${S.running ? `<div class="gtg-progress"><span style="width:${Math.round((S.done / S.total) * 100)}%"></span></div><div class="gtg-prog-text">Checked ${S.done} of ${S.total} sites</div>` : ''}
      <div class="gtg-bar">
        <div class="gtg-chips">${chip('all', 'All', res.length)}${ORDER.filter((v) => count(v)).map((v) => chip(v, G().VERDICTS[v].label, count(v))).join('')}</div>
        <div class="gtg-exports">
          <button type="button" class="btn-outline" data-act="xlsx" ${res.length ? '' : 'disabled'}>Excel</button>
          <button type="button" class="btn-outline" data-act="csv" ${res.length ? '' : 'disabled'}>CSV</button>
          <button type="button" class="btn-outline" data-act="json" ${res.length ? '' : 'disabled'}>Copy JSON</button>
        </div>
      </div>
      <div class="gtg-table" role="table">
        <div class="gtg-head" role="row"><span>Website</span><span>Verdict</span><span>Gateway path</span><span>/healthy</span><span>validate_geo</span><span>Issues</span><span></span></div>
        ${shown.map(([r, i]) => row(r, i)).join('') || '<div class="gtg-empty">No sites in this filter.</div>'}
      </div>`;
  }

  const mark = (p, k) => (!p ? '<span class="gtg-dash">-</span>' : p[k].ok ? '<span class="gtg-yes" title="Reads ok">✓ ok</span>' : '<span class="gtg-no" title="Does not read ok">✕ fail</span>');
  function row(r, i) {
    const v = G().VERDICTS[r.verdict] || G().VERDICTS.error;
    const best = r.paths.find((p) => p.state !== 'down') || r.paths.find((p) => p.source !== 'probe') || null;
    const open = S.open.has(String(i));
    const c = r.counts || { fail: 0, warn: 0 };
    return `<div class="gtg-item ${open ? 'open' : ''}">
      <div class="gtg-line" role="row" data-act="toggle" data-i="${i}">
        <span class="gtg-site"><b>${esc(r.host || r.input)}</b><small>${esc(r.summary || '')}</small></span>
        <span><i class="gtg-pill ${v.tone}">${v.label}</i></span>
        <span class="mono">${best ? esc(best.path + '/') : '<span class="gtg-dash">-</span>'}</span>
        <span>${mark(best, 'healthy')}</span>
        <span>${mark(best, 'geo')}</span>
        <span>${c.fail ? `<i class="gtg-count fail">${c.fail}</i>` : ''}${c.warn ? `<i class="gtg-count warn">${c.warn}</i>` : ''}${!c.fail && !c.warn ? '<span class="gtg-dash">0</span>' : ''}</span>
        <span class="gtg-caret">${open ? '▾' : '▸'}</span>
      </div>
      ${open ? detail(r, i) : ''}
    </div>`;
  }

  function detail(r, i) {
    const f = (x) => `<li class="gtg-f ${x.sev}"><span class="gtg-ico">${ICON[x.sev]}</span><div><b>${esc(x.title)}</b>${x.detail ? `<p>${esc(x.detail)}</p>` : ''}${x.fix ? `<p class="gtg-fix"><b>Fix:</b> ${esc(x.fix)}</p>` : ''}${x.evidence.length ? `<p class="gtg-ev">${x.evidence.map((e) => `<code>${esc(e)}</code>`).join('')}</p>` : ''}</div></li>`;
    const refs = r.refs.filter((x) => x.mode !== 'unrelated');
    const modeText = { gateway: 'Gateway path', standard: 'Google domain', possible: 'Possible gateway', custom: 'First-party custom', subdomain: 'Subdomain loader' };
    return `<div class="gtg-detail">
      <div class="gtg-actions"><a class="btn-text" href="${esc(r.site || '#')}" target="_blank" rel="noopener">Open site</a><button type="button" class="btn-text" data-act="recheck" data-i="${i}">Check again</button></div>
      <h4>Findings</h4><ul class="gtg-findings">${r.findings.map(f).join('')}</ul>
      ${refs.length ? `<h4>Google tag loaders in the page</h4><div class="gtg-mini"><div class="gtg-mini-h"><span>Type</span><span>Loads from</span><span>ID</span><span>Where</span></div>${refs.map((x) => `<div><span>${esc(x.kind)}</span><span>${esc(modeText[x.mode] || x.mode)}${x.path ? ` <code>${esc(x.path)}/</code>` : ''}</span><span>${esc(x.id || '-')}</span><span>${esc(x.where)}</span></div>`).join('')}</div>` : ''}
      ${r.containers.length ? `<h4>GTM containers</h4><div class="gtg-mini"><div class="gtg-mini-h"><span>Container</span><span>Read via</span><span>Tags</span><span>Google IDs inside</span></div>${r.containers.map((c) => `<div><span>${esc(c.id)}</span><span>${c.via === 'gateway' ? 'Gateway path' : 'Google'}</span><span>${c.ok ? c.tagCount : esc(c.error)}</span><span>${esc(c.ids.join(', ') || '-')}</span></div>`).join('')}</div>` : ''}
      ${r.hardcodedIds.length ? `<p class="gtg-small"><b>Hardcoded Google IDs on the page:</b> ${esc(r.hardcodedIds.join(', '))}</p>` : ''}
      <h4>Checks run</h4><div class="gtg-mini gtg-checks"><div class="gtg-mini-h"><span>Check</span><span>URL</span><span>HTTP</span><span>Result</span></div>${r.checks.map((c) => `<div><span>${esc(c.label)}</span><span class="mono"><a href="${esc(c.url)}" target="_blank" rel="noopener">${esc(c.url)}</a></span><span>${esc(c.status || '-')}</span><span class="${c.ok ? 'gtg-yes' : 'gtg-no'}" title="${esc(c.detail || '')}">${c.ok ? '✓' : '✕'} ${esc(c.detail || '')}</span></div>`).join('')}</div>
    </div>`;
  }

  // ---------- export ----------
  const slim = (r) => ({ site: r.site, verdict: r.verdict, summary: r.summary, origin: r.origin, paths: r.paths, loaders: r.refs, containers: r.containers, hardcodedIds: r.hardcodedIds, findings: r.findings.map(({ sev, code, title, detail, fix, evidence }) => ({ sev, code, title, detail, fix, evidence })), checkedAt: new Date(r.scannedAt).toISOString() });
  function csv(res) {
    const q = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const head = ['Site', 'Verdict', 'Gateway path', '/healthy', 'validate_geo', 'GTM containers', 'Hardcoded IDs', 'Failures', 'Warnings', 'Summary'];
    const rows = res.map((r) => { const p = r.paths.find((x) => x.state !== 'down') || r.paths[0]; return [r.host || r.input, (G().VERDICTS[r.verdict] || {}).label, p ? p.path : '', p ? (p.healthy.ok ? 'ok' : 'FAIL') : '', p ? (p.geo.ok ? 'ok' : 'FAIL') : '', r.containers.map((c) => c.id).join(' '), r.hardcodedIds.join(' '), r.counts.fail, r.counts.warn, r.summary]; });
    return '﻿' + [head, ...rows].map((l) => l.map(q).join(',')).join('\r\n');
  }
  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  function copy(text, btn) {
    const ok = () => { const t = btn.textContent; btn.textContent = 'Copied'; setTimeout(() => { btn.textContent = t; }, 1400); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, () => download('gtg-validation.json', text, 'application/json'));
    else download('gtg-validation.json', text, 'application/json');
  }

  TSD.gtgAudit = { render, _state: S };
})(typeof globalThis !== 'undefined' ? globalThis : window);
