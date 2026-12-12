// FILE: SynaraBuiltIn.tsx
// The server manages API keys. Settings hold only account identities.

import {
  MODEL_OPTIONS_BY_PROVIDER,
  normalizePiByokBaseUrl,
  piByokProvider,
  type PiByokProvider as Vendor,
  type ServerProviderStatus,
  type ServerSettingsView,
} from "@synara/contracts";
import { isPiByokApiKey } from "@synara/shared/providerInstances";
import { SynaraLogo } from "@synara/profile-ui/logo";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

import { removeProviderInstancePreferences, useAppSettings } from "~/appSettings";
import { useComposerDraftStore } from "~/composerDraftStore";
import { isLoopbackHostname } from "~/components/Sidebar.logic";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogDescription,
  dialogFieldLabelClassName,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useProviderStatusesForLocalConfig } from "~/hooks/useProviderStatusesForLocalConfig";
import { useRefreshProviderStatusesNow } from "~/hooks/useProviderStatusRefresh";
import { useTranslation } from "~/i18n";
import { readExecutionContext } from "~/lib/hosts/executionContext";
import { isProviderUsable } from "~/lib/providerAvailability";
import { providerDiscoveryQueryKeys } from "~/lib/providerDiscoveryReactQuery";
import { serverAuthSessionQueryOptions, serverQueryKeys } from "~/lib/serverReactQuery";
import { ensureNativeApi } from "~/nativeApi";
import { buildModelSelection } from "~/providerModelOptions";
import { rawSocketUrl } from "~/wsTransport";
import {
  Combobox,
  ComboboxTrigger,
  ComboboxPopup,
  ComboboxInput,
  ComboboxList,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxCollection,
} from "~/components/ui/combobox";
import { selectTriggerVariants } from "~/components/ui/select";
import { ChevronDownIcon } from "~/lib/icons";
import { SettingsCard, SettingsListRow } from "../SettingsPanelPrimitives";

const VENDORS: Record<Vendor, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google Gemini",
  xai: "xAI",
  deepseek: "DeepSeek",
  mistral: "Mistral",
  openrouter: "OpenRouter",
  groq: "Groq",
  opencode: "OpenCode",
  "opencode-go": "OpenCode Go",
  custom: "Custom URL",
};

const groups: { label: string; items: Vendor[] }[] = [
  { label: "Providers", items: ["openai", "anthropic", "google", "xai", "deepseek", "mistral"] },
  { label: "Platforms", items: ["openrouter", "groq", "opencode"] },
  { label: "Subscriptions", items: ["opencode-go"] },
  { label: "Other", items: ["custom"] },
];

function useCanManageKeys() {
  const context = readExecutionContext();
  const local =
    !context?.remote &&
    !context?.remoteHostId &&
    isLoopbackHostname(new URL(rawSocketUrl(null)).hostname);
  const desktop = Boolean(window.desktopBridge);
  const { data } = useQuery({ ...serverAuthSessionQueryOptions(), enabled: local && !desktop });
  return local && (desktop || data?.role === "owner" || data?.auth.policy === "unsafe-no-auth");
}

function hasKey(status: ServerProviderStatus | undefined) {
  return status?.status === "ready" && status.authType === "apiKey";
}

