import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import diff from 'fast-diff';
import { blockToPm, htmlToBlocks, markdownToBlocks } from './editor.ts';

export type BlockInput = string | { html: string } | { json: Record<string, unknown> };
export type Position = 'before' | 'after' | 'firstChild';
/** Where a block goes when no anchor block is named: the document's start or end. */
export type EdgePosition = 'start' | 'end';
export type LiveOp =
  | { op: 'add'; at: string; position: Position; blocks: BlockInput[] }
  | { op: 'add'; position: EdgePosition; blocks: BlockInput[] }
  | { op: 'update'; target: string; block: BlockInput }
  | { op: 'replaceRange'; from: string; to: string; blocks: BlockInput[] }
  | { op: 'delete'; target: string };

export const MAX_OPS = 200;
const MAX_BLOCKS_PER_OP = 500;

/** A bad op. `index` is the op's place in the batch; the whole batch is refused. */
export class OpsError extends Error {
  constructor(
    readonly index: number,
    message: string,
    readonly fix: string,
  ) {
    super(message);
    this.name = 'OpsError';
  }
}

type Located = { pos: number; node: PmNode; depth: number };

/**
 * The block with this id, or null: a `blockContainer`, or a layout block
 * (`columnList`, `column`), which carry ids but aren't containers. `depth` is
 * its parent group's depth.
 */
function locate(doc: PmNode, id: string): Located | null {
  let found: Located | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.isInGroup('bnBlock') && node.attrs.id === id) {
      found = { pos, node, depth: doc.resolve(pos).depth };
      return false;
    }
    return true;
  });
  return found;
}

/** A document nobody has written to has no blocks; the editor sees one unnamed empty block. */
export function isPlaceholderDoc(doc: PmNode): boolean {
  const group = doc.firstChild;
  return !!group && group.childCount === 1 && group.firstChild!.attrs.id == null;
}

function blockIds(node: PmNode): string[] {
  const ids: string[] = [];
  if (node.type.isInGroup('bnBlock')) ids.push(String(node.attrs.id));
  node.descendants((n) => {
    if (n.type.isInGroup('bnBlock')) ids.push(String(n.attrs.id));
    return true;
  });
  return ids;
}

async function inputToNodes(index: number, input: BlockInput): Promise<PmNode[]> {
  if (typeof input === 'string') {
    if (input.trim() === '') throw new OpsError(index, 'A block is empty.', 'Send some Markdown.');
    return (await markdownToBlocks(input)).map((b) => blockToPm(b as never));
  }
  if (input && typeof input === 'object' && 'html' in input && typeof input.html === 'string') {
    return (await htmlToBlocks(input.html)).map((b) => blockToPm(b as never));
  }
  if (input && typeof input === 'object' && 'json' in input && input.json && typeof input.json === 'object') {
    try {
      return [blockToPm(input.json as never)];
    } catch (err) {
      throw new OpsError(index, `Invalid block JSON: ${(err as Error).message}`, 'Send a BlockNote partial block, e.g. { type: "paragraph", content: "text" }.');
    }
  }
  throw new OpsError(index, 'A block is Markdown, { html }, or { json }.', 'Send Markdown, { html: "<one element>" } or { json: BlockNote partial block }.');
}

async function inputsToNodes(index: number, inputs: unknown): Promise<PmNode[]> {
  if (!Array.isArray(inputs) || inputs.length === 0 || inputs.length > MAX_BLOCKS_PER_OP) {
    throw new OpsError(index, `blocks must list 1-${MAX_BLOCKS_PER_OP} blocks.`, 'Send at least one block.');
  }
  const nodes: PmNode[] = [];
  for (const input of inputs) nodes.push(...(await inputToNodes(index, input as BlockInput)));
  if (nodes.length === 0) throw new OpsError(index, 'The blocks are empty.', 'Send some content.');
  return nodes;
}

function need(index: number, tr: Transform, id: unknown, name: string): Located {
  const at = typeof id === 'string' ? locate(tr.doc, id) : null;
  if (!at) throw new OpsError(index, `${name} ${JSON.stringify(id)} is not a block of this document.`, 'Read the document with primer_get_live_doc and use a block id from it.');
  return at;
}

/** Where `nodes` go relative to `at`: a position, and whether they need a new block group around them. */
function slot(at: Located, position: Position): { pos: number; wrap: boolean } {
  if (position === 'before') return { pos: at.pos, wrap: false };
  if (position === 'after') return { pos: at.pos + at.node.nodeSize, wrap: false };
  // A layout block holds its children directly: the start of its content.
  if (at.node.type.name !== 'blockContainer') return { pos: at.pos + 1, wrap: false };
  // firstChild: the start of the block's group, or a new group at the end of the block.
  if (at.node.childCount > 1) return { pos: at.pos + 1 + at.node.firstChild!.nodeSize + 1, wrap: false };
  return { pos: at.pos + at.node.nodeSize - 1, wrap: true };
}

