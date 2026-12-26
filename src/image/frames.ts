// Tells images that AVIF can't hold in full: it would keep only the first frame
// or page. Files are judged by their content, since a .png file may really be
// an animated GIF. Damaged files count as still ones; reading them fails later.
import {
  childBoxes,
  findChild,
  findTopBox,
  itemList,
  itemReferences,
  primaryItem,
  type Box,
} from "./boxes";
import { uintAt, viewOf } from "./bytes";
import { firstPngChunk, gifImages, webpChunks } from "./chunks";
import { detectFormat } from "./formats";
import { jxlHeader } from "./jxl-header";

export type MultiFrameKind = "animated" | "pages";

// An animated PNG has an acTL chunk before the image data.
function isAnimatedPng(data: Uint8Array): boolean {
  return firstPngChunk(data, ["acTL", "IDAT"])?.type === "acTL";
}

function isAnimatedGif(data: Uint8Array): boolean {
  return [...gifImages(data)].length > 1;
}

function isAnimatedWebp(data: Uint8Array): boolean {
  return [...webpChunks(data)].filter(({ type }) => type === "ANMF").length > 1;
}

function hasTiffPages(data: Uint8Array): boolean {
  const NEW_SUBFILE_TYPE = 254;
  const THUMBNAIL = 1;
  const MASK = 4;
  const view = viewOf(data);
  const little = data[0] === 0x49;

  let pages = 0;
  const seen = new Set<number>();
  let directory = view.getUint32(4, little);
  while (directory !== 0 && !seen.has(directory) && directory + 2 <= data.length) {
    seen.add(directory);
    const end = directory + 2 + 12 * view.getUint16(directory, little);
    if (end + 4 > data.length) break;
    let subfileType = 0;
    for (let entry = directory + 2; entry < end; entry += 12) {
      if (view.getUint16(entry, little) === NEW_SUBFILE_TYPE) {
        subfileType = view.getUint32(entry + 8, little);
      }
    }
    if ((subfileType & (THUMBNAIL | MASK)) === 0) pages++;
    directory = view.getUint32(end, little);
  }
  return pages > 1;
}

const HEIC_IMAGE_TYPES = ["hvc1", "av01", "avc1", "vvc1", "jpeg", "j2k1", "unci", "grid", "iovl", "iden"];

// The file's images that belong to none other. An iPhone photo also has tiles,
// a thumbnail, depth and gain maps, and an HDR version, but still is one image.
function hasOtherHeicImages(data: Uint8Array, meta: Box): boolean {
  const primary = primaryItem(data, meta);
  if (primary === null) return false;

  // Images that are a part, a thumbnail, or a map of another one.
  const dependent = new Set<number>([primary]);
  for (const { type, from, to } of itemReferences(data, meta)) {
    if (type === "thmb" || type === "auxl") dependent.add(from);
    if (type === "dimg") to.forEach((id) => dependent.add(id));
  }
  // Other versions of the main image.
  const groups = findChild(data, meta, "grpl", 4);
  for (const { type, start, end } of groups ? childBoxes(data, groups.start, groups.end) : []) {
    if (type !== "altr") continue;
    const ids: number[] = [];
    for (let offset = start + 12; offset + 4 <= end; offset += 4) ids.push(uintAt(data, offset, 4));
    if (ids.includes(primary)) ids.forEach((id) => dependent.add(id));
  }

  return itemList(data, meta).some(
    ({ id, type, isHidden }) => !isHidden && HEIC_IMAGE_TYPES.includes(type) && !dependent.has(id)
  );
}

function heicKind(data: Uint8Array): MultiFrameKind | null {
  // Image sequences are stored as video tracks.
  if (findTopBox(data, "moov")) return "animated";
  const meta = findTopBox(data, "meta");
  return meta && hasOtherHeicImages(data, meta) ? "pages" : null;
}

export function multiFrameKind(data: Uint8Array): MultiFrameKind | null {
  if (data.length < 16) return null;
  switch (detectFormat(data)) {
    case "PNG":
      return isAnimatedPng(data) ? "animated" : null;
    case "GIF":
      return isAnimatedGif(data) ? "animated" : null;
    case "WEBP":
      return isAnimatedWebp(data) ? "animated" : null;
    case "JXL":
      return jxlHeader(data).isAnimated ? "animated" : null;
    case "TIFF":
      return hasTiffPages(data) ? "pages" : null;
    case "HEIC":
      return heicKind(data);
    default:
      return null;
  }
}
