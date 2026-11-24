/**
 * Fast non-cryptographic 64-bit FNV-1a + mixing hash for cache identity.
 * Safe in browser, Web Worker, and Node with zero allocations.
 */

const CHUNK_SIZE = 65_536;

export function hashBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const len = bytes.byteLength;
  for (let offset = 0; offset < len; offset += CHUNK_SIZE) {
    const end = Math.min(offset + CHUNK_SIZE, len);
    for (let i = offset; i < end; i++) {
      const b = bytes[i];
      h1 ^= b;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= b + ((i & 0xff) << 8);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  }
  // Mix length so prefixes differing only in length never collide trivially.
  h1 ^= len;
  h1 = Math.imul(h1, 0x01000193);
  h2 ^= len;
  h2 = Math.imul(h2, 0x85ebca6b);
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function hashString(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= len;
  h1 = Math.imul(h1, 0x01000193);
  h2 ^= len;
  h2 = Math.imul(h2, 0x85ebca6b);
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}
