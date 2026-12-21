---
"@primer/web": patch
---

The comment and reply boxes no longer re-render in a loop while the list of people you can mention is still loading, or when it fails to load, so the page stops using the processor continuously.
