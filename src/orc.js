'use strict';
// Pure JavaScript zero-dependency Apache ORC binary reader:
//   - Validates ORC magic header ("ORC") and 1-byte PostScript length trailer
//   - Decodes Protobuf PostScript & Footer (supports NONE and ZLIB ORC chunked streams natively)
//   - Builds nested schema tree, stripe layout table, column statistics and health findings
//   - Formats Markdown audit, two-file schema diff and CSV/Markdown metadata exports
const zlib = require('zlib');

const COMPRESSION_KINDS = {
  0: 'NONE',
  1: 'ZLIB',
  2: 'SNAPPY',
  3: 'LZO',
  4: 'LZ4',
  5: 'ZSTD',
};

const TYPE_KINDS = {
  0: 'BOOLEAN',
  1: 'BYTE',
  2: 'SHORT',
  3: 'INT',
  4: 'LONG',
  5: 'FLOAT',
  6: 'DOUBLE',
  7: 'STRING',
  8: 'BINARY',
  9: 'TIMESTAMP',
  10: 'LIST',
  11: 'MAP',
  12: 'STRUCT',
  13: 'UNION',
  14: 'DECIMAL',
  15: 'DATE',
  16: 'VARCHAR',
  17: 'CHAR',
  18: 'TIMESTAMP_INSTANT',
};

const WRITER_IDS = {
  0: 'ORC_JAVA',
  1: 'ORC_CPP',
  2: 'PRESTO',
  3: 'SCRITCHLEY_GO',
  4: 'TRINO',
  5: 'CUDF',
};

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos];
    pos += 1;
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: result, next: pos };
    }
    shift += 7n;
    if (shift > 70n) throw new Error('Malformed protobuf varint');
  }
  throw new Error('Truncated protobuf varint');
}

function toSafeNum(bi) {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  const min = BigInt(Number.MIN_SAFE_INTEGER);
  if (bi <= max && bi >= min) return Number(bi);
  return bi.toString();
}

function decodeSint64(bi) {
  const val = (bi >> 1n) ^ -(bi & 1n);
  return toSafeNum(val);
}

function decodeInt64(bi) {
  const signed = BigInt.asIntN(64, bi);
  return toSafeNum(signed);
}

function decodeProtobufFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNum = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      pos = v.next;
      fields.push({ field: fieldNum, wire: 0, value: v.value });
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) throw new Error('Truncated 64-bit protobuf field');
      const slice = buf.subarray(pos, pos + 8);
      pos += 8;
      fields.push({ field: fieldNum, wire: 1, value: slice });
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      const n = Number(len.value);
      if (n < 0 || pos + n > buf.length) throw new Error('Truncated length-delimited protobuf field');
      const slice = buf.subarray(pos, pos + n);
      pos += n;
      fields.push({ field: fieldNum, wire: 2, value: slice });
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) throw new Error('Truncated 32-bit protobuf field');
      const slice = buf.subarray(pos, pos + 4);
      pos += 4;
      fields.push({ field: fieldNum, wire: 5, value: slice });
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
  return fields;
}

function readPackedVarints(buf) {
  const out = [];
  let pos = 0;
  while (pos < buf.length) {
    const v = readVarint(buf, pos);
    pos = v.next;
    out.push(toSafeNum(v.value));
  }
  return out;
}

function decodePostScript(buf) {
  const ps = {
    footerLength: 0,
    compression: 0,
    compressionName: 'NONE',
    compressionBlockSize: 0,
    version: [],
    metadataLength: 0,
    writerVersion: 0,
    stripeStatisticsLength: 0,
    magic: '',
  };
  for (const f of decodeProtobufFields(buf)) {
    if (f.field === 1 && f.wire === 0) ps.footerLength = Number(f.value);
    else if (f.field === 2 && f.wire === 0) {
      ps.compression = Number(f.value);
      ps.compressionName = COMPRESSION_KINDS[ps.compression] || `UNKNOWN(${ps.compression})`;
    } else if (f.field === 3 && f.wire === 0) ps.compressionBlockSize = Number(f.value);
    else if (f.field === 4 && f.wire === 0) ps.version.push(Number(f.value));
    else if (f.field === 4 && f.wire === 2) ps.version.push(...readPackedVarints(f.value));
    else if (f.field === 5 && f.wire === 0) ps.metadataLength = Number(f.value);
    else if (f.field === 6 && f.wire === 0) ps.writerVersion = Number(f.value);
    else if (f.field === 7 && f.wire === 0) ps.stripeStatisticsLength = Number(f.value);
    else if (f.field === 8000 && f.wire === 2) ps.magic = f.value.toString('utf8');
  }
  return ps;
}