export function SynaraBuiltInRow() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const statuses = useProviderStatusesForLocalConfig();
  const canManage = useCanManageKeys();
  if (!canManage) return null;
  const accounts = statuses.flatMap((status) => {
    const vendor = piByokProvider(status.instanceId);
    return vendor ? [{ vendor, status }] : [];
  });
  const configured = accounts.filter(({ status }) => hasKey(status));
  const initialVendor = configured[0]?.vendor ?? accounts[0]?.vendor ?? "openai";
  return (
    <SettingsCard>
      <SettingsListRow
        leading={<SynaraLogo aria-hidden className="size-6 text-foreground" />}
        title={t("settings:builtIn_name")}
        description={
          configured.length
            ? configured
                .map(({ vendor, status }) =>
                  t(
                    status.apiKeyStorage === "protected"
                      ? "settings:builtIn_protected"
                      : "settings:builtIn_session",
                    { provider: VENDORS[vendor] },
                  ),
                )
                .join(", ")
            : t("settings:builtIn_intro")
        }
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
            {t(configured.length ? "settings:builtIn_manage" : "settings:builtIn_connect")}
          </Button>
        }
      />
      {open ? (
        <BuiltInKeyDialog initialVendor={initialVendor} onClosed={() => setOpen(false)} />
      ) : null}
    </SettingsCard>
  );
}

