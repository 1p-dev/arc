/* eslint-disable react-refresh/only-export-components */
// Taking a whole backup set off the instance, the one way every place does it
// (the Backup tab's download area, Past backups and the "..." sections' lists):
//
// - Download as one file: the complete set as one tar, a single plain link,
//   offered first in every browser once the set is complete.
// - Download all to a folder: where the browser can save into a folder the
//   operator picks once (folder-download.ts), each part streams into it as it
//   is written, the manifest and the note last.
// - Download each part as it appears: only while a rolling window is being
//   prepared in a browser without folders, where no single file can exist and
//   each part must be taken as it is written for the next to come. Elsewhere the part links themselves are the
//   advanced way; nothing clicks a burst of links by default.

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, FileArchive, FolderDown } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  describeBackupError,
  formatPreparedSetBundleFileName,
  formatPreparedSetInfoFileName,
  formatPreparedSetManifestFileName,
  type ExportStatusResponse,
} from "@/gateway/backupApi";
import { formatDecimalBytes } from "@/lib/bytes";
import { clickDownload, type DownloadLink } from "./downloads";
import { canSaveToFolder, pickSaveFolder, saveToFolder, type SaveFolder } from "./folder-download";

/** Time between two links the rolling window's follow clicks, so the browser keeps each as its own download. */
const DOWNLOAD_GAP_MS = 800;

/** Tries to save one file into the folder before it is marked failed; each try resumes where the last stopped. */
const SAVE_TRIES = 3;

/** One file a whole-set download takes: a part (with its number), the manifest or the note. */
type QueuedItem = DownloadLink & { key: string; bytes: number | null; partNumber?: number };

/** What saving one file into the chosen folder has come to. */
type SavingState = { saved: number; state: "saving" | "saved" | "failed" };

export interface SetDownload {
  /** Folder name once one was picked. */
  folderName: string | null;
  /** True while a folder or follow run is taking the set. */
  following: boolean;
  /** True while a file is being saved into the folder. */
  savingNow: boolean;
  /** A part saved into the folder, clicked, or taken by the follow. */
  downloaded: (partNumber: number) => boolean;
  /** Marks a part the operator clicked by hand. */
  markClicked: (partNumber: number) => void;
  /** How many parts have been taken in this page. */
  downloadedCount: number;
  /** "Saved" or "Not saved" for a file of the set, once the folder run has reached it. */
  savingWords: (key: string) => string | null;
  /** How far a file being saved has got, as a percentage. */
  savingPercent: (key: string, bytes: number | null) => string | null;
  /** Asks for the folder (straight from the click) and saves every ready file into it, then each new one. */
  saveAllToFolder: () => Promise<void>;
  /** Clicks each ready link a beat apart, then each new one: the rolling window's way without folders. */
  followEachPart: () => void;
}

