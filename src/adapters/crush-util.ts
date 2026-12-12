import { num, toIso } from '../util.js';

/** A Crush SQLite time column: Unix seconds (sometimes stored as numeric text or a bigint). */
export function stamp(v: unknown): string | undefined {
  const n = typeof v === 'bigint' ? Number(v) : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : num(v);
  return n === undefined || Number.isNaN(n) ? undefined : toIso(n);
}

/** An INTEGER column value (number or bigint) as a number. */
export function intOf(v: unknown): number | undefined {
  return typeof v === 'bigint' ? Number(v) : num(v);
}

/** A number, bigint or null: the types an INTEGER or REAL column may hold. Anything else is drift. */
export const isCount = (v: unknown): boolean => v === null || v === undefined || typeof v === 'bigint' || num(v) !== undefined;

/** A TEXT column read as a string; node:sqlite returns BLOB-typed values as bytes. */
export function textOf(v: unknown): string | undefined {
  if (typeof v === 'string') return v;
  if (v instanceof Uint8Array) return new TextDecoder().decode(v);
  return undefined;
}
