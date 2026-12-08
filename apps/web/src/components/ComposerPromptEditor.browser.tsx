import "../index.css";

import { createRef, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import { ComposerPromptEditor, type ComposerPromptEditorHandle } from "./ComposerPromptEditor";

type EditorProps = ComponentProps<typeof ComposerPromptEditor>;

async function mountEditor(initial: Partial<EditorProps> = {}) {
  const ref = createRef<ComposerPromptEditorHandle>();
  let props: EditorProps = {
    value: "Original draft",
    cursor: 4,
    terminalContexts: [],
    disabled: false,
    placeholder: "Write a message",
    ariaLabel: "Message",
    onRemoveTerminalContext: vi.fn(),
    onChange: vi.fn(),
    onPaste: vi.fn(),
    ...initial,
  };
  const content = () => (
    <>
      <input aria-label="Another control" />
      <ComposerPromptEditor {...props} ref={ref} />
    </>
  );
  const screen = await render(content());
  const editor = document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
  const otherControl = document.querySelector<HTMLInputElement>(
    'input[aria-label="Another control"]',
  )!;
  return {
    ref,
    editor,
    otherControl,
    update: async (updates: Partial<EditorProps>) => {
      props = { ...props, ...updates };
      await screen.rerender(content());
    },
  };
}

async function settleSelection() {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

/** Text extents of a draft paragraph or the placeholder, measured against its own box. */
function textExtents(element: HTMLElement) {
  const paragraph = element.querySelector<HTMLElement>("p") ?? element;
  const box = paragraph.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(paragraph);
  const line = range.getBoundingClientRect();
  return {
    leading: line.left - box.left,
    trailing: box.right - line.right,
  };
}

function focusParentFrame() {
  expect(window.parent).not.toBe(window);
  const body = window.parent.document.body;
  const originalTabIndex = body.getAttribute("tabindex");
  body.tabIndex = -1;
  body.focus();
  return () => {
    if (originalTabIndex === null) body.removeAttribute("tabindex");
    else body.setAttribute("tabindex", originalTabIndex);
  };
}

describe("ComposerPromptEditor focus ownership", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("updates a controlled draft without taking focus from another control", async () => {
    const mounted = await mountEditor();
    mounted.otherControl.focus();
    mounted.otherControl.value = "Keep my selection";
    mounted.otherControl.setSelectionRange(2, 6);

    await mounted.update({ value: "Restored draft", cursor: 3 });
    await settleSelection();

    expect(mounted.editor.textContent).toBe("Restored draft");
    expect(document.activeElement).toBe(mounted.otherControl);
    expect(mounted.otherControl.selectionStart).toBe(2);
    expect(mounted.otherControl.selectionEnd).toBe(6);
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({
      value: "Restored draft",
      cursor: 3,
    });
  });

  it("refreshes mention references without taking focus from another control", async () => {
    const mounted = await mountEditor();
    mounted.otherControl.focus();

    await mounted.update({
      mentionReferences: [{ name: "linear", path: "plugin://linear@openai-curated" }],
    });
    await settleSelection();

    expect(mounted.editor.textContent).toBe("Original draft");
    expect(document.activeElement).toBe(mounted.otherControl);
  });

  it("keeps a controlled update inside an inactive window unfocused", async () => {
    const mounted = await mountEditor();
    mounted.ref.current?.focus();
    await expect.poll(() => document.activeElement).toBe(mounted.editor);
    await settleSelection();
    const restoreParent = focusParentFrame();
    try {
      await expect.poll(() => document.hasFocus()).toBe(false);
      await settleSelection();
      expect(mounted.ref.current?.isFocused()).toBe(false);

      await mounted.update({ value: "Background draft", cursor: 5 });
      await settleSelection();

      expect(mounted.editor.textContent).toBe("Background draft");
      expect(document.hasFocus()).toBe(false);
      expect(mounted.ref.current?.readSnapshot().cursor).toBe(5);
    } finally {
      restoreParent();
    }
  });

  it("preserves another control chosen while the composer is disabled", async () => {
    const mounted = await mountEditor();
    mounted.ref.current?.focus();
    await expect.poll(() => document.activeElement).toBe(mounted.editor);
    await settleSelection();
    await mounted.update({ disabled: true });
    expect(mounted.editor.contentEditable).toBe("false");
    mounted.otherControl.focus();

    await mounted.update({ disabled: false });
    await settleSelection();

    expect(document.activeElement).toBe(mounted.otherControl);
    expect(mounted.ref.current?.isFocused()).toBe(false);
  });

  it("does not reactivate a window when the composer is re-enabled", async () => {
    const mounted = await mountEditor();
    mounted.ref.current?.focus();
    await expect.poll(() => document.activeElement).toBe(mounted.editor);
    await settleSelection();
    await mounted.update({ disabled: true });
    const restoreParent = focusParentFrame();
    try {
      await expect.poll(() => document.hasFocus()).toBe(false);
      await mounted.update({ disabled: false });
      await settleSelection();

      expect(document.hasFocus()).toBe(false);
      expect(mounted.ref.current?.isFocused()).toBe(false);
    } finally {
      restoreParent();
    }
  });

  it("restores composer focus after disabling when no other control was chosen", async () => {
    const mounted = await mountEditor();
    mounted.ref.current?.focus();
    await expect.poll(() => document.activeElement).toBe(mounted.editor);
    await settleSelection();
    expect(document.hasFocus()).toBe(true);
    await mounted.update({ disabled: true });
    expect(mounted.editor.contentEditable).toBe("false");
    await mounted.update({ disabled: false });

    await expect.poll(() => mounted.ref.current?.isFocused()).toBe(true);
    expect(document.activeElement).toBe(mounted.editor);
  });

  it("honors an explicit focusAtEnd after a background draft update", async () => {
    const mounted = await mountEditor();
    mounted.otherControl.focus();
    await mounted.update({ value: "Restored draft", cursor: 3 });

    mounted.ref.current?.focusAtEnd();
    await expect.poll(() => mounted.ref.current?.isFocused()).toBe(true);
    await settleSelection();

    expect(document.activeElement).toBe(mounted.editor);
    expect(mounted.ref.current?.readSnapshot()).toMatchObject({
      value: "Restored draft",
      cursor: "Restored draft".length,
      selectionCollapsed: true,
    });
    expect(window.getSelection()?.anchorOffset).toBe("Restored draft".length);
  });
});

/** Stands in for a chat shortcut handler that owns a page key in its real context. */
function consumePageUp(event: KeyboardEvent) {
  if (event.key === "PageUp") event.preventDefault();
}

/** Keeps scroll events from reaching React while a test isolates the key handler. */
function stopScrollPropagation(event: Event) {
  event.stopPropagation();
}

const overlay = () => document.querySelector<HTMLElement>('[data-testid="composer-prediction"]');
const field = () =>
  document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!.parentElement!;
const footer = () => document.querySelector<HTMLElement>('[data-testid="composer-footer"]')!;

/** Mounts the editor at a fixed width with a stand-in for the controls below it. */
async function mountPredictionEditor(
  props: Partial<EditorProps>,
  options: { readonly width?: number } = {},
) {
  const ref = createRef<ComposerPromptEditorHandle>();
  let current: EditorProps = {
    value: "",
    cursor: 0,
    terminalContexts: [],
    disabled: false,
    placeholder: "Write a message",
    ariaLabel: "Message",
    onRemoveTerminalContext: vi.fn(),
    onChange: vi.fn(),
    onPaste: vi.fn(),
    ...props,
  };
  const content = () => (
    <div style={{ width: options.width ?? 640 }}>
      <ComposerPromptEditor {...current} ref={ref} />
      <div data-testid="composer-footer" style={{ height: 32 }} />
    </div>
  );
  const screen = await render(content());
  await expect.poll(() => (current.prediction ? overlay() : field())).not.toBeNull();
  await settleSelection();
  return {
    ref,
    editor: document.querySelector<HTMLElement>('[data-testid="composer-editor"]')!,
    update: async (updates: Partial<EditorProps>) => {
      current = { ...current, ...updates };
      await screen.rerender(content());
      await settleSelection();
    },
  };
}

function lineHeightOf(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).lineHeight);
}

