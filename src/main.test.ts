import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import { createContext, runInContext } from "node:vm";
import { history, redo, undo } from "@codemirror/commands";
import { EditorState, Transaction } from "@codemirror/state";
import type { App, DataWriteOptions, PluginManifest, TFile } from "obsidian";
import type AVIFicatorPlugin from "./main";
import type { ConversionOptions } from "./image/converter";
import type { ConvertibleFormat } from "./image/formats";
import type { InsertWindow } from "./insert-window";
import { UnreadableImageError } from "./image/read-pixels";

class TestFile {
  readonly stat = { ctime: 1000, mtime: 2000, size: 3 };

  constructor(public path: string) {}

  get name(): string {
    return posix.basename(this.path);
  }

  get extension(): string {
    return posix.extname(this.path).slice(1);
  }

  get basename(): string {
    return this.name.slice(0, -(this.extension.length + 1));
  }
}

class TestMarkdownView {
  file: TFile | null = null;
  mode = "source";
  getMode(): string { return this.mode; }
  async save(): Promise<void> {}
}

class TestAdapter {
  getBasePath(): string {
    return "/vault";
  }

  getFullPath(path: string): string {
    return posix.join(this.getBasePath(), path);
  }
}

type SaveAttachment = (name: string, extension: string, data: ArrayBuffer) => Promise<TFile>;

interface Target {
  fileName: string;
  vaultPath: string;
}

interface PluginUnderTest {
  app: { saveAttachment?: SaveAttachment };
  insertWindow: InsertWindow;
  handleEditedNote(note: TFile, text: string): void;
  settings: {
    mode: string;
    formats: Record<string, { rename: boolean; convert: boolean }>;
    fileNameTemplate: string;
    replaceSpaces: boolean;
    shortFileNames: boolean;
    animatedImageAction: string;
    quality: number;
    encodingSpeed: number;
    limitImageSize: boolean;
    maxImageSize: number;
  };
  onload(): Promise<void>;
  onunload(): void;
  handleNewImage(file: TFile, note: TFile): void;
  handleEditorDrop(evt: object, editor: object, info: { file: TFile }): void;
  renameLinkedImage(file: TFile, note: TFile, naming?: typeof NAMING): Promise<void>;
  convertLinkedImage(
    file: TFile, note: TFile, format: ConvertibleFormat, rename: boolean,
    options?: ConversionOptions, naming?: typeof NAMING
  ): Promise<void>;
  onExternalSettingsChange(): Promise<void>;
  loadData(): Promise<unknown>;
  loadSettings(): Promise<void>;
  updateStatusBar(): void;
  reserveOutputTarget(
    file?: TFile, note?: TFile, extension?: string, naming?: typeof NAMING | null
  ): Promise<Target>;
  converter: { convert(...args: unknown[]): Promise<Uint8Array> };
  createAvif(
    fileName: string, data: Uint8Array, format: ConvertibleFormat, target: Target,
    options?: ConversionOptions
  ): Promise<TFile>;
}

const NAMING = { template: "Shot {counter}", replaceSpaces: false, shortFileNames: false, date: new Date(), animatedImageAction: "skip" };

// Obsidian's global sleep().
const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
let sleep = realSleep;

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

// Obsidian's editor and the CodeMirror view in it.
function editorOf(page: { text: string; isDirty?: boolean }) {
  // The replaced parts of the text.
  const changes: string[] = [];
  let state = EditorState.create({ extensions: [history()] });
  return {
    changes,
    cm: {
      contentDOM: { querySelector: (_selector: string): object | null => null },
      get state(): EditorState {
        // The test has changed the text itself.
        if (state.doc.toString() !== page.text) {
          state = EditorState.create({ doc: page.text, extensions: [history()] });
        }
        return state;
      },
      dispatch(transactions: readonly Transaction[]): void {
        for (const { changes: changed, startState, state: next } of transactions) {
          changed.iterChanges((from, to) => {
            if (from < to) changes.push(startState.sliceDoc(from, to));
          });
          if (!changed.empty) page.isDirty = true;
          state = next;
        }
        page.text = state.doc.toString();
      },
    },
  };
}

function file(path: string): TFile {
  return new TestFile(path) as unknown as TFile;
}

type Listener = (...args: unknown[]) => void;
const commands = new WeakMap<object, string[]>();
const notices: string[] = [];

// As app.workspace and app.vault: remembers who listens to what.
function eventSource<T extends object>(rest: T): T & { emit: (name: string, ...args: unknown[]) => void } {
  const all = new Map<string, Listener[]>();
  return {
    ...rest,
    on: (name: string, listener: Listener): object => {
      all.set(name, [...(all.get(name) ?? []), listener]);
      return {};
    },
    emit: (name: string, ...args: unknown[]): void => {
      for (const listener of all.get(name) ?? []) listener(...args);
    },
  };
}

// Obsidian supplies these classes at runtime; Node tests use a scoped stub.
function createPlugin(app: object, platform: object = {}, manifest: object = {}): PluginUnderTest {
  const chainable: object = new Proxy({}, { get: () => () => chainable });
  const obsidian = {
    Plugin: class {
      private readonly cleanups: (() => void)[] = [];
      constructor(public app: App, public manifest: PluginManifest) {
        commands.set(this, []);
      }
      async loadData(): Promise<null> { return null; }
      addSettingTab(): void {}
      addStatusBarItem(): object {
        commands.get(this)?.push("status bar");
        return chainable;
      }
      addCommand({ id }: { id: string }): void { commands.get(this)?.push(id); }
      registerEditorExtension(): void {}
      registerDomEvent(): void {}
      registerEvent(): void {}
      register(cleanup: () => void): void { this.cleanups.push(cleanup); }
      // As Obsidian does when the plugin is turned off.
      unload(this: { onunload?(): void; cleanups: (() => void)[] }): void {
        this.onunload?.();
        for (const cleanup of this.cleanups) cleanup();
      }
    },
    TFile: TestFile,
    FileSystemAdapter: TestAdapter,
    MarkdownView: TestMarkdownView,
    Modal: class {},
    Notice: class {
      constructor(message: string) { notices.push(message); }
      hide(): void {}
    },
    PluginSettingTab: class {},
    AbstractInputSuggest: class {},
    getLinkpath: (target: string): string => target.split("#")[0] ?? "",
    moment: (date: Date) => ({
      format: (format: string): string => (format === "at" ? format + date.getTime() : format),
    }),
    Platform: { isMacOS: false, isWin: false, isMobile: false, ...platform },
    // As Obsidian's own.
    normalizePath: (path: string): string =>
      path
        .replace(/([\\/])+/g, "/")
        .replace(/(^\/+|\/+$)/g, "")
        .replace(/\u00A0|\u202F/g, " ")
        .normalize("NFC"),
  };
  const context = createContext({
    console,
    // Not the context's own: tests throw errors and set the time.
    Error,
    Date,
    window: { setTimeout, clearTimeout },
    sleep: (ms: number): Promise<void> => sleep(ms),
  });
  // The modules that use Obsidian get the stub; Node loads the others itself.
  const load = (id: string): unknown => {
    if (id === "obsidian") return obsidian;
    if (!id.startsWith("./")) return require(id);
    const code = readFileSync(join(__dirname, `${id}.js`), "utf8");
    if (!code.includes('require("obsidian")')) return require(id);
    const loaded = { exports: {} };
    const run = runInContext(`(function (module, exports, require) {${code}\n})`, context) as (
      ...args: unknown[]
    ) => void;
    run(loaded, loaded.exports, load);
    return loaded.exports;
  };
  const { default: Plugin } = load("./main") as { default: typeof AVIFicatorPlugin };
  const plugin = new Plugin(app as App, manifest as PluginManifest);
  return plugin as unknown as PluginUnderTest;
}

const unload = (plugin: PluginUnderTest): void =>
  (plugin as unknown as { unload(): void }).unload();

