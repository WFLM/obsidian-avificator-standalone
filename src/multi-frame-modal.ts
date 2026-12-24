import { Modal, Setting, type App } from "obsidian";
import type { MultiFrameKind } from "./image/frames";

export const MULTI_FRAME_TEXT: Record<
  MultiFrameKind,
  { title: string; state: string; loss: string }
> = {
  animated: {
    title: "Animated image",
    state: "is animated",
    loss: "Converting it to AVIF would lose the animation.",
  },
  pages: {
    title: "Multi-page image",
    state: "has several pages",
    loss: "Converting it to AVIF would lose all pages but the first.",
  },
};

class MultiFrameImageModal extends Modal {
  private readonly fileName: string;
  private readonly kind: MultiFrameKind;
  private readonly onChoose: (action: "rename" | "skip") => void;
  // Closing the window without choosing leaves the image as is.
  private action: "rename" | "skip" = "skip";

  constructor(
    app: App,
    fileName: string,
    kind: MultiFrameKind,
    onChoose: (action: "rename" | "skip") => void
  ) {
    super(app);
    this.fileName = fileName;
    this.kind = kind;
    this.onChoose = onChoose;
  }

  onOpen(): void {
    const text = MULTI_FRAME_TEXT[this.kind];
    this.setTitle(text.title);
    this.contentEl.createEl("p", {
      text: `"${this.fileName}" ${text.state}. ${text.loss}`,
    });
    new Setting(this.contentEl)
      .addButton((button) =>
        button
          .setButtonText("Rename only")
          .setCta()
          .onClick(() => {
            this.action = "rename";
            this.close();
          })
      )
      .addButton((button) =>
        button.setButtonText("Leave as is").onClick(() => this.close())
      );
  }

  onClose(): void {
    this.contentEl.empty();
    this.onChoose(this.action);
  }
}

export function askMultiFrameAction(
  app: App,
  fileName: string,
  kind: MultiFrameKind
): Promise<"rename" | "skip"> {
  return new Promise((resolve) => {
    new MultiFrameImageModal(app, fileName, kind, resolve).open();
  });
}
