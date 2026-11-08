import { originAfterEdit } from './fieldOrigin';

describe('originAfterEdit', () => {
  it('keeps api when the user changes an API-derived value', () => {
    expect(originAfterEdit('api', true)).toBe('api');
    expect(originAfterEdit('api', false)).toBeNull();
  });

  it('keeps a preexisting user value and does not invent one from typing', () => {
    expect(originAfterEdit('user', true)).toBe('user');
    expect(originAfterEdit(null, true)).toBeNull();
    expect(originAfterEdit('user', false)).toBeNull();
  });
});

describe('originAfterEdit on an API-sourced recipe (fail closed)', () => {
  it('keeps an api marker when cleared and stays api when retyped', () => {
    const cleared = originAfterEdit('api', false, true);
    expect(cleared).toBe('api');
    expect(originAfterEdit(cleared, true, true)).toBe('api');
  });
  it('treats unknown provenance with a value as api, never user', () => {
    expect(originAfterEdit(null, true, true)).toBe('api');
  });
  it('a cleared user value is not user after retyping', () => {
    expect(originAfterEdit(originAfterEdit('user', false, true), true, true)).toBe('api');
  });
  it('an established user value stays user while it has a value', () => {
    expect(originAfterEdit('user', true, true)).toBe('user');
  });
});

