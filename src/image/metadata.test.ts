import { strict as assert } from "node:assert";
import { test } from "node:test";
import { brotliCompressSync, constants, deflateSync } from "node:zlib";
import UTIF from "utif2";
import { box, bytes, fixture, int32, jpeg, png, pngChunk, segment, zeros } from "../test-files";
import { textAt } from "./bytes";
import type { ConvertibleFormat } from "./formats";
import { markAsNotSrgb } from "./exif";
import { readMetadata, withoutTurn } from "./metadata";

// An EXIF block with only the orientation, in either byte order.
const exifBlock = (orientation: number, little = false) =>
  little
    ? bytes("II*\0", [8, 0, 0, 0], [1, 0], [0x12, 1, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0], zeros(4))
    : bytes("MM\0*", [0, 0, 0, 8], [0, 1], [1, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0], zeros(4));
const XMP = "<x:xmpmeta xmlns:x='adobe:ns:meta/'/>";
const XMP_NAMESPACE = "http://ns.adobe.com/xap/1.0/\0";

const text = (data: Uint8Array | null) => data && new TextDecoder().decode(data);

for (const [name, format] of [
  ["metadata.jpg", "JPEG"],
  ["metadata.png", "PNG"],
  ["metadata.webp", "WEBP"],
  ["metadata.heic", "HEIC"],
  ["metadata.tif", "TIFF"],
  ["metadata.jxl", "JXL"],
] as [string, ConvertibleFormat][]) {
  void test(`reads the EXIF and XMP of ${name}`, async () => {
    const { exif, xmp, turn } = await readMetadata(fixture(name), format);
    assert.ok(exif && xmp);
    // Systems and decoders turn the others themselves.
    assert.equal(turn, format === "PNG" || format === "WEBP" ? 6 : 1);
    const [main] = UTIF.decode(exif.slice().buffer) as unknown as Record<string, unknown>[];
    const exifPart = main?.exifIFD as Record<string, unknown>;
    const gpsPart = main?.gpsiIFD as Record<string, unknown>;
    assert.deepEqual(main?.t271, ["ACME"]);
    assert.deepEqual(exifPart.t36867, ["2026:12:24 10:20:30"]);
    assert.deepEqual(gpsPart.t1, ["N"]);
    // 53° 53′ 60″, each as a fraction.
    assert.deepEqual(gpsPart.t2, [[53, 1], [53, 1], [60, 1]]);
    // The pixels are turned upright, so nothing may turn them again.
    assert.deepEqual(main?.t274 ?? [1], [1]);
    assert.match(text(xmp) ?? "", /Ёлка/);
    assert.match(text(xmp) ?? "", /<tiff:Orientation>1<\/tiff:Orientation>/);
  });
}

void test("finds nothing where there is none", async () => {
  for (const [name, format] of [
    ["rgb-jpeg.tif", "TIFF"],
    ["gradient.heic", "HEIC"],
    ["gradient.jxl", "JXL"],
  ] as [string, ConvertibleFormat][]) {
    assert.equal((await readMetadata(fixture(name), format)).xmp, null, name);
  }
  const none = { exif: null, xmp: null, turn: 1 };
  assert.deepEqual(await readMetadata(fixture("gradient.heic"), "HEIC"), none);
  assert.deepEqual(await readMetadata(fixture("gradient.jxl"), "JXL"), none);
  assert.deepEqual(await readMetadata(jpeg(), "JPEG"), none);
  assert.deepEqual(await readMetadata(png(), "PNG"), none);
  assert.deepEqual(await readMetadata(bytes("GIF89a", zeros(20)), "GIF"), none);
});

void test("changes only the orientation, and not in the file itself", async () => {
  for (const little of [false, true]) {
    const file = jpeg(segment(0xe1, "Exif\0\0", exifBlock(6, little)));
    const before = file.slice();
    assert.deepEqual((await readMetadata(file, "JPEG")).exif, exifBlock(1, little));
    assert.deepEqual(file, before);
  }
});

void test("ignores an orientation that doesn't exist", async () => {
  for (const orientation of [0, 9]) {
    const file = png(pngChunk("eXIf", [...exifBlock(orientation)]));
    assert.equal((await readMetadata(file, "PNG")).turn, 1);
  }
});

