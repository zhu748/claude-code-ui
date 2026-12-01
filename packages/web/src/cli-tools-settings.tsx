import { useEffect, useRef, useState } from "react";
import { ENGINES, type CliToolStatus, type Engine } from "@claude-ui/protocol";
import { Button } from "@/components/ui/button";
import type { Request } from "./client.ts";
import { useT } from "./i18n.ts";

type Ask = <T>(msg: Request) => Promise<T>;

function CliToolRow({ engine, request, customPath }: { engine: Engine; request: Ask; customPath?: string }) {
  const t = useT();
  const [status, setStatus] = useState<CliToolStatus>();
  const [pending, setPending] = useState<"check" | "install" | "update">();
  const [error, setError] = useState<string>();
  const ask = useRef(request);
  ask.current = request;
  const operation = useRef(0);

  const run = async (action: "check" | "install" | "update", latest = true) => {
    const id = ++operation.current;
    setPending(action);
    setError(undefined);
    try {
      const next = await ask.current<CliToolStatus>(action === "check" ? { type: "cli.status", engine, latest } : { type: "cli.install", engine });
      if (id === operation.current) setStatus(next);
    } catch (err) {
      if (id === operation.current) setError((err as Error).message);
    } finally {
      if (id === operation.current) setPending(undefined);
    }
  };

  useEffect(() => {
    setStatus(undefined);
    void run("check", false);
    return () => void ++operation.current;
  }, [engine, customPath]);

  const version = status?.version
    ? t("settings.cliTools.current", { version: status.version })
    : status?.source === "missing" ? t("settings.cliTools.missing") : status && t("settings.cliTools.versionUnknown");
  const action = status?.action;
  return (
    <section aria-labelledby={`settings-cli-${engine}`} className="flex flex-col gap-2 border-t py-3" data-testid={`settings-cli-tool-${engine}`}>
      <h3 id={`settings-cli-${engine}`} className="text-sm font-medium">{engine === "claude" ? "Claude Code" : "OpenCode"}</h3>
      <div className="space-y-1 text-xs text-muted-foreground" role="status">
        <p>{version ?? (pending && t("settings.cliTools.checking"))}{status && status.source !== "missing" && ` · ${t(`settings.cliTools.source.${status.source}`)}`}</p>
        {status?.path && <p className="break-all font-mono">{status.path}</p>}
        {status?.latest && <p>{t("settings.cliTools.latest", { version: status.latest })}</p>}
        {status?.source === "custom" && <p>{t("settings.cliTools.customHint")}</p>}
        {status?.source === "path" && action === "update" && <p>{t("settings.cliTools.pathHint")}</p>}
        {status?.appliesWhenIdle && <p>{t("settings.cliTools.appliesWhenIdle")}</p>}
        {status?.busy && !pending && <p>{t("settings.cliTools.busy")}</p>}
      </div>
      {(error || status?.error || status?.latestError) && (
        <div className="space-y-1 text-xs text-destructive" role="alert">
          {error && <p>{error}</p>}
          {status?.error && <p>{status.error}</p>}
          {status?.latestError && <p>{status.latestError}</p>}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {action && (
          <Button size="sm" className="max-md:h-11" disabled={!!pending || !!status?.busy} onClick={() => void run(action)}>
            {pending === "install" ? t("settings.cliTools.installing") : pending === "update" ? t("settings.cliTools.updating") : t(action === "install" ? "settings.cliTools.install" : "settings.cliTools.update")}
          </Button>
        )}
        <Button variant="secondary" size="sm" className="max-md:h-11" disabled={!!pending} onClick={() => void run("check")}>
          {t(pending === "check" ? "settings.cliTools.checking" : "settings.cliTools.check")}
        </Button>
      </div>
    </section>
  );
}

export function CliToolsSection({ request, openCodePath }: { request: Ask; openCodePath?: string }) {
  const t = useT();
  return (
    <div className="flex flex-col">
      <p className="pb-2 text-xs text-muted-foreground">{t("settings.cliTools.hint")}</p>
      {ENGINES.map((engine) => <CliToolRow key={engine} engine={engine} request={request} customPath={engine === "opencode" ? openCodePath : undefined} />)}
    </div>
  );
}
