import * as Y from '@y/y';
import { relativePositionsToResolvedPositions } from '@y/prosemirror';
import { createExtension } from '@blocknote/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { PrimerThreadStore } from './PrimerThreadStore.ts';

export type Range = { from: number; to: number };

const key = new PluginKey<DecorationSet>('primerCommentHighlights');

/**
 * Where each open thread sits in the document right now, found from its
 * anchor's Yjs relative positions. A thread whose range is empty or can no
 * longer be resolved is orphaned: it stays in the comments list, without a
 * highlight, until someone resolves it. Nothing is written to the document.
 */
export class CommentHighlights {
  ranges = new Map<string, Range>();
  orphaned = new Set<string>();
  selected: string | undefined;
  private view: EditorView | null = null;
  private listeners = new Set<() => void>();
  private cache = new Map<string, { anchor: Y.RelativePosition; head: Y.RelativePosition }>();

  constructor(
    private readonly store: PrimerThreadStore,
    private readonly onSelect: (threadId: string) => void,
  ) {
    store.subscribe(() => this.recompute());
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  select(threadId: string | undefined): void {
    if (this.selected === threadId) return;
    this.selected = threadId;
    this.redraw();
    const range = threadId ? this.ranges.get(threadId) : undefined;
    if (range && this.view) this.view.domAtPos(range.from).node.parentElement?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  /** The extension to pass to the editor. */
  extension() {
    return createExtension({ key: 'primerCommentHighlights', prosemirrorPlugins: [this.plugin()] });
  }

  private plugin(): Plugin<DecorationSet> {
    return new Plugin<DecorationSet>({
      key,
      state: {
        init: () => DecorationSet.empty,
        apply: (tr, deco, _old, state) => {
          if (tr.getMeta(key)) return this.decorations(state.doc);
          return tr.docChanged ? deco.map(tr.mapping, tr.doc) : deco;
        },
      },
      props: {
        decorations: (state) => key.getState(state),
        handleClick: (_view, pos) => {
          const hit = [...this.ranges].filter(([, r]) => r.from <= pos && pos <= r.to).sort((a, b) => a[1].to - a[1].from - (b[1].to - b[1].from))[0];
          if (hit) this.onSelect(hit[0]);
          return false;
        },
      },
      view: (view) => {
        this.view = view;
        queueMicrotask(() => this.recompute());
        return {
          update: () => this.recompute(),
          destroy: () => {
            if (this.view === view) this.view = null;
          },
        };
      },
    });
  }

  private decorations(doc: Parameters<typeof DecorationSet.create>[0]): DecorationSet {
    return DecorationSet.create(
      doc,
      [...this.ranges].map(([id, r]) =>
        Decoration.inline(r.from, r.to, {
          class: id === this.selected ? 'primer-comment primer-comment-selected' : 'primer-comment',
          'data-thread-id': id,
        }),
      ),
    );
  }

  private redraw(): void {
    const view = this.view;
    // Deferred: redraw can run inside a plugin view's update.
    if (view) queueMicrotask(() => this.view === view && view.dispatch(view.state.tr.setMeta(key, true)));
    for (const cb of this.listeners) cb();
  }

  recompute(): void {
    const view = this.view;
    if (!view) return;
    const ids: string[] = [];
    const rposs: Y.RelativePosition[] = [];
    const unreadable = new Set<string>();
    for (const [id, thread] of this.store.getThreads()) {
      if (thread.resolved) continue;
      let cached = this.cache.get(id);
      const anchor = this.store.anchorOf(id);
      if (!cached && anchor) {
        try {
          cached = { anchor: Y.createRelativePositionFromJSON(anchor.anchor), head: Y.createRelativePositionFromJSON(anchor.head) };
          this.cache.set(id, cached);
        } catch {
          unreadable.add(id);
        }
      }
      if (cached) {
        ids.push(id);
        rposs.push(cached.anchor, cached.head);
      }
    }
    const resolved = resolveEach(view, rposs);
    const ranges = new Map<string, Range>();
    const orphaned = new Set<string>(unreadable);
    ids.forEach((id, i) => {
      const a = resolved[2 * i];
      const h = resolved[2 * i + 1];
      const from = a && h ? Math.min(a.pos, h.pos) : 0;
      const to = a && h ? Math.max(a.pos, h.pos) : 0;
      if (from < to) ranges.set(id, { from, to });
      else orphaned.add(id);
    });
    const same = (a: Map<string, Range>, b: Map<string, Range>) =>
      a.size === b.size && [...a].every(([id, r]) => b.get(id)?.from === r.from && b.get(id)?.to === r.to);
    const orphansSame = orphaned.size === this.orphaned.size && [...orphaned].every((id) => this.orphaned.has(id));
    if (same(ranges, this.ranges) && orphansSame) return;
    this.ranges = ranges;
    this.orphaned = orphaned;
    this.redraw();
  }
}

/**
 * Resolves every position in one batch, as the binding prefers. A stored
 * anchor is client-written data, so if the batch throws on a malformed one,
 * each pair is resolved on its own and a pair that throws is orphaned: one
 * bad thread never breaks the editor for everyone.
 */
function resolveEach(view: Parameters<typeof relativePositionsToResolvedPositions>[0], rposs: Y.RelativePosition[]) {
  try {
    return relativePositionsToResolvedPositions(view, rposs);
  } catch {
    const out: ReturnType<typeof relativePositionsToResolvedPositions> = [];
    for (let i = 0; i < rposs.length; i += 2) {
      try {
        out.push(...relativePositionsToResolvedPositions(view, [rposs[i]!, rposs[i + 1]!]));
      } catch {
        out.push(null as never, null as never);
      }
    }
    return out;
  }
}
