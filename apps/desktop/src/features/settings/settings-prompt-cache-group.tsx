import type { PromptCacheSettings } from "@pi-gui/session-driver";
import { useTranslation } from "../../i18n";
import { SettingsSelect, SettingsSwitch } from "./settings-controls";
import { SettingsGroup, SettingsRow } from "./settings-utils";

const KEEP_ALIVE_CHOICES = [0, 30, 60, 120, 240] as const;
const THRESHOLD_CHOICES = [100_000, 150_000, 200_000, 300_000, 400_000] as const;

/**
 * Settings → Models → Prompt caching. The lifetime is sent with every request; keep-alive and
 * idle compaction run in the driver (prompt-cache-keeper.ts). Changes apply to the next request.
 */
export function SettingsPromptCacheGroup({
  settings,
  onChange,
}: {
  readonly settings: PromptCacheSettings;
  readonly onChange: (settings: Partial<PromptCacheSettings>) => void;
}) {
  const { t } = useTranslation();
  const formatTokens = (tokens: number) => t("settings.promptCache.tokens", { k: tokens / 1000 });
  return (
    <SettingsGroup
      title={t("settings.promptCache.title")}
      description={t("settings.promptCache.description")}
    >
      <SettingsRow
        title={t("settings.promptCache.lifetime.title")}
        description={t("settings.promptCache.lifetime.description")}
      >
        <SettingsSelect
          label={t("settings.promptCache.lifetime.title")}
          options={[
            { value: "auto", label: t("settings.promptCache.lifetime.auto") },
            { value: "short", label: t("settings.promptCache.lifetime.short") },
            { value: "long", label: t("settings.promptCache.lifetime.long") },
          ]}
          value={settings.retention}
          onChange={(retention) => onChange({ retention })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.promptCache.keepAlive.title")}
        description={t("settings.promptCache.keepAlive.description")}
      >
        <SettingsSelect
          label={t("settings.promptCache.keepAlive.title")}
          options={[...new Set([...KEEP_ALIVE_CHOICES, settings.keepAliveMinutes])]
            .sort((a, b) => a - b)
            .map((minutes) => ({
              value: String(minutes),
              label:
                minutes === 0
                  ? t("settings.promptCache.keepAlive.off")
                  : minutes % 60 === 0
                    ? t("settings.promptCache.keepAlive.hours", { hours: minutes / 60 })
                    : t("settings.promptCache.keepAlive.minutes", { minutes }),
            }))}
          value={String(settings.keepAliveMinutes)}
          onChange={(value) => onChange({ keepAliveMinutes: Number(value) })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.promptCache.idleCompaction.title")}
        description={t("settings.promptCache.idleCompaction.description")}
      >
        <SettingsSwitch
          label={t("settings.promptCache.idleCompaction.title")}
          checked={settings.idleCompaction}
          onChange={(idleCompaction) => onChange({ idleCompaction })}
        />
      </SettingsRow>
      <SettingsRow
        title={t("settings.promptCache.threshold.title")}
        description={t("settings.promptCache.threshold.description")}
      >
        <SettingsSelect
          label={t("settings.promptCache.threshold.title")}
          options={[...new Set([...THRESHOLD_CHOICES, settings.idleCompactionTokens])]
            .sort((a, b) => a - b)
            .map((tokens) => ({ value: String(tokens), label: formatTokens(tokens) }))}
          value={String(settings.idleCompactionTokens)}
          onChange={(value) => onChange({ idleCompactionTokens: Number(value) })}
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
