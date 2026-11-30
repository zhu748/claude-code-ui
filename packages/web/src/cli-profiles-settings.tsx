import { useEffect, useRef, useState, type ReactNode } from "react";
import { PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { LOCAL_SIDE, type CliChange, type CliModel, type CliProfile, type CliProfilesResult, type CliRuntime, type Engine, type SideInfo } from "@claude-ui/protocol";
import { Button } from "@/components/ui/button";
import type { Request, RequestOptions } from "./client.ts";
import { useT, type Key } from "./i18n.ts";
import { tokenWindowLabel } from "./model-catalogue.ts";
import { ConfirmDialog } from "./session-actions.tsx";

type Ask = <T>(message: Request, options?: RequestOptions) => Promise<T>;
type FormProfile = Omit<CliProfile, "id"> & { id?: string };
const input = "w-full min-w-0 rounded-md border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:min-h-11 max-md:text-base";
const control = "cursor-pointer max-md:min-h-11";
const numberOf = (value: string) => value === "" ? undefined : Number(value);
const newProfile = (engine: Engine): FormProfile => ({
  name: "", endpoint: "", format: engine === "claude" ? "anthropic" : "openai", auth: engine === "claude" ? "apiKey" : "bearer",
  models: [{ id: "" }], defaultModel: "",
});

function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-sm">
      <span>{label}</span>
      {children}
      {hint && <span className="text-muted-foreground text-xs">{hint}</span>}
    </label>
  );
}

const contextSizes = [128_000, 200_000, 256_000, 512_000, 1_000_000];
const outputSizes = [8_192, 16_384, 32_768, 65_536];

function NumberField({ label, hint, value, min, max, presets, percent, required, onChange }: {
  label: string; hint?: string; value?: number; min: number; max?: number; presets?: number[]; percent?: boolean; required?: boolean; onChange: (value?: number) => void;
}) {
  const t = useT();
  return (
    <div className="min-w-0 space-y-1">
      <Field label={label} hint={hint}>
        <input className={input} aria-label={label} type="number" min={min} max={max} step={1} required={required} placeholder={t(presets ? "settings.cli.customNumber" : "settings.cli.inherit")} value={value ?? ""} onChange={(e) => onChange(numberOf(e.target.value))} />
      </Field>
      {presets && <div role="group" aria-label={label} className="flex flex-wrap gap-1">
        {presets.map((n) => (
          <Button key={n} type="button" size="xs" variant={n === value ? "secondary" : "outline"} className={control} aria-pressed={n === value} onClick={() => onChange(n === value ? undefined : n)}>
            {percent ? `${n}%` : tokenWindowLabel(n)}
          </Button>
        ))}
      </div>}
    </div>
  );
}

function RuntimeToggle({ label, hint, checked, onChange }: { label: string; hint?: string; checked?: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-md border px-3 py-2 text-sm">
      <input className="size-4 shrink-0 accent-primary" type="checkbox" checked={!!checked} onChange={(e) => onChange(e.target.checked)} />
      <span className="min-w-0">{label}{hint && <span className="block text-muted-foreground text-xs">{hint}</span>}</span>
    </label>
  );
}

export function CliProfilesSettings({ request, sides, initialSide, initialEngine = "claude" }: { request: Ask; sides?: SideInfo[]; initialSide?: string; initialEngine?: Engine }) {
  const t = useT();
  const [side, setSide] = useState(initialSide ?? LOCAL_SIDE);
  const targets = (sides ?? []).filter((s) => s.id !== LOCAL_SIDE);
  return (
    <section className="space-y-4 py-3" data-testid="cli-profiles-settings">
      <header>
        <h3 className="font-medium text-sm">{t("settings.cli.title")}</h3>
        <p className="mt-1 text-muted-foreground text-sm">{t("settings.cli.description")}</p>
      </header>
      {(targets.length > 0 || side !== LOCAL_SIDE) && <Field label={t("settings.cli.daemon")}>
        <select className={input} value={side} onChange={(e) => setSide(e.target.value)}>
          <option value={LOCAL_SIDE}>{t("settings.cli.local")}</option>
          {side !== LOCAL_SIDE && !targets.some((target) => target.id === side) && <option value={side} disabled>{side}</option>}
          {targets.map((s) => <option key={s.id} value={s.id} disabled={s.state !== "ready"}>{s.label}</option>)}
        </select>
      </Field>}
      <HostProfiles key={side} request={request} side={side} initialEngine={initialEngine} />
    </section>
  );
}