// Programs that turn the pixels often forget to change the XMP, so an image with
// this only there may be upright already.
void test("doesn't turn an image by its XMP, but resets the orientation there", async () => {
  const xmp = bytes("<a tiff:Orientation='8'/>");
  const packet = pngChunk("iTXt", [...bytes("XML:com.adobe.xmp\0\0\0\0\0", xmp)]);
  const silent = pngChunk("eXIf", [...bytes("MM\0*", [0, 0, 0, 8], zeros(6))]);
  const upright = "<a tiff:Orientation='1'/>";
  for (const [file, format, turn] of [
    [png(packet), "PNG", 1],
    [png(silent, packet), "PNG", 1],
    [png(pngChunk("eXIf", [...exifBlock(3)]), packet), "PNG", 3],
    [jpeg(segment(0xe1, XMP_NAMESPACE, xmp)), "JPEG", 1],
  ] as [Uint8Array, ConvertibleFormat, number][]) {
    const metadata = await readMetadata(file, format);
    assert.equal(metadata.turn, turn);
    assert.equal(text(metadata.xmp), upright);
  }
});

void test("leaves nothing in a file that says how to turn it", async () => {
  const image = [pngChunk("IDAT", [1, 2]), pngChunk("tRNS", [3])];
  const texts = ["tEXt", "zTXt", "iTXt", "eXIf"].map((type) => pngChunk(type, [4, 5, 6]));
  assert.deepEqual(withoutTurn(png(...texts, ...image, ...texts), "PNG"), png(...image));
});

void test("removes the metadata of a WEBP and says so in its header", () => {
  const chunk = (type: string, content: Uint8Array) => {
    const size = int32(content.length).reverse();
    return bytes(type, size, content, zeros(content.length % 2));
  };
  const webp = (...chunks: Uint8Array[]) => {
    const content = bytes("WEBP", ...chunks);
    return bytes("RIFF", int32(content.length).reverse(), content);
  };
  const header = (flags: number) => chunk("VP8X", bytes([flags], zeros(9)));
  const image = chunk("VP8 ", bytes([1, 2, 3]));
  // The flags say there is transparency, XMP, and EXIF.
  const file = webp(header(0x1c), image, chunk("EXIF", exifBlock(6)), chunk("XMP ", bytes(XMP)));
  assert.deepEqual(
    withoutTurn(file, "WEBP"),
    webp(header(0x10), image)
  );
  // Cut off within the header; reading the pixels reports that.
  const metadataFirst = webp(chunk("EXIF", exifBlock(6)), header(0x1c));
  assert.equal(withoutTurn(metadataFirst.slice(0, -10), "WEBP").length, 20);
});

void test("resets the orientation in every form of XMP", async () => {
  for (const [before, after] of [
    ['<a tiff:Orientation="6"/>', '<a tiff:Orientation="1"/>'],
    ["<a tiff:Orientation = '8' b='6'/>", "<a tiff:Orientation = '1' b='6'/>"],
    ["<tiff:Orientation>3</tiff:Orientation>", "<tiff:Orientation>1</tiff:Orientation>"],
    ["<tiff:Orientation>\n 3\n</tiff:Orientation>", "<tiff:Orientation>\n 1\n</tiff:Orientation>"],
    ["Ж€ <a tiff:Orientation='6'/> Ж", "Ж€ <a tiff:Orientation='1'/> Ж"],
    ["<a tiff:Orientation='60'/>", "<a tiff:Orientation='60'/>"],
    ["<a xtiff:OrientationNote='6'/>", "<a xtiff:OrientationNote='6'/>"],
  ] as const) {
    const packet = new TextEncoder().encode(before);
    const { xmp } = await readMetadata(jpeg(segment(0xe1, XMP_NAMESPACE, packet)), "JPEG");
    assert.equal(text(xmp), after);
  }
});

void test("reads an orientation stored as a longer number", async () => {
  const block = (orientation: number) =>
    bytes("MM\0*", [0, 0, 0, 8], [0, 1], [1, 0x12, 0, 4, 0, 0, 0, 1, 0, 0, 0, orientation], zeros(4));
  const { exif, turn } = await readMetadata(png(pngChunk("eXIf", [...block(6)])), "PNG");
  assert.equal(turn, 6);
  assert.deepEqual(exif, block(1));
});

