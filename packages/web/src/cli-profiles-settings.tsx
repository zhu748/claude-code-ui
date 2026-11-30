import { useEffect, useRef, useState, type ReactNode } from "react";
import { PlusIcon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { LOCAL_SIDE, type CliChange, type CliModel, type CliProfile, type CliProfilesResult, type CliRuntime, type Engine, type SideInfo } from "@claude-ui/protocol";
import { Button } from "@/components/ui/button";
import type { Request } from "./client.ts";
import { useT } from "./i18n.ts";
import { ConfirmDialog } from "./session-actions.tsx";

type Ask = <T>(message: Request) => Promise<T>;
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

export function CliProfilesSettings({ request, sides, initialSide }: { request: Ask; sides?: SideInfo[]; initialSide?: string }) {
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
      <HostProfiles key={side} request={request} side={side} />
    </section>
  );
}

function HostProfiles({ request, side }: { request: Ask; side: string }) {
  const t = useT();
  const ask = useRef(request);
  ask.current = request;
  const [engine, setEngine] = useState<Engine>("claude");
  const [result, setResult] = useState<CliProfilesResult>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [editor, setEditor] = useState<FormProfile>();
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    let active = true;
    setError(undefined);
    void ask.current<CliProfilesResult>({ type: "cli.get", side }).then(
      (value) => { if (active) setResult(value); },
      (err: Error) => { if (active) setError(err.message); },
    );
    return () => { active = false; };
  }, [side, revision]);

  const write = async (change: CliChange) => {
    if (busy) return false;
    setBusy(true);
    setError(undefined);
    setStatus(undefined);
    try {
      const reply = await ask.current<CliProfilesResult>({ type: "cli.configure", side, engine, change });
      setResult(reply);
      setStatus(t(reply.appliesWhenIdle ? "settings.cli.pending" : "settings.cli.saved"));
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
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
          <Button key={target} type="button" variant={target === engine ? "secondary" : "ghost"} className={control} aria-pressed={target === engine} disabled={busy} onClick={() => {
            setEngine(target);
            begin(undefined);
          }}>{target === "claude" ? "Claude Code" : "OpenCode"}</Button>
        ))}
        <Button type="button" variant="ghost" size="icon" title={t("settings.cli.refresh")} aria-label={t("settings.cli.refresh")} className={`${control} ml-auto max-md:w-11`} disabled={busy} onClick={() => setRevision((value) => value + 1)}><RotateCcwIcon /></Button>
      </div>
      {error && <p role="alert" className="break-words text-destructive text-sm">{error}</p>}
      {status && <p role="status" className="text-muted-foreground text-sm">{status}</p>}
      {!current && !error && <p role="status" className="text-muted-foreground text-sm">{t("settings.cli.loading")}</p>}
      {current && (
        <>
          <div className="space-y-2">
            <h4 className="font-medium text-sm">{t("settings.cli.providers")}</h4>
            <div className="divide-y rounded-lg border">
              <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="min-w-0 text-sm">{t("settings.cli.system")}</div>
                {current.active
                  ? <Button type="button" variant="outline" size="sm" className={control} disabled={busy} onClick={() => void write({ action: "select", id: null })}>{t("settings.cli.activate")}</Button>
                  : <span className="text-muted-foreground text-xs">{t("settings.cli.active")}</span>}
              </div>
              {current.profiles.map((p) => (
                <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1 basis-36">
                    <p className="break-words font-medium text-sm [overflow-wrap:anywhere]">{p.name}</p>
                    <p className="break-all text-muted-foreground text-xs">{p.defaultModel}</p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" variant="ghost" className={control} disabled={busy} onClick={() => begin(p)} aria-label={t("settings.cli.editNamed", { name: p.name })}>{t("settings.cli.edit")}</Button>
                    {current.active === p.id
                      ? <span className="text-muted-foreground text-xs">{t("settings.cli.active")}</span>
                      : <Button type="button" size="sm" variant="outline" className={control} disabled={busy} onClick={() => void write({ action: "select", id: p.id })} aria-label={t("settings.cli.activateNamed", { name: p.name })}>{t("settings.cli.activate")}</Button>}
                  </div>
                </div>
              ))}
            </div>
            {!editor && <Button type="button" variant="outline" className={control} disabled={busy} onClick={() => begin(newProfile(engine))}><PlusIcon />{t("settings.cli.new")}</Button>}
          </div>
          {editor && (
            <form className="space-y-3 rounded-lg border p-3" data-testid="cli-profile-editor" onSubmit={(e) => {
              e.preventDefault();
              const defaultModel = editor.defaultModel || editor.models[0]?.id || "";
              const { id, name, endpoint, format, auth, models, aliases } = editor;
              const credential = key.trim() || (clearKey ? null : undefined);
              void write({ action: "save", profile: { id, name, endpoint, format, auth, models, aliases, defaultModel }, ...(credential !== undefined && { key: credential }) }).then((ok) => {
                if (ok) {
                  setEditor(undefined);
                  setKey("");
                  setClearKey(false);
                }
              });
            }}>
              <h4 className="font-medium text-sm">{t(editor.id ? "settings.cli.edit" : "settings.cli.new")}</h4>
              <fieldset disabled={busy} className="min-w-0 space-y-3">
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
                <ProfileModels profile={editor} engine={engine} onChange={edit} />
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" className={control}>{t("settings.cli.saveProfile")}</Button>
                  <Button type="button" variant="ghost" className={control} onClick={() => begin(undefined)}>{t("sidebar.cancel")}</Button>
                  {saved && <Button type="button" variant="ghost" className={`${control} ml-auto text-destructive`} onClick={() => setConfirm(true)}><Trash2Icon />{t("settings.cli.delete")}</Button>}
                </div>
              </fieldset>
            </form>
          )}
          <RuntimeForm key={engine} engine={engine} runtime={current.runtime} allowBypass={result!.allowBypass} busy={busy} onSave={(runtime) => void write({ action: "runtime", runtime })} />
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

function ProfileModels({ profile, engine, onChange }: { profile: FormProfile; engine: Engine; onChange: (patch: Partial<FormProfile>) => void }) {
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
      {profile.models.map((model, index) => (
        <div key={index} className="grid min-w-0 grid-cols-1 items-end gap-2 rounded-md border p-2 min-[600px]:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
          <Field label={t("settings.cli.modelId")}><input className={input} required value={model.id} spellCheck={false} onChange={(e) => change(index, { id: e.target.value })} /></Field>
          <Field label={t("settings.cli.modelName")}><input className={input} value={model.name ?? ""} onChange={(e) => change(index, { name: e.target.value })} /></Field>
          {engine === "opencode" && <>
            <Field label={t("settings.cli.context")}><input className={input} type="number" min={1} value={model.context ?? ""} onChange={(e) => change(index, { context: numberOf(e.target.value) })} /></Field>
            <Field label={t("settings.cli.output")}><input className={input} type="number" min={1} value={model.output ?? ""} onChange={(e) => change(index, { output: numberOf(e.target.value) })} /></Field>
          </>}
          {profile.models.length > 1 && <Button type="button" variant="ghost" size="icon" className={`${control} max-md:w-11`} aria-label={t("settings.cli.removeModel", { number: index + 1 })} onClick={() => change(index)}><Trash2Icon /></Button>}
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

function RuntimeForm({ engine, runtime, allowBypass, busy, onSave }: { engine: Engine; runtime: CliRuntime; allowBypass: boolean; busy: boolean; onSave: (value: CliRuntime) => void }) {
  const t = useT();
  const [edited, setEdited] = useState<CliRuntime>();
  const fields = edited ?? runtime;
  const edit = (patch: Partial<CliRuntime>) => setEdited({ ...fields, ...patch });
  const numeric = (key: "compactWindow" | "compactPercent" | "compactReserve" | "maxOutput" | "timeoutMs", min: number, max?: number) => (
    <Field label={t(`settings.cli.${key}`)}>
      <input className={input} type="number" min={min} max={max} step={1} placeholder={t("settings.cli.inherit")} value={fields[key] ?? ""} onChange={(e) => edit({ [key]: numberOf(e.target.value) })} />
    </Field>
  );
  return (
    <form className="space-y-3 rounded-lg border p-3" data-testid="cli-runtime-editor" onSubmit={(e) => {
      e.preventDefault();
      onSave(fields);
    }}>
      <h4 className="font-medium text-sm">{t("settings.cli.runtime")}</h4>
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
          {numeric("compactWindow", 100_000, 10_000_000)}
          {numeric("compactPercent", 1, 100)}
          {numeric("maxOutput", 1, 10_000_000)}
          {numeric("timeoutMs", 1, 2_147_483_647)}
        </> : numeric("compactReserve", 0, 10_000_000)}
      </fieldset>
      <Button type="submit" className={control} disabled={busy}>{t("settings.cli.saveRuntime")}</Button>
    </form>
  );
}