function createImageFixture(outputName = "renamed.png") {
  const note = file("note.md");
  const image = file("attachments/image.png");
  const output = file(`attachments/${outputName}`);
  const bytes = Uint8Array.from([1, 2, 3]).buffer;
  const files = new Map([[image.path, { file: image, data: bytes }]]);
  const deleted: TFile[] = [];
  const state = {
    content: "![[image.png]]",
    diskStat: { ...image.stat, type: "file" },
    canFindOutput: true,
  };
  const resolvedLinks: Record<string, Record<string, number>> = {
    [note.path]: { [image.path]: 1 },
  };
  const vault = eventSource({
    adapter: Object.assign(new TestAdapter(), {
      stat: async () => ({ ...state.diskStat }),
    }),
    read: async (): Promise<string> => state.content,
    readBinary: async (source: TFile): Promise<ArrayBuffer> => {
      const stored = files.get(source.path);
      assert.ok(stored);
      return stored.data;
    },
    createBinary: async (
      path: string, data: ArrayBuffer, options?: DataWriteOptions
    ): Promise<TFile> => {
      if (files.has(path)) throw new Error("File already exists");
      assert.equal(path, output.path);
      output.stat.ctime = options?.ctime ?? output.stat.ctime;
      output.stat.mtime = options?.mtime ?? output.stat.mtime;
      files.set(path, { file: output, data });
      return output;
    },
    getFileByPath: (path: string): TFile | null => (path === note.path ? note : null),
    process: async (_note: TFile, transform: (value: string) => string): Promise<void> => {
      state.content = transform(state.content);
    },
    delete: async (original: TFile): Promise<void> => {
      assert.equal(files.get(original.path)?.file, original);
      files.delete(original.path);
      deleted.push(original);
    },
  });
  const workspace = eventSource({
    getLeavesOfType: (_type?: string): { view: object }[] => [],
    getActiveFile: (): TFile => note,
    activeEditor: null as object | null,
  });
  const plugin = createPlugin({
    vault,
    workspace,
    metadataCache: {
      getFirstLinkpathDest: (target: string): TFile | null => {
        if (posix.basename(target) === output.name) return state.canFindOutput ? output : null;
        return (
          files.get(target)?.file ??
          [...files.values()].find((stored) => stored.file.name === target)?.file ?? null
        );
      },
      resolvedLinks,
    },
  });
  plugin.reserveOutputTarget = async () => ({
    fileName: output.name, vaultPath: output.path,
  });
  return {
    note, image, output, bytes, files, deleted, state, resolvedLinks, vault, workspace, plugin,
  };
}

for (const target of ["image.png", "attachments/image.png"]) {
  void test(`renaming preserves a new image's link using ${target}`, async () => {
    const { note, image, output, bytes, files, state, vault, plugin } = createImageFixture();
    const originalPath = image.path;
    const replacement = file(originalPath);
    const { createBinary, delete: remove } = vault;
    vault.createBinary = async (path, data, options) => {
      assert.deepEqual(data, bytes);
      assert.equal(options?.ctime, image.stat.ctime);
      assert.equal(options?.mtime, image.stat.mtime);
      const copy = await createBinary(path, data, options);
      state.content += "\n![[attachments/image.png]]";
      return copy;
    };
    vault.delete = async (original) => {
      await remove(original);
      if (original === image) {
        files.set(originalPath, { file: replacement, data: bytes });
        state.content += `\n![[${target}]]`;
      }
    };

    await plugin.renameLinkedImage(image, note);

    assert.equal(state.content, `![[renamed.png]]\n![[attachments/renamed.png]]\n![[${target}]]`);
    assert.equal(files.get(originalPath)?.file, replacement);
    assert.equal(files.get(output.path)?.file, output);
  });
}

for (const failure of ["copy", "links", "missing-link", "unlink"] as const) {
  void test(`renaming preserves image data when ${failure} fails`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    const { note, image, output, bytes, files, deleted, state, vault, plugin } = createImageFixture();
    const existingOutput = file(output.path);
    if (failure === "copy") files.set(output.path, { file: existingOutput, data: bytes });
    const { createBinary, process, delete: remove } = vault;
    vault.createBinary = async (...args) => {
      assert.deepEqual(args[1], bytes);
      const copy = await createBinary(...args);
      if (failure === "missing-link") state.content = "The embed was removed";
      return copy;
    };
    vault.process = async (...args) => {
      if (failure === "links") throw new Error("Could not save the note");
      await process(...args);
    };
    vault.delete = async (original) => {
      if (original === image && failure === "unlink") {
        throw new Error("Could not remove the original");
      }
      await remove(original);
    };

    await plugin.renameLinkedImage(image, note);

    assert.equal(files.get(image.path)?.file, image);
    if (failure === "copy") {
      assert.equal(files.get(output.path)?.file, existingOutput);
      assert.equal(state.content, "![[image.png]]");
      assert.deepEqual(deleted, []);
    } else if (failure === "unlink") {
      assert.equal(files.get(output.path)?.file, output);
      assert.equal(state.content, "![[renamed.png]]");
      assert.deepEqual(deleted, []);
    } else {
      assert.equal(files.has(output.path), false);
      assert.equal(state.content, failure === "links" ? "![[image.png]]" : "The embed was removed");
      assert.deepEqual(deleted, [output]);
    }
  });
}

void test("conversion updates links added while creating the AVIF before deleting the image", async () => {
  const { note, image, output, deleted, state, vault, plugin } = createImageFixture("output.avif");
  const { delete: remove } = vault;
  vault.delete = async (original) => {
    assert.equal(state.content, "![[output.avif]]\n![[attachments/output.avif]]");
    await remove(original);
  };
  plugin.createAvif = async () => {
    state.content += "\n![[attachments/image.png]]";
    return output;
  };

  await plugin.convertLinkedImage(image, note, "PNG", true);

  assert.equal(state.content, "![[output.avif]]\n![[attachments/output.avif]]");
  assert.deepEqual(deleted, [image]);
});

// A template may have a no-break space, or a letter and its accent typed apart.
void test("output names have the spaces and letters the vault saves them with", async () => {
  const plugin = createPlugin({
    vault: { adapter: { exists: async (): Promise<boolean> => false } },
    metadataCache: { getFirstLinkpathDest: (): TFile | null => null },
  });

  const target = await plugin.reserveOutputTarget(
    file("attachments/image.png"),
    file("note.md"),
    "avif",
    { ...NAMING, template: "Cafe\u0301\u00A0{counter}" }
  );

  assert.equal(target.fileName, "Caf\u00E9 000.avif");
  assert.equal(target.vaultPath, "attachments/Caf\u00E9 000.avif");
});

// The first one isn't in the vault until it has been converted.
void test("images converted at the same time get different names", async () => {
  const plugin = createPlugin({
    vault: { adapter: { exists: async (): Promise<boolean> => false } },
    metadataCache: { getFirstLinkpathDest: (): TFile | null => null },
  });
  const reserve = (path: string) =>
    plugin.reserveOutputTarget(file(path), file("note.md"), "avif", NAMING);

  const targets = await Promise.all([reserve("a/image.png"), reserve("b/image.png")]);

  assert.deepEqual(targets.map(({ vaultPath }) => vaultPath), ["a/Shot 000.avif", "b/Shot 001.avif"]);
});

void test("an image that has the right name already stays as it is", async () => {
  const { note, image, files, deleted, state, vault, plugin } = createImageFixture();
  Object.assign(vault.adapter, { exists: async (): Promise<boolean> => true });
  plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
  plugin.settings.fileNameTemplate = "IMAGE";
  notices.length = 0;

  await plugin.renameLinkedImage(image, note);
  await plugin.renameLinkedImage(image, note);

  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual([[...files.keys()], deleted, notices], [[image.path], [], []]);
});

// The defaults would convert images and delete the originals.
void test("is off if it can't read its settings", async () => {
  const dir = ".obsidian/plugins/avificator-standalone";
  for (const [data, exists, mode] of [
    [undefined, true, "off"],
    // A new installation.
    [null, false, "convert"],
    // On phones, a missing file may look like a damaged one.
    [undefined, false, "convert"],
    [{ mode: "rename" }, true, "rename"],
  ] as const) {
    const adapter = {
      exists: async (path: string) => {
        assert.equal(path, `${dir}/data.json`);
        return exists;
      },
    };
    const plugin = createPlugin({ vault: { adapter } }, {}, { dir });
    plugin.loadData = async () => data;
    notices.length = 0;
    await plugin.loadSettings();
    assert.equal(plugin.settings.mode, mode);
    assert.equal(notices.length, mode === "off" ? 1 : 0);
  }
});

void test("takes over settings that come with sync", async () => {
  const plugin = createPlugin({});
  let updates = 0;
  plugin.updateStatusBar = () => updates++;
  plugin.loadData = async () => ({ mode: "rename", quality: 61 });
  await plugin.onExternalSettingsChange();
  // Obsidian couldn't read the file. The default is to convert.
  plugin.loadData = async () => undefined;
  await plugin.onExternalSettingsChange();
  assert.deepEqual([plugin.settings.mode, plugin.settings.quality], ["rename", 61]);
  assert.equal(updates, 1);
});

