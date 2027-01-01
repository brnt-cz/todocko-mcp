import { localDay } from "../utils/localDay.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { joinChunks, splitIntoChunks } from "./attachmentChunks.js";
import { onMarkedDone, applyDoneOutcome } from "../utils/recurrenceTransition.js";
import { TRACKED_TASK_FIELDS } from "../utils/activityLog.js";
import { memberChangeRefusal } from "../permissions.js";
import { NonEmptyTrimmedString100, NonEmptyTrimmedString1000, Int, String as EvoluString } from "@evolu/common";
import {
  SQLITE_TRUE,
  type TaskId,
  type ProjectId,
  type UserId,
  type DeploymentStageId,
  type RepositoryLinkId,
  type TaskLinkId,
  type ProjectMemberId,
  type ProjectNoteId,
  type NoteAttachmentId,
  type WorklogId,
  type ChecklistItemId,
  type TaskCommentId,
  type AttachmentId,
  type TagId,
  type TaskTagId,
  type EvoluInstance,
  getProjectEvolu,
  getSharedOwner,
  useSharedOwner,
  stopUsingSharedOwner,
  getAppOwnerId,
} from "../evolu.js";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { basename, dirname } from "path";
import { lookup } from "mime-types";
import { safeLoadQuery, sanitizeAttachmentFilename, effectiveCreatedAt, recurrenceDayValue, resolveCompletedAt, type CopiedTask, type MoveWithinInstance, type SharedProjectRefLite, assertValidParent, assertWorklogDuration } from "./pure.js";
import { resolveSharedOwner, loadSharedProjectRef, logSharedActivity, logSharedTaskChanges, logSharedProjectChanges, OWNER_SECRET_DESCRIPTION } from "./sharedAccess.js";
import { loadOwnerSideRecords, recordMemberGrant } from "./ownerGrants.js";
import { resolveVerifiedPermission, effectivePermission } from "../memberVerification.js";
import { assertTierFeature, readAccountTier } from "./tierWarning.js";
import { codeForRestoredTask, deleteTaskRows, planDeletion, readTrashState, restoreTaskRows, SUBTASKS_PROPERTY, type DeletionPlan, type SubtaskChoice, type WriteRow } from "./taskCascade.js";
import { tierAttachmentRefusal, tierFeatureRefusal, type TierFeature } from "./pure.js";
import { createMutationWaiter, assertMutation, assertMaxLength, RichTextString, MAX_RICH_TEXT_LENGTH, resolveDownloadPath, resolveUploadPath, assertAttachmentSize, topPositionForNewTask, defaultTagIdsForProject, assertRowExists, assertValidProjectCode, nextTaskCode, assertTaskCodeForProject, withTaskCodeLock, pickSharedProjectRow } from "./helpers.js";

export const sharedTools: Tool[] = [
  {
    name: "td_list_shared_projects",
    description: "List all shared projects the user has access to. Returns project references with owner info and your permission (read/write/admin). The owner secret is not returned: pass only sharedOwnerId to the other shared tools.",
    inputSchema: {
      type: "object",
      properties: {
        includeArchived: {
          type: "boolean",
          description: "Include archived projects (default: false)",
        },
      },
    },
  },
  {
    name: "td_list_shared_tasks",
    description: "List tasks from a shared project. Requires sharedOwnerId from td_list_shared_projects.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: {
          type: "string",
          description: "SharedOwner ID from projectRef (required)",
        },
        ownerSecret: {
          type: "string",
          description: OWNER_SECRET_DESCRIPTION,
        },
        status: {
          type: "string",
          enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"],
          description: "Filter by status",
        },
        limit: {
          type: "number",
          description: "Maximum number of tasks to return (default: 50)",
        },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_list_shared_deployment_stages",
    description: "List deployment stages for a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: {
          type: "string",
          description: "SharedOwner ID from projectRef (required)",
        },
        ownerSecret: {
          type: "string",
          description: OWNER_SECRET_DESCRIPTION,
        },
      },
      required: ["sharedOwnerId"],
    },
  },
  // --- Project tags in shared projects (TODO-235) ---
  //
  // The app has had these since TODO-227; this server only knew about tags in
  // the app instance, so a shared project's tags were invisible to it.
  {
    name: "td_list_shared_tags",
    description: "List project tags in a shared project. Returns isDefault: those tags are applied to every task newly created in the project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        unassignedOnly: { type: "boolean", description: "Only tags not tied to a project" },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_create_shared_tag",
    description: "Create a project tag in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        projectId: { type: "string", description: "Project ID inside the shared owner (required)" },
        name: { type: "string", description: "Tag name (required)" },
        color: { type: "string", description: "Hex color (default: '#6b7280')" },
        isDefault: {
          type: "boolean",
          description: "Apply this tag to every task newly created in the project (TODO-239). Existing tasks are untouched.",
        },
      },
      required: ["sharedOwnerId", "projectId", "name"],
    },
  },
  {
    name: "td_update_shared_tag",
    description: "Rename a project tag, change its color, or mark it default for new tasks in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Tag ID (required)" },
        name: { type: "string", description: "New name" },
        color: { type: "string", description: "New hex color" },
        isDefault: {
          type: "boolean",
          description: "Apply this tag to every task newly created in the project (TODO-239). Existing tasks are untouched.",
        },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_tag",
    description: "Delete a project tag in a shared project (soft delete)",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Tag ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_add_shared_tag_to_task",
    description: "Assign a project tag to a task in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
        tagId: { type: "string", description: "Tag ID (required)" },
      },
      required: ["sharedOwnerId", "taskId", "tagId"],
    },
  },
  {
    name: "td_remove_shared_tag_from_task",
    description: "Remove a project tag from a task in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
        tagId: { type: "string", description: "Tag ID (required)" },
      },
      required: ["sharedOwnerId", "taskId", "tagId"],
    },
  },
  {
    name: "td_update_shared_task",
    description: "Update a task in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: {
          type: "string",
          description: "SharedOwner ID from projectRef (required)",
        },
        ownerSecret: {
          type: "string",
          description: OWNER_SECRET_DESCRIPTION,
        },
        id: {
          type: "string",
          description: "Task ID (required)",
        },
        name: {
          type: "string",
          description: "Human-readable task name/summary",
        },
        status: {
          type: "string",
          enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"],
          description: "Task status",
        },
        priority: {
          type: "string",
          enum: ["low", "medium", "high", "urgent"],
          description: "Task priority",
        },
        isOnProduction: {
          type: "boolean",
          description: "Set production badge",
        },
        description: {
          type: "string",
          description: "Task description (HTML supported)",
        },
        deadline: {
          type: "string",
          description: "Deadline in ISO format, or null to clear",
        },
        scheduledDate: {
          type: "string",
          description: "Scheduled date (YYYY-MM-DD), or null to clear",
        },
        assigneeId: {
          type: "string",
          description: "User ID to assign, or null to unassign",
        },
        estimate: {
          type: "number",
          description: "Time estimate in minutes",
        },
        isBlocked: {
          type: "boolean",
          description: "Set blocked status",
        },
        blockedReason: {
          type: "string",
          description: "Reason for being blocked",
        },
        deploymentStageId: {
          type: "string",
          description: "Deployment stage ID, or null to clear",
        },
        recurrenceType: {
          type: "string",
          enum: ["none", "daily", "weekly", "monthly", "yearly", "custom"],
          description: "Recurrence type",
        },
        recurrenceInterval: {
          type: "number",
          description: "Recurrence interval (e.g., every 2 weeks)",
        },
        recurrenceEndDate: {
          type: "string",
          description: "Recurrence end date (ISO format), or null to clear",
        },
        recurrenceDay: {
          type: "string",
          description: "Recurrence day: for weekly=1-7 (Mon-Sun ISO), for monthly=1-31 (day of month) or 0 (last day), or null to clear",
        },
        sprintNumber: {
          type: "number",
          description: "Sprint number for the task, or null to clear",
        },
        parentTaskId: {
          type: "string",
          description: "Parent task ID, or null to detach from parent",
        },
        completedAt: {
          type: "string",
          description:
            "Completion timestamp, or null to clear it. Normally left out: it follows the status by itself. " +
            "Pass it when backfilling an import, where the real completion time is known.",
        },
        isDeleted: {
          type: "boolean",
          description: "Soft-delete flag. True moves the task to the bin with everything that belongs to it, false restores it and them; a restored task gets a new code.",
        },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_create_shared_task",
    description: "Create a task in a shared project. Requires sharedOwnerId from td_list_shared_projects; ownerSecret is not needed. The task code is auto-generated from the project code unless 'code' is provided.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        projectId: { type: "string", description: "Project ID within the shared project (required)" },
        name: { type: "string", description: "Human-readable task name/summary" },
        description: { type: "string", description: "Task description (HTML supported)" },
        status: { type: "string", enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"], description: "Task status (default: todo)" },
        priority: { type: "string", enum: ["low", "medium", "high", "urgent"], description: "Task priority (default: medium)" },
        deadline: { type: "string", description: "Deadline in ISO format" },
        scheduledDate: { type: "string", description: "Scheduled date (YYYY-MM-DD)" },
        assigneeId: { type: "string", description: "User ID to assign" },
        estimate: { type: "number", description: "Time estimate in minutes" },
        isOnProduction: { type: "boolean", description: "Set production badge" },
        recurrenceType: { type: "string", enum: ["none", "daily", "weekly", "monthly", "yearly", "custom"], description: "Recurrence type" },
        recurrenceInterval: { type: "number", description: "Recurrence interval (e.g., every 2 weeks)" },
        recurrenceEndDate: { type: "string", description: "Recurrence end date (ISO format)" },
        recurrenceDay: { type: "string", description: "Recurrence day: weekly=1-7 (Mon-Sun), monthly=1-31 or 0 (last day)" },
        sprintNumber: { type: "number", description: "Sprint number" },
        parentTaskId: { type: "string", description: "Parent task ID to create this as a sub-task" },
        code: { type: "string", description: "Override auto-generated task code (e.g., 'PROJ-12'). Must match the project code format." },
        isBlocked: {
          type: "boolean",
          description: "Set blocked status",
        },
        blockedReason: {
          type: "string",
          description: "Reason for being blocked",
        },
        completedAt: { type: "string", description: "ISO timestamp for when the task was completed (only meaningful when status='done')" },
      },
      required: ["sharedOwnerId", "projectId"],
    },
  },
  {
    name: "td_delete_shared_task",
    description: "Soft-delete a task in a shared project (cascades to its checklist items and comments). Requires sharedOwnerId from td_list_shared_projects; ownerSecret is not needed.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Task ID (required)" },
        subtasks: SUBTASKS_PROPERTY,
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_list_shared_worklogs",
    description: "List worklogs for a task in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_add_shared_worklog",
    description: "Add a worklog to a task in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
        durationMinutes: { type: "number", description: "Duration in minutes (required)" },
        description: { type: "string", description: "Description of work done" },
        loggedAt: { type: "string", description: "Date when work was done (YYYY-MM-DD, default: today)" },
        userId: { type: "string", description: "User ID who did the work (optional)" },
      },
      required: ["sharedOwnerId", "taskId", "durationMinutes"],
    },
  },
  {
    name: "td_delete_shared_worklog",
    description: "Soft-delete a worklog in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Worklog ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_list_shared_checklist_items",
    description: "List checklist items for a task in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_create_shared_checklist_item",
    description: "Create a checklist item on a task in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
        title: { type: "string", description: "Checklist item text (required)" },
        isChecked: { type: "boolean", description: "Create it already ticked (default: false)" },
        position: { type: "number", description: "Position (default: appended to the end)" },
      },
      required: ["sharedOwnerId", "taskId", "title"],
    },
  },
  {
    name: "td_update_shared_checklist_item",
    description: "Update a checklist item in a shared project (toggle done, rename, reorder).",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Checklist item ID (required)" },
        title: { type: "string", description: "New text" },
        isChecked: { type: "boolean", description: "Checked state" },
        position: { type: "number", description: "New position" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_checklist_item",
    description: "Soft-delete a checklist item in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Checklist item ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_list_shared_task_comments",
    description: "List comments for a task in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_create_shared_task_comment",
    description: "Add a comment to a task in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
        content: { type: "string", description: "Comment content, HTML supported (required)" },
        userId: { type: "string", description: "AppOwner OwnerId of the author (optional)" },
      },
      required: ["sharedOwnerId", "taskId", "content"],
    },
  },
  {
    name: "td_update_shared_task_comment",
    description: "Update a comment in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Comment ID (required)" },
        content: { type: "string", description: "New comment content (required)" },
      },
      required: ["sharedOwnerId", "id", "content"],
    },
  },
  {
    name: "td_delete_shared_task_comment",
    description: "Soft-delete a comment in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Comment ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_create_shared_deployment_stage",
    description: "Create a deployment stage in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: {
          type: "string",
          description: "SharedOwner ID from projectRef (required)",
        },
        ownerSecret: {
          type: "string",
          description: OWNER_SECRET_DESCRIPTION,
        },
        projectId: {
          type: "string",
          description: "Project ID within the shared owner (required)",
        },
        name: {
          type: "string",
          description: "Stage name (e.g., 'Test', 'Stage', 'Prod') (required)",
        },
        color: {
          type: "string",
          description: "Hex color for badge (e.g., '#22c55e')",
        },
        position: {
          type: "number",
          description: "Order position (default: 0)",
        },
      },
      required: ["sharedOwnerId", "projectId", "name"],
    },
  },
  {
    name: "td_list_shared_repository_links",
    description: "List repository links for a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: {
          type: "string",
          description: "SharedOwner ID from projectRef (required)",
        },
        ownerSecret: {
          type: "string",
          description: OWNER_SECRET_DESCRIPTION,
        },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_create_shared_repository_link",
    description: "Create a repository link in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: {
          type: "string",
          description: "SharedOwner ID from projectRef (required)",
        },
        ownerSecret: {
          type: "string",
          description: OWNER_SECRET_DESCRIPTION,
        },
        projectId: {
          type: "string",
          description: "Project ID within the shared owner (required)",
        },
        type: {
          type: "string",
          enum: ["github", "gitlab", "bitbucket", "azure", "custom"],
          description: "Repository type (default: 'github')",
        },
        url: {
          type: "string",
          description: "Repository URL (required)",
        },
        label: {
          type: "string",
          description: "Optional label (e.g., 'Frontend', 'API')",
        },
      },
      required: ["sharedOwnerId", "projectId", "url"],
    },
  },
  {
    name: "td_update_shared_repository_link",
    description: "Update a repository link in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Repository link ID (required)" },
        type: { type: "string", enum: ["github", "gitlab", "bitbucket", "azure", "custom"], description: "Repository type" },
        url: { type: "string", description: "Repository URL" },
        label: { type: "string", description: "Label, or empty string to clear" },
        position: { type: "number", description: "Order position" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_repository_link",
    description: "Soft-delete a repository link in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Repository link ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_update_shared_deployment_stage",
    description: "Update a deployment stage in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Deployment stage ID (required)" },
        name: { type: "string", description: "Stage name" },
        color: { type: "string", description: "Hex color for badge" },
        position: { type: "number", description: "Order position" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_deployment_stage",
    description: "Soft-delete a deployment stage in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Deployment stage ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_update_shared_project",
    description: "Update a shared project (owner or admin only): name, code (A-Z and 0-9 only), colour, archive, hide from filters, member auto-approval, delete/restore. Finds the project owned by the given sharedOwnerId, so it takes no project id.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        name: { type: "string", description: "New project name" },
        code: { type: "string", description: "New project code, or null to clear" },
        color: { type: "string", description: "New project colour, e.g. '#6366f1'" },
        isArchived: { type: "boolean", description: "Archive / unarchive the project" },
        isHiddenFromFilters: { type: "boolean", description: "Hide the project from filters" },
        autoApproveMembers: { type: "boolean", description: "Approve joining members automatically" },
        isDeleted: {
          type: "boolean",
          description:
            "Set false to restore the shared project from the Trash. Mirrors td_update_project; " +
            "the parity test caught this missing when the personal side gained it.",
        },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_upload_shared_attachment",
    description: "Upload a file attachment to a task in a shared project. Provide either filePath or base64 content.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
        filePath: { type: "string", description: "Absolute path to the file to upload (or use content)" },
        content: { type: "string", description: "Base64-encoded file content (or use filePath)" },
        filename: { type: "string", description: "File name (required when using content)" },
        mimeType: { type: "string", description: "MIME type (auto-detected from filename if omitted)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_list_shared_attachments",
    description: "List file attachments of a task in a shared project (metadata only, no data).",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_download_shared_attachment",
    description: "Download a task attachment from a shared project. Returns base64 data, or writes to savePath if provided.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Attachment ID (required)" },
        savePath: { type: "string", description: "Path to write the file to (optional), RELATIVE to ~/Downloads (or TODOCKO_DOWNLOAD_DIR); escapes are rejected" },
        overwrite: { type: "boolean", description: "Replace the file if savePath already exists. Default false: a download never destroys a file unasked (TODO-441)." },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_attachment",
    description: "Soft-delete a task attachment in a shared project.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Attachment ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_list_shared_members",
    description:
      "List members of a shared project (name, permission, kicked/blocked state, isPending = waiting for approval). " +
      "`permission` is what the member claims. When you own the project, each member also carries " +
      "`verifiedPermission` (what you granted, null if you have no record of them) and `effectivePermission`, " +
      "the lower of the two, which is what decides whether they hold the write key.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        projectId: { type: "string", description: "Filter by project ID within the shared owner (optional)" },
        includeKicked: { type: "boolean", description: "Include kicked members (default: false)" },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_update_shared_member",
    description: "Update a shared project member (owner or admin only). Allowed: change permission between write and admin, approve a pending join (isPending: false with isBlocked: false) or unblock a writer, the last two only while the project has no rotated write key. Refused, because the app must rotate the write key for them: block, kick, reject, downgrade to read; do those in the Todocko app. A permission set by the project owner is also recorded as the owner's grant, which is what actually hands out the write key; an admin who does not own the project can only change the member's claim, and the owner still has to confirm it in the app.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "ProjectMember ID (required)" },
        permission: { type: "string", enum: ["admin", "write", "read"], description: "New permission level" },
        isBlocked: { type: "boolean", description: "Block (true) or unblock (false) the member's access" },
        isKicked: { type: "boolean", description: "Kick (true) the member from the project" },
        isPending: { type: "boolean", description: "false resolves an approval request (TODO-332); pair with isBlocked to approve (false) or reject (true)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_upload_shared_note_attachment",
    description: "Upload an attachment to a note in a shared project. Provide either a file path or base64-encoded content.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        noteId: { type: "string", description: "Shared project note ID (required)" },
        filePath: { type: "string", description: "Path to the file to upload (mutually exclusive with content)" },
        content: { type: "string", description: "Base64-encoded file content (mutually exclusive with filePath)" },
        filename: { type: "string", description: "Filename (required with content, optional for filePath)" },
        mimeType: { type: "string", description: "MIME type (optional - auto-detected from filename)" },
      },
      required: ["sharedOwnerId", "noteId"],
    },
  },
  {
    name: "td_list_shared_note_attachments",
    description: "List attachments of a note in a shared project",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        noteId: { type: "string", description: "Shared project note ID (required)" },
      },
      required: ["sharedOwnerId", "noteId"],
    },
  },
  {
    name: "td_download_shared_note_attachment",
    description: "Download a shared note attachment by ID. Returns base64 content, or saves to a file if savePath is given.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Note attachment ID (required)" },
        savePath: { type: "string", description: "Optional path to save the file to disk, RELATIVE to ~/Downloads (or TODOCKO_DOWNLOAD_DIR); escapes are rejected" },
        overwrite: { type: "boolean", description: "Replace the file if savePath already exists. Default false: a download never destroys a file unasked (TODO-441)." },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_delete_shared_note_attachment",
    description: "Delete a shared note attachment (soft delete)",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Note attachment ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_get_shared_task",
    description: "Get one task in a shared project by ID or code, with its worklog total, checklist and comment counts. The shared counterpart of td_get_task.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Task ID (either id or code is required)" },
        code: { type: "string", description: "Task code, e.g. 'PROJ-12' (either id or code is required)" },
      },
      required: ["sharedOwnerId"],
    },
  },
  {
    name: "td_list_shared_task_tags",
    description: "List the tags on a task in a shared project. The shared counterpart of td_list_task_tags.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_bulk_update_shared_tasks",
    description: "Update several tasks in a shared project at once. The shared counterpart of td_bulk_update_tasks.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskIds: { type: "array", items: { type: "string" }, description: "Task IDs to update (required)" },
        status: { type: "string", description: "New status for all of them", enum: ["backlog", "todo", "in_progress", "review", "done", "recurring"] },
        priority: { type: "string", description: "New priority for all of them", enum: ["low", "medium", "high", "urgent"] },
        assigneeId: { type: "string", description: "Assignee user ID, or null to unassign" },
        deploymentStageId: { type: "string", description: "Deployment stage ID, or null to clear" },
        sprintNumber: { type: "number", description: "Sprint number, or null to clear" },
      },
      required: ["sharedOwnerId", "taskIds"],
    },
  },
  {
    name: "td_bulk_delete_shared_tasks",
    description: "Soft-delete several tasks in a shared project at once, cascading their checklist items and comments. The shared counterpart of td_bulk_delete_tasks.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskIds: { type: "array", items: { type: "string" }, description: "Task IDs to delete (required)" },
        subtasks: SUBTASKS_PROPERTY,
      },
      required: ["sharedOwnerId", "taskIds"],
    },
  },
  {
    name: "td_update_shared_worklog",
    description: "Update a worklog in a shared project. The shared counterpart of td_update_worklog.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Worklog ID (required)" },
        durationMinutes: { type: "number", description: "New duration in minutes" },
        description: { type: "string", description: "New description, or null to clear" },
        loggedAt: { type: "string", description: "New date the work was done (YYYY-MM-DD)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
  {
    name: "td_list_shared_activity_log",
    description: "List activity log entries for a shared project. Read-only. The shared counterpart of td_list_activity_log.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Filter by task ID" },
        actorId: { type: "string", description: "Filter by actor (user who made the change)" },
        action: { type: "string", description: "Filter by action type (e.g., 'created', 'updated', 'deleted')" },
        entityType: { type: "string", description: "Filter by entity type (e.g., 'task', 'comment', 'worklog')" },
        from: { type: "string", description: "Only entries on/after this ISO date/datetime (inclusive)" },
        to: { type: "string", description: "Only entries on/before this ISO date/datetime (inclusive)" },
        limit: { type: "number", description: "Maximum results (default: 50)" },
      },
      required: ["sharedOwnerId"],
    },
  },
  /*
   * Vazby mezi úkoly ve sdílených projektech. (TODO-415)
   *
   * `ProjectSchema.taskLink` existovalo od začátku, nástroje ne, takže vazby
   * blokuje a souvisí ve sdíleném projektu nešly z MCP ani přečíst, ani
   * založit. Byla to jediná skupina funkcí, kde sdílená strana chyběla celá.
   */
  {
    name: "td_list_shared_task_links",
    description:
      "List dependency/blocking links for a task in a shared project. Returns both outgoing " +
      "(this task blocks) and incoming (blocked by) links. Requires sharedOwnerId from td_list_shared_projects.",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        taskId: { type: "string", description: "Task ID (required)" },
      },
      required: ["sharedOwnerId", "taskId"],
    },
  },
  {
    name: "td_create_shared_task_link",
    description: "Create a dependency link between two tasks in a shared project (source blocks target)",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        sourceTaskId: { type: "string", description: "Source task ID, the blocker (required)" },
        targetTaskId: { type: "string", description: "Target task ID, the blocked one (required)" },
        // The same list as the personal tool. Without it any text was stored as
        // a type, and the app shows such a link nowhere. (TODO-112)
        linkType: {
          type: "string",
          enum: ["blocks", "explicit", "mention", "relates", "duplicate"],
          description: "Link type, as in td_create_task_link (default: 'blocks')",
        },
      },
      required: ["sharedOwnerId", "sourceTaskId", "targetTaskId"],
    },
  },
  {
    name: "td_delete_shared_task_link",
    description: "Delete a dependency link in a shared project (soft delete)",
    inputSchema: {
      type: "object",
      properties: {
        sharedOwnerId: { type: "string", description: "SharedOwner ID from projectRef (required)" },
        ownerSecret: { type: "string", description: OWNER_SECRET_DESCRIPTION },
        id: { type: "string", description: "Task link ID (required)" },
      },
      required: ["sharedOwnerId", "id"],
    },
  },
];

