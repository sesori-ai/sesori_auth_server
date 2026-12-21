import type { ProductAnalyticsExternalQueryRow } from "../api/product-analytics-export-api.js";
import { InternalServerError } from "../lib/errors.js";
import type {
  ProductAnalyticsDesktopEvent,
  ProductAnalyticsExportRow,
  ProductAnalyticsExportRunMetadata,
  ProductAnalyticsExportTableField,
  ProductAnalyticsSetupCohortRow,
} from "../models/product-analytics-export.js";
import { ProductAnalyticsEventName } from "../types/product-analytics.js";

const runIdPattern = /^[a-z0-9_]{8,80}$/;
const userKeyPattern = /^[a-f0-9]{64}$/;

const milestoneSchema: ProductAnalyticsExportTableField[] = [
  { name: "user_key", type: "STRING", mode: "REQUIRED" },
  { name: "account_created_at", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "notification_registered_at", type: "TIMESTAMP", mode: "NULLABLE" },
  { name: "bridge_registered_at", type: "TIMESTAMP", mode: "NULLABLE" },
  { name: "legacy_first_metadata_request_at", type: "TIMESTAMP", mode: "NULLABLE" },
  { name: "exported_at", type: "TIMESTAMP", mode: "REQUIRED" },
];

const cohortSchema: ProductAnalyticsExportTableField[] = [
  { name: "cohort_week", type: "DATE", mode: "REQUIRED" },
  { name: "total_accounts", type: "INTEGER", mode: "REQUIRED" },
  { name: "enabled_accounts", type: "INTEGER", mode: "REQUIRED" },
  { name: "notification_registered_within_1_day", type: "INTEGER", mode: "REQUIRED" },
  { name: "notification_registered_within_7_days", type: "INTEGER", mode: "REQUIRED" },
  { name: "notification_registered_within_30_days", type: "INTEGER", mode: "REQUIRED" },
  { name: "bridge_registered_within_1_day", type: "INTEGER", mode: "REQUIRED" },
  { name: "bridge_registered_within_7_days", type: "INTEGER", mode: "REQUIRED" },
  { name: "bridge_registered_within_30_days", type: "INTEGER", mode: "REQUIRED" },
  { name: "legacy_first_metadata_request_within_1_day", type: "INTEGER", mode: "REQUIRED" },
  { name: "legacy_first_metadata_request_within_7_days", type: "INTEGER", mode: "REQUIRED" },
  { name: "legacy_first_metadata_request_within_30_days", type: "INTEGER", mode: "REQUIRED" },
  { name: "exported_at", type: "TIMESTAMP", mode: "REQUIRED" },
];

const runMetadataSchema: ProductAnalyticsExportTableField[] = [
  { name: "run_id", type: "STRING", mode: "REQUIRED" },
  { name: "run_cutoff", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "preference_scan_cutoff", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "control_updated_at", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "users_scanned", type: "INTEGER", mode: "REQUIRED" },
  { name: "source_suppressed_users", type: "INTEGER", mode: "REQUIRED" },
  { name: "internal_users", type: "INTEGER", mode: "REQUIRED" },
  { name: "external_accounts", type: "INTEGER", mode: "REQUIRED" },
  { name: "enabled_accounts", type: "INTEGER", mode: "REQUIRED" },
  { name: "opted_out_accounts", type: "INTEGER", mode: "REQUIRED" },
  { name: "preference_after_cutoff_accounts", type: "INTEGER", mode: "REQUIRED" },
  { name: "late_preference_rows_removed", type: "INTEGER", mode: "REQUIRED" },
  { name: "milestone_rows_published", type: "INTEGER", mode: "REQUIRED" },
  { name: "cohort_rows_published", type: "INTEGER", mode: "REQUIRED" },
  { name: "published_at", type: "TIMESTAMP", mode: "REQUIRED" },
  // Added after initial deployment; BigQuery ALTER TABLE ADD COLUMN appends at
  // the end and the schema assertion compares field order exactly.
  { name: "pre_creation_milestones_dropped", type: "INTEGER", mode: "NULLABLE" },
];

