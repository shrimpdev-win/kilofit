import { useEffect, useRef, useState } from "react";
import { backend, importBrowserFiles, isNative } from "./lib/backend";
import { listenNativeDrop } from "./lib/nativeBackend";
import type { ScanResult } from "./lib/types";
import type { ReportError } from "./useQueue";

async function entryFiles(entry: FileSystemEntry): Promise<File[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    if (!file.webkitRelativePath) Object.defineProperty(file, "webkitRelativePath", { value: entry.fullPath.replace(/^\//, "") });
    return [file];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const files: File[] = [];
  for (;;) {
    const chunk = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
    if (!chunk.length) break;
    for (const child of chunk) files.push(...await entryFiles(child));
  }
  return files;
}

export function useFileDrop(queueId: string | null, blocked: boolean, scanFiles: (start: () => Promise<ScanResult | null>) => Promise<void>, report: ReportError) {
  const [dragging, setDragging] = useState(false);
  // One subscription per queue: a native listener is replaced asynchronously, and a drop in between would be lost.
  const latest = useRef({ blocked, scanFiles, report });
  latest.current = { blocked, scanFiles, report };
  useEffect(() => { if (blocked) setDragging(false); }, [blocked]);
  useEffect(() => {
    if (!queueId) return;
    let alive = true;
    if (isNative) {
      const subscription = listenNativeDrop(event => {
        if (!alive || latest.current.blocked) return;
        setDragging(event.type === "enter" || event.type === "over");
        if (event.type === "drop") void latest.current.scanFiles(() => backend.importPaths(queueId, event.paths, true));
      });
      void subscription.catch(error => latest.current.report(error));
      return () => { alive = false; setDragging(false); void subscription.then(stop => stop()).catch(() => {}); };
    }
    let depth = 0;
    const isFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files");
    const enter = (event: DragEvent) => {
      if (!isFiles(event)) return;
      event.preventDefault();
      depth++;
      if (!latest.current.blocked) setDragging(true);
    };
    const leave = (event: DragEvent) => {
      if (!isFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const over = (event: DragEvent) => {
      if (isFiles(event)) { event.preventDefault(); event.dataTransfer!.dropEffect = latest.current.blocked ? "none" : "copy"; }
    };
    const handle = (event: DragEvent) => {
      if (!isFiles(event) || !event.dataTransfer) return;
      event.preventDefault();
      depth = 0;
      setDragging(false);
      if (latest.current.blocked) return;
      const fallback = Array.from(event.dataTransfer.files);
      const entries = Array.from(event.dataTransfer.items).map(i => i.webkitGetAsEntry?.()).filter(e => !!e);
      const scan = async () => {
        const files = entries.length ? (await Promise.all(entries.map(entryFiles))).flat() : fallback;
        return importBrowserFiles(queueId, files);
      };
      void latest.current.scanFiles(scan);
    };
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragover", over);
    window.addEventListener("drop", handle);
    return () => {
      alive = false;
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", handle);
    };
  }, [queueId]);
  return dragging;
}

