---
"@primer/api": minor
"@primer/web": minor
---

Scroll to in-page #fragment anchors in the document viewer. Opening
`/d/<docId>#<id>` (or `/d/<docId>/v/<n>#<id>`) now scrolls to the element with
that id inside the sandboxed document, and a new `#id` on an open page scrolls
it without a reload. Documents render cross-origin, so the viewer resolves its
hash to an id and forwards it to the companion script over the existing
MessagePort (`scroll_to_fragment`) instead of putting the fragment on the
iframe `src`, which would re-run the handshake and drop the port. The companion
re-scrolls on `load` and `hashchange` for layouts that settle late (webfonts,
Mermaid) and ignores ids that do not exist. `#thread-<uuid>` links stay with
the comment sidebar; heading ids such as `#thread-safety` still scroll.
