import type { ChatTrashProofSnapshotV1 } from "../gateway/chat-trash-proof.js";

export const CHAT_TRASH_TYPE = "chat" as const;
export const TRASH_ENTITY_TYPES = [CHAT_TRASH_TYPE] as const;

/** Extend this union and TrashSnapshotByType when another entity gains Trash support. */
export type TrashEntityType = (typeof TRASH_ENTITY_TYPES)[number];

export type ChatTrashSnapshotV1 = ChatTrashProofSnapshotV1;

export type TrashSnapshotByType = {
  chat: ChatTrashSnapshotV1;
};

export type TrashItem<T extends TrashEntityType = TrashEntityType> = {
  entityType: T;
  entityKey: string;
  /** Generic adjacency used to fetch children without parsing every snapshot. */
  parentKey: string | null;
  parentRelation: string | null;
  /** Project at deletion time. It is a snapshot, not a second active membership authority. */
  projectId: string;
  title: string | null;
  deletedAt: string;
  snapshot: TrashSnapshotByType[T];
};

export type TrashItemInput<T extends TrashEntityType = TrashEntityType> = TrashItem<T>;

export type TrashListOptions<T extends TrashEntityType = TrashEntityType> = {
  entityType: T;
  projectId?: string;
  /** Undefined means any parent; null means only root items. */
  parentKey?: string | null;
  limit?: number;
  skip?: number;
};

export type TrashImportResult = {
  processed: number;
  created: number;
  unchanged: number;
};