const adobeRgbExif = () =>
  littleTiff(
    [[34665, 4, 1, 26]],
    // The directory with the colour space, a pointer to the one that says "R03",
    // for Adobe RGB, and the sharpness.
    bytes(
      [3, 0],
      [0x01, 0xa0, 3, 0, 1, 0, 0, 0, 0xff, 0xff, 0, 0],
      [0x05, 0xa0, 4, 0, 1, 0, 0, 0, 68, 0, 0, 0],
      [0x0a, 0xa4, 3, 0, 1, 0, 0, 0, 2, 0, 0, 0],
      zeros(4),
      [1, 0],
      [1, 0, 2, 0, 4, 0, 0, 0],
      "R03\0",
      zeros(4)
    )
  );

// The colours are converted to sRGB. Some viewers go by this if there is no
// colour profile.
void test("says in the EXIF that the colours are sRGB", async () => {
  const file = adobeRgbExif();
  const { exif } = await readMetadata(jpeg(segment(0xe1, "Exif\0\0", file)), "JPEG");
  const [main] = UTIF.decode((exif ?? file).slice().buffer) as unknown as {
    exifIFD: Record<string, unknown>;
  }[];
  assert.deepEqual(main?.exifIFD.t40961, [1]);
  assert.equal(Buffer.from(exif ?? []).toString("latin1").includes("R98\0"), true);
});

// "R98" is for sRGB, and there is none for Display P3.
void test("names no other colour space in the EXIF of an image in Display P3", async () => {
  const { exif } = await readMetadata(jpeg(segment(0xe1, "Exif\0\0", adobeRgbExif())), "JPEG");
  assert.ok(exif);
  const { length } = exif;
  markAsNotSrgb(exif);
  const [main] = UTIF.decode(exif.slice().buffer) as unknown as { exifIFD: Record<string, unknown> }[];
  const tags = Object.entries(main?.exifIFD ?? {}).filter(([key]) => /^t\d+$/.test(key));
  assert.deepEqual(tags, [["t40961", [65535]], ["t41994", [2]]]);
  assert.equal(exif.length, length);
  // After the entries that are left: no next directory.
  assert.deepEqual([...exif.subarray(52, 56)], [0, 0, 0, 0]);
});

// The app would hang meanwhile.
void test("reads EXIF directories that refer to each other only once", async () => {
  const count = 16_000;
  for (const tag of [34665, 40965]) {
    // All of them refer to the directory that they are in.
    const entries = Array.from({ length: count }, () => [tag, 4, 1, 8] as [number, number, number, number]);
    const exif = littleTiff([[34665, 4, 1, 8], ...entries], bytes(""));
    const start = performance.now();
    const found = await readMetadata(png(pngChunk("eXIf", [...exif])), "PNG");
    assert.ok(found.exif);
    markAsNotSrgb(found.exif);
    await readMetadata(exif, "TIFF");
    assert.ok(performance.now() - start < 1000, `${tag}`);
  }
});

void test("takes the first usable of several EXIF blocks", async (context) => {
  context.mock.method(console, "warn", () => {});
  const file = jpeg(
    segment(0xe1, "Exif\0\0"),
    segment(0xe1, "Exif\0\0", exifBlock(6)),
    segment(0xe1, "Exif\0\0", exifBlock(3, true)),
    segment(0xe1, XMP_NAMESPACE)
  );
  const { exif, xmp } = await readMetadata(file, "JPEG");
  assert.deepEqual(exif, exifBlock(1));
  assert.equal(xmp, null);
});

void test("damaged metadata doesn't take the rest with it", async (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const exif = pngChunk("eXIf", [...exifBlock(6)]);
  const packed = [...deflateSync(XMP)];
  for (const broken of [
    pngChunk("iTXt", [...bytes("XML:com.adobe.xmp\0", [1, 0, 0, 0], packed.slice(0, 12))]),
    pngChunk("zTXt", [...bytes("Raw profile type xmp\0\0 not packed")]),
  ]) {
    const metadata = await readMetadata(png(broken, exif), "PNG");
    assert.deepEqual(metadata, { exif: exifBlock(1), xmp: null, turn: 6 });
  }
  const jxl = bytes(
    box("JXL ", "\r\n\x87\n"),
    box("brob", "xml ", [1, 2, 3, 4, 5]),
    box("Exif", zeros(4), exifBlock(6))
  );
  assert.deepEqual((await readMetadata(jxl, "JXL")).exif, exifBlock(1));
  assert.equal(warn.mock.callCount(), 3);
});

