import type { AvifOptions, RgbaImage } from "../codecs/codec-types";
import { applyOrientation } from "../codecs/orientation";
import { addMetadata } from "./avif-metadata";
import { averageAlpha } from "./canvas-pixels";
import { markAsNotSrgb } from "./exif";
import { detectFormat, type ConvertibleFormat } from "./formats";
import { readMetadata, withoutTurn } from "./metadata";
import { UnreadableImageError, readPixels, type PixelSources } from "./read-pixels";
import { SerialQueue } from "../serial-queue";

export interface ConversionOptions extends AvifOptions {
  // The limit for the longer side in pixels, if there is one.
  maxSide: number | null;
  // Whether to leave out EXIF and XMP.
  stripMetadata: boolean;
}

export interface ConversionSteps {
  sources: PixelSources;
  // Returns an image within the limit as it is.
  resize(image: RgbaImage, maxSide: number): Promise<RgbaImage>;
  encode(image: RgbaImage, options: AvifOptions): Promise<Uint8Array>;
  // alpha is the average of the image's pixels: 1 if none is transparent.
  canShow(
    avif: Uint8Array,
    size: { width: number; height: number },
    alpha: number
  ): Promise<boolean>;
}

// The most that AVIF can hold.
const MAX_AVIF_SIDE = 65_536;

// Converts one image at a time in the whole vault: the pixels of one large
// photo already take much of a phone's memory.
export class Converter {
  private readonly queue = new SerialQueue();

  constructor(private readonly steps: ConversionSteps) {}

  // The format is the one the extension names. onStart is called when it's this
  // image's turn.
  convert(
    data: Uint8Array<ArrayBuffer>,
    format: ConvertibleFormat,
    options: ConversionOptions,
    onStart?: () => void
  ): Promise<Uint8Array> {
    return this.queue.run(() => {
      onStart?.();
      return this.run(data, format, options);
    });
  }

  private async run(
    data: Uint8Array<ArrayBuffer>,
    format: ConvertibleFormat,
    { quality, speed, maxSide, stripMetadata }: ConversionOptions
  ): Promise<Uint8Array> {
    // A file from the web may have the extension of another format.
    const actualFormat = detectFormat(data) ?? format;
    if (actualFormat === "AVIF") throw new UnreadableImageError("it is an AVIF image already");
    // Before the pixels: a built-in decoder takes the file's memory away.
    const metadata = await readMetadata(data, actualFormat);
    let image: RgbaImage;
    if (metadata.turn === 1) {
      image = await readPixels(data, actualFormat, this.steps.sources);
    } else {
      const unturned = withoutTurn(data, actualFormat);
      image = applyOrientation(
        await readPixels(unturned, actualFormat, this.steps.sources),
        metadata.turn
      );
    }
    if (maxSide !== null) image = await this.steps.resize(image, maxSide);
    // The encoder takes the pixels away.
    const { width, height, colourSpace } = image;
    const unshowable = `Obsidian can't show an AVIF image of ${width}×${height} pixels`;
    if (Math.max(width, height) > MAX_AVIF_SIDE) throw new UnreadableImageError(unshowable);
    const alpha = averageAlpha(image);
    const encoded = await this.steps.encode(image, { quality, speed });
    if (metadata.exif && colourSpace !== "srgb") markAsNotSrgb(metadata.exif);
    const avif = stripMetadata ? encoded : addMetadata(encoded, metadata);
    // It is about to replace the original in the note.
    if (!(await this.steps.canShow(avif, { width, height }, alpha))) throw new UnreadableImageError(unshowable);
    return avif;
  }
}
