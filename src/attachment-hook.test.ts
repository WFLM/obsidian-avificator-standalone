import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { TFile } from "obsidian";
import { AttachmentHook, type AttachmentApp } from "./attachment-hook";

const NOTE = { path: "note.md" } as TFile;
const OTHER_NOTE = { path: "other.md" } as TFile;
const IMAGE = { path: "image.png" } as TFile;
const DATA = new ArrayBuffer(3);

type Save = (...args: unknown[]) => Promise<TFile | null>;

function setUp(original: Save = async () => IMAGE) {
  const calls: { self: unknown; args: unknown[] }[] = [];
  const saved: [TFile, TFile | null][] = [];
  const active = { file: NOTE as TFile | null };
  const app = {
    saveAttachment(this: unknown, ...args: unknown[]) {
      calls.push({ self: this, args });
      return original(...args);
    },
    workspace: { getActiveFile: () => active.file },
  };
  const hook = new AttachmentHook(app as AttachmentApp, (file, note) => {
    saved.push([file, note]);
  });
  return { app, hook, calls, saved, active };
}

void test("reports a saved file with the note that was open", async () => {
  const { app, hook, calls, saved, active } = setUp(async () => {
    active.file = OTHER_NOTE;
    return IMAGE;
  });
  assert.equal(hook.install(), true);

  assert.equal(await app.saveAttachment("image", "png", DATA), IMAGE);

  assert.deepEqual(calls, [{ self: app, args: ["image", "png", DATA] }]);
  assert.deepEqual(saved, [[IMAGE, NOTE]]);
});

void test("takes the note Obsidian names", async () => {
  const { app, hook, calls, saved } = setUp(async () => ({ ...IMAGE }) as TFile);
  hook.install();

  await app.saveAttachment("image", "png", DATA, OTHER_NOTE);
  // As for an image saved from the menu, which goes into no note.
  await app.saveAttachment("image", "png", DATA, null);
  await app.saveAttachment("image", "png", DATA, undefined);

  assert.deepEqual(saved.map(([, note]) => note), [OTHER_NOTE, null, NOTE]);
  assert.deepEqual(calls[0]?.args, ["image", "png", DATA, OTHER_NOTE]);
});

void test("leaves failed and empty saves to Obsidian", async () => {
  const failure = new Error("disk full");
  const { app, hook, saved } = setUp(async (name) => {
    if (name === "bad") throw failure;
    return null;
  });
  hook.install();

  await assert.rejects(app.saveAttachment("bad", "png", DATA), failure);
  assert.equal(await app.saveAttachment("none", "png", DATA), null);
  assert.deepEqual(saved, []);
});

void test("an error in the plugin doesn't stop the paste", async (context) => {
  const logged = context.mock.method(console, "error", (): void => undefined);
  const { app } = setUp();
  const hook = new AttachmentHook(app as AttachmentApp, () => {
    throw new Error("plugin error");
  });
  hook.install();

  assert.equal(await app.saveAttachment("image", "png", DATA), IMAGE);
  assert.equal(logged.mock.callCount(), 1);
});

void test("says so if Obsidian has no such method", () => {
  const app: AttachmentApp = { workspace: { getActiveFile: () => null } };
  const hook = new AttachmentHook(app, () => undefined);
  assert.equal(hook.install(), false);
  hook.remove();
  assert.equal("saveAttachment" in app, false);
});

// Since 1.16, the app's method only calls the file manager's, which "Download
// attachments for current file" calls directly.
void test("reports each file once, whichever method saves it", async () => {
  const { app: inner, hook: unused, calls } = setUp(async (name) => ({ path: name }) as TFile);
  unused.remove();
  const saved: [string, TFile | null][] = [];
  const fileManager = { saveAttachment: inner.saveAttachment };
  const app = {
    fileManager,
    saveAttachment: (...args: unknown[]) => fileManager.saveAttachment(...args),
    workspace: { getActiveFile: () => NOTE },
  };
  const originals = [app.saveAttachment, fileManager.saveAttachment];
  const hook = new AttachmentHook(app as AttachmentApp, (file, note) => {
    saved.push([file.path, note]);
  });
  assert.equal(hook.install(), true);

  await app.saveAttachment("pasted", "png", DATA, NOTE);
  await fileManager.saveAttachment("downloaded", "png", DATA, OTHER_NOTE);

  assert.deepEqual(saved, [["pasted", NOTE], ["downloaded", OTHER_NOTE]]);
  assert.deepEqual(calls.map(({ self }) => self), [fileManager, fileManager]);
  hook.remove();
  assert.deepEqual([app.saveAttachment, fileManager.saveAttachment], originals);
});

void test("puts the original method back", async () => {
  const { app, hook, saved } = setUp();
  const original = app.saveAttachment;
  hook.install();
  assert.notEqual(app.saveAttachment, original);
  hook.remove();
  assert.equal(app.saveAttachment, original);
  await app.saveAttachment("image", "png", DATA);
  assert.deepEqual(saved, []);
});

// As in Obsidian, where it belongs to the class.
void test("uncovers a method inherited from the class", () => {
  const { app: parent } = setUp();
  const app = Object.create(parent) as typeof parent;
  const hook = new AttachmentHook(app as AttachmentApp, () => undefined);
  hook.install();
  assert.notEqual(app.saveAttachment, parent.saveAttachment);
  hook.remove();
  assert.equal(Object.hasOwn(app, "saveAttachment"), false);
  assert.equal(app.saveAttachment, parent.saveAttachment);
});

void test("steps aside when another plugin has wrapped the method since", async () => {
  const { app, hook, calls, saved } = setUp();
  hook.install();
  const ours = app.saveAttachment;
  const theirs = function (this: unknown, ...args: unknown[]) {
    return ours.apply(this, args);
  };
  app.saveAttachment = theirs;
  hook.remove();
  assert.equal(app.saveAttachment, theirs);
  assert.equal(await app.saveAttachment("image", "png", DATA), IMAGE);
  assert.equal(calls.length, 1);
  assert.deepEqual(saved, []);
});
