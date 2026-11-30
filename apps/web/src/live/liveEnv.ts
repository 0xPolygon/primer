import { createContext, useContext } from 'react';
import type * as Y from '@y/y';

/** What the live blocks need from the editor around them: the document, who may write, the theme. */
export type LiveEnv = { documentId: string; doc: Y.Doc; canWrite: boolean; theme: 'light' | 'dark' };

export const LiveEnvContext = createContext<LiveEnv | null>(null);

export function useLiveEnv(): LiveEnv {
  const env = useContext(LiveEnvContext);
  if (!env) throw new Error('live blocks render inside the live editor');
  return env;
}

/** Root attribute maps the server and clients share outside the editor's fragment (see apps/api/src/live/mapPatch.ts). */
export const RECORDS_REV_MAP = 'recordsRev';
export const WIDGET_LABELS_MAP = 'widgetLabels';
