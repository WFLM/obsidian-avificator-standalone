import {
  FileSystemAdapter,
  MarkdownView,
  Menu,
  Notice,
  Platform,
  Plugin,
  TFile,
  getLinkpath,
  normalizePath,
  type App,
  type DataWriteOptions,
  type Editor,
  type MarkdownFileInfo,
  type Stat,
  type TAbstractFile,
} from "obsidian";
import { isolateHistory, undo } from "@codemirror/commands";
import { Transaction, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { AttachmentHook, type AttachmentApp } from "./attachment-hook";
import { canShowAvif, decodeNative, resizeToFit } from "./image/canvas-pixels";
import { CodecClient } from "./codecs/codec-client";
import { Converter, type ConversionOptions } from "./image/converter";
import { dropInsertsAddresses, parseFileUriList, vaultRelativePath } from "./dropped-files";
import { errorMessage } from "./error-message";
import { buildFileStem, isShortFileName, keepFileStem } from "./file-name";
import { fileNameValues } from "./file-name-values";
import { canConvert, formatForExtension, type ConvertibleFormat } from "./image/formats";
import { multiFrameKind, type MultiFrameKind } from "./image/frames";
import { InsertWindow, dropFileCount, pasteFileCount } from "./insert-window";
import {
  applyChanges,
  differingPart,
  findImageEmbedTargets,
  findLinkTargets,
  imageEmbedChanges,
  isFileNameTaken,
  type TextChange,
} from "./link-utils";
import { MULTI_FRAME_TEXT, askMultiFrameAction } from "./multi-frame-modal";
import { keepEmbedsInQuotes } from "./quote-embeds";
import { UnreadableImageError } from "./image/read-pixels";
import { SerialQueue } from "./serial-queue";
import {
  DEFAULT_SETTINGS,
  MODES,
  effectiveActions,
  parseSettings,
  type AVIFicatorSettings,
  type AnimatedImageAction,
  type Mode,
} from "./settings";
import { AVIFicatorSettingTab, MODE_LABELS } from "./settings-tab";
import { createCodecWorker, revokeCodecWorkerUrl } from "./codecs/worker-host";

// Obsidian links a new image right after it has saved it, or all files pasted
// with it. If that takes longer than the first time, as "Download attachments"
// may, the image is handled when its note gets the link within the second.
const LINK_WAIT_MS = 5_000;
const LATE_LINK_WAIT_MS = 600_000;
const LINK_RETRY_DELAY_MS = 250;
// Obsidian saves a note 2 seconds after an edit; this leaves some time to spare.
const NOTE_SAVE_MS = 3_000;
// By then Obsidian surely has read the links of an edited note.
const NOTE_INDEX_MS = 30_000;
// Obsidian passes a change in a table cell on to the cell's editor a moment later,
// and loses it if the user types in that moment.
const CELL_EDIT_MS = 100;
const CELL_EDIT_ATTEMPTS = 5;
// Shorter conversions need no notice that they are running.
const PROGRESS_DELAY_MS = 2_000;
// How long to wait for the next pasted or dropped image, and for all of them.
const INSERT_WINDOW_MS = 10_000;
const INSERT_WINDOW_MAX_MS = 60_000;

// On Windows, Obsidian can write files at longer paths, but doesn't show the images.
const MAX_WINDOWS_PATH_LENGTH = 259;

const ORIGINAL_KEPT_FOR_LINKS = "The original was kept: it is still linked.";

// What the notices call the two ways to replace an image.
interface ReplacementText {
  done: string;
  during: string;
  notLinked: string;
  notDeleted: string;
}
const CONVERSION: ReplacementText = {
  done: "Converted",
  during: "conversion",
  notLinked: "AVIF link was not updated; the original image was preserved",
  notDeleted: "AVIF was created, but the original image could not be removed",
};
const RENAMING: ReplacementText = {
  done: "Renamed",
  during: "renaming",
  notLinked: "Image rename failed; the original name was kept",
  notDeleted: "The renamed image was created, but the original could not be removed",
};

interface OutputTarget {
  fileName: string;
  vaultPath: string;
  // Changes the name to a shorter one. Missing if this one is short enough for
  // every disk.
  shorten?: () => Promise<void>;
}

// How to name an image, as set when it was added.
interface Naming {
  template: string;
  replaceSpaces: boolean;
  shortFileNames: boolean;
  date: Date;
  // Whether to rename an animated one.
  animatedImageAction: AnimatedImageAction;
}

// An image as it was before the plugin began to work on it.
interface Snapshot {
  path: string;
  stat: Stat | null;
}

interface DroppedImage {
  file: File;
  // Where it was dragged from.
  path: string;
}

// The CodeMirror view in Obsidian's Editor. It has the whole note, even while a
// table cell is edited.
function codeMirrorOf(editor: (Editor & { cm?: EditorView }) | undefined): EditorView | undefined {
  return editor?.cm;
}

// Obsidian's Editor can't map screen coordinates to text, but CodeMirror can. As
// in its own drop handling, the nearest position is taken, so no selected text
// is replaced.
function moveCursorToDrop(evt: DragEvent, editor: Editor): void {
  const view = codeMirrorOf(editor);
  if (!view) return;
  const offset = view.posAtCoords({ x: evt.clientX, y: evt.clientY }, false);
  editor.setCursor(editor.offsetToPos(offset));
}

// Also in a quote.
function hasOnlyEmbeds(text: string): boolean {
  const lines = text.split("\n").map((line) => line.replace(/^[\s>]+/, "").trimEnd());
  const embeds = lines.filter((line) => line !== "");
  return embeds.length > 0 && embeds.every((line) => /^!\[.*[\])]$/.test(line));
}

