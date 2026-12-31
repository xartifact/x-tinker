import { CREATE_HISTORY } from "./history.js";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import type { PgliteDatabase } from "drizzle-orm/pglite";
import type { PgliteClient } from "drizzle-orm/pglite";
import * as schema from "./schema.js";

type Db = PgliteDatabase<typeof schema> & { $client: PGlite };

let pgClient: PGlite | null = null;
let dbInstance: Db | null = null;

const CREATE_EVENTS = `
  CREATE TABLE IF NOT EXISTS events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id text NOT NULL,
    error_type text NOT NULL,
    message text NOT NULL,
    stack_trace text NOT NULL,
    source_file text NOT NULL,
    source_line text NOT NULL,
    environment jsonb DEFAULT null,
    raw_event jsonb NOT NULL,
    created_at timestamp DEFAULT now() NOT NULL
  )
`;

const CREATE_FIXES = `
  CREATE TABLE IF NOT EXISTS fixes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL REFERENCES events(id),
    status text NOT NULL DEFAULT 'pending',
    diff text NOT NULL DEFAULT '',
    files text[] NOT NULL DEFAULT '{}',
    summary text NOT NULL DEFAULT '',
    verification_output text,
    commit_sha text,
    error text,
    created_at timestamp DEFAULT now() NOT NULL,
    updated_at timestamp DEFAULT now() NOT NULL
  )
`;

const CREATE_WORK_ITEMS = `
  CREATE TABLE IF NOT EXISTS work_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id text NOT NULL,
    source text NOT NULL,
    idempotency_key text NOT NULL,
    status text NOT NULL,
    title text NOT NULL,
    url text NOT NULL,
    body text,
    branch text,
    commit_sha text,
    remote text NOT NULL DEFAULT '',
    policy text NOT NULL,
    repository_id text,
    workflow_name text,
    run_id text,
    dispatch_run_id text,
    pr_url text,
    result_sha text,
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS work_items_key ON work_items (idempotency_key);
  CREATE INDEX IF NOT EXISTS work_items_updated ON work_items (updated_at);
`;

const CREATE_REPOSITORY_EVENTS = `
  CREATE TABLE IF NOT EXISTS repository_syncs (
    scope text PRIMARY KEY,
    since timestamptz,
    history jsonb NOT NULL DEFAULT '[]'::jsonb
  );
  CREATE TABLE IF NOT EXISTS removed_deliveries (
    connection_id text NOT NULL,
    delivery_id text NOT NULL,
    PRIMARY KEY (connection_id, delivery_id)
  );
  CREATE TABLE IF NOT EXISTS repository_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    connection_id text NOT NULL,
    delivery_id text NOT NULL,
    provider text NOT NULL,
    project_id text NOT NULL,
    kind text NOT NULL,
    needs_attention boolean NOT NULL DEFAULT false,
    details jsonb NOT NULL,
    received_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS repository_events_delivery
    ON repository_events (connection_id, delivery_id);
  CREATE INDEX IF NOT EXISTS repository_events_received
    ON repository_events (received_at);
  CREATE INDEX IF NOT EXISTS repository_issue_lookup
    ON repository_events (project_id, kind, (details->>'repositoryId'), (details->>'number'), received_at);
  CREATE TABLE IF NOT EXISTS issue_event_state (
    issue_key text PRIMARY KEY,
    occurred_at timestamptz,
    closed boolean NOT NULL,
    event_id uuid NOT NULL
  );
  ALTER TABLE issue_event_state ADD COLUMN IF NOT EXISTS reopen_digest text;
  CREATE TABLE IF NOT EXISTS dismissed_reviews (review_key text PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS repository_webhook_receipts (
    connection_id text NOT NULL,
    repository_id text NOT NULL,
    event_name text NOT NULL,
    delivery_id text NOT NULL,
    verified_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (connection_id, repository_id)
  );
  ALTER TABLE repository_webhook_receipts ADD COLUMN IF NOT EXISTS binding text;
  ALTER TABLE repository_webhook_receipts ADD COLUMN IF NOT EXISTS secret_version text;
`;

