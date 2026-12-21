---
"@primer/web": patch
---

The web app keeps working when the server sends a value it does not know yet, and never shows such a value as something broader than it may be.

- Your own role on a document: a role the app does not know is read-only. It offers no editing and submits nothing in your name.
- A collaborator's role: the share dialog shows a role it does not know by its name, where it used to display "Commenter". You can still change it to a role the app knows.
- Visibility: a visibility the app does not know is shown by its name on the library card, the library row and the document header, without the organization-wide look. The share dialog offers the narrowest set of roles and says that this version cannot describe who can open the document, instead of describing it as private.
- Library: a document whose ownership the app does not know is listed with the organization's documents instead of in no tab.
- Token scopes: a scope the app does not know is shown by its name.
- Comments: a comment anchored on something this version cannot show is still listed, named by the anchor's kind in the sidebar and in the comments export, and is not highlighted in the document.
