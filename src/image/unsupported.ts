// Tells files that are never decoded, not even by the system. It may take a
// small preview for the image, or leave out pages or colours, and the original
// would be deleted. The bundled decoders get these wrong or can't read them.
import { LONG, entriesAt, mainDirectory, startsWithTiffHeader } from "./exif";
import { viewOf } from "./bytes";
import type { ConvertibleFormat } from "./formats";
import { hasHdrOrWideColours } from "./heic-colours";
import { jxlHeader } from "./jxl-header";

// Raw photos start with a small one.
function startsWithPreview(tiff: Uint8Array): boolean {
  const NEW_SUBFILE_TYPE = 254;
  const PREVIEW = 1;
  const directory = mainDirectory(tiff);
  if (directory === null) return false;
  return [...entriesAt(tiff, directory)].some(
    ({ tag, type, start }) =>
      tag === NEW_SUBFILE_TYPE &&
      type === LONG &&
      (viewOf(tiff).getUint32(start, tiff[0] === 0x49) & PREVIEW) !== 0
  );
}

// Says what the matter is; null if there is none.
export function unsupportedKind(data: Uint8Array, format: ConvertibleFormat): string | null {
  switch (format) {
    case "TIFF":
      // BigTIFF, or not a TIFF at all.
      if (!startsWithTiffHeader(data)) return "this kind of TIFF is not supported";
      return startsWithPreview(data) ? "the TIFF file starts with a preview" : null;
    case "HEIC":
      return hasHdrOrWideColours(data) ? "HEIC with HDR or wide colours is not supported" : null;
    case "JXL": {
      const { isHdr, isPremultiplied } = jxlHeader(data);
      if (isHdr) return "JPEG XL with HDR colours is not supported";
      return isPremultiplied ? "JPEG XL with premultiplied transparency is not supported" : null;
    }
    default:
      return null;
  }
}