// Some Kodak cameras write another byte in place of the second zero.
void test("reads EXIF after a prefix that isn't quite right", async () => {
  const file = jpeg(segment(0xe1, "Exif\0\x01", exifBlock(6)));
  assert.deepEqual((await readMetadata(file, "JPEG")).exif, exifBlock(1));
});

void test("leaves out EXIF that can't be read", async (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  for (const broken of [
    bytes(""),
    bytes("MM\0*"),
    bytes("no EXIF at all"),
    // Its directory is past the end.
    bytes("MM\0*", [0, 0, 1, 0]),
  ]) {
    const file = jpeg(segment(0xe1, "Exif\0\0", broken), segment(0xe1, XMP_NAMESPACE, XMP));
    const { exif, xmp } = await readMetadata(file, "JPEG");
    assert.equal(exif, null);
    assert.equal(text(xmp), XMP);
  }
  assert.equal(warn.mock.callCount(), 4);
});

void test("looks for JPEG metadata only before the pixel data", async () => {
  const hidden = segment(0xe1, XMP_NAMESPACE, XMP);
  const file = bytes([0xff, 0xd8, 0xff, 0xda, 0, 2], hidden, [0xff, 0xd9]);
  assert.equal((await readMetadata(file, "JPEG")).xmp, null);
  // Fill bytes may come before a marker.
  const filled = bytes([0xff, 0xd8], segment(0xe0, "JFIF\0"), [0xff], hidden, [0xff, 0xd9]);
  assert.equal(text((await readMetadata(filled, "JPEG")).xmp), XMP);
  // Other programs skip bytes that don't belong there.
  const littered = bytes([0xff, 0xd8], segment(0xe0, "JFIF\0"), [0, 0], hidden, [0xff, 0xd9]);
  assert.equal(text((await readMetadata(littered, "JPEG")).xmp), XMP);
});

// XMP that doesn't fit into one segment goes on in others, in any order.
void test("puts together long XMP of a JPEG", async (context) => {
  const GUID = "0123456789ABCDEF0123456789ABCDEF";
  const rdf = (content: string) =>
    `<x:xmpmeta xmlns:x='adobe:ns:meta/'><rdf:RDF xmlns:rdf='r'>${content}</rdf:RDF></x:xmpmeta>`;
  const long = "<rdf:Description xmlns:dc='d'><dc:description>Ёлка</dc:description></rdf:Description>";
  const extended = new TextEncoder().encode(rdf(long));
  const part = (start: number, end: number, guid = GUID, size = extended.length) =>
    segment(
      0xe1, "http://ns.adobe.com/xmp/extension/\0", guid, int32(size), int32(start),
      extended.slice(start, end)
    );
  for (const [note, rest] of [
    [`<rdf:Description xmlns:xmpNote='n' xmpNote:HasExtendedXMP="${GUID}" a='1'/>`,
      "<rdf:Description xmlns:xmpNote='n'  a='1'/>"],
    [`<b><xmpNote:HasExtendedXMP>${GUID}</xmpNote:HasExtendedXMP></b>`, "<b></b>"],
  ] as const) {
    const main = segment(0xe1, XMP_NAMESPACE, rdf(note));
    const read = async (...parts: Uint8Array[]) =>
      text((await readMetadata(jpeg(...parts), "JPEG")).xmp);
    const whole = rdf(rest + long);
    assert.equal(await read(main, part(50, extended.length), part(0, 50)), whole);
    // Another file's rest is left alone.
    assert.equal(await read(part(0, 50), main, part(0, 9, "F".repeat(32)), part(50, 999)), whole);

    const warn = context.mock.method(console, "warn", () => {});
    assert.equal(await read(main, part(0, 50)), rdf(rest));
    assert.equal(await read(main, part(0, extended.length, GUID, 0x7fffffff)), rdf(rest));
    // The lengths add up, but the parts aren't next to each other.
    assert.equal(await read(main, part(0, 50), part(60, extended.length), part(5, 15)), rdf(rest));
    assert.equal(warn.mock.callCount(), 3);
    // Whole, but not as it should be.
    for (const odd of [
      "<x>text</x>", "<x>text</rdf:RDF>", "<rdf:RDF><b/>", "<rdf:RDF/><b>", "</rdf:RDF><rdf:RDF>",
      "text</rdf:RDF><rdf:RDF",
    ]) {
      const file = segment(
        0xe1, "http://ns.adobe.com/xmp/extension/\0", GUID, int32(odd.length), int32(0), odd
      );
      assert.equal(await read(main, file), rdf(rest), odd);
    }
    warn.mock.restore();
  }
});