function decompressOrcStream(buf, compressionKind) {
  if (compressionKind === 0) return buf;
  if (compressionKind !== 1) return null; // ZLIB is kind 1
  const chunks = [];
  let pos = 0;
  while (pos + 3 <= buf.length) {
    const header = buf[pos] | (buf[pos + 1] << 8) | (buf[pos + 2] << 16);
    pos += 3;
    const isOriginal = (header & 1) === 1;
    const len = header >>> 1;
    if (pos + len > buf.length) throw new Error('Truncated ZLIB ORC compression chunk');
    const slice = buf.subarray(pos, pos + len);
    pos += len;
    chunks.push(isOriginal ? slice : zlib.inflateRawSync(slice));
  }
  return Buffer.concat(chunks);
}

function decodeStripeInfo(buf) {
  const s = { offset: 0, indexLength: 0, dataLength: 0, footerLength: 0, numberOfRows: 0 };
  for (const f of decodeProtobufFields(buf)) {
    if (f.field === 1 && f.wire === 0) s.offset = Number(f.value);
    else if (f.field === 2 && f.wire === 0) s.indexLength = Number(f.value);
    else if (f.field === 3 && f.wire === 0) s.dataLength = Number(f.value);
    else if (f.field === 4 && f.wire === 0) s.footerLength = Number(f.value);
    else if (f.field === 5 && f.wire === 0) s.numberOfRows = Number(f.value);
  }
  s.totalBytes = s.indexLength + s.dataLength + s.footerLength;
  s.avgBytesPerRow = s.numberOfRows > 0 ? Math.round((s.totalBytes / s.numberOfRows) * 100) / 100 : 0;
  return s;
}

function decodeType(buf) {
  const t = { kind: 0, kindName: 'BOOLEAN', subtypes: [], fieldNames: [], maximumLength: 0, precision: 0, scale: 0 };
  for (const f of decodeProtobufFields(buf)) {
    if (f.field === 1 && f.wire === 0) {
      t.kind = Number(f.value);
      t.kindName = TYPE_KINDS[t.kind] || `KIND_${t.kind}`;
    } else if (f.field === 2 && f.wire === 0) t.subtypes.push(Number(f.value));
    else if (f.field === 2 && f.wire === 2) t.subtypes.push(...readPackedVarints(f.value));
    else if (f.field === 3 && f.wire === 2) t.fieldNames.push(f.value.toString('utf8'));
    else if (f.field === 4 && f.wire === 0) t.maximumLength = Number(f.value);
    else if (f.field === 5 && f.wire === 0) t.precision = Number(f.value);
    else if (f.field === 6 && f.wire === 0) t.scale = Number(f.value);
  }
  return t;
}