function HostProfiles({ request, side, initialEngine }: { request: Ask; side: string; initialEngine: Engine }) {
  const t = useT();
  const ask = useRef(request);
  ask.current = request;
  const [engine, setEngine] = useState(initialEngine);
  const [result, setResult] = useState<CliProfilesResult>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(true);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<FormProfile>();
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const mutation = useRef<AbortController>(undefined);
  const errorBox = useRef<HTMLParagraphElement>(null);
  const locked = busy || refreshing;

  useEffect(() => {
    const controller = new AbortController();
    setRefreshing(true);
    setError(undefined);
    void ask.current<CliProfilesResult>({ type: "cli.get", side }, { signal: controller.signal, timeoutMs: 12_000 }).then(
      (value) => { if (!controller.signal.aborted) setResult(value); },
      (err: Error) => {
        if (!controller.signal.aborted) setError(err.message === "disconnected" || err.message === "timed out" ? t("settings.cli.connectionLost") : err.message);
      },
    ).finally(() => { if (!controller.signal.aborted) setRefreshing(false); });
    return () => controller.abort();
  }, [side, revision]);
  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => { if (error) errorBox.current?.scrollIntoView?.({ block: "nearest" }); }, [error]);

  const write = async (change: CliChange) => {
    if (locked || mutation.current) return false;
    const controller = new AbortController();
    mutation.current = controller;
    setBusy(true);
    setError(undefined);
    setStatus(undefined);
    try {
      const reply = await ask.current<CliProfilesResult>({ type: "cli.configure", side, engine, change }, { signal: controller.signal, timeoutMs: 20_000 });
      if (controller.signal.aborted) return false;
      setResult(reply);
      setStatus(t(reply.appliesWhenIdle ? "settings.cli.pending" : "settings.cli.saved"));
      return true;
    } catch (err) {
      if (!controller.signal.aborted) {
        const message = (err as Error).message;
        setError(message === "disconnected" || message === "timed out" ? t("settings.cli.connectionLost") : message);
      }
      return false;
    } finally {
      mutation.current = undefined;
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const begin = (profile?: FormProfile) => {
    setEditor(profile);
    setKey("");
    setClearKey(false);
    setError(undefined);
    setStatus(undefined);
  };
  const current = result?.engines[engine];
  const saved = current?.profiles.find((p) => p.id === editor?.id);
  const edit = (patch: Partial<FormProfile>) => setEditor((profile) => profile && { ...profile, ...patch });

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {(["claude", "opencode"] as const).map((target) => (
          <Button key={target} type="button" variant={target === engine ? "secondary" : "ghost"} className={control} aria-pressed={target === engine} disabled={locked} onClick={() => {
            setEngine(target);
            begin(undefined);
          }}>{target === "claude" ? "Claude Code" : "OpenCode"}</Button>
        ))}
        <Button type="button" variant="ghost" size="icon" title={t("settings.cli.refresh")} aria-label={t("settings.cli.refresh")} className={`${control} ml-auto max-md:w-11`} disabled={locked} onClick={() => setRevision((value) => value + 1)}><RotateCcwIcon /></Button>
      </div>
      {error && <p ref={errorBox} role="alert" className="break-words text-destructive text-sm">{error}</p>}
      {status && <p role="status" className="text-muted-foreground text-sm">{status}</p>}
      {refreshing && <p role="status" className="text-muted-foreground text-sm">{t("settings.cli.loading")}</p>}
      {current && (
        <>
          <div className="space-y-2">
            <h4 className="font-medium text-sm">{t("settings.cli.providers")}</h4>
            <div className="divide-y rounded-lg border">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0 text-sm">{t("settings.cli.system")}</div>
                {current.active
                  ? <Button type="button" variant="outline" size="sm" className={control} disabled={locked} onClick={() => void write({ action: "select", id: null })}>{t("settings.cli.activate")}</Button>
                  : <span className="text-muted-foreground text-xs">{t("settings.cli.active")}</span>}
              </div>
              {current.profiles.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1 basis-36">
                    <p className="break-words font-medium text-sm [overflow-wrap:anywhere]">{p.name}</p>
                    <p className="break-all text-muted-foreground text-xs">{p.endpoint}</p>
                    <p className="break-all text-muted-foreground text-xs">{p.models.find((model) => model.id === p.defaultModel)?.name ?? p.defaultModel}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" variant="ghost" className={control} disabled={locked} onClick={() => begin(p)} aria-label={t("settings.cli.editNamed", { name: p.name })}>{t("settings.cli.edit")}</Button>
                    {current.active === p.id
                      ? <span className="text-muted-foreground text-xs">{t("settings.cli.active")}</span>
                      : <Button type="button" size="sm" variant="outline" className={control} disabled={locked} onClick={() => void write({ action: "select", id: p.id })} aria-label={t("settings.cli.activateNamed", { name: p.name })}>{t("settings.cli.activate")}</Button>}
                  </div>
                </div>
              ))}
            </div>
            {!editor && <Button type="button" variant="outline" className={control} disabled={locked} onClick={() => begin(newProfile(engine))}><PlusIcon />{t("settings.cli.new")}</Button>}
          </div>
          {editor && (
            <form className="space-y-3 rounded-lg border p-3" data-testid="cli-profile-editor" onSubmit={(e) => {
              e.preventDefault();
              const defaultModel = editor.defaultModel || editor.models[0]?.id || "";
              const { id, name, endpoint, format, auth, models, aliases, disableGatewayBetas } = editor;
              const credential = key.trim() || (clearKey ? null : undefined);
              void write({ action: "save", profile: { id, name, endpoint, format, auth, models, aliases, defaultModel, disableGatewayBetas }, ...(credential !== undefined && { key: credential }) }).then((ok) => {
                if (ok) {
                  setEditor(undefined);
                  setKey("");
                  setClearKey(false);
                }
              });
            }}>
              <h4 className="font-medium text-sm">{t(editor.id ? "settings.cli.edit" : "settings.cli.new")}</h4>
              <fieldset disabled={locked} className="min-w-0 space-y-3">
                <Field label={t("settings.cli.name")}><input className={input} value={editor.name} maxLength={80} required onChange={(e) => edit({ name: e.target.value })} /></Field>
                <Field label={t("settings.cli.endpoint")} hint={t(engine === "claude" ? "settings.cli.claudeEndpoint" : "settings.cli.openCodeEndpoint")}>
                  <input className={input} type="url" inputMode="url" placeholder={t(engine === "claude" ? "settings.cli.claudeEndpointPlaceholder" : "settings.cli.openCodeEndpointPlaceholder")} value={editor.endpoint} required onChange={(e) => edit({ endpoint: e.target.value })} />
                </Field>
                {engine === "claude" ? (
                  <Field label={t("settings.cli.auth")}><select className={input} value={editor.auth} onChange={(e) => edit({ auth: e.target.value as FormProfile["auth"] })}>
                    <option value="apiKey">{t("settings.cli.authApiKey")}</option>
                    <option value="bearer">{t("settings.cli.authBearer")}</option>
                  </select></Field>
                ) : (
                  <Field label={t("settings.cli.format")}><select className={input} value={editor.format} onChange={(e) => edit({ format: e.target.value as FormProfile["format"] })}>
                    <option value="openai">{t("settings.cli.formatOpenai")}</option>
                    <option value="anthropic">{t("settings.cli.formatAnthropic")}</option>
                  </select></Field>
                )}
                <Field label={t("settings.cli.key")} hint={saved?.hasKey ? t("settings.cli.keySaved") : undefined}>
                  <input className={input} type="password" autoComplete="new-password" spellCheck={false} required={engine === "claude" && !saved?.hasKey} value={key} onChange={(e) => { setKey(e.target.value); setClearKey(false); }} />
                </Field>
                {engine === "opencode" && saved?.hasKey && (
                  <label className="flex min-h-9 items-center gap-2 text-sm">
                    <input type="checkbox" checked={clearKey} onChange={(e) => { setClearKey(e.target.checked); if (e.target.checked) setKey(""); }} />
                    {t("settings.cli.clearKey")}
                  </label>
                )}
                {engine === "claude" && result?.advancedOptions && (
                  <RuntimeToggle label={t("settings.cli.disableGatewayBetas")} hint={t("settings.cli.disableGatewayBetasHint")} checked={editor.disableGatewayBetas} onChange={(disableGatewayBetas) => edit({ disableGatewayBetas })} />
                )}
                <ProfileModels profile={editor} engine={engine} presets={!!result?.presetOptions} onChange={edit} />
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" className={control}>{t("settings.cli.saveProfile")}</Button>
                  <Button type="button" variant="ghost" className={control} onClick={() => begin(undefined)}>{t("sidebar.cancel")}</Button>
                  {saved && <Button type="button" variant="ghost" className={`${control} ml-auto text-destructive`} onClick={() => setConfirm(true)}><Trash2Icon />{t("settings.cli.delete")}</Button>}
                </div>
              </fieldset>
            </form>
          )}
          <RuntimeForm key={engine} engine={engine} runtime={current.runtime} allowBypass={result!.allowBypass} presets={!!result?.presetOptions} advanced={!!result?.advancedOptions} busy={locked} onSave={(runtime) => write({ action: "runtime", runtime })} />
          {saved && (
            <ConfirmDialog open={confirm} testId="delete-cli-profile" title={t("settings.cli.delete")} description={t("settings.cli.deleteDescription", { name: saved.name })} confirm={t("settings.cli.delete")} destructive onCancel={() => setConfirm(false)} onConfirm={() => {
              setConfirm(false);
              void write({ action: "remove", id: saved.id }).then((ok) => { if (ok) setEditor(undefined); });
            }} />
          )}
        </>
      )}
    </>
  );
}

