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
/** Directional marks are strong characters for the bidi rule, but not letters. */
const STRONG_MARK_DIRECTION: Readonly<Record<string, "ltr" | "rtl">> = {
  "\u200E": "ltr", // left-to-right mark
  "\u200F": "rtl", // right-to-left mark
  "\u061C": "rtl", // Arabic letter mark
};

/**
 * Where the last word starts: the whole ending script run for spaced text, or only its last
 * glyph for scripts that break between characters, so the chip can stay next to the final
 * glyph without splitting a filename that fits.
 */
function predictionTailStart(suggestion: string): number {
  const end = suggestion.trimEnd().length;
  const wordStart = Math.max(0, suggestion.slice(0, end).search(/\S+$/u));
  const word = suggestion.slice(wordStart, end);
  // A path stays one group with the chip; it splits only when wider than the editor.
  if (/[/\\]/u.test(word)) return wordStart;
  const glyphs = [...graphemeSegmenter.segment(word)];
  const last = glyphs[glyphs.length - 1];
  if (!last) return wordStart;
  const unspaced = UNSPACED_SCRIPT.test(last.segment);
  let runStart = glyphs.length - 1;
  while (runStart > 0 && UNSPACED_SCRIPT.test(glyphs[runStart - 1]!.segment) === unspaced) {
    runStart -= 1;
  }
  return unspaced ? end - last.segment.length : wordStart + glyphs[runStart]!.index;
}

/**
 * The first strong character's direction, as dir="auto" reads it: marks count, not only
 * letters. The tail applies its direction as CSS, so the outer scan still sees its text.
 */
function textDirection(text: string): "ltr" | "rtl" | null {
  for (const character of text) {
    const mark = STRONG_MARK_DIRECTION[character];
    if (mark) return mark;
    const counts = countStrongLetters(character);
    if (counts.rtl > 0) return "rtl";
    if (counts.ltr > 0) return "ltr";
  }
  return null;
}

/** The fonts that decide the tail's width: the suggestion text's and the chip's. */
function fontSignature(box: HTMLElement): string {
  const chip = box.querySelector("kbd");
  const textFont = getComputedStyle(box);
  const chipFont = chip ? getComputedStyle(chip) : null;
  return [textFont.fontSize, textFont.fontFamily, chipFont?.fontSize, chipFont?.fontFamily].join(
    "|",
  );
}

export function ComposerPredictionGhost({
  suggestion,
  className,
}: {
  suggestion: string;
  className?: string | undefined;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  // The width the whole tail needed when it split, and the fonts it was measured in:
  // a font change invalidates that width.
  const splitWidthRef = useRef<{ width: number; font: string } | null>(null);
  // The tail is one unbreakable run while it fits the field; only a wider one splits.
  const [tailFit, setTailFit] = useState({ source: suggestion, split: false });
  const splitTail = tailFit.source === suggestion && tailFit.split;

  const tailStart = predictionTailStart(suggestion);
  const tailEnd = suggestion.trimEnd().length;
  const direction = textDirection(suggestion.slice(tailStart, tailEnd));
  let glyphStart = tailEnd;
  for (const { index } of graphemeSegmenter.segment(suggestion.slice(tailStart, tailEnd))) {
    glyphStart = tailStart + index;
  }

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const check = () => {
      if (box.clientWidth <= 0) return;
      const font = fontSignature(box);
      if (!splitTail) {
        if (box.scrollWidth <= box.clientWidth + 1) return;
        splitWidthRef.current = { width: box.scrollWidth, font };
        setTailFit({ source: suggestion, split: true });
        return;
      }
      const splitWidth = splitWidthRef.current;
      if (!splitWidth || splitWidth.font !== font) {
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
    // The chip's font can change without the box resizing, so watch it too.
    const chip = box.querySelector("kbd");
    if (chip) observer.observe(chip);
    return () => observer.disconnect();
  }, [suggestion, splitTail]);

  return (
    <div
      ref={boxRef}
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
          {splitTail ? suggestion.slice(tailStart, glyphStart) : null}
          {/* Embed (not isolate) so the chip follows the final run's direction without
              reordering a preceding Latin run in an RTL line. CSS direction keeps the
              tail out of the bidi flow only, so the outer dir="auto" still scans it. */}
          <span
            className="whitespace-nowrap"
            style={direction ? { direction, unicodeBidi: "embed" } : undefined}
          >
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
