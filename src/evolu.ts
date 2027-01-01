/**
 * Evolu integration for Todocko MCP Server
 *
 * This creates a proper Node.js Evolu instance using createDbWorkerForPlatform
 * with all required platform dependencies.
 */

import WebSocket from "ws";
import { isSocketUnanswered, withLoadQueryTimeout } from "./tools/pure.js";
import { existsSync, mkdirSync } from "fs";
import { createHash } from "crypto";
import { join } from "path";
import { homedir } from "os";

// WebSocket polyfill for Node.js — Evolu calls `new WebSocket(url)` without
// options, so the Node `ws` library doesn't send an Origin header by default.
// We advertise a fixed Origin so the relay can whitelist this MCP specifically
// instead of having to allow all originless clients (`no-origin`). See TODO-169.
const TODOCKO_MCP_ORIGIN = "https://todocko-mcp";

/**
 * How often to ping, and how long to wait for the pong. (TODO-295)
 *
 * On 2026-09-07 this process wrote to its local database for an hour while the
 * relay received nothing from it, then flushed 24 messages the moment it was
 * restarted. Nothing reported a fault: a WebSocket could be opened (that test
 * dials a NEW connection, which says nothing about the sync one), the relay
 * showed five live connections, and its log refused nothing.
 *
 * The mechanism, from reading the code: there is no keepalive anywhere.
 * @evolu/common's WebSocket.js sends none, this class sent none, and the relay
 * sends none. Evolu does reconnect, with unlimited exponential backoff, but
 * only `onclose` starts it. A connection dropped without a FIN, by a proxy or
 * a stateful firewall on the path, leaves a half-open socket that never fires
 * `onclose`, so the reconnect never happens and every send goes nowhere.
 *
 * A ping is the only thing that tells a half-open socket from an idle one. 30s
 * is well inside the usual idle windows; 70s to answer is generous, two pings'
 * worth, so one lost pong does not tear down a working connection.
 */
const WS_PING_INTERVAL_MS = 30_000;
const WS_PONG_TIMEOUT_MS = 70_000;

/**
 * How long the boot probe gives the dbWorker to answer one trivial query.
 *
 * A healthy worker answers in single-digit milliseconds (measured), so this is
 * slack, not a budget. A dead one never answers at all. (TODO-316)
 */
const DB_WORKER_PROBE_TIMEOUT_MS = 8000;

class TodockoMcpWebSocket extends WebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    super(url, protocols, { origin: TODOCKO_MCP_ORIGIN });

    // `this` is typed as the subclass, which TypeScript does not see as the
    // `ws` WebSocket here, so the event and control methods are reached through
    // a typed alias rather than a cast per call.
    const sock: WebSocket = this;

    let lastPongAt = Date.now();
    let timer: NodeJS.Timeout | null = null;

    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };

    sock.on("pong", () => {
      lastPongAt = Date.now();
    });

    sock.on("open", () => {
      lastPongAt = Date.now();
      stop();
      timer = setInterval(() => {
        if (isSocketUnanswered(lastPongAt, Date.now(), WS_PONG_TIMEOUT_MS)) {
          // terminate(), not close(): a half-open socket will not complete a
          // closing handshake, and close() would wait for a peer that is gone.
          // terminate() fires `close` locally, which is what Evolu's reconnect
          // is waiting for.
          console.error(
            `[Sync] No pong for ${Math.round((Date.now() - lastPongAt) / 1000)}s, dropping the socket so it reconnects`,
          );
          stop();
          sock.terminate();
          return;
        }
        try {
          sock.ping();
        } catch {
          // Sending failed, so the socket is already gone; the close handler
          // below clears the timer.
        }
      }, WS_PING_INTERVAL_MS);
      // Do not hold the process open just to ping.
      timer.unref?.();
    });

    sock.on("close", stop);
    sock.on("error", stop);
  }
}

globalThis.WebSocket = TodockoMcpWebSocket as unknown as typeof globalThis.WebSocket;

import {
  createEvolu,
  createOwnerWebSocketTransport,
  createQueryBuilder,
  type Evolu,
  type EvoluSchema,
  type OwnerWebSocketTransport,
} from "@evolu/common/local-first";
import { createNodeEvoluDeps, getFatalWorkerReason, getWorkerDefects } from "./evoluPlatform.js";
import {
  id,
  nullOr,
  NonEmptyTrimmedString100,
  NonEmptyTrimmedString1000,
  SqliteBoolean,
  Int,
  String,
  Uint8Array as EvoluUint8Array,
  createRun,
  AppName,
  Mnemonic,
  RelayUrlFromString,
  type RelayUrl,
} from "@evolu/common";
import { createAppOwner, mnemonicToOwnerSecret, OwnerSecret as OwnerSecretType, type AppOwner } from "@evolu/common/local-first";
import { acquireInstanceLock, lockConflictMessage, type HeldLock } from "./instanceLock.js";
import { createIdFromString } from "@evolu/common";

// Re-create schema for MCP server (mirrors main app)
export const ProjectId = id("Project");
export type ProjectId = typeof ProjectId.Output;

export const TaskId = id("Task");
export type TaskId = typeof TaskId.Output;

export const UserId = id("User");
export type UserId = typeof UserId.Output;

export const AttachmentId = id("Attachment");
/** Kus přílohy: obsah se ukládá po částech, viz appEvolu.ts v aplikaci. (TODO-396) */
export const AttachmentChunkId = id("AttachmentChunk");
export type AttachmentId = typeof AttachmentId.Output;

export const WorklogId = id("Worklog");
export type WorklogId = typeof WorklogId.Output;

export const TaskLinkId = id("TaskLink");
export type TaskLinkId = typeof TaskLinkId.Output;

export const DeploymentStageId = id("DeploymentStage");
export type DeploymentStageId = typeof DeploymentStageId.Output;

export const ProjectRefId = id("ProjectRef");
export type ProjectRefId = typeof ProjectRefId.Output;

export const ProjectMemberId = id("ProjectMember");
export type ProjectMemberId = typeof ProjectMemberId.Output;

export const NotificationReadId = id("NotificationRead");
export type NotificationReadId = typeof NotificationReadId.Output;

export const RepositoryLinkId = id("RepositoryLink");
export type RepositoryLinkId = typeof RepositoryLinkId.Output;

export const TaskCommentId = id("TaskComment");
export type TaskCommentId = typeof TaskCommentId.Output;

export const MentionId = id("Mention");
export type MentionId = typeof MentionId.Output;

export const ChecklistItemId = id("ChecklistItem");
export type ChecklistItemId = typeof ChecklistItemId.Output;

export const TaskTemplateId = id("TaskTemplate");
export type TaskTemplateId = typeof TaskTemplateId.Output;

export const KanbanColumnId = id("KanbanColumn");
export type KanbanColumnId = typeof KanbanColumnId.Output;

export const AppSettingId = id("AppSetting");
export type AppSettingId = typeof AppSettingId.Output;

/**
 * The row id of an account setting, derived from its key.
 *
 * Must match the app's `src/db/appSettings.ts:62` exactly. A random id would
 * mean two rows for one key and an account with two answers and no rule for
 * picking between them. (TODO-415)
 */
export function appSettingRowId(key: string): AppSettingId {
  return createIdFromString(key) as unknown as AppSettingId;
}

export const ShareInviteId = id("ShareInvite");
export type ShareInviteId = typeof ShareInviteId.Output;

export const MemberGrantId = id("MemberGrant");
export type MemberGrantId = typeof MemberGrantId.Output;

export const MemberBlockId = id("MemberBlock");
export type MemberBlockId = typeof MemberBlockId.Output;

export const ProjectIconId = id("ProjectIcon");
export type ProjectIconId = typeof ProjectIconId.Output;

/**
 * The row id of the owner's grant for one member, derived from the pair.
 *
 * Must match the app's `src/db/memberVerification.ts:memberGrantRowId`
 * exactly. Two devices of the same owner granting the same member otherwise
 * race to create two rows with no rule for picking between them. (TODO-440)
 */
export function memberGrantRowId(sharedOwnerId: string, memberAppOwnerId: string): MemberGrantId {
  return createIdFromString(`memberGrant:${sharedOwnerId}:${memberAppOwnerId}`) as unknown as MemberGrantId;
}

export const SavedViewId = id("SavedView");
export type SavedViewId = typeof SavedViewId.Output;

export const ActivityLogId = id("ActivityLog");
export type ActivityLogId = typeof ActivityLogId.Output;

