export function tiffError(problem = "damaged file"): Error {
  return new Error(`TIFF decoding failed: ${problem}`);
}