export async function createDb(dataDir?: string): Promise<Db> {
  const client = new PGlite(dataDir);
  await client.waitReady;
  pgClient = client;

  const db = drizzle(client, { schema }) as unknown as Db;
  dbInstance = db;

  // Auto-create tables on first run
  await client.query(CREATE_EVENTS);
  await client.exec(`ALTER TABLE events ADD COLUMN IF NOT EXISTS occurred_at timestamptz;
    CREATE INDEX IF NOT EXISTS events_created_id ON events(created_at, id);`);
  await client.query(CREATE_FIXES);
  await client.exec("CREATE INDEX IF NOT EXISTS fixes_latest ON fixes (event_id, created_at DESC, id DESC)");
  await client.exec(CREATE_REPOSITORY_EVENTS);
  await client.exec(CREATE_WORK_ITEMS);
  // A data directory created before dispatch existed keeps its rows; the column
  // is added in place rather than requiring a fresh database.
  await client.exec(`ALTER TABLE work_items
    ADD COLUMN IF NOT EXISTS approval_rule jsonb,
    ADD COLUMN IF NOT EXISTS source_event_id uuid REFERENCES events(id),
    ADD COLUMN IF NOT EXISTS ci_attempt text,
    ADD COLUMN IF NOT EXISTS dispatch_run_id text,
    ADD COLUMN IF NOT EXISTS remote_ci_passed boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS remote_issue_failure_status text,
    ADD COLUMN IF NOT EXISTS dispatch_attempt_id text,
    ADD COLUMN IF NOT EXISTS connect_run jsonb,
    ADD COLUMN IF NOT EXISTS dispatch_node_id text,
    ADD COLUMN IF NOT EXISTS dispatch_node text,
    ADD COLUMN IF NOT EXISTS dispatch_pending boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS previous_runs jsonb NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS xcart_product_id text,
    ADD COLUMN IF NOT EXISTS xcart_revision uuid;
    CREATE UNIQUE INDEX IF NOT EXISTS work_source_event ON work_items(source_event_id);

    -- Time and content alone cannot distinguish a return to a previous state.
    -- Use the existing revision column for every source. Leave untouched rows
    -- and no-op updates alone so existing review links survive upgrades.
    CREATE OR REPLACE FUNCTION revise_work_item() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      -- A document edit followed by a revert still retires the old approval.
      IF OLD.connect_run IS NOT NULL AND NEW.connect_run IS NOT NULL
         AND OLD.dispatch_attempt_id = NEW.dispatch_attempt_id
         AND (OLD.connect_run->>'revoked' = 'true' OR
           ROW(OLD.project_id, OLD.title, OLD.body, OLD.remote, OLD.repository_id, OLD.commit_sha,
               OLD.branch, OLD.url, OLD.remote_ci_passed, OLD.remote_issue_failure_status)
           IS DISTINCT FROM
           ROW(NEW.project_id, NEW.title, NEW.body, NEW.remote, NEW.repository_id, NEW.commit_sha,
               NEW.branch, NEW.url, NEW.remote_ci_passed, NEW.remote_issue_failure_status)) THEN
        NEW.connect_run := jsonb_set(NEW.connect_run, '{revoked}', 'true'::jsonb);
      END IF;
      NEW.xcart_revision := gen_random_uuid();
      RETURN NEW;
    END $$;
    CREATE OR REPLACE TRIGGER work_revision BEFORE UPDATE ON work_items
      FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*)
      EXECUTE FUNCTION revise_work_item();`);

  await client.exec(`
    CREATE TABLE IF NOT EXISTS workers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
      digest text UNIQUE NOT NULL, paired boolean NOT NULL DEFAULT false,
      revoked boolean NOT NULL DEFAULT false, agents text[] NOT NULL DEFAULT '{}',
      seen timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS pause_reason text;
    ALTER TABLE workers ADD COLUMN IF NOT EXISTS policy_keys text[];
    CREATE TABLE IF NOT EXISTS worker_runs (
      id text PRIMARY KEY, worker_id uuid NOT NULL REFERENCES workers(id),
      item_id uuid NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
      agent text NOT NULL, task jsonb NOT NULL, phase text NOT NULL DEFAULT 'queued',
      base text, cancel boolean NOT NULL DEFAULT false,
      created timestamptz NOT NULL DEFAULT now(), updated timestamptz NOT NULL DEFAULT now(),
      log jsonb NOT NULL DEFAULT '[]'
    );
    ALTER TABLE worker_runs ADD COLUMN IF NOT EXISTS claim_id uuid;
    ALTER TABLE worker_runs ADD COLUMN IF NOT EXISTS claim_confirmed boolean NOT NULL DEFAULT false;
    CREATE UNIQUE INDEX IF NOT EXISTS worker_claim ON worker_runs(worker_id,claim_id);
    ALTER TABLE worker_runs ADD COLUMN IF NOT EXISTS result_sha text;
    ALTER TABLE worker_runs ADD COLUMN IF NOT EXISTS result_pr_url text;
    -- Never infer a historical receipt from a later dispatch or review head.
    UPDATE worker_runs AS r SET result_pr_url = w.pr_url
      FROM work_items AS w
      WHERE r.result_pr_url IS NULL AND r.phase = 'pr_open' AND w.pr_url IS NOT NULL
        AND r.item_id = w.id AND r.id = w.dispatch_run_id AND r.result_sha = w.result_sha;
    ALTER TABLE worker_runs ADD COLUMN IF NOT EXISTS failure_reason text;
    ALTER TABLE worker_runs ADD COLUMN IF NOT EXISTS issue_failure_status text;
    CREATE INDEX IF NOT EXISTS worker_queue ON worker_runs(worker_id,phase,created);
    CREATE INDEX IF NOT EXISTS worker_history ON worker_runs(item_id);
  `);
  await client.exec(CREATE_HISTORY);
  return db;
}

export function getDb(): Db {
  if (!dbInstance) throw new Error("Database not initialized. Call createDb() first.");
  return dbInstance;
}
