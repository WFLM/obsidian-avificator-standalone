import type { BuiltinFormat, RgbaImage } from "../codecs/codec-types";
import { isComplete } from "./complete";
import { errorMessage } from "../error-message";
import type { ConvertibleFormat } from "./formats";
import { unsupportedKind } from "./unsupported";

// The image itself can't be read; the message says why.
export class UnreadableImageError extends Error {}

export interface PixelSources {
  // Rejects if the system can't read the image.
  native(data: Uint8Array<ArrayBuffer>, format: ConvertibleFormat): Promise<RgbaImage>;
  builtin(format: BuiltinFormat, data: Uint8Array<ArrayBuffer>): Promise<RgbaImage>;
}

// Every system reads the other formats.
function hasBuiltinDecoder(format: ConvertibleFormat): format is BuiltinFormat {
  return format === "HEIC" || format === "TIFF" || format === "JXL";
}

// The system decoder goes first: where it reads HEIC (iOS), it is faster
// and lighter on memory than the bundled one. If neither works, the error's
// cause is the system's.
export async function readPixels(
  data: Uint8Array<ArrayBuffer>,
  format: ConvertibleFormat,
  sources: PixelSources
): Promise<RgbaImage> {
  const isWhole = isComplete(data, format);
  if (isWhole === false) throw new UnreadableImageError("the file is cut off");
  const unsupported = unsupportedKind(data, format);
  if (unsupported !== null) throw new UnreadableImageError(unsupported);
  const canUseBuiltin = hasBuiltinDecoder(format);
  let cause: unknown;
  // Where the file doesn't tell, only the bundled decoder reports a cut one.
  if (isWhole !== null) {
    try {
      return await sources.native(data, format);
    } catch (error: unknown) {
      cause = error;
    }
  }

  if (!canUseBuiltin) throw new UnreadableImageError("the image can't be read", { cause });
  try {
    return await sources.builtin(format, data);
  } catch (error: unknown) {
    throw new UnreadableImageError(errorMessage(error), { cause });
  }
}
