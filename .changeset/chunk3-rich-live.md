---
"@primer/api": minor
"@primer/web": minor
"@polygonlabs/primer-mcp": minor
"@polygonlabs/primer-api-types": minor
---

Rich live documents: suggestions, live HTML pages, a block library and tabs.

- **Suggestions.** Anyone who can read a live document may switch to Suggesting: their typing goes to the document's suggestion branch on y/hub, marked as theirs (shown by the person's name; y/hub also records the authorization). Editors review and accept or reject; accepting is the editor's own edit. Agents propose with `primer_suggest_ops` (same ops as `primer_apply_ops`).
- **Live HTML pages.** New HTML documents are live when the server runs y/hub: people edit the page's text in place (an editor Primer draws over the element; buttons, links, form controls and scripted elements are never editable), comment on it, and agents read and set it with `primer_get_page_text` / `primer_set_page_text`. A new HTML version of a live page keeps people's text and comments on every element it keeps. Pages relay document events, download, open full screen and fit to width like immutable pages, and their text is searchable.
- **Blocks and tabs.** Callout, toggle, columns, embed (allowlisted), code, math, Mermaid, table, image and PDF, for people (slash menu) and agents (`primer_apply_ops`), with Markdown export. Documents can have tabs (`primer_edit_tabs`); comments follow the open tab, and deleting a tab deletes its content.
- **Presence and access.** A live document's header shows who is in it now (people with it open, and authorizations reading or writing it, shown as the person first, then the authorization and agent, and marked as working) and, for anyone who can open it, who has access (`GET /api/documents/:id/people`, names and roles only). Open documents send a heartbeat (`POST /api/documents/:id/presence`); the library marks live documents and shows who is in them (`LibraryDocument.mode`, `present`).
- **Reading width.** Live prose sits at ~760px; columns, data tables, charts, embeds, PDFs and Mermaid use the full width.
- Record data, widget rows and label words reach agents under `untrusted`; data-table cells keep numbers as numbers.
- Records and widgets record which authorization last wrote them (`updated_via`), and live edits made through them are attributed like any other: the person's own act is human, an authorization's is AI.
- Migration `0021_rich_live` (documents.format, versions.live_export, records and widgets, live_connections.via).