export async function handleSharedTool(
  name: string,
  args: Record<string, unknown>,
  evolu: EvoluInstance
): Promise<unknown> {
  switch (name) {
    case "td_list_shared_projects":
      return listSharedProjects(evolu, args as { includeArchived?: boolean });
    case "td_list_shared_tasks":
      return listSharedTasks(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        status?: string;
        limit?: number;
      });
    case "td_list_shared_deployment_stages":
      return listSharedDeploymentStages(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
      });
    case "td_update_shared_task":
      return updateSharedTask(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id: string;
        name?: string;
        description?: string;
        status?: string;
        priority?: string;
        deadline?: string | null;
        scheduledDate?: string | null;
        assigneeId?: string | null;
        estimate?: number;
        isBlocked?: boolean;
        blockedReason?: string;
        isOnProduction?: boolean;
        deploymentStageId?: string | null;
        recurrenceType?: string;
        recurrenceInterval?: number;
        recurrenceEndDate?: string | null;
        recurrenceDay?: string | null;
        sprintNumber?: number | null;
        parentTaskId?: string | null;
        isDeleted?: boolean;
      });
    case "td_create_shared_task":
      return createSharedTask(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        projectId: string;
        name?: string;
        description?: string;
        status?: string;
        priority?: string;
        deadline?: string;
        scheduledDate?: string;
        assigneeId?: string;
        estimate?: number;
        isOnProduction?: boolean;
        recurrenceType?: string;
        recurrenceInterval?: number;
        recurrenceEndDate?: string;
        recurrenceDay?: string;
        sprintNumber?: number;
        parentTaskId?: string;
        code?: string;
        completedAt?: string;
      });
    case "td_delete_shared_task":
      return deleteSharedTask(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id: string;
        subtasks?: SubtaskChoice;
      });
    case "td_list_shared_worklogs":
      return listSharedWorklogs(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string });
    case "td_add_shared_worklog":
      return addSharedWorklog(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        taskId: string;
        durationMinutes: number;
        description?: string;
        loggedAt?: string;
        userId?: string;
      });
    case "td_delete_shared_worklog":
      return deleteSharedWorklog(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_list_shared_checklist_items":
      return listSharedChecklistItems(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string });
    case "td_create_shared_checklist_item":
      return createSharedChecklistItem(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string; title: string; isChecked?: boolean; position?: number });
    case "td_update_shared_checklist_item":
      return updateSharedChecklistItem(args as { sharedOwnerId: string; ownerSecret?: string; id: string; title?: string; isChecked?: boolean; position?: number });
    case "td_delete_shared_checklist_item":
      return deleteSharedChecklistItem(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_list_shared_task_comments":
      return listSharedTaskComments(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string });
    case "td_list_shared_task_links":
      return listSharedTaskLinks(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string });
    case "td_create_shared_task_link":
      return createSharedTaskLink(args as { sharedOwnerId: string; ownerSecret?: string; sourceTaskId: string; targetTaskId: string; linkType?: string });
    case "td_delete_shared_task_link":
      return deleteSharedTaskLink(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_create_shared_task_comment":
      return createSharedTaskComment(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string; content: string; userId?: string });
    case "td_update_shared_task_comment":
      return updateSharedTaskComment(args as { sharedOwnerId: string; ownerSecret?: string; id: string; content: string });
    case "td_delete_shared_task_comment":
      return deleteSharedTaskComment(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_create_shared_deployment_stage":
      return createSharedDeploymentStage(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        projectId: string;
        name: string;
        color?: string;
        position?: number;
      });
    case "td_list_shared_repository_links":
      return listSharedRepositoryLinks(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
      });
    case "td_create_shared_repository_link":
      return createSharedRepositoryLink(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        projectId: string;
        type?: string;
        url: string;
        label?: string;
      });
    case "td_update_shared_repository_link":
      return updateSharedRepositoryLink(args as { sharedOwnerId: string; ownerSecret?: string; id: string; type?: string; url?: string; label?: string; position?: number });
    case "td_delete_shared_repository_link":
      return deleteSharedRepositoryLink(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_update_shared_deployment_stage":
      return updateSharedDeploymentStage(args as { sharedOwnerId: string; ownerSecret?: string; id: string; name?: string; color?: string; position?: number });
    case "td_list_shared_tags":
      return listSharedTags(args as { sharedOwnerId: string; ownerSecret?: string; unassignedOnly?: boolean });
    case "td_create_shared_tag":
      return createSharedTag(args as { sharedOwnerId: string; ownerSecret?: string; projectId: string; name: string; color?: string; isDefault?: boolean });
    case "td_update_shared_tag":
      return updateSharedTag(args as { sharedOwnerId: string; ownerSecret?: string; id: string; name?: string; color?: string; isDefault?: boolean });
    case "td_delete_shared_tag":
      return deleteSharedTag(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_add_shared_tag_to_task":
      return addSharedTagToTask(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string; tagId: string });
    case "td_remove_shared_tag_from_task":
      return removeSharedTagFromTask(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string; tagId: string });
    case "td_delete_shared_deployment_stage":
      return deleteSharedDeploymentStage(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_update_shared_project":
      return updateSharedProject(args as { sharedOwnerId: string; ownerSecret?: string; name?: string; code?: string | null; color?: string; isArchived?: boolean; isHiddenFromFilters?: boolean; autoApproveMembers?: boolean; isDeleted?: boolean });
    case "td_upload_shared_attachment":
      return uploadSharedAttachment(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        taskId: string;
        filePath?: string;
        content?: string;
        filename?: string;
        mimeType?: string;
      });
    case "td_list_shared_attachments":
      return listSharedAttachments(args as { sharedOwnerId: string; ownerSecret?: string; taskId: string });
    case "td_download_shared_attachment":
      return downloadSharedAttachment(args as { sharedOwnerId: string; ownerSecret?: string; id: string; savePath?: string; overwrite?: boolean });
    case "td_delete_shared_attachment":
      return deleteSharedAttachment(args as { sharedOwnerId: string; ownerSecret?: string; id: string });
    case "td_list_shared_members":
      return listSharedMembers(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        projectId?: string;
        includeKicked?: boolean;
      });
    case "td_update_shared_member":
      return updateSharedMember(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id: string;
        permission?: string;
        isBlocked?: boolean;
        isKicked?: boolean;
        isPending?: boolean;
      });
    case "td_upload_shared_note_attachment":
      return uploadSharedNoteAttachment(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        noteId: string;
        filePath?: string;
        content?: string;
        filename?: string;
        mimeType?: string;
      });
    case "td_list_shared_note_attachments":
      return listSharedNoteAttachments(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        noteId: string;
      });
    case "td_download_shared_note_attachment":
      return downloadSharedNoteAttachment(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id: string;
        savePath?: string;
        overwrite?: boolean;
      });
    case "td_delete_shared_note_attachment":
      return deleteSharedNoteAttachment(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id: string;
      });
    case "td_get_shared_task":
      return getSharedTask(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id?: string;
        code?: string;
      });
    case "td_list_shared_task_tags":
      return listSharedTaskTags(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        taskId: string;
      });
    case "td_bulk_update_shared_tasks":
      return bulkUpdateSharedTasks(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        taskIds: string[];
        status?: string;
        priority?: string;
        assigneeId?: string | null;
        deploymentStageId?: string | null;
        sprintNumber?: number | null;
      });
    case "td_bulk_delete_shared_tasks":
      return bulkDeleteSharedTasks(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        taskIds: string[];
        subtasks?: SubtaskChoice;
      });
    case "td_update_shared_worklog":
      return updateSharedWorklog(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        id: string;
        durationMinutes?: number;
        description?: string | null;
        loggedAt?: string;
      });
    case "td_list_shared_activity_log":
      return listSharedActivityLog(args as {
        sharedOwnerId: string;
        ownerSecret?: string;
        taskId?: string;
        actorId?: string;
        action?: string;
        entityType?: string;
        from?: string;
        to?: string;
        limit?: number;
      });
    default:
      return undefined;
  }
}