void test("reads compressed XMP of a PNG", async () => {
  const packed = deflateSync(XMP);
  const chunk = pngChunk("iTXt", [...bytes("XML:com.adobe.xmp\0", [1, 0], "en\0", "\0", packed)]);
  assert.equal(text((await readMetadata(png(chunk), "PNG")).xmp), XMP);
});

void test("gives up on metadata that would fill the memory", async (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const packed = deflateSync(Buffer.alloc(40_000_000));
  const file = png(
    pngChunk("iTXt", [...bytes("XML:com.adobe.xmp\0", [1, 0, 0, 0], packed)]),
    pngChunk("eXIf", [...exifBlock(1)])
  );
  const { exif, xmp } = await readMetadata(file, "PNG");
  assert.deepEqual([exif, xmp], [exifBlock(1), null]);
  assert.equal(warn.mock.callCount(), 1);
});

// The app would hang meanwhile.
void test("gives up on a file with too much compressed metadata", async (context) => {
  const warn = context.mock.method(console, "warn", () => {});
  const many = (damaged: Uint8Array) => Array.from({ length: 1000 }, () => damaged);
  const text = (name: string) => pngChunk("iTXt", [...bytes(name, [0, 1, 0, 0, 0], "damaged")]);
  for (const [file, format] of [
    [bytes(box("JXL ", "\r\n\x87\n"), ...many(box("brob", "xml ", [1, 2, 3])), box("Exif", exifBlock(1))), "JXL"],
    [png(...many(text("XML:com.adobe.xmp")), pngChunk("eXIf", [...exifBlock(1)])), "PNG"],
  ] as const) {
    warn.mock.resetCalls();
    assert.deepEqual((await readMetadata(file, format)).exif, exifBlock(1));
    assert.ok(warn.mock.callCount() <= 10, format);
  }
  // Each of them would join the long part again.
  warn.mock.resetCalls();
  const note = segment(0xe1, XMP_NAMESPACE, `<a xmpNote:HasExtendedXMP="${"A".repeat(32)}"/>`);
  assert.ok((await readMetadata(jpeg(...many(note)), "JPEG")).xmp);
  assert.ok(warn.mock.callCount() <= 10);
  // Texts about other things aren't unpacked, so they don't count.
  const packed = pngChunk("iTXt", [...bytes("XML:com.adobe.xmp\0", [1, 0, 0, 0], deflateSync(XMP))]);
  const { xmp } = await readMetadata(png(...many(text("Comment")), packed), "PNG");
  assert.equal(new TextDecoder().decode(xmp ?? undefined), XMP);
});

// The app would hang meanwhile.
void test("reads odd text in no time", async (context) => {
  context.mock.method(console, "warn", () => {});
  const space = " ".repeat(60_000);
  const guid = "0".repeat(32);
  const start = performance.now();
  await readMetadata(
    png(pngChunk("zTXt", [...bytes("Raw profile type xmp\0\0", deflateSync(space.repeat(2)))])),
    "PNG"
  );
  const note = `<a xmpNote:HasExtendedXMP='${guid}'/>`;
  const extension = Array.from({ length: 5 }, (_, index) =>
    segment(
      0xe1, "http://ns.adobe.com/xmp/extension/\0", guid, int32(300_000), int32(index * 60_000),
      "<rdf:RDF".repeat(7500)
    )
  );
  await readMetadata(jpeg(segment(0xe1, XMP_NAMESPACE, note), ...extension), "JPEG");
  await readMetadata(jpeg(segment(0xe1, XMP_NAMESPACE, space, note)), "JPEG");
  assert.ok(performance.now() - start < 1000);
});

// ImageMagick and Exiv2 store metadata in PNG files this way.

