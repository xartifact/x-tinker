/**
 * Configuration for the ErrorReporter
 */
export interface ErrorReporterConfig {
  /** URL of the x-tinker server (e.g., http://localhost:3200) */
  serverUrl: string;
  /** Fraction of events to send. Default 1. */
  sampleRate?: number;
  /** Per-attempt deadline in milliseconds. Default 3000. */
  timeoutMs?: number;
  /** Additional attempts after transient errors. Default 2, maximum 5. */
  maxRetries?: number;
  /** Project identifier */
  projectId: string;
  /** Git repository info (optional) */
  repository?: {
    /** Full namespace, including any GitLab subgroups (for example company/team). */
    owner: string;
    name: string;
    commitSha: string;
    branch: string;
  };
  /** Environment info (optional) — merged into ErrorEvent.environment */
  environment?: Record<string, string>;
  /**
   * Per-request metadata injected at report time.
   * Merged into ErrorEvent.environment alongside the static `environment` field.
   * Typical values: request path, method, requestId, route.
   */
  metadata?: Record<string, string>;
}