export const TagId = id("Tag");
export type TagId = typeof TagId.Output;

export const TaskTagId = id("TaskTag");
export type TaskTagId = typeof TaskTagId.Output;

export const LocalProjectNoteId = id("LocalProjectNote");
export type LocalProjectNoteId = typeof LocalProjectNoteId.Output;

export const ProjectNoteId = id("ProjectNote");
export type ProjectNoteId = typeof ProjectNoteId.Output;

export const NoteAttachmentId = id("NoteAttachment");
export type NoteAttachmentId = typeof NoteAttachmentId.Output;

export const LocalNoteAttachmentId = id("LocalNoteAttachment");
export type LocalNoteAttachmentId = typeof LocalNoteAttachmentId.Output;

export const Schema = {
  user: {
    id: UserId,
    name: NonEmptyTrimmedString100,
    email: nullOr(String),
    avatarUrl: nullOr(String),
    color: String,
    passwordHash: nullOr(String),
    role: nullOr(String),
    theme: nullOr(String),
  },
  /*
   * Nastavení účtu (TODO-401/402), v MCP doplněno v TODO-415.
   *
   * Bez téhle tabulky MCP nevidělo, co má uživatel nastavené, a počítalo
   * například workload nad jiným předpokladem kapacity než aplikace.
   *
   * Id řádku se odvozuje z klíče, viz `appSettingRowId`. Náhodné id by
   * znamenalo dva řádky na jeden klíč a účet se dvěma odpověďmi bez pravidla,
   * kterou vybrat.
   */
  appSetting: {
    id: AppSettingId,
    key: String,
    value: String,
  },
  /*
   * Co vlastník sdíleného projektu komu udělil (app TODO-440, do MCP doplněno
   * v TODO-112, kolo XI).
   *
   * `projectMember.permission` píše sám člen, takže o write key rozhodovat
   * nemůže. Vlastník si vede vlastní záznam tady, ve své osobní instanci, kam
   * žádný člen nedosáhne, a skutečné oprávnění je to nižší z nároku a záznamu.
   * Dokud tyhle dvě tabulky v MCP nebyly, zapisovala změna oprávnění přes
   * `td_update_shared_member` jen ten nárok: člen write key nedostal a appka
   * u něj navíc začala hlásit, že si nárokuje víc, než má potvrzeno.
   *
   * `shareInvite` je pozvánka na jeden vygenerovaný odkaz, její id cestuje
   * v tokenu. MCP odkazy nevydává, takže jen čte: podle ní umí spočítat, na co
   * má člen nárok z pozvánky, kterou přišel. `memberGrant` je rozhodnutí
   * vlastníka a pozvánku přebíjí, to MCP zapisuje.
   */
  shareInvite: {
    id: ShareInviteId,
    sharedOwnerId: String,
    permission: String,
  },
  memberGrant: {
    id: MemberGrantId,
    sharedOwnerId: String,
    memberAppOwnerId: String,
    permission: String,
  },
  // Whom the owner blocked (app TODO-558). The flag in the shared row can be
  // cleared by anybody who can write; this one cannot. The app writes it.
  memberBlock: {
    id: MemberBlockId,
    sharedOwnerId: String,
    memberAppOwnerId: String,
    isBlocked: nullOr(SqliteBoolean),
  },
  project: {
    id: ProjectId,
    name: NonEmptyTrimmedString100,
    code: nullOr(NonEmptyTrimmedString100),
    color: String,
    isArchived: nullOr(SqliteBoolean),
    isHiddenFromFilters: nullOr(SqliteBoolean),
    autoApproveMembers: nullOr(SqliteBoolean),
    position: Int,
    // Trash timestamp, mirrors the app. `deleteProject` has been writing it
    // through `as any` since TODO-179, which works because Evolu creates
    // columns on demand, but MCP could not read it back: no trash listing, and
    // a project deleted from MCP could not be restored from MCP, while a task
    // could. (TODO-415)
    deletedAt: nullOr(String),
  },
  // Project icon: sanitised SVG markup, or a `data:` URL for a raster.
  // The app writes it; this process reads it and keeps it in parity so a
  // schema change cannot pass unnoticed again. (app TODO-477, TODO-510)
  projectIcon: {
    id: ProjectIconId,
    projectId: ProjectId,
    mimeType: String,
    data: String,
  },
  task: {
    id: TaskId,
    projectId: nullOr(ProjectId),
    assigneeId: nullOr(UserId),
    title: NonEmptyTrimmedString100,
    name: nullOr(NonEmptyTrimmedString100),
    description: nullOr(String),
    status: String,
    priority: String,
    deadline: nullOr(String),
    scheduledDate: nullOr(String),
    position: Int,
    completedAt: nullOr(String),
    isBlocked: nullOr(SqliteBoolean),
    blockedReason: nullOr(NonEmptyTrimmedString1000),
    estimate: nullOr(Int),
    isOnProduction: nullOr(SqliteBoolean),
    deploymentStageId: nullOr(DeploymentStageId),
    recurrenceType: nullOr(String),
    recurrenceInterval: nullOr(Int),
    recurrenceEndDate: nullOr(String),
    recurrenceDay: nullOr(Int),
    sprintNumber: nullOr(Int),
    parentTaskId: nullOr(TaskId),
    deletedAt: nullOr(String), // trash timestamp, mirrors app (TODO-179/182)
    // Datum vzniku ze zálohy; systémový createdAt zapsat nejde, takže obnovený
    // úkol by jinak tvrdil, že vznikl v den obnovy. Appka čte
    // coalesce(originalCreatedAt, createdAt), MCP přes `effectiveCreatedAt`.
    // (app TODO-422, do MCP doplněno v TODO-112)
    originalCreatedAt: nullOr(String),
  },
  tag: {
    id: TagId,
    name: NonEmptyTrimmedString100,
    color: String,
    // Mirrors the app (TODO-227). Nullable: rows created before it — including
    // ones this server created — have none, and the app never offers those.
    projectId: nullOr(ProjectId),
    // Mirrors the app (TODO-239): tasks created in the project start with every
    // default tag applied. Nullable — absent means not default.
    isDefault: nullOr(SqliteBoolean),
  },
  taskTag: {
    id: TaskTagId,
    taskId: TaskId,
    tagId: TagId,
  },
  attachment: {
    id: AttachmentId,
    taskId: TaskId,
    filename: NonEmptyTrimmedString100,
    mimeType: String,
    data: nullOr(String),
    size: Int,
    /**
     * Kde leží obsah, když ne u AppOwnera (TODO-450).
     *
     * `null` je stará příloha, tedy kusy pod AppOwnerem. Neprázdná hodnota je
     * cesta k shardu. Musí sedět se schématem aplikace, jinak by příloha
     * nahraná tady měla obsah, ke kterému se aplikace nedostane.
     */
    contentShard: nullOr(String),
  },
  /**
   * Obsah přílohy po kusech, binárně (TODO-396).
   *
   * Musí sedět se schématem aplikace: příloha nahraná tady se otevírá tam
   * a naopak. Evolu 8.12 navíc odmítá mutaci nad 640 000 bajtů, takže velký
   * soubor jedním zápisem projít nemůže.
   */
  attachmentChunk: {
    id: AttachmentChunkId,
    attachmentId: AttachmentId,
    index: Int,
    bytes: EvoluUint8Array,
  },
  worklog: {
    id: WorklogId,
    taskId: TaskId,
    userId: nullOr(UserId),
    durationMinutes: Int,
    description: nullOr(NonEmptyTrimmedString1000),
    loggedAt: String,
  },
  taskLink: {
    id: TaskLinkId,
    sourceTaskId: TaskId,
    targetTaskId: TaskId,
    linkType: String,
  },
  deploymentStage: {
    id: DeploymentStageId,
    projectId: ProjectId,
    name: NonEmptyTrimmedString100,
    color: String,
    position: Int,
  },
  // Project references for shared projects
  projectRef: {
    id: ProjectRefId,
    projectId: String,
    ownerSecret: String,
    sharedOwnerId: String,
    name: NonEmptyTrimmedString100,
    code: nullOr(NonEmptyTrimmedString100),
    color: String,
    isOwner: nullOr(SqliteBoolean),
    permission: String,
    joinedAt: String,
    isArchived: nullOr(SqliteBoolean),
    isHiddenFromFilters: nullOr(SqliteBoolean),
    autoApproveMembers: nullOr(SqliteBoolean),
    // Rotated write key of the shared project, base64url (TODO-268). Null is
    // every project until its first rotation, and means the key derived from
    // ownerSecret. Written by the app; this process only reads it.
    writeKey: nullOr(String),
    // Who was handed the current write key, a JSON array of app owner ids
    // (app TODO-542). Written by the app's owner reconcile; declared here so
    // the app's writes apply instead of landing in quarantine.
    writeKeySentTo: nullOr(String),
    // Bookkeeping of the app's write-key rotation (app TODO-547): when the key
    // was sent, which handoff it came from, and a key not confirmed yet.
    writeKeySentAt: nullOr(String),
    writeKeyRotatedAt: nullOr(String),
    pendingWriteKey: nullOr(String),
    // Sealed join request the app keeps until the relay takes it (TODO-542).
    pendingJoinRequest: nullOr(String),
    // Icon of the shared project, kept the same way as its name and colour:
    // a copy of what the shared instance holds, so a project list does not
    // have to reach into the other instance for a picture. (app TODO-477)
    iconMimeType: nullOr(String),
    iconData: nullOr(String),
  },
  // Task comments
  taskComment: {
    id: TaskCommentId,
    taskId: TaskId,
    userId: nullOr(UserId),
    content: String,
  },
  // @mentions
  mention: {
    id: MentionId,
    mentionedUserId: String,
    mentionedByUserId: nullOr(String),
    taskId: nullOr(TaskId),
    sourceType: String, // 'description' | 'comment'
    sourceId: nullOr(String),
    isRead: nullOr(SqliteBoolean),
  },
  // Checklist items
  checklistItem: {
    id: ChecklistItemId,
    taskId: TaskId,
    title: NonEmptyTrimmedString1000,
    isChecked: nullOr(SqliteBoolean),
    position: Int,
  },
  // Task templates
  taskTemplate: {
    id: TaskTemplateId,
    name: NonEmptyTrimmedString100,
    taskName: nullOr(NonEmptyTrimmedString100),
    description: nullOr(String),
    priority: String,
    estimate: nullOr(Int),
    projectId: nullOr(ProjectId),
    position: Int,
    checklistItems: nullOr(String), // TODO-329: JSON array of item titles
    tagIds: nullOr(String), // TODO-329: JSON array of tag ids
  },
  // Kanban columns
  kanbanColumn: {
    id: KanbanColumnId,
    slug: NonEmptyTrimmedString100,
    name: NonEmptyTrimmedString100,
    color: String,
    icon: String,
    position: Int,
    isDefault: nullOr(SqliteBoolean),
    showInKanban: nullOr(SqliteBoolean),
    wipLimit: nullOr(Int), // TODO-338
  },
  // Saved views
  savedView: {
    id: SavedViewId,
    name: NonEmptyTrimmedString100,
    icon: nullOr(String),
    filters: String,
    isBuiltIn: nullOr(SqliteBoolean),
    position: Int,
  },
  // Activity log
  activityLog: {
    id: ActivityLogId,
    taskId: nullOr(TaskId),
    actorId: nullOr(String),
    action: String,
    entityType: String,
    field: nullOr(String),
    oldValue: nullOr(String),
    newValue: nullOr(String),
    metadata: nullOr(String),
  },
  // Local project notes (not synced)
  localProjectNote: {
    id: LocalProjectNoteId,
    projectId: ProjectId,
    title: NonEmptyTrimmedString100,
    content: nullOr(String),
    position: Int,
    isDoc: nullOr(SqliteBoolean),
    parentDocId: nullOr(String),
  },
  localNoteAttachment: {
    id: LocalNoteAttachmentId,
    noteId: LocalProjectNoteId,
    filename: NonEmptyTrimmedString100,
    mimeType: String,
    data: nullOr(String), // Base64 encoded content
    size: Int,
  },
  // Two tables the app has had for a while and this schema did not, so every
  // message about them was quarantined unread: 11 repository links and 26
  // notification read-states, invisible because nothing reports a quarantine.
  // Declaring them lets `tryApplyQuarantinedMessages` apply what was kept.
  // (TODO-267)
  repositoryLink: {
    id: RepositoryLinkId,
    projectId: ProjectId,
    type: String,
    url: NonEmptyTrimmedString1000,
    label: nullOr(NonEmptyTrimmedString100),
    position: Int,
  },
  notificationRead: {
    id: NotificationReadId,
    notificationId: String,
    kind: String, // 'system' | 'message'
  },
};

