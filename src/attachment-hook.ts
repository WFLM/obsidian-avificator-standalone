import type { TFile } from "obsidian";

type SaveAttachment = (
  name: string,
  extension: string,
  data: ArrayBuffer,
  // The note it is for; the open one if left out, none if null.
  note?: TFile | null
) => Promise<TFile | null>;

interface AttachmentSaver {
  saveAttachment?: SaveAttachment;
}

// The parts of Obsidian's App used here.
export interface AttachmentApp extends AttachmentSaver {
  fileManager?: AttachmentSaver;
  workspace: { getActiveFile(): TFile | null };
}

// Obsidian saves every pasted, dropped, attached, and downloaded file, and
// every camera photo, with app.saveAttachment(). Since 1.16 that only calls
// fileManager.saveAttachment(), which downloads call directly. No public event
// covers all of these, so both methods are wrapped: what they do stays the
// same, and the plugin learns about the new file.
export class AttachmentHook {
  private uninstalls: (() => void)[] = [];
  private readonly reported = new WeakSet<TFile>();

  constructor(
    private readonly app: AttachmentApp,
    private readonly onSaved: (file: TFile, note: TFile | null) => void
  ) {}

  // False if this version of Obsidian has no such method.
  install(): boolean {
    for (const saver of [this.app, this.app.fileManager]) {
      if (typeof saver?.saveAttachment === "function") this.wrap(saver, saver.saveAttachment);
    }
    return this.uninstalls.length > 0;
  }

  private wrap(saver: AttachmentSaver, original: SaveAttachment): void {
    const isOwn = Object.hasOwn(saver, "saveAttachment");
    let isActive = true;
    const save = (call: () => Promise<TFile | null>, note?: TFile | null) => this.save(call, note);
    const wrapped: SaveAttachment = function (this: unknown, ...args) {
      const call = () => original.apply(this, args);
      return isActive ? save(call, args[3]) : call();
    };
    saver.saveAttachment = wrapped;
    this.uninstalls.push(() => {
      isActive = false;
      // Another plugin may have wrapped it since, and calls this wrapper.
      if (saver.saveAttachment !== wrapped) return;
      if (isOwn) saver.saveAttachment = original;
      else delete saver.saveAttachment;
    });
  }

  remove(): void {
    for (const uninstall of this.uninstalls) uninstall();
    this.uninstalls = [];
  }

  private async save(
    call: () => Promise<TFile | null>,
    note: TFile | null | undefined
  ): Promise<TFile | null> {
    // Another note may be open once the file is saved.
    const target = note === undefined ? this.app.workspace.getActiveFile() : note;
    const file = await call();
    // One wrapped method may have called the other.
    if (!file || this.reported.has(file)) return file;
    this.reported.add(file);
    try {
      this.onSaved(file, target);
    } catch (error: unknown) {
      console.error("Could not handle the new attachment", { error, filePath: file.path });
    }
    return file;
  }
}