async function listSharedProjects(
  evolu: EvoluInstance,
  args: { includeArchived?: boolean }
) {
  const query = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("projectRef")
      .select([
        "id",
        "projectId",
        "sharedOwnerId",
        "name",
        "code",
        "color",
        "isOwner",
        "permission",
        "joinedAt",
        "isArchived",
        "isHiddenFromFilters",
      ])
      .where("isDeleted", "is not", SQLITE_TRUE);

    if (!args.includeArchived) {
      q = q.where("isArchived", "is not", SQLITE_TRUE);
    }

    return q;
  });

  const result = await evolu.loadQuery(query);
  return {
    count: result.length,
    projects: result.map((p: any) => ({
      id: p.id,
      projectId: p.projectId,
      sharedOwnerId: p.sharedOwnerId,
      // No ownerSecret since TODO-434. It is the key to the whole project and
      // every tool can look it up by sharedOwnerId, so returning it only put it
      // into the model's context and every transcript of it.
      name: p.name,
      code: p.code,
      color: p.color,
      isOwner: p.isOwner === SQLITE_TRUE,
      permission: p.permission,
      joinedAt: p.joinedAt,
      isArchived: p.isArchived === SQLITE_TRUE,
      isHiddenFromFilters: p.isHiddenFromFilters === SQLITE_TRUE,
    })),
  };
}