// Schema for shared projects (todocko-shared database)
export const ProjectSchema = {
  project: {
    id: ProjectId,
    name: NonEmptyTrimmedString100,
    code: nullOr(NonEmptyTrimmedString100),
    color: String,
    isArchived: nullOr(SqliteBoolean),
    isHiddenFromFilters: nullOr(SqliteBoolean),
    autoApproveMembers: nullOr(SqliteBoolean),
    position: Int,
    // Trash timestamp, mirrors the app. `deleteProject` has been writing it
    // through `as any` since TODO-179, which works because Evolu creates
    // columns on demand, but MCP could not read it back: no trash listing, and
    // a project deleted from MCP could not be restored from MCP, while a task
    // could. (TODO-415)
    deletedAt: nullOr(String),
  },
  // Project icon: sanitised SVG markup, or a `data:` URL for a raster.
  // The app writes it; this process reads it and keeps it in parity so a
  // schema change cannot pass unnoticed again. (app TODO-477, TODO-510)
  projectIcon: {
    id: ProjectIconId,
    projectId: ProjectId,
    mimeType: String,
    data: String,
  },
  projectMember: {
    id: ProjectMemberId,
    projectId: ProjectId,
    userAppOwnerId: String,
    userName: NonEmptyTrimmedString100,
    userColor: String,
    userAvatarUrl: nullOr(String),
    permission: String,
    joinedAt: String,
    isKicked: nullOr(SqliteBoolean),
    isBlocked: nullOr(SqliteBoolean),
    isPending: nullOr(SqliteBoolean), // TODO-332: waiting for approval
    // HMAC členovy identity klíčovaný id pozvánky z jeho odkazu. Vlastník
    // podle něj pozná, kterou pozvánkou člen přišel, aniž by tajemství samo
    // leželo tady, kde ho přečte každý další člen. (app TODO-440)
    inviteProof: nullOr(String),
  },
  task: {
    id: TaskId,
    projectId: nullOr(ProjectId),
    assigneeId: nullOr(String), // AppOwner OwnerId of assignee
    title: NonEmptyTrimmedString100,
    name: nullOr(NonEmptyTrimmedString100),
    description: nullOr(String),
    status: String,
    priority: String,
    deadline: nullOr(String),
    scheduledDate: nullOr(String),
    position: Int,
    completedAt: nullOr(String),
    isBlocked: nullOr(SqliteBoolean),
    blockedReason: nullOr(NonEmptyTrimmedString1000),
    estimate: nullOr(Int),
    isOnProduction: nullOr(SqliteBoolean),
    deploymentStageId: nullOr(DeploymentStageId),
    recurrenceType: nullOr(String),
    recurrenceInterval: nullOr(Int),
    recurrenceEndDate: nullOr(String),
    recurrenceDay: nullOr(Int),
    sprintNumber: nullOr(Int),
    parentTaskId: nullOr(TaskId),
    deletedAt: nullOr(String), // trash timestamp, mirrors app (TODO-179/182)
    // Datum vzniku ze zálohy; systémový createdAt zapsat nejde, takže obnovený
    // úkol by jinak tvrdil, že vznikl v den obnovy. Appka čte
    // coalesce(originalCreatedAt, createdAt), MCP přes `effectiveCreatedAt`.
    // (app TODO-422, do MCP doplněno v TODO-112)
    originalCreatedAt: nullOr(String),
  },
  tag: {
    id: TagId,
    name: NonEmptyTrimmedString100,
    color: String,
    // Mirrors the app (TODO-227). Nullable: rows created before it — including
    // ones this server created — have none, and the app never offers those.
    projectId: nullOr(ProjectId),
    // Mirrors the app (TODO-239): tasks created in the project start with every
    // default tag applied. Nullable — absent means not default.
    isDefault: nullOr(SqliteBoolean),
  },
  taskTag: {
    id: TaskTagId,
    taskId: TaskId,
    tagId: TagId,
  },
  attachment: {
    id: AttachmentId,
    taskId: TaskId,
    filename: NonEmptyTrimmedString100,
    mimeType: String,
    data: nullOr(String),
    size: Int,
  },
  /**
   * Obsah přílohy po kusech, binárně (TODO-396).
   *
   * Musí sedět se schématem aplikace: příloha nahraná tady se otevírá tam
   * a naopak. Evolu 8.12 navíc odmítá mutaci nad 640 000 bajtů, takže velký
   * soubor jedním zápisem projít nemůže.
   */
  attachmentChunk: {
    id: AttachmentChunkId,
    attachmentId: AttachmentId,
    index: Int,
    bytes: EvoluUint8Array,
  },
  worklog: {
    id: WorklogId,
    taskId: TaskId,
    userId: nullOr(String),
    durationMinutes: Int,
    description: nullOr(NonEmptyTrimmedString1000),
    loggedAt: String,
  },
  taskLink: {
    id: TaskLinkId,
    sourceTaskId: TaskId,
    targetTaskId: TaskId,
    linkType: String,
  },
  deploymentStage: {
    id: DeploymentStageId,
    projectId: ProjectId,
    name: NonEmptyTrimmedString100,
    color: String,
    position: Int,
  },
  // Repository links (GitHub, GitLab, etc.)
  repositoryLink: {
    id: RepositoryLinkId,
    projectId: ProjectId,
    type: String, // 'github' | 'gitlab' | 'bitbucket' | 'azure' | 'custom'
    url: NonEmptyTrimmedString1000,
    label: nullOr(NonEmptyTrimmedString100),
    position: Int,
  },
  // Project notes (shared, synced)
  projectNote: {
    id: ProjectNoteId,
    projectId: ProjectId,
    title: NonEmptyTrimmedString100,
    content: nullOr(String),
    createdBy: nullOr(String),
    position: Int,
    isDoc: nullOr(SqliteBoolean),
    parentDocId: nullOr(String),
  },
  noteAttachment: {
    id: NoteAttachmentId,
    noteId: ProjectNoteId,
    filename: NonEmptyTrimmedString100,
    mimeType: String,
    data: nullOr(String), // Base64 encoded content
    size: Int,
  },
  // Checklist items (subtasks of a shared task).
  //
  // Same omission as activityLog below: four td_*_shared_checklist_item tools
  // have been querying this table since MCP VI and `as any` hid that the
  // shared instance had never declared it, so every call hit "no such table"
  // and every checklist message the app sent went to quarantine. Shape copied
  // from the app's projectSchema.ts. (TODO-112)
  checklistItem: {
    id: ChecklistItemId,
    taskId: TaskId,
    title: NonEmptyTrimmedString1000,
    isChecked: nullOr(SqliteBoolean),
    position: Int,
  },
  // Task comments (rich text discussion, per shared task)
  taskComment: {
    id: TaskCommentId,
    taskId: TaskId,
    userId: nullOr(String), // AppOwner OwnerId of author
    content: String,
  },
  // The app writes activity into shared projects and this schema did not
  // declare the table, so every such message went into quarantine instead:
  // 117 messages, 1053 column rows, and nothing said so. Evolu keeps them
  // precisely for this — `tryApplyQuarantinedMessages` applies them once the
  // schema catches up — so adding the table both empties the quarantine and
  // recovers the history. Shape copied from the app's projectSchema.ts.
  // (TODO-267)
  activityLog: {
    id: ActivityLogId,
    taskId: nullOr(TaskId),
    actorId: nullOr(String),
    action: String,
    entityType: String,
    field: nullOr(String),
    oldValue: nullOr(String),
    newValue: nullOr(String),
    metadata: nullOr(String),
  },
};

