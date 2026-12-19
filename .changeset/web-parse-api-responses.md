---
"@primer/web": patch
---

The web app now checks every API response against its schema before using it, instead of trusting the body's shape.

- A successful response whose body does not match its schema now fails that request through the page's usual error state, instead of rendering missing or mistyped fields. The server sends bodies that match; a row written to the database outside the app with a value the schema does not allow (for example an unknown collaborator role, visibility, event audience or token scope) would now be refused.
- The document events relay refuses a list page holding any row that is not a whole event row, so none of that page's rows reach the document until the list reads cleanly. A streamed event that is not a whole row is dropped; the stream used to accept anything with a numeric `id`.
- Error bodies are read as `{ error, message? }`. A body without a string `error`, or with a `message` that is not a string, is now ignored and the generic status message is shown.
- The external share page treats a session answer that says `authenticated: true` but lacks the document title or published flag as signed out, and asks for an email.
