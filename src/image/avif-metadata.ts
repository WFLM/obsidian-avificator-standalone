// Adds EXIF and XMP to an AVIF file, as libavif does; the bundled encoder
// can't take them.
import { childBoxes, findChild, findTopBox, itemList, primaryItem, type Box } from "./boxes";
import { concat, textAt, uintAt, viewOf } from "./bytes";
import type { ImageMetadata } from "./metadata";

interface NewItem {
  id: number;
  // The type, a name, and for "mime" the content type.
  description: string;
  content: Uint8Array;
}

const ascii = (text: string) => Uint8Array.from(text, (char) => char.charCodeAt(0));

function uint(value: number, size: 2 | 4): Uint8Array {
  const bytes = new Uint8Array(size);
  if (size === 2) viewOf(bytes).setUint16(0, value);
  else viewOf(bytes).setUint32(0, value);
  return bytes;
}

function makeBox(type: string, ...parts: Uint8Array[]): Uint8Array {
  const content = concat(parts);
  return concat([uint(content.length + 8, 4), ascii(type), content]);
}

export function addMetadata(avif: Uint8Array, { exif, xmp }: ImageMetadata): Uint8Array {
  if (!exif?.length && !xmp?.length) return avif;
  const meta = findTopBox(avif, "meta");
  const mdat = findTopBox(avif, "mdat");
  const primary = meta && primaryItem(avif, meta);
  if (!meta || !mdat || primary === null || mdat.end !== avif.length || !hasPlainOffsets(avif, meta)) {
    throw new Error("The metadata could not be added to the AVIF file");
  }

  const items: NewItem[] = [];
  let id = Math.max(...itemList(avif, meta).map((item) => item.id));
  if (exif?.length) {
    // No bytes to skip before the EXIF.
    items.push({ id: ++id, description: "ExifExif\0", content: concat([uint(0, 4), exif]) });
  }
  if (xmp?.length) {
    items.push({ id: ++id, description: "mimeXMP\0application/rdf+xml\0", content: xmp });
  }

  const makeMeta = (shift: number) => metaWith(avif, meta, primary, items, shift);
  // The file's data moves by as much as the box before it grows.
  const oldLength = meta.end - meta.start + 8;
  const newMeta = makeMeta(makeMeta(0).length - oldLength);
  const contents = items.map(({ content }) => content);
  return concat([
    avif.subarray(0, meta.start - 8),
    newMeta,
    avif.subarray(meta.end, mdat.start - 8),
    makeBox("mdat", avif.subarray(mdat.start), ...contents),
  ]);
}

// Whether places in the file are given the way the encoder does it: offsets
// from the start of the file and lengths, in 4 bytes each.
function hasPlainOffsets(avif: Uint8Array, meta: Box): boolean {
  const iloc = findChild(avif, meta, "iloc", 4);
  return iloc !== null && textAt(avif, iloc.start, 6) === "\0\0\0\0\x44\0";
}

function metaWith(
  avif: Uint8Array,
  meta: Box,
  primary: number,
  items: NewItem[],
  shift: number
): Uint8Array {
  const parts = [avif.subarray(meta.start, meta.start + 4)];
  const references = items.map(({ id }) =>
    makeBox("cdsc", uint(id, 2), uint(1, 2), uint(primary, 2))
  );
  const hasReferences = findChild(avif, meta, "iref", 4) !== null;
  for (const { type, start, end } of childBoxes(avif, meta.start + 4, meta.end)) {
    const content = avif.subarray(start, end);
    if (type === "iloc") {
      parts.push(makeBox("iloc", locationsWith(content, avif.length + shift, items, shift)));
    } else if (type === "iinf") {
      const count = uint(uintAt(content, 4, 2) + items.length, 2);
      const entries = items.map(({ id, description }) =>
        makeBox("infe", Uint8Array.of(2, 0, 0, 0), uint(id, 2), uint(0, 2), ascii(description))
      );
      parts.push(makeBox("iinf", content.subarray(0, 4), count, content.subarray(6), ...entries));
      if (!hasReferences) parts.push(makeBox("iref", uint(0, 4), ...references));
    } else if (type === "iref") {
      parts.push(makeBox("iref", content, ...references));
    } else {
      parts.push(avif.subarray(start - 8, end));
    }
  }
  return makeBox("meta", ...parts);
}

// Moves the places of the images, and adds those of the new items, which are
// one after another from the given offset.
function locationsWith(
  iloc: Uint8Array,
  offset: number,
  items: NewItem[],
  shift: number
): Uint8Array {
  const moved = iloc.slice();
  const view = viewOf(moved);
  const count = view.getUint16(6);
  view.setUint16(6, count + items.length);
  // Each has its number, 2 bytes of no use here, and how many parts it has.
  for (let index = 0, at = 8; index < count; index++) {
    const parts = view.getUint16(at + 4);
    at += 6;
    for (let part = 0; part < parts; part++, at += 8) {
      view.setUint32(at, view.getUint32(at) + shift);
    }
  }
  const added = items.map(({ id, content }) => {
    const start = offset;
    offset += content.length;
    return concat([uint(id, 2), uint(0, 2), uint(1, 2), uint(start, 4), uint(content.length, 4)]);
  });
  return concat([moved, ...added]);
}
