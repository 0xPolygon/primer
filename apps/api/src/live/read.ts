import type { Node as PmNode } from '@tiptap/pm/model';
import { isPlaceholderDoc } from './ops.ts';
import { blocksToHtml, blocksToMarkdownText, pmToBlocks, type LiveBlock } from './editor.ts';

export type ReadFormat = 'markdown' | 'html' | 'json';

export type LiveBlockDTO = {
  id: string;
  type: string;
  depth: number;
  parentId: string | null;
  markdown?: string;
  html?: string;
  json?: Record<string, unknown>;
};

const DEFAULT_LIMIT = 1000;

/**
 * An agent's read of a live document: its blocks in reading order, each with
 * its real id, type and place in the tree, and its content as Markdown (the
 * default), HTML or BlockNote JSON. Pass `blockIds` for a slice, and `limit`
 * (default 1000) to cap the list.
 */
export async function readBlocksDTO(
  pm: PmNode,
  opts: { format: ReadFormat; blockIds?: string[]; limit?: number },
): Promise<{ blocks: LiveBlockDTO[]; truncated: boolean }> {
  const flat: { block: LiveBlock; depth: number; parentId: string | null }[] = [];
  const walk = (blocks: LiveBlock[], depth: number, parentId: string | null) => {
    for (const block of blocks) {
      flat.push({ block, depth, parentId });
      walk(block.children as LiveBlock[], depth + 1, block.id);
    }
  };
  walk(pm.childCount === 0 || isPlaceholderDoc(pm) ? [] : pmToBlocks(pm), 0, null);

  const wanted = opts.blockIds ? new Set(opts.blockIds) : null;
  const picked = flat.filter((e) => !wanted || wanted.has(e.block.id));
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const blocks: LiveBlockDTO[] = [];
  for (const { block, depth, parentId } of picked.slice(0, limit)) {
    const own = { ...block, children: [] } as LiveBlock;
    const dto: LiveBlockDTO = { id: block.id, type: block.type, depth, parentId };
    if (opts.format === 'markdown') dto.markdown = (await blocksToMarkdownText([own])).trimEnd();
    else if (opts.format === 'html') dto.html = await blocksToHtml([own]);
    else dto.json = { id: block.id, type: block.type, props: block.props, content: block.content } as Record<string, unknown>;
    blocks.push(dto);
  }
  return { blocks, truncated: picked.length > limit };
}