async function listSharedTasks(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    status?: string;
    limit?: number;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) => {
      let q = db
        .selectFrom("task")
        .leftJoin("project", "task.projectId", "project.id")
        .leftJoin("deploymentStage", "task.deploymentStageId", "deploymentStage.id")
        .select([
          "task.id",
          "task.ownerId as ownerId",
          "task.title",
          "task.name",
          "task.status",
          "task.priority",
          "task.deadline",
          "task.scheduledDate",
          "task.isBlocked",
          "task.estimate",
          "task.completedAt",
          "task.position",
          "task.isOnProduction",
          "task.deploymentStageId",
          "task.assigneeId",
          "task.parentTaskId",
          "task.sprintNumber",
          "project.id as projectId",
          "project.name as projectName",
          "project.code as projectCode",
          "project.color as projectColor",
          "deploymentStage.name as deploymentStageName",
          "deploymentStage.color as deploymentStageColor",
        ])
        .where("task.isDeleted", "is not", SQLITE_TRUE)
        // Scope to this owner in SQL, not afterwards in JS. The limit below is
        // applied by SQLite before any JS filter runs, so an unscoped query
        // returns the first N rows across every owner in the instance and the
        // filter then drops all of them: the tool reported zero tasks for a
        // project that has 167. Owner ids are stored as text here, so this
        // compares like with like.
        .where("task.ownerId", "=", sharedOwner.id as string);

      if (args.status) {
        q = q.where("task.status", "=", args.status);
      }

      return q.orderBy("task.position", "asc").limit(args.limit || 50);
    });

    const result = await projectEvolu.loadQuery(query);

    const actualOwnerId = sharedOwner.id as string;
    const filtered = result.filter((t: any) => {
      const taskOwnerId = t.ownerId as string | undefined;
      return taskOwnerId === actualOwnerId;
    });

    return {
      count: filtered.length,
      sharedOwnerId: actualOwnerId,
      tasks: filtered.map((t: any) => ({
        id: t.id,
        code: t.title,
        name: t.name,
        status: t.status,
        priority: t.priority,
        deadline: t.deadline,
        scheduledDate: t.scheduledDate,
        isBlocked: t.isBlocked === SQLITE_TRUE,
        estimate: t.estimate,
        completedAt: t.completedAt,
        isOnProduction: t.isOnProduction === SQLITE_TRUE,
        assigneeId: t.assigneeId,
        parentTaskId: t.parentTaskId ?? null,
        sprintNumber: t.sprintNumber ?? null,
        deploymentStage: t.deploymentStageId
          ? {
              id: t.deploymentStageId,
              name: t.deploymentStageName,
              color: t.deploymentStageColor,
            }
          : null,
        project: t.projectId
          ? {
              id: t.projectId,
              name: t.projectName,
              code: t.projectCode,
              color: t.projectColor,
            }
          : null,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedDeploymentStages(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("deploymentStage")
        .leftJoin("project", "deploymentStage.projectId", "project.id")
        .select([
          "deploymentStage.id",
          "deploymentStage.ownerId as ownerId",
          "deploymentStage.name",
          "deploymentStage.color",
          "deploymentStage.position",
          "project.id as projectId",
          "project.name as projectName",
          "project.code as projectCode",
        ])
        .where("deploymentStage.isDeleted", "is not", SQLITE_TRUE)
        // Scope to this owner in SQL. One instance holds every shared
        // owner's rows, so a JS-side filter is correct only for as long as
        // nothing limits or aggregates first — which is exactly how
        // td_list_shared_tasks came to report zero for a project with 26
        // tasks. (TODO-264)
        .where("deploymentStage.ownerId", "=", sharedOwner.id as string)
        .orderBy("deploymentStage.position", "asc")
    );

    const result = await projectEvolu.loadQuery(query);

    const actualOwnerId = sharedOwner.id as string;
    const filtered = result.filter((s: any) => {
      const stageOwnerId = s.ownerId as string | undefined;
      return stageOwnerId === actualOwnerId;
    });

    return {
      count: filtered.length,
      stages: filtered.map((s: any) => ({
        id: s.id,
        name: s.name,
        color: s.color,
        position: s.position,
        project: s.projectId
          ? {
              id: s.projectId,
              name: s.projectName,
              code: s.projectCode,
            }
          : null,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedTask(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    id: string;
    name?: string;
    description?: string;
    status?: string;
    priority?: string;
    deadline?: string | null;
    scheduledDate?: string | null;
    assigneeId?: string | null;
    estimate?: number;
    isBlocked?: boolean;
    blockedReason?: string;
    isOnProduction?: boolean;
    deploymentStageId?: string | null;
    recurrenceType?: string;
    recurrenceInterval?: number;
    recurrenceEndDate?: string | null;
    recurrenceDay?: string | null;
    sprintNumber?: number | null;
    parentTaskId?: string | null;
    completedAt?: string | null;
    isDeleted?: boolean;
    moveTo?: MoveWithinInstance;
  }
) {
  // Switching recurrence off stays possible on every plan. (TODO-563)
  if (args.recurrenceType && args.recurrenceType !== "none") {
    await assertTierFeature("hasRecurringTasks");
  }
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "task", args.id, "Task", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (args.assigneeId) await assertAssignable(projectEvolu, sharedOwner.id as string, args.assigneeId);
    if (args.parentTaskId) await assertValidParent(projectEvolu, args.parentTaskId, args.id, sharedOwner.id as string);

    // Clear, actionable errors before the opaque Evolu orThrow (TODO-181)
    assertMaxLength(args.description, MAX_RICH_TEXT_LENGTH, "description");
    const updates: Record<string, unknown> = {
      id: args.id as TaskId,
    };

    if (args.moveTo) {
      updates.projectId = args.moveTo.projectId as ProjectId;
      if (args.moveTo.title) updates.title = NonEmptyTrimmedString100.orThrow(args.moveTo.title);
    }
    if (args.name !== undefined) {
      updates.name = args.name ? NonEmptyTrimmedString100.orThrow(args.name) : null;
    }
    if (args.description !== undefined) {
      updates.description = args.description ? RichTextString.orThrow(args.description) : null;
    }
    if (args.status !== undefined) {
      // completedAt is settled below, once the task's previous status is known.
      updates.status = args.status;
    }
    if (args.priority !== undefined) {
      updates.priority = args.priority;
    }
    if (args.deadline !== undefined) {
      updates.deadline = args.deadline;
    }
    if (args.scheduledDate !== undefined) {
      updates.scheduledDate = args.scheduledDate;
    }
    if (args.assigneeId !== undefined) {
      updates.assigneeId = args.assigneeId ? (args.assigneeId as UserId) : null;
    }
    if (args.estimate !== undefined) {
      updates.estimate = args.estimate ? Int.orThrow(args.estimate) : null;
    }
    if (args.isBlocked !== undefined) {
      updates.isBlocked = args.isBlocked ? SQLITE_TRUE : null;
    }
    if (args.blockedReason !== undefined) {
      updates.blockedReason = args.blockedReason ? NonEmptyTrimmedString1000.orThrow(args.blockedReason) : null;
    }
    if (args.isOnProduction !== undefined) {
      updates.isOnProduction = args.isOnProduction ? SQLITE_TRUE : null;
    }
    if (args.deploymentStageId !== undefined) {
      updates.deploymentStageId = args.deploymentStageId ? (args.deploymentStageId as DeploymentStageId) : null;
    }
    if (args.recurrenceType !== undefined) {
      updates.recurrenceType = args.recurrenceType || null;
    }
    if (args.recurrenceInterval !== undefined) {
      updates.recurrenceInterval = args.recurrenceInterval ? Int.orThrow(args.recurrenceInterval) : null;
    }
    if (args.recurrenceEndDate !== undefined) {
      updates.recurrenceEndDate = args.recurrenceEndDate || null;
    }
    if (args.recurrenceDay !== undefined) {
      updates.recurrenceDay = recurrenceDayValue(args.recurrenceDay);
    }
    if (args.sprintNumber !== undefined) {
      updates.sprintNumber = args.sprintNumber ? Int.orThrow(args.sprintNumber) : null;
    }
    if (args.parentTaskId !== undefined) {
      updates.parentTaskId = args.parentTaskId ? (args.parentTaskId as TaskId) : null;
    }
    if (args.isDeleted !== undefined) {
      // Restore writes 0, not null, for the same reason as the personal tool:
      // the column is a real boolean and a restored row has to read as "not
      // deleted", which `isDeleted is not 1` treats 0 as. (TODO-302, TODO-179)
      updates.isDeleted = args.isDeleted ? SQLITE_TRUE : (0 as unknown as typeof SQLITE_TRUE);
    }

    // Same as td_update_task: a recurring task marked done comes back. Shared
    // tasks had the same hole. (TODO-420)
    let recurrenceNote: string | null = null;
    if (args.status === "done") {
      const outcome = await recurrenceOutcomeFor(projectEvolu, args.id, sharedOwner.id as string, updates);
      applyDoneOutcome(updates, outcome);
      if (outcome.kind === "reset") recurrenceNote = `Recurring task reset to ${outcome.nextDeadline}`;
      if (outcome.kind === "expired") recurrenceNote = "Recurrence has ended, the task stays done";
    }

    // Read before writing, so the history shows what the field was. (TODO-434)
    const oldTask =
      (await loadOwnedRow(projectEvolu, "task", args.id, sharedOwner.id as string, [...TRACKED_TASK_FIELDS])) ?? {};

    // The app's rule (TODO-437, ported in TODO-112): a status write is not
    // always a status change, and rewriting the column would move the
    // completion time and add a message to the project's history for nothing.
    const settledCompletedAt = resolveCompletedAt({
      status: updates.status as string | undefined,
      previousStatus: (oldTask.status as string) ?? null,
      completedAt: args.completedAt,
    });
    if (settledCompletedAt !== undefined) updates.completedAt = settledCompletedAt;

    const waiter = createMutationWaiter();
    const store = () =>
      assertMutation("updateSharedTask", projectEvolu.update("task", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    const writeChild: WriteRow = (table, values) => {
      projectEvolu.update(table as "taskLink", values as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    };

    // The bin, same as td_update_task. (TODO-563)
    const place = { evolu: projectEvolu, ownerId: sharedOwner.id as string };
    const trash = args.isDeleted === undefined ? null : await readTrashState(place, args.id);
    if (trash && args.isDeleted) {
      // No way to answer for the sub-tasks here, so a parent is refused.
      if (!trash.isDeleted) await planDeletion(place, [args.id]);
      updates.deletedAt = trash.deletedAt ?? new Date().toISOString();
      await deleteTaskRows(place, args.id, writeChild);
      store();
      if (!trash.isDeleted) logSharedActivity(sharedOwner, { taskId: args.id, action: "deleted", entityType: "task" });
    } else if (trash?.isDeleted) {
      await withTaskCodeLock(`shared:${sharedOwner.id as string}:${trash.projectId}`, async () => {
        updates.deletedAt = null;
        const code = await codeForRestoredTask(place, trash.projectId);
        if (code) updates.title = NonEmptyTrimmedString100.orThrow(code);
        store();
        await waiter.waitForLocal();
      });
      await restoreTaskRows(place, args.id, trash.deletedAt, writeChild);
    } else {
      store();
    }
    logSharedTaskChanges(sharedOwner, args.id, oldTask, updates);
    await waiter.waitForSync();

    return {
      success: true,
      ...(recurrenceNote ? { recurrence: recurrenceNote } : {}),
      ...(trash?.isDeleted && updates.title ? { taskCode: updates.title } : {}),
      message: recurrenceNote ? `Shared task updated successfully. ${recurrenceNote}.` : "Shared task updated successfully",
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedTask(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    projectId: string;
    name?: string;
    description?: string;
    status?: string;
    priority?: string;
    deadline?: string;
    scheduledDate?: string;
    assigneeId?: string;
    estimate?: number;
    isOnProduction?: boolean;
    recurrenceType?: string;
    recurrenceInterval?: number;
    recurrenceEndDate?: string;
    recurrenceDay?: string;
    sprintNumber?: number;
    parentTaskId?: string;
    code?: string;
    completedAt?: string;
    isBlocked?: boolean;
    blockedReason?: string;
    copyOf?: CopiedTask;
  }
) {
  // A copy made by td_move_task is not a new use of the feature. (TODO-563)
  if (args.recurrenceType && args.recurrenceType !== "none" && !args.copyOf) {
    await assertTierFeature("hasRecurringTasks");
  }
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // Clear, actionable error before the opaque Evolu orThrow (TODO-181)
    assertMaxLength(args.description, MAX_RICH_TEXT_LENGTH, "description");
    assertMaxLength(args.blockedReason, 1000, "blockedReason");
    // Resolve the project (scoped to this shared owner) to derive the task code.
    const projectQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("project")
        .select(["id", "code", "ownerId"])
        .where("id", "=", args.projectId as ProjectId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .limit(1)
    );
    const projects = (await projectEvolu.loadQuery(projectQuery)) as any[];
    const project = projects.find((p) => (p.ownerId as string) === (sharedOwner.id as string));
    if (!project) {
      throw new Error("Project not found in this shared project");
    }

    // Code derivation and the insert run under one lock per project: two
    // calls arriving together would otherwise read the same highest code and
    // both hand out the next one. Released once the insert is applied
    // locally, so the next caller's read sees it. (TODO-434)
    if (args.assigneeId && !args.copyOf) await assertAssignable(projectEvolu, sharedOwner.id as string, args.assigneeId);
    if (args.parentTaskId) await assertValidParent(projectEvolu, args.parentTaskId, undefined, sharedOwner.id as string);

    const created = await withTaskCodeLock(`shared:${sharedOwner.id as string}:${project.id as string}`, async () => {
      // Existing tasks of THIS owner (for code numbering + max position).
      // Exclude soft-deleted tasks so the code counter matches the app and does
      // not jump past tombstoned (e.g. deleted-duplicate) codes. (TODO-181)
      const tasksQuery = projectEvolu.createQuery((db: any) =>
        db
          .selectFrom("task")
          .select(["title", "position", "projectId", "ownerId", "status"])
          .where("isDeleted", "is not", SQLITE_TRUE)
      );
      const allTasks = ((await projectEvolu.loadQuery(tasksQuery)) as any[]).filter(
        (t) => (t.ownerId as string) === (sharedOwner.id as string)
      );
      const projectTasks = allTasks.filter((t) => (t.projectId as string) === (project.id as string));
      const titles = projectTasks.map((t) => t.title as string | undefined);

      const projectCode = project.code || "TASK";
      let taskCode: string;
      if (args.code) {
        // Escaped inside: a stored code may predate validation. (TODO-434)
        assertTaskCodeForProject(args.code, projectCode, titles);
        taskCode = args.code;
      } else {
        // The same hazard lives here and is NOT guarded (TODO-373).
        //
        // The personal branch checks the app owner's message count against the
        // relay before deriving a code. These tasks belong to a shared owner, a
        // different account with its own count, and asking about it needs that
        // owner's key rather than the mnemonic-derived one. Using the app owner's
        // freshness here would measure the wrong account and read as covered,
        // which is worse than an honest gap.
        taskCode = nextTaskCode(projectCode, titles);
      }

      // Lowest position in the TARGET column, so the new task lands on top like
      // it does in the app (TODO-217). Was the global max across every status.
      const targetStatus = args.status || "todo";
      const minPosition = allTasks.reduce(
        (m, t) => ((t.status as string) === targetStatus ? Math.min(m, (t.position as number) ?? 0) : m),
        0
      );

      const waiter = createMutationWaiter();
      const result = projectEvolu.insert(
        "task",
        {
          projectId: args.projectId as ProjectId,
          title: NonEmptyTrimmedString100.orThrow(taskCode),
          name: args.name ? NonEmptyTrimmedString100.orThrow(args.name) : null,
          description: args.description ? RichTextString.orThrow(args.description) : null,
          status: args.status || "todo",
          priority: args.priority || "medium",
          deadline: args.deadline || null,
          scheduledDate: args.scheduledDate || null,
          assigneeId: args.assigneeId ? (args.assigneeId as UserId) : null,
          estimate: args.estimate ? Int.orThrow(args.estimate) : null,
          position: Int.orThrow(args.copyOf ? args.copyOf.position : topPositionForNewTask(minPosition)),
          isOnProduction: args.isOnProduction ? SQLITE_TRUE : null,
          isBlocked: args.isBlocked ? SQLITE_TRUE : null,
          blockedReason: args.blockedReason ? NonEmptyTrimmedString1000.orThrow(args.blockedReason) : null,
          ...(args.copyOf?.createdAt ? { originalCreatedAt: args.copyOf.createdAt } : {}),
          // Was hardcoded null, so a task could not be created already done with
          // its real completion time, which an import or a backfill needs.
          // (TODO-302)
          completedAt: args.completedAt || null,
          recurrenceType: args.recurrenceType || null,
          recurrenceInterval: args.recurrenceInterval ? Int.orThrow(args.recurrenceInterval) : null,
          recurrenceEndDate: args.recurrenceEndDate || null,
          recurrenceDay: recurrenceDayValue(args.recurrenceDay),
          sprintNumber: args.sprintNumber ? Int.orThrow(args.sprintNumber) : null,
          ...(args.parentTaskId ? { parentTaskId: args.parentTaskId as TaskId } : {}),
        } as any,
        { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
      );

      // Touch with an update so Evolu sets updatedAt (only set on update, not insert).
      // Checked like the insert: a refused touch used to be swallowed. (TODO-534)
      assertMutation("createSharedTask", projectEvolu.update(
        "task",
        { id: result.id, status: args.status || "todo" } as any,
        { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
      ));

      // The project's default tags, same as the app pre-ticks them in its form and
      // as td_create_task applies them for own projects (TODO-239). Non-fatal: the
      // task is already saved, so a failure here is reported, not thrown.
      // A copy (td_move_task) carries its own tags instead.
      const appliedTags: string[] = [];
      if (!args.copyOf) try {
        const tagsQuery = projectEvolu.createQuery((db: any) =>
          db
            .selectFrom("tag")
            .select(["id", "ownerId", "name", "projectId", "isDefault"])
            .where("isDeleted", "is not", SQLITE_TRUE)
        );
        const tagRows = (await projectEvolu.loadQuery(tagsQuery)) as any[];
        const ownTags = tagRows.filter((t) => (t.ownerId as string | undefined) === (sharedOwner.id as string));
        for (const tagId of defaultTagIdsForProject(ownTags, args.projectId)) {
          const inserted = projectEvolu.insert(
            "taskTag",
            { taskId: result.id as TaskId, tagId: tagId as TagId } as any,
            { owner: sharedOwner }
          );
          // v8 raises on an invalid change rather than returning a Result, so
          // reaching this line means the tag was queued. Gating on `inserted.ok`
          // meant no default tag was ever reported as applied.
          if (inserted.id) {
            appliedTags.push((ownTags.find((t) => t.id === tagId)?.name as string) ?? tagId);
          }
        }
      } catch {
        // Leave appliedTags empty; the task itself is fine.
      }

      // Same entry the app writes for a new shared task. (TODO-434)
      logSharedActivity(sharedOwner, {
        taskId: result.id as string,
        action: "created",
        entityType: "task",
        metadata: { title: taskCode, name: args.name ?? null },
      });

      await waiter.waitForLocal();
      return { result, taskCode, appliedTags, waiter };
    });

    await created.waiter.waitForSync();
    const { taskCode, appliedTags } = created;

    return {
      success: true,
      taskId: created.result.id,
      taskCode,
      ...(appliedTags.length > 0 ? { appliedTags } : {}),
      message: `Shared task ${taskCode} created successfully${
        appliedTags.length > 0 ? ` with the project's default tags: ${appliedTags.join(", ")}` : ""
      }`,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

/** Sub-tasks that outlive their parent, stored before the parent goes. */
async function detachSharedFromParent(projectEvolu: any, sharedOwner: any, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const waiter = createMutationWaiter();
  for (const id of ids) {
    assertMutation("detachSharedFromParent", projectEvolu.update("task", { id: id as TaskId, parentTaskId: null } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
  }
  await waiter.waitForLocal();
}

async function deleteSharedTask(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    id: string;
    subtasks?: SubtaskChoice;
  }
): Promise<{ success: boolean; cascaded: Record<string, number>; deletedSubtasks: number; detachedSubtasks: number; message: string }> {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "task", args.id, "Task", sharedOwner.id as string, true);
    const task = await loadOwnedRow(projectEvolu, "task", args.id, sharedOwner.id as string, ["title", "name"]);

    // Sub-tasks first, as in td_delete_task. (TODO-112)
    const plan = await planDeletion({ evolu: projectEvolu, ownerId: sharedOwner.id as string }, [args.id], args.subtasks);
    const subtaskIds = plan.order.filter((id) => id !== args.id);
    const fromSubtasks: Record<string, number>[] = [];
    for (const id of subtaskIds) {
      fromSubtasks.push((await deleteSharedTask({ sharedOwnerId: args.sharedOwnerId, ownerSecret: args.ownerSecret, id })).cascaded);
    }
    await detachSharedFromParent(projectEvolu, sharedOwner, plan.detach);

    // One waiter for the cascade and the task: a refused child write is
    // reported, not swallowed while the tool answers success. (TODO-534)
    const waiter = createMutationWaiter();

    // Everything that belongs to the task goes with it, as in the app. Its
    // worklogs used to stay and count in every report. (TODO-563)
    const cascaded = await deleteTaskRows({ evolu: projectEvolu, ownerId: sharedOwner.id as string }, args.id, (table, values) => {
      projectEvolu.update(table as "taskLink", values as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    });

    assertMutation("deleteSharedTask", projectEvolu.update(
      "task",
      { id: args.id as TaskId, isDeleted: SQLITE_TRUE, deletedAt: new Date().toISOString() } as any,
      { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
    ));

    logSharedActivity(sharedOwner, {
      taskId: args.id,
      action: "deleted",
      entityType: "task",
      metadata: { title: task?.title ?? null, name: task?.name ?? null },
    });

    await waiter.waitForSync();

    for (const counts of fromSubtasks) {
      for (const [table, count] of Object.entries(counts)) cascaded[table] = (cascaded[table] ?? 0) + count;
    }

    return {
      success: true,
      cascaded,
      deletedSubtasks: subtaskIds.length,
      detachedSubtasks: plan.detach.length,
      message: "Shared task deleted successfully",
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedWorklogs(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("worklog")
        .select(["id", "ownerId", "taskId", "userId", "durationMinutes", "description", "loggedAt"])
        .where("taskId", "=", args.taskId as TaskId)
        .where("isDeleted", "is not", SQLITE_TRUE)
    );
    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter(
      (w) => (w.ownerId as string) === (sharedOwner.id as string)
    );
    const totalMinutes = rows.reduce((sum, w) => sum + ((w.durationMinutes as number) ?? 0), 0);
    return {
      count: rows.length,
      totalMinutes,
      totalFormatted: `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`,
      worklogs: rows.map((w) => ({
        id: w.id,
        taskId: w.taskId,
        userId: w.userId,
        durationMinutes: w.durationMinutes,
        description: w.description,
        loggedAt: w.loggedAt,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function addSharedWorklog(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    taskId: string;
    durationMinutes: number;
    description?: string;
    loggedAt?: string;
    userId?: string | null;
    /** From td_move_task: the row is a copy, kept as it was. */
    copied?: boolean;
  }
) {
  if (!args.copied) assertWorklogDuration(args.durationMinutes);
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Verify the task exists in this shared project (avoid orphan worklogs).
    const taskQuery = projectEvolu.createQuery((db: any) =>
      db.selectFrom("task").select(["id", "ownerId"]).where("id", "=", args.taskId as TaskId).where("isDeleted", "is not", SQLITE_TRUE).limit(1)
    );
    const tasks = ((await projectEvolu.loadQuery(taskQuery)) as any[]).filter((t) => (t.ownerId as string) === (sharedOwner.id as string));
    if (tasks.length === 0) throw new Error("Task not found in this shared project");

    const waiter = createMutationWaiter();
    const result = projectEvolu.insert(
      "worklog",
      {
        taskId: args.taskId as TaskId,
      // The author, not null: MCP knows who it is and writes it everywhere
      // else (sharedAccess.ts:141 logs actorId the same way). A note written
      // through an agent used to show up with no author while everything
      // around it had one, and ownerIdentityRepair cannot mend a null.
      // (TODO-524)
        userId: (args.userId === undefined ? getAppOwnerId() : args.userId) as UserId | null,
        durationMinutes: Int.orThrow(args.durationMinutes),
        description: args.description ? NonEmptyTrimmedString1000.orThrow(args.description) : null,
        loggedAt: args.loggedAt || localDay(),
      },
      { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
    );
    logSharedActivity(sharedOwner, {
      taskId: args.taskId,
      action: "added",
      entityType: "worklog",
      newValue: String(args.durationMinutes),
    });
    await waiter.waitForSync();
    return { success: true, worklogId: result.id, message: "Shared worklog added successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedWorklog(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "worklog", args.id, "Worklog", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedWorklog", projectEvolu.update("worklog", { id: args.id as WorklogId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    await waiter.waitForSync();
    return { success: true, message: "Shared worklog deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedChecklistItems(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("checklistItem")
        .select(["id", "ownerId", "taskId", "title", "isChecked", "position"])
        .where("taskId", "=", args.taskId as TaskId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .orderBy("position", "asc")
    );
    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter(
      (c) => (c.ownerId as string) === (sharedOwner.id as string)
    );
    return {
      count: rows.length,
      items: rows.map((c) => ({
        id: c.id,
        taskId: c.taskId,
        title: c.title,
        isChecked: c.isChecked === SQLITE_TRUE,
        position: c.position,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedChecklistItem(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string; title: string; isChecked?: boolean; position?: number }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Scoped by owner and excluding the bin: the shared instance holds every
    // project's rows, so an id alone would also match a task in someone else's
    // project. td_add_shared_worklog has checked this all along, these two did
    // not. (TODO-300)
    await assertRowExists(projectEvolu, "task", args.taskId, "Task", sharedOwner.id as string, true);
    let position: number;
    if (args.position !== undefined) {
      position = args.position;
    } else {
      const posQuery = projectEvolu.createQuery((db: any) =>
        db.selectFrom("checklistItem").select(["position", "ownerId", "taskId"]).where("taskId", "=", args.taskId as TaskId).where("isDeleted", "is not", SQLITE_TRUE)
      );
      const existing = ((await projectEvolu.loadQuery(posQuery)) as any[]).filter((c) => (c.ownerId as string) === (sharedOwner.id as string));
      position = existing.reduce((m: number, c: any) => Math.max(m, (c.position as number) || 0), 0) + 1;
    }
    const waiter = createMutationWaiter();
    const result = projectEvolu.insert(
      "checklistItem",
      {
        taskId: args.taskId as TaskId,
        title: NonEmptyTrimmedString1000.orThrow(args.title),
        // The personal td_create_checklist_item has taken isChecked since it
        // was written; this one hardcoded null and did not even declare the
        // argument, so a ticked item could not be created through the shared
        // tool and passing one was dropped without a word. (TODO-297)
        isChecked: args.isChecked ? SQLITE_TRUE : null,
        position: Int.orThrow(position),
      },
      { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
    );
    logSharedActivity(sharedOwner, { taskId: args.taskId, action: "added", entityType: "checklistItem", newValue: args.title });
    await waiter.waitForSync();
    return { success: true, checklistItemId: result.id, message: "Shared checklist item created successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedChecklistItem(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; title?: string; isChecked?: boolean; position?: number }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "checklistItem", args.id, "Checklist item", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const updates: Record<string, unknown> = { id: args.id as ChecklistItemId };
    if (args.title !== undefined) updates.title = NonEmptyTrimmedString1000.orThrow(args.title);
    if (args.isChecked !== undefined) updates.isChecked = args.isChecked ? SQLITE_TRUE : null;
    if (args.position !== undefined) updates.position = Int.orThrow(args.position);

    // The app logs a tick, not a rename or a reorder. (TODO-434)
    const before = args.isChecked !== undefined
      ? await loadOwnedRow(projectEvolu, "checklistItem", args.id, sharedOwner.id as string, ["taskId", "title", "isChecked"])
      : null;

    const waiter = createMutationWaiter();
    assertMutation("updateSharedChecklistItem", projectEvolu.update("checklistItem", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    if (before && args.isChecked !== undefined && (before.isChecked === SQLITE_TRUE) !== args.isChecked) {
      logSharedActivity(sharedOwner, {
        taskId: (before.taskId as string) ?? null,
        action: args.isChecked ? "checked" : "unchecked",
        entityType: "checklistItem",
        newValue: (args.title ?? before.title ?? null) as string | null,
      });
    }
    await waiter.waitForSync();
    return { success: true, message: "Shared checklist item updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedChecklistItem(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "checklistItem", args.id, "Checklist item", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedChecklistItem", projectEvolu.update("checklistItem", { id: args.id as ChecklistItemId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    await waiter.waitForSync();
    return { success: true, message: "Shared checklist item deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedTaskComments(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("taskComment")
        .select(["id", "ownerId", "taskId", "userId", "content", "createdAt", "updatedAt"])
        .where("taskId", "=", args.taskId as TaskId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .orderBy("createdAt", "asc")
    );
    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter(
      (c) => (c.ownerId as string) === (sharedOwner.id as string)
    );
    return {
      count: rows.length,
      comments: rows.map((c) => ({
        id: c.id,
        taskId: c.taskId,
        userId: c.userId,
        content: c.content,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedTaskComment(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string; content: string; userId?: string | null }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Scoped by owner and excluding the bin: the shared instance holds every
    // project's rows, so an id alone would also match a task in someone else's
    // project. td_add_shared_worklog has checked this all along, these two did
    // not. (TODO-300)
    await assertRowExists(projectEvolu, "task", args.taskId, "Task", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    const result = projectEvolu.insert(
      "taskComment",
      {
        taskId: args.taskId as TaskId,
      // The author, not null: MCP knows who it is and writes it everywhere
      // else (sharedAccess.ts:141 logs actorId the same way). A note written
      // through an agent used to show up with no author while everything
      // around it had one, and ownerIdentityRepair cannot mend a null.
      // (TODO-524)
        userId: (args.userId === undefined ? getAppOwnerId() : args.userId) as UserId | null,
        content: EvoluString.orThrow(args.content),
      },
      { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
    );
    logSharedActivity(sharedOwner, { taskId: args.taskId, action: "added", entityType: "comment" });
    await waiter.waitForSync();
    return { success: true, commentId: result.id, message: "Shared comment created successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedTaskComment(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; content: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "taskComment", args.id, "Comment", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const waiter = createMutationWaiter();
    assertMutation("updateSharedTaskComment", projectEvolu.update(
      "taskComment",
      { id: args.id as TaskCommentId, content: EvoluString.orThrow(args.content) } as any,
      { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
    ));
    await waiter.waitForSync();
    return { success: true, message: "Shared comment updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedTaskComment(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "taskComment", args.id, "Comment", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedTaskComment", projectEvolu.update("taskComment", { id: args.id as TaskCommentId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    await waiter.waitForSync();
    return { success: true, message: "Shared comment deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedDeploymentStage(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    projectId: string;
    name: string;
    color?: string;
    position?: number;
  }
) {
  await assertTierFeature("hasDeploymentStages");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("deploymentStage", {
      projectId: args.projectId as ProjectId,
      name: NonEmptyTrimmedString100.orThrow(args.name),
      color: args.color || "#22c55e",
      position: Int.orThrow(args.position ?? 0),
    }, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });

    logSharedActivity(sharedOwner, { taskId: null, action: "created", entityType: "deploymentStage", newValue: args.name });
    await waiter.waitForSync();

    return {
      success: true,
      stageId: result.id,
      message: `Deployment stage "${args.name}" created successfully`,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedRepositoryLinks(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("repositoryLink")
        .leftJoin("project", "repositoryLink.projectId", "project.id")
        .select([
          "repositoryLink.id",
          "repositoryLink.ownerId as ownerId",
          "repositoryLink.type",
          "repositoryLink.url",
          "repositoryLink.label",
          "repositoryLink.position",
          "project.id as projectId",
          "project.name as projectName",
          "project.code as projectCode",
        ])
        .where("repositoryLink.isDeleted", "is not", SQLITE_TRUE)
        .where("repositoryLink.ownerId", "=", sharedOwner.id as string)
        .orderBy("repositoryLink.position", "asc")
    );

    const result = await projectEvolu.loadQuery(query);

    const actualOwnerId = sharedOwner.id as string;
    const filtered = result.filter((l: any) => {
      const linkOwnerId = l.ownerId as string | undefined;
      return linkOwnerId === actualOwnerId;
    });

    return {
      count: filtered.length,
      links: filtered.map((l: any) => ({
        id: l.id,
        type: l.type,
        url: l.url,
        label: l.label,
        position: l.position,
        project: l.projectId
          ? {
              id: l.projectId,
              name: l.projectName,
              code: l.projectCode,
            }
          : null,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedRepositoryLink(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    projectId: string;
    type?: string;
    url: string;
    label?: string;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const posQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("repositoryLink")
        .select(["position", "ownerId"])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id as string)
        .orderBy("position", "desc")
    );
    const posResults = await projectEvolu.loadQuery(posQuery);
    const filteredPos = posResults.filter((r: any) => r.ownerId === (sharedOwner.id as string));
    const maxPosition = filteredPos.length > 0 ? ((filteredPos[0] as any).position || 0) : 0;

    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("repositoryLink", {
      projectId: args.projectId as ProjectId,
      type: args.type || "github",
      url: NonEmptyTrimmedString1000.orThrow(args.url),
      label: args.label ? NonEmptyTrimmedString100.orThrow(args.label) : null,
      position: Int.orThrow(maxPosition + 1),
    }, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });

    logSharedActivity(sharedOwner, { taskId: null, action: "created", entityType: "repositoryLink", newValue: args.label || args.url });
    await waiter.waitForSync();

    return {
      success: true,
      linkId: result.id,
      message: "Repository link created successfully",
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedRepositoryLink(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; type?: string; url?: string; label?: string; position?: number }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "repositoryLink", args.id, "Repository link", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const updates: Record<string, unknown> = { id: args.id as RepositoryLinkId };
    if (args.type !== undefined) updates.type = args.type;
    if (args.url !== undefined) updates.url = NonEmptyTrimmedString1000.orThrow(args.url);
    if (args.label !== undefined) updates.label = args.label ? NonEmptyTrimmedString100.orThrow(args.label) : null;
    if (args.position !== undefined) updates.position = Int.orThrow(args.position);
    const waiter = createMutationWaiter();
    assertMutation("updateSharedRepositoryLink", projectEvolu.update("repositoryLink", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, { taskId: null, action: "updated", entityType: "repositoryLink", newValue: args.label || args.url || null });
    await waiter.waitForSync();
    return { success: true, message: "Shared repository link updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedRepositoryLink(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "repositoryLink", args.id, "Repository link", sharedOwner.id as string, true);
    const row = await loadOwnedRow(projectEvolu, "repositoryLink", args.id, sharedOwner.id as string, ["label", "url"]);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedRepositoryLink", projectEvolu.update("repositoryLink", { id: args.id as RepositoryLinkId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, { taskId: null, action: "deleted", entityType: "repositoryLink", newValue: ((row?.label || row?.url) ?? null) as string | null });
    await waiter.waitForSync();
    return { success: true, message: "Shared repository link deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedDeploymentStage(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; name?: string; color?: string; position?: number }
) {
  await assertTierFeature("hasDeploymentStages");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "deploymentStage", args.id, "Deployment stage", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const updates: Record<string, unknown> = { id: args.id as DeploymentStageId };
    if (args.name !== undefined) updates.name = NonEmptyTrimmedString100.orThrow(args.name);
    if (args.color !== undefined) updates.color = args.color;
    if (args.position !== undefined) updates.position = Int.orThrow(args.position);
    const waiter = createMutationWaiter();
    assertMutation("updateSharedDeploymentStage", projectEvolu.update("deploymentStage", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, { taskId: null, action: "updated", entityType: "deploymentStage", newValue: args.name ?? null });
    await waiter.waitForSync();
    return { success: true, message: "Shared deployment stage updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

// --- Project tags in shared projects (TODO-235) ---

async function listSharedTags(args: { sharedOwnerId: string; ownerSecret?: string; unassignedOnly?: boolean }) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("tag")
        .select(["id", "ownerId", "name", "color", "projectId", "isDefault"])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id as string)
        .orderBy("name", "asc")
    );
    const result = await projectEvolu.loadQuery(query);
    // One Evolu instance holds every shared owner's rows, so filter by ownerId
    // or a caller sees other projects' tags.
    const actualOwnerId = sharedOwner.id as string;
    // Same filter as the personal td_list_tags: a tag with no projectId is
    // shared across the project's tasks rather than tied to one. (TODO-302)
    const filtered = result.filter(
      (t: any) =>
        (t.ownerId as string | undefined) === actualOwnerId &&
        (!args.unassignedOnly || !t.projectId),
    );
    return {
      count: filtered.length,
      tags: filtered.map((t: any) => ({
        id: t.id,
        name: t.name,
        color: t.color,
        projectId: t.projectId ?? null,
        isDefault: !!t.isDefault,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedTag(
  args: { sharedOwnerId: string; ownerSecret?: string; projectId: string; name: string; color?: string; isDefault?: boolean }
) {
  await assertTierFeature("hasTags");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("tag", {
      projectId: args.projectId as ProjectId,
      name: NonEmptyTrimmedString100.orThrow(args.name),
      color: args.color || "#6b7280",
      isDefault: args.isDefault ? SQLITE_TRUE : null,
    } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    logSharedActivity(sharedOwner, { taskId: null, action: "created", entityType: "tag", newValue: args.name });
    await waiter.waitForSync();
    return { success: true, tagId: result.id, message: `Tag "${args.name}" created successfully` };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedTag(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; name?: string; color?: string; isDefault?: boolean }
) {
  await assertTierFeature("hasTags");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "tag", args.id, "Tag", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const updates: Record<string, unknown> = { id: args.id as TagId };
    if (args.name !== undefined) updates.name = NonEmptyTrimmedString100.orThrow(args.name);
    if (args.color !== undefined) updates.color = args.color;
    if (args.isDefault !== undefined) updates.isDefault = args.isDefault ? SQLITE_TRUE : null;
    const waiter = createMutationWaiter();
    assertMutation("updateSharedTag", projectEvolu.update("tag", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, { taskId: null, action: "updated", entityType: "tag", newValue: args.name ?? null });
    await waiter.waitForSync();
    return { success: true, message: "Shared tag updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedTag(args: { sharedOwnerId: string; ownerSecret?: string; id: string }) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "tag", args.id, "Tag", sharedOwner.id as string, true);
    const row = await loadOwnedRow(projectEvolu, "tag", args.id, sharedOwner.id as string, ["name"]);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedTag", projectEvolu.update("tag", { id: args.id as TagId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, { taskId: null, action: "deleted", entityType: "tag", newValue: (row?.name ?? null) as string | null });
    await waiter.waitForSync();
    return { success: true, message: "Shared tag deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function addSharedTagToTask(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string; tagId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // A tag on a task id that does not exist, or sits in the trash, is a row
    // nothing ever shows. Same check as the other task children. (TODO-534)
    await assertRowExists(projectEvolu, "task", args.taskId, "Task", sharedOwner.id as string, true);

    // Idempotent, like the app-instance tool: a second assignment must not add a
    // second taskTag row, or the tag shows twice and one removal leaves it there.
    const existingQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("taskTag")
        .select(["id", "ownerId"])
        .where("taskId", "=", args.taskId as TaskId)
        .where("tagId", "=", args.tagId as TagId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id as string)
    );
    const existing = await projectEvolu.loadQuery(existingQuery);
    const actualOwnerId = sharedOwner.id as string;
    if (existing.some((r: any) => (r.ownerId as string | undefined) === actualOwnerId)) {
      return { success: true, message: "Tag is already assigned to this task" };
    }

    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("taskTag", {
      taskId: args.taskId as TaskId,
      tagId: args.tagId as TagId,
    }, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    await waiter.waitForSync();
    return { success: true, taskTagId: result.id, message: "Tag assigned successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function removeSharedTagFromTask(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string; tagId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("taskTag")
        .select(["id", "ownerId"])
        .where("taskId", "=", args.taskId as TaskId)
        .where("tagId", "=", args.tagId as TagId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id as string)
    );
    const rows = await projectEvolu.loadQuery(query);
    const actualOwnerId = sharedOwner.id as string;
    const mine = rows.filter((r: any) => (r.ownerId as string | undefined) === actualOwnerId);
    if (mine.length === 0) {
      return { success: true, message: "Tag was not assigned to this task" };
    }

    // Every matching row, not just the first: a duplicate assignment would
    // otherwise survive an apparent removal.
    const waiter = createMutationWaiter();
    for (const row of mine) {
      assertMutation("removeSharedTagFromTask", projectEvolu.update("taskTag", { id: row.id as TaskTagId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    }
    await waiter.waitForSync();
    return { success: true, removed: mine.length, message: "Tag removed successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedDeploymentStage(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "deploymentStage", args.id, "Deployment stage", sharedOwner.id as string, true);
    const row = await loadOwnedRow(projectEvolu, "deploymentStage", args.id, sharedOwner.id as string, ["name"]);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedDeploymentStage", projectEvolu.update("deploymentStage", { id: args.id as DeploymentStageId, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, { taskId: null, action: "deleted", entityType: "deploymentStage", newValue: (row?.name ?? null) as string | null });
    await waiter.waitForSync();
    return { success: true, message: "Shared deployment stage deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedProject(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    name?: string;
    code?: string | null;
    color?: string;
    isArchived?: boolean;
    isHiddenFromFilters?: boolean;
    autoApproveMembers?: boolean;
    isDeleted?: boolean;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  // Validated before anything is read or written, like the app's form.
  // (TODO-434)
  assertValidProjectCode(args.code);
  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Every row of this owner, deleted ones too, then the app's choice among
    // them. `projects[0]` was whatever SQLite returned first, so with the
    // duplicate row a restore can leave behind, the MCP could edit one row
    // while the app showed the other. A restore (isDeleted: false) has only
    // deleted rows to choose from, which the old live-only query could never
    // find. (TODO-434)
    const projectQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("project")
        .select(["id", "ownerId", "createdAt", "isDeleted", "name", "code", "color", "isArchived", "isHiddenFromFilters", "autoApproveMembers"])
        .where("ownerId", "=", sharedOwner.id as string)
    );
    const rows = (await projectEvolu.loadQuery(projectQuery)) as any[];
    const project = pickSharedProjectRow(rows, sharedOwner.id as string, { includeDeleted: args.isDeleted === false });
    if (!project) throw new Error("Project not found for this shared owner");

    const updates: Record<string, unknown> = { id: project.id };
    // Renaming was impossible until now: the tool took only the two flags, so
    // a shared project's name, code and colour could be set at creation and
    // never again. (TODO-302)
    if (args.name !== undefined) updates.name = NonEmptyTrimmedString100.orThrow(args.name);
    if (args.code !== undefined) updates.code = args.code ? NonEmptyTrimmedString100.orThrow(args.code) : null;
    if (args.color !== undefined) updates.color = EvoluString.orThrow(args.color);
    if (args.isArchived !== undefined) updates.isArchived = args.isArchived ? SQLITE_TRUE : null;
    if (args.isHiddenFromFilters !== undefined) updates.isHiddenFromFilters = args.isHiddenFromFilters ? SQLITE_TRUE : null;
    if (args.autoApproveMembers !== undefined) updates.autoApproveMembers = args.autoApproveMembers ? SQLITE_TRUE : null;
    if (args.isDeleted !== undefined) {
      // `deletedAt` moves with it; the app's Trash filters on the timestamp, so
      // one without the other leaves a project neither listed nor in the bin.
      // (TODO-415)
      updates.isDeleted = args.isDeleted ? SQLITE_TRUE : null;
      updates.deletedAt = args.isDeleted ? new Date().toISOString() : null;
    }

    const waiter = createMutationWaiter();
    assertMutation("updateSharedProject", projectEvolu.update("project", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedProjectChanges(sharedOwner, project, updates);
    await waiter.waitForSync();
    return { success: true, projectId: project.id, message: "Shared project updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedMembers(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    projectId?: string;
    includeKicked?: boolean;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) => {
      let q = db
        .selectFrom("projectMember")
        .select([
          "id",
          "ownerId",
          "projectId",
          "userAppOwnerId",
          "userName",
          "userColor",
          "userAvatarUrl",
          "permission",
          "joinedAt",
          "isKicked",
          "isBlocked",
          "isPending",
          "inviteProof",
        ])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id as string);

      if (args.projectId) {
        q = q.where("projectId", "=", args.projectId as ProjectId);
      }
      if (!args.includeKicked) {
        q = q.where("isKicked", "is not", SQLITE_TRUE);
      }

      return q.orderBy("joinedAt", "asc");
    });

    const result = await projectEvolu.loadQuery(query);

    const actualOwnerId = sharedOwner.id as string;
    const filtered = result.filter((m: any) => (m.ownerId as string | undefined) === actualOwnerId);

    // `permission` is the member's own claim. Only the owner can check it
    // against what they granted, and only on their own device, because the
    // record lives in their personal instance. Everyone else leaves
    // `verifiedPermission` out rather than guessing. (app TODO-440, TODO-112)
    const ref = await loadSharedProjectRef(args.sharedOwnerId);
    const records = ref?.isOwner ? await loadOwnerSideRecords(args.sharedOwnerId) : null;

    const members: Record<string, unknown>[] = [];
    for (const m of filtered) {
      // The owner's block holds whatever the shared row says. (app TODO-558)
      const heldBlocked = records?.blocked.has((m.userAppOwnerId as string) ?? "") ?? false;
      const verified = records
        ? await resolveVerifiedPermission(
            {
              userAppOwnerId: (m.userAppOwnerId as string) ?? "",
              permission: (m.permission as string) ?? "",
              inviteProof: (m.inviteProof as string) ?? null,
            },
            records,
          )
        : undefined;
      members.push({
        id: m.id,
        projectId: m.projectId,
        userAppOwnerId: m.userAppOwnerId,
        userName: m.userName,
        userColor: m.userColor,
        userAvatarUrl: m.userAvatarUrl,
        permission: m.permission,
        ...(records
          ? {
              verifiedPermission: verified,
              effectivePermission: effectivePermission(m.permission as string, verified),
            }
          : {}),
        joinedAt: m.joinedAt,
        isKicked: m.isKicked === SQLITE_TRUE,
        isBlocked: heldBlocked || m.isBlocked === SQLITE_TRUE,
        isPending: !heldBlocked && m.isPending === SQLITE_TRUE,
      });
    }

    // The owner is a member of their own project even with no `projectMember`
    // row: those appear only once somebody else joins. A project shared by one
    // person therefore answered `count: 0`, and an agent asking who it may
    // assign a task to either dropped the assignment or invented an id. The app closed the same
    // trap in its TODO-490; this is that fix on the server side. (TODO-524)
    const selfOwnerId = getAppOwnerId();
    if (ref?.isOwner && selfOwnerId && !members.some((m) => m.userAppOwnerId === selfOwnerId)) {
      members.unshift({
        id: null,
        projectId: args.projectId ?? null,
        userAppOwnerId: selfOwnerId,
        userName: null,
        userColor: null,
        userAvatarUrl: null,
        permission: "admin",
        ...(records ? { verifiedPermission: "admin", effectivePermission: "admin" } : {}),
        joinedAt: null,
        isKicked: false,
        isBlocked: false,
        isPending: false,
        // No row in `projectMember`, so nothing to update or kick. The owner
        // is one by owning the project, not by a record.
        isOwner: true,
        hasMemberRow: false,
      });
    }

    return {
      count: members.length,
      sharedOwnerId: actualOwnerId,
      members,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function updateSharedMember(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    id: string;
    permission?: string;
    isBlocked?: boolean;
    isKicked?: boolean;
    isPending?: boolean;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "admin");
  useSharedOwner(sharedOwner);
  try {
    // Scoped by owner, not just id: shared data for every project lives in one
    // instance, and an unknown id would be an insert, not an error. (TODO-292)
    await assertRowExists(projectEvolu, "projectMember", args.id, "Member", sharedOwner.id as string);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // The app pairs every member change with a write-key rotation or hand-over
    // (syncWriteKeyAfterMemberChange). This server cannot do either, so a
    // change that needs one is refused before anything is written, rather
    // than leaving a "blocked" member who can still write. (TODO-434)
    const member = await loadOwnedRow(projectEvolu, "projectMember", args.id, sharedOwner.id as string, [
      "userName", "userAppOwnerId", "permission", "isBlocked", "isPending", "isKicked",
    ]);
    if (!member) throw new Error(`Member not found: ${args.id}`);
    const ref = await loadSharedProjectRef(args.sharedOwnerId);
    const blockedByOwner =
      ref?.isOwner === true &&
      (await loadOwnerSideRecords(args.sharedOwnerId)).blocked.has((member.userAppOwnerId as string) ?? "");
    const refusal = memberChangeRefusal(
      {
        permission: (member.permission as string) ?? null,
        isBlocked: member.isBlocked === SQLITE_TRUE,
        isPending: member.isPending === SQLITE_TRUE,
        isKicked: member.isKicked === SQLITE_TRUE,
      },
      { permission: args.permission, isBlocked: args.isBlocked, isPending: args.isPending, isKicked: args.isKicked },
      { actorIsOwner: ref?.isOwner === true, hasRotatedWriteKey: Boolean(ref?.writeKey), blockedByOwner },
    );
    if (refusal) throw new Error(refusal);

    // The owner's own record is what decides who gets the write key; the
    // shared row below is only what the member sees. Written first and awaited,
    // so a failure here cannot leave a raised claim with no grant behind it,
    // which is the state the app reports as "claims more than confirmed" and
    // which costs the member their write access. (app TODO-440, TODO-112)
    const memberAppOwnerId = (member.userAppOwnerId as string) ?? null;
    const grantRecorded = Boolean(
      ref?.isOwner && args.permission !== undefined && memberAppOwnerId,
    );
    if (grantRecorded) {
      await recordMemberGrant(args.sharedOwnerId, memberAppOwnerId as string, args.permission as string);
    }

    const updates: Record<string, unknown> = {
      id: args.id as ProjectMemberId,
    };

    if (args.permission !== undefined) {
      updates.permission = args.permission;
    }
    if (args.isBlocked !== undefined) {
      updates.isBlocked = args.isBlocked ? SQLITE_TRUE : null;
    }
    if (args.isKicked !== undefined) {
      updates.isKicked = args.isKicked ? SQLITE_TRUE : null;
    }
    if (args.isPending !== undefined) {
      updates.isPending = args.isPending ? SQLITE_TRUE : null;
    }

    const waiter = createMutationWaiter();
    assertMutation("updateSharedMember", projectEvolu.update("projectMember", updates as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));

    // The entries the app writes for the changes still allowed here: a
    // permission change, and a member let in by approval or unblock.
    const userName = (member.userName as string) ?? null;
    if (args.permission !== undefined && args.permission !== member.permission) {
      logSharedActivity(sharedOwner, {
        taskId: null,
        action: "updated",
        entityType: "member",
        field: "permission",
        oldValue: userName,
        newValue: args.permission,
      });
    }
    const letIn =
      (args.isPending === false && member.isPending === SQLITE_TRUE) ||
      (args.isBlocked === false && member.isBlocked === SQLITE_TRUE);
    if (letIn) {
      logSharedActivity(sharedOwner, { taskId: null, action: "added", entityType: "member", newValue: userName });
    }

    await waiter.waitForSync();

    return {
      success: true,
      grantRecorded,
      message: grantRecorded
        ? "Shared project member updated and the owner's grant recorded, so the member really holds this permission."
        : args.permission !== undefined
          ? "Shared project member updated. You are not the project owner, so the member's claim changed but nobody confirmed it: the owner has to set the permission in the app for the write key to follow."
          : "Shared project member updated successfully",
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function uploadSharedNoteAttachment(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    noteId: string;
    filePath?: string;
    content?: string;
    filename?: string;
    mimeType?: string;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }
  if (!args.filePath && !args.content) {
    throw new Error("Either filePath or content is required");
  }
  if (args.filePath && args.content) {
    throw new Error("Provide either filePath or content, not both");
  }

  let fileContent: string;
  let filename: string;
  let mimeType: string;
  let size: number;

  if (args.filePath) {
    // Confined to the upload directory; see resolveUploadPath (TODO-286).
    const uploadPath = resolveUploadPath(args.filePath);
    if (!existsSync(uploadPath)) {
      throw new Error(`File not found: ${args.filePath}`);
    }
    const fileBuffer = readFileSync(uploadPath);
    fileContent = fileBuffer.toString("base64");
    size = fileBuffer.length;
    filename = sanitizeAttachmentFilename(args.filename || basename(uploadPath));
    mimeType = args.mimeType || lookup(filename) || "application/octet-stream";
  } else {
    if (!args.filename) {
      throw new Error("filename is required when using content parameter");
    }
    fileContent = args.content!;
    filename = sanitizeAttachmentFilename(args.filename);
    mimeType = args.mimeType || lookup(filename) || "application/octet-stream";
    size = Math.ceil((fileContent.length * 3) / 4);
  }

  if (filename.length > 100) {
    throw new Error("Filename must be 100 characters or less");
  }
  assertAttachmentSize(fileContent);

  const sharedOwner = await resolveSharedOwner(args, "write");
  /*
   * Tarif platí i pro sdílené přílohy. (TODO-524)
   *
   * Osobní cesty kontrolu mají, tyhle dvě ne, protože nemají po ruce osobní
   * instanci; `readAccountTier` si id účtu vezme z procesu. U sdíleného
   * projektu je to dražší než u osobního: objem se počítá do kvóty skupiny
   * ownera na relayi, takže velký soubor platí celý tým.
   *
   * Počet příloh se tu nepočítá, jen velikost: dotaz na existující přílohy
   * poznámky by znamenal další kolo do sdílené instance kvůli číslu, které
   * aplikace u poznámek taky nehlídá.
   */
  const noteTier = await readAccountTier();
  const noteRefusal = tierAttachmentRefusal(fileContent, noteTier.tier, 0, noteTier.known);
  if (noteRefusal) throw new Error(noteRefusal);
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("noteAttachment", {
      noteId: args.noteId as ProjectNoteId,
      filename: NonEmptyTrimmedString100.orThrow(filename),
      mimeType,
      data: fileContent,
      size: Int.orThrow(size),
    }, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });

    await waiter.waitForSync();

    return {
      success: true,
      attachmentId: result.id,
      filename,
      mimeType,
      size,
      message: `Attachment "${filename}" uploaded to shared note successfully`,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedNoteAttachments(
  args: { sharedOwnerId: string; ownerSecret?: string; noteId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("noteAttachment")
        .select(["id", "ownerId", "noteId", "filename", "mimeType", "size"])
        .where("noteId", "=", args.noteId as ProjectNoteId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id as string)
        .where("data", "is not", null)
    );

    const result = await projectEvolu.loadQuery(query);
    const actualOwnerId = sharedOwner.id as string;
    const filtered = result.filter((a: any) => (a.ownerId as string | undefined) === actualOwnerId);

    return {
      count: filtered.length,
      attachments: filtered.map((a: any) => ({
        id: a.id,
        noteId: a.noteId,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function downloadSharedNoteAttachment(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; savePath?: string; overwrite?: boolean }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("noteAttachment")
        .select(["id", "filename", "mimeType", "data", "size"])
        .where("id", "=", args.id as NoteAttachmentId)
        .where("ownerId", "=", sharedOwner.id as string)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .limit(1)
    );

    const result = await projectEvolu.loadQuery(query);
    if (result.length === 0) {
      return { error: "Shared note attachment not found" };
    }

    const a = result[0] as any;
    if (!a.data) {
      return { error: "Attachment data is empty (may have been deleted)" };
    }

    if (args.savePath) {
      const target = resolveDownloadPath(args.savePath, { overwrite: args.overwrite === true });
      const dir = dirname(target);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(target, Buffer.from(a.data, "base64"));
      return {
        success: true,
        filePath: target,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
      };
    }

    return {
      id: a.id,
      filename: a.filename,
      mimeType: a.mimeType,
      data: a.data,
      size: a.size,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedNoteAttachment(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "noteAttachment", args.id, "Note attachment", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    projectEvolu.update("noteAttachment", {
      id: args.id as NoteAttachmentId,
      data: null,
      isDeleted: SQLITE_TRUE,
    } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });
    await waiter.waitForSync();

    return {
      success: true,
      message: "Shared note attachment deleted successfully",
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function uploadSharedAttachment(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    taskId: string;
    filePath?: string;
    content?: string;
    filename?: string;
    mimeType?: string;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  if (!args.filePath && !args.content) throw new Error("Either filePath or content is required");
  if (args.filePath && args.content) throw new Error("Provide either filePath or content, not both");

  let fileContent: string;
  let filename: string;
  let mimeType: string;
  let size: number;

  if (args.filePath) {
    // Confined to the upload directory; see resolveUploadPath (TODO-286).
    const uploadPath = resolveUploadPath(args.filePath);
    if (!existsSync(uploadPath)) throw new Error(`File not found: ${args.filePath}`);
    const fileBuffer = readFileSync(uploadPath);
    fileContent = fileBuffer.toString("base64");
    size = fileBuffer.length;
    filename = sanitizeAttachmentFilename(args.filename || basename(uploadPath));
    mimeType = args.mimeType || lookup(filename) || "application/octet-stream";
  } else {
    if (!args.filename) throw new Error("filename is required when using content parameter");
    fileContent = args.content!;
    filename = sanitizeAttachmentFilename(args.filename);
    mimeType = args.mimeType || lookup(filename) || "application/octet-stream";
    size = Math.ceil((fileContent.length * 3) / 4);
  }

  if (filename.length > 100) throw new Error("Filename must be 100 characters or less");
  assertAttachmentSize(fileContent);

  const sharedOwner = await resolveSharedOwner(args, "write");
  // Tarif i tady, viz uploadSharedNoteAttachment. Počet příloh úkolu se
  // dopočítá níž, až bude po ruce dotaz na jeho přílohy. (TODO-524)
  const uploadTier = await readAccountTier();
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Verify the task exists in this shared project.
    const taskQuery = projectEvolu.createQuery((db: any) =>
      db.selectFrom("task").select(["id", "ownerId"]).where("id", "=", args.taskId as TaskId).where("isDeleted", "is not", SQLITE_TRUE).limit(1)
    );
    const tasks = ((await projectEvolu.loadQuery(taskQuery)) as any[]).filter((t) => (t.ownerId as string) === (sharedOwner.id as string));
    if (tasks.length === 0) throw new Error("Task not found in this shared project");

    // Tarif: velikost i počet, stejně jako u osobní přílohy. Počítá se až
    // tady, kde je instance po ruce a úkol ověřený. (TODO-524)
    if (uploadTier.known) {
      const existingQuery = projectEvolu.createQuery((db: any) =>
        db.selectFrom("attachment").select(["id", "ownerId"]).where("taskId", "=", args.taskId as TaskId).where("isDeleted", "is not", SQLITE_TRUE)
      );
      const existing = ((await projectEvolu.loadQuery(existingQuery)) as any[])
        .filter((a) => (a.ownerId as string) === (sharedOwner.id as string));
      const refusal = tierAttachmentRefusal(fileContent, uploadTier.tier, existing.length, true);
      if (refusal) throw new Error(refusal);
    }

    // Obsah binárně a po kusech (TODO-396). Každý kus nese `ownerId`, jinak by
    // spadl pod throwaway ownera a nikdo by ho nenašel.
    const chunks = splitIntoChunks(new Uint8Array(Buffer.from(fileContent, "base64")));

    const waiter = createMutationWaiter();
    const result = projectEvolu.insert("attachment", {
      taskId: args.taskId as TaskId,
      filename: NonEmptyTrimmedString100.orThrow(filename),
      mimeType,
      data: null,
      size: Int.orThrow(size),
    }, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError });

    // A refused chunk loses the content while the header says it is there,
    // so every chunk reports to the same waiter. (TODO-534)
    chunks.forEach((bytes, index) => {
      assertMutation("uploadSharedAttachment", projectEvolu.insert("attachmentChunk", {
        attachmentId: result.id as AttachmentId,
        index: Int.orThrow(index),
        bytes,
      }, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    });

    logSharedActivity(sharedOwner, { taskId: args.taskId, action: "added", entityType: "attachment", newValue: filename });
    await waiter.waitForSync();

    return { success: true, attachmentId: result.id, filename, mimeType, size, message: `Attachment "${filename}" uploaded to shared task successfully` };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedAttachments(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("attachment")
        .select(["id", "ownerId", "taskId", "filename", "mimeType", "size"])
        .where("taskId", "=", args.taskId as TaskId)
        .where("isDeleted", "is not", SQLITE_TRUE)
        // Bez filtru na `data`: obsah nové přílohy leží v kusech a sloupec je
        // u ní prázdný, takže by z výpisu zmizela. (TODO-396)
    );
    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter((a) => (a.ownerId as string) === (sharedOwner.id as string));
    return {
      count: rows.length,
      attachments: rows.map((a) => ({ id: a.id, taskId: a.taskId, filename: a.filename, mimeType: a.mimeType, size: a.size })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function downloadSharedAttachment(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string; savePath?: string; overwrite?: boolean }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("attachment")
        .select(["id", "filename", "mimeType", "data", "size"])
        .where("id", "=", args.id as AttachmentId)
        // Scoped by owner in SQL: an id alone would read a row out of another
        // project's partition, and the download returns its data. (TODO-285)
        .where("ownerId", "=", sharedOwner.id as string)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .limit(1)
    );
    const result = await projectEvolu.loadQuery(query);
    if (result.length === 0) return { error: "Shared attachment not found" };
    const a = result[0] as any;

    // Nové přílohy mají obsah v kusech, staré v `data`; čte se obojí. Kusy se
    // stejně jako řádek výš omezují na tohohle ownera. (TODO-396)
    const chunkQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("attachmentChunk")
        .select(["index", "bytes"])
        .where("attachmentId", "=", args.id as AttachmentId)
        .where("ownerId", "=", sharedOwner.id as string)
        .where("isDeleted", "is not", SQLITE_TRUE)
        .orderBy("index", "asc")
    );
    const chunkRows = (await projectEvolu.loadQuery(chunkQuery)) as unknown as Array<{ index: number; bytes: Uint8Array }>;
    const joined = chunkRows.length > 0 ? joinChunks(chunkRows.map((r) => ({ index: r.index, bytes: r.bytes }))) : null;
    if (chunkRows.length > 0 && !joined) {
      return { error: "Attachment content is incomplete (some chunks have not synced yet)" };
    }
    const base64 = joined ? Buffer.from(joined).toString("base64") : (a.data as string | null);
    if (!base64) return { error: "Attachment data is empty (may have been deleted)" };

    if (args.savePath) {
      const target = resolveDownloadPath(args.savePath, { overwrite: args.overwrite === true });
      const dir = dirname(target);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(target, Buffer.from(base64, "base64"));
      return { success: true, filePath: target, filename: a.filename, mimeType: a.mimeType, size: a.size };
    }
    return { id: a.id, filename: a.filename, mimeType: a.mimeType, data: base64, size: a.size };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedAttachment(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Without this an unknown id was reported as deleted, and v8's update()
    // would have inserted a phantom row under it. Scoped by owner, and a row
    // already in the bin counts as absent. (TODO-434)
    await assertRowExists(projectEvolu, "attachment", args.id, "Attachment", sharedOwner.id as string, true);
    const row = await loadOwnedRow(projectEvolu, "attachment", args.id, sharedOwner.id as string, ["taskId", "filename"]);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedAttachment", projectEvolu.update("attachment", { id: args.id as AttachmentId, data: null, isDeleted: SQLITE_TRUE } as any, { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }));
    logSharedActivity(sharedOwner, {
      taskId: (row?.taskId as string) ?? null,
      action: "removed",
      entityType: "attachment",
      newValue: (row?.filename as string) ?? null,
    });
    await waiter.waitForSync();
    return { success: true, message: "Shared attachment deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

// --- Parity with the personal tools (TODO-112) ---
//
// The shared side had list/create/update/delete for tasks but no single-task
// read, no way to read a task's tags back, no bulk operations and no activity
// log, all of which the personal side has had for months. The audit that found
// this is in the TODO-112 worklog.

async function getSharedTask(
  args: { sharedOwnerId: string; ownerSecret?: string; id?: string; code?: string }
) {
  if (!args.id && !args.code) {
    throw new Error("Either id or code is required");
  }

  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const ownerId = sharedOwner.id as string;

    // No joins: listSharedTasks gets away with them, but getTask on the
    // personal side documents that loadQuery hangs on some of them, so the
    // related rows are loaded separately below.
    const query = projectEvolu.createQuery((db: any) => {
      let q = db
        .selectFrom("task")
        .select([
          "id",
          "ownerId",
          "title",
          "name",
          "description",
          "status",
          "priority",
          "deadline",
          "scheduledDate",
          "isBlocked",
          "blockedReason",
          "estimate",
          "completedAt",
          "position",
          "isOnProduction",
          "deploymentStageId",
          "sprintNumber",
          "parentTaskId",
          "projectId",
          "assigneeId",
          "recurrenceType",
          "recurrenceInterval",
          "recurrenceDay",
          "recurrenceEndDate",
          "createdAt",
          // Viz effectiveCreatedAt: obnovený úkol by jinak tvrdil, že vznikl
          // v den obnovy. (app TODO-422, TODO-112)
          "originalCreatedAt",
        ])
        .where("isDeleted", "is not", SQLITE_TRUE)
        // Owner scoping in SQL, before the limit — see listSharedTasks.
        .where("ownerId", "=", ownerId);

      if (args.id) {
        q = q.where("id", "=", args.id as TaskId);
      } else {
        q = q.where("title", "=", args.code as unknown as typeof NonEmptyTrimmedString100.Output);
      }

      return q.limit(1);
    });

    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter(
      (t) => (t.ownerId as string) === ownerId
    );
    if (rows.length === 0) {
      return { error: "Shared task not found" };
    }
    const t = rows[0];

    const [projectRows, stageRows, worklogRows, checklistRows, commentRows] = await Promise.all([
      t.projectId
        ? projectEvolu.loadQuery(projectEvolu.createQuery((db: any) =>
            db.selectFrom("project").select(["id", "ownerId", "name", "code", "color"])
              .where("id", "=", t.projectId as ProjectId)
              .where("isDeleted", "is not", SQLITE_TRUE)
              .limit(1)))
        : Promise.resolve([] as any[]),
      t.deploymentStageId
        ? projectEvolu.loadQuery(projectEvolu.createQuery((db: any) =>
            db.selectFrom("deploymentStage").select(["id", "ownerId", "name", "color"])
              .where("id", "=", t.deploymentStageId as DeploymentStageId)
              .where("isDeleted", "is not", SQLITE_TRUE)
              .limit(1)))
        : Promise.resolve([] as any[]),
      projectEvolu.loadQuery(projectEvolu.createQuery((db: any) =>
        db.selectFrom("worklog").select(["ownerId", "durationMinutes"])
          .where("taskId", "=", t.id)
          .where("isDeleted", "is not", SQLITE_TRUE))),
      projectEvolu.loadQuery(projectEvolu.createQuery((db: any) =>
        db.selectFrom("checklistItem").select(["ownerId", "isChecked"])
          .where("taskId", "=", t.id)
          .where("isDeleted", "is not", SQLITE_TRUE))),
      projectEvolu.loadQuery(projectEvolu.createQuery((db: any) =>
        db.selectFrom("taskComment").select(["ownerId"])
          .where("taskId", "=", t.id)
          .where("isDeleted", "is not", SQLITE_TRUE))),
    ]);

    const mine = (rs: any[]) => rs.filter((r) => (r.ownerId as string) === ownerId);
    const worklogs = mine(worklogRows as any[]);
    const checklist = mine(checklistRows as any[]);
    const project = mine(projectRows as any[])[0];
    const stage = mine(stageRows as any[])[0];

    return {
      id: t.id,
      code: t.title,
      name: t.name,
      description: t.description,
      status: t.status,
      priority: t.priority,
      deadline: t.deadline,
      scheduledDate: t.scheduledDate,
      isBlocked: t.isBlocked === SQLITE_TRUE,
      blockedReason: t.blockedReason,
      estimate: t.estimate,
      totalLoggedMinutes: worklogs.reduce((sum: number, w: any) => sum + (w.durationMinutes || 0), 0),
      completedAt: t.completedAt,
      createdAt: effectiveCreatedAt(t),
      isOnProduction: t.isOnProduction === SQLITE_TRUE,
      sprintNumber: t.sprintNumber ?? null,
      parentTaskId: t.parentTaskId ?? null,
      assigneeId: t.assigneeId ?? null,
      checklist: {
        total: checklist.length,
        checked: checklist.filter((c: any) => c.isChecked === SQLITE_TRUE).length,
      },
      commentCount: mine(commentRows as any[]).length,
      recurrence: t.recurrenceType
        ? {
            type: t.recurrenceType,
            interval: t.recurrenceInterval ?? 1,
            day: t.recurrenceDay ?? null,
            endDate: t.recurrenceEndDate ?? null,
          }
        : null,
      deploymentStage: stage
        ? { id: stage.id, name: stage.name, color: stage.color }
        : null,
      project: project
        ? { id: project.id, name: project.name, code: project.code, color: project.color }
        : null,
      sharedOwnerId: ownerId,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedTaskTags(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const ownerId = sharedOwner.id as string;
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("taskTag")
        .innerJoin("tag", "taskTag.tagId", "tag.id")
        .select([
          "taskTag.id as taskTagId",
          "taskTag.ownerId as ownerId",
          "tag.id as tagId",
          "tag.name",
          "tag.color",
        ])
        .where("taskTag.taskId", "=", args.taskId as TaskId)
        .where("taskTag.isDeleted", "is not", SQLITE_TRUE)
        .where("tag.isDeleted", "is not", SQLITE_TRUE)
        .where("taskTag.ownerId", "=", ownerId)
    );

    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter(
      (r) => (r.ownerId as string) === ownerId
    );

    return {
      count: rows.length,
      sharedOwnerId: ownerId,
      tags: rows.map((t: any) => ({
        taskTagId: t.taskTagId,
        tagId: t.tagId,
        name: t.name,
        color: t.color,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function bulkUpdateSharedTasks(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    taskIds: string[];
    status?: string;
    priority?: string;
    assigneeId?: string | null;
    deploymentStageId?: string | null;
    sprintNumber?: number | null;
  }
) {
  await assertTierFeature("hasBulkActions");
  if (!args.taskIds || args.taskIds.length === 0) {
    throw new Error("taskIds array is required and must not be empty");
  }

  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const ownerId = sharedOwner.id as string;
    if (args.assigneeId) await assertAssignable(projectEvolu, ownerId, args.assigneeId);
    const skipped: string[] = [];

    // Build the changes first, apply them second. The waiter has to hang off a
    // mutation that is really being made: attaching it to a synthetic update
    // would insert a phantom row, because v8's update() writes with `on
    // conflict do update` and an unknown id is an insert, not an error.
    const pending: Record<string, unknown>[] = [];
    const oldById = new Map<string, Record<string, unknown>>();

    for (const taskId of args.taskIds) {
      try {
        // The row has to exist and belong to this owner, for the same reason.
        // Same guard as updateSharedTask (TODO-292).
        const existing = ((await projectEvolu.loadQuery(projectEvolu.createQuery((db: any) =>
          db.selectFrom("task").select(["id", "ownerId", ...TRACKED_TASK_FIELDS])
            .where("id", "=", taskId as TaskId)
            .where("isDeleted", "is not", SQLITE_TRUE)
            .where("ownerId", "=", ownerId)
            .limit(1)))) as any[]).filter((r) => (r.ownerId as string) === ownerId);
        if (existing.length === 0) {
          skipped.push(taskId);
          continue;
        }

        const updates: Record<string, unknown> = { id: taskId as TaskId };
        if (args.status !== undefined) {
          // Settled below, once this task's previous status is known.
          updates.status = args.status;
        }
        if (args.priority !== undefined) {
          updates.priority = args.priority;
        }
        if (args.assigneeId !== undefined) {
          updates.assigneeId = args.assigneeId ? (args.assigneeId as UserId) : null;
        }
        if (args.deploymentStageId !== undefined) {
          updates.deploymentStageId = args.deploymentStageId
            ? (args.deploymentStageId as DeploymentStageId)
            : null;
        }
        if (args.sprintNumber !== undefined) {
          updates.sprintNumber = args.sprintNumber ? Int.orThrow(args.sprintNumber) : null;
        }

        // The last way past the fix: bulk-closing shared tasks. (TODO-420)
        if (args.status === "done") {
          const outcome = await recurrenceOutcomeFor(projectEvolu, taskId, ownerId, updates);
          applyDoneOutcome(updates, outcome);
        }

        // On the settled status, after the recurrence reset may have changed it.
        const settled = resolveCompletedAt({
          status: updates.status as string | undefined,
          previousStatus: (existing[0]?.status as string) ?? null,
        });
        if (settled !== undefined) updates.completedAt = settled;

        pending.push(updates);
        // Kept for the history entries written once the update is made.
        oldById.set(taskId, existing[0] as Record<string, unknown>);
      } catch {
        skipped.push(taskId);
      }
    }

    let updatedCount = 0;
    if (pending.length > 0) {
      // One waiter for the batch, armed from every mutation. Arming only the
      // last one would hang the batch if that one threw; onSuccess resolves
      // the same promise, so extra calls are harmless.
      const waiter = createMutationWaiter();
      for (const updates of pending) {
        try {
          projectEvolu.update(
            "task",
            updates as any,
            { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
          );
          updatedCount++;
          logSharedTaskChanges(sharedOwner, updates.id as string, oldById.get(updates.id as string) ?? {}, updates);
        } catch {
          skipped.push(updates.id as string);
        }
      }
      if (updatedCount > 0) {
        await waiter.waitForSync();
      }
    }

    return {
      success: true,
      updatedCount,
      skippedCount: skipped.length,
      skippedTaskIds: skipped,
      sharedOwnerId: ownerId,
      message: `Updated ${updatedCount} shared task(s)${skipped.length ? `, skipped ${skipped.length}` : ""}`,
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function bulkDeleteSharedTasks(
  args: { sharedOwnerId: string; ownerSecret?: string; taskIds: string[]; subtasks?: SubtaskChoice }
) {
  await assertTierFeature("hasBulkActions");
  if (!args.taskIds || args.taskIds.length === 0) {
    throw new Error("taskIds array is required and must not be empty");
  }

  // Checked once up front. Inside the loop below a refusal would be caught per
  // task and reported as "skipped", with success: true. (TODO-434)
  const sharedOwner = await resolveSharedOwner(args, "write");
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");

  // The sub-tasks too, for the same reason.
  let plan: DeletionPlan;
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    plan = await planDeletion({ evolu: projectEvolu, ownerId: sharedOwner.id as string }, args.taskIds, args.subtasks);
    await detachSharedFromParent(projectEvolu, sharedOwner, plan.detach);
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }

  let deletedCount = 0;
  const skipped: string[] = [];
  const cascaded: Record<string, number> = {};

  // Reuses deleteSharedTask so the cascade stays in one place. It opens and
  // closes the owner per task, which is slower than one shared window but
  // keeps the two tools from drifting apart.
  for (const id of plan.order) {
    try {
      const result = await deleteSharedTask({
        sharedOwnerId: args.sharedOwnerId,
        ownerSecret: args.ownerSecret,
        id,
      });
      deletedCount++;
      for (const [table, count] of Object.entries(result.cascaded)) cascaded[table] = (cascaded[table] ?? 0) + count;
    } catch {
      skipped.push(id);
    }
  }

  return {
    success: true,
    deletedCount,
    skippedCount: skipped.length,
    skippedTaskIds: skipped,
    detachedSubtasks: plan.detach.length,
    cascaded,
    message: `Deleted ${deletedCount} shared task(s)${skipped.length ? `, skipped ${skipped.length}` : ""}`,
  };
}

async function listSharedActivityLog(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    taskId?: string;
    actorId?: string;
    action?: string;
    entityType?: string;
    from?: string;
    to?: string;
    limit?: number;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const ownerId = sharedOwner.id as string;
    const query = projectEvolu.createQuery((db: any) => {
      let q = db
        .selectFrom("activityLog")
        .leftJoin("task", "activityLog.taskId", "task.id")
        .select([
          "activityLog.id",
          "activityLog.ownerId as ownerId",
          "activityLog.taskId",
          "activityLog.actorId",
          "activityLog.action",
          "activityLog.entityType",
          "activityLog.field",
          "activityLog.oldValue",
          "activityLog.newValue",
          "activityLog.metadata",
          "activityLog.createdAt",
          "task.title as taskCode",
          "task.name as taskName",
        ])
        .where("activityLog.isDeleted", "is not", SQLITE_TRUE)
        // Owner scoping in SQL, before the limit — see listSharedTasks.
        .where("activityLog.ownerId", "=", ownerId)
        .orderBy("activityLog.createdAt", "desc");

      if (args.taskId) {
        q = q.where("activityLog.taskId", "=", args.taskId as TaskId);
      }
      if (args.actorId) {
        q = q.where("activityLog.actorId", "=", args.actorId);
      }
      if (args.action) {
        q = q.where("activityLog.action", "=", args.action);
      }
      if (args.entityType) {
        q = q.where("activityLog.entityType", "=", args.entityType);
      }
      if (args.from) {
        q = q.where("activityLog.createdAt", ">=", args.from);
      }
      if (args.to) {
        q = q.where("activityLog.createdAt", "<=", args.to);
      }

      return q.limit(args.limit || 50);
    });

    const rows = ((await projectEvolu.loadQuery(query)) as any[]).filter(
      (e) => (e.ownerId as string) === ownerId
    );

    return {
      count: rows.length,
      sharedOwnerId: ownerId,
      entries: rows.map((e: any) => ({
        id: e.id,
        taskId: e.taskId,
        taskCode: e.taskCode,
        taskName: e.taskName,
        actorId: e.actorId,
        action: e.action,
        entityType: e.entityType,
        field: e.field,
        oldValue: e.oldValue,
        newValue: e.newValue,
        metadata: e.metadata,
        createdAt: e.createdAt,
      })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

// --- Reading every joined shared project at once (TODO-112) ---
//
// The analytics and search tools only ever saw the personal instance, so a
// shared project's tasks were invisible to the dashboard, the workload split,
// the overdue list and the search. They cannot take a sharedOwnerId the way
// the tools above do - there is nothing project-shaped in "how much is
// overdue" - so they need every joined project at once.
//
// The naive way is a useSharedOwner plus a one-second settle per project,
// which for five projects is five seconds per call. All shared rows live in
// one instance partitioned by ownerId, so instead every owner is opened first,
// the settle is paid once, and one query covers them all.

export interface SharedProjectMeta {
  sharedOwnerId: string;
  projectId: string;
  name: string;
  code: string | null;
  color: string;
  permission: string | null;
  isOwner: boolean;
}

export interface SharedScope {
  /** The shared instance. Rows for every joined project live here. */
  projectEvolu: EvoluInstance;
  /** Owner ids to scope queries to, in SQL, before any limit. */
  ownerIds: string[];
  /** Project metadata by shared owner id, from projectRef - no query needed. */
  byOwnerId: Map<string, SharedProjectMeta>;
}

/**
 * Run `fn` with every joined shared project readable at once.
 *
 * Returns `null` when there is nothing to read (no joined projects, or the
 * shared instance is not up), so callers can skip the shared half without
 * treating it as a failure.
 */
/**
 * Which projects are shared, without touching any secret.
 *
 * `withAllSharedOwners` opens every owner, which costs a settle delay and
 * needs the ownerSecret. The guard only has to answer "is this project
 * shared", so it reads the ref table and nothing else. (TODO-318)
 */
export async function loadSharedProjectRefs(
  evolu: EvoluInstance,
): Promise<SharedProjectRefLite[]> {
  try {
    const q = evolu.createQuery((db: any) =>
      db
        .selectFrom("projectRef")
        .select(["projectId", "code", "name"])
        .where("isDeleted", "is not", SQLITE_TRUE),
    );
    const rows = (await safeLoadQuery(evolu, q)) as any[];
    return rows
      .filter((r) => r.projectId)
      .map((r) => ({
        projectId: r.projectId as string,
        code: (r.code as string) ?? null,
        name: (r.name as string) ?? null,
      }));
  } catch {
    // A guard that cannot read must not block writing. Failing open is the
    // lesser evil: the fault it prevents is a duplicate row, not data loss.
    return [];
  }
}

export async function withAllSharedOwners<T>(
  evolu: EvoluInstance,
  fn: (scope: SharedScope) => Promise<T>,
  options: { includeArchived?: boolean } = {}
): Promise<T | null> {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) return null;

  const refsQuery = evolu.createQuery((db: any) => {
    let q = db
      .selectFrom("projectRef")
      .select([
        "projectId",
        "ownerSecret",
        "sharedOwnerId",
        "name",
        "code",
        "color",
        "permission",
        "isOwner",
        "isArchived",
      ])
      .where("isDeleted", "is not", SQLITE_TRUE);
    if (!options.includeArchived) {
      q = q.where("isArchived", "is not", SQLITE_TRUE);
    }
    return q;
  });

  const refs = ((await evolu.loadQuery(refsQuery)) as any[]).filter(
    (r) => r.sharedOwnerId && r.ownerSecret
  );
  if (refs.length === 0) return null;

  const opened: ReturnType<typeof getSharedOwner>[] = [];
  const byOwnerId = new Map<string, SharedProjectMeta>();

  try {
    for (const r of refs) {
      // A single unreadable ref must not take the whole call down: the others
      // are still worth reporting.
      try {
        const owner = getSharedOwner(r.sharedOwnerId as string, r.ownerSecret as string);
        useSharedOwner(owner);
        opened.push(owner);
        byOwnerId.set(owner.id as string, {
          sharedOwnerId: owner.id as string,
          projectId: r.projectId as string,
          name: r.name as string,
          code: (r.code as string) ?? null,
          color: r.color as string,
          permission: (r.permission as string) ?? null,
          isOwner: r.isOwner === SQLITE_TRUE,
        });
      } catch {
        continue;
      }
    }

    if (opened.length === 0) return null;

    // One settle for the whole set, not one per project.
    await new Promise((resolve) => setTimeout(resolve, 1000));

    return await fn({
      projectEvolu,
      ownerIds: [...byOwnerId.keys()],
      byOwnerId,
    });
  } finally {
    for (const owner of opened) {
      stopUsingSharedOwner(owner);
    }
  }
}

export interface SharedAnalyticsTask {
  id: string;
  code: string | null;
  name: string | null;
  status: string | null;
  priority: string | null;
  deadline: string | null;
  scheduledDate: string | null;
  completedAt: string | null;
  estimate: number | null;
  assigneeId: string | null;
  isBlocked: boolean;
  recurrenceType: string | null;
  recurrenceInterval: number | null;
  recurrenceDay: string | null;
  recurrenceEndDate: string | null;
  sharedOwnerId: string;
  project: { id: string; name: string; code: string | null; color: string; isShared: true };
}

export interface SharedAnalyticsData {
  tasks: SharedAnalyticsTask[];
  worklogs: { taskId: string | null; userId: string | null; durationMinutes: number; loggedAt: string | null; sharedOwnerId: string }[];
  /**
   * Links too, so dependency analysis can answer for shared projects. (TODO-415)
   *
   * The owners are already open here; a third query costs one more read, while
   * a separate loader would mean opening them again.
   */
  links: { id: string; sourceTaskId: string | null; targetTaskId: string | null; linkType: string | null; sharedOwnerId: string }[];
}

/**
 * Every task and worklog in every joined shared project, in one pass.
 *
 * The analytics tools each apply a different predicate to the same two tables.
 * Pushing each predicate into its own shared query would mean re-opening the
 * owners per tool; loading once and filtering in JS keeps it to a single
 * settle. Returns `null` when there is nothing shared to read. (TODO-112)
 */
export async function loadSharedAnalyticsData(
  evolu: EvoluInstance
): Promise<SharedAnalyticsData | null> {
  return withAllSharedOwners(evolu, async ({ projectEvolu, ownerIds, byOwnerId }) => {
    const taskQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("task")
        .select([
          "id",
          "ownerId",
          "title",
          "name",
          "status",
          "priority",
          "deadline",
          "scheduledDate",
          "completedAt",
          "estimate",
          "assigneeId",
          "isBlocked",
          "recurrenceType",
          "recurrenceInterval",
          "recurrenceDay",
          "recurrenceEndDate",
        ])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "in", ownerIds)
    );
    const worklogQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("worklog")
        // userId so the workload split can attribute shared logged time to a
        // person. Without it the shared minutes could only be a total, which
        // is the one thing a per-user breakdown cannot use.
        .select(["ownerId", "taskId", "userId", "durationMinutes", "loggedAt"])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "in", ownerIds)
    );

    const linkQuery = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("taskLink")
        .select(["id", "ownerId", "sourceTaskId", "targetTaskId", "linkType"])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "in", ownerIds)
    );

    const [taskRows, worklogRows, linkRows] = await Promise.all([
      projectEvolu.loadQuery(taskQuery),
      projectEvolu.loadQuery(worklogQuery),
      projectEvolu.loadQuery(linkQuery),
    ]);

    const tasks = (taskRows as any[])
      .filter((t) => byOwnerId.has(t.ownerId as string))
      .map((t) => {
        const meta = byOwnerId.get(t.ownerId as string)!;
        return {
          id: t.id as string,
          code: (t.title as string) ?? null,
          name: (t.name as string) ?? null,
          status: (t.status as string) ?? null,
          priority: (t.priority as string) ?? null,
          deadline: (t.deadline as string) ?? null,
          scheduledDate: (t.scheduledDate as string) ?? null,
          completedAt: (t.completedAt as string) ?? null,
          estimate: (t.estimate as number) ?? null,
          assigneeId: (t.assigneeId as string) ?? null,
          isBlocked: t.isBlocked === SQLITE_TRUE,
          recurrenceType: (t.recurrenceType as string) ?? null,
          recurrenceInterval: (t.recurrenceInterval as number) ?? null,
          recurrenceDay: (t.recurrenceDay as string) ?? null,
          recurrenceEndDate: (t.recurrenceEndDate as string) ?? null,
          sharedOwnerId: meta.sharedOwnerId,
          project: {
            id: meta.projectId,
            name: meta.name,
            code: meta.code,
            color: meta.color,
            isShared: true as const,
          },
        };
      });

    const worklogs = (worklogRows as any[])
      .filter((w) => byOwnerId.has(w.ownerId as string))
      .map((w) => ({
        taskId: (w.taskId as string) ?? null,
        userId: (w.userId as string) ?? null,
        durationMinutes: (w.durationMinutes as number) ?? 0,
        loggedAt: (w.loggedAt as string) ?? null,
        sharedOwnerId: w.ownerId as string,
      }));

    const links = (linkRows as any[])
      .filter((l) => byOwnerId.has(l.ownerId as string))
      .map((l) => ({
        id: l.id as string,
        sourceTaskId: (l.sourceTaskId as string) ?? null,
        targetTaskId: (l.targetTaskId as string) ?? null,
        linkType: (l.linkType as string) ?? null,
        sharedOwnerId: l.ownerId as string,
      }));

    return { tasks, worklogs, links };
  });
}

/**
 * The shared counterpart of td_update_worklog.
 *
 * The app has no shared-worklog edit path of its own (useSharedProjectDatabase
 * creates and deletes only), so this fills a parity gap the app has too. It
 * writes nothing the app cannot read: a corrected duration or date on a row
 * that already exists. (TODO-112)
 */
async function updateSharedWorklog(
  args: {
    sharedOwnerId: string;
    ownerSecret?: string;
    id: string;
    durationMinutes?: number;
    description?: string | null;
    loggedAt?: string;
  }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) {
    throw new Error("Project Evolu not initialized");
  }

  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    // Settle first, then check. The other shared tools check before the settle,
    // which risks reading the row before its owner's data is there and calling a
    // real worklog missing.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Scoped by owner: an id from another project would otherwise be an insert.
    await assertRowExists(projectEvolu, "worklog", args.id, "Worklog", sharedOwner.id as string);
    const updates: Record<string, unknown> = { id: args.id as WorklogId };

    if (args.durationMinutes !== undefined) {
      assertWorklogDuration(args.durationMinutes);
      updates.durationMinutes = Int.orThrow(args.durationMinutes);
    }
    if (args.description !== undefined) {
      updates.description = args.description
        ? NonEmptyTrimmedString1000.orThrow(args.description)
        : null;
    }
    if (args.loggedAt !== undefined) {
      updates.loggedAt = EvoluString.orThrow(args.loggedAt);
    }

    const waiter = createMutationWaiter();
    projectEvolu.update("worklog", updates as any, {
      owner: sharedOwner,
      onSuccess: waiter.onSuccess, onError: waiter.onError,
    });
    await waiter.waitForSync();

    return { success: true, message: "Shared worklog updated successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function listSharedTaskLinks(
  args: { sharedOwnerId: string; ownerSecret?: string; taskId: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "read");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Scoped by owner: the shared instance holds every project's rows, so a
    // task id alone would also match a link in somebody else's project.
    const query = projectEvolu.createQuery((db: any) =>
      db
        .selectFrom("taskLink")
        .select(["id", "sourceTaskId", "targetTaskId", "linkType"])
        .where("isDeleted", "is not", SQLITE_TRUE)
        .where("ownerId", "=", sharedOwner.id)
        .where((eb: any) =>
          eb.or([
            eb("sourceTaskId", "=", args.taskId as TaskId),
            eb("targetTaskId", "=", args.taskId as TaskId),
          ])
        )
    );
    const rows = (await projectEvolu.loadQuery(query)) ?? [];
    return {
      count: rows.length,
      outgoing: rows
        .filter((l: any) => l.sourceTaskId === args.taskId)
        .map((l: any) => ({ id: l.id, linkType: l.linkType, targetTaskId: l.targetTaskId })),
      incoming: rows
        .filter((l: any) => l.targetTaskId === args.taskId)
        .map((l: any) => ({ id: l.id, linkType: l.linkType, sourceTaskId: l.sourceTaskId })),
    };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function createSharedTaskLink(
  args: { sharedOwnerId: string; ownerSecret?: string; sourceTaskId: string; targetTaskId: string; linkType?: string }
) {
  if (args.sourceTaskId === args.targetTaskId) {
    throw new Error("Cannot link a task to itself");
  }
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // Both ends must exist in THIS project, not merely somewhere in the shared
    // instance; otherwise a link could point out of the project it belongs to.
    await assertRowExists(projectEvolu, "task", args.sourceTaskId, "Source task", sharedOwner.id as string, true);
    await assertRowExists(projectEvolu, "task", args.targetTaskId, "Target task", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    const result = projectEvolu.insert(
      "taskLink",
      {
        sourceTaskId: args.sourceTaskId as TaskId,
        targetTaskId: args.targetTaskId as TaskId,
        linkType: EvoluString.orThrow(args.linkType || "blocks"),
      },
      // Without ownerId the row falls under a throwaway owner, never syncs, and
      // the write still reports success. (TODO-299)
      { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
    );
    await waiter.waitForSync();
    return { success: true, linkId: result.id, message: "Shared task link created successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

async function deleteSharedTaskLink(
  args: { sharedOwnerId: string; ownerSecret?: string; id: string }
) {
  const projectEvolu = getProjectEvolu();
  if (!projectEvolu) throw new Error("Project Evolu not initialized");
  const sharedOwner = await resolveSharedOwner(args, "write");
  useSharedOwner(sharedOwner);
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await assertRowExists(projectEvolu, "taskLink", args.id, "Task link", sharedOwner.id as string, true);
    const waiter = createMutationWaiter();
    assertMutation("deleteSharedTaskLink",
      projectEvolu.update(
        "taskLink",
        { id: args.id as TaskLinkId, isDeleted: SQLITE_TRUE } as any,
        { owner: sharedOwner, onSuccess: waiter.onSuccess, onError: waiter.onError }
      )
    );
    await waiter.waitForSync();
    return { success: true, message: "Shared task link deleted successfully" };
  } finally {
    stopUsingSharedOwner(sharedOwner);
  }
}

/**
 * The recurrence outcome of marking a shared task done. (TODO-420)
 *
 * Scoped by owner: the shared instance holds every project's rows, so an id
 * alone could read another project's task. Fields being set in the same call
 * win over the stored ones.
 */
/**
 * Refuse an assignee nobody in the project knows. (TODO-564)
 *
 * A shared task names people by their AppOwner id, so a personal `user.id` or
 * a made-up one left the task assigned to nobody, with success. The caller is
 * always a possible assignee: the owner has no `projectMember` row until
 * somebody joins, and a joiner's own may not have synced yet. (app TODO-490)
 */
async function assertAssignable(projectEvolu: any, ownerId: string, assigneeId: string): Promise<void> {
  if (assigneeId === getAppOwnerId()) return;
  const query = projectEvolu.createQuery((db: any) =>
    db.selectFrom("projectMember")
      .select(["id"])
      .where("userAppOwnerId", "=", assigneeId)
      .where("ownerId", "=", ownerId)
      .where("isDeleted", "is not", SQLITE_TRUE)
      .where("isKicked", "is not", SQLITE_TRUE)
      .where("isBlocked", "is not", SQLITE_TRUE)
      .where("isPending", "is not", SQLITE_TRUE)
      .limit(1),
  );
  if (((await projectEvolu.loadQuery(query)) ?? []).length === 0) {
    throw new Error(
      `Assignee ${assigneeId} is not an active member of this shared project. Use a userAppOwnerId from td_list_shared_members.`,
    );
  }
}

async function recurrenceOutcomeFor(
  projectEvolu: any,
  taskId: string,
  ownerId: string,
  updates: Record<string, unknown>,
) {
  const query = projectEvolu.createQuery((db: any) =>
    db.selectFrom("task")
      .select(["recurrenceType", "recurrenceInterval", "recurrenceEndDate", "recurrenceDay", "deadline"])
      .where("id", "=", taskId as TaskId)
      .where("ownerId", "=", ownerId)
      .limit(1)
  );
  const rows = ((await projectEvolu.loadQuery(query)) ?? []) as Record<string, unknown>[];
  const row = rows[0] ?? {};
  const pick = <T>(key: string): T | null => (key in updates ? updates[key] : row[key]) as T | null;
  return onMarkedDone({
    recurrenceType: pick<string>("recurrenceType"),
    recurrenceInterval: pick<number>("recurrenceInterval"),
    recurrenceEndDate: pick<string>("recurrenceEndDate"),
    recurrenceDay: pick<number>("recurrenceDay"),
    deadline: pick<string>("deadline"),
  });
}

/**
 * One row of this shared owner, or null. Used to read what an activity entry
 * names (a title, a filename) before the row is changed. Scoped by owner for
 * the same reason as every other shared read. (TODO-434)
 */
async function loadOwnedRow(
  projectEvolu: any,
  table: string,
  id: string,
  ownerId: string,
  columns: string[],
): Promise<Record<string, unknown> | null> {
  try {
    const query = projectEvolu.createQuery((db: any) =>
      db.selectFrom(table).select(columns).where("id", "=", id).where("ownerId", "=", ownerId).limit(1)
    );
    const rows = ((await projectEvolu.loadQuery(query)) ?? []) as Record<string, unknown>[];
    return rows[0] ?? null;
  } catch {
    return null;
  }
}
