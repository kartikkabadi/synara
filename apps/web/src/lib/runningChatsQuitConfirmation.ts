// FILE: runningChatsQuitConfirmation.ts
// Purpose: Lists in-progress chats and builds the desktop quit confirmation copy.
// Layer: UI logic helper
// Depends on: Sidebar-equivalent "working" signals (running/connecting/live tail).

import { t } from "~/i18n";

export interface RunningChatQuitCandidate {
  readonly id: string;
  readonly title: string;
  readonly hasLiveTailWork?: boolean | undefined;
  readonly session?: { readonly status?: string | null } | null | undefined;
}

export interface RunningChatQuitSummary {
  readonly id: string;
  readonly title: string;
}

export interface RunningChatsQuitCopy {
  readonly title: string;
  readonly description: string;
  readonly resumeLabel: string;
  readonly stayLabel: string;
  readonly quitLabel: string;
}

/** Bounded wait for the server to record the resume intent; quit must stay snappy. */
export const QUIT_RESUME_PREPARE_TIMEOUT_MS = 1500;

export interface RunningChatsQuitStoreSlice {
  readonly sidebarThreadSummaryById: Readonly<Record<string, RunningChatQuitCandidate>>;
  readonly threadSessionById?: Readonly<
    Record<string, { readonly status?: string | null } | null | undefined>
  >;
  readonly threadShellById?: Readonly<Record<string, { readonly title?: string } | undefined>>;
}

function runningChatDisplayTitle(title: string | null | undefined): string {
  const trimmed = title?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : t("workspace:searchPalette_untitledThread");
}

export function isRunningChatForQuit(thread: {
  readonly hasLiveTailWork?: boolean | undefined;
  readonly session?: { readonly status?: string | null } | null | undefined;
}): boolean {
  if (thread.hasLiveTailWork === true) {
    return true;
  }
  const status = thread.session?.status;
  return status === "running" || status === "connecting";
}

export function listRunningChatsForQuit(
  threads: ReadonlyArray<RunningChatQuitCandidate>,
): ReadonlyArray<RunningChatQuitSummary> {
  const seen = new Set<string>();
  const chats: RunningChatQuitSummary[] = [];
  for (const thread of threads) {
    if (seen.has(thread.id) || !isRunningChatForQuit(thread)) {
      continue;
    }
    seen.add(thread.id);
    chats.push({ id: thread.id, title: runningChatDisplayTitle(thread.title) });
  }
  return chats.toSorted(compareRunningChatSummaries);
}

export function listRunningChatsFromDesktopStore(
  state: RunningChatsQuitStoreSlice,
): ReadonlyArray<RunningChatQuitSummary> {
  const candidates: RunningChatQuitCandidate[] = Object.values(state.sidebarThreadSummaryById);
  const listedIds = new Set(candidates.map((thread) => thread.id));

  for (const [id, session] of Object.entries(state.threadSessionById ?? {})) {
    if (listedIds.has(id)) {
      continue;
    }
    candidates.push({
      id,
      title: state.threadShellById?.[id]?.title ?? "",
      session,
    });
  }

  return listRunningChatsForQuit(candidates);
}

export function runningChatsQuitCopy(
  chats: ReadonlyArray<RunningChatQuitSummary>,
  appName = "Synara",
  translate: typeof t = t,
): RunningChatsQuitCopy {
  return {
    title:
      chats.length === 0
        ? translate("workspace:quit_idleTitle", { appName })
        : translate("workspace:quit_runningTitle", { count: chats.length }),
    description:
      chats.length === 0
        ? translate("workspace:quit_idleDescription")
        : translate("workspace:quit_runningDescription", { appName }),
    resumeLabel: translate("workspace:quit_resume", { count: chats.length }),
    stayLabel: translate("common:form_cancel"),
    quitLabel: translate("workspace:quit_action"),
  };
}

/** The ordinary user turn dispatched on each remembered chat at the next launch. */
export function quitResumeContinuationPrompt(appName = "Synara"): string {
  return `${appName} was closed while this chat was still running. Continue where you left off.`;
}

export interface StopRunningChatsForQuitInput {
  readonly chats: ReadonlyArray<Pick<RunningChatQuitSummary, "id">>;
  readonly dispatchInterrupt: (threadId: string) => Promise<unknown> | unknown;
  /**
   * When set, ask the server to durably record the chats for resume (it also
   * interrupts them). On failure or timeout, wait for ordinary stop receipts.
   */
  readonly resume?: {
    readonly prepare: (threadIds: ReadonlyArray<string>) => Promise<unknown>;
    readonly timeoutMs?: number;
  };
}

/** Wait for durable command admission and leave provider teardown with the server. */
export async function stopRunningChatsForQuit(
  input: StopRunningChatsForQuitInput,
): Promise<boolean> {
  if (input.chats.length === 0) {
    return true;
  }

  const resume = input.resume;
  if (resume) {
    const threadIds = input.chats.map((chat) => chat.id);
    const recorded = await withBoundedWait(
      () => resume.prepare(threadIds),
      resume.timeoutMs ?? QUIT_RESUME_PREPARE_TIMEOUT_MS,
    );
    if (recorded) {
      return true;
    }
  }

  return withBoundedWait(
    () => Promise.all(input.chats.map(async (chat) => input.dispatchInterrupt(chat.id))),
    QUIT_RESUME_PREPARE_TIMEOUT_MS,
  );
}

export function confirmQuitResumeCancellation(
  cancel: () => Promise<{ readonly canceled: boolean } | undefined>,
): Promise<boolean> {
  return withBoundedWait(
    cancel,
    QUIT_RESUME_PREPARE_TIMEOUT_MS,
    (result) => result?.canceled === true,
  );
}

async function withBoundedWait<Result>(
  run: () => Promise<Result>,
  timeoutMs: number,
  confirmed: (result: Result) => boolean = () => true,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve()
        .then(run)
        .then(confirmed, () => false),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function compareRunningChatSummaries(
  left: RunningChatQuitSummary,
  right: RunningChatQuitSummary,
): number {
  const byTitle = left.title.localeCompare(right.title);
  if (byTitle !== 0) {
    return byTitle;
  }
  return left.id.localeCompare(right.id);
}