function decodeColumnStats(buf) {
  const st = { numberOfValues: 0, hasNull: false, min: '', max: '', sum: '', detail: '' };
  for (const f of decodeProtobufFields(buf)) {
    if (f.field === 1 && f.wire === 0) st.numberOfValues = Number(f.value);
    else if (f.field === 10 && f.wire === 0) st.hasNull = f.value !== 0n;
    else if (f.field === 2 && f.wire === 2) {
      // intStatistics (sint64 min=1, max=2, sum=3)
      for (const sf of decodeProtobufFields(f.value)) {
        if (sf.field === 1 && sf.wire === 0) st.min = String(decodeSint64(sf.value));
        else if (sf.field === 2 && sf.wire === 0) st.max = String(decodeSint64(sf.value));
        else if (sf.field === 3 && sf.wire === 0) st.sum = String(decodeSint64(sf.value));
      }
    } else if (f.field === 3 && f.wire === 2) {
      // doubleStatistics (double min=1, max=2, sum=3)
      for (const sf of decodeProtobufFields(f.value)) {
        if (sf.field === 1 && sf.wire === 1) st.min = String(Number(sf.value.readDoubleLE(0).toFixed(6)));
        else if (sf.field === 2 && sf.wire === 1) st.max = String(Number(sf.value.readDoubleLE(0).toFixed(6)));
        else if (sf.field === 3 && sf.wire === 1) st.sum = String(Number(sf.value.readDoubleLE(0).toFixed(6)));
      }
    } else if (f.field === 4 && f.wire === 2) {
      // stringStatistics (string min=1, max=2, sint64 sum=3)
      for (const sf of decodeProtobufFields(f.value)) {
        if (sf.field === 1 && sf.wire === 2) st.min = sf.value.toString('utf8');
        else if (sf.field === 2 && sf.wire === 2) st.max = sf.value.toString('utf8');
        else if (sf.field === 3 && sf.wire === 0) st.sum = `${decodeSint64(sf.value)} bytes`;
      }
    } else if (f.field === 5 && f.wire === 2) {
      // bucketStatistics (uint64 count=1 for true booleans)
      const counts = [];
      for (const sf of decodeProtobufFields(f.value)) {
        if (sf.field === 1 && sf.wire === 0) counts.push(Number(sf.value));
        else if (sf.field === 1 && sf.wire === 2) counts.push(...readPackedVarints(sf.value));
      }
      if (counts.length) st.detail = `trueCount=${counts[0]}`;
    } else if (f.field === 6 && f.wire === 2) {
      // decimalStatistics (string min=1, max=2, sum=3)
      for (const sf of decodeProtobufFields(f.value)) {
        if (sf.field === 1 && sf.wire === 2) st.min = sf.value.toString('utf8');
        else if (sf.field === 2 && sf.wire === 2) st.max = sf.value.toString('utf8');
        else if (sf.field === 3 && sf.wire === 2) st.sum = sf.value.toString('utf8');
      }
    } else if (f.field === 7 && f.wire === 2) {
      // dateStatistics (sint32 min=1, max=2 days since epoch)
      for (const sf of decodeProtobufFields(f.value)) {
        if (sf.field === 1 && sf.wire === 0) st.min = `day ${decodeSint64(sf.value)}`;
        else if (sf.field === 2 && sf.wire === 0) st.max = `day ${decodeSint64(sf.value)}`;
      }
    } else if (f.field === 9 && f.wire === 2) {
      // timestampStatistics (sint64 min=1, max=2, minUtc=3, maxUtc=4)
      for (const sf of decodeProtobufFields(f.value)) {
        if ((sf.field === 1 || sf.field === 3) && sf.wire === 0) {
          const ms = decodeSint64(sf.value);
          st.min = typeof ms === 'number' ? new Date(ms).toISOString() : String(ms);
        } else if ((sf.field === 2 || sf.field === 4) && sf.wire === 0) {
          const ms = decodeSint64(sf.value);
          st.max = typeof ms === 'number' ? new Date(ms).toISOString() : String(ms);
        }
      }
    }
  }
  return st;
}

function decodeFooter(buf) {
  const footer = {
    headerLength: 0,
    contentLength: 0,
    stripes: [],
    types: [],
    metadata: [],
    numberOfRows: 0,
    statistics: [],
    rowIndexStride: 0,
    writer: 0,
    writerName: 'ORC_JAVA',
  };
  for (const f of decodeProtobufFields(buf)) {
    if (f.field === 1 && f.wire === 0) footer.headerLength = Number(f.value);
    else if (f.field === 2 && f.wire === 0) footer.contentLength = Number(f.value);
    else if (f.field === 3 && f.wire === 2) footer.stripes.push(decodeStripeInfo(f.value));
    else if (f.field === 4 && f.wire === 2) footer.types.push(decodeType(f.value));
    else if (f.field === 5 && f.wire === 2) {
      let name = '';
      let val = '';
      for (const mf of decodeProtobufFields(f.value)) {
        if (mf.field === 1 && mf.wire === 2) name = mf.value.toString('utf8');
        else if (mf.field === 2 && mf.wire === 2) val = mf.value.toString('utf8');
      }
      footer.metadata.push({ name, value: val });
    } else if (f.field === 6 && f.wire === 0) footer.numberOfRows = Number(f.value);
    else if (f.field === 7 && f.wire === 2) footer.statistics.push(decodeColumnStats(f.value));
    else if (f.field === 8 && f.wire === 0) footer.rowIndexStride = Number(f.value);
    else if (f.field === 9 && f.wire === 0) {
      footer.writer = Number(f.value);
      footer.writerName = WRITER_IDS[footer.writer] || `WRITER_${footer.writer}`;
    }
  }
  return footer;
}

