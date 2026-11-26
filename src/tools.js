'use strict';
// Pro tools for Apache ORC File Viewer:
//   1. auditOrc: Offline Markdown compression & stripe-health audit across one .orc file or a folder.
//   2. diffSchemas: Two-file Apache ORC schema & row-count comparator in Markdown.
//   3. exportMetadata: Non-destructive CSV + Markdown schema & stripe metadata export.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const {
  parseOrcBuffer,
  buildAuditMarkdown,
  buildDiffMarkdown,
  buildMetadataCsv,
  buildMetadataMarkdown,
} = require('./orc');

const ORC_FILE_RE = /\.orc$/i;
const ORC_FILTERS = { 'Apache ORC Files': ['orc'] };

function uniquePath(targetPath) {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath);
  const base = path.basename(targetPath, ext);
  for (let i = 1; i < 10000; i += 1) {
    const cand = path.join(dir, `${base}-${i}${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
  return path.join(dir, `${base}-${Date.now()}${ext}`);
}

async function resolveTargetUri(uri, provider, openLabel = 'Select Apache ORC file') {
  if (uri && uri.scheme) return uri;
  if (provider && provider.active && provider.active.uri) return provider.active.uri;
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document && ORC_FILE_RE.test(path.basename(ed.document.uri.fsPath || ed.document.uri.path))) {
    return ed.document.uri;
  }
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: false,
    filters: ORC_FILTERS,
    openLabel,
  });
  return picked && picked[0] ? picked[0] : null;
}

function listOrcFilesInDir(dirPath, maxDepth = 4) {
  const out = [];
  function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isFile() && ORC_FILE_RE.test(e.name)) out.push(full);
      else if (e.isDirectory() && depth < maxDepth) walk(full, depth + 1);
    }
  }
  walk(dirPath, 0);
  return out.sort();
}

function createTools({ provider, pro, reach }) {
  async function auditOrc(uri, opts = {}) {
    if (!(await pro.allowed('auditOrc', opts))) return undefined;
    const target = await resolveTargetUri(uri, provider);
    if (!target) return undefined;

    const targetPath = target.fsPath;
    const isDir = target.scheme === 'file' && fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory();
    const files = isDir ? listOrcFilesInDir(targetPath) : [targetPath];
    if (!files.length) {
      vscode.window.showInformationMessage('No .orc files were found in this folder.');
      return undefined;
    }

    const entries = [];
    for (const f of files) {
      const buf = f === targetPath && target.scheme !== 'file'
        ? Buffer.from(await vscode.workspace.fs.readFile(target))
        : fs.readFileSync(f);
      entries.push({ fileName: path.basename(f), parsed: parseOrcBuffer(buf, path.basename(f)) });
    }
    const md = buildAuditMarkdown(entries);
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
    await pro.produced('auditOrc');
    if (reach) reach.refresh();
    return { files: files.length, markdown: md };
  }

  async function diffSchemas(uri, opts = {}) {
    if (!(await pro.allowed('diffSchemas', opts))) return undefined;
    const left = await resolveTargetUri(uri, provider, 'Select baseline Apache ORC file');
    if (!left) return undefined;

    let right = opts.compareUri || null;
    if (!right) {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: ORC_FILTERS,
        openLabel: 'Select second Apache ORC file to compare',
      });
      right = picked && picked[0] ? picked[0] : null;
    }
    if (!right) return undefined;

    const leftBuf = Buffer.from(await vscode.workspace.fs.readFile(left));
    const rightBuf = Buffer.from(await vscode.workspace.fs.readFile(right));
    const leftName = path.basename(left.fsPath || left.path);
    const rightName = path.basename(right.fsPath || right.path);
    const md = buildDiffMarkdown(
      leftName,
      parseOrcBuffer(leftBuf, leftName),
      rightName,
      parseOrcBuffer(rightBuf, rightName),
    );
    const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
    await pro.produced('diffSchemas');
    if (reach) reach.refresh();
    return { markdown: md };
  }

  async function exportMetadata(uri, opts = {}) {
    if (!(await pro.allowed('exportMetadata', opts))) return undefined;
    const target = await resolveTargetUri(uri, provider);
    if (!target) return undefined;

    const targetPath = target.fsPath;
    const bytes = await vscode.workspace.fs.readFile(target);
    const baseName = path.basename(targetPath);
    const parsed = parseOrcBuffer(Buffer.from(bytes), baseName);
    const stemRaw = baseName.replace(/\.orc$/i, '') || 'orc';
    const defaultOut = uniquePath(path.join(path.dirname(targetPath), `${stemRaw}.metadata.csv`));
    const saveUri = opts.outPath
      ? vscode.Uri.file(uniquePath(opts.outPath))
      : await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(defaultOut),
        filters: { 'CSV ORC Metadata': ['csv'] },
        saveLabel: 'Save ORC schema and stripe report',
      });
    if (!saveUri) return undefined;

    const csvPath = uniquePath(saveUri.fsPath);
    const dir = path.dirname(csvPath);
    const stem = path.basename(csvPath, '.csv').replace(/\.metadata$/i, '');
    const mdPath = uniquePath(path.join(dir, `${stem}.metadata.md`));

    fs.writeFileSync(csvPath, buildMetadataCsv(parsed), 'utf8');
    fs.writeFileSync(mdPath, buildMetadataMarkdown(parsed, baseName), 'utf8');

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(mdPath));
    await vscode.window.showTextDocument(doc, { preview: false });
    await pro.produced('exportMetadata');
    if (reach) reach.refresh();
    return { files: [csvPath, mdPath], columns: parsed.stats.columnCount };
  }

  return { auditOrc, diffSchemas, exportMetadata };
}

module.exports = { createTools, uniquePath, listOrcFilesInDir };
