/**
 * Runtime-neutral UTF-8 byte length helper.
 * Works identically in Node, Cloudflare Workers and browsers (no Buffer dependency).
 */
const encoder = new TextEncoder();

export function byteLength(input) {
  if (input == null) return 0;
  return encoder.encode(String(input)).length;
}