function formatOrcType(types, colId) {
  const t = types[colId];
  if (!t) return 'UNKNOWN';
  const k = t.kindName.toLowerCase();
  if (t.kindName === 'DECIMAL') return `decimal(${t.precision || 38},${t.scale || 0})`;
  if (t.kindName === 'VARCHAR' || t.kindName === 'CHAR') return `${k}(${t.maximumLength || 0})`;
  if (t.kindName === 'LIST' && t.subtypes.length === 1) return `array<${formatOrcType(types, t.subtypes[0])}>`;
  if (t.kindName === 'MAP' && t.subtypes.length === 2) return `map<${formatOrcType(types, t.subtypes[0])},${formatOrcType(types, t.subtypes[1])}>`;
  if (t.kindName === 'STRUCT') return `struct<${t.fieldNames.length} fields>`;
  return k;
}

function buildSchemaColumns(footer) {
  const columns = [];
  const types = footer.types || [];
  const stats = footer.statistics || [];
  if (!types.length) return columns;

  function visit(colId, name, pathStr, depth) {
    const t = types[colId];
    if (!t) return;
    const st = stats[colId] || { numberOfValues: 0, hasNull: false, min: '', max: '', sum: '', detail: '' };
    const typeStr = formatOrcType(types, colId);
    const colFindings = [];
    if (st.hasNull && colId > 0) {
      colFindings.push({
        severity: 'warning',
        category: 'Nullability',
        column: pathStr,
        finding: `Column "${pathStr}" contains NULL values (${st.numberOfValues} non-null values).`,
      });
    }
    columns.push({
      colId,
      name,
      path: pathStr,
      depth,
      kind: t.kindName,
      type: typeStr,
      numberOfValues: st.numberOfValues,
      hasNull: !!st.hasNull,
      min: st.min,
      max: st.max,
      sum: st.sum,
      detail: st.detail,
      errorCount: 0,
      warningCount: colFindings.length,
      status: colFindings.length ? 'warning' : 'ok',
      findings: colFindings,
    });

    if (t.kindName === 'STRUCT') {
      for (let i = 0; i < t.subtypes.length; i += 1) {
        const childId = t.subtypes[i];
        const childName = t.fieldNames[i] || `col_${childId}`;
        const childPath = pathStr === '<root>' ? childName : `${pathStr}.${childName}`;
        visit(childId, childName, childPath, depth + 1);
      }
    } else if (t.kindName === 'LIST' && t.subtypes.length === 1) {
      visit(t.subtypes[0], 'element', `${pathStr}[]`, depth + 1);
    } else if (t.kindName === 'MAP' && t.subtypes.length === 2) {
      visit(t.subtypes[0], 'key', `${pathStr}.key`, depth + 1);
      visit(t.subtypes[1], 'value', `${pathStr}.value`, depth + 1);
    }
  }

  visit(0, '<root>', '<root>', 0);
  return columns;
}

