// Converts pixels to sRGB or Display P3 from the profiles cameras and photo
// editors use: Display P3, Adobe RGB, ProPhoto, and others made of a matrix and
// curves, and gray ones made of a curve. Profiles made of lookup tables
// (printers) are rejected.
import { textAt, viewOf } from "../image/bytes";
import type { ColourSpace } from "./codec-types";

// How much light a value stands for; both are from 0 to 1.
type Curve = (value: number) => number;

export interface RgbProfile {
  curves: [Curve, Curve, Curve];
  // The space to convert the pixels to, and the matrix from that light to its
  // own, row by row.
  colourSpace: ColourSpace;
  matrix: number[];
}

type Triple = [number, number, number];
type Matrix = [Triple, Triple, Triple];

// From XYZ under D50 light, which profiles use, to linear sRGB.
const XYZ_TO_SRGB: Matrix = [
  [3.1338561, -1.6168667, -0.4906146],
  [-0.9787684, 1.9161415, 0.033454],
  [0.0719453, -0.2289914, 1.4052427],
];
const D50: Triple = [0.9642, 1, 0.8249];

// Between the two when both are linear.
const SRGB_TO_P3: Matrix = [
  [0.8224621, 0.177538, 0],
  [0.0331941, 0.9668058, 0],
  [0.0170827, 0.0723974, 0.9105199],
];

