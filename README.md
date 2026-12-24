# AVIFicator Standalone

AVIFicator Standalone converts images you add to Obsidian notes to AVIF and
renames them using a template. It works on computers and phones, and needs no
other programs: the converter is a part of the plugin. It converts PNG, JPEG,
WEBP, HEIC, GIF, BMP, TIFF, and JPEG XL images; AVIF images are only renamed.

There is also [AVIFicator](https://github.com/WFLM/obsidian-avificator), which
does the same on computers with the ImageMagick program; see
[how they differ](#differences-from-avificator).

## Features

- Converts images right after you add them to a note.
- Works the same on Windows, macOS, Linux, iOS, iPadOS, and Android (not tested
  on Android yet).
- Renames images using a template: the note title and a precise timestamp by
  default.
- Updates Obsidian wiki embeds and Markdown image links.
- Keeps the EXIF and XMP metadata of images, such as the date, GPS location, and
  camera details, or removes it if you want.
- Can shrink large images to a maximum size.
- Keeps the original image if conversion or link replacement fails.
- Never converts animated or multi-page images, so no frames or pages are
  lost.
- Copies images that Obsidian would only paste as a `file:///` address when
  they are dragged from a file manager, as happens on Linux with Wayland.
- Keeps several images pasted or dropped into a quote or callout inside it, in
  every mode.
- Switches between converting, only renaming, and doing nothing from the
  status bar or the command palette.
- Lets you set the AVIF quality and encoding speed.

## Differences from AVIFicator

Both plugins have the same modes, file name templates, and conversion settings,
and handle notes and links the same way. They differ in what converts the
images: AVIFicator starts ImageMagick, a separate program that you install
yourself, while AVIFicator Standalone has the converter inside.

| | AVIFicator Standalone | AVIFicator |
| --- | --- | --- |
| Works on | computers, phones, and tablets | computers only |
| You also need | nothing | ImageMagick 7 that can write AVIF |
| HEIC, TIFF, and JPEG XL | built in | depend on how your ImageMagick was built |
| Speed | slower: about 6 seconds for a 24-megapixel photo on the computer where ImageMagick takes 1 second | faster |
| Colors | converted to sRGB, 8 bits per channel | the color profile is kept, up to 12 bits per channel |
| Metadata | EXIF and XMP are kept, or removed if you want | the same, but EXIF of TIFF images may be lost |
| Size of the plugin | 3.4 MB | 60 KB, and ImageMagick itself |

Choose AVIFicator Standalone for phones, or if you don't want to install
anything else. Choose AVIFicator if you use only computers, and speed or exact
colors matter to you.

## Installation

The plugin requires Obsidian 1.13.0 or newer. On iPhones and iPads, converting
PNG, JPEG, WEBP, GIF, and BMP images also requires iOS or iPadOS 17.2 or newer;
on older versions these images are only renamed.

The plugin isn't in Obsidian's community directory yet. You can install it with
the [BRAT](https://github.com/TfTHacker/obsidian42-brat) plugin, on phones too:
choose **Add beta plugin** and enter `WFLM/obsidian-avificator-standalone`.

To install it manually, download `main.js`, `manifest.json`, and `styles.css`
from the newest
[release](https://github.com/WFLM/obsidian-avificator-standalone/releases)
into `.obsidian/plugins/avificator-standalone/` in your vault. Then enable
**AVIFicator Standalone** under **Settings → Community plugins**.

### Together with AVIFicator

Use only one of the two plugins on a computer. If both are on, AVIFicator
handles new images and AVIFicator Standalone does nothing, which its settings
say. AVIFicator doesn't run on phones, so if you sync your plugins, you can
have both: AVIFicator then works on the computer and AVIFicator Standalone on
the phone.

### Building from source

Node.js 22.12 or newer and npm are required:

```bash
git clone https://github.com/WFLM/obsidian-avificator-standalone.git .obsidian/plugins/avificator-standalone
cd .obsidian/plugins/avificator-standalone
npm ci
npm run build
```

The build creates `main.js` in the plugin folder.

## Usage

- Paste or drop an image into an open Markdown note, or add it with **Attach
  file** or the camera on a phone. All formats listed under
  [Input formats](#input-formats) are converted and renamed by default; you
  can choose which formats are renamed, converted, or both.
- The plugin will:
  - Convert it to `.avif` using the configured quality and encoding speed.
  - Remove its EXIF and XMP metadata, if you turn this on.
  - Shrink it to the maximum size, if you turn this on.
  - Rename it using the [file name template](#file-name-template), or keep
    its name if renaming is off for the format.
  - Replace the original image link with the new AVIF link.
  - Delete the original permanently, without moving it to the trash, only
    after the link is updated successfully, and only if nothing else links to
    it. The original is the file Obsidian created in the vault for the paste,
    drop, or attachment; the photo in your library or the file in its folder
    stays where it is.
  - Preserve the original and notify you if conversion fails, if Obsidian can't
    show the AVIF, or if the image is changed or moved while it is converted or
    renamed.
- Only images that Obsidian saves as attachments of the open note are
  processed, including those of its **Download attachments for current file**
  command. Images that reach the vault in other ways, for example through
  sync, are left alone.
- Images are converted one after another. A photo takes a few seconds on a
  computer and may take longer on a phone; keep Obsidian open meanwhile. If it
  is closed, the original image stays in the note.

### What a converted image loses

- **Rare kinds of metadata.** EXIF and XMP are kept unless you turn on **Remove
  metadata**. AVIF has no place for other kinds, such as IPTC and the text in PNG
  files. XMP in GIF files and metadata that is damaged aren't kept either, and
  the camera maker's own notes in TIFF files may become unreadable. Images are
  turned upright as their EXIF says, and the metadata then says so.
- **Wide colors and HDR.** Colors are converted to sRGB with 8 bits per
  channel, so photos with Display P3 colors look the same or nearly so on
  most screens. The extra brightness that phones store in a photo for HDR
  screens is left out.
- **The video of a motion photo.** Many Android phones can save a short video
  inside a photo. Only the photo itself is converted, and the original in the
  vault is deleted; the one in the phone's gallery stays.

### Modes

On a computer, the current mode is shown in the status bar as `AVIF: convert`,
`AVIF: rename`, or `AVIF: off`. Click it to switch modes. You can also switch
modes with the **Switch mode: …** commands in the command palette, which work
on phones too, and assign them hotkeys. The mode is saved and stays the same
after restarting Obsidian.

- **Convert to AVIF** (default): converts and renames images as checked under
  [Input formats](#input-formats).
- **Rename only**: renames images of the formats with **Rename** checked and
  updates the link, without converting them. Metadata and size are kept.
- **Off**: leaves new images untouched.

### Animated and multi-page images

An AVIF file made from an animated GIF, WEBP, PNG, JPEG XL, or HEIC image, or
from a TIFF or HEIC file with several images, would show only the first one. So
in **Convert to AVIF** mode the plugin checks every image first and never
converts these. If **Rename** is unchecked for the format, such an image is
left as is. Otherwise, by default, the plugin asks what to do:

- **Rename only**: renames the image and updates the link, keeping the
  animation or pages.
- **Leave as is**: doesn't touch the image or the link. Closing the window does
  the same.

In **Rename only** mode, and for formats with only **Rename** checked, these
images are renamed as usual.

### Images that can't be converted

Some images are renamed if **Rename** is checked for the format, and left as is
otherwise, with a notice that says why:

- Damaged files and files that are cut off, as after a failed download.
- HEIC images in HDR or BT.2020 colors, and JPEG XL images in HDR. Ordinary
  iPhone photos aren't affected.
- JPEG XL images with premultiplied transparency, which is rare.
- TIFF images of rare kinds, such as Lab or floating-point ones, CMYK images
  with a color profile, BigTIFF, and files that start with a small preview, as
  some raw photos do.
- HEIC and TIFF images with a color profile the plugin can't apply exactly.
- Images with a side over 32,768 pixels, such as very long screenshots: Obsidian
  can't show AVIF images of this size. They are converted if **Limit image size**
  makes them smaller.

## Settings

**Mode:** the same mode switch as in the status bar.

**Show mode in status bar:** on by default. Turn it off to hide `AVIF: …` from
the status bar. Modes can still be switched here or with the commands.

**Copy dragged images (file:/// links):** on by default. Sometimes, for example
on Linux with Wayland, Obsidian pastes the `file:///` address of an image
dragged from a file manager as text instead of copying the image. With this
option, the plugin copies such images into the vault itself, using Obsidian's
attachment folder, and then converts or renames them as set under
[Input formats](#input-formats). Works in **Convert to AVIF** and **Rename
only** modes. Holding `Ctrl` (`Option` on macOS) while dropping still inserts a
link to the original file.

### File name template

The template sets how images are named in both modes. The extension is added
automatically. Type `{` in the field to pick a variable from a list; an example
name below the field shows the result as you type. Variables:

| Variable | Value |
| --- | --- |
| `{title}` | the note title |
| `{original}` | the original file name, without the extension |
| `{date:FORMAT}` | the date and time in [Moment.js format](https://momentjs.com/docs/#/displaying/format/), the same as in daily notes. `{date}` is `{date:YYYY-MM-DD}` |
| `{counter}` | `000`, or `001`, `002`, and so on if the vault already has a file with that name |

The default template is `{title}-{date:YYYYMMDDHHmmssSSS}{counter}`. Examples
for the note "Team meeting" and the image `IMG_1234.jpg`:

| Template | File name |
| --- | --- |
| `{title}-{date:YYYYMMDDHHmmssSSS}{counter}` | `Team_meeting-20261031143005123000.avif` |
| `{date:YYYY-MM-DD} {title}` | `2026-10-31_Team_meeting.avif` |
| `{title}-{original}` | `Team_meeting-IMG_1234.avif` |

If the template has no `{counter}` and the name is taken, ` 1`, ` 2`, and so on
is added to the end. Characters that can't be used in file names or links,
such as `:` or `#`, are replaced with `-`; in the note title and the original
name, they are replaced like spaces. A long note title or original name is cut
to 100 bytes (about 50 Cyrillic letters). This keeps names made from the
default template, or from a template like it, within the file system's limit
of 255 bytes.

**Replace spaces with underscores** (on by default) puts `_` in place of every
space in the name. Turn it off to keep spaces:
`2026-10-31 Team meeting.avif`.

### Conversion

These options apply only in **Convert to AVIF** mode, to formats with
**Convert** checked.

**Image quality:** enter a whole number from 0 (lowest) to 100 (highest).
The default value is 80.

**Encoding speed:** **Fast** (default), **Normal**, or **Slow**: the AV1
encoder speed 8, 6, or 4. Slower encoding makes files only slightly smaller, if
at all, and takes much longer: about 3 times for **Normal** and 10 to 40 times
for **Slow**, which is minutes for a large photo.

**Remove metadata:** off by default. Removes EXIF and XMP data, including GPS
location and camera details. Some older phones store a depth map or a second
photo in it; if a converted photo stays large, turn this on.

**Limit image size:** off by default. Shrinks images whose longer side exceeds
**Maximum size** (2000 pixels by default), keeping their proportions. Smaller
images are left as is. This also helps when a phone has [too little
memory](#troubleshooting) for large photos.

**When you add an animated or multi-page image:** such images can't be
converted to AVIF, see [Animated and multi-page
images](#animated-and-multi-page-images). Choose **Ask every time** (default),
**Rename only**, or **Leave as is**.

### Input formats

Each format has two checkboxes, both checked by default:

- **Rename** and **Convert**: the image is converted to AVIF and named using
  the template.
- **Rename** only: the image is renamed and keeps its format.
- **Convert** only: the image is converted to AVIF and keeps its name, for
  example `Pasted image 1.png` becomes `Pasted image 1.avif`.
- Neither: the plugin leaves images of this format alone.

AVIF images can only be renamed: converting AVIF to AVIF would only lose
quality, so AVIF has no **Convert** checkbox. AVIF files the plugin creates
itself are never renamed again.

In **Rename only** mode, the **Convert** column is ignored and dimmed; in
**Off** mode, both are.

| Format | Extensions |
| --- | --- |
| PNG | `.png` |
| JPEG | `.jpg`, `.jpeg`, `.jfif` |
| WEBP | `.webp` |
| HEIC | `.heic`, `.heif` |
| GIF | `.gif` |
| BMP | `.bmp` |
| TIFF | `.tif`, `.tiff` |
| JXL (JPEG XL) | `.jxl` |
| AVIF (rename only) | `.avif` |

## Privacy

- The plugin doesn't use the network and doesn't collect or send any data.
  Your images never leave your device.
- It starts no other programs.
- It reads files outside the vault only when **Copy dragged images
  (file:/// links)** is on and you drag an image from a file manager: it reads
  that image to copy it into the vault. It never writes or deletes anything
  outside the vault.

## What is inside

The converter consists of open-source libraries:

| Library | What for | License |
| --- | --- | --- |
| libavif and libaom, from [`@jsquash/avif`](https://www.npmjs.com/package/@jsquash/avif) | writing AVIF | BSD-2-Clause, Apache-2.0 |
| libheif and libde265, from [`libheif-js`](https://www.npmjs.com/package/libheif-js) | reading HEIC | LGPL-3.0 |
| libjxl, from [`@jsquash/jxl`](https://www.npmjs.com/package/@jsquash/jxl) | reading JPEG XL | BSD-3-Clause, Apache-2.0 |
| [`utif2`](https://www.npmjs.com/package/utif2) | reading TIFF | MIT, Apache-2.0 |
| [`fflate`](https://www.npmjs.com/package/fflate) | unpacking the libraries and compressed PNG metadata | MIT |
| [`brotli`](https://www.npmjs.com/package/brotli) | unpacking compressed JPEG XL metadata | MIT, Apache-2.0 |

### Why `main.js` contains binary data

`main.js` is 3.4 MB, and most of it is three long strings. They are the first
three libraries: WebAssembly modules, compressed and encoded as text (Base64).

- **Why the libraries are needed.** Obsidian runs in a browser engine, which can
  show AVIF images but can't make them. Most systems can't read HEIC and JPEG
  XL either.
- **Why they are inside.** Obsidian installs only `main.js`, `manifest.json`, and
  `styles.css`, and its policies don't allow plugins to download code later. So
  everything has to be in `main.js`.
- **Why they are text.** WebAssembly is binary, and a script can only hold text.
  Compression makes up for the size: 5.8 MB become 2.7 MB.
- **Why there is a Blob.** The conversion runs in a background worker, so
  Obsidian doesn't freeze, and the memory is freed as soon as an image is done.
  A worker has to be started from an address of its own. As there is no second
  file, the plugin makes that address from a part of `main.js` with
  `new Blob(…)` and `URL.createObjectURL(…)`. This stays in memory: nothing is
  downloaded or written to the disk.

The modules are taken unchanged from the npm packages in `package-lock.json` by
`scripts/build.mjs`, and builds from the same source are identical, so you can
check `main.js` by building it yourself. The modules are unpacked only when an
image is converted, so they don't slow down the start of Obsidian.

Where the system can read HEIC, TIFF, or JPEG XL images itself, as on iPhones,
it does; the built-in libraries are used everywhere else.

The full license texts, and how to build the plugin with your own version of
libheif, are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## Troubleshooting

- Make sure the mode isn't **Off** and the format is checked under
  [Input formats](#input-formats).
- Make sure the image is added to an open Markdown note. Images added in other
  ways are left alone.
- If nothing happens on a computer, open the plugin settings: they say if
  AVIFicator is on in the same vault.
- If a notice says that a new image is also linked from another note, that note
  has a link to an image of the same name, which may have been deleted long ago.
  The new image is left as is, so that this link isn't broken again. Remove the
  old link or rename the new image, and add the image again.
- If a large photo fails to convert on a phone, or Obsidian restarts meanwhile,
  the phone most likely had too little memory for it. Systems limit how much
  memory an app may use, and converting takes about 1 GB for a 24-megapixel
  photo and 2 GB for a 48-megapixel one. Turn on **Limit image size**: the smaller the
  image, the less memory it needs. The original stays in the note. On a computer,
  this happens with images of more than about 60 megapixels.
- If dragging an image from a file manager pastes a `file:///` address, make
  sure **Copy dragged images (file:/// links)** is on and the mode isn't
  **Off**.
- On a computer, check the Obsidian developer console (`Ctrl+Shift+I`) for
  detailed errors.

If you use the plugin on Android, please
[tell how it goes](https://github.com/WFLM/obsidian-avificator-standalone/issues).
