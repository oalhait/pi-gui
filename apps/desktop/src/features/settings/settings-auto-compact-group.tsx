import type { AutoCompactSettings } from "@pi-gui/session-driver";
import type { RuntimeModelRecord, RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { useTranslation } from "../../i18n";
import { SettingsSelect } from "./settings-controls";
import { SettingsGroup, SettingsRow } from "./settings-utils";

const PERCENT_CHOICES = [50, 60, 70, 75, 80, 85, 90, 95] as const;
const DEFAULT_CHOICE = "default";

function modelKey(model: RuntimeModelRecord): string {
  return `${model.providerId}/${model.modelId}`;
}

/** "800k", "1M", "1.5M" */
export function formatContextTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const millions = tokens / 1_000_000;
    return `${Number.isInteger(millions) ? millions : Number(millions.toFixed(2))}M`;
  }
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

/** The reserve pi-gui writes: (1 − pct) × window, so the threshold it expects. */
export function expectedCompactAt(contextWindow: number, percent: number): number {
  return contextWindow - Math.max(0, Math.round((contextWindow * (100 - percent)) / 100));
}

/**
 * Settings → Models → Automatic compaction. pi compacts a thread when its context passes the
 * threshold; pi-gui writes each enabled model's threshold into pi's settings as
 * `compaction.modelOverrides`. Each row shows where pi will actually compact, with project
 * settings applied, so a project's own value is visible.
 */
export function SettingsAutoCompactGroup({
  runtime,
  settings,
  onChange,
}: {
  readonly runtime: RuntimeSnapshot | undefined;
  readonly settings: AutoCompactSettings;
  readonly onChange: (settings: Partial<AutoCompactSettings>) => void;
}) {
  const { t } = useTranslation();
  const percentOptions = (current: number) =>
    [...new Set([...PERCENT_CHOICES, current])]
      .sort((a, b) => a - b)
      .map((percent) => ({ value: String(percent), label: `${percent}%` }));
  const models = (runtime?.models ?? []).filter(
    (model) => model.available && model.scope !== "off" && model.contextWindow,
  );

  const setModelPercent = (key: string, value: string) => {
    const modelPercents = { ...settings.modelPercents };
    if (value === DEFAULT_CHOICE) delete modelPercents[key];
    else modelPercents[key] = Number(value);
    onChange({ modelPercents });
  };

  return (
    <SettingsGroup
      title={t("settings.autoCompact.title")}
      description={t("settings.autoCompact.description")}
    >
      <SettingsRow
        title={t("settings.autoCompact.percent.title")}
        description={t("settings.autoCompact.percent.description")}
      >
        <SettingsSelect
          label={t("settings.autoCompact.percent.title")}
          options={percentOptions(settings.percent)}
          value={String(settings.percent)}
          onChange={(value) => onChange({ percent: Number(value) })}
        />
      </SettingsRow>
      {models.map((model) => {
        const key = modelKey(model);
        const own = settings.modelPercents[key];
        const percent = own ?? settings.percent;
        const contextWindow = model.contextWindow ?? 0;
        const compactAt = model.compactAtTokens;
        const fromProject =
          compactAt !== undefined && compactAt !== expectedCompactAt(contextWindow, percent);
        const description =
          compactAt === undefined
            ? t("settings.autoCompact.model.off", { window: formatContextTokens(contextWindow) })
            : t(
                fromProject
                  ? "settings.autoCompact.model.thresholdOtherSettings"
                  : "settings.autoCompact.model.threshold",
                {
                  model: model.label,
                  threshold: formatContextTokens(compactAt),
                  window: formatContextTokens(contextWindow),
                },
              );
        return (
          <SettingsRow key={key} title={model.label} description={description}>
            <SettingsSelect
              label={t("settings.autoCompact.model.label", { model: model.label })}
              options={[
                {
                  value: DEFAULT_CHOICE,
                  label: t("settings.autoCompact.model.default", { percent: settings.percent }),
                },
                ...percentOptions(own ?? settings.percent),
              ]}
              value={own === undefined ? DEFAULT_CHOICE : String(own)}
              onChange={(value) => setModelPercent(key, value)}
            />
          </SettingsRow>
        );
      })}
    </SettingsGroup>
  );
}
