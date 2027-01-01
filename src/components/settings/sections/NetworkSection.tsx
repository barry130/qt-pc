import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Globe2 } from "lucide-react";
import { SettingsGroup } from "../SettingsSurface";
import { useT } from "@/lib/i18n";
import { errMsg } from "@/lib/utils";
import * as ipc from "@/services/ipc";
import { type NetConfigView, type NetTestResult } from "@/types";
import { Segmented, SettingRow } from "../controls";
import { Button } from "@/components/ui/button";

// ---------- 网络设置（第二波：代理与单源超时） ----------

/** 单源超时预设（秒）；不在预设里的存量值走自定义输入 */
const SOURCE_TIMEOUT_PRESETS = [5, 10, 15, 30, 60];

export function NetworkSection(): React.JSX.Element {
  const tr = useT();
  const [cfg, setCfg] = useState<NetConfigView | null>(null);
  const [urlDraft, setUrlDraft] = useState("");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [timeoutCustom, setTimeoutCustom] = useState(false);
  const [timeoutDraft, setTimeoutDraft] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<NetTestResult | null>(null);
  const cfgRef = useRef<NetConfigView | null>(null);
  const saveChain = useRef<Promise<void>>(Promise.resolve());
  const saveVersion = useRef(0);

  useEffect(() => {
    let alive = true;
    void ipc
      .getNetConfig()
      .then((c) => {
        if (!alive) return;
        cfgRef.current = c;
        setCfg(c);
        setUrlDraft(c.proxyUrl);
      })
      .catch((e: unknown) => {
        if (alive) setSaveError(tr("settings.network.loadFailed", { error: errMsg(e) }));
      });
    return () => {
      alive = false;
    };
  }, [tr]);

  const save = useCallback(
    async (patch: Partial<NetConfigView>): Promise<void> => {
      if (!cfgRef.current) return;
      const next = { ...cfgRef.current, ...patch };
      const version = ++saveVersion.current;
      cfgRef.current = next;
      setCfg(next);
      setSaveError(null);
      // 首次选择自定义时先露出地址框，填好后再应用，避免空地址被拒后入口消失。
      if (next.proxyMode === "custom" && !next.proxyUrl.trim()) {
        setSaveError(tr("settings.network.customNeedsUrl"));
        return;
      }
      // 顺序发送，且仅最后一次响应回写表单，避免失焦保存覆盖紧接着的模式/超时选择。
      const pending = saveChain.current.then(async () => {
        try {
          const saved = await ipc.setNetConfig(next.proxyMode, next.proxyUrl, next.sourceTimeoutMs);
          if (version !== saveVersion.current) return;
          cfgRef.current = saved;
          setCfg(saved);
          setSaveError(null);
        } catch (e) {
          if (version !== saveVersion.current) return;
          setSaveError(errMsg(e));
          try {
            const saved = await ipc.getNetConfig();
            if (version !== saveVersion.current) return;
            cfgRef.current = saved;
            setCfg(saved);
          } catch {
            // 回读失败仍保留草稿，错误行可见。
          }
        }
      });
      saveChain.current = pending;
      await pending;
    },
    [tr],
  );

  const applyUrlDraft = useCallback(async (): Promise<void> => {
    if (!cfg) return;
    const trimmed = urlDraft.trim();
    if (trimmed === cfg.proxyUrl) return;
    await save({ proxyUrl: trimmed });
  }, [cfg, save, urlDraft]);

  const applyTimeoutDraft = useCallback(async (): Promise<void> => {
    if (!cfg) return;
    const seconds = Number(timeoutDraft);
    if (!Number.isFinite(seconds)) {
      setSaveError(tr("settings.network.timeoutNotNumber"));
      return;
    }
    // 与 Rust 侧 net_config 的钳制范围一致（2–60 秒），前端先钳省一次来回
    const clamped = Math.min(60, Math.max(2, Math.round(seconds)));
    setTimeoutCustom(false);
    await save({ sourceTimeoutMs: clamped * 1000 });
  }, [cfg, save, timeoutDraft, tr]);

  const runTest = useCallback(async (): Promise<void> => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      // 试连用「表单值」：自定义模式下用输入框草稿，可以先试再存
      const mode = cfg?.proxyMode ?? "system";
      const url = mode === "custom" ? urlDraft.trim() : (cfg?.proxyUrl ?? "");
      setTestResult(await ipc.testNetConfig(mode, url));
    } catch (e) {
      setTestResult({ ok: false, status: null, elapsedMs: 0, error: errMsg(e) });
    } finally {
      setTesting(false);
    }
  }, [cfg, testing, urlDraft]);

  const timeoutSeconds = cfg ? cfg.sourceTimeoutMs / 1000 : null;
  const isPreset =
    timeoutSeconds !== null && SOURCE_TIMEOUT_PRESETS.includes(timeoutSeconds);
  const showTimeoutInput = timeoutCustom || !isPreset;

  return (
    <div className="max-w-4xl space-y-4">
      <SettingsGroup title={tr("settings.group.proxy")} icon={Globe2}>
        <SettingRow
          title={tr("settings.network.proxyMode.title")}
          description={tr("settings.network.proxyMode.description")}
        >
          {cfg ? (
            <Segmented label={tr("settings.network.proxyMode.title")}
              value={cfg.proxyMode}
              options={[
                { value: "system", label: tr("settings.network.proxyMode.system") },
                { value: "none", label: tr("settings.network.proxyMode.none") },
                { value: "custom", label: tr("settings.network.custom") },
              ]}
              onChange={(v) => void save({ proxyMode: v })}
            />
          ) : (
            <span className="text-xs text-muted-foreground">…</span>
          )}
        </SettingRow>
        {cfg?.proxyMode === "custom" && (
          <SettingRow
            title={tr("settings.network.proxyUrl.title")}
            description={tr("settings.network.proxyUrl.description")}
          >
            <input
              type="text" aria-label={tr("settings.network.proxyUrl.title")}
              value={urlDraft}
              placeholder="http://127.0.0.1:7890"
              onChange={(e) => {
                setUrlDraft(e.target.value);
                setSaveError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") void applyUrlDraft();
              }}
              onBlur={() => void applyUrlDraft()}
              spellCheck={false}
              className="w-56 max-w-full rounded-md border border-border bg-transparent px-2 py-1 text-xs outline-none focus:border-primary"
            />
          </SettingRow>
        )}
      </SettingsGroup>
      <SettingsGroup title={tr("settings.group.connection")} icon={Activity}>
        <SettingRow
          title={tr("settings.network.timeout.title")}
          description={tr("settings.network.timeout.description")}
          controlClassName="max-w-full"
        >
          {cfg && timeoutSeconds !== null ? (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Segmented label={tr("settings.network.timeout.title")}
                className="@max-[24rem]/settings:grid @max-[24rem]/settings:grid-cols-3 @max-[24rem]/settings:gap-1"
                value={isPreset && !timeoutCustom ? String(timeoutSeconds) : "custom"}
                options={[
                  ...SOURCE_TIMEOUT_PRESETS.map((s) => ({
                    value: String(s),
                    label: tr("settings.network.timeoutSeconds", { n: s }),
                  })),
                  { value: "custom", label: tr("settings.network.custom") },
                ]}
                onChange={(v) => {
                  if (v === "custom") {
                    setTimeoutCustom(true);
                    setTimeoutDraft(String(timeoutSeconds));
                    return;
                  }
                  setTimeoutCustom(false);
                  void save({ sourceTimeoutMs: Number(v) * 1000 });
                }}
              />
              {showTimeoutInput && (
                <span className="flex items-center gap-1">
                  <input
                    type="number"
                    inputMode="numeric"
                    min={2}
                    max={60}
                    aria-label={tr("settings.network.timeout.title")}
                    value={timeoutDraft}
                    placeholder="10"
                    onChange={(e) => {
                      setTimeoutDraft(e.target.value);
                      setSaveError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void applyTimeoutDraft();
                    }}
                    onBlur={() => void applyTimeoutDraft()}
                    className="w-16 rounded-md border border-border bg-transparent px-2 py-1 text-xs outline-none focus:border-primary"
                  />
                  <span className="text-xs text-muted-foreground">
                    {tr("settings.network.secondsUnit")}
                  </span>
                </span>
              )}
            </div>
          ) : (
            <span className="text-xs text-muted-foreground">…</span>
          )}
        </SettingRow>
        {saveError && <p role="alert" className="py-3 text-xs text-destructive">{saveError}</p>}
        <SettingRow
          title={tr("settings.network.test.title")}
          description={tr("settings.network.test.description")}
        >
          <div className="flex flex-wrap items-center justify-end gap-2">
            {testResult && (
              <p
                role="status"
                className={`text-xs wrap-anywhere ${
                  testResult.ok ? "text-muted-foreground" : "text-destructive"
                }`}
              >
                {testResult.ok
                  ? tr("settings.network.testOk", {
                      status:
                        testResult.status !== null ? `HTTP ${testResult.status} · ` : "",
                      ms: testResult.elapsedMs,
                    })
                  : tr("settings.network.testFailed", {
                      error: testResult.error ?? tr("settings.network.unknownError"),
                    })}
              </p>
            )}
            <Button
              variant="outline"
              loading={testing}
              disabled={testing || !cfg}
              onClick={() => void runTest()}
            >
              {testing ? tr("settings.network.testing") : tr("settings.network.test")}
            </Button>
          </div>
        </SettingRow>
      </SettingsGroup>
    </div>
  );
}