const exportStateSchema: ProductAnalyticsExportTableField[] = [
  { name: "state_key", type: "STRING", mode: "REQUIRED" },
  { name: "active_run_id", type: "STRING", mode: "NULLABLE" },
  { name: "lease_expires_at", type: "TIMESTAMP", mode: "NULLABLE" },
  { name: "last_published_run_id", type: "STRING", mode: "NULLABLE" },
  { name: "last_published_cutoff", type: "TIMESTAMP", mode: "NULLABLE" },
  { name: "updated_at", type: "TIMESTAMP", mode: "REQUIRED" },
];

const desktopEventParamColumns = [
  "activation_schema_version",
  "inventory_state",
  "activity_state",
  "submission_kind",
  "input_mode",
  "workspace_kind",
  "failure_reason",
  "decision",
  "change_state",
  "surface",
  "channel",
  "method",
  "os",
  "screen",
  "feedback_answer",
  "feedback_input",
  "feedback_source",
  // Added after initial deployment; ALTER TABLE ADD COLUMN appends at the end.
  "file_count",
  "file_source",
  // NULL for message events from desktop versions that predate it.
  "harness",
  "outcome",
  "entry",
  "switch_source",
  "target_online",
  "action",
  "pinned",
  // NULL for voice events from desktop versions that predate them.
  "voice_finish",
  "voice_mode",
  // scheduled_task_saved; auto_compact only for same-session tasks.
  "repeat_kind",
  "run_mode",
  "approval_mode",
  "missed_run_policy",
  "auto_compact",
  // question_page_finished.
  "question_count",
  "has_images",
  // harness_turn_usage; the cache counts are NULL when the harness doesn't report them.
  "input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
];

// Every other wire param is stored under its own name.
const desktopEventColumnByRenamedParam = new Map([
  ["answer", "feedback_answer"],
  ["input", "feedback_input"],
  ["source", "feedback_source"],
  // Only voice_transcription_completed sends these; the prefix keeps `mode`
  // apart from the message events' input_mode.
  ["finish", "voice_finish"],
  ["mode", "voice_mode"],
]);

function desktopEventColumn(input: { eventName: ProductAnalyticsEventName; param: string }): string {
  // prompt_files_sent's `source` says where its files came from, not where feedback did.
  if (input.eventName === ProductAnalyticsEventName.PromptFilesSent && input.param === "source") {
    return "file_source";
  }

  // computer_switched's `source` says where a computer switch started.
  if (input.eventName === ProductAnalyticsEventName.ComputerSwitched && input.param === "source") {
    return "switch_source";
  }

  return desktopEventColumnByRenamedParam.get(input.param) ?? input.param;
}

// The order has to match the deployed DDL, because the schema check and the
// promotion's SELECT * both rely on it.
const desktopEventSchema: ProductAnalyticsExportTableField[] = [
  { name: "event_name", type: "STRING", mode: "REQUIRED" },
  { name: "source_export_date", type: "DATE", mode: "REQUIRED" },
  { name: "received_at", type: "TIMESTAMP", mode: "REQUIRED" },
  { name: "occurred_at_micros", type: "INTEGER", mode: "REQUIRED" },
  { name: "schema_version", type: "INTEGER", mode: "REQUIRED" },
  { name: "user_key", type: "STRING", mode: "REQUIRED" },
  { name: "platform", type: "STRING", mode: "REQUIRED" },
  { name: "app_version", type: "STRING", mode: "REQUIRED" },
  ...desktopEventParamColumns.map((name) => ({ name, type: "STRING", mode: "NULLABLE" })),
];

export const productAnalyticsPermanentTableSchemas = new Map<string, ProductAnalyticsExportTableField[]>([
  ["auth_user_milestones", milestoneSchema],
  ["auth_weekly_setup_cohorts", cohortSchema],
  ["desktop_product_events", desktopEventSchema],
  ["product_analytics_export_runs", runMetadataSchema],
  ["product_analytics_export_state", exportStateSchema],
]);

export type ProductAnalyticsExportRun = {
  runId: string;
  milestoneStagingTableId: string;
  cohortStagingTableId: string;
  desktopEventStagingTableId: string;
};

type ProductAnalyticsExportDataApi = {
  readonly datasetReference: string;
  createTable(input: {
    tableId: string;
    schema: ProductAnalyticsExportTableField[];
    expiresAt: Date | null;
    ifNotExists: boolean;
  }): Promise<void>;
  getTableSchema(input: { tableId: string }): Promise<ProductAnalyticsExportTableField[]>;
  query(input: { sql: string; params?: Record<string, unknown> }): Promise<ProductAnalyticsExternalQueryRow[]>;
  deleteTable(input: { tableId: string }): Promise<void>;
};

