import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../lib/supabaseClient', () => ({ supabase: {} }));

const { generateReceiptId } = await import('../lib/orderService');

const V4 = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;

afterEach(() => vi.unstubAllGlobals());

it('uses crypto.randomUUID when available', () => {
    expect(generateReceiptId()).toMatch(V4);
});

it('falls back to getRandomValues on browsers without randomUUID', () => {
    vi.stubGlobal('crypto', { getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto) });
    const id = generateReceiptId();
    expect(id).toMatch(V4);
    expect(id).not.toBe(generateReceiptId());
});
