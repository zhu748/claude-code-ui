import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import { createWorkspaceUploadQueue } from "./workspace-upload-queue.ts";

type Queue = ReturnType<typeof createWorkspaceUploadQueue>;
const UploadContext = createContext<Queue | undefined>(undefined);
export const useWorkspaceUploads = () => useContext(UploadContext);

export function WorkspaceUploads({ scope, client, children }: { scope?: string; client?: Parameters<Queue["connect"]>[0]; children: ReactNode }) {
  const queue = useMemo(() => {
    if (scope === undefined) return;
    let storage: Storage | undefined;
    try { storage = window.localStorage; } catch {}
    return createWorkspaceUploadQueue(scope, storage);
  }, [scope]);
  useEffect(() => {
    queue?.connect(client);
    return () => queue?.connect();
  }, [queue, client]);
  return <UploadContext value={queue}>{children}</UploadContext>;
}