function integerFromBigQuery(input: unknown): number | null {
  const value =
    typeof input === "object" && input !== null && "value" in input ? (input as { value: unknown }).value : input;
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function stringFromBigQuery(input: unknown): string | null {
  const value =
    typeof input === "object" && input !== null && "value" in input ? (input as { value: unknown }).value : input;
  return typeof value === "string" ? value : null;
}

function utcDateString(input: { date: Date }): string {
  return input.date.toISOString().slice(0, 10);
}

function normalizedSchema(
  fields: ProductAnalyticsExportTableField[],
): Array<{ name: string; type: string; mode: string }> {
  return fields.map((field) => ({
    name: field.name.toLowerCase(),
    type: field.type.toUpperCase(),
    mode: (field.mode ?? "NULLABLE").toUpperCase(),
  }));
}

export class ProductAnalyticsExportRepository {
  readonly #api: ProductAnalyticsExportDataApi;

  constructor(deps: { api: ProductAnalyticsExportDataApi }) {
    this.#api = deps.api;
  }

  async beginRun(input: { runId: string; runCutoff: Date; expiresAt: Date }): Promise<ProductAnalyticsExportRun> {
    if (
      !runIdPattern.test(input.runId) ||
      Number.isNaN(input.runCutoff.getTime()) ||
      Number.isNaN(input.expiresAt.getTime()) ||
      input.runCutoff >= input.expiresAt
    ) {
      throw new InternalServerError({ debugMessage: "Invalid product analytics export run" });
    }
    const run = {
      runId: input.runId,
      milestoneStagingTableId: `auth_user_milestones_staging_${input.runId}`,
      cohortStagingTableId: `auth_weekly_setup_cohorts_staging_${input.runId}`,
      desktopEventStagingTableId: `desktop_product_events_staging_${input.runId}`,
    };
    this.#assertRun({ run });
    await this.#assertPermanentSchemas();
    await this.#acquireLease({ run, runCutoff: input.runCutoff, expiresAt: input.expiresAt });
    try {
      await this.#api.createTable({
        tableId: run.milestoneStagingTableId,
        schema: milestoneSchema,
        expiresAt: input.expiresAt,
        ifNotExists: false,
      });
      await this.#api.createTable({
        tableId: run.cohortStagingTableId,
        schema: cohortSchema,
        expiresAt: input.expiresAt,
        ifNotExists: false,
      });
      await this.#api.createTable({
        tableId: run.desktopEventStagingTableId,
        schema: desktopEventSchema,
        expiresAt: input.expiresAt,
        ifNotExists: false,
      });
      return run;
    } catch (error) {
      const cleanupResults = await Promise.allSettled([
        this.#api.deleteTable({ tableId: run.milestoneStagingTableId }),
        this.#api.deleteTable({ tableId: run.cohortStagingTableId }),
        this.#api.deleteTable({ tableId: run.desktopEventStagingTableId }),
        this.#releaseLease({ run }),
      ]);
      const cleanupFailureCount = cleanupResults.filter((result) => result.status === "rejected").length;
      if (cleanupFailureCount > 0) {
        console.error("[ProductAnalyticsExport] Begin-run cleanup failed", { cleanupFailureCount });
      }
      throw error;
    }
  }

  async appendMilestones(input: { run: ProductAnalyticsExportRun; rows: ProductAnalyticsExportRow[] }): Promise<void> {
    this.#assertRun({ run: input.run });
    if (input.rows.length === 0) {
      return;
    }
    const rows = input.rows.map((row) => ({
      user_key: row.userKey,
      account_created_at: row.accountCreatedAt.toISOString(),
      notification_registered_at: row.notificationRegisteredAt?.toISOString() ?? null,
      bridge_registered_at: row.bridgeRegisteredAt?.toISOString() ?? null,
      legacy_first_metadata_request_at: row.legacyFirstMetadataRequestAt?.toISOString() ?? null,
      exported_at: row.exportedAt.toISOString(),
    }));
    await this.#api.query({
      sql: `
        INSERT INTO \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\` (
          user_key,
          account_created_at,
          notification_registered_at,
          bridge_registered_at,
          legacy_first_metadata_request_at,
          exported_at
        )
        SELECT
          JSON_VALUE(row, '$.user_key'),
          TIMESTAMP(JSON_VALUE(row, '$.account_created_at')),
          CASE WHEN JSON_VALUE(row, '$.notification_registered_at') IS NULL THEN NULL ELSE TIMESTAMP(JSON_VALUE(row, '$.notification_registered_at')) END,
          CASE WHEN JSON_VALUE(row, '$.bridge_registered_at') IS NULL THEN NULL ELSE TIMESTAMP(JSON_VALUE(row, '$.bridge_registered_at')) END,
          CASE WHEN JSON_VALUE(row, '$.legacy_first_metadata_request_at') IS NULL THEN NULL ELSE TIMESTAMP(JSON_VALUE(row, '$.legacy_first_metadata_request_at')) END,
          TIMESTAMP(JSON_VALUE(row, '$.exported_at'))
        FROM UNNEST(JSON_QUERY_ARRAY(@rows_json)) AS row
      `,
      params: { rows_json: JSON.stringify(rows) },
    });
  }

  async appendDesktopEvents(input: {
    run: ProductAnalyticsExportRun;
    events: ProductAnalyticsDesktopEvent[];
  }): Promise<void> {
    this.#assertRun({ run: input.run });
    if (input.events.length === 0) {
      return;
    }
    const rows = input.events.map((event) => ({
      // An absent param reads back as NULL through JSON_VALUE.
      ...Object.fromEntries(
        Object.entries(event.params).map(([param, value]) => [
          desktopEventColumn({ eventName: event.eventName, param }),
          value,
        ]),
      ),
      event_name: event.eventName,
      source_export_date: utcDateString({ date: event.receivedAt }),
      received_at: event.receivedAt.toISOString(),
      // A string, so a 16 digit value can't pick up JSON number formatting.
      occurred_at_micros: String(event.occurredAtMicros),
      schema_version: event.schemaVersion,
      user_key: event.userKey,
      platform: event.platform,
      app_version: event.appVersion,
    }));
    await this.#api.query({
      sql: `
        INSERT INTO \`${this.#api.datasetReference}.${input.run.desktopEventStagingTableId}\` (
          event_name,
          source_export_date,
          received_at,
          occurred_at_micros,
          schema_version,
          user_key,
          platform,
          app_version,
          ${desktopEventParamColumns.join(",\n          ")}
        )
        SELECT
          JSON_VALUE(row, '$.event_name'),
          CAST(JSON_VALUE(row, '$.source_export_date') AS DATE),
          TIMESTAMP(JSON_VALUE(row, '$.received_at')),
          CAST(JSON_VALUE(row, '$.occurred_at_micros') AS INT64),
          CAST(JSON_VALUE(row, '$.schema_version') AS INT64),
          JSON_VALUE(row, '$.user_key'),
          JSON_VALUE(row, '$.platform'),
          JSON_VALUE(row, '$.app_version'),
          ${desktopEventParamColumns.map((column) => `JSON_VALUE(row, '$.${column}')`).join(",\n          ")}
        FROM UNNEST(JSON_QUERY_ARRAY(@rows_json)) AS row
      `,
      params: { rows_json: JSON.stringify(rows) },
    });
  }

  async writeCohorts(input: { run: ProductAnalyticsExportRun; rows: ProductAnalyticsSetupCohortRow[] }): Promise<void> {
    this.#assertRun({ run: input.run });
    if (input.rows.length === 0) {
      return;
    }
    const rows = input.rows.map((row) => ({
      cohort_week: row.cohortWeek,
      total_accounts: row.totalAccounts,
      enabled_accounts: row.enabledAccounts,
      notification_registered_within_1_day: row.notificationRegisteredWithin1Day,
      notification_registered_within_7_days: row.notificationRegisteredWithin7Days,
      notification_registered_within_30_days: row.notificationRegisteredWithin30Days,
      bridge_registered_within_1_day: row.bridgeRegisteredWithin1Day,
      bridge_registered_within_7_days: row.bridgeRegisteredWithin7Days,
      bridge_registered_within_30_days: row.bridgeRegisteredWithin30Days,
      legacy_first_metadata_request_within_1_day: row.legacyFirstMetadataRequestWithin1Day,
      legacy_first_metadata_request_within_7_days: row.legacyFirstMetadataRequestWithin7Days,
      legacy_first_metadata_request_within_30_days: row.legacyFirstMetadataRequestWithin30Days,
      exported_at: row.exportedAt.toISOString(),
    }));
    await this.#api.query({
      sql: `
        INSERT INTO \`${this.#api.datasetReference}.${input.run.cohortStagingTableId}\` (
          cohort_week,
          total_accounts,
          enabled_accounts,
          notification_registered_within_1_day,
          notification_registered_within_7_days,
          notification_registered_within_30_days,
          bridge_registered_within_1_day,
          bridge_registered_within_7_days,
          bridge_registered_within_30_days,
          legacy_first_metadata_request_within_1_day,
          legacy_first_metadata_request_within_7_days,
          legacy_first_metadata_request_within_30_days,
          exported_at
        )
        SELECT
          DATE(JSON_VALUE(row, '$.cohort_week')),
          CAST(JSON_VALUE(row, '$.total_accounts') AS INT64),
          CAST(JSON_VALUE(row, '$.enabled_accounts') AS INT64),
          CAST(JSON_VALUE(row, '$.notification_registered_within_1_day') AS INT64),
          CAST(JSON_VALUE(row, '$.notification_registered_within_7_days') AS INT64),
          CAST(JSON_VALUE(row, '$.notification_registered_within_30_days') AS INT64),
          CAST(JSON_VALUE(row, '$.bridge_registered_within_1_day') AS INT64),
          CAST(JSON_VALUE(row, '$.bridge_registered_within_7_days') AS INT64),
          CAST(JSON_VALUE(row, '$.bridge_registered_within_30_days') AS INT64),
          CAST(JSON_VALUE(row, '$.legacy_first_metadata_request_within_1_day') AS INT64),
          CAST(JSON_VALUE(row, '$.legacy_first_metadata_request_within_7_days') AS INT64),
          CAST(JSON_VALUE(row, '$.legacy_first_metadata_request_within_30_days') AS INT64),
          TIMESTAMP(JSON_VALUE(row, '$.exported_at'))
        FROM UNNEST(JSON_QUERY_ARRAY(@rows_json)) AS row
      `,
      params: { rows_json: JSON.stringify(rows) },
    });
  }

  async removeUserKeys(input: { run: ProductAnalyticsExportRun; userKeys: string[] }): Promise<Map<string, number>> {
    this.#assertRun({ run: input.run });
    if (input.userKeys.some((userKey) => !userKeyPattern.test(userKey))) {
      throw new InternalServerError({ debugMessage: "Invalid product analytics exclusion key" });
    }
    if (input.userKeys.length === 0) {
      return new Map();
    }
    const rows = await this.#api.query({
      sql: `
        SELECT
          FORMAT_DATE('%F', DATE_TRUNC(DATE(account_created_at), WEEK(MONDAY))) AS cohort_week,
          COUNT(*) AS removed_count
        FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`
        WHERE user_key IN UNNEST(@user_keys)
        GROUP BY cohort_week
      `,
      params: { user_keys: input.userKeys },
    });
    await this.#api.query({
      sql: `
        DELETE FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`
        WHERE user_key IN UNNEST(@user_keys)
      `,
      params: { user_keys: input.userKeys },
    });
    return new Map(
      rows.map((row) => {
        const cohortWeek = stringFromBigQuery(row.cohort_week);
        const removedCount = integerFromBigQuery(row.removed_count);
        if (!cohortWeek || removedCount === null) {
          throw new InternalServerError({ debugMessage: "Malformed product analytics removed-key count" });
        }
        return [cohortWeek, removedCount];
      }),
    );
  }

  async validateAndPromote(input: {
    run: ProductAnalyticsExportRun;
    expectedMilestoneRows: number;
    expectedTotalAccounts: number;
    expectedEnabledAccounts: number;
    expectedDesktopEventRows: number;
    desktopEventWindow: { start: Date; end: Date };
    metadata: ProductAnalyticsExportRunMetadata;
  }): Promise<void> {
    this.#assertRun({ run: input.run });
    const metadataCounts = [
      input.expectedDesktopEventRows,
      input.metadata.usersScanned,
      input.metadata.sourceSuppressedUsers,
      input.metadata.internalUsers,
      input.metadata.externalAccounts,
      input.metadata.enabledAccounts,
      input.metadata.optedOutAccounts,
      input.metadata.preferenceAfterCutoffAccounts,
      input.metadata.latePreferenceRowsRemoved,
      input.metadata.milestoneRowsPublished,
      input.metadata.cohortRowsPublished,
      input.metadata.preCreationMilestonesDropped,
    ];
    if (
      input.metadata.runId !== input.run.runId ||
      input.metadata.enabledAccounts !== input.expectedEnabledAccounts ||
      input.metadata.externalAccounts !== input.expectedTotalAccounts ||
      input.metadata.milestoneRowsPublished !== input.expectedMilestoneRows ||
      metadataCounts.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      [
        input.metadata.runCutoff,
        input.metadata.preferenceScanCutoff,
        input.metadata.controlUpdatedAt,
        input.desktopEventWindow.start,
        input.desktopEventWindow.end,
      ].some((value) => Number.isNaN(value.getTime()))
    ) {
      throw new InternalServerError({ debugMessage: "Invalid product analytics export metadata" });
    }
    const validationRows = await this.#api.query({
      sql: `
        SELECT
          (SELECT COUNT(*) FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`) AS milestone_rows,
          (SELECT COUNT(*) - COUNT(DISTINCT user_key) FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`) AS duplicate_keys,
          (SELECT COUNTIF(NOT REGEXP_CONTAINS(user_key, r'^[a-f0-9]{64}$')) FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`) AS invalid_keys,
          (SELECT COUNTIF(
            account_created_at > exported_at OR
            (notification_registered_at IS NOT NULL AND (notification_registered_at < account_created_at OR notification_registered_at > exported_at)) OR
            (bridge_registered_at IS NOT NULL AND (bridge_registered_at < account_created_at OR bridge_registered_at > exported_at)) OR
            (legacy_first_metadata_request_at IS NOT NULL AND (legacy_first_metadata_request_at < account_created_at OR legacy_first_metadata_request_at > exported_at))
          ) FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`) AS invalid_timestamps,
          (SELECT COALESCE(SUM(total_accounts), 0) FROM \`${this.#api.datasetReference}.${input.run.cohortStagingTableId}\`) AS total_accounts,
          (SELECT COALESCE(SUM(enabled_accounts), 0) FROM \`${this.#api.datasetReference}.${input.run.cohortStagingTableId}\`) AS enabled_accounts,
          (SELECT COUNTIF(
            total_accounts < 0 OR enabled_accounts < 0 OR enabled_accounts > total_accounts OR
            notification_registered_within_1_day < 0 OR
            notification_registered_within_1_day > notification_registered_within_7_days OR
            notification_registered_within_7_days > notification_registered_within_30_days OR
            notification_registered_within_30_days > total_accounts OR
            bridge_registered_within_1_day < 0 OR
            bridge_registered_within_1_day > bridge_registered_within_7_days OR
            bridge_registered_within_7_days > bridge_registered_within_30_days OR
            bridge_registered_within_30_days > total_accounts OR
            legacy_first_metadata_request_within_1_day < 0 OR
            legacy_first_metadata_request_within_1_day > legacy_first_metadata_request_within_7_days OR
            legacy_first_metadata_request_within_7_days > legacy_first_metadata_request_within_30_days OR
            legacy_first_metadata_request_within_30_days > total_accounts
          ) FROM \`${this.#api.datasetReference}.${input.run.cohortStagingTableId}\`) AS invalid_cohorts,
          (SELECT COUNT(*) FROM \`${this.#api.datasetReference}.${input.run.desktopEventStagingTableId}\`) AS desktop_event_rows
      `,
    });
    const row = validationRows[0];
    const values = row
      ? [
          row.milestone_rows,
          row.duplicate_keys,
          row.invalid_keys,
          row.invalid_timestamps,
          row.total_accounts,
          row.enabled_accounts,
          row.invalid_cohorts,
          row.desktop_event_rows,
        ].map(integerFromBigQuery)
      : [];
    if (
      values.length !== 8 ||
      values.some((value) => value === null) ||
      values[0] !== input.expectedMilestoneRows ||
      values[1] !== 0 ||
      values[2] !== 0 ||
      values[3] !== 0 ||
      values[4] !== input.expectedTotalAccounts ||
      values[5] !== input.expectedEnabledAccounts ||
      values[6] !== 0 ||
      values[7] !== input.expectedDesktopEventRows
    ) {
      throw new InternalServerError({ debugMessage: "Product analytics export validation failed" });
    }

    await this.#api.query({
      sql: `
        BEGIN TRANSACTION;
        ASSERT (
          SELECT COUNT(*) = 1
          FROM \`${this.#api.datasetReference}.product_analytics_export_state\`
          WHERE state_key = 'singleton'
            AND active_run_id = @run_id
            AND lease_expires_at > CURRENT_TIMESTAMP()
            AND (last_published_cutoff IS NULL OR last_published_cutoff < TIMESTAMP(@run_cutoff))
        ) AS 'Export lease lost or run cutoff is not newer than the published snapshot';
        DELETE FROM \`${this.#api.datasetReference}.auth_user_milestones\` WHERE TRUE;
        INSERT INTO \`${this.#api.datasetReference}.auth_user_milestones\`
        SELECT * FROM \`${this.#api.datasetReference}.${input.run.milestoneStagingTableId}\`;
        DELETE FROM \`${this.#api.datasetReference}.auth_weekly_setup_cohorts\` WHERE TRUE;
        INSERT INTO \`${this.#api.datasetReference}.auth_weekly_setup_cohorts\`
        SELECT * FROM \`${this.#api.datasetReference}.${input.run.cohortStagingTableId}\`;
        DELETE FROM \`${this.#api.datasetReference}.desktop_product_events\`
        WHERE source_export_date >= CAST(@desktop_window_start AS DATE)
          AND source_export_date < CAST(@desktop_window_end AS DATE);
        INSERT INTO \`${this.#api.datasetReference}.desktop_product_events\`
        SELECT * FROM \`${this.#api.datasetReference}.${input.run.desktopEventStagingTableId}\`;
        INSERT INTO \`${this.#api.datasetReference}.product_analytics_export_runs\` (
          run_id,
          run_cutoff,
          preference_scan_cutoff,
          control_updated_at,
          users_scanned,
          source_suppressed_users,
          internal_users,
          external_accounts,
          enabled_accounts,
          opted_out_accounts,
          preference_after_cutoff_accounts,
          late_preference_rows_removed,
          milestone_rows_published,
          cohort_rows_published,
          pre_creation_milestones_dropped,
          published_at
        ) VALUES (
          @run_id,
          TIMESTAMP(@run_cutoff),
          TIMESTAMP(@preference_scan_cutoff),
          TIMESTAMP(@control_updated_at),
          @users_scanned,
          @source_suppressed_users,
          @internal_users,
          @external_accounts,
          @enabled_accounts,
          @opted_out_accounts,
          @preference_after_cutoff_accounts,
          @late_preference_rows_removed,
          @milestone_rows_published,
          @cohort_rows_published,
          @pre_creation_milestones_dropped,
          CURRENT_TIMESTAMP()
        );
        UPDATE \`${this.#api.datasetReference}.product_analytics_export_state\`
        SET
          active_run_id = NULL,
          lease_expires_at = NULL,
          last_published_run_id = @run_id,
          last_published_cutoff = TIMESTAMP(@run_cutoff),
          updated_at = CURRENT_TIMESTAMP()
        WHERE state_key = 'singleton' AND active_run_id = @run_id;
        ASSERT @@row_count = 1 AS 'Export state promotion guard failed';
        COMMIT TRANSACTION;
      `,
      params: {
        run_id: input.metadata.runId,
        run_cutoff: input.metadata.runCutoff.toISOString(),
        preference_scan_cutoff: input.metadata.preferenceScanCutoff.toISOString(),
        control_updated_at: input.metadata.controlUpdatedAt.toISOString(),
        users_scanned: input.metadata.usersScanned,
        source_suppressed_users: input.metadata.sourceSuppressedUsers,
        internal_users: input.metadata.internalUsers,
        external_accounts: input.metadata.externalAccounts,
        enabled_accounts: input.metadata.enabledAccounts,
        opted_out_accounts: input.metadata.optedOutAccounts,
        preference_after_cutoff_accounts: input.metadata.preferenceAfterCutoffAccounts,
        late_preference_rows_removed: input.metadata.latePreferenceRowsRemoved,
        milestone_rows_published: input.metadata.milestoneRowsPublished,
        cohort_rows_published: input.metadata.cohortRowsPublished,
        pre_creation_milestones_dropped: input.metadata.preCreationMilestonesDropped,
        desktop_window_start: utcDateString({ date: input.desktopEventWindow.start }),
        desktop_window_end: utcDateString({ date: input.desktopEventWindow.end }),
      },
    });
  }

  async cleanup(input: { run: ProductAnalyticsExportRun }): Promise<void> {
    this.#assertRun({ run: input.run });
    // Lease release is a no-op after successful promotion, but remains a
    // safety net for every interrupted or rejected run.
    const results = await Promise.allSettled([
      this.#api.deleteTable({ tableId: input.run.milestoneStagingTableId }),
      this.#api.deleteTable({ tableId: input.run.cohortStagingTableId }),
      this.#api.deleteTable({ tableId: input.run.desktopEventStagingTableId }),
      this.#releaseLease({ run: input.run }),
    ]);
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length > 0) {
      throw new AggregateError(failures, "Product analytics export cleanup failed");
    }
  }

  async #assertPermanentSchemas(): Promise<void> {
    // Permanent schemas belong to the deployment identity; fail before
    // leasing so this runtime cannot publish through a drifted contract.
    const schemas = await Promise.all(
      [...productAnalyticsPermanentTableSchemas].map(async ([tableId, expectedSchema]) => ({
        tableId,
        expectedSchema,
        actualSchema: await this.#api.getTableSchema({ tableId }),
      })),
    );
    for (const { tableId, expectedSchema, actualSchema } of schemas) {
      if (JSON.stringify(normalizedSchema(actualSchema)) !== JSON.stringify(normalizedSchema(expectedSchema))) {
        throw new InternalServerError({ debugMessage: `Unexpected product analytics schema for ${tableId}` });
      }
    }
  }

  #assertRun(input: { run: ProductAnalyticsExportRun }): void {
    const expectedMilestoneTableId = `auth_user_milestones_staging_${input.run.runId}`;
    const expectedCohortTableId = `auth_weekly_setup_cohorts_staging_${input.run.runId}`;
    const expectedDesktopEventTableId = `desktop_product_events_staging_${input.run.runId}`;
    if (
      !runIdPattern.test(input.run.runId) ||
      input.run.milestoneStagingTableId !== expectedMilestoneTableId ||
      input.run.cohortStagingTableId !== expectedCohortTableId ||
      input.run.desktopEventStagingTableId !== expectedDesktopEventTableId
    ) {
      throw new InternalServerError({ debugMessage: "Invalid product analytics export run" });
    }
  }

  async #acquireLease(input: { run: ProductAnalyticsExportRun; runCutoff: Date; expiresAt: Date }): Promise<void> {
    this.#assertRun({ run: input.run });
    await this.#api.query({
      sql: `
        BEGIN TRANSACTION;
        MERGE \`${this.#api.datasetReference}.product_analytics_export_state\` AS target
        USING (SELECT 'singleton' AS state_key) AS source
        ON target.state_key = source.state_key
        WHEN NOT MATCHED THEN
          INSERT (state_key, active_run_id, lease_expires_at, last_published_run_id, last_published_cutoff, updated_at)
          VALUES ('singleton', NULL, NULL, NULL, NULL, CURRENT_TIMESTAMP());
        UPDATE \`${this.#api.datasetReference}.product_analytics_export_state\`
        SET
          active_run_id = @run_id,
          lease_expires_at = TIMESTAMP(@lease_expires_at),
          updated_at = CURRENT_TIMESTAMP()
        WHERE state_key = 'singleton'
          AND (active_run_id IS NULL OR lease_expires_at <= CURRENT_TIMESTAMP())
          AND (last_published_cutoff IS NULL OR last_published_cutoff < TIMESTAMP(@run_cutoff));
        ASSERT @@row_count = 1 AS 'Another export is active or this cutoff is stale';
        COMMIT TRANSACTION;
      `,
      params: {
        run_id: input.run.runId,
        run_cutoff: input.runCutoff.toISOString(),
        lease_expires_at: input.expiresAt.toISOString(),
      },
    });
  }

  async #releaseLease(input: { run: ProductAnalyticsExportRun }): Promise<void> {
    this.#assertRun({ run: input.run });
    await this.#api.query({
      sql: `
        UPDATE \`${this.#api.datasetReference}.product_analytics_export_state\`
        SET active_run_id = NULL, lease_expires_at = NULL, updated_at = CURRENT_TIMESTAMP()
        WHERE state_key = 'singleton' AND active_run_id = @run_id
      `,
      params: { run_id: input.run.runId },
    });
  }
}