// A link by name alone would resolve to the other file, whatever its folder or
// case.
void test("output names skip names other files in the vault have", async () => {
  const taken = file("Work/SHOT 000.avif");
  const plugin = createPlugin({
    vault: { adapter: { exists: async (): Promise<boolean> => false } },
    metadataCache: {
      // As Obsidian resolves a link that is only a name.
      getFirstLinkpathDest: (linkpath: string): TFile | null =>
        linkpath.toLowerCase() === taken.name.toLowerCase() ? taken : null,
    },
  });

  const target = await plugin.reserveOutputTarget(
    file("attachments/image.png"),
    file("note.md"),
    "avif",
    NAMING
  );

  assert.equal(target.vaultPath, "attachments/Shot 001.avif");
});

for (const action of ["renaming", "conversion"] as const) {
  const run = (fixture: ReturnType<typeof createImageFixture>): Promise<void> =>
    action === "renaming"
      ? fixture.plugin.renameLinkedImage(fixture.image, fixture.note)
      : fixture.plugin.convertLinkedImage(fixture.image, fixture.note, "PNG", true);
  const outputName = action === "renaming" ? "renamed.png" : "output.avif";
  const prepare = (fixture: ReturnType<typeof createImageFixture>): void => {
    fixture.plugin.createAvif = async (_fileName, _data, _format, { vaultPath }) => {
      fixture.files.set(vaultPath, { file: fixture.output, data: fixture.bytes });
      return fixture.output;
    };
  };

  // Such an image came some other way, for example with sync.
  void test(`${action} leaves alone an image other notes link to, and says so`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    fixture.resolvedLinks["other.md"] = { [fixture.image.path]: 1 };
    notices.length = 0;

    await run(fixture);

    assert.equal(fixture.state.content, "![[image.png]]");
    assert.equal(fixture.files.has(fixture.output.path), false);
    assert.deepEqual(fixture.deleted, []);
    assert.deepEqual(notices, ["Left as is: image.png is also linked from other.md"]);
  });

  // The phone app hands over whatever it got of a large file.
  void test(`${action} leaves alone an image that wasn't read in full`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    for (const size of [0, 2]) {
      const fixture = createImageFixture(outputName);
      prepare(fixture);
      fixture.files.set(fixture.image.path, { file: fixture.image, data: new ArrayBuffer(size) });

      await run(fixture);

      assert.equal(fixture.state.content, "![[image.png]]");
      assert.deepEqual([[...fixture.files.keys()], fixture.deleted], [[fixture.image.path], []]);
    }
  });

  // Until Obsidian saves the note, up to 2 seconds later, the link isn't on disk.
  void test(`${action} saves the open note before reading and changing it`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, state, workspace, deleted, image } = fixture;
    prepare(fixture);
    const view = Object.assign(new TestMarkdownView(), { file: note });
    const other = Object.assign(new TestMarkdownView(), {
      file: file("other.md"),
      save: async () => assert.fail("Another note was saved"),
    });
    workspace.getLeavesOfType = () => [{ view: other }, { view }, { view: {} }];
    const unsaved = ["![[image.png]]", "![[image.png]] typed meanwhile"];
    view.save = async () => {
      state.content = unsaved.shift() ?? state.content;
    };
    state.content = "";

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]] typed meanwhile`);
    assert.deepEqual(deleted, [image]);
  });

  // The editor in a canvas card or page preview ignores changes to the file
  // while it has unsaved text, and then writes its own text over them.
  void test(`${action} changes the link in the editor of a canvas card`, async (context) => {
    for (const [section, rest, isDeleted] of [
      ["Typing ![[image.png]] here", "", true],
      ["Typing here", "![[image.png]]", true],
      // Still linked from a part that the editor doesn't show.
      ["Typing ![[image.png]] here", "![[image.png]]", false],
    ] as const) {
      const fixture = createImageFixture(outputName);
      const { note, image, deleted, state, vault, workspace } = fixture;
      prepare(fixture);
      const card = { text: section as string, rest: rest as string, isDirty: true };
      const editor = editorOf(card);
      const save = (): void => {
        if (card.isDirty) state.content = card.text + card.rest;
        card.isDirty = false;
      };
      state.content = section + rest;
      const { process } = vault;
      vault.process = async (...args) => {
        await process(...args);
        card.rest = state.content.slice(card.text.length);
      };
      workspace.activeEditor = { file: note, editor };
      fixture.plugin.handleEditedNote(note, "");
      // Once, after the change.
      sleep = async (ms) => {
        // The editor hasn't saved the text yet.
        if (ms < 2000) return;
        card.text += "!";
        card.isDirty = true;
        save();
      };
      context.after(() => (sleep = realSleep));

      await run(fixture);

      const link = `![[${outputName}]]`;
      const expected = section.replace("![[image.png]]", link) + "!";
      assert.equal(state.content, expected + (isDeleted ? rest.replace("![[image.png]]", link) : rest));
      assert.deepEqual(deleted, isDeleted ? [image] : []);
      // As a whole, or undoing the paste would leave the new name as text.
      assert.deepEqual(editor.changes, section.includes("![[") ? ["![[image.png]]"] : []);
    }
  });

  void test(`${action} keeps the cursor where it is, even in the embed`, async () => {
    for (const [before, after] of [
      ["![[image.png|30", "]] end"], ["![[image.png]] typing", " end"], ["start", " ![[image.png]]"],
    ] as const) {
      const fixture = createImageFixture(outputName);
      const { note, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: before + after };
      state.content = page.text;
      const editor = editorOf(page);
      editor.cm.dispatch([editor.cm.state.update({ selection: { anchor: before.length } })]);
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        state.content = page.text;
      };
      workspace.activeEditor = view;

      await run(fixture);

      const { doc, selection } = editor.cm.state;
      assert.equal(doc.sliceString(0, selection.main.head), before.replace("image.png", outputName));
      assert.equal(doc.sliceString(selection.main.head), after.replace("image.png", outputName));
    }
  });

  // Obsidian closes a table cell that is being edited if the file changes.
  void test(`${action} changes the link in the editor of the open note`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    for (const canSave of [true, false]) {
      const fixture = createImageFixture(outputName);
      const { note, image, output, files, deleted, state, vault, workspace } = fixture;
      prepare(fixture);
      const page = { text: state.content };
      const view = Object.assign(new TestMarkdownView(), { file: note, editor: editorOf(page) });
      view.save = async () => {
        if (page.text.includes(outputName) && !canSave) throw new Error("The disk is full");
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;
      vault.process = async () => assert.fail("The file was changed");

      await run(fixture);

      assert.equal(page.text, `![[${outputName}]]`);
      assert.equal(state.content, canSave ? page.text : "![[image.png]]");
      // The editor needs the output, and the file on disk the original.
      assert.equal(files.get(output.path)?.file, output);
      assert.deepEqual(deleted, canSave ? [image] : []);
    }
  });

  // Undone, the old link would lead to the deleted original.
  void test(`${action} never brings the old link back, and undoes the image if it was added last`, async () => {
    const [old, added, other] = ["![[image.png]]", `![[${outputName}]]`, "\n\n![[other.png]]"];
    const badges = "![a](b.svg)".repeat(50);
    // The last text may be added over a selection of so many characters.
    for (const [typed, steps, selected = 0] of [
      [["Typed. ", old], ["Typed. ", ""]],
      // Obsidian inserts several images one by one.
      [["Typed. ", old, other], [`Typed. ${other}`, "Typed. ", ""]],
      [["Typed. ", "Word", old], ["Typed. ", "Typed. Word", "Typed. ", ""], 4],
      // The first step has to undo what the user has typed last.
      [["Typed. ", old, " More."], [`Typed. ${added}`, added]],
      [["Typed. ", old, `${badges} More.`], [`Typed. ${added}`, added]],
      [["Typed. ", old, other, "\n"], [`Typed. ${added}${other}`, `Typed. ${added}`, added]],
    ] as [string[], string[], number?][]) {
      const fixture = createImageFixture(outputName);
      const { note, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: "" };
      const editor = editorOf(page);
      const { cm } = editor;
      for (const [index, insert] of typed.entries()) {
        const to = cm.state.doc.length;
        const from = index === typed.length - 1 ? to - selected : to;
        const spec = { changes: { from, to, insert }, selection: { anchor: from + insert.length } };
        cm.dispatch([cm.state.update({ ...spec, userEvent: "input.paste" })]);
      }
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;

      await run(fixture);

      const last = typed[typed.length - 1] ?? "";
      const before = typed.slice(0, -1).join("");
      const converted = (before.slice(0, before.length - selected) + last).replace(old, added);
      assert.equal(page.text, converted);
      assert.equal(cm.state.selection.main.head, page.text.length);
      const undone: string[] = [];
      while (undo({ state: cm.state, dispatch: (change) => cm.dispatch([change]) })) {
        undone.push(page.text);
      }
      assert.deepEqual(undone, steps);
      while (redo({ state: cm.state, dispatch: (change) => cm.dispatch([change]) }));
      assert.equal(page.text, converted);
    }
  });

  // Obsidian loses the second of two changes, and the image with it.
  void test(`${action} makes a single change if a table cell is being edited`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, state, workspace } = fixture;
    prepare(fixture);
    const page = { text: "" };
    const editor = editorOf(page);
    const { cm } = editor;
    const insert = "![[image.png]]";
    cm.dispatch([cm.state.update({ changes: { from: 0, insert } })]);
    cm.contentDOM.querySelector = (selector) => (selector === ".cm-editor" ? {} : null);
    const { dispatch } = cm;
    const counts: number[] = [];
    cm.dispatch = (transactions) => {
      counts.push(transactions.length);
      dispatch.call(cm, transactions);
    };
    const view = Object.assign(new TestMarkdownView(), { file: note, editor });
    view.save = async () => {
      state.content = page.text;
    };
    workspace.activeEditor = view;

    await run(fixture);

    assert.equal(page.text, `![[${outputName}]]`);
    assert.deepEqual(counts, [1]);
  });

  // Obsidian writes the old text on disk before it clears the editor for the
  // other note, and doesn't see what changes meanwhile.
  void test(`${action} changes the file if the user opens another note just then`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, workspace } = fixture;
    prepare(fixture);
    const page = { text: state.content };
    const view = Object.assign(new TestMarkdownView(), {
      file: note as TFile | null, editor: editorOf(page),
    });
    view.save = async () => {
      if (!page.text.includes(outputName)) return;
      page.text = "The other note";
      view.file = file("other.md");
    };
    workspace.getLeavesOfType = () => [{ view }];
    workspace.activeEditor = view;

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]]`);
    assert.equal(page.text, "The other note");
    assert.deepEqual(deleted, [image]);
  });

  // Obsidian would merge the text of both panes, and typed letters would double.
  void test(`${action} saves only the pane or card that is being edited`, async () => {
    for (const isPane of [true, false]) {
      const fixture = createImageFixture(outputName);
      const { note, image, deleted, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: state.content };
      const save = async (): Promise<void> => {
        state.content = page.text;
      };
      const active = isPane ? new TestMarkdownView() : {};
      Object.assign(active, { file: note, editor: editorOf(page), save });
      const other = Object.assign(new TestMarkdownView(), {
        file: note,
        editor: editorOf({ text: state.content }),
        save: async () => assert.fail("The other pane was saved"),
      });
      workspace.getLeavesOfType = () => [{ view: other }, ...(isPane ? [{ view: active }] : [])];
      workspace.activeEditor = active;
      if (!isPane) sleep = save;
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }
      assert.equal(state.content, `![[${outputName}]]`);
      assert.deepEqual(other.editor.changes, []);
      assert.deepEqual(deleted, [image]);
    }
  });

  // Obsidian hands a change in a table cell over to the cell's own editor a moment
  // later, and loses it if the user types in that moment.
  void test(`${action} makes sure a change in a table cell arrives`, async () => {
    for (const lostCount of [0, 1, Infinity]) {
      const fixture = createImageFixture(outputName);
      const { note, image, output, deleted, state, workspace } = fixture;
      prepare(fixture);
      const page = { text: state.content };
      const editor = editorOf(page);
      const { dispatch } = editor.cm;
      let count = 0;
      editor.cm.dispatch = (change) => {
        if (count++ >= lostCount) setTimeout(() => dispatch.call(editor.cm, change), 1);
      };
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;
      if (lostCount > 1) sleep = async () => {};
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }

      assert.equal(state.content, `![[${outputName}]]`, `${lostCount} lost`);
      // Changing the file closes the cell, so that is the last resort.
      assert.equal(page.text === state.content, lostCount <= 1);
      assert.deepEqual(deleted, [image]);
      assert.equal(fixture.files.get(output.path)?.file, output);
    }
  });

  void test(`${action} leaves no new image if the note is deleted meanwhile`, async () => {
    const fixture = createImageFixture(outputName);
    const { output, files, deleted, vault } = fixture;
    prepare(fixture);
    const { read } = vault;
    vault.read = async (...args) => {
      if (files.has(output.path)) throw new Error("ENOENT");
      return read(...args);
    };
    vault.process = async () => {
      throw new Error("ENOENT");
    };

    await run(fixture);

    assert.deepEqual(deleted, [output]);
  });

  // The embed in the text is changed, but the one in the table cell isn't.
  void test(`${action} keeps the new image if only some links could be changed`, async () => {
    for (const isDiskFull of [true, false]) {
      const fixture = createImageFixture(outputName);
      const { note, image, output, deleted, state, vault, workspace } = fixture;
      prepare(fixture);
      const page = { text: "![[image.png]] | ![[image.png]] |" };
      state.content = page.text;
      const editor = editorOf(page);
      editor.cm.dispatch = () => {
        page.text = `![[${outputName}]] | ![[image.png]] |`;
      };
      const view = Object.assign(new TestMarkdownView(), { file: note, editor });
      view.save = async () => {
        if (isDiskFull && page.text.includes(outputName)) throw new Error("ENOSPC");
        state.content = page.text;
      };
      workspace.getLeavesOfType = () => [{ view }];
      workspace.activeEditor = view;
      const { process } = vault;
      vault.process = async (...args) => {
        if (isDiskFull) throw new Error("ENOSPC");
        // The user has just deleted the embed in the cell and closed the note.
        state.content = `![[${outputName}]] |  |`;
        workspace.getLeavesOfType = () => [];
        workspace.activeEditor = null;
        return process(...args);
      };
      sleep = async () => {};
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }

      assert.equal(fixture.files.get(output.path)?.file, output, `${isDiskFull}`);
      assert.ok(!deleted.includes(output));
      // Nothing leads to the original any more if the other embed is gone.
      assert.deepEqual(deleted, isDiskFull ? [] : [image]);
    }
  });

  // Obsidian saves the text of a footnote in the sidebar up to 2 seconds after
  // the user has left it, over any change of the file, and doesn't tell where it
  // is edited. Some versions do so with canvas cards too.
  void test(`${action} lets a footnote or card save its text first`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, workspace, plugin } = fixture;
    prepare(fixture);
    const typed = `${state.content} typed`;
    plugin.handleEditedNote(note, "");
    let waits = 0;
    sleep = async (ms) => {
      context.mock.timers.setTime(Date.now() + ms);
      if (ms < 2000) return;
      waits++;
      // The user goes on typing for a while.
      if (waits === 1) plugin.handleEditedNote(note, "");
      else state.content = typed;
    };
    context.after(() => (sleep = realSleep));

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]] typed`);
    assert.deepEqual(deleted, [image]);
    assert.equal(waits, 2);

    // What is typed in a pane is saved by the plugin.
    fixture.files.set(image.path, { file: image, data: fixture.bytes });
    fixture.files.delete(fixture.output.path);
    state.content = "![[image.png]]";
    workspace.activeEditor = Object.assign(new TestMarkdownView(), { file: file("other.md") });
    plugin.handleEditedNote(note, "");
    await run(fixture);
    assert.equal(state.content, `![[${outputName}]]`);
    assert.equal(waits, 2);
  });

  // The user has gone on to another note.
  void test(`${action} changes the link in a pane in the background`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, vault, workspace } = fixture;
    prepare(fixture);
    const page = { text: state.content };
    const active = Object.assign(new TestMarkdownView(), {
      file: file("other.md"), editor: editorOf({ text: "![[image.png]]" }),
    });
    const reading = Object.assign(new TestMarkdownView(), {
      file: note, mode: "preview", editor: editorOf({ text: "![[image.png]]" }),
    });
    const pane = Object.assign(new TestMarkdownView(), { file: note, editor: editorOf(page) });
    pane.save = async () => {
      state.content = page.text;
    };
    workspace.getLeavesOfType = () => [active, reading, pane].map((view) => ({ view }));
    workspace.activeEditor = active;
    vault.process = async () => assert.fail("The file was changed");

    await run(fixture);

    assert.equal(state.content, `![[${outputName}]]`);
    assert.deepEqual([active.editor.changes, reading.editor.changes], [[], []]);
    assert.deepEqual(deleted, [image]);
  });

  void test(`${action} leaves alone editors that don't show the note`, async () => {
    const fixture = createImageFixture(outputName);
    const { note, image, deleted, state, workspace } = fixture;
    prepare(fixture);
    const editor = editorOf({ text: "![[image.png]]" });
    const reading = Object.assign(new TestMarkdownView(), { file: note, mode: "preview", editor });
    for (const active of [{ file: file("other.md"), editor }, reading, { file: note }]) {
      workspace.activeEditor = active;
      fixture.files.set(image.path, { file: image, data: fixture.bytes });
      fixture.files.delete(fixture.output.path);
      state.content = "![[image.png]]";
      sleep = async () => {};
      try {
        await run(fixture);
      } finally {
        sleep = realSleep;
      }
      assert.equal(state.content, `![[${outputName}]]`);
      assert.equal(deleted.pop(), image);
    }
    assert.deepEqual(editor.changes, []);
  });

  // The original would be deleted, and the note would show nothing.
  void test(`${action} doesn't write a link that leads nowhere`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    const fixture = createImageFixture(outputName);
    const { image, output, files, deleted, state } = fixture;
    prepare(fixture);
    state.canFindOutput = false;

    await run(fixture);

    assert.equal(state.content, "![[image.png]]");
    assert.equal(files.get(image.path)?.file, image);
    assert.deepEqual(deleted, [output]);
  });

  const otherLinks = {
    "a wiki link": "[[image.png]]",
    "a Markdown link": "[Download](image.png)",
    "a property": '---\ncover: "[[image.png]]"\n---',
  };
  for (const [kind, link] of Object.entries(otherLinks)) {
    void test(`${action} keeps the original the note also links to with ${kind}`, async () => {
      const fixture = createImageFixture(outputName);
      prepare(fixture);
      fixture.state.content = `${link}\n![[image.png]]`;

      await run(fixture);

      assert.equal(fixture.state.content, `${link}\n![[${outputName}]]`);
      assert.equal(fixture.files.get(fixture.image.path)?.file, fixture.image);
      assert.equal(fixture.files.get(fixture.output.path)?.file, fixture.output);
      assert.deepEqual(fixture.deleted, []);
    });
  }

  void test(`${action} keeps the original if another note links to it meanwhile`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    const { process } = fixture.vault;
    fixture.vault.process = async (...args) => {
      await process(...args);
      fixture.resolvedLinks["other.md"] = { [fixture.image.path]: 1 };
    };

    await run(fixture);

    assert.equal(fixture.state.content, `![[${outputName}]]`);
    assert.equal(fixture.files.get(fixture.image.path)?.file, fixture.image);
    assert.equal(fixture.files.get(fixture.output.path)?.file, fixture.output);
    assert.deepEqual(fixture.deleted, []);
  });

  // Runs the change once the copy or the AVIF is made.
  const afterCopy = (fixture: ReturnType<typeof createImageFixture>, change: () => void): void => {
    if (action === "renaming") {
      const { createBinary } = fixture.vault;
      fixture.vault.createBinary = async (...args) => {
        const copy = await createBinary(...args);
        change();
        return copy;
      };
    } else {
      const createAvif = fixture.plugin.createAvif.bind(fixture.plugin);
      fixture.plugin.createAvif = async (...args) => {
        const avif = await createAvif(...args);
        change();
        return avif;
      };
    }
  };

  // Obsidian learns of the link only once that note is saved.
  void test(`${action} keeps the original if its link was just copied to another note`, async (context) => {
    context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    for (const [path, text, seconds, isKept] of [
      ["other.md", "Copied: ![[image.png]]", 5, true],
      ["other.md", "Copied: ![[image.png]]", 60, false],
      ["other.md", "Something else", 5, false],
      ["note.md", "![[image.png]]", 5, false],
      ["deleted.md", "Copied: ![[image.png]]", 5, false],
    ] as const) {
      const fixture = createImageFixture(outputName);
      const { note, image, deleted, state, plugin } = fixture;
      const edited = path === note.path ? note : file(path);
      fixture.vault.getFileByPath = (wanted) =>
        [note, edited].find((each) => each.path === wanted && wanted !== "deleted.md") ?? null;
      prepare(fixture);
      afterCopy(fixture, () => {
        plugin.handleEditedNote(edited, text);
        context.mock.timers.setTime(Date.now() + seconds * 1000);
      });
      await run(fixture);
      assert.equal(state.content, `![[${outputName}]]`);
      assert.deepEqual(deleted, isKept ? [] : [image]);
    }
  });
  const editedBytes = Uint8Array.from([4, 5, 6]).buffer;
  const editImage = (fixture: ReturnType<typeof createImageFixture>): void => {
    fixture.files.set(fixture.image.path, { file: fixture.image, data: editedBytes });
    // A same-size external edit may not have reached Obsidian's cache yet.
    fixture.state.diskStat.mtime += 100;
  };

  // Encoding at a slow speed takes long enough to edit the image meanwhile.
  void test(`${action} leaves an image edited meanwhile as it is`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    afterCopy(fixture, () => editImage(fixture));

    await run(fixture);

    assert.equal(fixture.state.content, "![[image.png]]");
    assert.deepEqual(fixture.files.get(fixture.image.path)?.data, editedBytes);
    assert.equal(fixture.files.has(fixture.output.path), false);
    assert.deepEqual(fixture.deleted, [fixture.output]);
  });

  // Obsidian updates the link to the new path, and the output is in the old
  // folder.
  for (const moment of ["while the copy is made", "right before the note is updated"]) {
    void test(`${action} leaves an image moved ${moment} as it is`, async (context) => {
      context.mock.method(console, "error", (): void => undefined);
      const fixture = createImageFixture(outputName);
      prepare(fixture);
      const { files, image, bytes, state, vault } = fixture;
      const moveImage = (): void => {
        files.delete(image.path);
        image.path = "moved/image.png";
        files.set(image.path, { file: image, data: bytes });
        state.content = "![[moved/image.png]]";
      };
      if (moment === "while the copy is made") {
        afterCopy(fixture, moveImage);
      } else {
        const { process } = vault;
        vault.process = async (...args) => {
          moveImage();
          await process(...args);
        };
      }

      await run(fixture);

      assert.equal(state.content, "![[moved/image.png]]");
      assert.equal(files.get("moved/image.png")?.file, image);
      assert.equal(files.has(fixture.output.path), false);
      assert.deepEqual(fixture.deleted, [fixture.output]);
    });
  }

  void test(`${action} keeps the image if the new file is gone once written`, async (context) => {
    context.mock.method(console, "error", (): void => undefined);
    const fixture = createImageFixture(outputName);
    // Obsidian's createBinary does this, though its types say otherwise.
    const create = async (): Promise<TFile> => null as unknown as TFile;
    fixture.vault.createBinary = create;
    fixture.plugin.createAvif = create;

    await run(fixture);

    assert.equal(fixture.state.content, "![[image.png]]");
    assert.deepEqual([[...fixture.files.keys()], fixture.deleted], [[fixture.image.path], []]);
  });

  void test(`${action} keeps the original edited while the note is updated`, async () => {
    const fixture = createImageFixture(outputName);
    prepare(fixture);
    const { process } = fixture.vault;
    fixture.vault.process = async (...args) => {
      await process(...args);
      editImage(fixture);
    };

    await run(fixture);

    assert.equal(fixture.state.content, `![[${outputName}]]`);
    assert.deepEqual(fixture.files.get(fixture.image.path)?.data, editedBytes);
    assert.equal(fixture.files.get(fixture.output.path)?.file, fixture.output);
    assert.deepEqual(fixture.deleted, []);
  });
}