void test("reads metadata written as text into a PNG", async () => {
  const profile = (title: string, content: Uint8Array) => {
    const lines = Buffer.from(content).toString("hex").replace(/.{72}/g, "$&\n");
    return `\n${title}\n${content.length.toString().padStart(8)}\n${lines}\n`;
  };
  const compressed = (name: string, content: Uint8Array, title = name) =>
    pngChunk("zTXt", [
      ...bytes(`Raw profile type ${name}\0\0`, deflateSync(profile(title, content))),
    ]);
  const plain = (name: string, content: Uint8Array, title = name) =>
    pngChunk("tEXt", [...bytes(`Raw profile type ${name}\0`, profile(title, content))]);

  const prefixed = bytes("Exif\0\0", exifBlock(8));
  for (const file of [
    png(compressed("exif", prefixed), compressed("xmp", bytes(XMP))),
    png(plain("APP1", prefixed), plain("APP1", bytes(XMP_NAMESPACE, XMP))),
    png(pngChunk("tEXt", [...bytes("Comment\0Hello")]), plain("exif", exifBlock(8)), plain("xmp", bytes(XMP))),
    // As GraphicsMagick and older versions of ImageMagick do.
    png(compressed("EXIF", prefixed), compressed("XMP", bytes(XMP_NAMESPACE, XMP))),
    png(compressed("app1", prefixed, "generic profile"), plain("xmp", bytes(XMP), "generic profile")),
  ]) {
    const { exif, xmp, turn } = await readMetadata(file, "PNG");
    assert.deepEqual(exif, exifBlock(1));
    assert.equal(text(xmp), XMP);
    // Browsers show such an image as it is stored.
    assert.equal(turn, 1);
  }
  const both = png(plain("exif", exifBlock(8)), pngChunk("eXIf", [...exifBlock(6)]));
  assert.equal((await readMetadata(both, "PNG")).turn, 6);
});

// A thumbnail isn't turned along with the image, and nothing would say how to.
// Some programs leave out the offset of the next directory.
void test("keeps a value that comes right after the EXIF directory", async () => {
  const maker = "Fujifilm X1\0";
  const exif = bytes("II*\0", [8, 0, 0, 0], [1, 0], [15, 1, 2, 0, 12, 0, 0, 0, 22, 0, 0, 0], maker);
  assert.deepEqual((await readMetadata(jpeg(segment(0xe1, "Exif\0\0", exif)), "JPEG")).exif, exif);
});

void test("leaves out the thumbnail of the EXIF", async () => {
  const block = (next: number) =>
    bytes("MM\0*", int32(8), [0, 1], [1, 0x12, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0], int32(next), [0, 0], zeros(4));
  const { exif } = await readMetadata(jpeg(segment(0xe1, "Exif\0\0", block(26))), "JPEG");
  assert.deepEqual(exif, block(0));
  // Some programs leave out that there is no next directory.
  const short = segment(0xe1, "Exif\0\0", exifBlock(6).subarray(0, -4));
  assert.deepEqual((await readMetadata(jpeg(short), "JPEG")).exif, exifBlock(1).subarray(0, -4));
});

void test("reads JPEG XL metadata, compressed or not", async (context) => {
  const start = bytes(box("JXL ", "\r\n\x87\n"), box("ftyp", "jxl ", zeros(4), "jxl "));
  const packed = (type: string, content: Uint8Array) =>
    box("brob", type, brotliCompressSync(content));
  const exif = bytes(zeros(4), exifBlock(5));
  for (const boxes of [
    [box("Exif", exif), box("xml ", XMP)],
    [packed("xml ", bytes(XMP)), packed("Exif", exif)],
  ]) {
    const metadata = await readMetadata(bytes(start, ...boxes), "JXL");
    assert.deepEqual(metadata.exif, exifBlock(1));
    assert.equal(text(metadata.xmp), XMP);
  }
  // A few hundred bytes that would fill the memory.
  const warn = context.mock.method(console, "warn", () => {});
  const quality = { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } };
  const blank = brotliCompressSync(new Uint8Array(200_000_000), quality);
  const bomb = bytes(start, box("brob", "xml ", blank), box("Exif", exif));
  assert.ok(bomb.length < 1000);
  const began = performance.now();
  assert.deepEqual(await readMetadata(bomb, "JXL"), { exif: exifBlock(1), xmp: null, turn: 1 });
  assert.equal(warn.mock.callCount(), 1);
  assert.ok(performance.now() - began < 1000);
  // Long enough to be compressed in several pieces.
  const long = Uint8Array.from({ length: 300_000 }, (_, index) => 32 + ((index * index) % 89));
  const pieces = await readMetadata(bytes(start, packed("xml ", long)), "JXL");
  assert.ok(Buffer.from(pieces.xmp ?? []).equals(long));
  // Without a container there is no place for metadata.
  assert.equal((await readMetadata(bytes([0xff, 0x0a], zeros(20)), "JXL")).exif, null);
});