function parseOrcBuffer(buf, fileName = 'data.orc') {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
  if (buf.length < 5) {
    throw new Error(`File "${fileName}" is too small (${buf.length} bytes) to be a valid Apache ORC file.`);
  }
  const headerMagic = buf.subarray(0, 3).toString('ascii');
  if (headerMagic !== 'ORC') {
    throw new Error(`Invalid ORC magic header "${headerMagic.replace(/[^\x20-\x7e]/g, '?')}" (expected "ORC").`);
  }
  const psLen = buf[buf.length - 1];
  if (psLen <= 0 || psLen + 4 > buf.length) {
    throw new Error(`Invalid ORC PostScript length byte (${psLen}) for file of ${buf.length} bytes.`);
  }
  const psStart = buf.length - 1 - psLen;
  const postScript = decodePostScript(buf.subarray(psStart, buf.length - 1));
  if (postScript.magic && postScript.magic !== 'ORC') {
    throw new Error(`PostScript magic mismatch "${postScript.magic}" (expected "ORC").`);
  }

  const footerStart = psStart - postScript.footerLength;
  if (footerStart < 3 || postScript.footerLength <= 0) {
    throw new Error(`Invalid ORC Footer length (${postScript.footerLength}) in PostScript.`);
  }
  const footerRaw = buf.subarray(footerStart, psStart);

  let footer = null;
  let footerDecoded = false;
  let codecNote = '';
  const findings = [];

  if (postScript.compression === 0 || postScript.compression === 1) {
    const footerBytes = decompressOrcStream(footerRaw, postScript.compression);
    footer = decodeFooter(footerBytes);
    footerDecoded = true;
  } else {
    codecNote = `Footer is compressed with ${postScript.compressionName}; PostScript metadata is shown (native offline decoder supports NONE and ZLIB footers).`;
    findings.push({
      severity: 'warning',
      category: 'Compression Codec',
      column: '<file>',
      finding: codecNote,
    });
  }

  if (postScript.compression === 0) {
    findings.push({
      severity: 'warning',
      category: 'Storage',
      column: '<file>',
      finding: 'File uses NONE compression. Enabling ZLIB or ZSTD typically cuts ORC storage by 50-80%.',
    });
  }

  const columns = footer ? buildSchemaColumns(footer) : [];
  const stripes = footer ? footer.stripes.map((s, i) => ({ index: i + 1, ...s })) : [];
  const userMetadata = footer ? footer.metadata : [];

  if (footer) {
    if (footer.numberOfRows === 0) {
      findings.push({
        severity: 'warning',
        category: 'Empty Table',
        column: '<file>',
        finding: 'ORC footer reports 0 rows.',
      });
    }
    const tinyStripes = stripes.filter((s) => s.numberOfRows > 0 && s.numberOfRows < 1000);
    if (tinyStripes.length > 0) {
      findings.push({
        severity: 'warning',
        category: 'Stripe Health',
        column: '<stripes>',
        finding: `${tinyStripes.length} of ${stripes.length} stripe(s) have fewer than 1,000 rows (small stripes reduce columnar compression efficiency).`,
      });
    }
    for (const c of columns) {
      for (const f of c.findings) findings.push(f);
    }
  }

  const hexPreview = buf.subarray(0, Math.min(64, buf.length)).toString('hex').match(/.{1,2}/g).join(' ');
  const versionStr = postScript.version.length ? postScript.version.join('.') : '0.12';
  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warningCount = findings.filter((f) => f.severity === 'warning').length;

  return {
    fileName,
    fileSize: buf.length,
    headerMagic,
    postscriptLength: psLen,
    postScript,
    footerDecoded,
    codecNote,
    versionStr,
    footer,
    columns,
    stripes,
    userMetadata,
    findings,
    hexPreview,
    stats: {
      rowCount: footer ? footer.numberOfRows : 0,
      stripeCount: stripes.length,
      columnCount: columns.length,
      leafColumnCount: columns.filter((c) => c.colId > 0).length,
      compression: postScript.compressionName,
      compressionBlockSize: postScript.compressionBlockSize,
      version: versionStr,
      writer: footer ? footer.writerName : `v${postScript.writerVersion}`,
      rowIndexStride: footer ? footer.rowIndexStride : 0,
      nullColumnCount: columns.filter((c) => c.hasNull && c.colId > 0).length,
      errorCount,
      warningCount,
    },
  };
}

// --- Pure JS Protobuf Encoder (used to generate valid spec-compliant sample .orc files & unit tests) ---
function encodeVarint(val) {
  let n = BigInt(val);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeSint64(val) {
  const n = BigInt(val);
  const zig = (n << 1n) ^ (n >> 63n);
  return encodeVarint(zig);
}

function pbVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)]);
}

function pbBytes(field, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(b.length), b]);
}

function pbDouble(field, val) {
  const d = Buffer.alloc(8);
  d.writeDoubleLE(val, 0);
  return Buffer.concat([encodeVarint((field << 3) | 1), d]);
}

function compressOrcZlib(buf) {
  const deflated = zlib.deflateRawSync(buf);
  const headerVal = (deflated.length << 1) | 0; // isOriginal=0
  const hdr = Buffer.from([headerVal & 0xff, (headerVal >>> 8) & 0xff, (headerVal >>> 16) & 0xff]);
  return Buffer.concat([hdr, deflated]);
}