/** The state of taking one set: a folder run or the rolling window's follow, fed by the set's status as it changes. */
export function useSetDownload(exportId: string, status: ExportStatusResponse | null): SetDownload {
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  const [following, setFollowing] = useState(false);
  const clicked = useRef<Set<number>>(new Set());
  const [downloadedCount, setDownloadedCount] = useState(0);
  const queued = useRef<Set<string>>(new Set());
  const queue = useRef<QueuedItem[]>([]);
  const pump = useRef<number | null>(null);
  const folder = useRef<SaveFolder | null>(null);
  const running = useRef(false);
  const [folderName, setFolderName] = useState<string | null>(null);
  const [saving, setSaving] = useState<Record<string, SavingState>>({});

  useEffect(() => () => {
    if (pump.current !== null) window.clearTimeout(pump.current);
    queue.current = [];
    folder.current = null;
  }, []);

  const markClicked = useCallback((partNumber: number) => {
    if (clicked.current.has(partNumber)) return;
    clicked.current.add(partNumber);
    setDownloadedCount(clicked.current.size);
  }, []);

  const clickNext = useCallback(function next() {
    const link = queue.current.shift();
    if (!link) {
      pump.current = null;
      return;
    }
    clickDownload(link);
    if (link.partNumber) markClicked(link.partNumber);
    pump.current = window.setTimeout(next, DOWNLOAD_GAP_MS);
  }, [markClicked]);

  // Saves the queue into the folder one file at a time, each resumed by Range
  // after a break, until the queue is empty; more parts restart it.
  const saveNext = useCallback(async () => {
    if (running.current) return;
    running.current = true;
    try {
      for (let item = queue.current.shift(); item && folder.current; item = queue.current.shift()) {
        const target = folder.current;
        const key = item.key;
        const note = (next: SavingState) => setSaving((current) => ({ ...current, [key]: next }));
        let failed = true;
        for (let attempt = 0; attempt < SAVE_TRIES && failed; attempt += 1) {
          try {
            await saveToFolder(target, { name: item.filename, url: item.url, bytes: item.bytes }, (saved) => note({ saved, state: "saving" }));
            failed = false;
          } catch {
            // Tried again from where it stopped.
          }
        }
        setSaving((current) => ({ ...current, [key]: { saved: current[key]?.saved ?? 0, state: failed ? "failed" : "saved" } }));
        if (!failed && item.partNumber) markClicked(item.partNumber);
      }
    } finally {
      running.current = false;
    }
  }, [markClicked]);

  // Queues every link that is ready and not queued yet, in part order, and the
  // manifest and the note last once the set is complete.
  const queueReady = useCallback((current: ExportStatusResponse) => {
    const items: QueuedItem[] = [];
    for (const part of [...current.parts].sort((a, b) => a.partNumber - b.partNumber)) {
      const key = `part:${part.partNumber}`;
      if (!part.downloadUrl || part.state === "deleted" || queued.current.has(key)) continue;
      queued.current.add(key);
      items.push({ key, url: part.downloadUrl, filename: part.filename, bytes: part.bytes, partNumber: part.partNumber });
    }
    if (current.phase === "done" && current.manifestUrl && !queued.current.has("manifest")) {
      queued.current.add("manifest");
      items.push({
        key: "manifest",
        url: current.manifestUrl,
        filename: formatPreparedSetManifestFileName(exportId, current.parts.some((part) => part.filename.endsWith(".age"))),
        bytes: null,
      });
    }
    if (current.phase === "done" && current.infoUrl && !queued.current.has("info")) {
      queued.current.add("info");
      items.push({ key: "info", url: current.infoUrl, filename: formatPreparedSetInfoFileName(exportId), bytes: null });
    }
    if (items.length === 0) return;
    queue.current.push(...items);
    if (folder.current) void saveNext();
    else if (pump.current === null) clickNext();
  }, [clickNext, exportId, saveNext]);

  // A run keeps going as more parts are written.
  useEffect(() => {
    if (following && status) queueReady(status);
  }, [following, queueReady, status]);

  const saveAllToFolder = useCallback(async () => {
    // One folder, asked for once, before anything else awaits, while the click still counts.
    let picked: SaveFolder | null;
    try {
      picked = await pickSaveFolder();
    } catch (err) {
      toast.error(describeBackupError(err));
      return;
    }
    if (!picked) return;
    folder.current = picked;
    setFolderName(picked.name ?? null);
    // Everything ready goes into this folder; what is already there whole is left as it is.
    queued.current.clear();
    setFollowing(true);
    if (statusRef.current) queueReady(statusRef.current);
  }, [queueReady]);

  const followEachPart = useCallback(() => {
    if (!following) queued.current.clear();
    setFollowing(true);
    if (statusRef.current) queueReady(statusRef.current);
  }, [following, queueReady]);

  const savingWords = (key: string): string | null => {
    const entry = saving[key];
    if (!entry) return null;
    if (entry.state === "saved") return "Saved";
    if (entry.state === "failed") return "Not saved";
    return null;
  };
  const savingPercent = (key: string, bytes: number | null): string | null => {
    const entry = saving[key];
    if (!entry || entry.state !== "saving" || !bytes) return null;
    return `${Math.min(99, Math.floor((entry.saved / bytes) * 100))}%`;
  };

  return {
    folderName,
    following,
    savingNow: Object.values(saving).some((entry) => entry.state === "saving"),
    downloaded: (partNumber) => clicked.current.has(partNumber),
    markClicked,
    downloadedCount,
    savingWords,
    savingPercent,
    saveAllToFolder,
    followEachPart,
  };
}

