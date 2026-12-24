// Walks the boxes of HEIC and AVIF files.
import { concat, textAt, uintAt, viewOf } from "./bytes";

export interface Box {
  type: string;
  start: number;
  end: number;
}

export function* childBoxes(data: Uint8Array, start: number, end: number): Generator<Box> {
  const view = viewOf(data);
  let offset = start;
  while (offset + 8 <= end) {
    let size = view.getUint32(offset);
    let header = 8;
    if (size === 1 && offset + 16 <= end) {
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < header || offset + size > end) return;
    yield { type: textAt(data, offset + 4, 4), start: offset + header, end: offset + size };
    offset += size;
  }
}

// Skips the first bytes of the parent, such as the version and flags.
export function findChild(data: Uint8Array, parent: Box, type: string, skip = 0): Box | null {
  for (const box of childBoxes(data, parent.start + skip, parent.end)) {
    if (box.type === type) return box;
  }
  return null;
}

// A box of the file itself, not of another box.
export function findTopBox(data: Uint8Array, type: string): Box | null {
  return findChild(data, { type: "", start: 0, end: data.length }, type);
}

// The number of the main image; meta is a full box, and so is its pitm.
export function primaryItem(data: Uint8Array, meta: Box): number | null {
  const pitm = findChild(data, meta, "pitm", 4);
  return pitm && uintAt(data, pitm.start + 4, data[pitm.start] === 0 ? 2 : 4);
}

// The images of a file and the other things in it, such as EXIF.
export interface Item {
  id: number;
  type: string;
  isHidden: boolean;
  // What follows the type: a name and, for "mime", the content type.
  description: string;
}

// Longer than any real one; a damaged file may claim a huge one.
const MAX_DESCRIPTION = 1000;

export function itemList(data: Uint8Array, meta: Box): Item[] {
  const iinf = findChild(data, meta, "iinf", 4);
  if (!iinf) return [];
  const header = 4 + (data[iinf.start] === 0 ? 2 : 4);
  return [...childBoxes(data, iinf.start + header, iinf.end)].map(({ start, end }) => {
    const idSize = data[start] === 2 ? 2 : 4;
    const type = start + 6 + idSize;
    return {
      id: uintAt(data, start + 4, idSize),
      type: textAt(data, type, 4),
      isHidden: ((data[start + 3] ?? 0) & 1) === 1,
      description: textAt(data, type + 4, Math.min(end - type - 4, MAX_DESCRIPTION)),
    };
  });
}

export interface ItemReference {
  // "thmb" and "auxl" lead from a thumbnail or a map to its image, "dimg" from
  // an image to its parts, and "cdsc" from metadata to what it describes.
  type: string;
  from: number;
  to: number[];
}

export function itemReferences(data: Uint8Array, meta: Box): ItemReference[] {
  const iref = findChild(data, meta, "iref", 4);
  if (!iref) return [];
  const idSize = data[iref.start] === 0 ? 2 : 4;
  return [...childBoxes(data, iref.start + 4, iref.end)].map(({ type, start, end }) => {
    const ids = start + idSize + 2;
    // A damaged file may claim more than there are.
    const present = Math.max(0, Math.floor((end - ids) / idSize));
    const count = Math.min(uintAt(data, start + idSize, 2), present);
    return {
      type,
      from: uintAt(data, start, idSize),
      to: Array.from({ length: count }, (_, index) => uintAt(data, ids + index * idSize, idSize)),
    };
  });
}

