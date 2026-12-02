/** SHA-256 of a file's bytes, computed in the browser (Web Crypto), as 0x-prefixed hex. */
export async function sha256File(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return '0x' + Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Short form of a hash for display: 0x1234abcd…9f8e */
export function shortHash(hash: string, head = 10, tail = 6): string {
  if (!hash || hash.length <= head + tail + 1) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}
