import * as UTIF from "utif2";
import type { RgbaImage } from "../codec-types";
import { colourSpaceFor, readProfile } from "../icc";
import { applyOrientation } from "../orientation";
import { readTiffDirectory } from "./tiff-directory";
import { toRgba } from "./tiff-pixels";

export async function decodeTiff(file: Uint8Array): Promise<RgbaImage> {
  const image = readTiffDirectory(file);
  const { icc, isGray, width, height } = image;
  const profile = icc && readProfile(icc, isGray);

  // UTIF puts strips and tiles together, undoes predictors, and unpacks JPEG.
  // Its names for tags are "t" and the number.
  const ifd = Object.fromEntries(
    Array.from(image.tags, ([tag, values]) => [`t${tag}`, values])
  ) as unknown as UTIF.IFD;
  UTIF.decodeImage(image.data.buffer, ifd);

  return applyOrientation(
    { data: toRgba(ifd.data, image, profile), width, height, colourSpace: colourSpaceFor(profile) },
    image.orientation
  );
}