function ghostRows(): number {
  return Math.round(overlay()!.getBoundingClientRect().height / lineHeightOf(overlay()!));
}

/** Rows the tail's own text spans, chip excluded. */
function tailRows(): number {
  return new Set(ghostParts().textRows.map((row) => Math.round(row.top))).size;
}

function ghostParts() {
  const box = overlay()!;
  const tail = box.querySelector<HTMLElement>("[data-prediction-tail]")!;
  const chip = box.querySelector<HTMLElement>("kbd")!;
  const range = document.createRange();
  range.setStart(tail, 0);
  range.setEndBefore(chip);
  const textRows = Array.from(range.getClientRects());
  return { box, chip, textRows, lastTextRow: textRows[textRows.length - 1]! };
}

/** The chip is fully inside the ghost and sits after the last word, never over it. */
function expectChipAttachedToText(direction: "ltr" | "rtl" = "ltr") {
  const { box, chip, lastTextRow } = ghostParts();
  const boxRect = box.getBoundingClientRect();
  const chipRect = chip.getBoundingClientRect();
  expect(chipRect.right).toBeLessThanOrEqual(boxRect.right + 0.5);
  expect(chipRect.bottom).toBeLessThanOrEqual(boxRect.bottom + 0.5);
  expect(chipRect.top).toBeLessThan(lastTextRow.bottom);
  expect(chipRect.bottom).toBeGreaterThan(lastTextRow.top);
  if (direction === "ltr") expect(chipRect.left).toBeGreaterThanOrEqual(lastTextRow.right);
  else expect(chipRect.right).toBeLessThanOrEqual(lastTextRow.left);
}

