import {
  AbstractInputSuggest,
  Platform,
  PluginSettingTab,
  Setting,
  setTooltip,
  type App,
  type ToggleComponent,
} from "obsidian";
import {
  buildFileStem,
  filterTemplateSuggestions,
  findPartialVariable,
  findUnknownVariable,
  insertVariable,
  templateSuggestions,
  type TemplateSuggestion,
} from "./file-name";
import { fileNameValues, momentFromDate } from "./file-name-values";
import { FORMAT_EXTENSIONS, IMAGE_FORMATS, canConvert } from "./image/formats";
import type AVIFicatorPlugin from "./main";
import {
  DEFAULT_SETTINGS,
  ENCODING_SPEEDS,
  isAnimatedImageAction,
  isEncodingSpeed,
  isMode,
  normalizeFileNameTemplate,
  validateMaxImageSize,
  validateQuality,
  type AnimatedImageAction,
  type EncodingSpeed,
  type FormatActions,
  type Mode,
} from "./settings";

const MOMENT_FORMAT_URL = "https://momentjs.com/docs/#/displaying/format/";

export const MODE_LABELS: Record<Mode, string> = {
  convert: "Convert to AVIF",
  rename: "Rename only",
  off: "Off",
};

const ENCODING_SPEED_LABELS: Record<EncodingSpeed, string> = {
  8: "Fast",
  6: "Normal",
  4: "Slow",
};

const ANIMATED_IMAGE_ACTION_LABELS: Record<AnimatedImageAction, string> = {
  ask: "Ask every time",
  rename: "Rename only",
  skip: "Leave as is",
};

const FORMAT_ACTION_LABELS: Record<keyof FormatActions, string> = {
  rename: "Rename",
  convert: "Convert",
};

// One block per line, so that sentences don't run together.
function descLines(...lines: string[]): DocumentFragment {
  return createFragment((fragment) => {
    for (const line of lines) fragment.createDiv({ text: line });
  });
}

// Shows template variables while the user types "{" in the template field.
class TemplateVariableSuggest extends AbstractInputSuggest<TemplateSuggestion> {
  private readonly templateInputEl: HTMLInputElement;

  constructor(app: App, templateInputEl: HTMLInputElement) {
    super(app, templateInputEl);
    this.templateInputEl = templateInputEl;
  }

  protected getSuggestions(): TemplateSuggestion[] {
    const partial = findPartialVariable(this.templateInputEl.value, this.cursor());
    if (!partial) return [];

    const now = new Date();
    return filterTemplateSuggestions(
      templateSuggestions((format) => momentFromDate(now).format(format)),
      partial.query
    );
  }

  renderSuggestion(suggestion: TemplateSuggestion, el: HTMLElement): void {
    el.addClass("mod-complex");
    const contentEl = el.createDiv({ cls: "suggestion-content" });
    contentEl.createDiv({ cls: "suggestion-title", text: suggestion.variable });
    contentEl.createDiv({ cls: "suggestion-note", text: suggestion.description });
  }

  selectSuggestion(suggestion: TemplateSuggestion): void {
    const cursor = this.cursor();
    const partial = findPartialVariable(this.templateInputEl.value, cursor);
    if (!partial) return;

    const result = insertVariable(
      this.templateInputEl.value,
      partial,
      cursor,
      suggestion.variable
    );
    this.setValue(result.value);
    this.templateInputEl.setSelectionRange(result.cursor, result.cursor);
    // The text component saves the setting on input events.
    this.templateInputEl.dispatchEvent(new Event("input"));
    this.close();
  }

  private cursor(): number {
    return this.templateInputEl.selectionStart ?? this.templateInputEl.value.length;
  }
}

export class AVIFicatorSettingTab extends PluginSettingTab {
  plugin: AVIFicatorPlugin;

