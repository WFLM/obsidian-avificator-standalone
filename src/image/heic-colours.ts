import { colourBoxes, primaryColourBoxes, type ColourBox } from "./boxes";
import { textAt } from "./bytes";

// Numbers of the nclx colour box, from ITU-T H.273.
const DISPLAY_P3_PRIMARIES = 12;
// BT.2020, XYZ, and cinema P3; the others are close to sRGB.
const WIDE_PRIMARIES = [9, 10, 11];
// Linear, and PQ and HLG of HDR.
const OTHER_TRANSFERS = [8, 16, 18];

// What tells the colours of the main image: a profile or, if there is none,
// numbers. null means sRGB.
export function mainColourBox(data: Uint8Array): ColourBox | null {
  let boxes = primaryColourBoxes(data);
  if (boxes.length === 0) {
    // Then the tiles may have them. Gray profiles belong to gain maps.
    boxes = colourBoxes(data).filter(
      ({ kind, content }) => kind === "nclx" || textAt(content, 16, 4) === "RGB "
    );
  }
  return boxes.find(isProfile) ?? boxes.find(({ kind }) => kind === "nclx") ?? null;
}

export function isProfile({ kind }: ColourBox): boolean {
  return kind === "prof" || kind === "rICC";
}

export function isDisplayP3({ content }: ColourBox): boolean {
  return content[1] === DISPLAY_P3_PRIMARIES;
}

export function hasHdrOrWideColours(data: Uint8Array): boolean {
  const box = mainColourBox(data);
  if (!box || isProfile(box)) return false;
  const [, primaries = 0, , transfer = 0] = box.content;
  return WIDE_PRIMARIES.includes(primaries) || OTHER_TRANSFERS.includes(transfer);
}
