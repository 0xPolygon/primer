---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-mcp": minor
"@polygonlabs/primer-api-types": minor
---

Rich live documents: suggestions, live HTML pages, a block library and tabs.

- **Suggestions.** Anyone who can read a live document may switch to Suggesting: their typing goes to the document's suggestion branch on y/hub, marked as theirs (people and agents by name). Editors review and accept or reject; accepting is the editor's own edit. Agents propose with `primer_suggest_ops` (same ops as `primer_apply_ops`).
- **Live HTML pages.** New HTML documents are live when the server runs y/hub: people edit the page's text in place (an editor Primer draws over the element; buttons, links, form controls and scripted elements are never editable), comment on it, and agents read and set it with `primer_get_page_text` / `primer_set_page_text`. A new HTML version of a live page keeps people's text and comments on every element it keeps. Pages relay document events, download, open full screen and fit to width like immutable pages, and their text is searchable.
- **Blocks and tabs.** Callout, toggle, columns, embed (allowlisted), code, math, Mermaid, table, image and PDF, for people (slash menu) and agents (`primer_apply_ops`), with Markdown export. Documents can have tabs (`primer_edit_tabs`); comments follow the open tab, and deleting a tab deletes its content.
- Record data, widget rows and label words reach agents under `untrusted`; data-table cells keep numbers as numbers.
- Migration `0021_rich_live` (documents.format, versions.live_export, records and widgets).