const pasteImage = (fixture: ReturnType<typeof createImageFixture>): Promise<TFile> => {
  assert.ok(fixture.plugin.app.saveAttachment);
  return fixture.plugin.app.saveAttachment("image", "png", fixture.bytes);
};

// A plugin that has been turned on, with the calls to its two operations.
async function createRunning(platform: object = {}) {
  const note = file("note.md");
  const active = { file: note as TFile | null };
  const loaded: Record<string, unknown> = {};
  const vault = eventSource({
    getFileByPath: (path: string): TFile | null => (path === note.path ? note : null),
  });
  const workspace = eventSource({
    getActiveFile: (): TFile | null => active.file,
    onLayoutReady: (callback: () => void): void => callback(),
  });
  const app = {
    vault,
    workspace,
    plugins: { plugins: loaded },
    // A new file each time, as in Obsidian.
    saveAttachment: (async () => file("image.png")) as SaveAttachment | undefined,
  };
  const plugin = createPlugin(app, platform);
  const processed: string[] = [];
  plugin.convertLinkedImage = async ({ path }, _note, format, rename) => {
    processed.push(`convert ${path} from ${format}${rename ? " and rename" : ""}`);
  };
  plugin.renameLinkedImage = async ({ path }) => {
    processed.push(`rename ${path}`);
  };
  return { plugin, app, vault, workspace, note, active, loaded, processed };
}

