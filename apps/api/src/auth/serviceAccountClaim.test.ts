import { describe, it, expect } from 'vitest';

import {
  buildOktaScope,
  claimMarksServiceAccount,
  parseServiceAccountClaimSetting,
} from './serviceAccountClaim.ts';

const setting = { claim: 'groups', value: 'primer-service-accounts' };

describe('claimMarksServiceAccount', () => {
  it('marks a string equal to the configured value', () => {
    expect(claimMarksServiceAccount('primer-service-accounts', setting)).to.equal(true);
  });

  it('marks an array that holds the configured value', () => {
    expect(claimMarksServiceAccount(['staff', 'primer-service-accounts'], setting)).to.equal(true);
  });

  // Each of these would flag a person who is not a service account if matching were loose.
  it.each([
    ['a string that differs only in case', 'Primer-Service-Accounts'],
    ['a string with surrounding space', ' primer-service-accounts '],
    ['a string that merely contains the value', 'primer-service-accounts-admins'],
    ['a comma-separated list holding the value', 'staff,primer-service-accounts'],
    ['an array without the value', ['staff', 'admins']],
    ['an array holding only a different-case value', ['PRIMER-SERVICE-ACCOUNTS']],
    ['an empty array', []],
    ['an array holding the value inside a nested array', [['primer-service-accounts']]],
    ['a number', 1],
    ['a boolean', true],
    ['an object', { 'primer-service-accounts': true }],
    ['null', null],
    ['a missing claim', undefined],
  ])('does not mark %s', (_label, value) => {
    expect(claimMarksServiceAccount(value, setting)).to.equal(false);
  });

  it('marks nobody when no claim is configured', () => {
    expect(claimMarksServiceAccount('primer-service-accounts', undefined)).to.equal(false);
    expect(claimMarksServiceAccount(['primer-service-accounts'], undefined)).to.equal(false);
  });
});

describe('parseServiceAccountClaimSetting', () => {
  it('is unset when neither variable is set', () => {
    expect(parseServiceAccountClaimSetting({})).to.equal(undefined);
  });

  it('returns both when both are set', () => {
    expect(
      parseServiceAccountClaimSetting({ SERVICE_ACCOUNT_CLAIM: 'groups', SERVICE_ACCOUNT_CLAIM_VALUE: 'svc' }),
    ).to.deep.equal({ claim: 'groups', value: 'svc' });
  });

  it('fails when only the claim is set', () => {
    expect(() => parseServiceAccountClaimSetting({ SERVICE_ACCOUNT_CLAIM: 'groups' })).to.throw(/together/);
  });

  it('fails when only the value is set', () => {
    expect(() => parseServiceAccountClaimSetting({ SERVICE_ACCOUNT_CLAIM_VALUE: 'svc' })).to.throw(/together/);
  });

  it.each([
    ['the claim', { SERVICE_ACCOUNT_CLAIM: '', SERVICE_ACCOUNT_CLAIM_VALUE: 'svc' }],
    ['the value', { SERVICE_ACCOUNT_CLAIM: 'groups', SERVICE_ACCOUNT_CLAIM_VALUE: '' }],
    ['both', { SERVICE_ACCOUNT_CLAIM: '', SERVICE_ACCOUNT_CLAIM_VALUE: '' }],
  ])('fails when %s is empty', (_label, env) => {
    expect(() => parseServiceAccountClaimSetting(env)).to.throw(/empty/);
  });
});

describe('parseServiceAccountClaimSetting with blank settings', () => {
  it.each([
    ['the claim', { SERVICE_ACCOUNT_CLAIM: ' ', SERVICE_ACCOUNT_CLAIM_VALUE: 'svc' }],
    ['the value', { SERVICE_ACCOUNT_CLAIM: 'groups', SERVICE_ACCOUNT_CLAIM_VALUE: ' \t ' }],
  ])('fails when %s is only whitespace', (_label, env) => {
    expect(() => parseServiceAccountClaimSetting(env)).to.throw(/empty or blank/);
  });

  it('keeps a value that has spaces around text exactly as given', () => {
    expect(
      parseServiceAccountClaimSetting({ SERVICE_ACCOUNT_CLAIM: 'groups', SERVICE_ACCOUNT_CLAIM_VALUE: ' svc ' }),
    ).to.deep.equal({ claim: 'groups', value: ' svc ' });
  });
});

describe('buildOktaScope', () => {
  it('requests openid, profile and email when there are no extras', () => {
    expect(buildOktaScope(undefined)).to.equal('openid profile email');
    expect(buildOktaScope('')).to.equal('openid profile email');
  });

  it('appends extras and keeps openid first', () => {
    const scope = buildOktaScope('groups  offline_access');
    expect(scope).to.equal('openid profile email groups offline_access');
  });

  it('keeps openid when the extras repeat it', () => {
    expect(buildOktaScope('openid').split(' ')).to.include('openid');
  });

  it.each([
    ['a double quote', 'gro"ups'],
    ['a backslash', 'gro\\ups'],
    ['a tab', 'groups\toffline'],
    ['a newline', 'groups\n'],
    ['a non-ASCII character', 'grüps'],
  ])('fails on a token with %s', (_label, extras) => {
    expect(() => buildOktaScope(extras)).to.throw(/OKTA_EXTRA_SCOPES/);
  });
});
