// Turns colours multiplied by the opacity back into plain ones, in place.
export function divideByAlpha(rgba: Uint8ClampedArray | Uint16Array, top: 255 | 65535): void {
  for (let offset = 0; offset < rgba.length; offset += 4) {
    const alpha = rgba[offset + 3] ?? 0;
    if (alpha === 0 || alpha === top) continue;
    for (let channel = offset; channel < offset + 3; channel++) {
      rgba[channel] = Math.min(top, ((rgba[channel] ?? 0) * top) / alpha);
    }
  }
}
