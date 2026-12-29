import {
  DEFAULT_RECENT_TASKS_LIMIT,
  locales,
  notionBlockPositions,
  notionConnectionStatuses,
  notionProjectModes,
  notionProjectPropertyTypes,
  projectColors,
  REMINDER_THRESHOLD_DEFAULT_MIN,
  type User,
} from "@stt/shared";
import { isNull } from "drizzle-orm";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type { TimeFieldSettings, TrackerPropertyIds } from "../notion/tracker-properties.ts";
import type { TimeBlockLink } from "../sync/block-links.ts";
import type { SentPage } from "../sync/page-state.ts";

const timestamp = (name: string) => integer(name, { mode: "timestamp_ms" });

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  telegramId: integer("telegram_id").notNull().unique(),
  timerRevision: integer("timer_revision").notNull().default(0),
  name: text("name").notNull(),
  username: text("username"),
  photoUrl: text("photo_url"),
  botCanMessage: integer("bot_can_message", { mode: "boolean" }).notNull().default(false),
  reminderThresholdMin: integer("reminder_threshold_min")
    .notNull()
    .default(REMINDER_THRESHOLD_DEFAULT_MIN),
  showGaps: integer("show_gaps", { mode: "boolean" }).notNull().default(true),
  recentTasksLimit: integer("recent_tasks_limit")
    .$type<User["recentTasksLimit"]>()
    .notNull()
    .default(DEFAULT_RECENT_TASKS_LIMIT),
  timezone: text("timezone"),
  locale: text("locale", { enum: locales }).notNull(),
  createdAt: timestamp("created_at").notNull(),
});

export const hiddenGaps = sqliteTable(
  "hidden_gaps",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at").notNull(),
    endedAt: timestamp("ended_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.startedAt, table.endedAt] })],
);

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull(),
    userAgent: text("user_agent"),
  },
  (table) => [index("sessions_user_id_idx").on(table.userId)],
);

export const oauthStates = sqliteTable("oauth_states", {
  state: text("state").primaryKey(),
  codeVerifier: text("code_verifier").notNull(),
  nonce: text("nonce").notNull(),
  returnTo: text("return_to").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
});

export const notionOauthStates = sqliteTable("notion_oauth_states", {
  state: text("state").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expiresAt: timestamp("expires_at").notNull(),
});

export const deletedNotionPages = sqliteTable(
  "deleted_notion_pages",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    pageId: text("page_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.pageId] })],
);

export const notionConnections = sqliteTable("notion_connections", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  workspaceId: text("workspace_id").notNull(),
  workspaceName: text("workspace_name").notNull(),
  workspaceIcon: text("workspace_icon"),
  botId: text("bot_id"),
  duplicatedTemplateId: text("duplicated_template_id"),
  accessTokenEnc: text("access_token_enc"),
  refreshTokenEnc: text("refresh_token_enc"),
  status: text("status", { enum: notionConnectionStatuses }).notNull(),
  syncPausedUntil: timestamp("sync_paused_until"),
  lastSyncAt: timestamp("last_sync_at"),
  webhookEventAt: timestamp("webhook_event_at"),
  createdAt: timestamp("created_at").notNull(),
});