function insertNodes(tr: Transform, pos: number, wrap: boolean, nodes: PmNode[], index: number): void {
  const content = wrap ? Fragment.from(tr.doc.type.schema.nodes.blockGroup!.create(null, nodes)) : Fragment.fromArray(nodes);
  // ProseMirror would otherwise fit misplaced blocks by splitting the layout around them.
  const $pos = tr.doc.resolve(pos);
  if (!$pos.parent.canReplace($pos.index(), $pos.index(), content)) {
    throw new OpsError(
      index,
      `These blocks can't go inside a ${$pos.parent.type.name} there.`,
      'A column list holds columns, and a column holds content blocks: add content inside a column, or before or after the column list.',
    );
  }
  tr.insert(pos, content);
}

/**
 * Removes the column at `pos`. A column list always holds two or more
 * columns, so removing from a list of two leaves the other column's blocks in
 * the list's place (a plain delete would make ProseMirror invent a column).
 */
function removeColumn(tr: Transform, pos: number): void {
  const $col = tr.doc.resolve(pos);
  const list = $col.parent;
  const column = list.child($col.index());
  if (list.childCount > 2) {
    tr.delete(pos, pos + column.nodeSize);
    return;
  }
  const rest = list.child($col.index() === 0 ? 1 : 0);
  tr.replaceWith($col.before(), $col.after(), rest.content);
}

/** Removes a block, and the group around it when it was the group's only block. */
function deleteBlock(tr: Transform, at: Located): void {
  const $pos = tr.doc.resolve(at.pos);
  if (at.node.type.name === 'column') {
    removeColumn(tr, at.pos);
  } else if ($pos.parent.childCount > 1) {
    tr.delete(at.pos, at.pos + at.node.nodeSize);
  } else if ($pos.parent.type.name === 'column') {
    // A column emptied of blocks goes away.
    removeColumn(tr, $pos.before());
  } else if ($pos.depth > 1) {
    tr.delete($pos.before(), $pos.after());
  } else {
    // The document's last block: leave one empty block so the document stays valid.
    tr.replaceWith(at.pos, at.pos + at.node.nodeSize, blockToPm({ type: 'paragraph' }));
  }
}

/** `next` with the old text's comment marks laid back over the text both share. */
function carryCommentMarks(prev: PmNode, next: PmNode): PmNode {
  const schema = next.type.schema;
  const mark = schema.marks.comment;
  const plain = (n: PmNode) => n.isTextblock && n.content.content.every((c) => c.isText);
  if (!mark || !plain(prev) || !plain(next)) return next;
  const prevMarks: (PmNode['marks'][number] | null)[] = [];
  prev.forEach((child) => {
    const m = child.marks.find((x) => x.type === mark) ?? null;
    for (let i = 0; i < child.text!.length; i++) prevMarks.push(m);
  });
  if (!prevMarks.some(Boolean)) return next;
  const carried: (PmNode['marks'][number] | null)[] = [];
  let at = 0;
  for (const [kind, text] of diff(prev.textContent, next.textContent)) {
    if (kind === diff.EQUAL) for (let i = 0; i < text.length; i++) carried.push(prevMarks[at + i] ?? null);
    else if (kind === diff.INSERT) for (let i = 0; i < text.length; i++) carried.push(null);
    if (kind !== diff.INSERT) at += text.length;
  }
  const out: PmNode[] = [];
  let offset = 0;
  next.forEach((child) => {
    const text = child.text!;
    let start = 0;
    for (let i = 1; i <= text.length; i++) {
      if (i === text.length || carried[offset + i] !== carried[offset + start]) {
        const m = carried[offset + start];
        const marks = m ? m.addToSet(child.marks.filter((x) => x.type !== mark)) : child.marks;
        out.push(schema.text(text.slice(start, i), marks));
        start = i;
      }
    }
    offset += text.length;
  });
  return next.copy(Fragment.fromArray(out));
}

/**
 * Applies a batch of ops to the document, in order, as one transform. Ops name
 * blocks by id; there is no version precondition, because the hub merges the
 * result with concurrent typing. A bad op refuses the whole batch
 * (`OpsError`), so a batch lands entirely or not at all. Returns the new
 * document and the ids of the blocks the batch created.
 */
