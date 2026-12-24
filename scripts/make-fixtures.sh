#!/usr/bin/env bash
# Makes the test images in fixtures/ with local ImageMagick 7, heif-enc, cjxl,
# exiftool, and Python with Pillow. Run once when fixtures change; CI uses the committed
# files.
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p fixtures
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 64×48, red on the left, blue on the right.
magick -size 48x64 gradient:red-blue -rotate -90 -depth 8 -strip "$tmp/gradient.png"

heif-enc -q 90 "$tmp/gradient.png" -o fixtures/gradient.heic
heif-enc -q 90 --colour_primaries 12 --transfer_characteristic 13 \
  --matrix_coefficients 6 "$tmp/gradient.png" -o fixtures/p3.heic
# Four tiles, as iPhone photos are stored.
magick -size 128x128 gradient:red-blue -rotate -90 -depth 8 -strip "$tmp/large.png"
for y in 0 1; do
  for x in 0 1; do
    magick "$tmp/large.png" -crop "64x64+$((x * 64))+$((y * 64))" +repage "$tmp/tile-$y-$x.png"
  done
done
heif-enc -q 90 -T "$tmp/tile-0-0.png" -o fixtures/grid.heic
# Stored turned left, with a note to turn it back.
magick "$tmp/gradient.png" -rotate -90 -quality 90 fixtures/rotated.jpg
exiftool -q -overwrite_original -Orientation#=6 fixtures/rotated.jpg
heif-enc -q 90 fixtures/rotated.jpg -o fixtures/turned.heic
# White at half opacity, stored in both ways.
magick -size 64x64 'xc:rgba(255,255,255,0.502)' "PNG32:$tmp/half.png"
heif-enc -q 95 "$tmp/half.png" -o fixtures/alpha.heic
magick -size 64x64 'xc:rgba(128,128,128,0.502)' "PNG32:$tmp/multiplied.png"
heif-enc -q 95 --premultiplied-alpha "$tmp/multiplied.png" -o fixtures/premultiplied.heic
# A green image, then the gradient.
magick -size 64x64 xc:green "$tmp/green.png"
heif-enc -q 90 "$tmp/green.png" "$tmp/gradient.png" -o fixtures/two.heic

cjxl -q 95 "$tmp/gradient.png" fixtures/gradient.jxl >/dev/null 2>&1
magick "$tmp/gradient.png" -compress LZW fixtures/gradient-lzw.tif
magick "$tmp/gradient.png" -compress Zip fixtures/gradient-deflate.tif
# Stored turned left; Orientation 6 turns it back.
magick "$tmp/gradient.png" -rotate -90 -orient RightTop -compress LZW fixtures/rotated.tif
magick "$tmp/gradient.png" -channel R -separate -type grayscale -compress JPEG fixtures/gray-jpeg.tif
magick "$tmp/gradient.png" -compress JPEG fixtures/rgb-jpeg.tif

# The same EXIF and XMP in every format that has them. cjxl compresses them.
magick -size 16x8 xc:teal -strip "$tmp/plain.png"
magick "$tmp/plain.png" -quality 80 "$tmp/plain.jpg"
magick "$tmp/plain.png" -compress LZW "$tmp/plain.tif"
for ext in jpg png tif; do
  exiftool -q -o - -Make=ACME -Model='Café 3' -DateTimeOriginal='2026:12:24 10:20:30' \
    -IFD0:Orientation#=6 -GPSLatitude=53.9 -GPSLatitudeRef=N -XMP-dc:Title='Ёлка' \
    -XMP-tiff:Orientation#=6 "$tmp/plain.$ext" >"fixtures/metadata.$ext"
done
magick fixtures/metadata.jpg fixtures/metadata.webp
heif-enc -q 80 fixtures/metadata.jpg -o fixtures/metadata.heic
cjxl fixtures/metadata.png fixtures/metadata.jxl >/dev/null 2>&1

# Black runs of every length with a code of its own; see tiff-decoder.test.ts.
python3 - <<'PYTHON'
from PIL import Image, ImageDraw

WIDTH = 2700
runs = [run for run in range(WIDTH + 1) if run <= 130 or run % 64 in (0, 1, 63)]
image = Image.new("1", (WIDTH, 4 * len(runs)), 1)
draw = ImageDraw.Draw(image)
for index, run in enumerate(runs):
    for row, (start, end) in enumerate([(0, run), (3, run), (run, WIDTH), (run - 3, run + 3)]):
        if start < end:
            draw.line([(start, 4 * index + row), (end - 1, 4 * index + row)], fill=0)
image.save("fixtures/fax-group4.tif", compression="group4")
image.save("fixtures/fax-group3-2d.tif", compression="group3", tiffinfo={292: 1})
PYTHON
