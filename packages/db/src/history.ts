// Keep the audit row in the same transaction as the change, including bulk
// transitions from webhooks. Only fixed action/reason codes enter the ledger.
export const CREATE_HISTORY = `
  CREATE TABLE IF NOT EXISTS work_history (
    id bigserial PRIMARY KEY,
    work_item_id uuid NOT NULL REFERENCES work_items(id),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    actor text NOT NULL,
    action text NOT NULL,
    reason text NOT NULL,
    before_status text,
    after_status text NOT NULL
  );
  -- NULL means no recorded transition. An empty project ID means unbound.
  ALTER TABLE work_history ADD COLUMN IF NOT EXISTS before_project_id text;
  ALTER TABLE work_history ADD COLUMN IF NOT EXISTS after_project_id text;
  ALTER TABLE work_history ADD COLUMN IF NOT EXISTS changed_fields text[];
  CREATE INDEX IF NOT EXISTS work_history_item ON work_history(work_item_id, id);
  CREATE OR REPLACE FUNCTION log_work_change() RETURNS trigger LANGUAGE plpgsql AS $$
  DECLARE
    actor_name text := 'system';
    operation text;
    cause text;
    fields text[];
    from_project text;
    to_project text;
    decision text := current_setting('xtinker.decision', true);
  BEGIN
    IF TG_OP = 'UPDATE' AND NEW.source = 'xcart_task' THEN
      fields := array_remove(ARRAY[
        CASE WHEN NEW.title IS DISTINCT FROM OLD.title THEN 'title' END,
        CASE WHEN NEW.url IS DISTINCT FROM OLD.url THEN 'link' END,
        CASE WHEN NEW.xcart_product_id IS DISTINCT FROM OLD.xcart_product_id THEN 'product' END
      ], NULL);
    END IF;
    IF TG_OP = 'INSERT' THEN
      actor_name := CASE WHEN NEW.source = 'runtime' THEN 'admin' ELSE 'webhook' END;
      operation := 'created';
      cause := CASE WHEN NEW.status = 'approved' THEN 'auto_approval' ELSE NEW.source END;
    ELSIF decision = 'snapshot_restore' AND OLD.dispatch_pending AND OLD.status = 'approved' AND NEW.status = 'received' THEN
      operation := 'returned';
      cause := 'snapshot_restore';
    ELSIF decision IN ('approved', 'rejected') AND NEW.status = decision AND OLD.status <> NEW.status THEN
      actor_name := 'admin';
      operation := decision;
      cause := CASE WHEN decision = 'approved' THEN 'manual_approval' ELSE 'manual_rejection' END;
    ELSIF NEW.status = 'running' AND OLD.status <> 'running' THEN
      actor_name := CASE WHEN OLD.dispatch_pending THEN 'system' ELSE 'admin' END;
      operation := CASE WHEN OLD.status = 'failed' THEN 'retry' ELSE 'dispatch' END;
      cause := CASE WHEN OLD.status = 'failed' THEN 'previous_failure' ELSE 'approved_work' END;
    ELSIF NEW.status IN ('failed', 'pr_open', 'pr_closed', 'merged') AND OLD.status = 'running' THEN
      actor_name := 'callback';
      operation := 'result';
      cause := CASE WHEN NEW.status = 'failed' THEN 'run_failed' ELSE 'pull_request' END;
    ELSIF NEW.status = 'running' AND NEW.dispatch_run_id IS DISTINCT FROM OLD.dispatch_run_id THEN
      operation := 'accepted';
      cause := 'node_acknowledged';
    ELSIF NEW.status = 'approved' AND OLD.status = 'running' THEN
      operation := 'returned';
      cause := 'dispatch_refused';
    ELSIF cardinality(fields) > 0 THEN
      actor_name := 'webhook';
      operation := CASE WHEN OLD.status = 'approved' AND NEW.status = 'received' THEN 'returned' ELSE 'edited' END;
      cause := 'task_changed';
    ELSIF NEW.status <> OLD.status THEN
      actor_name := 'webhook';
      operation := 'transition';
      cause := NEW.source;
    ELSIF NEW.project_id <> OLD.project_id THEN
      actor_name := CASE WHEN decision = 'bind' THEN 'admin' ELSE 'webhook' END;
      operation := 'bound';
      cause := 'project_match';
    ELSIF NEW.error IS NOT NULL AND NEW.error IS DISTINCT FROM OLD.error THEN
      operation := 'blocked';
      cause := CASE WHEN NEW.status = 'running' THEN 'unknown_outcome' ELSE 'missing_requirements' END;
    ELSE
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' AND NEW.project_id IS DISTINCT FROM OLD.project_id THEN
      from_project := OLD.project_id;
      to_project := NEW.project_id;
    END IF;
    INSERT INTO work_history(work_item_id, actor, action, reason, before_status, after_status,
                             before_project_id, after_project_id, changed_fields)
      VALUES (NEW.id, actor_name, operation, cause, OLD.status, NEW.status, from_project, to_project, fields);
    RETURN NEW;
  END $$;
  CREATE OR REPLACE TRIGGER work_audit AFTER INSERT OR UPDATE ON work_items
    FOR EACH ROW EXECUTE FUNCTION log_work_change();
`;