void test("a saved image is handled for the open note as the settings say", async () => {
  const { plugin, app, processed } = await createRunning();
  await plugin.onload();

  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  plugin.settings.formats.PNG = { rename: false, convert: true };
  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  plugin.settings.mode = "rename";
  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  plugin.settings.formats.PNG = { rename: true, convert: true };
  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  plugin.settings.mode = "off";
  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  await settle();

  assert.deepEqual(processed, [
    "convert image.png from PNG and rename", "convert image.png from PNG", "rename image.png",
  ]);
});

void test("other files, and images for no note, are left alone", async () => {
  const { plugin, app, active, processed } = await createRunning();
  const saved = { file: file("report.pdf") };
  app.saveAttachment = async () => saved.file;
  await plugin.onload();

  await app.saveAttachment("report", "pdf", new ArrayBuffer(1));
  saved.file = file("image.png");
  active.file = file("Board.canvas");
  await app.saveAttachment("image", "png", new ArrayBuffer(1));
  active.file = null;
  saved.file = file("image.png");
  await app.saveAttachment("image", "png", new ArrayBuffer(1));
  await settle();

  assert.deepEqual(processed, []);
});

void test("while AVIFicator is on, images and drops are left to it", async () => {
  const { plugin, app, loaded, note, processed } = await createRunning();
  loaded.avificator = {};
  await plugin.onload();
  let prevented = false;

  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  plugin.handleEditorDrop(
    { ...addressDrop([["/home/a.png", "a.png"]]), preventDefault: () => (prevented = true) },
    {}, { file: note }
  );
  await settle();

  assert.deepEqual(processed, []);
  assert.equal(prevented, false);
});

