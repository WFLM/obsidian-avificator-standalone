// Reads numbers and text from files. Bytes past the end count as none.
export function viewOf(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}

export function textAt(data: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...data.subarray(offset, offset + length));
}

export function startsWith(data: Uint8Array, prefix: string): boolean {
  return textAt(data, 0, prefix.length) === prefix;
}

// Big-endian.
export function uintAt(data: Uint8Array, offset: number, size: number): number {
  return data.subarray(offset, offset + size).reduce((sum, byte) => sum * 256 + byte, 0);
}

export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const joined = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}
