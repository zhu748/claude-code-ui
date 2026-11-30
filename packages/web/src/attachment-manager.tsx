import { useEffect, useRef, useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { CopyIcon, DownloadIcon, PaperclipIcon, PlusIcon, RotateCcwIcon, SearchIcon, Trash2Icon, XIcon } from "lucide-react";
import type { AttachmentDownloadResult, AttachmentEntry, AttachmentListResult, AttachmentOwner } from "@claude-ui/protocol";
import { Button } from "@/components/ui/button";
import type { connect } from "./client.ts";
import { fileSize } from "./files.ts";
import { trapTab } from "./focus-trap.ts";
import { dateFormat, useT } from "./i18n.ts";
import { ConfirmDialog } from "./session-actions.tsx";

export type AttachmentManagerActions = {
  opener: HTMLElement;
  add?: (files: File[]) => void;
  use: (path: string) => HTMLElement | null;
};

const identity = (entry: AttachmentEntry) => `${entry.shared ? "shared" : "own"}:${entry.id}:${entry.version}`;
const button = "shrink-0 cursor-pointer pointer-coarse:h-11 max-sm:h-11";
const iconButton = `${button} pointer-coarse:w-11 max-sm:w-11`;

export function AttachmentManagerDialog({ open, owner, actions, connected, request, onCopy, onClose }: {
  open: boolean;
  owner: AttachmentOwner & { side?: string };
  actions: AttachmentManagerActions;
  connected: boolean;
  request?: ReturnType<typeof connect>["request"];
  onCopy: (path: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const search = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const focusAfter = useRef<HTMLElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const [entries, setEntries] = useState<AttachmentEntry[]>();
  const [filter, setFilter] = useState("");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState<string>();
  const [shownPath, setShownPath] = useState<string>();
  const [confirm, setConfirm] = useState<AttachmentEntry>();
  const [pending, setPending] = useState<string>();
  const refresh = () => setRevision((n) => n + 1);

  useEffect(() => {
    if (!open || !connected || !request) return;
    const ctrl = new AbortController();
    setEntries(undefined);
    setError(undefined);
    void request<AttachmentListResult>({ type: "attachments.list", ...owner }, { signal: ctrl.signal, timeoutMs: 20_000 }).then(
      (result) => { if (!ctrl.signal.aborted) setEntries(result.entries); },
      (err: Error) => { if (!ctrl.signal.aborted) setError(err.message); },
    );
    return () => ctrl.abort();
  }, [open, owner, connected, request, revision]);

  const mutate = async (entry: AttachmentEntry, type: "attachments.download" | "attachments.delete") => {
    if (pending || !connected || !request) return;
    const key = identity(entry);
    setPending(key);
    setError(undefined);
    try {
      const result = await request<AttachmentDownloadResult | Record<string, never>>(
        { type, ...owner, id: entry.id, version: entry.version, ...(entry.shared && { shared: true }) },
        { timeoutMs: 20_000 },
      );
      if (type === "attachments.delete") {
        setEntries((current) => current?.filter((e) => identity(e) !== key));
      } else {
        const { url, name } = result;
        if (!url || !/^\/media\/[0-9a-f]{32}\//.test(url)) throw new Error(t("files.attachments.downloadError"));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setPending(undefined);
    }
  };

  const query = filter.trim().toLocaleLowerCase();
  const shown = entries?.filter((entry) => entry.name.toLocaleLowerCase().includes(query));
  const date = dateFormat({ dateStyle: "short", timeStyle: "short" });
  const searchLabel = t("files.attachments.search");
  const closeLabel = t("files.attachments.close");
  const refreshLabel = t("files.attachments.refresh");
  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-overlay" />
        <Dialog.Popup
          aria-modal="true"
          data-testid="attachments-dialog"
          className="fixed inset-0 z-50 m-auto flex h-[min(640px,calc(100dvh-48px))] w-[min(700px,calc(100vw-32px))] flex-col overflow-hidden rounded-2xl border bg-card shadow-floating outline-none max-sm:h-dvh max-sm:w-full max-sm:rounded-none"
          initialFocus={() => window.matchMedia?.("(pointer: coarse)").matches ? refreshButton.current : search.current}
          finalFocus={() => {
            const target = focusAfter.current ?? actions.opener;
            focusAfter.current = null;
            return target.isConnected ? target : true;
          }}
          onKeyDown={trapTab}
        >
          <header className="flex shrink-0 items-start justify-between gap-2 border-b py-3 pr-2 pl-4">
            <div className="min-w-0 self-center">
              <Dialog.Title className="font-medium text-base">{t("files.attachments.title")}</Dialog.Title>
              <Dialog.Description className="text-muted-foreground text-sm">{t("files.attachments.description")}</Dialog.Description>
            </div>
            <Dialog.Close render={<Button type="button" variant="ghost" size="icon" className="pointer-coarse:size-11 max-sm:size-11" />} title={closeLabel} aria-label={closeLabel}><XIcon /></Dialog.Close>
          </header>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-3">
            <label className="flex min-w-32 flex-1 items-center gap-2 rounded-md border px-3 focus-within:ring-1 focus-within:ring-ring">
              <SearchIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
              <input ref={search} aria-label={searchLabel} placeholder={searchLabel} className="h-9 min-w-0 flex-1 bg-transparent text-sm outline-none max-sm:h-11 max-sm:text-base" value={filter} onChange={(e) => setFilter(e.target.value)} />
            </label>
            <Button ref={refreshButton} type="button" variant="ghost" size="icon" className={iconButton} disabled={!connected || !!pending} onClick={refresh} title={refreshLabel} aria-label={refreshLabel}><RotateCcwIcon /></Button>
            {actions.add && (
              <Button type="button" variant="outline" className={button} disabled={!connected || !!pending} onClick={() => picker.current?.click()}>
                <PlusIcon />{t("files.attachments.add")}
              </Button>
            )}
            <input ref={picker} type="file" multiple hidden onChange={(e) => {
              const files = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = "";
              if (files.length && actions.add) {
                actions.add(files);
                onClose();
              }
            }} />
          </div>
          {error && <p role="alert" className="shrink-0 break-words border-b px-4 py-2 text-destructive text-sm">{error}</p>}
          {!connected && <p role="status" className="shrink-0 border-b px-4 py-2 text-muted-foreground text-sm">{t("files.attachments.offline")}</p>}
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {shown?.length ? (
              <ul className="divide-y">
                {shown.map((entry) => (
                  <li key={identity(entry)} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                    <div className="flex min-w-0 flex-1 items-start gap-2 max-sm:basis-full">
                      <PaperclipIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <p className="break-words font-medium text-sm [overflow-wrap:anywhere]" title={entry.name}>{entry.name}</p>
                        <p className="text-muted-foreground text-xs">{fileSize(entry.size)} · {date.format(entry.mtime)}{entry.shared && ` · ${t("files.attachments.shared")}`}</p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <Button type="button" variant="ghost" size="sm" className={button} disabled={!!pending} onClick={() => {
                        focusAfter.current = actions.use(entry.path);
                        onClose();
                      }}>
                        <PaperclipIcon />{t("files.attachments.use")}
                      </Button>
                      <Button
                        type="button" variant="ghost" size="icon" className={iconButton} disabled={!connected || !!pending}
                        aria-label={t("files.attachments.download", { name: entry.name })} title={t("files.attachments.download", { name: entry.name })}
                        onClick={() => void mutate(entry, "attachments.download")}
                      ><DownloadIcon /></Button>
                      <Button
                        type="button" variant="ghost" size="icon" className={iconButton}
                        aria-label={t("files.attachments.copy", { name: entry.name })} title={t("files.attachments.copy", { name: entry.name })}
                        onClick={() => {
                          if (navigator.clipboard) onCopy(entry.path);
                          else setShownPath((current) => current === entry.path ? undefined : entry.path);
                        }}
                      ><CopyIcon /></Button>
                      <Button
                        type="button" variant="ghost" size="icon" className={`${iconButton} text-destructive`} disabled={!connected || !!pending}
                        aria-label={t("files.attachments.delete", { name: entry.name })} title={t("files.attachments.delete", { name: entry.name })}
                        onClick={() => setConfirm(entry)}
                      ><Trash2Icon /></Button>
                    </div>
                    {shownPath === entry.path && <code className="min-w-0 basis-full select-all break-all text-muted-foreground text-xs">{entry.path}</code>}
                  </li>
                ))}
              </ul>
            ) : (
              <p role="status" className="px-4 py-8 text-center text-muted-foreground text-sm">
                {entries ? t(query ? "files.attachments.noMatch" : "files.attachments.empty") : connected && !error && t("files.attachments.loading")}
              </p>
            )}
          </div>
          <ConfirmDialog
            open={open && !!confirm}
            title={t("files.attachments.deleteTitle")}
            description={t(confirm?.shared ? "files.attachments.deleteSharedDescription" : "files.attachments.deleteDescription", { name: confirm?.name ?? "" })}
            confirm={t("files.attachments.deleteTitle")}
            destructive
            confirmDisabled={!connected || !!pending}
            onCancel={() => setConfirm(undefined)}
            onConfirm={() => {
              if (confirm) void mutate(confirm, "attachments.delete");
              setConfirm(undefined);
            }}
            finalFocus={() => search.current}
            testId="delete-attachment"
          />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