// Whether undo would remove the embeds before anything else but images.
function wereAddedLast(start: EditorState, embeds: TextChange[]): boolean {
  let state = start;
  let ranges = embeds.map(({ from, to }) => ({ from, to }));
  for (;;) {
    const steps: Transaction[] = [];
    // Only tells what it would do.
    undo({ state, dispatch: (step) => steps.push(step) });
    const [step] = steps;
    if (!step) return false;
    const { changes } = step;
    let isOnlyEmbeds = true;
    changes.iterChanges((from, to, _fromB, _toB, inserted) => {
      ranges = ranges.filter((range) => range.from < from || range.to > to);
      const removed = state.sliceDoc(from, to);
      if (inserted.length > 0 || !hasOnlyEmbeds(removed)) isOnlyEmbeds = false;
    });
    if (ranges.length === 0) return true;
    if (!isOnlyEmbeds) return false;
    ranges = ranges.map(({ from, to }) => ({ from: changes.mapPos(from), to: changes.mapPos(to) }));
    state = step.state;
  }
}

// Changes embeds so that undo never brings back the link to the deleted original:
// past the undo history. If the user has added nothing after the images, the new
// embeds are a step of their own, and undo removes them first. Otherwise it goes
// on with what was typed last, and the image stays. Each embed is changed as a
// whole, or undoing its insertion would leave the new file name as text. The
// cursor stays where it is even inside an embed, where the user may be typing a
// width. Returns whether there was something to change, and all of it is changed.
async function changeEmbeds(
  view: EditorView,
  findChanges: (content: string) => TextChange[]
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    const { state } = view;
    const content = state.doc.toString();
    const changes = findChanges(content);
    if (changes.length === 0) return attempt > 0;
    if (attempt === CELL_EDIT_ATTEMPTS) return false;
    const differences = state.changes(changes.map((change) => differingPart(content, change)));
    const selection = state.selection.map(differences);
    const pastHistory = Transaction.addToHistory.of(false);
    // Obsidian passes the change on to a table cell that is being edited, an editor
    // of its own in this one, and loses the second of two.
    const isCellOpen = view.contentDOM.querySelector(".cm-editor") !== null;
    if (isCellOpen || !wereAddedLast(state, changes)) {
      view.dispatch([state.update({ changes, selection, annotations: pastHistory })]);
      await sleep(CELL_EDIT_MS);
      continue;
    }
    const removal = state.update({
      changes: changes.map(({ from, to }) => ({ from, to })),
      annotations: pastHistory,
    });
    const insertion = removal.state.update({
      changes: changes.map(({ from, insert }) => ({ from: removal.changes.mapPos(from), insert })),
      selection,
      annotations: isolateHistory.of("full"),
    });
    // At once, so that nothing sees the text without the image.
    view.dispatch([removal, insertion]);
    await sleep(CELL_EDIT_MS);
  }
}

// A notice that stays while an image is being converted.
class ProgressNotice {
  private timer: number | null = null;
  private notice: Notice | null = null;

  constructor(private readonly text: string) {}

  start(): void {
    this.timer = window.setTimeout(() => {
      this.notice = new Notice(this.text, 0);
    }, PROGRESS_DELAY_MS);
  }

  stop(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.notice?.hide();
  }
}

export default class AVIFicatorPlugin extends Plugin {
  settings: AVIFicatorSettings = { ...DEFAULT_SETTINGS };
  // One operation per note at a time, so that images dropped together don't
  // overwrite each other's link changes.
  private readonly noteQueues = new WeakMap<TFile, SerialQueue>();
  private readonly reservedOutputPaths = new Set<string>();
  // When each note was last edited in a canvas card, a page preview, or a
  // footnote in the sidebar.
  private readonly lastEditsOutsidePanes = new WeakMap<TFile, number>();

  // Notes with links that Obsidian may not know of yet.
  private readonly recentTexts = new Map<TFile, { text: string; time: number }>();

  private readonly insertWindow = new InsertWindow(INSERT_WINDOW_MS, INSERT_WINDOW_MAX_MS);
  private readonly attachments = new AttachmentHook(this.app as AttachmentApp, (file, note) =>
    this.handleNewImage(file, note)
  );
  private readonly codecs = new CodecClient(createCodecWorker);
  private readonly converter = new Converter({
    sources: {
      native: decodeNative,
      builtin: (format, data) => this.codecs.decode(format, data),
    },
    resize: resizeToFit,
    encode: (image, options) => this.codecs.encode(image, options),
    canShow: canShowAvif,
  });
  // Saved images whose notes don't link to them yet, and when to forget them.
  private readonly unlinkedImages = new Map<TFile, { note: TFile; since: number }>();
  private statusBarItem: HTMLElement | null = null;
  private isUnloaded = false;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addSettingTab(new AVIFicatorSettingTab(this.app, this));