function buildSampleOrcBuffer(opts = {}) {
  const useZlib = opts.zlib !== false;
  const rows = opts.rows != null ? opts.rows : 125400;
  const stripePayload = Buffer.alloc(256, 0x42);

  const stripes = [
    { offset: 3, indexLength: 32, dataLength: 80, footerLength: 16, numberOfRows: Math.floor(rows * 0.45) },
    { offset: 131, indexLength: 28, dataLength: 68, footerLength: 16, numberOfRows: Math.floor(rows * 0.35) },
    { offset: 243, indexLength: 12, dataLength: 24, footerLength: 12, numberOfRows: rows - Math.floor(rows * 0.45) - Math.floor(rows * 0.35) },
  ];
  const stripeMsgs = stripes.map((s) => pbBytes(3, Buffer.concat([
    pbVarint(1, s.offset),
    pbVarint(2, s.indexLength),
    pbVarint(3, s.dataLength),
    pbVarint(4, s.footerLength),
    pbVarint(5, s.numberOfRows),
  ])));

  // Schema: struct<event_id:bigint, user_region:varchar(16), amount_usd:decimal(10,2), latency_ms:double, is_paid:boolean, event_ts:timestamp, payload_tag:string>
  const typeMsgs = [
    // 0: root struct
    pbBytes(4, Buffer.concat([
      pbVarint(1, 12), // STRUCT
      pbVarint(2, 1), pbVarint(2, 2), pbVarint(2, 3), pbVarint(2, 4), pbVarint(2, 5), pbVarint(2, 6), pbVarint(2, 7),
      pbBytes(3, 'event_id'),
      pbBytes(3, 'user_region'),
      pbBytes(3, 'amount_usd'),
      pbBytes(3, 'latency_ms'),
      pbBytes(3, 'is_paid'),
      pbBytes(3, 'event_ts'),
      pbBytes(3, 'payload_tag'),
    ])),
    pbBytes(4, pbVarint(1, 4)), // 1: LONG
    pbBytes(4, Buffer.concat([pbVarint(1, 16), pbVarint(4, 16)])), // 2: VARCHAR(16)
    pbBytes(4, Buffer.concat([pbVarint(1, 14), pbVarint(5, 10), pbVarint(6, 2)])), // 3: DECIMAL(10,2)
    pbBytes(4, pbVarint(1, 6)), // 4: DOUBLE
    pbBytes(4, pbVarint(1, 0)), // 5: BOOLEAN
    pbBytes(4, pbVarint(1, 9)), // 6: TIMESTAMP
    pbBytes(4, pbVarint(1, 7)), // 7: STRING
  ];

  const statMsgs = [
    // 0: root
    pbBytes(7, Buffer.concat([pbVarint(1, rows), pbVarint(10, 0)])),
    // 1: event_id (intStats)
    pbBytes(7, Buffer.concat([
      pbVarint(1, rows),
      pbBytes(2, Buffer.concat([
        Buffer.concat([encodeVarint((1 << 3) | 0), encodeSint64(100001)]),
        Buffer.concat([encodeVarint((2 << 3) | 0), encodeSint64(225400)]),
        Buffer.concat([encodeVarint((3 << 3) | 0), encodeSint64(20402580000)]),
      ])),
      pbVarint(10, 0),
    ])),
    // 2: user_region (stringStats)
    pbBytes(7, Buffer.concat([
      pbVarint(1, rows),
      pbBytes(4, Buffer.concat([
        pbBytes(1, 'ap-southeast-1'),
        pbBytes(2, 'us-west-2'),
        Buffer.concat([encodeVarint((3 << 3) | 0), encodeSint64(1128600)]),
      ])),
      pbVarint(10, 0),
    ])),
    // 3: amount_usd (decimalStats)
    pbBytes(7, Buffer.concat([
      pbVarint(1, rows - 120),
      pbBytes(6, Buffer.concat([pbBytes(1, '0.99'), pbBytes(2, '499.00'), pbBytes(3, '2381420.50')])),
      pbVarint(10, 1),
    ])),
    // 4: latency_ms (doubleStats)
    pbBytes(7, Buffer.concat([
      pbVarint(1, rows),
      pbBytes(3, Buffer.concat([pbDouble(1, 1.42), pbDouble(2, 842.75), pbDouble(3, 5412890.25)])),
      pbVarint(10, 0),
    ])),
    // 5: is_paid (bucketStats)
    pbBytes(7, Buffer.concat([
      pbVarint(1, rows),
      pbBytes(5, pbVarint(1, 31420)),
      pbVarint(10, 0),
    ])),
    // 6: event_ts (timestampStats)
    pbBytes(7, Buffer.concat([
      pbVarint(1, rows),
      pbBytes(9, Buffer.concat([
        Buffer.concat([encodeVarint((3 << 3) | 0), encodeSint64(Date.parse('2026-11-01T00:00:00Z'))]),
        Buffer.concat([encodeVarint((4 << 3) | 0), encodeSint64(Date.parse('2026-11-26T23:59:59Z'))]),
      ])),
      pbVarint(10, 0),
    ])),
    // 7: payload_tag (stringStats, hasNull=true)
    pbBytes(7, Buffer.concat([
      pbVarint(1, Math.floor(rows * 0.85)),
      pbBytes(4, Buffer.concat([
        pbBytes(1, 'checkout'),
        pbBytes(2, 'webhook'),
        Buffer.concat([encodeVarint((3 << 3) | 0), encodeSint64(852720)]),
      ])),
      pbVarint(10, 1),
    ])),
  ];

  const metaMsgs = [
    pbBytes(5, Buffer.concat([pbBytes(1, 'org.apache.spark.version'), pbBytes(2, '3.5.1')])),
    pbBytes(5, Buffer.concat([pbBytes(1, 'table.pipeline'), pbBytes(2, 'billing_events_daily')])),
  ];

  const footerRaw = Buffer.concat([
    pbVarint(1, 3),
    pbVarint(2, stripePayload.length),
    ...stripeMsgs,
    ...typeMsgs,
    ...metaMsgs,
    pbVarint(6, rows),
    ...statMsgs,
    pbVarint(8, 10000),
    pbVarint(9, 0),
  ]);

  const footerEncoded = useZlib ? compressOrcZlib(footerRaw) : footerRaw;

  const psBuf = Buffer.concat([
    pbVarint(1, footerEncoded.length),
    pbVarint(2, useZlib ? 1 : 0),
    pbVarint(3, 262144),
    pbVarint(4, 0),
    pbVarint(4, 12),
    pbVarint(5, 0),
    pbVarint(6, 6),
    pbBytes(8000, 'ORC'),
  ]);

  return Buffer.concat([
    Buffer.from('ORC', 'ascii'),
    stripePayload,
    footerEncoded,
    psBuf,
    Buffer.from([psBuf.length]),
  ]);
}

