'use strict';
module.exports = {
  prefix: 'zovoOrc',
  triesKey: 'zovoOrc.proTrial',
  slot: '#protools',
  tools: [
    { id: 'auditOrc', title: 'Audit ORC compression and stripe health', command: 'zovoOrc.auditOrc' },
    { id: 'diffSchemas', title: 'Compare schemas and row counts of two ORC files', command: 'zovoOrc.diffSchemas' },
    { id: 'exportMetadata', title: 'Export ORC schema and stripe report to CSV and Markdown', command: 'zovoOrc.exportMetadata' },
  ],
};
