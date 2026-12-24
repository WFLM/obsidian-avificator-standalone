import { moment } from "obsidian";
import type { FileNameValues } from "./file-name";

// Obsidian types moment as a namespace, which TypeScript 7 won't call, but at
// runtime it is the moment function.
export const momentFromDate = moment as unknown as (date: Date) => {
  format(format: string): string;
};

export function fileNameValues(title: string, original: string, date: Date): FileNameValues {
  return {
    title,
    original,
    formatDate: (format) => momentFromDate(date).format(format),
  };
}