function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildAuditMarkdown(entries) {
  const lines = [
    '# Apache ORC Storage, Compression & Stripe-Health Audit',
    '',
    `Audited **${entries.length}** ORC file(s) offline.`,
    '',
    '| File | Size (B) | Codec | Version | Rows | Stripes | Columns | Warnings |',
    '| --- | ---: | --- | --- | ---: | ---: | ---: | ---: |',
  ];
  for (const e of entries) {
    const p = e.parsed;
    const s = p.stats;
    lines.push(`| ${e.fileName} | ${p.fileSize} | ${s.compression} | ${s.version} | ${s.rowCount} | ${s.stripeCount} | ${s.leafColumnCount} | ${s.warningCount} |`);
  }
  lines.push('');

  for (const e of entries) {
    const p = e.parsed;
    lines.push(`## ${e.fileName}`);
    lines.push('');
    lines.push(`- **Compression**: ${p.stats.compression} (block size ${p.stats.compressionBlockSize} B)`);
    lines.push(`- **Format / Writer**: ORC ${p.stats.version} / ${p.stats.writer}`);
    lines.push(`- **Rows / Stripes / Row Index Stride**: ${p.stats.rowCount} rows across ${p.stats.stripeCount} stripes (stride ${p.stats.rowIndexStride})`);
    lines.push('');
    if (p.findings.length) {
      lines.push('### Findings');
      lines.push('');
      for (const f of p.findings) {
        lines.push(`- **[${f.severity.toUpperCase()}] ${f.category}** (${f.column}): ${f.finding}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

function buildDiffMarkdown(leftName, leftParsed, rightName, rightParsed) {
  const leftCols = new Map(leftParsed.columns.filter((c) => c.colId > 0).map((c) => [c.path, c]));
  const rightCols = new Map(rightParsed.columns.filter((c) => c.colId > 0).map((c) => [c.path, c]));
  const allPaths = Array.from(new Set([...leftCols.keys(), ...rightCols.keys()])).sort();

  const added = [];
  const removed = [];
  const changed = [];
  const unchanged = [];

  for (const p of allPaths) {
    const a = leftCols.get(p);
    const b = rightCols.get(p);
    if (!a && b) added.push(b);
    else if (a && !b) removed.push(a);
    else if (a.type !== b.type || a.hasNull !== b.hasNull) changed.push({ left: a, right: b });
    else unchanged.push(a);
  }

  const lines = [
    `# Apache ORC Schema & Stats Diff: ${leftName} vs ${rightName}`,
    '',
    '| Metric | Baseline | Comparison | Delta |',
    '| --- | ---: | ---: | ---: |',
    `| File size (bytes) | ${leftParsed.fileSize} | ${rightParsed.fileSize} | ${rightParsed.fileSize - leftParsed.fileSize} |`,
    `| Rows | ${leftParsed.stats.rowCount} | ${rightParsed.stats.rowCount} | ${rightParsed.stats.rowCount - leftParsed.stats.rowCount} |`,
    `| Stripes | ${leftParsed.stats.stripeCount} | ${rightParsed.stats.stripeCount} | ${rightParsed.stats.stripeCount - leftParsed.stats.stripeCount} |`,
    `| Leaf columns | ${leftParsed.stats.leafColumnCount} | ${rightParsed.stats.leafColumnCount} | ${rightParsed.stats.leafColumnCount - leftParsed.stats.leafColumnCount} |`,
    `| Compression | ${leftParsed.stats.compression} | ${rightParsed.stats.compression} | ${leftParsed.stats.compression === rightParsed.stats.compression ? 'same' : 'changed'} |`,
    '',
    `Schema summary: **${added.length}** added, **${removed.length}** removed, **${changed.length}** type/nullability changed, **${unchanged.length}** unchanged.`,
    '',
  ];

  if (added.length) {
    lines.push('## Added Columns', '');
    for (const c of added) lines.push(`- \`${c.path}\`: \`${c.type}\` (values: ${c.numberOfValues}, hasNull: ${c.hasNull})`);
    lines.push('');
  }
  if (removed.length) {
    lines.push('## Removed Columns', '');
    for (const c of removed) lines.push(`- \`${c.path}\`: \`${c.type}\` (values: ${c.numberOfValues}, hasNull: ${c.hasNull})`);
    lines.push('');
  }
  if (changed.length) {
    lines.push('## Changed Columns', '');
    lines.push('| Column | Baseline Type | Comparison Type | Nullability |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of changed) {
      lines.push(`| \`${c.left.path}\` | \`${c.left.type}\` | \`${c.right.type}\` | ${c.left.hasNull} -> ${c.right.hasNull} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function buildMetadataCsv(parsed) {
  const header = ['col_id', 'path', 'type', 'values', 'has_null', 'min', 'max', 'sum', 'status'];
  const rows = [header.join(',')];
  for (const c of parsed.columns) {
    rows.push([
      c.colId,
      csvEscape(c.path),
      csvEscape(c.type),
      c.numberOfValues,
      c.hasNull ? 'true' : 'false',
      csvEscape(c.min),
      csvEscape(c.max),
      csvEscape(c.sum),
      c.status,
    ].join(','));
  }
  return rows.join('\n') + '\n';
}

function buildMetadataMarkdown(parsed, fileName) {
  const s = parsed.stats;
  const lines = [
    `# Apache ORC Metadata Report: ${fileName}`,
    '',
    `ORC **${s.version}** | Codec: **${s.compression}** | Rows: **${s.rowCount}** | Stripes: **${s.stripeCount}** | Columns: **${s.leafColumnCount}**`,
    '',
    '## Schema & Column Statistics',
    '',
    '| ID | Column | Type | Values | Has Null | Min | Max |',
    '| ---: | --- | --- | ---: | --- | --- | --- |',
  ];
  for (const c of parsed.columns) {
    lines.push(`| ${c.colId} | \`${c.path}\` | \`${c.type}\` | ${c.numberOfValues} | ${c.hasNull ? 'yes' : 'no'} | ${c.min || '-'} | ${c.max || '-'} |`);
  }
  lines.push('');
  if (parsed.stripes.length) {
    lines.push('## Stripes', '');
    lines.push('| # | Offset | Index (B) | Data (B) | Footer (B) | Rows | Avg B/Row |');
    lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const st of parsed.stripes) {
      lines.push(`| ${st.index} | ${st.offset} | ${st.indexLength} | ${st.dataLength} | ${st.footerLength} | ${st.numberOfRows} | ${st.avgBytesPerRow} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

module.exports = {
  parseOrcBuffer,
  buildSampleOrcBuffer,
  buildAuditMarkdown,
  buildDiffMarkdown,
  buildMetadataCsv,
  buildMetadataMarkdown,
};