  constructor(app: App, plugin: AVIFicatorPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  private toggleFor(
    key:
      | "showStatusBar"
      | "importDroppedFileLinks"
      | "replaceSpaces"
      | "shortFileNames"
      | "stripMetadata"
      | "limitImageSize",
    onSaved?: () => void
  ) {
    return (toggle: ToggleComponent) =>
      toggle.setValue(this.plugin.settings[key]).onChange(async (value) => {
        this.plugin.settings[key] = value;
        await this.plugin.saveSettings();
        onSaved?.();
      });
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    if (this.plugin.isAVIFicatorOn()) {
      new Setting(containerEl).setName("AVIFicator is on").setDesc(
        createFragment((fragment) => {
          fragment.createDiv({
            cls: "mod-warning",
            text: "It handles new images on this computer, so AVIFicator Standalone does nothing here.",
          });
          fragment.createDiv({ text: "To use AVIFicator Standalone, turn AVIFicator off." });
        })
      );
    }

    new Setting(containerEl)
      .setName("Mode")
      .setDesc("What to do with images you add to notes.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(MODE_LABELS)
          .setValue(this.plugin.settings.mode)
          .onChange(async (value) => {
            if (isMode(value)) {
              await this.plugin.setMode(value);
              // The format table dims the columns this mode ignores.
              this.update();
            }
          })
      );

    // Neither exists on phones and tablets.
    if (!Platform.isMobile) {
      new Setting(containerEl)
        .setName("Show mode in status bar")
        .addToggle(this.toggleFor("showStatusBar", () => this.plugin.updateStatusBar()));

      new Setting(containerEl)
        .setName("Copy dragged images (file:/// links)")
        .setDesc(
          descLines(
            "Dragging an image from a file manager sometimes inserts a file:/// link instead of the image.",
            "With this on, the image is copied into the vault."
          )
        )
        .addToggle(this.toggleFor("importDroppedFileLinks"));
    }

    new Setting(containerEl).setName("File names").setHeading();

    const templateSetting = new Setting(containerEl)
      .setName("File name template")
      .setClass("avificator-template-setting")
      .setDesc(
        createFragment((fragment) => {
          fragment.append(
            descLines(
              "{title} — note title",
              "{original} — original file name",
              "{date:FORMAT} — date and time, e.g. {date:YYYY-MM-DD}",
              "{counter} — 000, or 001, 002… if the name is taken",
              "Type { to pick a variable."
            )
          );
          fragment.createDiv({
            cls: "avificator-desc-group",
            text: "Date: YYYY year, MM month, DD day",
          });
          fragment.createDiv({
            text: "Time: HH hours, mm minutes, ss seconds, SSS milliseconds",
          });
          fragment
            .createDiv()
            .createEl("a", { text: "More date formats", href: MOMENT_FORMAT_URL });
        })
      );
    const templatePreviewEl = templateSetting.descEl.createDiv({
      cls: ["avificator-desc-group", "mod-success"],
    });
    const updateTemplatePreview = () => {
      const stem = buildFileStem(
        this.plugin.settings.fileNameTemplate,
        fileNameValues("My note", "IMG_1234", new Date()),
        {
          attempt: 0,
          replaceSpaces: this.plugin.settings.replaceSpaces,
          isShort: this.plugin.settings.shortFileNames,
        }
      );
      templatePreviewEl.setText(`Example: ${stem}.avif`);
    };
    templateSetting.addText((text) => {
      new TemplateVariableSuggest(this.app, text.inputEl);
      return text
        .setPlaceholder(DEFAULT_SETTINGS.fileNameTemplate)
        .setValue(this.plugin.settings.fileNameTemplate)
        .onChange(async (value) => {
          const template = normalizeFileNameTemplate(value);
          const unknownVariable = findUnknownVariable(template);
          templateSetting.setErrorMessage(
            unknownVariable ? `Unknown variable ${unknownVariable}` : null
          );
          if (unknownVariable) return;

          this.plugin.settings.fileNameTemplate = template;
          await this.plugin.saveSettings();
          updateTemplatePreview();
        });
    });
    updateTemplatePreview();

    new Setting(containerEl)
      .setName("Replace spaces with underscores")
      .setDesc("My note → My_note")
      .addToggle(this.toggleFor("replaceSpaces", updateTemplatePreview));

    new Setting(containerEl)
      .setName("Limit file names to 143 bytes")
      .setDesc(
        descLines(
          "For vaults that sync to Windows, or to an encrypted folder on Synology or QNAP.",
          "Long note titles are cut shorter. Otherwise the limit is 255 bytes."
        )
      )
      .addToggle(this.toggleFor("shortFileNames", updateTemplatePreview));

    new Setting(containerEl)
      .setName("Conversion")
      .setDesc("Used in Convert to AVIF mode for formats with Convert checked.")
      .setHeading();

    const qualitySetting = new Setting(containerEl)
      .setName("Image quality")
      .setDesc(descLines("From 0 (lowest) to 100 (highest).", "Default is 80."));
    qualitySetting.addText((text) =>
      text
        .setPlaceholder("Enter quality (0-100)")
        .setValue(this.plugin.settings.quality.toString())
        .onChange(async (value) => {
          const quality =
            value.trim() === "" ? null : validateQuality(Number(value));
          qualitySetting.setErrorMessage(
            quality === null ? "Enter a whole number from 0 to 100" : null
          );
          if (quality === null) return;

          this.plugin.settings.quality = quality;
          await this.plugin.saveSettings();
        })
    );

    new Setting(containerEl)
      .setName("Encoding speed")
      .setDesc(
        descLines(
          "Slower encoding makes files slightly smaller but takes much longer.",
          "Default is Fast."
        )
      )
      .addDropdown((dropdown) => {
        for (const speed of ENCODING_SPEEDS) {
          dropdown.addOption(speed.toString(), ENCODING_SPEED_LABELS[speed]);
        }
        return dropdown
          .setValue(this.plugin.settings.encodingSpeed.toString())
          .onChange(async (value) => {
            const speed = Number(value);
            if (isEncodingSpeed(speed)) {
              this.plugin.settings.encodingSpeed = speed;
              await this.plugin.saveSettings();
            }
          });
      });

    new Setting(containerEl)
      .setName("Remove metadata")
      .setDesc("Removes GPS location, camera details, and other EXIF data.")
      .addToggle(this.toggleFor("stripMetadata"));

    new Setting(containerEl)
      .setName("Limit image size")
      // Shows or hides the maximum size field.
      .addToggle(this.toggleFor("limitImageSize", () => this.update()));

    if (this.plugin.settings.limitImageSize) {
      const maxSizeSetting = new Setting(containerEl)
        .setName("Maximum size")
        .setDesc(descLines("Longer side in pixels.", "Default is 2000."));
      maxSizeSetting.addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.maxImageSize.toString())
          .setValue(this.plugin.settings.maxImageSize.toString())
          .onChange(async (value) => {
            const maxImageSize =
              value.trim() === "" ? null : validateMaxImageSize(Number(value));
            maxSizeSetting.setErrorMessage(
              maxImageSize === null ? "Enter a whole number greater than 0" : null
            );
            if (maxImageSize === null) return;

            this.plugin.settings.maxImageSize = maxImageSize;
            await this.plugin.saveSettings();
          })
      );
    }

