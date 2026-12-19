import { describe, expect, it } from 'vitest';

import { ApiError } from './apiError.ts';
import {
  MAX_SERVICE_ACCOUNT_NAME_LENGTH,
  describeCreateServiceAccountError,
  serviceAccountNameProblem,
} from './serviceAccounts.ts';

describe('serviceAccountNameProblem', () => {
  it.each(['Glean', 'Claude', '  Glean (Search)  ', 'Café Bot', 'x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH)])(
    'accepts %j',
    (name) => {
      expect(serviceAccountNameProblem(name)).toBeNull();
    },
  );

  it('says nothing about an empty field', () => {
    expect(serviceAccountNameProblem('')).toBeNull();
    expect(serviceAccountNameProblem('   ')).toBeNull();
  });

  it('rejects a name that is too long', () => {
    expect(serviceAccountNameProblem('x'.repeat(MAX_SERVICE_ACCOUNT_NAME_LENGTH + 1))).toMatch(/1–64 characters/);
  });

  it.each(['!!!', '日本語', '---'])('rejects %j, which has no letter or digit for the id', (name) => {
    expect(serviceAccountNameProblem(name)).toMatch(/letter/);
  });
});

describe('describeCreateServiceAccountError', () => {
  it('explains a duplicate name', () => {
    const err = new ApiError(409, 'Request failed (409)', 'service_account_exists');
    expect(describeCreateServiceAccountError(err)).toMatch(/already exists/);
  });

  it('explains an invalid name', () => {
    const err = new ApiError(400, 'Request failed (400)', 'invalid_name');
    expect(describeCreateServiceAccountError(err)).toMatch(/1–64 characters/);
  });

  it('falls back to a generic message', () => {
    expect(describeCreateServiceAccountError(new Error('network'))).toBe('Something went wrong. Please try again.');
    expect(describeCreateServiceAccountError(new ApiError(500, 'boom', 'internal'))).toBe(
      'Something went wrong. Please try again.',
    );
  });
});