void test("turning the plugin off gives Obsidian its method back", async () => {
  const { plugin, app, processed } = await createRunning();
  const original = app.saveAttachment;
  await plugin.onload();
  assert.notEqual(app.saveAttachment, original);

  unload(plugin);

  assert.equal(app.saveAttachment, original);
  await app.saveAttachment?.("image", "png", new ArrayBuffer(1));
  assert.deepEqual(processed, []);
});

void test("only computers have a status bar", async () => {
  const desktop = await createRunning();
  await desktop.plugin.onload();
  const phone = await createRunning({ isMobile: true });
  await phone.plugin.onload();

  const modes = ["switch-mode-convert", "switch-mode-rename", "switch-mode-off"];
  assert.deepEqual(commands.get(desktop.plugin), ["status bar", ...modes]);
  assert.deepEqual(commands.get(phone.plugin), modes);
});

// If Obsidian no longer has saveAttachment().
async function createWithoutHook(context: TestContext) {
  context.mock.method(console, "warn", (): void => undefined);
  const running = await createRunning();
  delete running.app.saveAttachment;
  await running.plugin.onload();
  const paste = {
    defaultPrevented: false,
    clipboardData: { items: [{ kind: "file" }], getData: (): string => "" },
  };
  return { ...running, paste };
}

// Sync may bring an image already linked in the note right after a paste.
void test("without the hook, only as many new images as a paste brings are handled", async (context) => {
  const { vault, workspace, note, processed, paste } = await createWithoutHook(context);
  vault.emit("create", file("attachments/before.png"));
  workspace.emit("editor-paste", paste, {}, { file: note });
  vault.emit("create", file("Synced note.md"));
  vault.emit("create", file("attachments/Pasted image.png"));
  vault.emit("create", file("attachments/synced.png"));
  await settle();

  assert.deepEqual(processed, ["convert attachments/Pasted image.png from PNG and rename"]);
});

// The AVIF appears while more of the pasted files are still expected.
void test("without the hook, the plugin's own files are ignored", async (context) => {
  const { plugin, vault, workspace, note, processed, paste } = await createWithoutHook(context);
  plugin.converter.convert = async () => new Uint8Array(1);
  Object.assign(vault, {
    adapter: { exists: async (): Promise<boolean> => false },
    createBinary: async (path: string): Promise<TFile> => {
      vault.emit("create", file(path));
      return file(path);
    },
  });
  Object.assign(plugin.app, { metadataCache: { getFirstLinkpathDest: (): null => null } });
  workspace.emit("editor-paste", paste, {}, { file: note });

  const target = await plugin.reserveOutputTarget(
    file("a/image.png"), note, "avif", NAMING
  );
  await plugin.createAvif("image.png", new Uint8Array(1), "PNG", target);
  vault.emit("create", file("a/Pasted image.png"));
  await settle();

  assert.deepEqual(processed, ["convert a/Pasted image.png from PNG and rename"]);
});

// Obsidian then adds no files, though the drop carries some.
void test("without the hook, a drop another plugin has handled is ignored", async (context) => {
  const { plugin, workspace, note } = await createWithoutHook(context);
  const drop = (defaultPrevented: boolean) => ({
    defaultPrevented,
    dataTransfer: { items: [{ kind: "file" }], files: [], getData: (): string => "" },
  });

  workspace.emit("editor-drop", drop(true), {}, { file: note });
  assert.equal(plugin.insertWindow.take(Date.now()), null);
  workspace.emit("editor-drop", drop(false), {}, { file: note });
  assert.equal(plugin.insertWindow.take(Date.now()), note.path);
});

// A drop as Electron gives it on Wayland: files, and only their addresses.
function addressDrop(files: [string, string][], text = "") {
  return {
    defaultPrevented: false,
    ctrlKey: false,
    altKey: false,
    clientX: 0,
    clientY: 0,
    dataTransfer: {
      items: files.map(() => ({ kind: "file" })),
      files: files.map(([, name]) => ({ name, arrayBuffer: async () => new ArrayBuffer(name.length) })),
      getData: (type: string): string => {
        if (type === "text/uri-list") return files.map(([path]) => `file://${encodeURI(path)}`).join("");
        return type === "text/plain" ? text : "";
      },
    },
  };
}

async function createForDrops() {
  const note = file("note.md");
  const info = { file: note };
  const inVault = file("Photos/old.png");
  const created: [string, number][] = [];
  const deleted: string[] = [];
  const inserted: string[] = [];
  const onCopy = { run: (): void => undefined };
  const app = {
    vault: {
      adapter: new TestAdapter(),
      getFileByPath: (path: string): TFile | null => (path === inVault.path ? inVault : null),
      createBinary: async (path: string, data: ArrayBuffer): Promise<TFile> => {
        created.push([path, data.byteLength]);
        onCopy.run();
        return file(path);
      },
      delete: async (copy: TFile): Promise<void> => {
        deleted.push(copy.path);
      },
    },
    fileManager: {
      getAvailablePathForAttachment: async (name: string): Promise<string> => `attachments/${name}`,
      generateMarkdownLink: (image: TFile): string => `[[${image.name}]]`,
    },
  };
  const plugin = createPlugin(app);
  const processed: string[] = [];
  plugin.convertLinkedImage = async ({ path }) => {
    processed.push(path);
  };
  const editor = { replaceSelection: (text: string) => inserted.push(text) };
  // Whether the plugin took over the drop.
  const drop = async (evt: object): Promise<boolean> => {
    let prevented = false;
    plugin.handleEditorDrop({ ...evt, preventDefault: () => (prevented = true) }, editor, info);
    await settle();
    return prevented;
  };
  return { plugin, info, created, deleted, inserted, processed, onCopy, drop };
}

// keepEmbedsInQuotes then keeps them in a quote, as it does with Obsidian's.
void test("dragged images are inserted as Obsidian inserts files, and handled", async () => {
  const { created, inserted, processed, drop } = await createForDrops();
  assert.equal(await drop(addressDrop([["/home/my a.png", "my a.png"], ["/home/b.jpg", "b.jpg"]])), true);
  assert.deepEqual(created, [["attachments/my a.png", 8], ["attachments/b.jpg", 5]]);
  assert.deepEqual(inserted, ["![[my a.png]]\n\n", "![[b.jpg]]"]);
  assert.deepEqual(processed, ["attachments/my a.png", "attachments/b.jpg"]);
});

void test("a dragged image that is in the vault already is only linked", async () => {
  const { created, inserted, processed, drop } = await createForDrops();
  assert.equal(await drop(addressDrop([["/vault/Photos/old.png", "old.png"]])), true);
  assert.deepEqual(inserted, ["![[old.png]]"]);
  assert.deepEqual([created, processed], [[], []]);
});