export type Schema = typeof Schema;

/**
 * An Evolu instance plus the `createQuery` this file puts back on it.
 *
 * Was `any` "to avoid complex generic issues", and that is exactly why the v8
 * port compiled clean and could not serve a query: 102 calls to a
 * `createQuery` v8 had removed, plus the wrong argument shape for `useOwner`,
 * were all invisible to `tsc`. (TODO-265)
 */
export type EvoluWithQuery<S extends EvoluSchema> = Evolu<S> & {
  readonly createQuery: ReturnType<typeof createQueryBuilder<S>>;
};

export type AppEvolu = EvoluWithQuery<typeof Schema>;
export type ProjectEvoluInstance = EvoluWithQuery<typeof ProjectSchema>;

/**
 * What the tools accept: a real Evolu instance, without pinning which schema.
 *
 * A union of the two concrete instances would be more precise but is not
 * callable — TypeScript will not call a method whose signature differs between
 * union members, and that alone produced 100 errors. Leaving the schema
 * unpinned keeps table and column names unchecked, which is the next step, but
 * the instance API itself is now typed, and that is where every v8 defect
 * sat: a `createQuery` that no longer existed, the wrong argument shape for
 * `useOwner`, and mutations returning `{ id }` rather than a Result.
 */
export type EvoluInstance = EvoluWithQuery<EvoluSchema>;

/**
 * Give an instance its `createQuery` method back, bound to its own schema.
 *
 * v8 moved query building out of the instance into a standalone
 * `createQueryBuilder(schema)`. All 102 call sites in the tools read
 * `evolu.createQuery(...)`, and since `EvoluInstance` is `any`, `tsc` had
 * nothing to object to — the port compiled clean and then failed at runtime
 * with "evolu.createQuery is not a function" on the first query.
 *
 * Restoring the method is a smaller change than rewriting every call site, and
 * binding it per instance is stricter than exporting one builder per schema:
 * an instance cannot be paired with the wrong schema's builder.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withQueryBuilder(instance: any, schema: any): any {
  // The timeout goes on here, not on each call site: both instances are built
  // through this function, so one wrapper bounds all 121 loadQuery calls.
  // (TODO-316)
  return withLoadQueryTimeout(
    Object.assign(instance, { createQuery: createQueryBuilder(schema) }),
    undefined,
    // A dead dbWorker never answers, so waiting out the timeout on every call
    // only delays the same failure and hides its cause. (TODO-317)
    getFatalWorkerReason,
  );
}

let evoluInstance: EvoluInstance | null = null;

/**
 * The AppOwner derived from TODOCKO_MNEMONIC.
 *
 * v8 needs it as configuration for every instance, so it is kept here once
 * initEvolu has derived it and reused for the shared-project instance.
 * Never log this — it carries the mnemonic.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let appOwnerForProcess: any = null;

/**
 * Stav synchronizace hlavní instance, pro toho, kdo potřebuje počkat na ownera
 * jiného než AppOwnera. (TODO-450)
 */
let appSyncStateStore: { get: () => unknown; subscribe: (listener: () => void) => () => void } | null = null;

/** Jak Evolu vidí synchronizaci téhle databáze, nebo null před startem. */
export function getAppSyncState(): { name: string; get: () => any; subscribe: (listener: () => void) => () => void } | null {
  const store = appSyncStateStore;
  const evolu = evoluInstance as any;
  if (!store || !evolu) return null;
  return { name: evolu.name as string, get: () => store.get(), subscribe: (listener) => store.subscribe(listener) };
}

/** The same for the shared-project instance. Both instances share one worker, so also one store. (TODO-553) */
export function getProjectSyncState(): ReturnType<typeof getAppSyncState> {
  const store = appSyncStateStore;
  const evolu = projectEvoluInstance as any;
  if (!store || !evolu) return null;
  return { name: evolu.name as string, get: () => store.get(), subscribe: (listener) => store.subscribe(listener) };
}

/** The throwaway owner of the shared instance. See deriveProjectInstanceOwner. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let projectAppOwnerForProcess: any = null;

/** The AppOwner for this process, or null before initEvolu has run. */
function getAppOwnerForProjectInstance() {
  return appOwnerForProcess;
}

/**
 * Šifrovací klíč AppOwnera, nebo null před initEvolu.
 *
 * Jen pro odvození dalších klíčů (viz agentStatus.ts). Sám se nikam
 * neposílá a nikde neloguje. (TODO-451)
 */
export function getAppOwnerEncryptionKey(): Uint8Array | null {
  return (appOwnerForProcess?.encryptionKey as Uint8Array) ?? null;
}

/**
 * AppOwner tohohle procesu, nebo null před initEvolu.
 *
 * Jen pro odvození shardů (viz attachmentShards.ts): `deriveShardOwner` chce
 * celého ownera, protože z jeho tajemství odvozuje. Nikam se neposílá.
 * (TODO-450)
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getAppOwner(): any {
  return appOwnerForProcess;
}

/** The file this process keeps its personal data in, or null before initEvolu. */
export function getDatabasePath(): string | null {
  return appOwnerForProcess ? getDbPath(appOwnerForProcess) : null;
}

