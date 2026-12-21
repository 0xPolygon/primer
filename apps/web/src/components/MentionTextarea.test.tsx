// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, useCallback, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import { MentionTextarea } from './MentionTextarea.tsx';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

// A render loop would never end on its own; the parent stops updating after
// this many reports, so a loop fails the count instead of hanging the run.
const CAP = 50;

describe('MentionTextarea', () => {
  it('reports mentions a bounded number of times while the mentionable users are loading', () => {
    // The mentionable-users request never answers, so the query stays pending.
    globalThis.fetch = () => new Promise<Response>(() => undefined);
    let reports = 0;

    function Composer() {
      const [, setMentions] = useState<string[]>([]);
      const onMentionsChange = useCallback((ids: string[]) => {
        reports += 1;
        if (reports < CAP) setMentions(ids);
      }, []);
      return createElement(MentionTextarea, { value: 'hello', onChange: () => undefined, onMentionsChange });
    }

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(createElement(QueryClientProvider, { client: queryClient }, createElement(Composer)));
    });

    expect(reports).below(5);

    act(() => root.unmount());
    host.remove();
    queryClient.clear();
  });
});
