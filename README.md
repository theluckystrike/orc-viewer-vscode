# Apache ORC File Viewer for VS Code

Open binary `.orc` Apache ORC files in the editor without Python, Spark or a JVM. Data pipelines write Hive and Spark tables in ORC where schema drift, uncompressed files, tiny fragmented stripes and unexpected null counts are invisible in a plain text editor. This extension decodes the ORC magic header, protobuf PostScript, Footer, nested schema tree, stripe layout and column statistics locally in plain JavaScript with zero cloud calls.

![Apache ORC File Viewer showing nested schema columns, column min/max/null statistics, stripe offsets and compression codec metadata](images/screenshot.png)

## What it opens

- Binary Apache ORC files (`*.orc`) directly from the Explorer or Command Palette.
- Supports uncompressed (`NONE`) and `ZLIB`-compressed ORC footers natively using Node's built-in `zlib`, and reads PostScript metadata for `SNAPPY`, `LZO`, `LZ4` and `ZSTD` files.
- Nothing to install, no Python or JVM required, nothing uploaded.

## The free part

- PostScript and Footer inspector: reads the `ORC` magic header, format version, writer version, compression codec, compression block size, total row count and user metadata pairs.
- Nested schema tree and column statistics: shows every column ID, nested path, ORC data type (`struct`, `list`, `map`, `decimal(p,s)`, `varchar(n)`, `timestamp`, primitives), value count, null flag and min/max/sum statistics.
- Stripe layout table: lists each stripe's byte offset, index length, data length, footer length, row count and average bytes per row.
- Storage health checks: flags uncompressed files, tiny or fragmented stripes, columns with nulls and empty tables offline.

## The Pro tools, with 1 free try

Pro adds the audit, comparison and export steps: generate a Markdown storage, compression and stripe-health audit report across one `.orc` file or a folder, compare schemas, row counts, stripe counts and compression codecs between two `.orc` files in Markdown, or export schema and stripe reports to CSV and Markdown locally. Your first try of each Pro tool is free. Zovo Pro is USD 19 once, and the team licence is USD 59.

## Why not a hex editor or Spark shell

Opening a `.orc` file in VS Code normally shows unreadable binary bytes, and booting Spark or PyArrow just to check a column type or stripe count slows down debugging. A local viewer puts the schema tree, stripe table and column statistics on one screen in milliseconds.

## More tools by Zovo

See full docs and install options at [vscode.zovo.one/extensions/zovo-orc-viewer/](https://vscode.zovo.one/extensions/zovo-orc-viewer/), browse all Zovo VS Code extensions at [vscode.zovo.one](https://vscode.zovo.one/), or explore [Zovo Pro](https://vscode.zovo.one/pro/).