    new Setting(containerEl)
      .setName("When you add an animated or multi-page image")
      .setDesc("Such images can't be converted to AVIF.")
      .addDropdown((dropdown) =>
        dropdown
          .addOptions(ANIMATED_IMAGE_ACTION_LABELS)
          .setValue(this.plugin.settings.animatedImageAction)
          .onChange(async (value) => {
            if (isAnimatedImageAction(value)) {
              this.plugin.settings.animatedImageAction = value;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName("Input formats")
      .setHeading();
    // A compact table of checkboxes rather than two toggles per format, in a
    // setting card like the items around it.
    const formatsEl = containerEl.createDiv({ cls: ["setting-item", "avificator-formats"] });
    formatsEl.toggleClass("mod-no-rename", this.plugin.settings.mode === "off");
    formatsEl.toggleClass("mod-no-convert", this.plugin.settings.mode !== "convert");
    const actionLabels = Object.entries(FORMAT_ACTION_LABELS) as [
      keyof FormatActions,
      string,
    ][];
    const tableEl = formatsEl.createDiv({ cls: "avificator-formats-table" });
    const headerEl = tableEl.createDiv({ cls: "avificator-formats-row" });
    headerEl.createDiv();
    for (const [action, label] of actionLabels) {
      headerEl.createDiv({
        cls: ["avificator-formats-header", `avificator-formats-${action}`],
        text: label,
      });
    }
    for (const format of IMAGE_FORMATS) {
      // A row of its own, so it can be highlighted under the pointer.
      const rowEl = tableEl.createDiv({
        cls: ["avificator-formats-row", "avificator-format-row"],
      });
      const nameEl = rowEl.createDiv();
      nameEl.createSpan({ text: format });
      nameEl.createSpan({
        cls: "avificator-format-extensions",
        text: FORMAT_EXTENSIONS[format].map((extension) => `.${extension}`).join(" "),
      });

      for (const [action, label] of actionLabels) {
        const cellEl = rowEl.createDiv({ cls: `avificator-formats-${action}` });
        if (action === "convert" && !canConvert(format)) {
          const noneEl = cellEl.createSpan({ cls: "avificator-formats-none", text: "—" });
          setTooltip(noneEl, `${format} images are only renamed`);
          continue;
        }
        const checkbox = cellEl.createEl("input", {
          type: "checkbox",
          attr: { "aria-label": `${label} ${format}` },
        });
        checkbox.checked = this.plugin.settings.formats[format][action];
        checkbox.addEventListener("change", () => {
          this.plugin.settings.formats[format][action] = checkbox.checked;
          void this.plugin.saveSettings();
        });
      }
    }
  }
}
