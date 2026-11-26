'use strict';
// View model for Apache ORC File Viewer: pagination, search/filter, stripes, user metadata and health checks.

class OrcViewModel {
  constructor(parsed, name, fileSize) {
    this.parsed = parsed;
    this.name = name;
    this.fileSize = fileSize;
    this.filter = { text: '', status: '' };
    this.filtered = parsed.columns.slice();
  }

  summary() {
    const s = this.parsed.stats;
    return {
      name: this.name,
      fileSize: this.fileSize,
      version: s.version,
      compression: s.compression,
      compressionBlockSize: s.compressionBlockSize,
      writer: s.writer,
      rowCount: s.rowCount,
      stripeCount: s.stripeCount,
      columnCount: s.columnCount,
      leafColumnCount: s.leafColumnCount,
      rowIndexStride: s.rowIndexStride,
      nullColumnCount: s.nullColumnCount,
      errorCount: s.errorCount,
      warningCount: s.warningCount,
      footerDecoded: this.parsed.footerDecoded,
      codecNote: this.parsed.codecNote,
      hexPreview: this.parsed.hexPreview,
      stripes: this.parsed.stripes.slice(0, 500),
      userMetadata: this.parsed.userMetadata.slice(0, 200),
      findings: this.parsed.findings.slice(0, 400),
    };
  }

  totalCount() {
    return this.parsed.columns.length;
  }

  count() {
    return this.filtered.length;
  }

  setFilter(f) {
    const text = f && typeof f.text === 'string' ? f.text.trim().toLowerCase() : '';
    const status = f && typeof f.status === 'string' ? f.status.trim() : '';
    this.filter = { text, status };
    this.filtered = this.parsed.columns.filter((col) => {
      if (status === 'nulls' && !col.hasNull) return false;
      if (status === 'ok' && col.hasNull) return false;
      if (text) {
        const hay = `${col.colId} ${col.path} ${col.type} ${col.kind} ${col.min} ${col.max}`.toLowerCase();
        if (!hay.includes(text)) return false;
      }
      return true;
    });
    return this.filtered.length;
  }

  rows(from, limit) {
    const start = Math.max(0, Number(from) || 0);
    const n = Math.max(1, Math.min(500, Number(limit) || 100));
    return this.filtered.slice(start, start + n).map((c) => ({
      colId: c.colId,
      path: c.path,
      depth: c.depth,
      type: c.type,
      numberOfValues: c.numberOfValues,
      hasNull: c.hasNull,
      min: c.min,
      max: c.max,
      status: c.status,
    }));
  }

  detail(colId) {
    const c = this.parsed.columns.find((x) => x.colId === colId) || this.parsed.columns[0] || null;
    if (!c) return null;
    return {
      colId: c.colId,
      name: c.name,
      path: c.path,
      depth: c.depth,
      kind: c.kind,
      type: c.type,
      numberOfValues: c.numberOfValues,
      hasNull: c.hasNull,
      min: c.min,
      max: c.max,
      sum: c.sum,
      detail: c.detail,
      status: c.status,
      findings: c.findings,
      userMetadata: this.parsed.userMetadata,
      hexPreview: this.parsed.hexPreview,
    };
  }
}

module.exports = { OrcViewModel };
