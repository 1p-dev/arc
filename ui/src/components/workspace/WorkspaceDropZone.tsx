import { useState, type DragEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface DroppedFile {
  file: File;
  /** Relative path preserving directory structure, e.g. "docs/readme.md" */
  relativePath: string;
}

interface WorkspaceDropZoneProps {
  enabled?: boolean;
  onFiles: (files: DroppedFile[]) => void;
  className?: string;
  children: ReactNode;
}

/** Read all File objects from a FileSystemEntry tree. */
function readEntryRecursive(
  entry: FileSystemEntry,
  basePath: string,
): Promise<DroppedFile[]> {
  return new Promise((resolve) => {
    if (entry.isFile) {
      (entry as FileSystemFileEntry).file(
        (file) => resolve([{ file, relativePath: basePath + file.name }]),
        () => resolve([]), // skip unreadable files
      );
    } else if (entry.isDirectory) {
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      const all: DroppedFile[] = [];
      const readBatch = () => {
        reader.readEntries(
          async (entries) => {
            if (entries.length === 0) {
              resolve(all);
              return;
            }
            for (const child of entries) {
              const nested = await readEntryRecursive(
                child,
                basePath + entry.name + "/",
              );
              all.push(...nested);
            }
            // readEntries may paginate — keep reading until empty
            readBatch();
          },
          () => resolve(all),
        );
      };
      readBatch();
    } else {
      resolve([]);
    }
  });
}

async function resolveDropItems(
  dataTransfer: DataTransfer,
): Promise<DroppedFile[]> {
  const items = Array.from(dataTransfer.items);
  const entries = items
    .map((item) => item.webkitGetAsEntry?.())
    .filter((e): e is FileSystemEntry => e != null);

  // If the browser supports webkitGetAsEntry, use it for directory support
  if (entries.length > 0) {
    const results = await Promise.all(
      entries.map((entry) => readEntryRecursive(entry, "")),
    );
    return results.flat();
  }

  // Fallback: plain file list (no directory support)
  return Array.from(dataTransfer.files).map((file) => ({
    file,
    relativePath: file.name,
  }));
}

export default function WorkspaceDropZone({
  enabled = true,
  onFiles,
  className,
  children,
}: WorkspaceDropZoneProps) {
  const [isDragging, setIsDragging] = useState(false);

  // Only react to OS file drags. Internal row drags (move/copy between
  // folders) carry custom types, never "Files", and are handled by the rows.
  const isFileDrag = (event: DragEvent<HTMLDivElement>) =>
    Array.from(event.dataTransfer.types).includes("Files");

  const onDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!enabled || !isFileDrag(event)) return;
    event.preventDefault();
    setIsDragging(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!enabled) return;
    if (event.currentTarget.contains(event.relatedTarget as Node)) return;
    setIsDragging(false);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!enabled || !isFileDrag(event)) return;
    event.preventDefault();
    setIsDragging(false);
    void resolveDropItems(event.dataTransfer).then((files) => {
      if (files.length > 0) onFiles(files);
    });
  };

  return (
    <div
      className={cn("relative", className)}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {children}
      {enabled && isDragging && (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-primary bg-primary/5 text-sm font-medium text-primary">
          Drop files to upload
        </div>
      )}
    </div>
  );
}
