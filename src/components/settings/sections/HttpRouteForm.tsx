import { useState, type FormEvent } from "react";
import { Checkbox, Input, Select, Textarea } from "@/components/ui";
import { useT } from "@/lib/i18n";
import { stripErrorUrls } from "@/lib/utils";
import type { HttpLine } from "@/source-scripts/source-update";

function pairs(text: string): Record<string, string> | undefined {
  if (!text.trim()) return;
  const values = JSON.parse(text);
  if (!values || typeof values !== "object" || Array.isArray(values) ||
      !Object.values(values).every(item => typeof item === "string")) throw new Error();
  return values;
}

export function HttpRouteForm({ formId, line, choices, busy, onBusy, onApply }: {
  formId: string;
  line?: HttpLine;
  choices: string[];
  busy: boolean;
  onBusy: (busy: boolean) => void;
  onApply: (line: HttpLine) => Promise<void>;
}) {
  const t = useT();
  const [name, setName] = useState(line?.name ?? "");
  const [url, setUrl] = useState(line?.request.url ?? "");
  const [method, setMethod] = useState(line?.request.method ?? "GET");
  const [path, setPath] = useState(line?.request.path ?? "");
  const [body, setBody] = useState(JSON.stringify(line?.request.body) ?? "");
  const [mapping, setMapping] = useState(JSON.stringify(line?.request.qualityMap) ?? "");
  const [qualities, setQualities] = useState(line?.qualities ?? ["128", "320"]);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    if (!name.trim() || !url.trim() || !qualities.length) return setError(t("plugin.missing"));
    let request;
    try {
      request = { method, url: url.trim(), path: path.trim(), qualityMap: pairs(mapping),
        ...(method === "POST" ? { body: pairs(body) } : {}) };
    } catch { return setError(t("plugin.badMap")); }
    onBusy(true);
    setError("");
    try {
      await onApply({
        id: line?.id ?? "user:" + crypto.randomUUID(), name: name.trim(), qualities, kind: "http",
        borrow: line?.borrow, download: line?.download, request,
      });
    } catch (reason) { setError(stripErrorUrls(String(reason))); }
    finally { onBusy(false); }
  };

  return (
    <form id={formId} onSubmit={event => void submit(event)} className="space-y-3 text-xs">
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <div className="space-y-3 rounded-xl border border-border/70 p-3">
          <label className="grid gap-1.5 font-medium">{t("plugin.name")}
            <Input autoFocus value={name} maxLength={128} onChange={e => setName(e.target.value)} />
          </label>
          <div className="grid gap-2.5 sm:grid-cols-[7rem_minmax(0,1fr)]">
            <label className="grid min-w-0 gap-1.5 font-medium">{t("plugin.method")}
              <Select value={method} onChange={e => setMethod(e.target.value === "GET" ? "GET" : "POST")}>
                <option value="GET">GET</option><option value="POST">POST</option>
              </Select>
            </label>
            <label className="grid min-w-0 gap-1.5 font-medium">{t("plugin.address")}
              <Input placeholder="https://example.org/play?id={id}&q={quality}"
                value={url} maxLength={4096} onChange={e => setUrl(e.target.value)} />
            </label>
          </div>
          <p className="leading-relaxed text-muted-foreground">{t("plugin.template")}</p>
          {method === "POST" && <label className="grid gap-1.5 font-medium">{t("plugin.body")}
            <Textarea className="font-mono" value={body} placeholder={'{"id":"{id}","rate":"{quality}"}'}
              onChange={e => setBody(e.target.value)} />
          </label>}
          <label className="grid gap-1.5 font-medium">{t("plugin.response")}
            <Input className="font-mono" value={path} placeholder="data.url" onChange={e => setPath(e.target.value)} />
          </label>
        </div>
        <div className="space-y-3 rounded-xl border border-border/70 p-3">
          <fieldset className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
            <legend className="mb-2 font-medium">{t("plugin.quality")}</legend>
            {choices.map(id => <Checkbox key={id} label={id} checked={qualities.includes(id)}
              onChange={e => setQualities(e.target.checked ? [...qualities, id] : qualities.filter(item => item !== id))} />)}
          </fieldset>
          <label className="grid gap-1.5 font-medium">{t("plugin.map")}
            <Input className="font-mono" value={mapping} placeholder={'{"128":"standard","320":"hq"}'}
              onChange={e => setMapping(e.target.value)} />
          </label>
        </div>
      </fieldset>
      <p className="rounded-lg bg-muted/55 px-3 py-2 leading-relaxed text-muted-foreground">{t("plugin.anonymous")}</p>
      {!!error && <p role="alert" className="text-destructive">{error}</p>}
    </form>
  );
}