// Builds a HEIC file from items: their type, content, and the items they
// describe. Item 1 is the main image. Method 1 is to store them in the idat box.
function heic(
  items: { type: string; content: Uint8Array; describes: number[]; mime?: string }[],
  method = 1
) {
  const short = (value: number) => int32(value).slice(2);
  const infe = (id: number, type: string, mime = "application/rdf+xml") =>
    box("infe", [2, 0, 0, 0], short(id), [0, 0], type, "\0", type === "mime" ? `${mime}\0` : "");
  const all: typeof items = [{ type: "hvc1", content: bytes(""), describes: [] }, ...items];
  let offset = 0;
  const locations = all.map(({ content }, index) => {
    const extents = [int32(offset), int32(content.length)].flat();
    offset += content.length;
    return [...short(index + 1), 0, method, 0, 0, 0, 1, ...extents];
  });
  return bytes(
    box("ftyp", "heic", zeros(4), "heic"),
    box(
      "meta",
      zeros(4),
      box("pitm", zeros(4), [0, 1]),
      box("iloc", [1, 0, 0, 0, 0x44, 0], short(all.length), locations.flat()),
      box("iinf", zeros(4), short(all.length), ...all.map(({ type, mime }, index) => infe(index + 1, type, mime))),
      box(
        "iref",
        zeros(4),
        ...all.flatMap(({ describes }, index) =>
          describes.length > 0
            ? [box("cdsc", short(index + 1), short(describes.length), describes.flatMap(short))]
            : []
        )
      ),
      box("idat", ...all.map(({ content }) => content))
    )
  );
}

// An iPhone photo has XMP of its gain and depth maps too.
void test("takes the metadata of the main image of a HEIC file", async () => {
  const other = { type: "mime", content: bytes("<of a map/>"), describes: [7] };
  const exif = {
    type: "Exif",
    content: bytes(int32(6), "Exif\0\0", exifBlock(6)),
    describes: [1],
  };
  const file = heic([other, { type: "mime", content: bytes(XMP), describes: [1] }, exif]);
  const metadata = await readMetadata(file, "HEIC");
  assert.equal(text(metadata.xmp), XMP);
  assert.deepEqual(metadata.exif, exifBlock(1));

  assert.equal((await readMetadata(heic([other]), "HEIC")).xmp, null);
  const note = { type: "mime", content: bytes("Hello"), describes: [1], mime: "text/plain" };
  assert.equal((await readMetadata(heic([note]), "HEIC")).xmp, null);
  const packed = { ...note, mime: "application/rdf+xml\0br" };
  assert.equal((await readMetadata(heic([packed]), "HEIC")).xmp, null);
  const unlinked = heic([{ type: "mime", content: bytes(XMP), describes: [] }]);
  assert.equal(text((await readMetadata(unlinked, "HEIC")).xmp), XMP);
});

// Many parts that are all the same data would fill the memory.
void test("leaves out a HEIC item larger than the file", async () => {
  const file = (parts: number) => {
    const extents = Array.from({ length: parts }, () => [int32(0), int32(100)]).flat(2);
    return bytes(
      box("ftyp", "heic", zeros(4), "heic"),
      box(
        "meta", zeros(4),
        box("pitm", zeros(4), [0, 1]),
        box("iloc", [1, 0, 0, 0, 0x44, 0, 0, 1, 0, 2, 0, 1, 0, 0, 0, parts], extents),
        box("iinf", zeros(4), [0, 1], box("infe", [2, 0, 0, 0, 0, 2, 0, 0], "mime\0application/rdf+xml\0")),
        box("idat", XMP.padEnd(100))
      )
    );
  };
  assert.equal(text((await readMetadata(file(1), "HEIC")).xmp), XMP.padEnd(100));
  assert.equal((await readMetadata(file(200), "HEIC")).xmp, null);
});

void test("skips as much before the EXIF of a HEIC file as it says", async () => {
  const content = bytes(int32(3), [1, 2, 3], exifBlock(6));
  const file = (method: number) => heic([{ type: "Exif", content, describes: [1] }], method);
  assert.deepEqual((await readMetadata(file(1), "HEIC")).exif, exifBlock(1));
  // Some programs forget to say it.
  const bare = heic([{ type: "Exif", content: exifBlock(6), describes: [1] }]);
  assert.deepEqual((await readMetadata(bare, "HEIC")).exif, exifBlock(1));
  // Method 2 takes data from other items; no known program uses it for EXIF.
  assert.equal((await readMetadata(file(2), "HEIC")).exif, null);
});

