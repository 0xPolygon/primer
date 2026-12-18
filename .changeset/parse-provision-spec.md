---
"@primer/api": patch
---

`provision ensure` now checks its spec file against one schema of the documented shape before doing anything, and refuses a spec that does not match with the same messages as before, in the same order. Three undocumented coercions are gone, and each is now refused with its field's message: a key given as a falsy non-object value (such as `0` or `false`) is no longer read as "no key", a non-text `label` is no longer converted to text, and a numeric `expiresAt` is no longer read as a timestamp. A spec that is `null`, or has no `principal`, now gets "principal needs email and name" instead of a JavaScript type error.
