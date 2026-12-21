# @polygonlabs/plugin-primer

## 2.2.7

### Patch Changes

- [#200](https://github.com/0xPolygon/primer/pull/200) [`fd583ba`](https://github.com/0xPolygon/primer/commit/fd583ba0bbf518d56e3a13cf8edc9fdfaf640d7f) Thanks [@maxsam4](https://github.com/maxsam4)! - The Primer skill now documents scopes, `visibility` on create (private by default, `org` when the person asks or the document is clearly for the team) and the `Primer-Agent` header.

## 2.2.6

### Patch Changes

- [#205](https://github.com/0xPolygon/primer/pull/205) [`e507ce6`](https://github.com/0xPolygon/primer/commit/e507ce6453f36f0c0542781880235ec17526073e) Thanks [@ScreamingHawk](https://github.com/ScreamingHawk)! - The remote MCP endpoint has a new tool, `primer_create_thread`, that starts a
  comment thread on the latest version of a document. The comment is anchored
  on a quote that must appear exactly once in the page text; a quote that is
  missing or repeated is refused. Scoped API tokens need `comments:write`.

## 2.2.5

### Patch Changes

- [#128](https://github.com/0xPolygon/primer/pull/128) [`d653b18`](https://github.com/0xPolygon/primer/commit/d653b185f5f6cd7ebca107d30a55d9b314ec2502) Thanks [@taylanpince](https://github.com/taylanpince)! - Relicenses under `MIT OR Apache-2.0`: the package now ships `LICENSE-MIT` and `LICENSE-APACHE` in place of the MIT-only `LICENSE`.

## 2.2.4

### Patch Changes

- [#125](https://github.com/0xPolygon/primer/pull/125) [`535a4cb`](https://github.com/0xPolygon/primer/commit/535a4cba7f6a458042b19dd7b3c7084703e8c09a) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Documents the `responder` role, who may write events, and that events never grant or change permissions, in the skill reference.

## 2.2.3

### Patch Changes

- [#116](https://github.com/0xPolygon/primer/pull/116) [`f0c5d80`](https://github.com/0xPolygon/primer/commit/f0c5d80959a3fcf78267922bf60e7a75160c5ce0) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - Point the Primer plugin and the MCP install instructions at Primer's new home, `https://primer.polygon.tools`. The previous host no longer serves Primer, so the plugin's MCP connection failed until this update. After updating, reconnect and sign in again.

## 2.2.2

### Patch Changes

- [#89](https://github.com/0xPolygon/primer/pull/89) [`b4d80cb`](https://github.com/0xPolygon/primer/commit/b4d80cb7079add6e6b4f930f0ca634d123aa11a4) Thanks [@taylanpince](https://github.com/taylanpince)! - Skill guidance: steer the remote HTTP connector away from large inline SVG. The `primer` skill now carves out the remote-connector case in "Diagrams and inline SVG" — on the HTTP connector there is no `contentPath`, so the model is the sole transport and every inlined byte is an output-token cost paid on every version. Large diagrams are pointed at data-driven rendering or hosted-asset URLs instead of inlining; local stdio server guidance (inline freely, `contentPath` keeps the body out of context) is unchanged.

## 2.2.1

### Patch Changes

- [#83](https://github.com/0xPolygon/primer/pull/83) [`e884d4d`](https://github.com/0xPolygon/primer/commit/e884d4dd9faa16a64a38cb62d84830f3b45fbc56) Thanks [@MaximusHaximus](https://github.com/MaximusHaximus)! - The Primer Claude Code plugin is now versioned and released through changesets: the plugin manifest version is updated automatically when a release is cut, so plugin updates reach clients only at release time.