/**
 * The user's own owner id, or null before initEvolu has run.
 *
 * Only the id: it is public, unlike the secret on the owner object, and the
 * relay's owner-authenticated endpoints need it as the claimed signer.
 * (TODO-112)
 */
export function getAppOwnerId(): string | null {
  return (appOwnerForProcess?.id as string) ?? null;
}

/**
 * A throwaway identity for the shared-project instance — deliberately not the
 * user's.
 *
 * v8 makes `appOwner` mandatory, and two instances declaring the same owner
 * both subscribe to that owner's message stream. The one whose schema does not
 * match quarantines every message it receives, and nothing says a word about
 * it: measured here at 24 404 rows in the shared instance, all of them
 * AppOwnerSchema tables (activityLog, kanbanColumn, localProjectNote…) that
 * ProjectSchema has never heard of, and still growing by hundreds a day. The
 * app hit the same thing during the v8 port and solved it the same way
 * (`loadOrCreateAppOwner('shared')` in ownerManager.ts). (TODO-267, TODO-88)
 *
 * Derived rather than random, because the database is named after the owner id
 * — a fresh identity each start would mean a fresh empty database each start.
 * Derived from the mnemonic rather than stored in a file, because there is
 * then nothing to keep in sync, back up, or lose. The label makes it a
 * different owner from the user's while staying stable for this machine.
 */
function deriveProjectInstanceOwner(mnemonic: typeof Mnemonic.Output) {
  const digest = createHash("sha256")
    .update(`todocko-mcp/shared-instance/v1\n${mnemonic as unknown as string}`)
    .digest();
  return createAppOwner(OwnerSecretType.orThrow(new Uint8Array(digest)));
}

// Database name - must match main app (src/db/appEvolu.ts)
/**
 * A separate database for a second process (TODO-341).
 *
 * One database belongs to one process; when a CLI call has to run beside the
 * server, TODOCKO_INSTANCE gives it its own file and the two meet on the relay,
 * which is how two Evolu clients are meant to share an owner anyway.
 */
