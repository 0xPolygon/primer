// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect } from 'vitest';

import { roleOptions } from '../lib/share.ts';
import { CollaboratorRoleSelect } from './CollaboratorRoleSelect.tsx';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('CollaboratorRoleSelect', () => {
  it('shows a role it does not know by its raw name, not Commenter', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        createElement(CollaboratorRoleSelect, {
          role: 'auditor',
          options: roleOptions('private'),
          onChange: () => undefined,
        }),
      );
    });

    const select = host.querySelector('select');
    if (select === null) throw new Error('select not rendered');
    const selected = select.selectedOptions[0];
    if (selected === undefined) throw new Error('no option selected');
    expect(selected.textContent).toBe('auditor');
    expect(selected.disabled).toBe(true);
    expect(Array.from(select.options).map((o) => o.value)).to.include.members([
      'commenter',
      'responder',
      'editor',
    ]);

    act(() => root.unmount());
    host.remove();
  });
});