void test("drops Obsidian handles well are left to it", async () => {
  const { plugin, created, drop } = await createForDrops();
  const images = addressDrop([["/home/a.png", "a.png"]]);
  // It copies the files itself.
  assert.equal(await drop(addressDrop([["/home/a.png", "a.png"]], "file:///home/a.png")), false);
  // It links to the files.
  assert.equal(await drop({ ...images, ctrlKey: true }), false);
  assert.equal(await drop({ ...images, defaultPrevented: true }), false);
  assert.equal(await drop(addressDrop([["/home/a.png", "a.png"], ["/home/b.pdf", "b.pdf"]])), false);
  // The addresses don't match the files.
  assert.equal(await drop(addressDrop([["/home/a.png", "b.png"]])), false);
  plugin.settings.mode = "off";
  assert.equal(await drop(images), false);
  assert.deepEqual(created, []);
});

void test("switching notes during a copy removes only the new copy", async () => {
  const { info, created, deleted, inserted, processed, onCopy, drop } = await createForDrops();
  onCopy.run = () => {
    info.file = file("other.md");
  };
  await drop(addressDrop([["/home/a.png", "a.png"], ["/home/b.png", "b.png"]]));
  assert.deepEqual(created, [["attachments/a.png", 5]]);
  assert.deepEqual(deleted, ["attachments/a.png"]);
  assert.deepEqual([inserted, processed], [[], []]);
});

void test("an image is converted with the settings it was added with", async () => {
  for (const [settings, expected] of [
    [{}, { quality: 80, speed: 8, maxSide: null, stripMetadata: false }],
    [
      {
        quality: 70, encodingSpeed: 6, stripMetadata: true, limitImageSize: true, maxImageSize: 1500,
      },
      { quality: 70, speed: 6, maxSide: 1500, stripMetadata: true },
    ],
  ]) {
    const { note, image, plugin } = createImageFixture("output.avif");
    const used: unknown[] = [];
    plugin.converter.convert = async (_data, _format, options) => {
      used.push({ ...(options as object) });
      return new Uint8Array(1);
    };
    Object.assign(plugin.settings, settings);

    plugin.handleNewImage(image, note);
    // The fields save every character while a new value is typed.
    Object.assign(plugin.settings, {
      quality: 8, encodingSpeed: 4, limitImageSize: true, maxImageSize: 1,
    });
    await settle();

    assert.deepEqual(used, [expected]);
  }
});

// An image in a note whose name takes 200 bytes.
function longNameFixture() {
  const fixture = createImageFixture("output.avif");
  const { note, image, resolvedLinks, plugin } = fixture;
  delete resolvedLinks[note.path];
  note.path = `${"x".repeat(200)}.md`;
  resolvedLinks[note.path] = { [image.path]: 1 };
  plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
  plugin.converter.convert = async () => new Uint8Array(1);
  const run = (mode: string, naming: typeof NAMING): Promise<void> =>
    mode === "rename"
      ? plugin.renameLinkedImage(image, note, naming)
      : plugin.convertLinkedImage(image, note, "PNG", true, undefined, naming);
  return { ...fixture, run };
}

// As in an encrypted folder on Synology.
void test("takes a shorter name if the disk refuses a long one", async (context) => {
  const warn = context.mock.method(console, "warn", (): void => undefined);
  const error = context.mock.method(console, "error", (): void => undefined);
  const long = `${"x".repeat(200)} end`;
  const short = `${"x".repeat(134)} end`;
  for (const [mode, shortFileNames, maxBytes, expected] of [
    ["convert", false, 255, [long]],
    ["convert", false, 143, [long, short]],
    ["rename", false, 143, [long, short]],
    ["convert", true, 143, [short]],
    // The reason is something else.
    ["convert", false, 0, [long, short]],
    ["rename", true, 0, [short]],
  ] as const) {
    const { output, files, state, vault, plugin, run } = longNameFixture();
    Object.assign(vault.adapter, { exists: async (): Promise<boolean> => false });
    const { reservedOutputPaths } = plugin as unknown as { reservedOutputPaths: Set<string> };
    const tried: string[] = [];
    vault.createBinary = async (path, data) => {
      tried.push(posix.basename(path));
      // Obsidian reports the new file while its name is still reserved.
      assert.deepEqual([...reservedOutputPaths], [path]);
      if (Buffer.byteLength(posix.basename(path)) > maxBytes) throw new Error("ENAMETOOLONG");
      output.path = path;
      files.set(path, { file: output, data });
      return output;
    };
    for (const log of [warn, error]) log.mock.resetCalls();
    notices.length = 0;

    await run(mode, { ...NAMING, template: "{title} end", shortFileNames });

    const names = expected.map((stem) => `${stem}.${mode === "rename" ? "png" : "avif"}`);
    const [last = ""] = names.slice(-1);
    assert.deepEqual(tried, names);
    assert.equal(reservedOutputPaths.size, 0);
    assert.equal(warn.mock.callCount(), names.length - 1);
    assert.equal(error.mock.callCount(), maxBytes > 0 ? 0 : 1);
    assert.equal(files.has("attachments/image.png"), maxBytes === 0);
    assert.equal(state.content, maxBytes > 0 ? `![[${last}]]` : "![[image.png]]");
    if (maxBytes > 0) assert.deepEqual(notices.slice(-1).map((notice) => notice.split(": ")[1]), [last]);
  }
});

// A full disk may keep a part of the file, and another program may take the name.
void test("doesn't try a shorter name if the long one is on the disk", async (context) => {
  const error = context.mock.method(console, "error", (): void => undefined);
  for (const mode of ["convert", "rename"]) {
    const { image, files, state, vault, run } = longNameFixture();
    const tried: string[] = [];
    Object.assign(vault.adapter, { exists: async (path: string) => tried.includes(path) });
    vault.createBinary = async (path) => {
      tried.push(path);
      throw new Error("ENOSPC");
    };
    error.mock.resetCalls();

    await run(mode, { ...NAMING, template: "{title}" });

    assert.deepEqual(tried, [`attachments/${"x".repeat(200)}.${mode === "rename" ? "png" : "avif"}`]);
    assert.equal(error.mock.callCount(), 1);
    assert.ok(files.has(image.path));
    assert.equal(state.content, "![[image.png]]");
  }
});

// Obsidian on Windows doesn't show images at longer paths, though it can write them.
void test("the whole path stays under 260 characters on Windows", async () => {
  const adapter = Object.assign(new TestAdapter(), {
    getBasePath: (): string => "C:\\Users\\Anna\\Documents\\Notes",
    exists: async (): Promise<boolean> => false,
  });
  const app = {
    vault: { adapter },
    metadataCache: { getFirstLinkpathDest: (): TFile | null => null },
  };
  for (const folder of ["", "attachments/", "Work/2026/Project/attachments/"]) {
    const outputFor = async (title: string, isWin: boolean): Promise<Target> =>
      createPlugin(app, { isWin }).reserveOutputTarget(
        file(`${folder}image.png`),
        file(`${title}.md`),
        "avif",
        { ...NAMING, template: "{title} end" }
      );

    const long = await outputFor("x".repeat(240), true);
    assert.match(long.fileName, /^x+ end\.avif$/);
    assert.equal(adapter.getFullPath(long.vaultPath).length, 259);
    assert.equal((await outputFor("Team", true)).fileName, "Team end.avif");
    assert.equal((await outputFor("x".repeat(240), false)).fileName, `${"x".repeat(240)} end.avif`);
  }
});

// Images wait for their turn, and a template is saved while it is typed.
void test("an image is named with the settings and the time it was added with", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  for (const mode of ["convert", "rename"]) {
    const { note, image, vault, plugin } = createImageFixture();
    Object.assign(vault.adapter, { exists: async (): Promise<boolean> => false });
    plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
    Object.assign(plugin.settings, {
      mode, fileNameTemplate: "Shot {date:at} {original}", replaceSpaces: false, shortFileNames: true,
    });
    const paths: string[] = [];
    vault.createBinary = async (path) => {
      paths.push(path);
      throw new Error("Enough");
    };
    plugin.converter.convert = async () => new Uint8Array(1);
    context.mock.method(console, "error", (): void => undefined);

    const added = Date.now();
    plugin.handleNewImage(image, note);
    Object.assign(plugin.settings, {
      fileNameTemplate: "S", replaceSpaces: true, shortFileNames: false,
    });
    context.mock.timers.setTime(added + 60_000);
    await settle();

    const extension = mode === "convert" ? "avif" : "png";
    assert.deepEqual(paths, [`attachments/Shot at${added} image.${extension}`]);
  }
});

void test("conversion passes on the image's content and format", async () => {
  const { note, image, output, bytes, files, plugin } = createImageFixture("output.avif");
  const calls: unknown[][] = [];
  plugin.createAvif = async (fileName, data, format, { vaultPath }) => {
    calls.push([fileName, [...data], format, vaultPath]);
    files.set(output.path, { file: output, data: bytes });
    return output;
  };
  await plugin.convertLinkedImage(image, note, "PNG", true);
  assert.deepEqual(calls, [["image.png", [1, 2, 3], "PNG", output.path]]);
});