const INSTANCE_SUFFIX = (process.env.TODOCKO_INSTANCE ?? "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 20);

const DB_NAME = INSTANCE_SUFFIX ? `todocko-${INSTANCE_SUFFIX}` : "todocko";

// Evolu relay servers (same as main app)
/**
 * Where sync goes. `TODOCKO_RELAY_URL` used to reach only the HTTP tools
 * (tier warnings, system notifications) while this list stayed hard-wired to
 * production, so there was no way to run this server against a local relay —
 * and no way to give the error tracking below a positive control, which needs
 * a relay that cannot be reached. The scheme is swapped the way the app does
 * it: https to wss, http to ws. A bare host falls back to production rather
 * than guessing at TLS. (TODO-266)
 */
const RELAY_SERVERS = ((raw: string): RelayUrl[] => {
  const toWebSocket = (): string => {
    if (raw.startsWith("wss://") || raw.startsWith("ws://")) return raw.replace(/\/$/, "");
    if (raw.startsWith("https://")) return raw.replace(/^https:\/\//, "wss://").replace(/\/$/, "");
    if (raw.startsWith("http://")) return raw.replace(/^http:\/\//, "ws://").replace(/\/$/, "");
    return "wss://relay.todocko.cz";
  };
  /*
   * Evolu 8.27 brands a transport URL, so the string has to be parsed rather
   * than handed over. `RelayUrlFromString` also rejects a URL with a query,
   * which is right: `createOwnerWebSocketTransport` appends `?ownerId=` itself.
   * The canonical spelling it returns keeps a trailing slash. (TODO-448)
   */
  const parsed = RelayUrlFromString.fromUnknown(toWebSocket());
  if (parsed.ok) return [parsed.value];
  console.error(`TODOCKO_RELAY_URL is not a usable relay URL: ${raw}. Using the default relay.`);
  return [RelayUrlFromString.orThrow("wss://relay.todocko.cz")];
})(process.env.TODOCKO_RELAY_URL || "wss://relay.todocko.cz");

// --- Sync Health Tracking ---

interface SyncHealth {
  wsConnectivity: Map<string, 'untested' | 'ok' | 'failed'>;
  evoluReady: boolean;
  onSuccessCount: number;
  /** Mutations Evolu refused to store, which until 8.28 nothing could see. */
  onErrorCount: number;
  /** Type of the last refusal, for diagnostics. Never the error itself. */
  lastMutationError: string | null;
  /** When a local mutation last happened. Without a time, nothing can tell that a write is waiting. */
  lastLocalMutationAt: number | null;
  /** Per-table count of incoming change events observed via subscribeQuery. */
  incomingChangesByTable: Map<string, number>;
}

const syncHealth: SyncHealth = {
  wsConnectivity: new Map(RELAY_SERVERS.map(url => [url, 'untested' as const])),
  evoluReady: false,
  onSuccessCount: 0,
  onErrorCount: 0,
  lastMutationError: null,
  lastLocalMutationAt: null,
  incomingChangesByTable: new Map(),
};

/**
 * Get current sync health status for diagnostics
 */
export function getSyncHealth(): {
  wsConnectivity: Record<string, string>;
  evoluReady: boolean;
  onSuccessCount: number;
  onErrorCount: number;
  lastMutationError: string | null;
  lastLocalMutationAt: number | null;
  relayServers: string[];
} {
  return {
    wsConnectivity: Object.fromEntries(syncHealth.wsConnectivity),
    evoluReady: syncHealth.evoluReady,
    onSuccessCount: syncHealth.onSuccessCount,
    onErrorCount: syncHealth.onErrorCount,
    lastMutationError: syncHealth.lastMutationError,
    lastLocalMutationAt: syncHealth.lastLocalMutationAt,
    relayServers: RELAY_SERVERS,
  };
}

/**
 * Rows sitting in each instance's quarantine.
 *
 * This is the sync failure Evolu actually surfaces. A message it receives but
 * cannot apply — a table or column this schema does not know — goes into
 * `evolu_message_quarantine` and nothing is logged, so the only way to see it
 * is to count the table. Measured on this machine while writing it: 151 rows
 * in the app instance and 24 368 in the shared one, still growing daily, which
 * no diagnostic tool could have told you. (TODO-266)
 *
 * Counted in SQL rather than fetched: 24 000 rows is not something to
 * materialise for a health check.
 */
export async function getQuarantineCounts(): Promise<{ app: number | null; project: number | null }> {
  const count = async (evolu: EvoluInstance | null): Promise<number | null> => {
    if (!evolu) return null;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- table is not in the schema
      const query = evolu.createQuery((db: any) =>
        db.selectFrom("evolu_message_quarantine").select((eb: any) => eb.fn.countAll().as("n")),
      );
      const rows = (await evolu.loadQuery(query)) as { n?: number }[];
      return Number(rows[0]?.n ?? 0);
    } catch {
      // The table only exists once Evolu has created it; absence is not a fault.
      return null;
    }
  };
  const [app, project] = await Promise.all([count(evoluInstance), count(projectEvoluInstance)]);
  return { app, project };
}

/** Track stored mutations (Evolu's onSuccess, called onComplete before 8.28) */
export function trackMutationSuccess(): void {
  syncHealth.onSuccessCount++;
  // A time, not just a count: without it there is no way to tell "written
  // locally and never sent", which is the fault td_sync_status could not see.
  // (TODO-294)
  syncHealth.lastLocalMutationAt = Date.now();
}

/**
 * Track mutations Evolu refused to store.
 *
 * Before 8.28 there was no callback for this at all, so a refused write was
 * indistinguishable from a slow one: both ended as a three second wait and a
 * reported success. The type is kept for diagnostics, never the error object.
 */
export function trackMutationError(type: string): void {
  syncHealth.onErrorCount++;
  syncHealth.lastMutationError = type;
}

/**
 * Subscribe to a small per-table count() query and increment the per-table
 * change counter every time Evolu signals the result changed.
 *
 * subscribeQuery only fires when a query's result differs from the previous
 * value, so a `select count(*) from <table>` query gives us a cheap proxy for
 * "something in this table was inserted or deleted via local mutation or
 * incoming sync". It misses pure updates that don't change the row count,
 * which is acceptable for a force-sync probe — those will still be visible to
 * the next read after the wait elapses.
 */
function attachChangeTrackers(evolu: EvoluInstance, tableNames: readonly string[]): void {
  for (const table of tableNames) {
    try {
      // Subscribe to `count(*)` of the table. Evolu's makePatches compares
      // row values with eqSqliteValue, so when the count changes a patch is
      // emitted, the row store gets a new reference and the listener fires.
      // (We initially tried `select id order by id desc limit 1`, but Evolu's
      // generated ids are not monotonic in lexicographic order, so the result
      // often didn't change on insert.)
      const query = evolu.createQuery((db: any) =>
        db.selectFrom(table).select((eb: any) => eb.fn.countAll().as("cnt")),
      );
      evolu.loadQuery(query).catch(() => {});
      evolu.subscribeQuery(query)(() => {
        const next = (syncHealth.incomingChangesByTable.get(table) ?? 0) + 1;
        syncHealth.incomingChangesByTable.set(table, next);
      });
    } catch (err) {
      console.error(`[force-sync] could not attach tracker for ${table}:`, err);
    }
  }
}

/**
 * Force a sync round-trip with the relay.
 *
 * Strategy:
 * 1. Optionally re-test WebSocket connectivity so the caller knows the relay
 *    is reachable at this exact moment.
 * 2. Snapshot the per-table change counters.
 * 3. Wait `waitMs` for incoming sync messages to settle.
 * 4. Return the diff so the caller knows which tables saw activity.
 */
export async function forceSync(args: { waitMs?: number; reconnect?: boolean }): Promise<unknown> {
  const evolu = getEvolu();
  if (!evolu) {
    return { error: "Evolu not initialized" };
  }

  const waitMs = Math.max(200, Math.min(args.waitMs ?? 3000, 30000));
  const reconnect = args.reconnect ?? true;

  const snapshot = (): Record<string, number> =>
    Object.fromEntries(syncHealth.incomingChangesByTable);

  const before = snapshot();
  const startedAt = Date.now();

  if (reconnect) {
    await testWebSocketConnectivity();
  }

  await new Promise((resolve) => setTimeout(resolve, waitMs));

  const after = snapshot();
  const changedTables: Record<string, number> = {};
  const allTables = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const table of allTables) {
    const delta = (after[table] ?? 0) - (before[table] ?? 0);
    if (delta > 0) changedTables[table] = delta;
  }

  return {
    waitedMs: Date.now() - startedAt,
    reconnected: reconnect,
    wsConnectivity: Object.fromEntries(syncHealth.wsConnectivity),
    changedTables,
    hint:
      Object.keys(changedTables).length > 0
        ? "Incoming changes detected — query the affected tables to read the fresh data."
        : "No change events observed during the wait. Either nothing changed, or changes were updates that don't move row counts — querying tables you suspect of having edits will still return the latest state.",
  };
}

/**
 * Test WebSocket connectivity to relay servers.
 * Opens a WebSocket to each server and checks if the connection is established.
 */
export async function testWebSocketConnectivity(): Promise<Record<string, string>> {
  const results: Record<string, string> = {};

  const tests = RELAY_SERVERS.map(async (url) => {
    try {
      const ws = new WebSocket(url);
      const result = await new Promise<string>((resolve) => {
        const timeout = setTimeout(() => {
          try { ws.close(); } catch {}
          resolve('timeout (5s)');
        }, 5000);

        ws.onopen = () => {
          clearTimeout(timeout);
          ws.close();
          resolve('ok');
        };

        ws.onerror = (err: any) => {
          clearTimeout(timeout);
          try { ws.close(); } catch {}
          resolve(`error: ${err.message || 'unknown'}`);
        };
      });

      results[url] = result;
      syncHealth.wsConnectivity.set(url, result === 'ok' ? 'ok' : 'failed');
    } catch (err) {
      results[url] = `exception: ${err instanceof Error ? err.message : globalThis.String(err)}`;
      syncHealth.wsConnectivity.set(url, 'failed');
    }
  });

  await Promise.all(tests);
  return results;
}

/**
 * Get the Todocko data directory (~/.todocko)
 */
function getTodockoDir(): string {
  const dir = join(homedir(), ".todocko");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Get the database path for the Evolu database
 */
function getDbPath(appOwner: AppOwner): string {
  // v8 names the file after the owner, not after the app alone. Pointing at
  // `${DB_NAME}.db` meant every raw-SQLite helper below operated on the v7
  // database, which is still on disk and no longer read by anything: the
  // mnemonic guard silently answered "no mismatch" for years' worth of boots,
  // and ensureMissingColumns ALTERed a file nobody opens. (TODO-285)
  return join(getTodockoDir(), `${DB_NAME}-${createIdFromString(appOwner.id as string)}.db`);
}


/*
 * `ensureMissingColumns` used to sit here. It opened the database file directly
 * and ALTERed in any column the schema declared but the file lacked, because
 * Evolu's ensureSchema did not always add one and a SELECT of a missing column
 * made loadQuery hang without a word.
 *
 * It cannot work any more and is gone (TODO-448). Evolu 8.24 replaced
 * better-sqlite3 in `@evolu/nodejs` with its own SQLite, which, unlike
 * better-sqlite3, honours the encryption key Evolu passes for a client
 * database. The file on disk is therefore encrypted and no outside reader
 * opens it; an attempt fails with "file is not a database". The upside is that
 * the local copy of every task is no longer sitting on the disk in plaintext.
 *
 * What to watch: if a newly declared column ever makes a query hang again,
 * this is the workaround that used to cover it, and the fix now belongs in
 * Evolu's own schema handling rather than in an ALTER behind its back.
 */

/**
 * Initialize Evolu with the given mnemonic.
 *
 * This creates an Evolu instance that syncs with the Todocko relay servers.
 * Data is decrypted locally using keys derived from the mnemonic.
 *
 * Note: restoreAppOwner() in Evolu is designed for browsers where it calls
 * reloadApp() to restart. In Node.js, we check if the database already has
 * the correct owner and skip restore if it matches.
 */
export async function initEvolu(mnemonic: string): Promise<EvoluInstance | null> {
  // Parse and validate the mnemonic FIRST
  const mnemonicResult = Mnemonic.fromUnknown(mnemonic.trim());
  if (!mnemonicResult.ok) {
    // TODO-90 M7: never log mnemonicResult.error — the Evolu error object carries
    // the rejected value (often a typo of the real phrase). Log only that it failed.
    console.error("Invalid BIP39 mnemonic phrase (validation failed)");
    throw new Error("Invalid BIP39 mnemonic phrase");
  }

  const transports = RELAY_SERVERS.map(url => ({ type: "WebSocket" as const, url }));

  // The owner comes first now: both helpers below need it to know which file
  // v8 will actually open. (TODO-285)
  const appOwnerForChecks = createAppOwner(mnemonicToOwnerSecret(mnemonicResult.value));

  // One process per database, or the second one takes the first one's dbWorker
  // down with it. (TODO-341)
  const dbPath = getDbPath(appOwnerForChecks);
  const lockResult = acquireInstanceLock(dbPath.replace(/\.db$/, ".lock"));
  if (!lockResult.ok) {
    return failInit(lockConflictMessage(lockResult.holder, dbPath));
  }
  registerLockRelease(lockResult.lock);

  // There used to be a belongsToDifferentMnemonic() guard here. It was written
  // for v7, where every mnemonic shared one database file and a switch would
  // have left the previous owner's rows in place. v8 names the file after the
  // owner, so a different mnemonic simply opens a different file and there is
  // nothing to collide with - the check could only ever answer "no". It read
  // `evolu_config.appOwnerMnemonic`, a column v8 does not create, so in
  // practice it threw and its catch returned false on every boot. Removed
  // rather than repaired: a guard that cannot fire is worse than none, because
  // it reads like protection. (TODO-285)

  try {
    // v8 takes the AppOwner as configuration, so the mnemonic is turned into an
    // owner up front. That removes the whole v7 dance below this line:
    // restoreAppOwner triggered a reloadApp, which meant creating the instance
    // without transports, racing the restore against a reload callback and a
    // 3s timeout, and then rebuilding it. None of that is needed now.
    const appOwner = appOwnerForChecks;
    appOwnerForProcess = appOwner;
    projectAppOwnerForProcess = deriveProjectInstanceOwner(mnemonicResult.value);

    // Deps se drží, ne zahazují: nese je `syncState` (TODO-450). Obsah
    // přílohy leží pod vlastním ownerem, který se registruje na vyžádání,
    // a „je ten owner nahraný" se jinak zjistit nedá než od Evolu. Zbytek
    // MCP si vystačí s odhadem času, protože čeká na AppOwnera, který je
    // registrovaný pořád; u shardu by odhad znamenal tichou ztrátu obsahu.
    const appEvoluDeps = createNodeEvoluDeps();
    appSyncStateStore = appEvoluDeps.syncState;
    const run = createRun(appEvoluDeps);
    const created = await run(createEvolu(Schema, {
      appName: AppName.orThrow(DB_NAME),
      appOwner,
      transports,
    }));

    if (!created.ok) {
      return failInit("Failed to create Evolu instance");
    }
    // Local, non-null reference for the rest of setup. The module-level slot
    // is typed nullable, and every use below would otherwise need a `!`.
    const instance = withQueryBuilder(created.value, Schema);
    evoluInstance = instance;

    // No error subscription. v8 dropped `subscribeError`/`getError` from the
    // instance (TODO-265) and the obvious replacement does not work: Evolu's
    // console never emits an error-level entry on the client. Measured, not
    // assumed — an unreachable relay produced 67 console entries and not one
    // error, and a relay answering with malformed bytes produced none either.
    // The `deps.console.error` calls in Protocol.js are on the relay side of
    // the protocol, and a client message that cannot be applied goes quietly
    // into `evolu_message_quarantine`. So the quarantine is what gets
    // reported instead; see getQuarantineCounts. (TODO-266)
    // Attach change trackers so td_force_sync can report per-table activity.
    attachChangeTrackers(instance, Object.keys(Schema));

    // Test WebSocket connectivity to relay servers
    console.error("Testing WebSocket connectivity to relay servers...");
    const wsResults = await testWebSocketConnectivity();
    for (const [url, status] of Object.entries(wsResults)) {
      console.error(`  ${url}: ${status}`);
    }

    const anyConnected = Object.values(wsResults).some(s => s === 'ok');
    if (!anyConnected) {
      console.error("WARNING: Cannot connect to any relay server! Sync will not work.");
    }

    // Fail fast if the dbWorker did not come up. A trivial query is the v8 way
    // to ask: it only resolves once the worker is running. (TODO-265)
    //
    // This used to log and carry on, which is what made the fault invisible.
    // Initialisation ran to the end, set `evoluReady` and printed "ready for
    // queries", so the server answered `initialize` and looked healthy while
    // every single query hung forever. The message went to stderr after the
    // MCP connection was already up, where the host no longer logs it.
    // Rejecting readiness turns 1800s of silence into an immediate, explicit
    // error on the first tool call. (TODO-316)
    {
      const probeStarted = Date.now();
      const probe = instance.createQuery((db) => db.selectFrom("user").select(["id"]).limit(1));
      const dbWorkerAnswers = await Promise.race([
        instance.loadQuery(probe).then(() => true, () => false),
        new Promise<boolean>((res) => setTimeout(() => res(false), DB_WORKER_PROBE_TIMEOUT_MS)),
      ]);
      if (!dbWorkerAnswers) {
        return failInit(
          `Evolu dbWorker never answered (${Date.now() - probeStarted}ms). Every query would hang. ` +
          `Known cause: two MCP processes creating this database at the same time - the loser aborts ` +
          `with "table evolu_version already exists" and its worker stays dead for the life of the ` +
          `process. Reconnect the MCP server to get a working one. (TODO-316)`,
        );
      }
    }

    // Wait for initial sync - use shorter timeout if WS is connected
    const syncWaitMs = anyConnected ? 3000 : 1000;
    console.error(`Evolu created, waiting ${syncWaitMs}ms for initial sync...`);
    setTimeout(() => {
      syncHealth.evoluReady = true;
      console.error("Evolu sync period complete, ready for queries");
      if (evoluReadyResolve) evoluReadyResolve();
    }, syncWaitMs);

    return evoluInstance;
  } catch (error) {
    console.error("Failed to initialize Evolu:", error);
    if (evoluReadyReject) evoluReadyReject(error instanceof Error ? error : new Error(globalThis.String(error)));
    throw error;
  }
}

/** Relaye, se kterými se synchronizuje. Shardy potřebují tytéž. (TODO-450) */
export function getRelayServers(): RelayUrl[] {
  return RELAY_SERVERS;
}

export function getEvolu(): EvoluInstance | null {
  return evoluInstance;
}

// --- Readiness tracking ---

/**
 * Fail initialisation loudly.
 *
 * Every `return null` here used to leave `evoluReadyPromise` pending forever:
 * nothing rejected it, `main()` did not check the return value and printed
 * "Evolu instance created", and the first tool call then awaited a promise that
 * would never settle. The MCP client saw a server that had started and then
 * answered nothing at all, with no error anywhere. (TODO-285)
 */
/**
 * Give the lock back on every way out of the process, so the next start does
 * not have to reason about a stale file. A crash still leaves one behind; that
 * is what the liveness check is for.
 */
let heldLock: HeldLock | null = null;
function registerLockRelease(lock: HeldLock): void {
  heldLock = lock;
  const release = () => {
    heldLock?.release();
    heldLock = null;
  };
  process.once("exit", release);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      release();
      process.exit(0);
    });
  }
}