    // Phones and tablets have no status bar.
    if (!Platform.isMobile) {
      this.statusBarItem = this.addStatusBarItem();
      this.statusBarItem.addClass("mod-clickable");
      this.statusBarItem.setAttribute("aria-label", "AVIFicator Standalone mode");
      this.statusBarItem.setAttribute("data-tooltip-position", "top");
      this.registerDomEvent(this.statusBarItem, "click", (evt) => this.showModeMenu(evt));
      this.updateStatusBar();
    }

    // The status bar can be hidden or missing, so commands can switch modes too.
    for (const mode of MODES) {
      this.addCommand({
        id: `switch-mode-${mode}`,
        name: `Switch mode: ${MODE_LABELS[mode]}`,
        callback: async () => {
          await this.setMode(mode);
          new Notice(`AVIFicator Standalone mode: ${MODE_LABELS[mode]}`);
        },
      });
    }

    this.registerEditorExtension(keepEmbedsInQuotes);

    this.registerEvent(
      this.app.workspace.on("quick-preview", (note, text) => this.handleEditedNote(note, text))
    );
    this.registerEvent(
      this.app.workspace.on("editor-drop", (evt, editor, info) =>
        this.handleEditorDrop(evt, editor, info)
      )
    );
    this.registerEvent(
      this.app.vault.on("modify", (note) => {
        this.handleChangedNote(note).catch((error: unknown) => {
          console.error("Could not look for new image links", { error, notePath: note.path });
        });
      })
    );
    if (this.attachments.install()) {
      this.register(() => this.attachments.remove());
    } else {
      console.warn("Obsidian's saveAttachment() is missing; only pasted and dropped images are seen");
      this.watchInsertedFiles();
    }
  }

  onunload(): void {
    this.isUnloaded = true;
    this.codecs.dispose();
    revokeCodecWorkerUrl();
  }

  // Without the hook: takes as many new images as a paste or drop brings.
  private watchInsertedFiles(): void {
    this.registerEvent(
      this.app.workspace.on("editor-paste", (evt, _editor, info) => {
        // Another plugin has already handled this paste.
        if (evt.defaultPrevented) return;
        // No preventDefault(): Obsidian still pastes the files itself.
        const fileCount = evt.clipboardData ? pasteFileCount(evt.clipboardData) : 1;
        if (info.file && fileCount > 0) {
          this.insertWindow.open(info.file.path, fileCount, Date.now());
        }
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-drop", (evt, _editor, info) => {
        const fileCount = evt.dataTransfer ? dropFileCount(evt.dataTransfer) : 0;
        // Handled by handleEditorDrop() or another plugin otherwise.
        if (!evt.defaultPrevented && info.file && fileCount > 0) {
          this.insertWindow.open(info.file.path, fileCount, Date.now());
        }
      })
    );
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.vault.on("create", (file) => this.handleCreatedFile(file)));
    });
  }

  async setMode(mode: Mode): Promise<void> {
    this.settings.mode = mode;
    this.updateStatusBar();
    await this.saveSettings();
  }

  private showModeMenu(evt: MouseEvent): void {
    const menu = new Menu();
    for (const mode of MODES) {
      menu.addItem((item) =>
        item
          .setTitle(MODE_LABELS[mode])
          .setChecked(this.settings.mode === mode)
          .onClick(() => this.setMode(mode))
      );
    }
    menu.showAtMouseEvent(evt);
  }

  updateStatusBar(): void {
    this.statusBarItem?.setText(`AVIF: ${this.settings.mode}`);
    this.statusBarItem?.toggle(this.settings.showStatusBar);
  }

  private handleCreatedFile(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    // The plugin's own files.
    if (this.reservedOutputPaths.has(file.path)) return;
    // Every new image, even one left alone, takes the place of a pasted or
    // dropped file; other files, such as synced notes, don't.
    if (!formatForExtension(file.extension)) return;
    const notePath = this.insertWindow.take(Date.now());
    if (notePath) this.handleNewImage(file, this.app.vault.getFileByPath(notePath));
  }

  // Takes any file Obsidian has saved for a note; most aren't images.
  private handleNewImage(file: TFile, note: TFile | null, date = new Date()): void {
    // Read now, so changes don't affect queued images. While a new size is
    // typed, for example, it is 1 for a moment.
    const plan = this.planImage(file.extension);
    const options = this.conversionOptions();
    const { fileNameTemplate: template, replaceSpaces, shortFileNames, animatedImageAction } =
      this.settings;
    const naming = { template, replaceSpaces, shortFileNames, date, animatedImageAction };
    if (!plan || note?.extension !== "md" || this.isAVIFicatorOn()) return;

    const queue = this.noteQueues.get(note) ?? new SerialQueue();
    this.noteQueues.set(note, queue);
    queue.run(async () => {
      if (this.isUnloaded) return;
      const { format, rename } = plan;
      if (format) await this.convertLinkedImage(file, note, format, rename, options, naming);
      else await this.renameLinkedImage(file, note, naming);
    }).catch((error: unknown) => {
      console.error("Could not handle the new image", { error, filePath: file.path });
    });
  }

  // "Download attachments for current file" links the images only when it has
  // them all, and waits for a slow site longer than the plugin for a link.
  private async handleChangedNote(note: TAbstractFile): Promise<void> {
    const images = [...this.unlinkedImages].filter(([, entry]) => entry.note === note);
    if (images.length === 0 || !(note instanceof TFile)) return;
    const content = await this.app.vault.read(note);
    for (const [image, { since }] of images) {
      const isExpired = Date.now() >= since + LATE_LINK_WAIT_MS;
      if (!isExpired && !this.isEmbedded(image, content, note)) continue;
      // Another change may have been handled while the note was read.
      const isWaiting = this.unlinkedImages.delete(image);
      if (isWaiting && !isExpired) this.handleNewImage(image, note, new Date(since));
    }
  }

  // On a computer, AVIFicator may be on in the same vault, and it handles new
  // images itself. On phones it isn't loaded, even if its settings came with
  // sync.
  isAVIFicatorOn(): boolean {
    const { plugins } = this.app as App & {
      plugins?: { plugins?: Record<string, unknown> };
    };
    return Boolean(plugins?.plugins?.avificator);
  }

  // The format to convert from, if the image is to be converted, or null if
  // there is nothing to do.
  private planImage(
    extension: string
  ): { format: ConvertibleFormat | null; rename: boolean } | null {
    const format = formatForExtension(extension);
    if (!format) return null;
    const { rename, convert } = effectiveActions(this.settings.mode, this.settings.formats[format]);
    if (convert && canConvert(format)) return { format, rename };
    return rename ? { format: null, rename } : null;
  }

  private conversionOptions(): ConversionOptions {
    const { quality, encodingSpeed, stripMetadata, limitImageSize, maxImageSize } = this.settings;
    return {
      quality,
      speed: encodingSpeed,
      maxSide: limitImageSize ? maxImageSize : null,
      stripMetadata,
    };
  }

  // On Linux with Wayland, Obsidian may insert the file:/// addresses of
  // dragged files as text instead of copying them. Only then does the plugin
  // copy them itself.
  private handleEditorDrop(
    evt: DragEvent,
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo
  ): void {
    const dataTransfer = evt.dataTransfer;
    const note = info.file;
    // Another plugin has handled this drop.
    if (evt.defaultPrevented || !dataTransfer || !note || this.isAVIFicatorOn()) return;

    const images = this.droppedImagesToCopy(evt, dataTransfer);
    if (!images) return;
    evt.preventDefault();
    moveCursorToDrop(evt, editor);
    void this.importDroppedImages(images, editor, info, note);
  }

  // The images to copy into the vault, or null if Obsidian should handle the
  // drop itself.
  private droppedImagesToCopy(
    evt: DragEvent,
    dataTransfer: DataTransfer
  ): DroppedImage[] | null {
    if (
      !this.settings.importDroppedFileLinks ||
      this.settings.mode === "off" ||
      // With this key held, Obsidian links to files instead of copying them.
      (Platform.isMacOS ? evt.altKey : evt.ctrlKey)
    ) {
      return null;
    }

    const uriList = dataTransfer.getData("text/uri-list");
    if (!dropInsertsAddresses(uriList, dataTransfer.getData("text/plain"))) return null;
    // The addresses only tell which files are in the vault already; their
    // content comes with the drop.
    const paths = parseFileUriList(uriList);
    const files = [...dataTransfer.files];
    if (!paths || files.length !== paths.length) return null;
    const images = files.map((file, index) => ({ file, path: paths[index] ?? "" }));
    const areImages = images.every(
      ({ file, path }) =>
        // Unchecked formats are copied too, as Obsidian would, and left alone.
        formatForExtension(file.name.slice(file.name.lastIndexOf(".") + 1)) &&
        path.normalize().endsWith(`/${file.name.normalize()}`)
    );
    return areImages ? images : null;
  }

  private async importDroppedImages(
    images: DroppedImage[],
    editor: Editor,
    info: MarkdownView | MarkdownFileInfo,
    note: TFile
  ): Promise<void> {
    for (const [index, image] of images.entries()) {
      try {
        const existing = this.findInVault(image.path);
        const file = existing ?? (await this.copyDroppedImage(image.file, info, note));
        // Copying takes a moment, and the editor may show another note by now.
        if (!file || info.file !== note) {
          new Notice(
            `${note.basename} is no longer open, so the dropped images weren't added to it`
          );
          return;
        }
        const link = this.app.fileManager.generateMarkdownLink(file, note.path);
        // Obsidian puts a blank line between dropped files.
        const separator = index < images.length - 1 ? "\n\n" : "";
        editor.replaceSelection(`!${link}${separator}`);
        if (!existing) this.handleNewImage(file, note);
      } catch (error: unknown) {
        console.error("Could not copy the dropped image", { error, filePath: image.path });
        new Notice(`Could not copy ${image.file.name} into the vault`);
      }
    }
  }

  // An image already in the vault is only linked, as Obsidian does.
  private findInVault(filePath: string): TFile | null {
    const { adapter } = this.app.vault;
    if (!(adapter instanceof FileSystemAdapter)) return null;
    const vaultPath = vaultRelativePath(adapter.getBasePath(), filePath);
    // Vault paths have the same Unicode form and spaces as Obsidian gives them.
    return vaultPath === null ? null : this.app.vault.getFileByPath(normalizePath(vaultPath));
  }

  // A copy made after the editor switched notes is removed, so none is left
  // unlinked.
  private async copyDroppedImage(
    file: File,
    info: MarkdownView | MarkdownFileInfo,
    note: TFile
  ): Promise<TFile | null> {
    const data = await file.arrayBuffer();
    const path = await this.app.fileManager.getAvailablePathForAttachment(file.name, note.path);
    if (info.file !== note) return null;

    this.reservedOutputPaths.add(path);
    try {
      const copy = await this.app.vault.createBinary(path, data);
      if (info.file === note) return copy;
      // Nothing links to this fresh copy, so it isn't trashed. The dragged file
      // itself stays where it was.
      await this.app.vault.delete(copy);
      return null;
    } finally {
      this.reservedOutputPaths.delete(path);
    }
  }

  private async convertLinkedImage(
    file: TFile,
    sourceNote: TFile,
    format: ConvertibleFormat,
    rename: boolean,
    options: ConversionOptions,
    naming: Naming
  ): Promise<void> {
    try {
      if (!(await this.isLinkedOnlyFrom(sourceNote, file))) return;

      const original = await this.takeSnapshot(file);
      const data = new Uint8Array(await this.readImage(file, original));
      const kind = multiFrameKind(data);
      if (kind) {
        await this.handleMultiFrameImage(file, sourceNote, kind, rename, naming);
        return;
      }
      const target = await this.reserveOutputTarget(
        file,
        sourceNote,
        "avif",
        rename ? naming : null
      );
      await this.replaceImage(file, sourceNote, original, target, CONVERSION, () =>
        this.createAvif(file.name, data, format, target, options)
      );
    } catch (error: unknown) {
      // Turning the plugin off stops a running conversion.
      if (this.isUnloaded) return;
      if (error instanceof UnreadableImageError) {
        await this.handleUnreadableImage(file, sourceNote, error, rename, naming);
        return;
      }
      console.error("AVIF conversion failed", {
        error,
        imagePath: file.path,
        notePath: sourceNote.path,
      });
      // Phones have no console, so the notice says why.
      new Notice(
        `AVIF conversion failed (${errorMessage(error)}); the original image was preserved`
      );
    }
  }

  // Creates the output, links the note to it instead of the image, and deletes
  // the image. Until the note is changed, a failure is thrown and leaves
  // everything as it was.
  private async replaceImage(
    file: TFile,
    sourceNote: TFile,
    original: Snapshot,
    target: OutputTarget,
    text: ReplacementText,
    create: () => Promise<TFile>
  ): Promise<void> {
    let outputFile: TFile | null = null;
    let linkUpdated = false;
    try {
      outputFile = await create();
      // Obsidian returns null, despite its types, if the file is gone again.
      if (!outputFile) throw new Error("the new file is missing");

      // Slow encoding leaves time to edit or move the image. The output would
      // then be outdated, or in the old folder.
      if (await this.hasChanged(file, original)) {
        new Notice(`Left as is: ${file.name} was changed or moved during ${text.during}`);
        return;
      }

      linkUpdated = await this.replaceImageLinks(
        sourceNote,
        file,
        original.path,
        outputFile
      );
      if (!linkUpdated) {
        new Notice(text.notLinked);
        return;
      }

      // If it changes while the note is updated, both versions are kept.
      if (await this.hasChanged(file, original)) {
        new Notice(`The image changed during ${text.during}; the original was left untouched`);
        return;
      }
      if (await this.isOriginalStillLinked(file, sourceNote)) {
        new Notice(`${text.done}: ${target.fileName}. ${ORIGINAL_KEPT_FOR_LINKS}`);
        return;
      }
      // The original is the file Obsidian made for this paste or drop, so it
      // isn't kept in trash.
      await this.app.vault.delete(file);
      new Notice(`${text.done}: ${target.fileName}`);
    } catch (error: unknown) {
      if (!linkUpdated) throw error;
      console.error("Could not remove the original image", {
        error,
        imagePath: file.path,
        notePath: sourceNote.path,
      });
      new Notice(text.notDeleted);
    } finally {
      if (outputFile && !linkUpdated) await this.removeGeneratedOutput(outputFile, sourceNote);
      this.reservedOutputPaths.delete(target.vaultPath);
    }
  }

  // Added through the vault, the AVIF is reported while its name is still
  // reserved, and never overwrites a file that took the name meanwhile.
  private async createAvif(
    fileName: string,
    data: Uint8Array<ArrayBuffer>,
    format: ConvertibleFormat,
    target: OutputTarget,
    options: ConversionOptions
  ): Promise<TFile> {
    const progress = new ProgressNotice(`Converting ${fileName}…`);
    try {
      const avif = await this.converter.convert(data, format, options, () =>
        progress.start()
      );
      return await this.createOutput(target, avif.slice().buffer);
    } finally {
      progress.stop();
    }
  }

  private async createOutput(
    target: OutputTarget,
    data: ArrayBuffer,
    options?: DataWriteOptions
  ): Promise<TFile> {
    try {
      return await this.app.vault.createBinary(target.vaultPath, data, options);
    } catch (error: unknown) {
      // Each system has its own error for a name too long for the disk. If the
      // file is there, the reason is another one, such as a full disk.
      if (!target.shorten || (await this.app.vault.adapter.exists(target.vaultPath))) throw error;
      console.warn("Trying a shorter file name", { error, vaultPath: target.vaultPath });
      await target.shorten();
      return await this.createOutput(target, data, options);
    }
  }

  private async handleUnreadableImage(
    file: TFile,
    sourceNote: TFile,
    error: UnreadableImageError,
    rename: boolean,
    naming: Naming
  ): Promise<void> {
    console.warn("Could not read the image", { error, imagePath: file.path });
    if (rename) {
      new Notice(`Can't convert ${file.name}: ${error.message}. Renaming only.`);
      await this.renameLinkedImage(file, sourceNote, naming);
    } else {
      new Notice(`Left as is: can't convert ${file.name}: ${error.message}`);
    }
  }

  // AVIF would keep only the first frame or page, so these aren't converted.
  private async handleMultiFrameImage(
    file: TFile,
    sourceNote: TFile,
    kind: MultiFrameKind,
    rename: boolean,
    naming: Naming
  ): Promise<void> {
    let action = rename ? naming.animatedImageAction : "skip";
    if (action === "ask") {
      action = await askMultiFrameAction(this.app, file.name, kind);
    } else if (action === "skip") {
      new Notice(`Left as is: ${file.name} ${MULTI_FRAME_TEXT[kind].state}`);
    }

    if (action === "rename") {
      await this.renameLinkedImage(file, sourceNote, naming);
    }
  }

  // Copying instead of renaming keeps the original name taken until the links
  // are updated, so another image can't reuse it.
  private async renameLinkedImage(
    file: TFile,
    sourceNote: TFile,
    naming: Naming
  ): Promise<void> {
    try {
      if (!(await this.isLinkedOnlyFrom(sourceNote, file))) return;

      const original = await this.takeSnapshot(file);
      const target = await this.reserveOutputTarget(
        file,
        sourceNote,
        file.extension.toLowerCase(),
        naming
      );
      // The template gives the name the image already has, or one that
      // differs only in case, which links ignore.
      if (target.vaultPath.toLowerCase() === original.path.toLowerCase()) {
        this.reservedOutputPaths.delete(target.vaultPath);
        return;
      }
      await this.replaceImage(file, sourceNote, original, target, RENAMING, async () => {
        const data = await this.readImage(file, original);
        const { ctime, mtime } = file.stat;
        return this.createOutput(target, data, { ctime, mtime });
      });
    } catch (error: unknown) {
      console.error("Image rename failed", {
        error,
        imagePath: file.path,
        notePath: sourceNote.path,
      });
      new Notice(RENAMING.notLinked);
    }
  }

  // For a new file next to this one.
  private maxNameLength(file: TFile): number {
    const { adapter } = this.app.vault;
    if (!Platform.isWin || !(adapter instanceof FileSystemAdapter)) return Infinity;
    const folderLength = adapter.getFullPath(file.path).length - file.name.length;
    return MAX_WINDOWS_PATH_LENGTH - folderLength;
  }

  // Without naming, the output keeps the image's own name.
  private async reserveOutputTarget(
    file: TFile,
    sourceNote: TFile,
    extension: string,
    naming: Naming | null
  ): Promise<OutputTarget> {
    const folderPath = file.path.substring(0, file.path.lastIndexOf("/") + 1);

    for (let attempt = 0; ; attempt += 1) {
      const stem = naming
        ? buildFileStem(
            naming.template,
            fileNameValues(sourceNote.basename, file.basename, naming.date),
            {
              attempt,
              replaceSpaces: naming.replaceSpaces,
              isShort: naming.shortFileNames,
              maxLength: this.maxNameLength(file),
            }
          )
        : keepFileStem(file.basename, attempt);
      // As the vault saves it: no-break spaces as spaces, letters composed.
      const fileName = normalizePath(`${stem}.${extension}`);
      const vaultPath = folderPath + fileName;
      // An image may keep its own name, or change only its case, which file
      // systems that ignore case report as taken.
      const isOwnPath = vaultPath.toLowerCase() === file.path.toLowerCase();
      // A link by name alone, as Obsidian writes it, must find only the new
      // image, so the name is checked in every folder, ignoring case.
      const isFree =
        isOwnPath ||
        (!this.app.metadataCache.getFirstLinkpathDest(fileName, "") &&
          !(await this.app.vault.adapter.exists(vaultPath)));

      // Other images may be getting names at the same time, in any folder.
      if (isFree && !isFileNameTaken(fileName, [...this.reservedOutputPaths])) {
        this.reservedOutputPaths.add(vaultPath);
        const target: OutputTarget = { fileName, vaultPath };
        if (naming && !naming.shortFileNames && !isShortFileName(fileName)) {
          target.shorten = async () => {
            const shorter = { ...naming, shortFileNames: true };
            const next = await this.reserveOutputTarget(file, sourceNote, extension, shorter);
            this.reservedOutputPaths.delete(vaultPath);
            Object.assign(target, next, { shorten: undefined });
          };
        }
        return target;
      }
    }
  }

  // A freshly added image is linked only from its note. If other notes link to
  // it, it came some other way, such as with sync, or has the name of an image
  // that is gone, and deleting it would break their links.
  private async isLinkedOnlyFrom(note: TFile, image: TFile): Promise<boolean> {
    if (!(await this.waitForImageLinks(note, image))) return false;
    const otherNote = this.findOtherNoteLinkingTo(image, note);
    if (!otherNote) return true;
    new Notice(`Left as is: ${image.name} is also linked from ${otherNote}`);
    return false;
  }

  private async waitForImageLinks(
    note: TFile,
    image: TFile
  ): Promise<boolean> {
    const start = Date.now();
    for (;;) {
      if (this.isUnloaded) return false;
      await this.saveOpenNote(note);
      const content = await this.app.vault.read(note);
      if (this.isEmbedded(image, content, note)) return true;

      if (Date.now() - start >= LINK_WAIT_MS) break;
      await sleep(LINK_RETRY_DELAY_MS);
    }
    this.unlinkedImages.set(image, { note, since: start });
    // Not a notice: such an image may have come with sync, not the paste.
    console.debug("No link to the new image in the note; left as is", {
      imagePath: image.path,
      notePath: note.path,
    });
    return false;
  }

  private isEmbedded(image: TFile, content: string, note: TFile): boolean {
    return findImageEmbedTargets(content, this.linksTo(image, note)).size > 0;
  }

  private findOtherNoteLinkingTo(image: TFile, note: TFile): string | undefined {
    const { resolvedLinks } = this.app.metadataCache;
    const linkingNote = Object.keys(resolvedLinks).find(
      (notePath) =>
        notePath !== note.path && (resolvedLinks[notePath]?.[image.path] ?? 0) > 0
    );
    return linkingNote ?? this.findRecentNoteLinkingTo(image, note);
  }

  private forgetOldTexts(): void {
    for (const [note, { time }] of this.recentTexts) {
      if (Date.now() - time > NOTE_INDEX_MS) this.recentTexts.delete(note);
    }
  }

  private findRecentNoteLinkingTo(image: TFile, note: TFile): string | undefined {
    this.forgetOldTexts();
    for (const [other, { text }] of this.recentTexts) {
      // The note may have been deleted since.
      if (other === note || this.app.vault.getFileByPath(other.path) !== other) continue;
      if (findLinkTargets(text, this.linksTo(image, other)).size > 0) return other.path;
    }
    return undefined;
  }

  // The file on disk is compared rather than the TFile, which external edits
  // may not have reached yet.
  private async takeSnapshot(file: TFile): Promise<Snapshot> {
    return { path: file.path, stat: await this.app.vault.adapter.stat(file.path) };
  }

  // Obsidian's phone app doesn't check whether it could read a large file.
  private async readImage(file: TFile, { stat }: Snapshot): Promise<ArrayBuffer> {
    const data = await this.app.vault.readBinary(file);
    if (data.byteLength !== stat?.size) throw new Error("the file could not be read in full");
    return data;
  }

  private async hasChanged(file: TFile, { path, stat }: Snapshot): Promise<boolean> {
    const current = await this.app.vault.adapter.stat(path);
    return (
      file.path !== path ||
      !current ||
      current.ctime !== stat?.ctime ||
      current.mtime !== stat.mtime ||
      current.size !== stat.size
    );
  }

  // Only embeds are replaced, so the note may still link to the original
  // otherwise, such as in its properties.
  private async isOriginalStillLinked(original: TFile, note: TFile): Promise<boolean> {
    const content = await this.app.vault.read(note);
    return (
      findLinkTargets(content, this.linksTo(original, note)).size > 0 ||
      this.findOtherNoteLinkingTo(original, note) !== undefined
    );
  }

  // The original still exists, so every link can be resolved to the same file,
  // including links added while the output was being created. Where the note is
  // open, the links are changed in the editor: a changed file could be undone,
  // would close the table cell the user types in, and the editor of a canvas card
  // or a page preview ignores such changes while it has unsaved text, and then
  // writes its own text over them.
  private async replaceImageLinks(
    note: TFile,
    originalFile: TFile,
    originalPath: string,
    outputFile: TFile
  ): Promise<boolean> {
    const findChanges = (content: string): TextChange[] => {
      // Moved after the check: the link would point to the new folder.
      if (originalFile.path !== originalPath) return [];
      const changes = imageEmbedChanges(
        content,
        outputFile.name,
        this.linksTo(originalFile, note)
      );
      // The original is about to be deleted, so the link has to work.
      return this.isEmbedded(outputFile, applyChanges(content, changes), note) ? changes : [];
    };
    await this.waitForUnsavedText(note);
    const { view, pane } = this.findNoteEditor(note);
    let isReplaced = view !== undefined && (await changeEmbeds(view, findChanges));
    // The caller then sees in the file whether the original may be deleted.
    if (isReplaced && pane) {
      await pane.save().catch((error: unknown) => {
        console.error("Could not save the note", { error, notePath: note.path });
      });
      // If the user has opened another note just then, the change is lost.
      isReplaced = await this.isInNote(outputFile, note);
    }
    if (!isReplaced) {
      await this.saveOpenNote(note);
      await this.app.vault.process(note, (content) => {
        const changes = findChanges(content);
        isReplaced = changes.length > 0;
        return applyChanges(content, changes);
      });
    }
    // Obsidian saves the text of a canvas card or a page preview itself.
    if (view && !pane) await sleep(NOTE_SAVE_MS);
    return isReplaced || (await this.isInNote(outputFile, note));
  }

  // Obsidian reports every edit, but not where it is made.
  private handleEditedNote(note: TFile, text: string): void {
    this.forgetOldTexts();
    this.recentTexts.set(note, { text, time: Date.now() });
    if (this.app.workspace.activeEditor instanceof MarkdownView) return;
    this.lastEditsOutsidePanes.set(note, Date.now());
  }

  // Obsidian saves the text of a footnote in the sidebar, and in some versions
  // of a canvas card, up to 2 seconds after the user has left it. A link changed
  // in the file before that would be lost. A card in use can be changed itself.
  private async waitForUnsavedText(note: TFile): Promise<void> {
    while (!this.isEditedInCard(note)) {
      const lastEdit = this.lastEditsOutsidePanes.get(note);
      if (lastEdit === undefined) return;
      await sleep(Math.max(0, lastEdit + NOTE_SAVE_MS - Date.now()));
      if (this.lastEditsOutsidePanes.get(note) === lastEdit) {
        this.lastEditsOutsidePanes.delete(note);
      }
    }
  }

  // Or in a page preview.
  private isEditedInCard(note: TFile): boolean {
    const { activeEditor } = this.app.workspace;
    return activeEditor?.file === note && !(activeEditor instanceof MarkdownView);
  }

  // The editor in use or, if the user has gone on to another note, the one of a
  // pane. Without a pane, it is the editor of a canvas card or a page preview.
  private findNoteEditor(note: TFile): { view?: EditorView; pane?: MarkdownView } {
    const { activeEditor } = this.app.workspace;
    if (this.isEditedInCard(note)) return { view: codeMirrorOf(activeEditor?.editor) };
    const panes = this.app.workspace.getLeavesOfType("markdown").map((leaf) => leaf.view);
    for (const pane of [activeEditor, ...panes]) {
      // The reading view has an editor too, but doesn't use it.
      if (!(pane instanceof MarkdownView) || pane.file !== note || pane.getMode() !== "source") {
        continue;
      }
      const view = codeMirrorOf(pane.editor);
      if (view) return { view, pane };
    }
    return {};
  }

  // Obsidian saves a note up to 2 seconds after an edit. Saving now puts a
  // fresh link on disk and spares Obsidian merging unsaved typing with the
  // plugin's change, which it reports with a notice. If the note is being edited,
  // other panes with it follow a little behind. Obsidian would merge what they
  // save with the newer text, and double some of it.
  private async saveOpenNote(note: TFile): Promise<void> {
    const { activeEditor } = this.app.workspace;
    const isEdited = activeEditor?.file === note;
    for (const { view } of this.app.workspace.getLeavesOfType("markdown")) {
      if (!(view instanceof MarkdownView) || view.file !== note) continue;
      if (!isEdited || view === activeEditor) await view.save();
    }
  }

  // Tells the targets in the note that lead to the file. They come decoded as
  // Obsidian reads them, and it resolves "./", "../", and "/" from the note.
  private linksTo(file: TFile, note: TFile): (target: string) => boolean {
    return (target) => {
      const linkPath = getLinkpath(target).replace(/\\/g, "/");
      return this.app.metadataCache.getFirstLinkpathDest(linkPath, note.path) === file;
    };
  }

  // Also if only some of the links could be changed, or the note isn't saved yet.
  private async isInNote(outputFile: TFile, note: TFile): Promise<boolean> {
    const edited = this.findNoteEditor(note).view?.state.doc.toString() ?? "";
    const saved = await this.app.vault.read(note).catch(() => "");
    return [edited, saved].some((text) => this.isEmbedded(outputFile, text, note));
  }

  // The plugin has just made this file, so it isn't kept in trash. Never throws,
  // so that a failed cleanup doesn't hide why it was needed.
  private async removeGeneratedOutput(outputFile: TFile, note: TFile): Promise<void> {
    try {
      if (await this.isInNote(outputFile, note)) return;
      await this.app.vault.delete(outputFile);
    } catch (cleanupError: unknown) {
      console.error("Failed to remove generated image output", {
        cleanupError,
        outputPath: outputFile.path,
      });
    }
  }

  async loadSettings(): Promise<void> {
    const data: unknown = await this.loadData();
    this.settings = parseSettings(data);
    // Obsidian returns null if there is no file yet, and undefined if it can't
    // be read. With the default settings, images would be converted even if the
    // user has turned that off.
    const isUnreadable = data === undefined && (await this.hasSettingsFile());
    if (!isUnreadable) return;
    this.settings.mode = "off";
    new Notice(
      "AVIFicator Standalone is off: its settings file is damaged. Choose the settings again.",
      0
    );
  }

  private async hasSettingsFile(): Promise<boolean> {
    const { dir } = this.manifest;
    return dir !== undefined && (await this.app.vault.adapter.exists(`${dir}/data.json`));
  }

  // They came with sync from another device.
  async onExternalSettingsChange(): Promise<void> {
    const data: unknown = await this.loadData();
    // The file can't be read, for example because of a merge conflict in it.
    if (!data) return;
    this.settings = parseSettings(data);
    this.updateStatusBar();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