/** The rect of the first occurrence of `needle` in the element's text, across elements. */
function textRect(element: HTMLElement, needle: string): DOMRect {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    nodes.push(node as Text);
    text += node.textContent ?? "";
  }
  const index = text.indexOf(needle);
  if (index < 0) throw new Error(`Missing "${needle}" in the prediction`);
  const locate = (offset: number) => {
    for (const node of nodes) {
      const length = node.textContent?.length ?? 0;
      if (offset <= length) return { node, offset };
      offset -= length;
    }
    throw new Error(`Offset ${offset} is outside the prediction`);
  };
  const start = locate(index);
  const end = locate(index + needle.length);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range.getBoundingClientRect();
}

describe("ComposerPromptEditor prediction overlay", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  const prediction = "Fix the fixture and rerun that test.";

  it("shows the ghost text and a Tab chip instead of the placeholder", async () => {
    const mounted = await mountEditor({ value: "", cursor: 0, prediction });

    await expect.poll(() => overlay()?.textContent).toBe(`${prediction}Tab`);
    expect(overlay()?.querySelector('kbd[aria-label="Tab"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("Write a message");
    expect(mounted.editor.getAttribute("aria-placeholder")).toBe(prediction);
    // Drawn in the editor's cell only: the document and the draft stay empty.
    expect(mounted.editor.textContent).toBe("");
    expect(mounted.ref.current?.readSnapshot().value).toBe("");
  });

  it("keeps the normal placeholder when there is no prediction", async () => {
    const mounted = await mountEditor({ value: "", cursor: 0 });

    await expect.poll(() => document.body.textContent).toContain("Write a message");
    expect(overlay()).toBeNull();
    expect(mounted.editor.getAttribute("aria-placeholder")).toBe("Write a message");
  });

  it("leaves a plain draft's scroll position alone when the field resizes", async () => {
    const mounted = await mountEditor({ value: "one\ntwo\nthree\nfour", cursor: 3 });
    const box = mounted.editor.parentElement!;
    box.style.maxHeight = "40px";
    box.style.overflowY = "auto";
    await settleSelection();

    box.scrollTop = 0;
    box.style.width = "160px";
    await settleSelection();
    // Without a prediction there is nothing to keep at the end.
    expect(box.scrollTop).toBe(0);
  });

  it("hides the ghost text once the editor has content", async () => {
    const mounted = await mountEditor({ value: "", cursor: 0, prediction });
    await expect.poll(() => overlay()).not.toBeNull();

    await mounted.update({ value: "My own message", cursor: 3 });

    await expect.poll(() => overlay()).toBeNull();
    expect(mounted.editor.textContent).toBe("My own message");
  });

  describe.each([
    ["block composer", false],
    ["single-row composer", true],
  ])("in the %s", (_layout, singleLine) => {
    it("draws a one-row suggestion without changing the field's height", async () => {
      const mounted = await mountPredictionEditor({ singleLine });
      const emptyHeight = field().getBoundingClientRect().height;

      await mounted.update({ prediction });

      await expect.poll(() => overlay()?.textContent).toBe(`${prediction}Tab`);
      expect(ghostRows()).toBe(1);
      expect(field().getBoundingClientRect().height).toBeCloseTo(emptyHeight, 1);

      await mounted.update({ prediction: null });
      expect(field().getBoundingClientRect().height).toBeCloseTo(emptyHeight, 1);
    });

    it("wraps a two-row suggestion in full and grows the field above the controls", async () => {
      const twoRows =
        "Go ahead with the schema change and the backfill script, both look safe to me, and leave the index rebuild for later.";
      await mountPredictionEditor({ singleLine, prediction: twoRows });

      await expect.poll(() => ghostRows()).toBe(2);
      expect(overlay()?.textContent).toBe(`${twoRows}Tab`);
      expectChipAttachedToText();
      expect(field().getBoundingClientRect().height).toBeGreaterThanOrEqual(
        overlay()!.getBoundingClientRect().height - 0.5,
      );
      expect(footer().getBoundingClientRect().top).toBeGreaterThanOrEqual(
        overlay()!.getBoundingClientRect().bottom - 0.5,
      );
    });

    it("wraps the last word with Tab when only the full text fits on one row", async () => {
      await mountPredictionEditor({ singleLine, prediction });
      const { box, chip } = ghostParts();
      const line = box.querySelector("[data-prediction-line]")!;
      box.style.width = `${Math.ceil(line.getBoundingClientRect().width - chip.getBoundingClientRect().width / 2)}px`;

      await expect.poll(() => ghostRows()).toBe(2);
      expect(overlay()?.textContent).toBe(`${prediction}Tab`);
      const { textRows, lastTextRow } = ghostParts();
      const leading = document.createRange();
      leading.setStart(line, 0);
      leading.setEndBefore(box.querySelector("[data-prediction-tail]")!);
      const leadingRows = Array.from(leading.getClientRects());
      // The last word stayed whole and moved below the leading text, not split under the chip.
      expect(new Set(textRows.map((row) => Math.round(row.top))).size).toBe(1);
      expect(lastTextRow.top).toBeGreaterThanOrEqual(
        leadingRows[leadingRows.length - 1]!.bottom - 0.5,
      );
      expectChipAttachedToText();
    });

    it("keeps the Tab chip after the last word in a right-to-left suggestion", async () => {
      const rtlPrediction = "أعد تشغيل هذا الاختبار.";
      await mountPredictionEditor({ singleLine, prediction: rtlPrediction });

      await expect.poll(() => overlay()?.textContent).toBe(`${rtlPrediction}Tab`);
      expect(ghostRows()).toBe(1);
      expectChipAttachedToText("rtl");
    });

    it("keeps a one-word right-to-left prediction at the right edge", async () => {
      const rtlWord = "اختبار";
      await mountPredictionEditor({ singleLine, prediction: rtlWord });

      await expect.poll(() => overlay()?.textContent).toBe(`${rtlWord}Tab`);
      // The tail's own dir must not hide the suggestion from the preview's direction.
      expect(getComputedStyle(overlay()!).direction).toBe("rtl");
      const box = overlay()!.getBoundingClientRect();
      const word = textRect(overlay()!.querySelector("[data-prediction-line]")!, rtlWord);
      expect(box.right - word.right).toBeLessThan(2);
    });

    it("keeps a leading number right of a right-to-left prediction", async () => {
      const numbered = "123 اختبار";
      await mountPredictionEditor({ singleLine, prediction: numbered });

      await expect.poll(() => overlay()?.textContent).toBe(`${numbered}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      // In an RTL paragraph the first logical run sits rightmost.
      expect(textRect(line, "123").left).toBeGreaterThan(textRect(line, "اختبار").left);
    });

    it("honors a leading right-to-left mark in the prediction direction", async () => {
      const marked = "\u200F123 tests";
      await mountPredictionEditor({ singleLine, prediction: marked });

      await expect.poll(() => overlay()?.textContent).toBe(`${marked}Tab`);
      // The mark is a strong RTL character even though it is not a letter.
      expect(getComputedStyle(overlay()!).direction).toBe("rtl");
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      const box = overlay()!.getBoundingClientRect();
      // RTL right-aligns the line and puts the first logical run (the number) rightmost.
      expect(box.right - textRect(line, "123").right).toBeLessThan(2);
      expect(textRect(line, "123").left).toBeGreaterThan(textRect(line, "tests").left);
    });

    it("keeps the chip after a final Adlam word", async () => {
      const adlam = "𞤀𞤁𞤂";
      const mixed = `Update the file ${adlam}`;
      await mountPredictionEditor({ singleLine, prediction: mixed });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      // Adlam is right-to-left: the chip follows the word on its left.
      await expect
        .poll(() => getComputedStyle(ghostParts().chip.parentElement!).direction)
        .toBe("rtl");
      expectChipAttachedToText("rtl");
    });

    it("keeps the chip after a final number in a right-to-left prediction", async () => {
      const numbered = "أعد الاختبار 123";
      await mountPredictionEditor({ singleLine, prediction: numbered });

      await expect.poll(() => overlay()?.textContent).toBe(`${numbered}Tab`);
      // The number has no strong direction of its own: the sentence's RTL run decides.
      expectChipAttachedToText("rtl");
    });

    it("keeps a final number with the preceding left-to-right text", async () => {
      const mixed = "أعد المحاولة Node 20";
      await mountPredictionEditor({ singleLine, prediction: mixed });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      // Neutral digits stay in the Latin run instead of becoming a separate RTL tail.
      expect(textRect(line, "Node").left).toBeLessThan(textRect(line, "20").left);
    });

    it("keeps a Latin tail in reading order inside a right-to-left suggestion", async () => {
      const mixed = "أعد تشغيل integration tests";
      await mountPredictionEditor({ singleLine, prediction: mixed });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      const integration = textRect(line, "integration");
      const tests = textRect(line, "tests");
      // Isolating the last word in its own box would flip the Latin run to "tests integration".
      expect(integration.left).toBeLessThan(tests.left);
      expect(Math.abs(integration.top - tests.top)).toBeLessThan(1);
      // The chip follows the Latin run instead of jumping to the line's other end.
      expectChipAttachedToText("ltr");
    });

    it("keeps the Tab chip after a Latin path in a wrapped right-to-left suggestion", async () => {
      const mixed = "أعد تشغيل integration foo.bar/xyz-z";
      await mountPredictionEditor({ singleLine, prediction: mixed }, { width: 214 });

      await expect.poll(() => ghostRows()).toBeGreaterThan(1);
      expectChipAttachedToText("ltr");
    });

    it("keeps the chip beside the last glyph of an unspaced suggestion", async () => {
      const unspaced =
        "この長い予測は空白なしで折り返されるので、最後の文字の隣にタブキーが来ます。折り返してもキーは文字から離れません";
      await mountPredictionEditor({ singleLine, prediction: unspaced }, { width: 240 });

      await expect.poll(() => ghostRows()).toBeGreaterThan(1);
      expect(overlay()?.textContent).toBe(`${unspaced}Tab`);
      const { chip, textRows, lastTextRow } = ghostParts();
      const chipRect = chip.getBoundingClientRect();
      // The glued run is one line fragment, and the chip sits just after it.
      expect(textRows).toHaveLength(1);
      expect(chipRect.top).toBeLessThan(lastTextRow.bottom);
      expect(chipRect.bottom).toBeGreaterThan(lastTextRow.top);
      expect(chipRect.left - lastTextRow.right).toBeLessThanOrEqual(16);
    });

    it("keeps a mixed-script final filename with the chip", async () => {
      const mixed = "请先检查这些更改然后更新end-to-end.md";
      await mountPredictionEditor({ singleLine, prediction: mixed }, { width: 245 });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      // The Latin ending run stays whole with the chip instead of wrapping mid-filename.
      expect(textRect(line, "end-to-end.md").height).toBeLessThan(lineHeightOf(overlay()!) * 1.5);
      expectChipAttachedToText("ltr");
    });

    it("keeps a mixed-script path with the chip on a fresh row", async () => {
      const mixed = "Please update the file src/変更.ts";
      await mountPredictionEditor({ singleLine, prediction: mixed }, { width: 220 });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      // The path stays one group instead of splitting before .ts.
      expect(textRect(line, "src/変更.ts").height).toBeLessThan(lineHeightOf(overlay()!) * 1.5);
      expectChipAttachedToText("ltr");
    });

    it("keeps a mixed-script bare filename with the chip", async () => {
      const mixed = "Open the file 更新履歴.ts";
      await mountPredictionEditor({ singleLine, prediction: mixed }, { width: 200 });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      // The whole filename stays one group instead of leaving 更新履 behind.
      expect(textRect(line, "更新履歴.ts").height).toBeLessThan(lineHeightOf(overlay()!) * 1.5);
      expectChipAttachedToText("ltr");
    });

    it("keeps a punctuated mixed-script filename with the chip", async () => {
      const mixed = "Open the file 更新履歴.ts.";
      await mountPredictionEditor({ singleLine, prediction: mixed }, { width: 200 });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      // The sentence period does not hide the extension from the filename check.
      expect(textRect(line, "更新履歴.ts").height).toBeLessThan(lineHeightOf(overlay()!) * 1.5);
      expectChipAttachedToText("ltr");
    });

    it("keeps a mixed-direction filename in reading order", async () => {
      const mixed = "Open file שלום.txt";
      await mountPredictionEditor({ singleLine, prediction: mixed });

      await expect.poll(() => overlay()?.textContent).toBe(`${mixed}Tab`);
      const line = overlay()!.querySelector<HTMLElement>("[data-prediction-line]")!;
      const stem = textRect(line, "שלום");
      const extension = textRect(line, ".txt");
      const chip = overlay()!.querySelector("kbd")!.getBoundingClientRect();
      // The Hebrew stem stays before the extension, and the chip follows both.
      expect(stem.right).toBeLessThanOrEqual(extension.left + 0.5);
      expect(extension.right).toBeLessThanOrEqual(chip.left + 0.5);
    });

    it("shows more than three rows without shortening the suggestion", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 480 },
      );

      await expect.poll(() => ghostRows()).toBeGreaterThan(3);
      expect(overlay()?.textContent).toBe(`${longSuggestion}Tab`);
      expectChipAttachedToText();
      expect(footer().getBoundingClientRect().top).toBeGreaterThanOrEqual(
        overlay()!.getBoundingClientRect().bottom - 0.5,
      );
      expect(mounted.editor.getAttribute("aria-placeholder")).toBe(longSuggestion);
    });

    it("bounds a long prediction to the editor's height and keeps its end reachable", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 140 },
      );

      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      const box = field();
      // The field scrolls at the editor's own max height instead of growing past it.
      expect(box.getBoundingClientRect().height).toBeLessThanOrEqual(200.5);
      expect(overlay()?.textContent).toBe(`${longSuggestion}Tab`);

      // The preview opens at its end, so the Tab hint is visible without scrolling.
      const chipRect = overlay()!.querySelector("kbd")!.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      expect(chipRect.top).toBeGreaterThanOrEqual(boxRect.top - 0.5);
      expect(chipRect.bottom).toBeLessThanOrEqual(boxRect.bottom + 0.5);
      // The last visible row is still the editor, so a click there focuses it.
      const hit = document.elementFromPoint(
        chipRect.left + chipRect.width / 2,
        chipRect.top + chipRect.height / 2,
      );
      expect(hit === mounted.editor || mounted.editor.contains(hit)).toBe(true);
      // The full suggestion stays reachable: the preview still scrolls back to its start.
      expect(box.scrollHeight).toBeGreaterThan(box.clientHeight);
      box.scrollTop = 0;
      expect(box.scrollTop).toBe(0);
    });

    it("wraps an oversized final token and keeps the chip beside its last fragment", async () => {
      const longToken = "ComposerPredictionGhostSuggestionOverlayWrapperClassName".repeat(3);
      const oversized = `please update ${longToken}`;
      await mountPredictionEditor({ singleLine, prediction: oversized }, { width: 240 });

      await expect.poll(() => ghostRows()).toBeGreaterThan(1);
      expect(overlay()?.textContent).toBe(`${oversized}Tab`);
      const { box, chip, lastTextRow } = ghostParts();
      const chipRect = chip.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      const gap = chipRect.left - lastTextRow.right;
      // The tail wrapped instead of forcing a horizontal scroll, and the chip follows it on
      // the same row: a chip wrapped onto its own line would fail the overlap and the gap.
      expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1);
      expect(chipRect.right).toBeLessThanOrEqual(boxRect.right + 0.5);
      expect(chipRect.top).toBeLessThan(lastTextRow.bottom);
      expect(chipRect.bottom).toBeGreaterThan(lastTextRow.top);
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap).toBeLessThanOrEqual(16);
    });

    it("rejoins a split tail after the chat font shrinks", async () => {
      const suggestion = "Open the file composer-prediction-tab-chip.md";
      await mountPredictionEditor({ singleLine, prediction: suggestion }, { width: 240 });
      await expect.poll(() => tailRows()).toBeGreaterThan(1);

      document.documentElement.style.setProperty("--app-font-size-chat", "11px");
      try {
        // The split width was measured at the old font; the full tail now fits.
        await expect.poll(() => tailRows()).toBe(1);
        expectChipAttachedToText("ltr");
      } finally {
        document.documentElement.style.removeProperty("--app-font-size-chat");
      }
    });

    it("rejoins a split tail when the UI font narrows", async () => {
      const suggestion = "Open the file composer-prediction-tab-chip.md";
      await mountPredictionEditor({ singleLine, prediction: suggestion }, { width: 900 });
      const { box, chip } = ghostParts();
      const tail = box.querySelector<HTMLElement>("[data-prediction-tail]")!;
      const tailText = textRect(tail, "composer-prediction-tab-chip.md").width;
      // Just narrow enough that the default chip forces a split.
      box.style.width = `${Math.ceil(tailText + chip.getBoundingClientRect().width - 4)}px`;
      await expect.poll(() => tailRows()).toBeGreaterThan(1);

      document.documentElement.style.setProperty("--app-font-size-ui", "4px");
      try {
        // Only the chip's font changed; its narrower run makes the full tail fit.
        await expect.poll(() => tailRows()).toBe(1);
      } finally {
        document.documentElement.style.removeProperty("--app-font-size-ui");
      }
    });

    it("keeps the editable line in view while the preview scrolls", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 140 },
      );
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      mounted.editor.focus();
      await settleSelection();

      const boxRect = field().getBoundingClientRect();
      const editorRect = mounted.editor.getBoundingClientRect();
      // The editable line stays pinned at the top instead of scrolling out of the field.
      expect(editorRect.top).toBeGreaterThanOrEqual(boxRect.top - 0.5);
      expect(editorRect.top).toBeLessThanOrEqual(boxRect.bottom);
      // The Tab hint is visible at the same time.
      const chipRect = overlay()!.querySelector("kbd")!.getBoundingClientRect();
      expect(chipRect.top).toBeGreaterThanOrEqual(boxRect.top - 0.5);
      expect(chipRect.bottom).toBeLessThanOrEqual(boxRect.bottom + 0.5);
    });

    it("keeps the preview at its end after a reflow only while it was there", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      await mountPredictionEditor({ singleLine, prediction: longSuggestion }, { width: 480 });
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      await expect.poll(() => ghostRows()).toBeGreaterThan(3);
      expect(distanceFromEnd()).toBeLessThanOrEqual(1);

      // Narrowing adds rows: a reader at the end stays at the end.
      box.style.width = "200px";
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      // A reader who scrolled up is not pulled away by the next reflow.
      box.scrollTop = 0;
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      box.style.width = "198px";
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(box.scrollTop).toBe(0);
    });

    it("scrolls a long prediction with PageUp without replacing the draft", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 140 },
      );
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      expect(distanceFromEnd()).toBeLessThanOrEqual(1);

      mounted.editor.focus();
      await settleSelection();
      await userEvent.keyboard("{PageUp}");

      // The hidden opening lines are reachable, and the draft is still empty.
      expect(distanceFromEnd()).toBeGreaterThan(box.clientHeight * 0.5);
      expect(mounted.ref.current?.readSnapshot().value).toBe("");
      expect(overlay()?.textContent).toBe(`${longSuggestion}Tab`);

      await userEvent.keyboard("{PageDown}");
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
    });

    it("leaves modified page keys for their shortcuts", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 140 },
      );
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      mounted.editor.focus();
      await settleSelection();

      for (const modifier of [{ ctrlKey: true }, { altKey: true }]) {
        for (const key of ["PageUp", "PageDown"]) {
          const event = new KeyboardEvent("keydown", {
            key,
            ...modifier,
            bubbles: true,
            cancelable: true,
          });
          mounted.editor.dispatchEvent(event);
          expect(event.defaultPrevented).toBe(false);
        }
      }
    });

    it("keeps the Tab hint in view when the ghost mounts after the prediction", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, value: "Recalled draft", cursor: 14 },
        { width: 140 },
      );
      const box = field();
      // Hold the box at its cap, so mounting the ghost cannot resize it and deliver a
      // reflow to the box observer.
      box.style.minHeight = "200px";
      await settleSelection();

      // The prediction returns while the recalled draft is still there; its effect
      // runs with no ghost to observe. The draft clears afterwards.
      await mounted.update({ prediction: longSuggestion });
      expect(overlay()).toBeNull();
      await mounted.update({ value: "", cursor: 0 });
      await expect.poll(() => overlay()).not.toBeNull();
      await expect
        .poll(() => box.scrollHeight - box.clientHeight - box.scrollTop)
        .toBeLessThanOrEqual(1);

      document.documentElement.style.setProperty("--app-font-size-chat", "20px");
      try {
        await expect
          .poll(() => {
            const chip = overlay()!.querySelector("kbd")!.getBoundingClientRect();
            const boxRect = box.getBoundingClientRect();
            return chip.bottom <= boxRect.bottom + 0.5 && chip.top >= boxRect.top - 0.5;
          })
          .toBe(true);
      } finally {
        document.documentElement.style.removeProperty("--app-font-size-chat");
      }
    });

    it("keeps following the end when a scroll event trails an automatic scroll", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      await mountPredictionEditor({ singleLine, prediction: longSuggestion }, { width: 140 });
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      // A reflow adds rows while the scroll event queued by the last automatic write is
      // still pending: that stale event must not detach the reader.
      const extra = document.createElement("div");
      extra.style.height = "120px";
      overlay()!.append(extra);
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
    });

    it("resumes following the end when the reader returns to the bottom", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      await mountPredictionEditor({ singleLine, prediction: longSuggestion }, { width: 140 });
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      box.scrollTop = 0;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      expect(distanceFromEnd()).toBeGreaterThan(1);

      // Back at the bottom: the next reflow must follow the end again.
      box.scrollTop = box.scrollHeight;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      const extra = document.createElement("div");
      extra.style.height = "120px";
      overlay()!.append(extra);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
    });

    it("leaves a page key to a shortcut handler that consumes it", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 140 },
      );
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      const box = field();
      const before = box.scrollTop;
      window.addEventListener("keydown", consumePageUp);
      try {
        const event = new KeyboardEvent("keydown", {
          key: "PageUp",
          bubbles: true,
          cancelable: true,
        });
        mounted.editor.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        expect(box.scrollTop).toBe(before);
      } finally {
        window.removeEventListener("keydown", consumePageUp);
      }
    });

    it("stays detached when a resize clamps the scroll position", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      await mountPredictionEditor({ singleLine, prediction: longSuggestion }, { width: 140 });
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      box.scrollTop = 200;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      expect(distanceFromEnd()).toBeGreaterThan(1);

      // Widening shortens the preview until the browser clamps the position down to
      // the new bottom; that clamp is not the reader returning.
      box.style.width = "900px";
      await settleSelection();
      box.style.width = "140px";
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      await settleSelection();
      await settleSelection();
      expect(distanceFromEnd()).toBeGreaterThan(1);
    });

    it("resumes following when the reader reaches the bottom after a clamp", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      await mountPredictionEditor({ singleLine, prediction: longSuggestion }, { width: 140 });
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      box.scrollTop = 200;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      expect(distanceFromEnd()).toBeGreaterThan(1);

      // Widen until the position clamps to 0, then narrow only part way: the reader
      // scrolls down to a bottom still below the old 200.
      box.style.width = "900px";
      await settleSelection();
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      let bottom = 0;
      for (const width of [320, 300, 280, 260, 240, 220, 200]) {
        box.style.width = `${width}px`;
        await settleSelection();
        bottom = box.scrollHeight - box.clientHeight;
        if (bottom > 0 && bottom < 200) break;
      }
      expect(bottom).toBeGreaterThan(0);
      expect(bottom).toBeLessThan(200);
      box.scrollTop = bottom;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));

      box.style.width = "140px";
      await settleSelection();
      await settleSelection();
      expect(distanceFromEnd()).toBeLessThanOrEqual(1);
    });

    it("resumes following when PageDown reaches a clamped end", async () => {
      const longSuggestion =
        "ok go ahead with the first two steps, but leave the third out for now, I do not want to touch the production table until we have a backup. tell me when both are done so I can check, and also rerun the migration dry run against staging before you open the pull request for review please, then send me a short summary of what changed and what still needs a look";
      const mounted = await mountPredictionEditor(
        { singleLine, prediction: longSuggestion },
        { width: 140 },
      );
      const box = field();
      const distanceFromEnd = () => box.scrollHeight - box.clientHeight - box.scrollTop;
      await expect.poll(() => ghostRows()).toBeGreaterThan(10);
      await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);

      box.scrollTop = 200;
      box.dispatchEvent(new Event("scroll", { bubbles: true }));
      box.style.width = "900px";
      expect(box.scrollHeight - box.clientHeight).toBe(0);
      box.dispatchEvent(new Event("scroll", { bubbles: true }));

      // Freeze scroll events, so only the key handler can restore follow.
      window.addEventListener("scroll", stopScrollPropagation, true);
      try {
        mounted.editor.focus();
        await userEvent.keyboard("{PageDown}");
        box.style.width = "200px";
        await settleSelection();
        await settleSelection();
      } finally {
        window.removeEventListener("scroll", stopScrollPropagation, true);
      }
      expect(distanceFromEnd()).toBeLessThanOrEqual(1);
    });

    it("moves a hyphenated final word with the chip instead of leaving a prefix", async () => {
      const hyphenated = "Walk through the setup end-to-end";
      await mountPredictionEditor({ singleLine, prediction: hyphenated });
      const { box, chip } = ghostParts();
      const line = box.querySelector("[data-prediction-line]")!;
      box.style.width = `${Math.ceil(line.getBoundingClientRect().width - chip.getBoundingClientRect().width / 2)}px`;

      await expect.poll(() => ghostRows()).toBe(2);
      const { textRows } = ghostParts();
      // The whole final word moved with the chip; no "end-to-" is left on the previous row.
      expect(new Set(textRows.map((row) => Math.round(row.top))).size).toBe(1);
    });
  });
});

describe("ComposerPromptEditor text direction", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("anchors a right-to-left draft to the right edge", async () => {
    const mounted = await mountEditor();
    const draft = "مرحبا بالعالم";

    await mounted.update({ value: draft, cursor: draft.length });
    await settleSelection();

    const extents = textExtents(mounted.editor);
    expect(extents.trailing).toBeLessThan(1);
    expect(extents.leading).toBeGreaterThan(8);
  });

  it("resolves the placeholder from its own first strong character", async () => {
    const mounted = await mountEditor();
    const placeholder = () =>
      mounted.editor.parentElement!.querySelector<HTMLElement>(
        '[data-testid="composer-placeholder"]',
      )!;

    await mounted.update({ value: "", cursor: 0, placeholder: "پیام خود را بنویسید" });
    await settleSelection();

    const rtl = textExtents(placeholder());
    expect(rtl.trailing).toBeLessThan(1);
    expect(rtl.leading).toBeGreaterThan(8);

    await mounted.update({ placeholder: "Write a message" });
    await settleSelection();

    const ltr = textExtents(placeholder());
    expect(ltr.leading).toBeLessThan(1);
    expect(ltr.trailing).toBeGreaterThan(8);
  });
});