export const notionDatabases = sqliteTable(
  "notion_databases",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    connectionId: text("connection_id")
      .notNull()
      .references(() => notionConnections.id, { onDelete: "cascade" }),
    databaseId: text("database_id").notNull(),
    dataSourceId: text("data_source_id").notNull(),
    title: text("title").notNull(),
    propertyIds: text("property_ids", { mode: "json" }).$type<TrackerPropertyIds>().notNull(),
    projectMode: text("project_mode", { enum: notionProjectModes }).notNull(),
    projectPropId: text("project_prop_id"),
    projectPropName: text("project_prop_name"),
    projectPropType: text("project_prop_type", { enum: notionProjectPropertyTypes }),
    blockPosition: text("block_position", { enum: notionBlockPositions }).notNull(),
    timeProperties: integer("time_properties", { mode: "boolean" }).notNull().default(true),
    timeFieldSettings: text("time_field_settings", { mode: "json" }).$type<TimeFieldSettings>(),
    statusPropId: text("status_prop_id"),
    statusPropName: text("status_prop_name"),
    skippedStatusIds: text("skipped_status_ids", { mode: "json" }).$type<string[]>(),
    pullCursor: timestamp("pull_cursor"),
    pullNextCursor: text("pull_next_cursor"),
    pullLatestEdit: timestamp("pull_latest_edit"),
    pulledAt: timestamp("pulled_at"),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("notion_databases_user_data_source_idx").on(table.userId, table.dataSourceId),
  ],
);

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    color: text("color", { enum: projectColors }).notNull(),
    notionDatabaseId: text("notion_database_id").references(() => notionDatabases.id),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [index("projects_user_id_idx").on(table.userId)],
);

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id),
    title: text("title").notNull(),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    notionDatabaseId: text("notion_database_id").references(() => notionDatabases.id),
    notionPageId: text("notion_page_id"),
    notionPageUrl: text("notion_page_url"),
    notionSent: text("notion_sent", { mode: "json" }).$type<SentPage>(),
    notionDefaultProject: integer("notion_default_project", { mode: "boolean" })
      .notNull()
      .default(false),
    notionSyncedAt: timestamp("notion_synced_at"),
    notionBlockPosition: text("notion_block_position", { enum: notionBlockPositions }),
    notionBlock: text("notion_block", { mode: "json" }).$type<TimeBlockLink>(),
    titleChangedAt: timestamp("title_changed_at"),
    projectChangedAt: timestamp("project_changed_at"),
    archivedAt: timestamp("archived_at"),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at").notNull(),
  },
  (table) => [
    index("tasks_user_id_idx").on(table.userId),
    index("tasks_project_id_idx").on(table.projectId),
  ],
);

export const timeEntries = sqliteTable(
  "time_entries",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    startedAt: timestamp("started_at").notNull(),
    endedAt: timestamp("ended_at"),
    note: text("note").notNull().default(""),
    runId: text("run_id"),
    startedAtEditedAt: timestamp("started_at_edited_at"),
    endedAtEditedAt: timestamp("ended_at_edited_at"),
    noteEditedAt: timestamp("note_edited_at"),
    deletedAt: timestamp("deleted_at"),
    notionBlockId: text("notion_block_id"),
    notionLine: text("notion_line"),
    remindedAt: timestamp("reminded_at"),
  },
  (table) => [
    index("time_entries_user_id_idx").on(table.userId),
    index("time_entries_task_started_idx").on(table.taskId, table.startedAt),
    uniqueIndex("time_entries_running_task_idx").on(table.taskId).where(isNull(table.endedAt)),
  ],
);

export const timerRuns = sqliteTable(
  "timer_runs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    entryId: text("entry_id")
      .notNull()
      .references(() => timeEntries.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at").notNull(),
    stoppedAt: timestamp("stopped_at"),
    manual: integer("manual", { mode: "boolean" }).notNull().default(false),
    endedAtEditedAt: timestamp("ended_at_edited_at"),
    note: text("note").notNull().default(""),
    noteEditedAt: timestamp("note_edited_at"),
    seq: integer("seq").notNull().default(0),
  },
  (table) => [
    index("timer_runs_entry_seq_idx").on(table.entryId, table.seq),
    index("timer_runs_user_id_idx").on(table.userId),
  ],
);

export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    status: integer("status").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.key] }),
    index("idempotency_keys_user_created_idx").on(table.userId, table.createdAt),
  ],
);

export const syncOutbox = sqliteTable(
  "sync_outbox",
  {
    taskId: text("task_id")
      .primaryKey()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    attempts: integer("attempts").notNull().default(0),
    nextTryAt: timestamp("next_try_at").notNull(),
    lastError: text("last_error"),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [index("sync_outbox_user_next_try_idx").on(table.userId, table.nextTryAt)],
);
