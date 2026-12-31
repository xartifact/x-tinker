export const repositoryEventKinds = ["change_request", "issue", "ci_run", "push"] as const;

export type RepositoryEventKind = (typeof repositoryEventKinds)[number];
export type RepositoryProvider = "github" | "gitlab" | "gitea";

export interface RepositoryEventDetails {
  manualSync?: boolean;
  repositoryId: string;
  repositoryName: string;
  nativeId: string;
  number?: number;
  action: string;
  title: string;
  url: string;
  /** The object's own text: an Issue body. */
  body?: string;
  /** The repository default branch the provider reported with the event. */
  defaultBranch?: string;
  occurredAt?: string;
  /** Review submission time is independent of the PR snapshot update time. */
  reviewSubmittedAt?: string;
  /** Push keeps the original ref name here for older clients. Prefer tag when present. */
  branch?: string;
  tag?: string;
  commitSha?: string;
  conclusion?: string;
  /** Explicit null denotes an unidentified workflow source. */
  headRepositoryId?: string | null;
  /** Informational CI delivery, excluded from repair and PR status calculations. */
  ciDetail?: boolean;
  ciSource?: "job" | "status" | "workflow" | "pipeline";
  workflowId?: string;
  attempt?: number;
}