void test("conversion saves the AVIF byte for byte", async () => {
  const output = file("output.avif");
  const saved: [string, number[]][] = [];
  const plugin = createPlugin({
    vault: {
      createBinary: async (path: string, data: ArrayBuffer): Promise<TFile> => {
        saved.push([path, [...new Uint8Array(data)]]);
        return output;
      },
    },
  });
  // A part of a larger buffer, as an encoder may return.
  plugin.converter.convert = async () => new Uint8Array([9, 0, 255, 128, 9]).subarray(1, 4);

  const target = { fileName: output.name, vaultPath: output.path };
  assert.equal(await plugin.createAvif("image.png", new Uint8Array(1), "PNG", target), output);

  assert.deepEqual(saved, [[output.path, [0, 255, 128]]]);
});

const unreadable = async (): Promise<never> => {
  throw new UnreadableImageError("the file is cut off");
};

void test("an image that can't be read is renamed", async (context) => {
  context.mock.method(console, "warn", (): void => undefined);
  const { note, image, output, deleted, state, plugin } = createImageFixture();
  plugin.createAvif = unreadable;
  notices.length = 0;

  await plugin.convertLinkedImage(image, note, "PNG", true);

  assert.equal(state.content, "![[renamed.png]]");
  assert.deepEqual(deleted, [image]);
  assert.deepEqual(notices, [
    "Can't convert image.png: the file is cut off. Renaming only.", `Renamed: ${output.name}`,
  ]);
});

void test("an image that can't be read stays as it is if Rename is off", async (context) => {
  context.mock.method(console, "warn", (): void => undefined);
  const { note, image, files, deleted, state, plugin } = createImageFixture();
  plugin.createAvif = unreadable;
  notices.length = 0;

  await plugin.convertLinkedImage(image, note, "PNG", false);

  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual([[...files.keys()], deleted], [[image.path], []]);
  assert.deepEqual(notices, ["Left as is: can't convert image.png: the file is cut off"]);
});

void test("a failed conversion keeps the image and says why", async (context) => {
  context.mock.method(console, "error", (): void => undefined);
  const { note, image, files, deleted, state, plugin } = createImageFixture();
  plugin.createAvif = async () => {
    throw new Error("out of memory");
  };
  notices.length = 0;

  await plugin.convertLinkedImage(image, note, "PNG", true);

  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual([[...files.keys()], deleted], [[image.path], []]);
  assert.deepEqual(notices, ["AVIF conversion failed (out of memory); the original image was preserved"]);
});

void test("a failed conversion leaves the name free for the next image", async (context) => {
  context.mock.method(console, "error", (): void => undefined);
  const { note, image, vault, plugin } = createImageFixture();
  Object.assign(vault.adapter, { exists: async (): Promise<boolean> => false });
  plugin.reserveOutputTarget = Object.getPrototypeOf(plugin).reserveOutputTarget;
  const paths: string[] = [];
  plugin.createAvif = async (_fileName, _data, _format, { vaultPath }) => {
    paths.push(vaultPath);
    throw new Error("out of memory");
  };

  await plugin.convertLinkedImage(image, note, "PNG", true, undefined, NAMING);
  await plugin.convertLinkedImage(image, note, "PNG", true, undefined, NAMING);

  assert.deepEqual(paths, ["attachments/Shot 000.avif", "attachments/Shot 000.avif"]);
});

void test("an animated image is only renamed, or left, as set", async () => {
  // Two images of 1×1 without colour tables.
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 0];
  const gif = Uint8Array.from([
    ...Array.from("GIF89a", (char) => char.charCodeAt(0)), 1, 0, 1, 0, 0, 0, 0, ...frame, ...frame, 0x3b,
  ]).buffer;
  for (const [action, rename, content] of [
    ["rename", true, "![[renamed.png]]"],
    ["skip", true, "![[image.png]]"],
    ["rename", false, "![[image.png]]"],
  ] as const) {
    const { note, image, files, state, workspace, plugin } = createImageFixture();
    files.set(image.path, { file: image, data: gif });
    state.diskStat.size = gif.byteLength;
    plugin.settings.animatedImageAction = action;
    plugin.settings.formats.PNG = { rename, convert: true };
    plugin.createAvif = async () => assert.fail("An animated image was converted");
    plugin.handleNewImage(image, note);
    // Images wait for their turn; this is for those added from now on.
    plugin.settings.animatedImageAction = action === "skip" ? "rename" : "skip";
    await settle();
    assert.equal(state.content, content, `${action}, rename ${rename}`);
  }
});

void test("gives up on an image no link points to", async (context) => {
  context.mock.method(console, "debug", (): void => undefined);
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { note, image, deleted, state, plugin } = createImageFixture("output.avif");
  state.content = "";
  const conversion = plugin.convertLinkedImage(image, note, "PNG", true);
  await settle();
  context.mock.timers.setTime(1_006_000);
  await conversion;
  state.content = "![[image.png]]";
  await settle();
  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual(deleted, []);
});

// "Download attachments for current file" links the images once it has them all.
void test("converts an image whose link comes long after it was saved", async (context) => {
  context.mock.method(console, "debug", (): void => undefined);
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const fixture = createImageFixture("output.avif");
  const { note, image, output, deleted, state, vault, plugin } = fixture;
  plugin.createAvif = async () => output;
  plugin.app.saveAttachment = async () => image;
  await plugin.onload();
  const giveUp = async (): Promise<void> => {
    await settle();
    context.mock.timers.setTime(Date.now() + 6_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
  };
  state.content = "";
  await pasteImage(fixture);
  await giveUp();

  state.content = "Some text";
  vault.emit("modify", note);
  await settle();
  state.content = "![[image.png]]";
  vault.emit("modify", file("other.md"));
  await settle();
  assert.equal(state.content, "![[image.png]]");

  let conversions = 0;
  const { convertLinkedImage } = plugin;
  plugin.convertLinkedImage = (...args) => {
    conversions++;
    // When it was saved, not linked.
    assert.equal(args[5]?.date.getTime(), 1_000_000);
    return convertLinkedImage.apply(plugin, args);
  };
  vault.emit("modify", note);
  vault.emit("modify", note);
  await settle();
  // Before the rest: a second conversion would wait for a link.
  unload(plugin);
  assert.equal(conversions, 1);
  assert.equal(state.content, "![[output.avif]]");
  assert.deepEqual(deleted, [image]);
});

void test("forgets an image that stays without a link", async (context) => {
  context.mock.method(console, "debug", (): void => undefined);
  context.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const fixture = createImageFixture("output.avif");
  const { note, image, output, deleted, state, vault, plugin } = fixture;
  plugin.createAvif = async () => output;
  plugin.app.saveAttachment = async () => image;
  await plugin.onload();
  state.content = "";
  await pasteImage(fixture);
  await settle();
  context.mock.timers.setTime(1_006_000);
  await new Promise((resolve) => setTimeout(resolve, 300));

  context.mock.timers.setTime(1_700_000);
  state.content = "![[image.png]]";
  vault.emit("modify", note);
  await settle();
  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual(deleted, []);
});

void test("turning the plugin off ends the wait for a link", async () => {
  const { note, image, files, state, plugin } = createImageFixture();
  state.content = "";
  const renaming = plugin.renameLinkedImage(image, note);
  await settle();
  unload(plugin);
  state.content = "![[image.png]]";
  await renaming;
  assert.equal(state.content, "![[image.png]]");
  assert.deepEqual([...files.keys()], [image.path]);
});

void test("turning the plugin off stops a conversion without a word", async (context) => {
  const logged = context.mock.method(console, "error", (): void => undefined);
  for (const error of [new Error("The converter was turned off"), new UnreadableImageError("off")]) {
    const fixture = createImageFixture();
    const { files, deleted, state, plugin, image } = fixture;
    const saves = [image, file("attachments/next.png")];
    plugin.app.saveAttachment = async () => saves.shift() ?? assert.fail();
    await plugin.onload();
    let fail: ((error: Error) => void) | undefined;
    plugin.createAvif = () => new Promise((_resolve, reject) => (fail = reject));
    notices.length = 0;
    await pasteImage(fixture);
    await pasteImage(fixture);
    await settle();

    unload(plugin);
    fail?.(error);
    await settle();

    assert.equal(state.content, "![[image.png]]");
    assert.deepEqual([[...files.keys()], deleted, notices], [[image.path], [], []]);
  }
  assert.equal(logged.mock.callCount(), 0);
});
