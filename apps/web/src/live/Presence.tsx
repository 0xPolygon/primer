import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { WebsocketProvider } from '@y/websocket';
import type { DocumentPeopleResponse, PresenceResponse, PresentActor } from '@polygonlabs/primer-api-types';
import { AuthorName, authorVia } from '../components/AuthorName.tsx';
import { api } from '../lib/fetch.ts';

/** Matches the API's PRESENCE_HEARTBEAT_MS. */
const HEARTBEAT_MS = 30_000;

/** A stable, readable avatar colour per id (white initials pass AA on every hue). */
function avatarColour(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${h} 55% 30%)`;
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? '?') + (words.length > 1 ? (words[words.length - 1]?.[0] ?? '') : '')).toUpperCase();
}

/**
 * One person (round) or authorization, an agent's key or grant (square).
 * An authorization in the document is working on it: a green dot says so, in
 * its label too.
 */
export function Avatar({ actor, size = 'md' }: { actor: PresentActor; size?: 'sm' | 'md' }) {
  const agent = actor.via !== null;
  const box = size === 'sm' ? 'h-5 w-5 text-[9px]' : 'h-7 w-7 text-[11px]';
  return (
    <span className="relative inline-flex shrink-0" title={presenceLabel([actor])}>
      <span
        className={`${box} ${agent ? 'rounded-md' : 'rounded-full'} inline-flex items-center justify-center font-semibold text-white ring-2 ring-white dark:ring-neutral-950`}
        style={{ backgroundColor: avatarColour(actor.id) }}
        aria-hidden
      >
        {size === 'sm' ? initials(actor.name).slice(0, 1) : initials(actor.name)}
      </span>
      {agent && <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-neutral-950" aria-hidden />}
    </span>
  );
}

/** Overlapping avatars, at most `max`, then "+N". */
export function AvatarStack({ actors, max, size }: { actors: PresentActor[]; max: number; size?: 'sm' | 'md' }) {
  const shown = actors.slice(0, max);
  return (
    <span className="flex items-center -space-x-0.5">
      {shown.map((a) => (
        <Avatar key={a.id} actor={a} size={size} />
      ))}
      {actors.length > max && <span className="pl-2.5 text-xs text-neutral-700 dark:text-neutral-300">+{actors.length - max}</span>}
    </span>
  );
}

/** How a list of present people and agents reads aloud. */
export function presenceLabel(actors: PresentActor[]): string {
  return actors
    .map((a) => {
      const via = authorVia(a.via);
      return a.via !== null ? `${a.name}${via ? ` (${via})` : ''}, working` : a.name;
    })
    .join('; ');
}

/**
 * Who else is in the document now. The page says it is here every 30 seconds
 * (Primer keeps that in Postgres, so every replica agrees) and gets back
 * everyone else; agents are there while they read or write it. People leave
 * the moment their socket does: y/hub awareness, shared across replicas,
 * says whose editor is open.
 */
export function usePresence(documentId: string, provider: WebsocketProvider | null, viewerId: string): PresentActor[] {
  const [present, setPresent] = useState<PresentActor[]>([]);
  const [open, setOpen] = useState<Set<string> | null>(null);

  useEffect(() => {
    // Only a viewer whose socket is up and synced is in the document.
    if (!provider) return setPresent([]);
    let cancelled = false;
    const beat = () => {
      if (!provider.wsconnected || !provider.synced) return;
      api(`/api/documents/${encodeURIComponent(documentId)}/presence`, { method: 'POST' })
        .then(async (res) => {
          if (res.ok && !cancelled) setPresent(((await res.json()) as PresenceResponse).present);
        })
        .catch(() => undefined);
    };
    beat();
    const timer = setInterval(beat, HEARTBEAT_MS);
    const onSync = (synced: boolean) => synced && beat();
    provider.on('sync', onSync);
    // Someone joining is in Postgres from their socket's connect: ask again as they appear.
    let soon: ReturnType<typeof setTimeout> | undefined;
    const onJoin = ({ added }: { added: number[] }) => {
      if (added.length === 0) return;
      clearTimeout(soon);
      soon = setTimeout(beat, 1_000);
    };
    provider.awareness.on('change', onJoin);
    return () => {
      cancelled = true;
      clearInterval(timer);
      clearTimeout(soon);
      provider.off('sync', onSync);
      provider.awareness.off('change', onJoin);
    };
  }, [documentId, provider]);

  useEffect(() => {
    if (!provider) return setOpen(null);
    const awareness = provider.awareness;
    awareness.setLocalStateField('primer', { id: viewerId });
    const read = () => {
      const ids = new Set<string>();
      for (const state of awareness.getStates().values()) {
        const id = (state as { primer?: { id?: unknown } }).primer?.id;
        if (typeof id === 'string') ids.add(id);
      }
      setOpen(ids);
    };
    read();
    // The editor sets its own awareness while it renders: read after, never during, a render.
    const onChange = () => queueMicrotask(read);
    awareness.on('change', onChange);
    return () => awareness.off('change', onChange);
  }, [provider, viewerId]);

  // Authorizations hold no editor; people count while their editor is open.
  return open ? present.filter((a) => a.via !== null || open.has(a.id)) : present;
}

const ROLE: Record<DocumentPeopleResponse['people'][number]['role'], string> = {
  owner: 'Owner',
  editor: 'Editor',
  responder: 'Responder',
  commenter: 'Commenter',
};

/**
 * The header's presence row: who is here now, and, on click, who has access.
 * Anyone who can open the document may see both (names only).
 */
export function PresenceRow({ documentId, provider, viewerId }: { documentId: string; provider: WebsocketProvider | null; viewerId: string }) {
  const present = usePresence(documentId, provider, viewerId);
  const [open, setOpen] = useState(false);
  // On a phone the popover spans the screen below the trigger (other header buttons sit beside it).
  const [phoneTop, setPhoneTop] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const people = useQuery({
    queryKey: ['document-people', documentId],
    queryFn: async (): Promise<DocumentPeopleResponse> => {
      const res = await api(`/api/documents/${encodeURIComponent(documentId)}/people`);
      if (!res.ok) throw new Error(`people fetch failed: ${res.status}`);
      return res.json();
    },
    enabled: open,
    staleTime: 30_000,
  });

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onClick = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);

  const label = present.length === 0 ? 'People with access' : `Here now: ${presenceLabel(present)}. People with access`;
  return (
    <div ref={root} className="relative" data-presence>
      <button
        type="button"
        onClick={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          setPhoneTop(window.matchMedia('(max-width: 639px)').matches ? box.bottom + 4 : null);
          setOpen((v) => !v);
        }}
        aria-expanded={open}
        aria-label={label}
        className="flex h-11 items-center gap-1.5 rounded px-1.5 text-xs font-medium text-neutral-700 hover:bg-neutral-100 sm:h-8 dark:text-neutral-300 dark:hover:bg-neutral-800"
      >
        {present.length > 0 ? <AvatarStack actors={present} max={3} /> : <span className="px-1">People</span>}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="People"
          style={phoneTop === null ? undefined : { position: 'fixed', top: phoneTop, left: 16, right: 16, width: 'auto', marginTop: 0 }}
          className="absolute right-0 top-full z-30 mt-1 w-72 rounded-lg border border-neutral-200 bg-white p-3 text-sm shadow-lg dark:border-neutral-800 dark:bg-neutral-900"
        >
          {present.length > 0 && (
            <section className="mb-3">
              <h2 className="mb-1.5 text-xs font-semibold text-neutral-700 dark:text-neutral-300">Here now</h2>
              <ul className="flex flex-col gap-1.5">
                {present.map((a) => (
                  <li key={a.id} className="flex items-center gap-2">
                    <Avatar actor={a} size="sm" />
                    <span className="min-w-0 flex-1 text-neutral-900 dark:text-neutral-100">
                      <AuthorName name={a.name} via={a.via} className="font-normal" />
                    </span>
                    {a.via !== null && <span className="text-xs text-emerald-700 dark:text-emerald-400">Working</span>}
                  </li>
                ))}
              </ul>
            </section>
          )}
          <h2 className="mb-1.5 text-xs font-semibold text-neutral-700 dark:text-neutral-300">People with access</h2>
          {people.isError ? (
            <p className="text-xs text-neutral-700 dark:text-neutral-300">Could not load who has access. Try again later.</p>
          ) : !people.data ? (
            <p className="text-xs text-neutral-700 dark:text-neutral-300">Loading…</p>
          ) : (
            <>
              <ul className="flex flex-col gap-1.5">
                {people.data.people.map((p) => (
                  <li key={p.id} className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-neutral-900 dark:text-neutral-100">
                      {p.name}
                      {p.id === viewerId && <span className="text-neutral-600 dark:text-neutral-400"> (you)</span>}
                    </span>
                    <span className="text-xs text-neutral-600 dark:text-neutral-400">{ROLE[p.role]}</span>
                  </li>
                ))}
              </ul>
              {people.data.visibility === 'org' && (
                <p className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">Everyone in your organisation can open it too.</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
