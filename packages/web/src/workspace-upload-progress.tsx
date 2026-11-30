import { useRef, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "./i18n.ts";
import { fileSize } from "./files.ts";
import { inDir } from "./paths.ts";
import { opErrorText } from "./file-tree-menu.ts";
import type { createWorkspaceUploadQueue, UploadJob } from "./workspace-upload-queue.ts";

type Queue = ReturnType<typeof createWorkspaceUploadQueue>;

const buttonClass = "max-md:min-h-11 pointer-coarse:min-h-11";

function ChooseOriginalFile({ onFile }: { onFile: (file: File) => void }) {
  const tr = useT();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <Button size="xs" variant="outline" className={buttonClass} onClick={() => input.current?.click()}>{tr("files.upload.selectAgain")}</Button>
      <input hidden type="file" ref={input} data-testid="workspace-upload-resume-input" onChange={(e) => {
        const file = e.currentTarget.files?.[0];
        e.currentTarget.value = "";
        if (file) onFile(file);
      }} />
    </>
  );
}

export function WorkspaceUploadProgress({ queue, cwd, side, connected, onReveal }: { queue: Queue; cwd: string; side: string; connected: boolean; onReveal: (path: string) => void }) {
  const tr = useT();
  const jobs = useSyncExternalStore(queue.subscribe, queue.get, queue.get).filter((job) => job.side === side && inDir(job.dir, cwd));
  if (!jobs.length) return null;

  function error(job: UploadJob) {
    switch (job.code) {
      case "upload_mismatch": return tr("files.upload.wrongFile");
      case "disk_full": return tr("files.upload.diskFull");
      case "no_access": return tr("files.upload.noAccess");
      case "unknown_type": return tr("files.upload.updateDaemon");
      default: return job.code || job.message ? opErrorText(job.code ?? "", job.message ?? tr("files.upload.interrupted"), job.output ?? job.name) : undefined;
    }
  }

  return (
    <section aria-label={tr("files.upload.jobs")} className="max-h-[40dvh] shrink-0 overflow-y-auto border-b px-2 text-xs" data-testid="workspace-uploads">
      <ul className="divide-y">
        {jobs.map((job) => {
          const phase = !connected && job.phase === "queued" ? "waiting" : job.phase;
          const problem = error(job);
          const label = job.output ?? job.name;
          return (
            <li key={job.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2" data-testid="workspace-upload-job">
              <div className="min-w-0 flex-1 basis-40">
                <p className="truncate font-medium" title={label}>{label}</p>
                <p className="truncate text-muted-foreground" title={job.dir}>{job.dir}</p>
                <p className="text-muted-foreground">
                  <span role="status">{tr(`files.upload.${phase}`)}</span>
                  {" · "}{fileSize(job.offset)} / {fileSize(job.size)}
                </p>
                {(phase === "uploading" || phase === "checking" || phase === "waiting" || phase === "paused") && (
                  <progress className="mt-1 h-1.5 w-full accent-primary" aria-label={label} value={job.offset} max={Math.max(1, job.size)} />
                )}
                {problem && <p role="alert" className="mt-1 text-destructive [overflow-wrap:anywhere]">{problem}</p>}
              </div>
              <div className="flex flex-wrap gap-1">
                {phase === "done" ? (
                  <>
                    <Button size="xs" variant="ghost" className={buttonClass} onClick={() => onReveal(job.path!)}>{tr("files.upload.show")}</Button>
                    <Button size="xs" variant="ghost" className={buttonClass} onClick={() => queue.cancel(job.id)}>{tr("files.upload.dismiss")}</Button>
                  </>
                ) : phase === "cancelling" ? null : (
                  <>
                    {(phase === "uploading" || phase === "queued" || phase === "checking" || phase === "waiting") && <Button size="xs" variant="ghost" className={buttonClass} onClick={() => queue.pause(job.id)}>{tr("files.upload.pause")}</Button>}
                    {(phase === "paused" || (phase === "error" && job.code !== "exists")) && <Button size="xs" variant="ghost" className={buttonClass} onClick={() => queue.resume(job.id)}>{tr("files.upload.resume")}</Button>}
                    {phase === "needsFile" && <ChooseOriginalFile onFile={(file) => queue.resume(job.id, file)} />}
                    {phase === "error" && job.code === "exists" && (
                      <>
                        <Button size="xs" variant="outline" className={buttonClass} onClick={() => queue.resolve(job.id, false)}>{tr("files.upload.keepBoth")}</Button>
                        <Button size="xs" variant="ghost" className={buttonClass} onClick={() => queue.resolve(job.id, true)}>{tr("files.upload.replace")}</Button>
                      </>
                    )}
                    <Button size="xs" variant="ghost" className={buttonClass} onClick={() => queue.cancel(job.id)}>{tr("files.upload.cancel")}</Button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