function ProfileModels({ profile, engine, presets, onChange }: { profile: FormProfile; engine: Engine; presets: boolean; onChange: (patch: Partial<FormProfile>) => void }) {
  const t = useT();
  const choices = profile.models.filter((m) => m.id);
  const change = (index: number, patch?: Partial<CliModel>) => {
    const old = profile.models[index]!.id;
    const models = patch ? profile.models.map((m, at) => at === index ? { ...m, ...patch } : m) : profile.models.filter((_, at) => at !== index);
    const next = patch ? models[index]?.id : "";
    const aliases = { ...profile.aliases };
    for (const alias of ["sonnet", "opus", "haiku"] as const) if (aliases[alias] === old) aliases[alias] = next;
    onChange({ models, aliases, ...(profile.defaultModel === old && { defaultModel: next ?? "" }) });
  };
  return (
    <div className="space-y-2">
      <h5 className="font-medium text-sm">{t("settings.cli.models")}</h5>
      {(engine === "opencode" || presets) && <p className="text-xs text-muted-foreground">{t("settings.cli.customNumberHint")}</p>}
      {profile.models.map((model, index) => (
        <div key={index} className="grid min-w-0 grid-cols-1 items-start gap-2 rounded-md border p-2 min-[600px]:grid-cols-2">
          <Field label={t("settings.cli.modelId")}><input className={input} required value={model.id} spellCheck={false} onChange={(e) => change(index, { id: e.target.value })} /></Field>
          <Field label={t("settings.cli.modelName")}><input className={input} value={model.name ?? ""} onChange={(e) => change(index, { name: e.target.value })} /></Field>
          {(engine === "opencode" || presets) && <NumberField label={t("settings.cli.context")} hint={engine === "claude" ? t("settings.cli.modelContextHint") : undefined} value={model.context} min={1} max={10_000_000} presets={contextSizes} required={engine === "opencode" && model.output !== undefined} onChange={(context) => change(index, { context })} />}
          {engine === "opencode" && <NumberField label={t("settings.cli.output")} value={model.output} min={1} max={model.context ?? 10_000_000} presets={outputSizes.filter((n) => n <= (model.context ?? Infinity))} required={model.context !== undefined} onChange={(output) => change(index, { output })} />}
          {engine === "claude" && presets && model.id.trim() && (
            <RuntimeToggle label={t("settings.cli.extendedVariant")} hint={t("settings.cli.extendedVariantHint")} checked={/\[1m\]$/i.test(model.id.trim())} onChange={(checked) => {
              const id = model.id.trim().replace(/\[1m\]$/i, "");
              change(index, { id: checked ? `${id}[1m]` : id });
            }} />
          )}
          {profile.models.length > 1 && <Button type="button" variant="ghost" size="icon" className={`${control} justify-self-end max-md:w-11 min-[600px]:col-span-2`} aria-label={t("settings.cli.removeModel", { number: index + 1 })} onClick={() => change(index)}><Trash2Icon /></Button>}
        </div>
      ))}
      <Button type="button" variant="ghost" className={control} disabled={profile.models.length >= 30} onClick={() => onChange({ models: [...profile.models, { id: "" }] })}><PlusIcon />{t("settings.cli.addModel")}</Button>
      <Field label={t("settings.cli.defaultModel")}>
        <select className={input} value={profile.defaultModel || choices[0]?.id || ""} onChange={(e) => onChange({ defaultModel: e.target.value })}>
          {!choices.length && <option value="">—</option>}
          {choices.map((m, index) => <option key={index} value={m.id}>{m.name || m.id}</option>)}
        </select>
      </Field>
      {engine === "claude" && <div className="grid gap-2 sm:grid-cols-3">
        {(["sonnet", "opus", "haiku"] as const).map((alias) => (
          <Field key={alias} label={t("settings.cli.alias", { model: alias })}>
            <select className={input} value={profile.aliases?.[alias] ?? ""} onChange={(e) => onChange({ aliases: { ...profile.aliases, [alias]: e.target.value } })}>
              <option value="">{t("settings.cli.defaultModel")}</option>
              {choices.map((m, index) => <option key={index} value={m.id}>{m.name || m.id}</option>)}
            </select>
          </Field>
        ))}
      </div>}
    </div>
  );
}

