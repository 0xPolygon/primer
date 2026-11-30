---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/plugin-primer": minor
---

Shared records, data tables, live charts and agent-drawn widgets in live documents.

- **Records.** Per-document record collections in Postgres (outside the document), written through `POST /api/documents/:docId/records` and the MCP tools `primer_write_records` / `primer_read_records`. A write touches the document's `recordsRev` map, so every connected client refetches by itself.
- **Data tables.** A `dataTable` block shows one collection live; people who may edit change cells, add and remove rows. Agents add one with `primer_apply_ops`.
- **Charts and widgets.** A widget is an SVG module an agent drafts (`primer_widget_draft`), previews and publishes (`primer_widget_publish`); illegal constructs are refused with a line and a fix, and the last good publish stays live. A widget drafted with a `collection` redraws when its records change. Label words live in the document's `widgetLabels` map: people edit them in place, agents read them with `primer_widget_get` and set them with `primer_widget_set_label`.
- **Shares.** A frozen export contains the table's records and the drawing as they are at share time.
- New dependencies: `quickjs-emscripten-core` and `@jitl/quickjs-wasmfile-release-sync` (MIT), `acorn` and `acorn-jsx` (MIT), `@resvg/resvg-js` (MPL-2.0), `roboto-fontface` (Apache-2.0).
