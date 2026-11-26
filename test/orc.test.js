'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseOrcBuffer,
  buildSampleOrcBuffer,
  buildAuditMarkdown,
  buildDiffMarkdown,
  buildMetadataCsv,
  buildMetadataMarkdown,
} = require('../src/orc');
const { OrcViewModel } = require('../src/view');
const { editorHtml, csp } = require('../src/html');

test('decodes ZLIB-compressed Apache ORC binary buffer with schema, stripes and column stats', () => {
  const buf = buildSampleOrcBuffer({ zlib: true, rows: 125400 });
  const parsed = parseOrcBuffer(buf, 'events.orc');
  assert.equal(parsed.headerMagic, 'ORC');
  assert.equal(parsed.footerDecoded, true);
  assert.equal(parsed.stats.compression, 'ZLIB');
  assert.equal(parsed.stats.version, '0.12');
  assert.equal(parsed.stats.rowCount, 125400);
  assert.equal(parsed.stats.stripeCount, 3);
  assert.equal(parsed.stats.leafColumnCount, 7);
  assert.equal(parsed.userMetadata.length, 2);

  const eventId = parsed.columns.find((c) => c.path === 'event_id');
  assert.equal(eventId.type, 'long');
  assert.equal(eventId.min, '100001');
  assert.equal(eventId.max, '225400');

  const amount = parsed.columns.find((c) => c.path === 'amount_usd');
  assert.equal(amount.type, 'decimal(10,2)');
  assert.equal(amount.hasNull, true);
  assert.equal(amount.min, '0.99');
  assert.equal(amount.max, '499.00');
});

test('decodes uncompressed NONE ORC buffer and flags storage warning', () => {
  const buf = buildSampleOrcBuffer({ zlib: false, rows: 500 });
  const parsed = parseOrcBuffer(buf, 'raw.orc');
  assert.equal(parsed.stats.compression, 'NONE');
  assert.equal(parsed.stats.rowCount, 500);
  assert.ok(parsed.findings.some((f) => f.category === 'Storage'));
  assert.ok(parsed.findings.some((f) => f.category === 'Stripe Health'));
});

test('rejects invalid non-ORC buffers cleanly', () => {
  assert.throws(() => parseOrcBuffer(Buffer.from('PAR1xxxx'), 'bad.orc'), /Invalid ORC magic/);
  assert.throws(() => parseOrcBuffer(Buffer.from('OR'), 'tiny.orc'), /too small/);
});

test('view model filters, paginates and builds Markdown/CSV exports', () => {
  const bufA = buildSampleOrcBuffer({ zlib: true, rows: 125400 });
  const bufB = buildSampleOrcBuffer({ zlib: false, rows: 200000 });
  const parsedA = parseOrcBuffer(bufA, 'a.orc');
  const parsedB = parseOrcBuffer(bufB, 'b.orc');

  const vm = new OrcViewModel(parsedA, 'a.orc', bufA.length);
  assert.equal(vm.totalCount(), 8);
  assert.equal(vm.setFilter({ text: 'amount', status: '' }), 1);
  assert.equal(vm.rows(0, 10).length, 1);
  assert.equal(vm.setFilter({ text: '', status: 'nulls' }), 2);
  assert.equal(vm.detail(1).path, 'event_id');

  const audit = buildAuditMarkdown([{ fileName: 'a.orc', parsed: parsedA }]);
  assert.match(audit, /Apache ORC Storage, Compression & Stripe-Health Audit/);

  const diff = buildDiffMarkdown('a.orc', parsedA, 'b.orc', parsedB);
  assert.match(diff, /Apache ORC Schema & Stats Diff/);
  assert.match(diff, /74600/);

  const csv = buildMetadataCsv(parsedA);
  assert.match(csv, /^col_id,path,type,values,has_null/);

  const md = buildMetadataMarkdown(parsedA, 'a.orc');
  assert.match(md, /Apache ORC Metadata Report/);
});

test('editorHtml enforces strict CSP without unsafe-inline', () => {
  const html = editorHtml({
    cspSource: 'vscode-webview://test',
    script: 'vscode-webview://test/viewer.js',
    styleUri: 'vscode-webview://test/viewer.css',
    title: 'events.orc',
    nonce: 'abc123',
    showSupportLinks: true,
  });
  assert.match(html, /Content-Security-Policy/);
  assert.doesNotMatch(csp('vscode-webview://test', 'abc123'), /unsafe-inline|unsafe-eval/);
});