export function BuiltInKeyDialog(props: {
  initialVendor: Vendor;
  instanceId?: string;
  onClosed: () => void;
}) {
  const { t } = useTranslation();
  const { settings, defaults, updateSettingsAndWait, serverSettings } = useAppSettings();
  const queryClient = useQueryClient();
  const canManage = useCanManageKeys();
  const statuses = useProviderStatusesForLocalConfig();
  const refresh = useRefreshProviderStatusesNow();
  const formId = useId();
  const destination = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [vendor, setVendor] = useState(props.initialVendor);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [useForChats, setUseForChats] = useState(
    () =>
      !props.instanceId &&
      !settings.defaultProviderInstanceId &&
      !useComposerDraftStore.getState().stickyActiveProvider &&
      !statuses.some(isProviderUsable),
  );
  // Reuse the account after a restart or an interrupted setup. Never create an
  // alternate route for an existing thread or borrow the CLI's launch settings.
  const existingId =
    props.instanceId ??
    Object.keys(settings.providerInstances).find((id) => piByokProvider(id) === vendor);
  const status = existingId
    ? statuses.find((candidate) => candidate.instanceId === existingId)
    : undefined;
  const configured = hasKey(status);
  const provider = VENDORS[vendor];
  const disabled = settings.disabledProviders.includes("pi");

  const save = async (action: "save" | "removeKey" | "removeAccount") => {
    const remove = action !== "save";
    if (busy || !canManage || !serverSettings || (remove ? !existingId : disabled)) return;
    const baseUrl = !remove && vendor === "custom" ? destination.current?.value.trim() : undefined;
    if (!remove && vendor === "custom" && !normalizePiByokBaseUrl(baseUrl)) {
      setError(t("settings:builtIn_invalidUrl"));
      destination.current?.focus();
      return;
    }
    const apiKey = remove ? null : (field.current?.value.trim() ?? "");
    if (field.current) field.current.value = "";
    if (apiKey !== null && !isPiByokApiKey(vendor, apiKey)) {
      setError(t("settings:builtIn_invalid", { provider }));
      field.current?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const instanceId = existingId ?? `synara-byok-${vendor}-${crypto.randomUUID()}`;
      const api = ensureNativeApi();
      if (!existingId) {
        await updateSettingsAndWait({
          providerInstances: {
            ...settings.providerInstances,
            [instanceId]: {
              driver: "pi",
              displayName: `${t("settings:builtIn_name")} · ${provider}`,
              enabled: true,
            },
          },
        });
      }
      // updateSettingsAndWait can roll back a rejected write without throwing.
      const currentSettings = () =>
        queryClient.getQueryData<ServerSettingsView>(serverQueryKeys.settings());
      if (!remove && currentSettings()?.providerInstances[instanceId]?.driver !== "pi") {
        setError(t("settings:unableToSaveProviderSettings"));
        return;
      }
      await api.server.setPiByokKey({ instanceId, apiKey, ...(baseUrl ? { baseUrl } : {}) });
      if (action === "removeAccount") {
        // Clear the key first. A failed clear must leave the account reachable.
        await updateSettingsAndWait(
          removeProviderInstancePreferences(currentSettings() ?? settings, instanceId),
        );
        const saved = currentSettings();
        if (!saved || saved.providerInstances[instanceId]) {
          setError(t("settings:builtIn_accountError"));
          await refresh({ silent: true });
          return;
        }
        if (settings.defaultProviderInstanceId === instanceId) {
          await updateSettingsAndWait({
            defaultProvider: defaults.defaultProvider,
            defaultProviderInstanceId: defaults.defaultProviderInstanceId,
          });
        }
        useComposerDraftStore.setState((state) => {
          const stickyModelSelectionByProvider = { ...state.stickyModelSelectionByProvider };
          delete stickyModelSelectionByProvider[instanceId];
          return {
            stickyModelSelectionByProvider,
            stickyActiveProvider:
              state.stickyActiveProvider === instanceId ? null : state.stickyActiveProvider,
          };
        });
      }
      const updated = await refresh({ silent: true });
      await queryClient.invalidateQueries({
        queryKey: [...providerDiscoveryQueryKeys.modelsAll, "pi", instanceId],
      });
      if (
        !updated ||
        hasKey(updated.find((candidate) => candidate.instanceId === instanceId)) === remove
      ) {
        setError(t("settings:builtIn_check"));
        return;
      }
      if (!remove && (useForChats || vendor === "custom")) {
        const result = await api.provider.listModels({
          provider: "pi",
          instanceId,
          refresh: "now",
        });
        // Discovery puts the recommended model first. Keep the curated defaults for OpenAI and Anthropic.
        const catalog =
          vendor === "openai"
            ? MODEL_OPTIONS_BY_PROVIDER.codex
            : vendor === "anthropic"
              ? MODEL_OPTIONS_BY_PROVIDER.claudeAgent
              : undefined;
        const model = result.models.find(
          ({ slug }) => !catalog || catalog.some((option) => slug === vendor + "/" + option.slug),
        )?.slug;
        if (result.error || !model) {
          setError(t("settings:builtIn_noModels"));
          return;
        }
        if (!useForChats) {
          props.onClosed();
          return;
        }
        await updateSettingsAndWait({
          defaultProvider: "pi",
          defaultProviderInstanceId: instanceId,
        });
        useComposerDraftStore
          .getState()
          .setStickyModelSelection(buildModelSelection("pi", model, undefined, { instanceId }));
      }
      props.onClosed();
    } catch {
      // RPC failures can include input. Never render the message or log it.
      setError(t(remove ? "settings:builtIn_removeError" : "settings:builtIn_error"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClosed();
      }}
    >
      <DialogPopup className="max-w-sm" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t("settings:builtIn_name")}</DialogTitle>
          <DialogDescription>
            {canManage && !disabled && vendor === "custom"
              ? t("settings:builtIn_customNotice")
              : canManage && !disabled && vendor === "opencode-go"
                ? t("settings:builtIn_goNotice")
                : t(
                    !canManage
                      ? "settings:builtIn_local"
                      : disabled
                        ? "settings:builtIn_disabled"
                        : "settings:builtIn_billing",
                    { provider },
                  )}
            {canManage && !disabled
              ? " " +
                t(
                  !configured
                    ? "settings:builtIn_keyStorage"
                    : status?.apiKeyStorage === "protected"
                      ? "settings:builtIn_keyProtected"
                      : "settings:builtIn_keySession",
                )
              : null}
          </DialogDescription>
        </DialogHeader>
        {canManage ? (
          <>
            <DialogPanel>
              {!props.instanceId ? (
                <Combobox<Vendor>
                  items={groups}
                  itemToStringLabel={(id) => VENDORS[id]}
                  disabled={busy}
                  value={vendor}
                  autoHighlight
                  onValueChange={(next) => {
                    if (!next) return;
                    setVendor(next);
                    setError(null);
                  }}
                >
                  <ComboboxTrigger
                    className={selectTriggerVariants()}
                    aria-label={`${t("workspace:models_customModelProvider")}: ${provider}`}
                  >
                    {provider}
                    <ChevronDownIcon />
                  </ComboboxTrigger>
                  <ComboboxPopup className="w-(--anchor-width)">
                    <div className="p-1">
                      <ComboboxInput
                        showTrigger={false}
                        size="sm"
                        placeholder={t("settings:builtIn_search")}
                        aria-label={t("settings:builtIn_search")}
                      />
                    </div>
                    <ComboboxEmpty>{t("common:noResults")}</ComboboxEmpty>
                    <ComboboxList>
                      {(group: (typeof groups)[number]) => (
                        <ComboboxGroup key={group.label} items={group.items}>
                          <ComboboxGroupLabel>{group.label}</ComboboxGroupLabel>
                          <ComboboxCollection>
                            {(id: Vendor) => (
                              <ComboboxItem key={id} value={id}>
                                {VENDORS[id]}
                              </ComboboxItem>
                            )}
                          </ComboboxCollection>
                        </ComboboxGroup>
                      )}
                    </ComboboxList>
                  </ComboboxPopup>
                </Combobox>
              ) : null}
              {!disabled ? (
                <form
                  id={formId}
                  className="mt-3 space-y-3"
                  autoComplete="off"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save("save");
                  }}
                >
                  {vendor === "custom" ? (
                    <label className="block space-y-1">
                      <span className={dialogFieldLabelClassName}>
                        {t("settings:builtIn_baseUrl")}
                      </span>
                      <Input
                        ref={destination}
                        nativeInput
                        type="url"
                        autoFocus
                        required
                        placeholder="https://example.com/v1"
                        autoComplete="off"
                        spellCheck={false}
                        autoCapitalize="none"
                        disabled={busy}
                        onChange={() => {
                          if (field.current) field.current.value = "";
                          setError(null);
                        }}
                      />
                    </label>
                  ) : null}
                  <label className="block space-y-1">
                    <span className={dialogFieldLabelClassName}>
                      {vendor === "custom"
                        ? t("settings:builtIn_customKey")
                        : t("settings:builtIn_key", { provider })}
                    </span>
                    <Input
                      key={vendor}
                      ref={field}
                      type="password"
                      nativeInput
                      autoFocus={vendor !== "custom"}
                      required
                      autoComplete="off"
                      spellCheck={false}
                      autoCapitalize="none"
                      disabled={busy}
                      aria-invalid={error !== null}
                    />
                  </label>
                  {!props.instanceId ? (
                    <label className="flex items-center gap-2 text-ui">
                      <Checkbox
                        checked={useForChats}
                        onCheckedChange={setUseForChats}
                        disabled={busy}
                      />
                      {t("settings:builtIn_newChats")}
                    </label>
                  ) : null}
                </form>
              ) : null}
              {error ? (
                <p role="alert" className="mt-3 text-ui-sm text-destructive">
                  {error}
                </p>
              ) : null}
            </DialogPanel>
            <DialogFooter>
              {existingId && settings.providerInstances[existingId] ? (
                <Button
                  variant="ghost"
                  className="sm:mr-auto"
                  type="button"
                  disabled={busy || !serverSettings}
                  onClick={() => void save(configured ? "removeKey" : "removeAccount")}
                >
                  {t(configured ? "settings:builtIn_remove" : "settings:builtIn_removeAccount")}
                </Button>
              ) : null}
              <Button type="button" variant="outline" disabled={busy} onClick={props.onClosed}>
                {t("common:form_cancel")}
              </Button>
              {!disabled ? (
                <Button type="submit" form={formId} disabled={busy || !serverSettings}>
                  {t(
                    busy
                      ? "common:saving"
                      : configured
                        ? "settings:builtIn_replace"
                        : "settings:builtIn_connect",
                  )}
                </Button>
              ) : null}
            </DialogFooter>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