function srgbLight(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function convert(matrix: Matrix, [x, y, z]: Triple): Triple {
  return matrix.map((row) => row[0] * x + row[1] * y + row[2] * z) as Triple;
}

// How far beyond sRGB the full red, green, and blue may be to do without Display
// P3. Those of ordinary screens are often a little off.
const TOLERANCE = 0.1;

// colorants: the XYZ of full red, green, and blue.
function rgbProfile(curves: RgbProfile["curves"], colorants: Matrix): RgbProfile {
  let columns = colorants.map((xyz) => convert(XYZ_TO_SRGB, xyz));
  const isWide = columns.flat().some((value) => value < -TOLERANCE || value > 1 + TOLERANCE);
  if (isWide) columns = columns.map((light) => convert(SRGB_TO_P3, light));
  return {
    curves,
    colourSpace: isWide ? "display-p3" : "srgb",
    matrix: ([0, 1, 2] as const).flatMap((row) => columns.map((column) => column[row])),
  };
}

export const DISPLAY_P3 = rgbProfile([srgbLight, srgbLight, srgbLight], [
  [0.51512, 0.2412, -0.00105],
  [0.29198, 0.69225, 0.04189],
  [0.1571, 0.06657, 0.78407],
]);

// null means that the pixels are in sRGB already.
export function colourSpaceFor(profile: RgbProfile | null): ColourSpace {
  return profile?.colourSpace ?? "srgb";
}

// Both spaces have the same curve.
const LIGHT_STEPS = 16384;
let lightTable: Uint8ClampedArray | null = null;

// Made only when needed, since the plugin loads this file at startup.
function lightToValues(): Uint8ClampedArray {
  return (lightTable ??= Uint8ClampedArray.from({ length: LIGHT_STEPS + 1 }, (_, index) => {
    const light = index / LIGHT_STEPS;
    return 255 * (light <= 0.0031308 ? 12.92 * light : 1.055 * light ** (1 / 2.4) - 0.055);
  }));
}

// Writes RGBA samples from 0 to top in 8 bits, from offset on in target.
export type ColourConverter = (
  source: Uint8ClampedArray | Uint16Array,
  target: Uint8ClampedArray,
  offset: number
) => void;

export function colourConverter(profile: RgbProfile, top: 255 | 65535): ColourConverter {
  const tables = new Map<Curve, Float32Array>();
  const [red, green, blue] = profile.curves.map((curve) => {
    const table =
      tables.get(curve) ?? Float32Array.from({ length: top + 1 }, (_, index) => curve(index / top));
    tables.set(curve, table);
    return table;
  }) as [Float32Array, Float32Array, Float32Array];
  const [rr = 0, rg = 0, rb = 0, gr = 0, gg = 0, gb = 0, br = 0, bg = 0, bb = 0] = profile.matrix;
  const values = lightToValues();
  const encode = (light: number) =>
    values[Math.round(Math.min(1, Math.max(0, light)) * LIGHT_STEPS)] ?? 0;
  const alphaScale = 255 / top;

  return (source, target, offset) => {
    for (let index = 0; index < source.length; index += 4) {
      const r = red[source[index] ?? 0] ?? 0;
      const g = green[source[index + 1] ?? 0] ?? 0;
      const b = blue[source[index + 2] ?? 0] ?? 0;
      target[offset + index] = encode(rr * r + rg * g + rb * b);
      target[offset + index + 1] = encode(gr * r + gg * g + gb * b);
      target[offset + index + 2] = encode(br * r + bg * g + bb * b);
      target[offset + index + 3] = (source[index + 3] ?? 0) * alphaScale;
    }
  };
}

// Changes the pixels in place.
export function convertColours(rgba: Uint8ClampedArray, profile: RgbProfile): void {
  if (!changesNothing(profile)) colourConverter(profile, 255)(rgba, rgba, 0);
}

// How many numbers each kind of "para" curve has.
const FORMULA_LENGTHS = [1, 3, 4, 5, 7];

function readCurve(data: Uint8Array, start: number): Curve {
  const view = viewOf(data);
  const type = textAt(data, start, 4);
  if (type === "curv") {
    const count = view.getUint32(start + 8);
    if (count === 0) return (value) => value;
    if (count === 1) {
      const gamma = view.getUint16(start + 12) / 256;
      return (value) => value ** gamma;
    }
    if (count > 65536) throw new RangeError("unknown curve");
    const points = Array.from({ length: count }, (_, index) => view.getUint16(start + 12 + 2 * index) / 65535);
    return (value) => {
      const position = value * (count - 1);
      const index = Math.floor(position);
      const point = points[index] ?? 0;
      return point + ((points[index + 1] ?? point) - point) * (position - index);
    };
  }
  if (type !== "para") throw new RangeError("unknown curve");

  const kind = view.getUint16(start + 8);
  const length = FORMULA_LENGTHS[kind];
  if (length === undefined) throw new RangeError("unknown curve");
  const [g = 1, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = Array.from(
    { length },
    (_, index) => view.getInt32(start + 12 + 4 * index) / 65536
  );
  const power = (value: number) => Math.max(0, a * value + b) ** g;
  if (kind === 0) return (value) => value ** g;
  if (kind === 1) return (value) => (value >= -b / a ? power(value) : 0);
  if (kind === 2) return (value) => (value >= -b / a ? power(value) : 0) + c;
  return (value) => (value >= d ? power(value) + e : c * value + f);
}

function lightOfLightness(lightness: number): number {
  const f = (lightness * 100 + 16) / 116;
  return f > 6 / 29 ? f ** 3 : 3 * (6 / 29) ** 2 * (f - 4 / 29);
}

// Throws a RangeError if the profile is damaged or not supported.
function parse(data: Uint8Array, isGray: boolean): RgbProfile {
  const view = viewOf(data);
  if (textAt(data, 36, 4) !== "acsp") throw new RangeError("not a profile");
  const space = textAt(data, 16, 4);
  const connection = textAt(data, 20, 4);

  const tags = new Map<string, number>();
  const count = Math.min(view.getUint32(128), 100);
  for (let index = 0; index < count; index++) {
    const entry = 132 + index * 12;
    tags.set(textAt(data, entry, 4), view.getUint32(entry + 4));
  }
  const at = (name: string) => {
    const start = tags.get(name);
    if (start === undefined) throw new RangeError(`no ${name}`);
    return start;
  };

  if (space === "GRAY" && isGray) {
    if (connection !== "XYZ " && connection !== "Lab ") throw new RangeError("unknown space");
    const curve = readCurve(data, at("kTRC"));
    const light: Curve =
      connection === "Lab " ? (value) => lightOfLightness(curve(value)) : curve;
    return {
      curves: [light, light, light],
      colourSpace: "srgb",
      matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    };
  }

  if (space !== "RGB " || connection !== "XYZ ") throw new RangeError("unknown space");
  const xyz = (name: string): Triple => {
    const start = at(name) + 8;
    return [0, 4, 8].map((offset) => view.getInt32(start + offset) / 65536) as Triple;
  };
  const colorants: Matrix = [xyz("rXYZ"), xyz("gXYZ"), xyz("bXYZ")];
  const isWhite = D50.every((value, axis) => {
    const sum = colorants.reduce((total, colorant) => total + (colorant[axis] ?? 0), 0);
    return Math.abs(sum - value) < 0.02;
  });
  if (!isWhite) throw new RangeError("unknown white");
  return rgbProfile(
    [readCurve(data, at("rTRC")), readCurve(data, at("gTRC")), readCurve(data, at("bTRC"))],
    colorants
  );
}

// Whether 8-bit pixels stay the same.
export function changesNothing(profile: RgbProfile): boolean {
  const levels = [0, 32, 64, 128, 192, 255];
  const colors = levels.flatMap((r) => levels.flatMap((g) => levels.map((b) => [r, g, b, 255])));
  const before = colors.flat();
  const after = new Uint8ClampedArray(before);
  colourConverter(profile, 255)(after, after, 0);
  return after.every((value, index) => Math.abs(value - (before[index] ?? 0)) <= 1);
}

// null if there is nothing to convert: the profile is sRGB. Rejects a profile
// that is damaged or not supported, since the colours would come out wrong.
// Images with only shades of gray may have a gray profile.
export function readProfile(data: Uint8Array, isGray: boolean): RgbProfile | null {
  try {
    const profile = parse(data, isGray);
    return profile.colourSpace === "srgb" && changesNothing(profile) ? null : profile;
  } catch (error: unknown) {
    // Also thrown when reading past the end.
    if (error instanceof RangeError) throw new Error("this colour profile is not supported");
    throw error;
  }
}
