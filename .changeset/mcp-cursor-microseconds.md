---
"@primer/api": patch
---

Fix pagination in the MCP tools `primer_list_documents`, `primer_find_document` and `primer_get_all_comments`. The cursor's creation time was read into a JavaScript `Date`, which keeps milliseconds while the database keeps microseconds. As a result, rows created in the same millisecond as the cursor were skipped: the next page came back short or empty. The comparison now happens in the database at full precision.