export async function applyOps(doc: PmNode, ops: LiveOp[]): Promise<{ doc: PmNode; created: string[] }> {
  const tr = new Transform(doc);
  const placeholder = isPlaceholderDoc(doc);
  const created: string[] = [];
  const existing = new Set(blockIds(doc));
  const track = (index: number, nodes: PmNode[]) => {
    for (const node of nodes) {
      node.descendants((n) => {
        if (n.type.name === 'blockContainer' && (typeof n.attrs.id !== 'string' || n.attrs.id === '')) {
          throw new OpsError(index, 'A block id is a non-empty string.', 'Leave out the id, or send it as a string.');
        }
        return true;
      });
      if (node.type.name === 'blockContainer' && (typeof node.attrs.id !== 'string' || node.attrs.id === '')) {
        throw new OpsError(index, 'A block id is a non-empty string.', 'Leave out the id, or send it as a string.');
      }
      for (const id of blockIds(node)) {
        if (existing.has(id)) throw new OpsError(index, `Block id ${id} is already in the document.`, 'Leave out the id, or pick an unused one.');
        existing.add(id);
        created.push(id);
      }
    }
  };

  for (const [index, op] of ops.entries()) {
    if (!op || typeof op !== 'object') throw new OpsError(index, 'An op is an object with an `op` field.', 'Send { op: "add" | "update" | "replaceRange" | "delete", ... }.');
    const o = op as Record<string, unknown>;
    const position = o.position === 'before' || o.position === 'after' || o.position === 'firstChild' ? (o.position as Position) : null;
    switch (o.op) {
      case 'add': {
        if (o.position === 'start' || o.position === 'end') {
          if ((o as { at?: unknown }).at !== undefined) {
            throw new OpsError(index, `\`at\` goes with before, after or firstChild, not "${o.position}".`, 'Leave out `at` to add at the start or end of the document, or pick a position relative to `at`.');
          }
          const nodes = await inputsToNodes(index, o.blocks);
          track(index, nodes);
          const group = tr.doc.firstChild!;
          insertNodes(tr, o.position === 'start' ? 1 : 1 + group.content.size, false, nodes, index);
          break;
        }
        const at = need(index, tr, o.at, 'at');
        if (!position) throw new OpsError(index, '`position` must be "before", "after", "firstChild", "start" or "end".', 'Say where the blocks go relative to `at`, or use "start" or "end" without `at`.');
        const nodes = await inputsToNodes(index, o.blocks);
        track(index, nodes);
        const s = slot(at, position);
        insertNodes(tr, s.pos, s.wrap, nodes, index);
        break;
      }
      case 'update': {
        const at = need(index, tr, o.target, 'target');
        if (at.node.type.name !== 'blockContainer') {
          throw new OpsError(index, `update takes a content block; ${JSON.stringify(o.target)} is a ${at.node.type.name}.`, 'Update the blocks inside it, or use replaceRange, add and delete on the layout block.');
        }
        const nodes = await inputsToNodes(index, [o.block]);
        if (nodes.length !== 1 || nodes[0]!.childCount > 1) {
          throw new OpsError(index, `update takes one block without children; the input made ${nodes.length} block(s).`, 'Send one block; use replaceRange to turn one block into several, and add for children.');
        }
        const prev = at.node.firstChild!;
        const next = carryCommentMarks(prev, nodes[0]!.firstChild!);
        tr.replaceWith(at.pos + 1, at.pos + 1 + prev.nodeSize, next);
        break;
      }
      case 'replaceRange': {
        const from = need(index, tr, o.from, 'from');
        const to = need(index, tr, o.to, 'to');
        const sameParent = tr.doc.resolve(from.pos).before() === tr.doc.resolve(to.pos).before() || (from.depth === 1 && to.depth === 1);
        if (!sameParent || from.pos > to.pos) {
          throw new OpsError(index, '`from` and `to` must be sibling blocks, `from` first.', 'Replace a run of blocks under one parent.');
        }
        const nodes = await inputsToNodes(index, o.blocks);
        const end = to.pos + to.node.nodeSize;
        // Blocks inside the range leave with it, so their ids may be reused.
        tr.doc.slice(from.pos, end).content.descendants((n) => {
          if (n.type.isInGroup('bnBlock')) existing.delete(String(n.attrs.id));
          return true;
        });
        track(index, nodes);
        const $from = tr.doc.resolve(from.pos);
        if (!$from.parent.canReplace($from.index(), $from.index() + tr.doc.slice(from.pos, end).content.childCount, Fragment.fromArray(nodes))) {
          throw new OpsError(
            index,
            `These blocks can't replace those inside a ${$from.parent.type.name}.`,
            'A column list holds columns, and a column holds content blocks: replace like with like.',
          );
        }
        tr.replaceWith(from.pos, end, nodes);
        break;
      }
      case 'delete': {
        const at = need(index, tr, o.target, 'target');
        // The deleted blocks' ids are free again.
        for (const id of blockIds(at.node)) existing.delete(id);
        deleteBlock(tr, at);
        break;
      }
      default:
        throw new OpsError(index, `Unknown op ${JSON.stringify(o.op)}.`, 'Use add, update, replaceRange or delete.');
    }
  }
  // The unnamed empty block of a never-written document is not content: drop it
  // once real blocks exist (a start insert leaves it last, an end insert first).
  if (placeholder && tr.doc.firstChild!.childCount > 1) {
    const from = tr.steps.length;
    let pos = 1;
    tr.doc.firstChild!.forEach((child) => {
      const map = tr.mapping.slice(from);
      if (child.attrs.id == null) tr.delete(map.map(pos), map.map(pos + child.nodeSize));
      pos += child.nodeSize;
    });
  }
  // A transform that left the schema (a rare structural clash) is refused, not stored.
  try {
    tr.doc.check();
  } catch (err) {
    throw new OpsError(ops.length - 1, `The edit would break the document structure: ${(err as Error).message}`, 'Read the document again and retry with simpler ops.');
  }
  return { doc: tr.doc, created };
}
