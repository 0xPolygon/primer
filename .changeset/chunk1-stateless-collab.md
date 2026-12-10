---
"@primer/api": minor
---

The API is stateless: run as many replicas as you like, with rolling updates.
The expired-document purge runs under a Postgres advisory lock, so exactly one
replica purges each document, and event streams wake on events committed by any
replica (each replica polls the event cursor about once a second), resuming
with `Last-Event-ID` as before. Streams close when their credential is revoked.
