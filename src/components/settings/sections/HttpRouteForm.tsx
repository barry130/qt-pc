import { useState } from "react";
import { Button, Checkbox, Input, Select, Textarea } from "@/components/ui";
import { useT } from "@/lib/i18n";
import type { HttpLine } from "@/source-scripts/source-update";

function pairs(text: string): Record<string, string> | undefined {
  if (!text.trim()) return;
  const values = JSON.parse(text);
  if (!values || typeof values !== "object" || Array.isArray(values) ||
      !Object.values(values).every(item => typeof item === "string")) throw new Error();
  return values;
}

export function HttpRouteForm({ line, choices, onCancel, onApply }: {
  line?: HttpLine;
  choices: string[];
  onCancel: () => void;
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
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!name.trim() || !url.trim() || !qualities.length) return setError(t("plugin.missing"));
    let request;
    try {
      request = { method, url: url.trim(), path: path.trim(), qualityMap: pairs(mapping),
        ...(method === "POST" ? { body: pairs(body) } : {}) };
    } catch { return setError(t("plugin.badMap")); }
    setBusy(true);
    try {
      await onApply({
        id: line?.id ?? "user:" + crypto.randomUUID(), name: name.trim(), qualities, kind: "http",
        borrow: line?.borrow, download: line?.download, request,
      });
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  };

  return (
    <div className="space-y-3 text-xs">
      <h3 className="font-medium">{t(line ? "plugin.lineEdit" : "plugin.newLine")}</h3>
      <label className="grid gap-1">{t("plugin.name")}
        <Input value={name} maxLength={128} onChange={e => setName(e.target.value)} />
      </label>
      <div className="flex gap-2">
        <Select className="w-24" aria-label={t("plugin.method")} value={method}
          onChange={e => setMethod(e.target.value === "GET" ? "GET" : "POST")}>
          <option value="GET">GET</option><option value="POST">POST</option>
        </Select>
        <Input aria-label={t("plugin.address")} placeholder="https://example.org/play?id={id}&q={quality}"
          value={url} maxLength={4096} onChange={e => setUrl(e.target.value)} />
      </div>
      <p className="text-muted-foreground">{t("plugin.template")}</p>
      {method === "POST" && <label className="grid gap-1">{t("plugin.body")}
        <Textarea value={body} placeholder={'{"id":"{id}","rate":"{quality}"}'} onChange={e => setBody(e.target.value)} />
      </label>}
      <label className="grid gap-1">{t("plugin.response")}
        <Input value={path} placeholder="data.url" onChange={e => setPath(e.target.value)} />
      </label>
      <fieldset className="flex flex-wrap gap-3">
        <legend className="mb-2">{t("plugin.quality")}</legend>
        {choices.map(id => <Checkbox key={id} label={id} checked={qualities.includes(id)}
          onChange={e => setQualities(e.target.checked ? [...qualities, id] : qualities.filter(item => item !== id))} />)}
      </fieldset>
      <label className="grid gap-1">{t("plugin.map")}
        <Input value={mapping} placeholder={'{"128":"standard","320":"hq"}'} onChange={e => setMapping(e.target.value)} />
      </label>
      <p className="text-muted-foreground">{t("plugin.anonymous")}</p>
      {!!error && <p role="alert" className="text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>{t("plugin.cancel")}</Button>
        <Button variant="primary" disabled={busy} onClick={() => void submit()}>{t("plugin.save")}</Button>
      </div>
    </div>
  );
}
