---
"@polygonlabs/primer-api-types": patch
---

When a response carries a `text-range` or `element-path` anchor that is malformed, the validation error now points at the anchor itself instead of at its `type` field, which is valid. What is accepted and refused is unchanged.
