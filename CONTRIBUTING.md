# Contributing

Bug reports, ideas, and pull requests are welcome.

## Reporting a bug

Open an [issue](https://github.com/WFLM/obsidian-avificator-standalone/issues)
and include:

- Your device, operating system, and Obsidian version.
- The image format, its size in pixels, and how you added it: pasted, dropped,
  attached, or taken with the camera.
- What you expected and what happened instead, with the text of any notice.
- On a computer, any errors in the developer console (Ctrl+Shift+I, or
  Cmd+Option+I on macOS).

Please don't attach private images. If the bug depends on the image, a
sample that shows it is enough.

## Development

Node.js 22.12 or newer and npm are required. Clone the repository into the
`.obsidian/plugins/avificator-standalone` folder of a test vault, not your main
one: the plugin deletes the original images it replaces.

```bash
npm ci
npm run build   # type check, then bundle main.js
npm test        # type check, then unit tests
```

Reload Obsidian, or turn the plugin off and on, to load a new build.

Where things are:

- `src/`: the plugin itself. `main.ts` handles new images, notes, and links;
  `settings-tab.ts` is the settings page.
- `src/image/`: what a file is, reading it with the system's decoder, and the
  steps of a conversion.
- `src/codecs/`: the bundled decoders and the AVIF encoder. All but
  `codec-client.ts` and `worker-host.ts` run in a background worker;
  `orientation.ts` is also used outside it.
- `src/generated/`: the packed libraries and the worker, made by the build.
- `fixtures/`: test images, made by `scripts/make-fixtures.sh`.

Tests are next to the code they check.

## What is in `main.js`

Most of the file is three WebAssembly modules: libavif, libheif, and libjxl.
`scripts/embed-modules.mjs` takes them unchanged from the npm packages in
`package-lock.json`, compresses them, and encodes them as Base64, since Obsidian
installs only `main.js`, `manifest.json`, and `styles.css`. They run in a
background worker, which is started from a `Blob`.

Builds are reproducible: the same source gives the same `main.js`, byte for byte.
Releases are built and signed on GitHub.

## Pull requests

- Keep each pull request to one change.
- Add or update tests when behavior changes.
- Make sure `npm run build` and `npm test` pass.
- Don't use Node.js or Electron modules: the plugin runs on phones too. The
  build stops if it finds any.
- Follow the [Obsidian plugin guidelines](https://docs.obsidian.md/Plugins/Releasing/Plugin+guidelines).
  The community directory checks plugins with
  [eslint-plugin-obsidianmd](https://github.com/obsidianmd/eslint-plugin).

Contributions are released under the [MIT License](LICENSE).
