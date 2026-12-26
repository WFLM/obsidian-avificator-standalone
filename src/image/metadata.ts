// Takes the EXIF and XMP out of image files, to add them to the AVIF.
import { Unzlib } from "fflate";
import { childBoxes, findTopBox, itemContent, itemList, itemReferences, primaryItem } from "./boxes";
import { concat, startsWith, textAt, uintAt, viewOf } from "./bytes";
import { jpegContents, pngChunks, webpChunks } from "./chunks";
import { EXIF_PREFIX, adjustExif, startsWithTiffHeader, tiffMetadata } from "./exif";
import type { ConvertibleFormat } from "./formats";

export interface ImageMetadata {
  // Starts with the TIFF header.
  exif: Uint8Array | null;
  xmp: Uint8Array | null;
}

export interface OriginalMetadata extends ImageMetadata {
  // How the plugin is to turn the pixels, as an EXIF orientation from 2 to 8, or
  // 1 if they are upright or whatever reads them turns them. The metadata
  // itself already says that they are upright.
  // An orientation in XMP alone doesn't count: programs that turn the pixels
  // often forget to change it.
  turn: number;
}

interface Found extends Partial<ImageMetadata> {
  // Whether browsers turn the image as this EXIF says.
  isIgnored?: boolean;
}

// One piece of the file.
interface Block {
  read: () => Found | Promise<Found>;
  // Whether reading it takes long.
  isSlow?: boolean;
}

const JPEG_XMP = "http://ns.adobe.com/xap/1.0/\0";
const JPEG_XMP_EXTENSION = "http://ns.adobe.com/xmp/extension/\0";
const APP1 = 0xe1;

const PNG_METADATA = ["eXIf", "tEXt", "zTXt", "iTXt"];
// ImageMagick, GraphicsMagick, and Exiv2 write whole blocks as text. A zero byte
// ends the name.
const PNG_TEXT_NAME = /^(?:Raw profile type (exif|xmp|app1)|XML:com\.adobe\.xmp)\0/i;
const WEBP_METADATA = ["EXIF", "XMP "];

// More than any program writes. A small file may unpack to much more than the
// memory can hold.
const MAX_UNPACKED_BYTES = 16_000_000;
// Real files have one of each kind; thousands would take minutes.
const MAX_SLOW_BLOCKS = 10;

// Of several blocks of a kind, takes the first one that can be read.
export async function readMetadata(
  data: Uint8Array,
  format: ConvertibleFormat
): Promise<OriginalMetadata> {
  let exif: Uint8Array | null = null;
  let xmp: Uint8Array | null = null;
  let turn: number | null = null;
  let slowCount = 0;
  for (const { read, isSlow } of blocksOf(data, format)) {
    if (isSlow && ++slowCount > MAX_SLOW_BLOCKS) continue;
    try {
      const found = await read();
      if (found.xmp?.length) xmp ??= uprightXmp(found.xmp);
      if (!found.exif?.length) continue;
      const adjusted = adjustExif(found.exif);
      exif ??= adjusted.exif;
      if (!found.isIgnored) turn ??= adjusted.orientation;
    } catch (error: unknown) {
      // No reason not to convert the image.
      console.warn("Could not read some of the image's metadata", { error });
    }
  }
  // All systems turn a JPEG as its EXIF says, but they differ with these two. In
  // the other formats the orientation is a part of the image.
  const mayStayTurned = format === "PNG" || format === "WEBP";
  return { exif, xmp, turn: mayStayTurned ? turn ?? 1 : 1 };
}

// The same image without metadata, so that no system turns it.
export function withoutTurn(data: Uint8Array, format: ConvertibleFormat): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const [start, end] of metadataRanges(data, format)) {
    parts.push(data.subarray(offset, start));
    offset = end;
  }
  const rest = concat([...parts, data.subarray(offset)]);
  if (format === "WEBP") {
    const view = viewOf(rest);
    view.setUint32(4, view.getUint32(4, true) - (data.length - rest.length), true);
    // The flags for EXIF and XMP, in the header that allows for them.
    if (textAt(rest, 12, 4) === "VP8X" && rest.length > 20) {
      view.setUint8(20, view.getUint8(20) & ~0x0c);
    }
  }
  return rest;
}

// Where the pieces that may hold metadata are, along with their lengths, types,
// and checksums.
function metadataRanges(data: Uint8Array, format: ConvertibleFormat): [number, number][] {
  switch (format) {
    case "PNG":
      return [...pngChunks(data)]
        .filter(({ type }) => PNG_METADATA.includes(type))
        .map(({ start, end }) => [start - 8, end + 4]);
    case "WEBP":
      return [...webpChunks(data)]
        .filter(({ type }) => WEBP_METADATA.includes(type))
        .map(({ start, end }) => [start - 8, end + ((end - start) % 2)]);
    default:
      return [];
  }
}

