/* global acquireVsCodeApi */
(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const app = document.getElementById('app');

  let state = {
    name: '',
    summary: null,
    pageSize: 100,
    page: 0,
    total: 0,
    rows: [],
    selected: null,
    tab: 'schema',
    req: 0,
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function post(msg) {
    state.req += 1;
    vscode.postMessage({ ...msg, req: state.req });
  }

  function fmtSize(n) {
    if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
  }

  function renderShell() {
    const s = state.summary;
    const warnChip = s.warningCount > 0 ? `<span class="chip warn"><b>Checks:</b> ${s.warningCount}</span>` : '<span class="chip"><b>Health:</b> OK</span>';

    app.innerHTML = `
      <div class="top">
        <div class="title">
          <span class="name">${esc(state.name)}</span>
          <span class="kind">Apache ORC ${esc(s.version)} · ${esc(s.compression)} · ${fmtSize(s.fileSize)} · 100% offline</span>
        </div>
        <div class="summary">
          <span class="chip"><b>Rows:</b> ${s.rowCount.toLocaleString()}</span>
          <span class="chip"><b>Stripes:</b> ${s.stripeCount}</span>
          <span class="chip"><b>Columns:</b> ${s.leafColumnCount}</span>
          <span class="chip"><b>Writer:</b> ${esc(s.writer)}</span>
          ${warnChip}
        </div>
        <div class="toolbar">
          <input id="q" type="search" placeholder="Filter columns by name, path, type or stats..." />
          <select id="statusFilter">
            <option value="">All columns</option>
            <option value="nulls">Has NULLs</option>
            <option value="ok">Non-null only</option>
          </select>
          <button id="filterBtn" type="button">Filter</button>
          <span class="sep"></span>
          <div id="protools"></div>
        </div>
        <div class="tabs">
          <button class="tab on" data-tab="schema" type="button">Schema &amp; Stats (${s.columnCount})</button>
          <button class="tab" data-tab="stripes" type="button">Stripes (${s.stripeCount})</button>
          <button class="tab" data-tab="findings" type="button">Health &amp; Metadata (${s.warningCount + (s.userMetadata ? s.userMetadata.length : 0)})</button>
        </div>
        <div id="hint" class="hint">${s.codecNote ? esc(s.codecNote) : ''}</div>
      </div>
      <div class="main">
        <div id="leftPane" class="tablewrap"></div>
        <div id="detail" class="detail"><p class="muted">Select a schema column to inspect ORC type details, min/max/sum statistics and file header bytes.</p></div>
      </div>
      <div class="pager">
        <button id="prev" type="button">Prev</button>
        <span id="pageInfo"></span>
        <button id="next" type="button">Next</button>
      </div>
    `;

    const q = document.getElementById('q');
    const stSel = document.getElementById('statusFilter');
    const runFilter = () => {
      state.page = 0;
      post({ type: 'filter', filter: { text: q.value, status: stSel.value } });
    };
    document.getElementById('filterBtn').addEventListener('click', runFilter);
    q.addEventListener('keydown', (e) => { if (e.key === 'Enter') runFilter(); });
    stSel.addEventListener('change', runFilter);

    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((b) => b.classList.remove('on'));
        btn.classList.add('on');
        state.tab = btn.dataset.tab;
        renderPane();
      });
    });

    document.getElementById('prev').addEventListener('click', () => {
      if (state.page > 0) { state.page -= 1; loadPage(); }
    });
    document.getElementById('next').addEventListener('click', () => {
      if ((state.page + 1) * state.pageSize < state.total) { state.page += 1; loadPage(); }
    });
  }

  function loadPage() {
    post({ type: 'page', from: state.page * state.pageSize, n: state.pageSize });
  }

  function renderPane() {
    const left = document.getElementById('leftPane');
    const pager = document.querySelector('.pager');
    const s = state.summary;

    if (state.tab === 'stripes') {
      pager.style.display = 'none';
      const rows = (s.stripes || []).map((st) => `<tr>
        <td class="num">${st.index}</td>
        <td class="num">${st.offset}</td>
        <td class="num">${st.indexLength}</td>
        <td class="num">${st.dataLength}</td>
        <td class="num">${st.footerLength}</td>
        <td class="num"><strong>${st.numberOfRows.toLocaleString()}</strong></td>
        <td class="num">${st.avgBytesPerRow}</td>
      </tr>`).join('');
      left.innerHTML = `<table id="grid">
        <thead><tr><th class="num">#</th><th class="num">Offset (B)</th><th class="num">Index (B)</th><th class="num">Data (B)</th><th class="num">Footer (B)</th><th class="num">Rows</th><th class="num">Avg B/Row</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="7" class="muted">No stripes decoded in this file.</td></tr>'}</tbody>
      </table>`;
      return;
    }

    if (state.tab === 'findings') {
      pager.style.display = 'none';
      const fRows = (s.findings || []).map((f) => `<tr>
        <td class="${f.severity === 'error' ? 'bad' : ''}">${esc(f.severity.toUpperCase())}</td>
        <td>${esc(f.category)}</td>
        <td><code>${esc(f.column)}</code></td>
        <td>${esc(f.finding)}</td>
      </tr>`).join('');
      const mRows = (s.userMetadata || []).map((m) => `<tr>
        <td><code>${esc(m.name)}</code></td>
        <td><code>${esc(m.value)}</code></td>
      </tr>`).join('');
      left.innerHTML = `
        <table id="grid"><thead><tr><th>Severity</th><th>Category</th><th>Target</th><th>Finding</th></tr></thead>
        <tbody>${fRows || '<tr><td colspan="4" class="muted">All ORC storage and stripe health checks passed.</td></tr>'}</tbody></table>
        <div style="padding:10px 8px 4px;"><strong>User Metadata (${(s.userMetadata || []).length})</strong></div>
        <table id="grid"><thead><tr><th>Key</th><th>Value</th></tr></thead>
        <tbody>${mRows || '<tr><td colspan="2" class="muted">No user metadata entries in ORC footer.</td></tr>'}</tbody></table>
      `;
      return;
    }

    pager.style.display = 'flex';
    const body = state.rows.map((r) => {
      const sel = state.selected === r.colId ? ' class="sel"' : '';
      const indent = '&nbsp;'.repeat(Math.min(8, r.depth * 2));
      const nullBadge = r.hasNull ? '<span class="badge-muted">NULLS</span>' : '';
      return `<tr data-idx="${r.colId}"${sel}>
        <td class="num">${r.colId}</td>
        <td>${indent}<strong>${esc(r.path)}</strong>${nullBadge}</td>
        <td><code>${esc(r.type)}</code></td>
        <td class="num">${r.numberOfValues.toLocaleString()}</td>
        <td><code>${esc(r.min || '-')}</code></td>
        <td><code>${esc(r.max || '-')}</code></td>
      </tr>`;
    }).join('');
    left.innerHTML = `<table id="grid">
      <thead><tr><th class="num">ID</th><th>Column Path</th><th>ORC Type</th><th class="num">Values</th><th>Min</th><th>Max</th></tr></thead>
      <tbody>${body || '<tr><td colspan="6" class="muted">No matching columns.</td></tr>'}</tbody>
    </table>`;

    left.querySelectorAll('tbody tr[data-idx]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const idx = Number(tr.dataset.idx);
        state.selected = idx;
        left.querySelectorAll('tbody tr').forEach((row) => row.classList.toggle('sel', Number(row.dataset.idx) === idx));
        post({ type: 'detail', index: idx });
      });
    });

    const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
    document.getElementById('pageInfo').textContent = `Page ${state.page + 1} of ${pages} (${state.total} columns)`;
    document.getElementById('prev').disabled = state.page <= 0;
    document.getElementById('next').disabled = (state.page + 1) * state.pageSize >= state.total;
  }

  function renderDetail(d) {
    const el = document.getElementById('detail');
    if (!d) {
      el.innerHTML = '<p class="muted">No column selected.</p>';
      return;
    }
    const pairs = [
      ['Column ID', String(d.colId)],
      ['Path', d.path],
      ['ORC Type', d.type],
      ['Kind', d.kind],
      ['Values', d.numberOfValues.toLocaleString()],
      ['Has NULLs', d.hasNull ? 'Yes' : 'No'],
      ['Min', d.min || '-'],
      ['Max', d.max || '-'],
      ['Sum / Detail', d.sum || d.detail || '-'],
    ];
    const rows = pairs.map(([k, v]) => `<tr><td><strong>${esc(k)}</strong></td><td><code>${esc(v)}</code></td></tr>`).join('');
    const fItems = (d.findings || []).map((f) => `<li><strong>[${esc(f.severity.toUpperCase())}] ${esc(f.category)}:</strong> ${esc(f.finding)}</li>`).join('');
    el.innerHTML = `
      <div class="dhead"><strong>${esc(d.path)}</strong><span class="muted">col #${d.colId}</span></div>
      <table class="splits"><thead><tr><th>Field</th><th>Value</th></tr></thead><tbody>${rows}</tbody></table>
      ${fItems ? `<div class="attr-head"><strong>Checks (${d.findings.length})</strong></div><ul class="findings-list">${fItems}</ul>` : ''}
      <div class="attr-head"><strong>ORC Header Preview (Hex)</strong></div>
      <pre class="attr-json">${esc(d.hexPreview || '')}</pre>
    `;
  }

  window.addEventListener('message', (ev) => {
    const m = ev.data;
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'init':
        if (m.error) {
          app.innerHTML = `<div class="error"><strong>Could not open ${esc(m.name)}</strong><p>${esc(m.error)}</p></div>`;
          return;
        }
        state.name = m.name;
        state.summary = m.summary;
        state.pageSize = m.pageSize || 100;
        state.page = 0;
        renderShell();
        loadPage();
        return;
      case 'pageResult':
        state.total = m.total;
        state.rows = m.rows || [];
        renderPane();
        if (state.rows.length && state.selected == null) {
          state.selected = state.rows[0].colId;
          post({ type: 'detail', index: state.selected });
        }
        return;
      case 'filterResult':
        state.total = m.count;
        document.getElementById('hint').textContent = m.count < m.total ? `Showing ${m.count} of ${m.total} columns.` : '';
        loadPage();
        return;
      case 'detailResult':
        renderDetail(m.detail);
        return;
      case 'zovoAlso': {
        const anchor = m.anchor && document.getElementById(m.anchor);
        if (anchor && m.html) {
          const old = document.querySelector('.zovo-also');
          if (old) old.remove();
          anchor.insertAdjacentHTML('afterend', m.html);
        }
        return;
      }
      case 'hint':
        if (document.getElementById('hint')) document.getElementById('hint').textContent = m.text || '';
        return;
      default:
    }
  });

  post({ type: 'ready' });
})();
