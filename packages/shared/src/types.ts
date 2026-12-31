/**
 * Error severity levels
 */
export type ErrorSeverity = "low" | "medium" | "high" | "critical";

/**
 * Represents a stack frame in the error trace
 */
export interface StackFrame {
  file: string;
  line: number;
  column: number;
  functionName?: string;
}

/**
 * Context around the error location in source code
 */
export interface SourceContext {
  /** File path relative to project root */
  filePath: string;
  /** The error line number (1-indexed) */
  line: number;
  /** Lines before the error (up to 5) */
  before: string[];
  /** The exact error line */
  lineContent: string;
  /** Lines after the error (up to 5) */
  after: string[];
}

/**
 * Error event reported from Project A to Project X
 */
export interface ErrorEvent {
  /** Unique event ID */
  id: string;
  /** Project identifier */
  projectId: string;
  /** Error name (e.g., TypeError, ReferenceError) */
  errorType: string;
  /** Error message */
  message: string;
  /** Stack trace as string */
  stackTrace: string;
  /** Parsed stack frames */
  frames: StackFrame[];
  /** Source context for the top frame */
  sourceContext: SourceContext;
  /** Git repository info for source code access */
  repository?: {
    /** Full namespace, including any GitLab subgroups (for example company/team). */
    owner: string;
    name: string;
    /** Commit SHA at time of error */
    commitSha: string;
    /** Branch name */
    branch: string;
  };
  /** Runtime environment info */
  environment?: Record<string, string>;
  /** Timestamp */
  timestamp: string;
  /** Error severity */
  severity: ErrorSeverity;
}

/**
 * Fix patch produced by the agent
 */
export interface FixPatch {
  /** The diff/patch content (unified diff format) */
  diff: string;
  /** Files modified */
  files: string[];
  /** Summary of what was changed */
  summary: string;
}

/**
 * Result of a fix attempt
 */
export interface FixResult {
  eventId: string;
  patch: FixPatch;
  status: "pending" | "applied" | "verified" | "failed" | "rejected";
  verificationOutput?: string;
  verifiedAt?: string;
  committedAt?: string;
  commitSha?: string;
  error?: string;
}

/**
 * Repository metadata for the registered project.
 */
export interface RepoConfig {
  /** Verified by the server when creating a project from a repository listing. */
  selectedRepository?: { provider: "gitlab" | "gitea"; repositoryId: string };
  /** Optional checkout path for external tooling */
  projectPath: string;
  /** Repository remote URL */
  remote: string;
  /** @deprecated Historical auto-fix setting preserved in existing project records */
  branchPrefix?: string;
}

/**
 * Maps the projectId reported by the SDK to its source repository.
 */
export const ciFixPolicies = ["off", "approve", "draft_pr"] as const;
export type CiFixPolicy = (typeof ciFixPolicies)[number];

/** Harnesses an x-arbiter node can drive. Mirrors the adapters that node detects. */
export const dispatchHarnesses = ["omp", "pi", "codex", "grok"] as const;
export type DispatchHarness = (typeof dispatchHarnesses)[number];

export interface ProjectConfig {
  namespaceId?: string;
  id: string;
  name: string;
  repo: RepoConfig;
  /** Verification command as a hint for external tooling */
  verifyCommand?: string;
  /**
   * What to do with a CI failure. `off` records the run only.
   * `approve` waits for a person. `draft_pr` marks the work item approved and
   * dispatches it to the x-arbiter node that owns the checkout.
   */
  ciFix?: CiFixPolicy;
  /** Absent preserves existing per-project settings. Shared execution is opt-in. */
  executionMode?: "connect" | "shared" | "off" | "custom" | "worker";
  issueRule?: {authorId:string;label:string} | null;
  worker?: {id:string;agent:DispatchHarness};
  /**
   * Base URL of the x-arbiter node that owns this project's checkout. Absent
   * means this project cannot dispatch: the item stays `approved` with an
   * error naming what is missing.
   */
  repairConnection?: {
    origin: string; provider: string; instance: string; resource: string; harness: DispatchHarness;
    publish: boolean; remote: string; namespaceId: string; connection: string; version: string; capability: string;
  };
  arbiterNodeId?: string;
  arbiterUrl?: string;
  /**
   * Directory on that node under which it creates the fix worktree. The node
   * refuses a value outside its configured run roots.
   */
  runRoot?: string;
  /** Harness the node drives for this project's fix run. */
  harness?: DispatchHarness;
  /**
   * x-cart product whose tasks this project receives. Absent means the project
   * claims none; a product bound to zero or many projects is stored unbound.
   */
  xcartProductId?: string;
}

export interface AppConfig {
  namespaces?: { id: string; name: string }[];
  projects: ProjectConfig[];
  server: {
    port: number;
    retentionDays?: number;
    execution?: { arbiterUrl: string; runRoot: string; harness: DispatchHarness } | null;
  };
}

export const DEFAULT_APP_CONFIG: AppConfig = {
  projects: [
    {
      id: "default",
      name: "Default Project",
      repo: {
        projectPath: "",
        remote: "",
      },
      verifyCommand: "",
      ciFix: "off",
    },
  ],
  server: {
    port: 3200,
  },
};