function RuntimeForm({ engine, runtime, allowBypass, presets, advanced, busy, onSave }: { engine: Engine; runtime: CliRuntime; allowBypass: boolean; presets: boolean; advanced: boolean; busy: boolean; onSave: (value: CliRuntime) => Promise<boolean> }) {
  const t = useT();
  const [edited, setEdited] = useState<CliRuntime>();
  const fields = edited ?? runtime;
  const edit = (patch: Partial<CliRuntime>) => setEdited({ ...fields, ...patch });
  const numeric = (key: "assumedContext" | "compactWindow" | "compactPercent" | "compactReserve" | "maxOutput" | "timeoutMs" | "apiRetries", min: number, max: number, values?: number[], hint?: Key) => (
    <NumberField label={t(`settings.cli.${key}`)} hint={hint && t(hint)} value={fields[key]} min={min} max={max} presets={values} percent={key === "compactPercent"} onChange={(value) => edit({ [key]: value })} />
  );
  const toggle = (key: "disableAutoUpdate" | "disableExtraTraffic" | "disablePromptCaching" | "disableExtendedContext" | "disableWebSearch" | "disableWebFetch" | "enableWebSearch" | "disableAutoMemory" | "disableTelemetry" | "ignoreClaudePrompt", hint?: Key) => (
    <RuntimeToggle label={t(`settings.cli.${key}`)} hint={hint && t(hint)} checked={fields[key]} onChange={(checked) => edit({ [key]: checked || undefined })} />
  );
  return (
    <form className="space-y-3 rounded-lg border p-3" data-testid="cli-runtime-editor" onSubmit={(e) => {
      e.preventDefault();
      void onSave(fields).then((saved) => { if (saved) setEdited(undefined); });
    }}>
      <h4 className="font-medium text-sm">{t("settings.cli.runtime")}</h4>
      {presets && <p className="text-muted-foreground text-xs">{t("settings.cli.runtimeScope")}</p>}
      <p className="text-xs text-muted-foreground">{t("settings.cli.customNumberHint")}</p>
      <fieldset disabled={busy} className="grid min-w-0 gap-3 sm:grid-cols-2">
        <Field label={t("settings.cli.approval")} hint={!allowBypass ? t("settings.cli.bypassGate") : undefined}>
          <select className={input} value={fields.approval ?? ""} onChange={(e) => edit({ approval: (e.target.value || undefined) as CliRuntime["approval"] })}>
            <option value="">{t("settings.cli.inherit")}</option>
            <option value="dontAsk">{t("settings.cli.denyUnapproved")}</option>
            <option value="bypassPermissions" disabled={!allowBypass}>{t("settings.cli.bypass")}</option>
          </select>
        </Field>
        <Field label={t("settings.cli.autoCompact")}>
          <select className={input} value={fields.autoCompact === undefined ? "" : String(fields.autoCompact)} onChange={(e) => edit({ autoCompact: e.target.value ? e.target.value === "true" : undefined })}>
            <option value="">{t("settings.cli.inherit")}</option>
            <option value="true">{t("settings.cli.on")}</option>
            <option value="false">{t("settings.cli.off")}</option>
          </select>
        </Field>
        {engine === "claude" ? <>
          {numeric("compactWindow", 100_000, 10_000_000, [100_000, 200_000, 512_000, 1_000_000], "settings.cli.compactWindowHint")}
          {numeric("compactPercent", 1, 100, [70, 80, 90], "settings.cli.compactPercentHint")}
          {numeric("maxOutput", 1, 10_000_000, outputSizes)}
          {numeric("timeoutMs", 1, 2_147_483_647)}
          {presets && numeric("assumedContext", 1, 10_000_000, contextSizes, "settings.cli.assumedContextHint")}
          {advanced && numeric("apiRetries", 0, 15, [0, 3, 5, 10], "settings.cli.apiRetriesHint")}
        </> : numeric("compactReserve", 0, 10_000_000, [4_096, 8_192, 16_384, 32_768], "settings.cli.compactReserveHint")}
      </fieldset>
      {presets && <fieldset disabled={busy} className="grid min-w-0 gap-2 sm:grid-cols-2">
        {engine === "claude" ? <>
          {toggle("disableAutoUpdate", "settings.cli.disableAutoUpdateHint")}
          {toggle("disableExtraTraffic", "settings.cli.disableExtraTrafficHint")}
          {toggle("disablePromptCaching")}
          {toggle("disableExtendedContext", "settings.cli.disableExtendedContextHint")}
          {toggle("disableWebSearch", "settings.cli.disableWebSearchHint")}
          {toggle("disableWebFetch")}
          {advanced && toggle("disableAutoMemory")}
          {advanced && toggle("disableTelemetry", "settings.cli.disableTelemetryHint")}
        </> : <>
          {toggle("enableWebSearch", "settings.cli.enableWebSearchHint")}
          {advanced && toggle("ignoreClaudePrompt", "settings.cli.ignoreClaudePromptHint")}
        </>}
      </fieldset>}
      <Button type="submit" className={control} disabled={busy}>{t("settings.cli.saveRuntime")}</Button>
    </form>
  );
}
