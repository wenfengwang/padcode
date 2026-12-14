import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";

export const isBrowserPreviewFile = (path: string): boolean => /\.(?:html?|pdf)$/i.test(path);

export class BrowserPreviewUnavailableError extends Schema.TaggedError<BrowserPreviewUnavailableError>()(
  "BrowserPreviewUnavailableError",
  { message: Schema.String },
) {}

export class BrowserSettingsReadError extends Schema.TaggedError<BrowserSettingsReadError>()(
  "BrowserSettingsReadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return m(msg("Saved browser settings could not be loaded."));
  }
}

export const isBrowserSettingsReadError = Schema.is(BrowserSettingsReadError);