function failInit(message: string): null {
  console.error(message);
  if (evoluReadyReject) evoluReadyReject(new Error(message));
  return null;
}

let evoluReadyResolve: (() => void) | null = null;
let evoluReadyReject: ((err: Error) => void) | null = null;
const evoluReadyPromise = new Promise<void>((resolve, reject) => {
  evoluReadyResolve = resolve;
  evoluReadyReject = reject;
});
// Every tool call awaits this promise and handles the rejection, but a process
// that is never asked for anything would otherwise die on an unhandled
// rejection instead of sitting there with a clear reason. (TODO-316)
void evoluReadyPromise.catch(() => {});

/**
 * Wait for Evolu to be fully initialized and synced.
 * Tool calls should await this before accessing data.
 */
export function waitForEvolu(): Promise<void> {
  return evoluReadyPromise;
}

// Helper to convert SQLite boolean
export const SQLITE_TRUE = 1 as unknown as SqliteBoolean;
export const SQLITE_FALSE = null;

// --- Shared Projects Support ---

import { createSharedOwner, type SharedOwner, type OwnerSecret, type OwnerId } from "@evolu/common";

let projectEvoluInstance: EvoluInstance | null = null;
const PROJECT_DB_NAME = INSTANCE_SUFFIX ? `todocko-shared-${INSTANCE_SUFFIX}` : "todocko-shared";

// Cache for SharedOwners
const sharedOwnersCache = new Map<string, SharedOwner>();

/**
 * Initialize the project Evolu instance for shared projects
 */
export async function initProjectEvolu(): Promise<EvoluInstance | null> {
  if (projectEvoluInstance) return projectEvoluInstance;

  console.error("Initializing project Evolu for shared projects...");

  const appOwner = projectAppOwnerForProcess;
  if (!appOwner) {
    console.error("Cannot init project Evolu before the app owner is known");
    return null;
  }

  const run = createRun(createNodeEvoluDeps());
  const created = await run(createEvolu(ProjectSchema, {
    appName: AppName.orThrow(PROJECT_DB_NAME),
    appOwner,
    // No transports at instance level: this owner has nothing of its own to
    // sync. Every shared project brings its own through useSharedOwner(), and
    // subscribing this owner to the relay is what pulled the user's
    // AppOwnerSchema messages in to be quarantined. (TODO-267)
    transports: [],
  }));
  if (!created.ok) {
    console.error("Failed to create the shared-project Evolu instance");
    return null;
  }
  projectEvoluInstance = withQueryBuilder(created.value, ProjectSchema);

  console.error("Project Evolu created, syncing in background...");
  return projectEvoluInstance;
}

export function getProjectEvolu(): EvoluInstance | null {
  return projectEvoluInstance;
}

/**
 * Decode OwnerSecret from base64 string
 */
export function decodeOwnerSecret(encoded: string): OwnerSecret {
  // Called with whatever the MCP client sent. A missing `ownerSecret` used to
  // reach `Buffer.from` and surface as "The first argument must be of type
  // string or an instance of Buffer...", which says nothing about the argument
  // the caller actually forgot.
  if (typeof encoded !== "string" || encoded.length === 0) {
    throw new Error("ownerSecret is required (base64 string from projectRef)");
  }
  const binary = Buffer.from(encoded, "base64");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary[i]!;
  }
  return bytes as unknown as OwnerSecret;
}

/**
 * Get or create a SharedOwner for a project
 */
