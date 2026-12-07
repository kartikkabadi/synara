// FILE: ComposerPredictionGhost.tsx
// Purpose: The composer prediction's ghost text: the dimmed suggestion followed by the Tab key
//          chip, wrapping in the editor's grid cell up to the editor's max height so the
//          composer grows with the full suggestion instead of spilling over its controls.
// Layer: Composer UI
// Exports: ComposerPredictionGhost

import { useLayoutEffect, useRef, useState } from "react";

import { COMPOSER_PREDICTION_ACCEPT_KEY_LABEL } from "~/lib/composerPrediction";
import { countStrongLetters } from "~/lib/markdownDirection";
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

/**
 * The suggestion's own direction: its first strong letter, as dir="auto" reads it. Computed
 * here because the tail carries its own dir, which the outer automatic scan skips.
 */
function suggestionDirection(suggestion: string): "ltr" | "rtl" | null {
  for (const character of suggestion) {
    const counts = countStrongLetters(character);
    if (counts.rtl > 0) return "rtl";
    if (counts.ltr > 0) return "ltr";
  }
  return null;
}

export function ComposerPredictionGhost({
  suggestion,
  className,
}: {
  suggestion: string;
  className?: string | undefined;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  // The width the whole tail needed when it split, and the font it was measured in:
  // a font change invalidates that width.
  const splitWidthRef = useRef<{ width: number; fontSize: string } | null>(null);
  // The tail is one unbreakable run while it fits the field; only a wider one splits.
  const [tailFit, setTailFit] = useState({ source: suggestion, split: false });
  const splitTail = tailFit.source === suggestion && tailFit.split;

  const tailStart = predictionTailStart(suggestion);
  const tailEnd = suggestion.trimEnd().length;
  const direction = suggestionDirection(suggestion);
  let glyphStart = tailEnd;
  for (const { index } of graphemeSegmenter.segment(suggestion.slice(tailStart, tailEnd))) {
    glyphStart = tailStart + index;
  }

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const check = () => {
      if (box.clientWidth <= 0) return;
      const fontSize = getComputedStyle(box).fontSize;
      if (!splitTail) {
        if (box.scrollWidth <= box.clientWidth + 1) return;
        splitWidthRef.current = { width: box.scrollWidth, fontSize };
        setTailFit({ source: suggestion, split: true });
        return;
      }
      const splitWidth = splitWidthRef.current;
      if (!splitWidth || splitWidth.fontSize !== fontSize) {
        // The font changed since the split, so its width is stale: recheck the full
        // tail in the current font instead of waiting for the field to reach it.
        splitWidthRef.current = null;
        setTailFit({ source: suggestion, split: false });
      } else if (box.clientWidth >= splitWidth.width) {
        splitWidthRef.current = null;
        setTailFit({ source: suggestion, split: false });
      }
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(box);
    return () => observer.disconnect();
  }, [suggestion, splitTail]);

  return (
    <div
      ref={boxRef}
      dir={direction ?? "auto"}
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
          {splitTail ? suggestion.slice(tailStart, glyphStart) : null}
          {/* Embed (not isolate) so the chip follows the final run's direction without
              reordering a preceding Latin run in an RTL line. */}
          <span dir="auto" className="whitespace-nowrap [unicode-bidi:embed]">
            {suggestion.slice(splitTail ? glyphStart : tailStart, tailEnd)}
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
