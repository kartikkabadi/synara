// FILE: ComposerPredictionGhost.tsx
// Purpose: The composer prediction's ghost text: the dimmed suggestion followed by the Tab key
//          chip, wrapping in the editor's grid cell up to the editor's max height so the
//          composer grows with the full suggestion instead of spilling over its controls.
// Layer: Composer UI
// Exports: ComposerPredictionGhost

import { useLayoutEffect, useRef, useState } from "react";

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
  if (unspaced) return end - last.segment.length;
  // A bare filename keeps its stem too: an extension-only run would leave it behind.
  // Trailing sentence punctuation is ignored for the check but stays in the text.
  const run = word.slice(glyphs[runStart]!.index);
  if (/^(\.[\p{L}\d]+)+$/u.test(run.replace(/[.,;:!?]+$/u, ""))) {
    while (runStart > 0 && UNSPACED_SCRIPT.test(glyphs[runStart - 1]!.segment)) runStart -= 1;
  }
  return wordStart + glyphs[runStart]!.index;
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
  const tailRef = useRef<HTMLSpanElement>(null);
  const [tailDirection, setTailDirection] = useState<"ltr" | "rtl" | null>(null);
  let glyphStart = tailEnd;
  for (const { index } of graphemeSegmenter.segment(suggestion.slice(tailStart, tailEnd))) {
    glyphStart = tailStart + index;
  }

  useLayoutEffect(() => {
    const tail = tailRef.current;
    if (!tail) return;
    // Resolve the ending run with the browser's bidi rule (dir="auto"), which knows every
    // right-to-left script; a letter-range heuristic does not. Probe with both marks: when
    // they disagree the run has no strong character, so it stays in the surrounding flow.
    const probe = document.createElement("span");
    probe.dir = "auto";
    probe.style.cssText = "position: absolute; visibility: hidden; white-space: pre;";
    tail.append(probe);
    const resolve = (mark: string) => {
      probe.textContent = `${suggestion.slice(glyphStart, tailEnd)}${mark}`;
      return getComputedStyle(probe).direction;
    };
    const withRtl = resolve("\u200F");
    const next = withRtl === resolve("\u200E") ? (withRtl === "rtl" ? "rtl" : "ltr") : null;
    probe.remove();
    setTailDirection((current) => (current === next ? current : next));
  }, [glyphStart, suggestion, tailEnd]);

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
          <span ref={tailRef} className="whitespace-nowrap">
            {suggestion.slice(splitTail ? glyphStart : tailStart, glyphStart)}
            {/* Embed (not isolate) only the final run and the chip: the rest of the
                filename keeps the paragraph's bidi flow, and the chip still follows the
                last run's direction. */}
            <span
              style={tailDirection ? { direction: tailDirection, unicodeBidi: "embed" } : undefined}
            >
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
      </span>
    </div>
  );
}