function blocksOf(data: Uint8Array, format: ConvertibleFormat): Iterable<Block> {
  switch (format) {
    case "JPEG":
      return jpegBlocks(data);
    case "PNG":
      return pngBlocks(data);
    case "WEBP":
      return webpBlocks(data);
    case "HEIC":
      return [{ read: () => heicMetadata(data) }];
    case "TIFF":
      return [{ read: () => tiffMetadata(data) }];
    case "JXL":
      return jxlBlocks(data);
    default:
      return [];
  }
}

// The content of a JPEG segment for applications.
function fromSegment(content: Uint8Array): Partial<ImageMetadata> {
  if (startsWith(content, EXIF_PREFIX)) return { exif: content };
  if (startsWith(content, JPEG_XMP)) return { xmp: content.subarray(JPEG_XMP.length) };
  return {};
}

function* jpegBlocks(data: Uint8Array): Generator<Block> {
  const contents = jpegContents(data, APP1);
  for (const content of contents) {
    yield {
      // The long part, if there is one, is joined again for each.
      isSlow: startsWith(content, JPEG_XMP),
      read: () => {
        const found = fromSegment(content);
        return found.xmp ? { xmp: withExtension(found.xmp, contents) } : found;
      },
    };
  }
}

// A segment holds up to 64 KB. The rest of longer XMP is a document of its own,
// in parts in other segments, and the main one names it.
function withExtension(xmp: Uint8Array, segments: Uint8Array[]): Uint8Array {
  const NOTE =
    /\bxmpNote:HasExtendedXMP\s*=\s*["'](\w{32})["']|<xmpNote:HasExtendedXMP>\s*(\w{32})\s*<\/xmpNote:HasExtendedXMP>/;
  const END = "</rdf:RDF>";
  const text = new TextDecoder().decode(xmp);
  const note = NOTE.exec(text);
  if (!note) return xmp;

  let main = text.replace(note[0], "");
  const extension = readExtension(note[1] ?? note[2] ?? "", segments);
  const opening = extension?.indexOf("<rdf:RDF") ?? -1;
  const start = extension?.indexOf(">", opening) ?? -1;
  const content = extension?.slice(start + 1, Math.max(0, extension.lastIndexOf(END)));
  const end = main.lastIndexOf(END);
  if (content && opening >= 0 && start >= 0 && end >= 0) {
    main = main.slice(0, end) + content + main.slice(end);
  } else {
    console.warn("Could not read the long part of the image's XMP");
  }
  return new TextEncoder().encode(main);
}

// null if a part is missing.
function readExtension(name: string, segments: Uint8Array[]): string | null {
  const prefix = JPEG_XMP_EXTENSION + name;
  // After the name: the length of the whole, and where this part belongs.
  const parts = segments
    .filter((segment) => startsWith(segment, prefix))
    .map((segment) => ({
      total: uintAt(segment, prefix.length, 4),
      offset: uintAt(segment, prefix.length + 4, 4),
      content: segment.subarray(prefix.length + 8),
    }))
    .sort((a, b) => a.offset - b.offset);
  let length = 0;
  for (const { offset, content } of parts) {
    if (offset !== length) return null;
    length += content.length;
  }
  if (length !== parts[0]?.total) return null;
  return new TextDecoder().decode(concat(parts.map(({ content }) => content)));
}

function* pngBlocks(data: Uint8Array): Generator<Block> {
  for (const { type, start, end } of pngChunks(data)) {
    if (!PNG_METADATA.includes(type)) continue;
    const content = data.subarray(start, end);
    if (type === "eXIf") {
      yield { read: () => ({ exif: content }) };
      continue;
    }
    const name = PNG_TEXT_NAME.exec(textAt(content, 0, 80));
    if (!name) continue;
    yield {
      isSlow: type !== "tEXt",
      read: () => ({ ...fromPngText(type, content, name), isIgnored: true }),
    };
  }
}

function fromPngText(
  type: string,
  content: Uint8Array,
  [name, profile]: RegExpExecArray
): Partial<ImageMetadata> {
  // The text follows its name.
  let start = name.length;
  let isCompressed = type === "zTXt";
  if (type === "iTXt") {
    isCompressed = content[start] === 1;
    // The compression method, the language, and the name in that language.
    start = content.indexOf(0, content.indexOf(0, start + 2) + 1) + 1;
  } else if (isCompressed) {
    start++;
  }
  const text = isCompressed ? unpackZlib(content.subarray(start)) : content.subarray(start);
  if (!profile) return { xmp: text };

  // A title and the size, each on its own line, and hexadecimal digits.
  const [, digits = ""] =
    /^\s*\S[^\n]*\n\s*\d+\s([\da-f\s]*)/i.exec(new TextDecoder().decode(text)) ?? [];
  const bytes = Uint8Array.from(digits.match(/[\da-f]{2}/gi) ?? [], (byte) => parseInt(byte, 16));
  const found = fromSegment(bytes);
  if (found.exif || found.xmp) return found;
  const kind = profile.toLowerCase();
  return kind === "exif" ? { exif: bytes } : kind === "xmp" ? { xmp: bytes } : {};
}

function* webpBlocks(data: Uint8Array): Generator<Block> {
  for (const { type, start, end } of webpChunks(data)) {
    const content = data.subarray(start, end);
    if (type === "EXIF") yield { read: () => ({ exif: content }) };
    if (type === "XMP ") yield { read: () => ({ xmp: content }) };
  }
}

function heicMetadata(data: Uint8Array): Partial<ImageMetadata> {
  const meta = findTopBox(data, "meta");
  const primary = meta && primaryItem(data, meta);
  if (!meta || primary === null) return {};
  // iPhone photos have XMP of their depth and gain maps too.
  const ofOthers = new Set(
    itemReferences(data, meta)
      .filter(({ type, to }) => type === "cdsc" && !to.includes(primary))
      .map(({ from }) => from)
  );
  const items = itemList(data, meta).filter(({ id }) => !ofOthers.has(id));
  const exif = items.find(({ type }) => type === "Exif");
  const xmp = items.find(({ type, description }) => {
    const [, contentType, compression] = description.split("\0");
    // Compressed XMP is an experiment of libheif.
    return type === "mime" && contentType === "application/rdf+xml" && !compression;
  });
  return {
    exif: exif ? afterOffset(itemContent(data, meta, exif.id)) : null,
    xmp: xmp ? itemContent(data, meta, xmp.id) : null,
  };
}

// HEIC and JPEG XL put before the EXIF how many bytes to skip; some programs
// forget to.
function afterOffset(content: Uint8Array | null): Uint8Array | null {
  if (!content || startsWithTiffHeader(content)) return content;
  return content.subarray(4 + uintAt(content, 0, 4));
}

function* jxlBlocks(data: Uint8Array): Generator<Block> {
  // A bare codestream has no boxes.
  if (data[0] === 0xff) return;
  for (const box of childBoxes(data, 0, data.length)) {
    const isPacked = box.type === "brob";
    const type = isPacked ? textAt(data, box.start, 4) : box.type;
    if (type !== "Exif" && type !== "xml ") continue;
    const content = data.subarray(box.start, box.end);
    yield {
      isSlow: isPacked,
      read: async () => {
        const unpacked = isPacked ? await unpackBrotli(content.subarray(4)) : content;
        return type === "Exif" ? { exif: afterOffset(unpacked) } : { xmp: unpacked };
      },
    };
  }
}

export function unpackZlib(data: Uint8Array): Uint8Array {
  const PIECE = 16_384;
  const parts: Uint8Array[] = [];
  let length = 0;
  const stream = new Unzlib((part) => {
    length += part.length;
    if (length > MAX_UNPACKED_BYTES) throw new Error("The metadata is too large");
    parts.push(part);
  });
  // Unpacked piece by piece, to stop in time.
  for (let offset = 0; offset < data.length; offset += PIECE) {
    stream.push(data.subarray(offset, offset + PIECE), offset + PIECE >= data.length);
  }
  return concat(parts);
}

async function unpackBrotli(data: Uint8Array): Promise<Uint8Array> {
  // Loaded only now, since it prepares a dictionary at once. The package's own
  // function has no limit for the size: it takes one, but goes past it.
  const { BrotliDecompress } = await import("../../node_modules/brotli/dec/decode.js");
  const { BrotliInput, BrotliOutput } = await import("../../node_modules/brotli/dec/streams.js");
  const output = new BrotliOutput(new Uint8Array(MAX_UNPACKED_BYTES));
  // It would replace the buffer with a larger one; now it fails instead.
  Object.defineProperty(output, "buffer", { writable: false });
  BrotliDecompress(new BrotliInput(data), output);
  return output.buffer.slice(0, output.pos);
}

// A copy that says the pixels are upright.
function uprightXmp(data: Uint8Array): Uint8Array {
  const xmp = data.slice();
  // One character per byte, so positions are the same.
  const text = new TextDecoder("latin1").decode(xmp);
  for (const { index, 0: match } of text.matchAll(
    /\btiff:Orientation(?:\s*=\s*["']|>)\s*[2-8](?=\s*["'<])/g
  )) {
    xmp[index + match.length - 1] = "1".charCodeAt(0);
  }
  return xmp;
}
