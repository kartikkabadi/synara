// FILE: ComposerPredictionGhost.tsx
// Purpose: The composer prediction's ghost text: the dimmed suggestion followed by the Tab key
//          chip, wrapping in the editor's grid cell up to the editor's max height so the
//          composer grows with the full suggestion instead of spilling over its controls.
// Layer: Composer UI
// Exports: ComposerPredictionGhost

import { COMPOSER_PREDICTION_ACCEPT_KEY_LABEL } from "~/lib/composerPrediction";
import { cn } from "~/lib/utils";
import {
  COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
  COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME,
} from "./chat/composerPickerStyles";
import { ShortcutKbd } from "./ui/kbd";

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const UNSPACED_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Where the last word starts: the whole word for spaced text, or only the last glyph for
 * scripts that break between characters, so the chip can stay next to the final glyph.
 */
function predictionTailStart(suggestion: string): number {
  const end = suggestion.trimEnd().length;
  const wordStart = Math.max(0, suggestion.slice(0, end).search(/\S+$/u));
  const word = suggestion.slice(wordStart, end);
  if (!UNSPACED_SCRIPT.test(word)) return wordStart;
  let lastGlyph = "";
  for (const { segment } of graphemeSegmenter.segment(word)) lastGlyph = segment;
  return end - lastGlyph.length;
}

export function ComposerPredictionGhost({
  suggestion,
  className,
}: {
  suggestion: string;
  className?: string | undefined;
}) {
  const tailStart = predictionTailStart(suggestion);
  const tailEnd = suggestion.trimEnd().length;
  // The chip is glued to the tail's last glyph, not the whole tail: an oversized final
  // token can still wrap anywhere, and the chip follows its last fragment.
  let glyphStart = tailEnd;
  for (const { index } of graphemeSegmenter.segment(suggestion.slice(tailStart, tailEnd))) {
    glyphStart = tailStart + index;
  }

  return (
    <div
      dir="auto"
      className={cn(
        "pointer-events-none min-w-0 wrap-anywhere",
        COMPOSER_EDITOR_TYPOGRAPHY_CLASS_NAME,
        className,
      )}
      data-testid="composer-prediction"
    >
      {/* The text and chip alone, so the single-row layout can measure their natural width. */}
      <span className={COMPOSER_PLACEHOLDER_TEXT_CLASS_NAME} data-prediction-line="">
        {suggestion.slice(0, tailStart)}
        <span data-prediction-tail="">
          {suggestion.slice(tailStart, glyphStart)}
          <span className="whitespace-nowrap">
            {suggestion.slice(glyphStart, tailEnd)}
            {suggestion.slice(tailEnd)}
            <span className="ms-1.5 inline-flex h-[1lh] items-center align-top">
              <ShortcutKbd
                dir="ltr"
                shortcutLabel={COMPOSER_PREDICTION_ACCEPT_KEY_LABEL}
                className="max-h-full"
              />
            </span>
          </span>
        </span>
      </span>
    </div>
  );
}