export function getSharedOwner(ownerId: string, ownerSecretBase64: string): SharedOwner {
  // Derived every time, not only on a cache miss.
  //
  // The mismatch check below existed since TODO-206, but it sat inside the miss
  // branch: after one successful call for an ownerId, any string at all passed
  // as the secret, because the cached owner was returned without the argument
  // being read. The check that exists to catch a wrong secret stopped looking
  // at the secret. Deriving is cheap next to the query that follows.
  // (TODO-285)
  const ownerSecret = decodeOwnerSecret(ownerSecretBase64);
  const derived = createSharedOwner(ownerSecret);
  // A project whose write key has been rotated no longer accepts the derived
  // one, so writing with it would be refused by the relay on every message
  // while every local mutation still reported success. (TODO-268)
  const rotated = sharedWriteKeys.get(ownerId);
  const sharedOwner = rotated
    ? ({ ...derived, writeKey: rotated } as SharedOwner)
    : derived;

  // The owner id is derived from the secret, so a mismatch means the caller
  // paired the wrong secret with this ownerId. Without this check the write
  // silently lands in whichever partition the SECRET points at — either
  // another project, or a phantom owner nobody can ever read back. Reads look
  // equally plausible, so the caller never learns. (TODO-206)
  if ((sharedOwner.id as string) !== ownerId) {
    throw new Error(
      `ownerSecret does not match sharedOwnerId (derived ${sharedOwner.id as string}, expected ${ownerId})`,
    );
  }

  // Kept so useOwner()/stopUsingSharedOwner() still see one object per owner:
  // the reference identity matters to Evolu, the derivation does not.
  const cached = sharedOwnersCache.get(ownerId);
  if (cached) return cached;
  sharedOwnersCache.set(ownerId, sharedOwner);
  return sharedOwner;
}

/**
 * Rotated write keys of shared projects, by owner id (TODO-268).
 *
 * The app can ask the relay to accept a different write key than the one
 * derived from `ownerSecret`, which is how it takes writing away from a member
 * it removed. Everyone still in the project stores the new key in
 * `projectRef.writeKey`, and that column reaches this process through the same
 * AppOwner sync as the rest of the references.
 *
 * Without this the MCP would keep sending the derived key after a rotation.
 * Every mutation would still report success, the relay would refuse every one
 * of them, and nothing would say so.
 */
const sharedWriteKeys = new Map<string, Uint8Array>();

function decodeWriteKey(encoded: string): Uint8Array | null {
  const bytes = new Uint8Array(Buffer.from(encoded, "base64url"));
  // Evolu's key is sixteen bytes. Anything else would be accepted here and
  // refused by the relay on every write, which reads as a sync outage.
  return bytes.length === 16 ? bytes : null;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/**
 * Re-read the rotated keys and apply any that changed.
 *
 * An owner already registered for sync is re-registered rather than left
 * alone: Evolu keeps one registration per call and picks between duplicates by
 * map iteration order, so the old one has to go first.
 *
 * Returns how many keys changed.
 */
export async function refreshSharedWriteKeys(): Promise<number> {
  const evolu = getEvolu();
  if (!evolu) return 0;
  let rows: Array<Record<string, unknown>>;
  try {
    const query = evolu.createQuery((db: any) =>
      db
        .selectFrom("projectRef")
        .select(["sharedOwnerId", "ownerSecret", "writeKey"])
        .where("isDeleted", "is not", SQLITE_TRUE),
    );
    rows = (await evolu.loadQuery(query)) as Array<Record<string, unknown>>;
  } catch (error) {
    console.error("Could not read rotated write keys:", error);
    return 0;
  }

  let changed = 0;
  for (const row of rows) {
    const ownerId = row.sharedOwnerId as string | null;
    const ownerSecret = row.ownerSecret as string | null;
    const encoded = row.writeKey as string | null;
    if (!ownerId || !ownerSecret) continue;
    const key = encoded ? decodeWriteKey(encoded) : null;
    const current = sharedWriteKeys.get(ownerId) ?? null;
    if (key && current && sameBytes(key, current)) continue;
    if (!key && !current) continue;

    if (key) sharedWriteKeys.set(ownerId, key);
    else sharedWriteKeys.delete(ownerId);
    changed++;

    // The cached owner froze the old key into a plain object when it was
    // derived, and a running registration holds that object. The registration
    // is swapped under its users, who go on being counted.
    sharedOwnersCache.delete(ownerId);
    const inUse = sharedOwnersInUse.get(ownerId);
    const projectEvolu = getProjectEvolu();
    if (inUse && projectEvolu) {
      inUse.unuse();
      inUse.unuse = registerSharedOwner(projectEvolu, getSharedOwner(ownerId, ownerSecret));
    }
  }
  if (changed > 0) console.error(`Applied ${changed} rotated write keys`);
  return changed;
}

/**
 * How often to look for a rotation the app has made since this process started.
 *
 * A rotation is rare and never urgent: until the key is picked up, writes to
 * that one shared project are refused and the local rows wait. A minute keeps
 * the query off the hot path while bounding how long that lasts.
 */
const WRITE_KEY_REFRESH_MS = 60_000;
let writeKeyRefreshTimer: NodeJS.Timeout | null = null;

export function startWriteKeyRefresh(): void {
  if (writeKeyRefreshTimer) return;
  void refreshSharedWriteKeys();
  writeKeyRefreshTimer = setInterval(() => {
    void refreshSharedWriteKeys();
  }, WRITE_KEY_REFRESH_MS);
  writeKeyRefreshTimer.unref?.();
}

export function stopWriteKeyRefresh(): void {
  if (!writeKeyRefreshTimer) return;
  clearInterval(writeKeyRefreshTimer);
  writeKeyRefreshTimer = null;
}

/** Tests only. */
export function __setSharedWriteKeyForTests(ownerId: string, key: Uint8Array | null): void {
  if (key) sharedWriteKeys.set(ownerId, key);
  else sharedWriteKeys.delete(ownerId);
  sharedOwnersCache.delete(ownerId);
}

/**
 * Handles returned by `useOwner`, one per shared owner currently in use.
 *
 * v8 changed both halves of this API. `useOwner` takes the transports array
 * itself, not `{ transports }` — an object passed there is truthy but not an
 * array, so it fails `assertNonEmptyReadonlyArray` with the confusing
 * "requires explicit non-empty transports" — and unsubscribing is done by
 * calling the returned `UnuseOwner`, not by re-registering with an empty
 * array, which now trips the same assert.
 */
const sharedOwnersInUse = new Map<string, { users: number; unuse: () => void }>();

/**
 * Use a SharedOwner to access a project's data.
 *
 * One registration per owner, however many calls want it, because v8 keeps a
 * separate one per `useOwner`. The calls are counted: with a plain "is it
 * registered" the first of two parallel calls to finish took the registration
 * away from the other, whose write then answered success and stayed on this
 * machine until some later call opened the project again. (TODO-563)
 *
 * So every call here needs its `stopUsingSharedOwner`, in a `finally`.
 */
export function useSharedOwner(sharedOwner: SharedOwner): void {
  const evolu = getProjectEvolu();
  if (!evolu) {
    throw new Error("Project Evolu not initialized");
  }

  const ownerId = sharedOwner.id as string;
  const inUse = sharedOwnersInUse.get(ownerId);
  if (inUse) {
    inUse.users++;
    return;
  }
  sharedOwnersInUse.set(ownerId, { users: 1, unuse: registerSharedOwner(evolu, sharedOwner) });
}

function registerSharedOwner(evolu: NonNullable<ReturnType<typeof getProjectEvolu>>, sharedOwner: SharedOwner): () => void {
  // `useOwner` wants owner-scoped transports, which is also what the relay
  // authenticates on. The plain `{ type, url }` shape only type-checked while
  // the instance was `any`. (TODO-265)
  const transports = RELAY_SERVERS.map((url) =>
    createOwnerWebSocketTransport({ url, ownerId: sharedOwner.id }),
  ) as unknown as readonly [OwnerWebSocketTransport, ...OwnerWebSocketTransport[]];
  return evolu.useOwner(sharedOwner, { transports });
}

/**
 * Stop using a SharedOwner. The last user takes the registration away.
 *
 * The handle is dropped before it is called, because v8 asserts an
 * `UnuseOwner` runs at most once.
 */
export function stopUsingSharedOwner(sharedOwner: SharedOwner): void {
  const ownerId = sharedOwner.id as string;
  const inUse = sharedOwnersInUse.get(ownerId);
  if (!inUse || --inUse.users > 0) return;
  sharedOwnersInUse.delete(ownerId);
  inUse.unuse();
}
