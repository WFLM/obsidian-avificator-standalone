import { colourBoxes, primaryColourBoxes, type ColourBox } from "./boxes";
import { textAt } from "./bytes";
import { DISPLAY_P3, readProfile, type RgbProfile } from "../codecs/icc";

// Numbers of the nclx colour box, from ITU-T H.273.
const DISPLAY_P3_PRIMARIES = 12;
// BT.2020, XYZ, and cinema P3; the others are close to sRGB.
const WIDE_PRIMARIES = [9, 10, 11];
// Linear, and PQ and HLG of HDR.
const OTHER_TRANSFERS = [8, 16, 18];

// What tells the colours of the main image: a profile or, if there is none,
// numbers. null means sRGB.
function mainColourBox(data: Uint8Array): ColourBox | null {
  let boxes = primaryColourBoxes(data);
  if (boxes.length === 0) {
    // Then the tiles may have them. Gray profiles belong to gain maps.
    boxes = colourBoxes(data).filter(
      ({ kind, content }) => kind === "nclx" || textAt(content, 16, 4) === "RGB "
    );
  }
  return boxes.find(isProfile) ?? boxes.find(({ kind }) => kind === "nclx") ?? null;
}

function isProfile({ kind }: ColourBox): boolean {
  return kind === "prof" || kind === "rICC";
}

// iPhone photos carry a Display P3 profile; other files may name the colour
// space by numbers. null means sRGB, or a space close to it.
export function heifProfile(data: Uint8Array): RgbProfile | null {
  const box = mainColourBox(data);
  if (!box) return null;
  if (isProfile(box)) return readProfile(box.content, true);
  return box.content[1] === DISPLAY_P3_PRIMARIES ? DISPLAY_P3 : null;
}

export function hasHdrOrWideColours(data: Uint8Array): boolean {
  const box = mainColourBox(data);
  if (!box || isProfile(box)) return false;
  const [, primaries = 0, , transfer = 0] = box.content;
  return WIDE_PRIMARIES.includes(primaries) || OTHER_TRANSFERS.includes(transfer);
}