/** One way to take a set, for a button or a menu item. */
export interface SetDownloadChoice {
  key: "oneFile" | "folder" | "eachPart";
  label: string;
  /** The label without the size, for a compact row button or a menu item. */
  shortLabel: string;
  /** The way to offer first. */
  primary: boolean;
  /** A plain link to the single file. */
  link?: DownloadLink;
  /** What pressing it does, for the folder and the follow. */
  run?: () => void;
}

/**
 * The ways a set can be taken now, first the one to offer first. The single
 * file once the set is complete; the folder where the browser has one; the
 * follow only for a rolling window without folders. Never a burst of links.
 */
export function setDownloadChoices(exportId: string, status: ExportStatusResponse | null, download: SetDownload): SetDownloadChoice[] {
  if (!status || status.status === "expired" || status.status === "failed" || status.phase === "preparing") return [];
  const building = status.status === "building" && status.phase !== "done";
  const anyReady = status.parts.some((part) => part.downloadUrl && part.state !== "deleted") || Boolean(status.manifestUrl);
  const choices: SetDownloadChoice[] = [];
  if (status.bundleUrl) {
    choices.push({
      key: "oneFile",
      label: `Download as one file${status.bundleBytes ? ` (${formatDecimalBytes(status.bundleBytes)})` : ""}`,
      shortLabel: "Download as one file",
      primary: true,
      link: { url: status.bundleUrl, filename: formatPreparedSetBundleFileName(exportId) },
    });
  }
  if (canSaveToFolder() && (building || anyReady)) {
    choices.push({
      key: "folder",
      label:
        download.following && download.folderName && (building || download.savingNow)
          ? `Saving each part to “${download.folderName}”`
          : "Download all to a folder",
      shortLabel:
        download.following && (building || download.savingNow) ? "Saving to the folder" : "Download all to a folder",
      primary: !status.bundleUrl,
      run: () => void download.saveAllToFolder(),
    });
  } else if (!status.bundleUrl && status.mode === "rollingWindow" && building) {
    choices.push({
      key: "eachPart",
      label: download.following && building ? "Downloading each part as it appears" : "Download each part as it appears",
      shortLabel: download.following && building ? "Downloading each part" : "Download each part",
      primary: true,
      run: download.followEachPart,
    });
  }
  return choices;
}

/** The icon each way to take a set wears, on a button or in a menu. */
export const SET_DOWNLOAD_ICONS = { oneFile: FileArchive, folder: FolderDown, eachPart: Download } as const;

/**
 * One choice as a button: the single file as a plain link, the others as
 * actions. `compact` is a list row's: small, with the short label.
 */
export function SetDownloadButton({ choice, compact = false }: { choice: SetDownloadChoice; compact?: boolean }) {
  const Icon = SET_DOWNLOAD_ICONS[choice.key];
  const variant = choice.primary ? "default" : "outline";
  const className = compact ? "h-8 px-3 text-xs" : undefined;
  const label = compact ? choice.shortLabel : choice.label;
  return choice.link ? (
    <Button asChild size={compact ? "sm" : "default"} variant={variant} className={className}>
      <a href={choice.link.url} download={choice.link.filename}>
        <Icon className="h-4 w-4" aria-hidden="true" />
        {label}
      </a>
    </Button>
  ) : (
    <Button type="button" size={compact ? "sm" : "default"} variant={variant} className={className} onClick={choice.run}>
      <Icon className="h-4 w-4" aria-hidden="true" />
      {label}
    </Button>
  );
}

/** Every choice as a button, the one to offer first first. */
export function SetDownloadButtons({ exportId, status, download }: { exportId: string; status: ExportStatusResponse | null; download: SetDownload }) {
  return (
    <>
      {setDownloadChoices(exportId, status, download).map((choice) => (
        <SetDownloadButton key={choice.key} choice={choice} />
      ))}
    </>
  );
}