// null if the item isn't there, or its place is given in a rare way.
export function itemContent(data: Uint8Array, meta: Box, item: number): Uint8Array | null {
  const iloc = findChild(data, meta, "iloc", 4);
  if (!iloc) return null;
  const version = data[iloc.start] ?? 0;
  let offset = iloc.start + 4;
  const read = (size: number): number => {
    offset += size;
    return uintAt(data, offset - size, size);
  };
  const sizes = read(2);
  const [offsetSize, lengthSize, baseSize] = [sizes >> 12, (sizes >> 8) & 15, (sizes >> 4) & 15];
  const indexSize = version === 0 ? 0 : sizes & 15;
  const idSize = version < 2 ? 2 : 4;
  for (let left = read(idSize); left > 0 && offset < iloc.end; left--) {
    const id = read(idSize);
    // Offsets count from the start of the file, or of the idat box.
    const method = version === 0 ? 0 : read(2) & 15;
    read(2);
    const base = read(baseSize);
    const count = read(2);
    if (id !== item) {
      offset += count * (indexSize + offsetSize + lengthSize);
      continue;
    }
    const extents = Array.from({ length: count }, () => {
      read(indexSize);
      return { start: base + read(offsetSize), length: read(lengthSize) };
    });
    // Parts that share data could fill the memory; no real file has them.
    if (extents.reduce((sum, { length }) => sum + length, 0) > data.length) return null;
    const source = method === 0 ? 0 : method === 1 ? findChild(data, meta, "idat", 4)?.start : null;
    if (source === null || source === undefined) return null;
    return concat(
      extents.map(({ start, length }) => data.subarray(source + start, source + start + length))
    );
  }
  return null;
}

export interface ColourBox {
  // "nclx" for numbers, "prof" or "rICC" for an ICC profile.
  kind: string;
  // What follows the kind; shares memory with the file.
  content: Uint8Array;
}

// The parts of the file that describe its images; meta and ipma are full
// boxes, whose version and flags come before the content.
function findProperties(data: Uint8Array) {
  const meta = findTopBox(data, "meta");
  const iprp = meta && findChild(data, meta, "iprp", 4);
  const ipco = iprp && findChild(data, iprp, "ipco");
  return ipco && { meta, iprp, properties: [...childBoxes(data, ipco.start, ipco.end)] };
}

function toColourBoxes(data: Uint8Array, boxes: Box[]): ColourBox[] {
  return boxes
    .filter((box) => box.type === "colr" && box.end - box.start >= 4)
    .map((box) => ({
      kind: textAt(data, box.start, 4),
      content: data.subarray(box.start + 4, box.end),
    }));
}

// The names HEVC and the general standard give to an alpha image.
const ALPHA_IMAGE = /^urn:mpeg:(hevc:2015:auxid:1|mpegB:cicp:systems:auxiliary:alpha)\0/;

// Whether transparency comes with any image in the file.
export function hasAlphaImage(data: Uint8Array): boolean {
  return (findProperties(data)?.properties ?? []).some(
    (box) =>
      box.type === "auxC" &&
      ALPHA_IMAGE.test(String.fromCharCode(...data.subarray(box.start + 4, box.end)))
  );
}

// Those of all images in the file.
export function colourBoxes(data: Uint8Array): ColourBox[] {
  return toColourBoxes(data, findProperties(data)?.properties ?? []);
}

// Those of the main image, without its tiles, thumbnail, or gain map.
export function primaryColourBoxes(data: Uint8Array): ColourBox[] {
  const found = findProperties(data);
  if (!found) return [];
  const primary = primaryItem(data, found.meta);
  const boxes: Box[] = [];
  for (const ipma of childBoxes(data, found.iprp.start, found.iprp.end)) {
    if (ipma.type !== "ipma") continue;
    const idSize = data[ipma.start] === 0 ? 2 : 4;
    // The first bit of a link says whether the property is essential.
    const [linkSize, mask] = (data[ipma.start + 3] ?? 0) & 1 ? [2, 0x7fff] : [1, 0x7f];
    for (let offset = ipma.start + 8; offset < ipma.end; ) {
      const item = uintAt(data, offset, idSize);
      const count = data[offset + idSize] ?? 0;
      const links = offset + idSize + 1;
      offset = links + count * linkSize;
      if (item !== primary) continue;
      for (let link = links; link < offset; link += linkSize) {
        const box = found.properties[(uintAt(data, link, linkSize) & mask) - 1];
        if (box) boxes.push(box);
      }
    }
  }
  return toColourBoxes(data, boxes);
}