void test("takes only what describes the image from a TIFF", async () => {
  const { exif } = await readMetadata(fixture("metadata.tif"), "TIFF");
  const [main] = UTIF.decode((exif ?? zeros(0) as never).slice().buffer) as unknown as object[];
  const tags = Object.keys(main ?? {}).filter((key) => /^t\d+$/.test(key));
  // The size, compression, and strips are about the TIFF itself.
  for (const tag of ["t256", "t257", "t259", "t273", "t279", "t700"]) {
    assert.ok(!tags.includes(tag), tag);
  }
});

// libtiff marks the offset of a directory with a type of its own.
void test("reads the EXIF directory of a TIFF written by libtiff", async () => {
  const directory = bytes([1, 0], [0x03, 0x90, 2, 0, 3, 0, 0, 0], "ok\0\0", zeros(4));
  const file = littleTiff([[34665, 13, 1, 26]], directory);
  const { exif } = await readMetadata(file, "TIFF");
  assert.ok(exif);
  const [main] = UTIF.decode(exif.slice().buffer) as unknown as Record<string, unknown>[];
  assert.deepEqual((main?.exifIFD as Record<string, unknown>).t36867, ["ok"]);
  // EXIF itself has only the ordinary type.
  assert.deepEqual([...exif.subarray(10, 14)], [0x69, 0x87, 4, 0]);
});

// Directory: how many entries, then for each its tag, type, count, and value.
const littleTiff = (entries: [number, number, number, number][], after: Uint8Array) => {
  const file = new DataView(new ArrayBuffer(8 + 2 + entries.length * 12 + 4 + after.length));
  file.setUint32(0, 0x49492a00);
  file.setUint32(4, 8, true);
  file.setUint16(8, entries.length, true);
  entries.forEach(([tag, type, count, value], index) => {
    const at = 10 + index * 12;
    file.setUint16(at, tag, true);
    file.setUint16(at + 2, type, true);
    file.setUint32(at + 4, count, true);
    file.setUint32(at + 8, value, true);
  });
  const data = new Uint8Array(file.buffer);
  data.set(after, data.length - after.length);
  return data;
};

void test("puts the values of a TIFF at even offsets, as EXIF requires", async () => {
  const file = littleTiff([[271, 2, 5, 38], [272, 2, 7, 43]], bytes("ACME\0", "Camera\0"));
  const { exif } = await readMetadata(file, "TIFF");
  assert.ok(exif);
  assert.equal(textAt(exif, 38, 5), "ACME\0");
  assert.equal(textAt(exif, 44, 7), "Camera\0");
});

// EXIF 3.0 has a type for it, 129, but programs that don't know it drop the whole EXIF.
void test("marks the text of a TIFF in UTF-8 as ordinary text", async () => {
  const file = littleTiff([[271, 129, 6, 38], [272, 129, 3, 0x4241]], bytes("Caf\xc3\xa9\0"));
  const { exif } = await readMetadata(file, "TIFF");
  assert.ok(exif);
  const expected = littleTiff([[271, 2, 6, 38], [272, 2, 3, 0x4241]], bytes("Caf\xc3\xa9\0"));
  assert.deepEqual(exif, expected);
});

void test("survives damaged TIFF directories", async () => {
  // The EXIF directory is the main one again, and the maker's name is past the end.
  const loop = littleTiff([[271, 2, 100, 5000], [272, 2, 3, 0x4241], [34665, 4, 1, 8]], bytes(""));
  const { exif } = await readMetadata(loop, "TIFF");
  assert.ok(exif && exif.length < 200);
  const [main] = UTIF.decode(exif.slice().buffer) as unknown as Record<string, unknown>[];
  assert.deepEqual(main?.t272, ["AB"]);
  assert.equal(main?.t271, undefined);

  // Many entries that share one long value would fill the memory.
  const size = 100_000;
  const shared = Array.from({ length: 1000 }, (): [number, number, number, number] => [
    270, 2, size, 8 + 2 + 12_000 + 4,
  ]);
  const bomb = await readMetadata(littleTiff(shared, new Uint8Array(size)), "TIFF");
  assert.ok((bomb.exif?.length ?? 0) < 2 * size);
});
