import type { useLocale } from "../i18n/locale";

export function workerPauseText(reason: string, t: ReturnType<typeof useLocale>["t"]) {
  if (reason.startsWith("Dispatch is off.")) return t("dispatchOff");
  switch (reason) {
    case "Check the App Connect publishing grant.": return t("connectNoPublish");
    case "App Connect requires publishing permission and a fixed source commit.": return t("connectSourceRequired");
    case "App Connect preflight failed. Check the connection and publishing permission.": return t("connectError");
    case "Project changed during App Connect preflight.": return t("connectChanged");
    case "worker_policy_invalid": return t("workerPolicyInvalid");
    case "worker_policy_mismatch": return t("workerPolicyMismatch");
    case "worker_recovery_pending": return t("workerRecoveryPending");
    case "worker_storage_low": return t("workerStorageLow");
    case "worker_storage_unknown": return t("workerStorageUnknown");
    case "worker_invalid_limit": return t("workerInvalidLimit");
    default: return reason;
  }
}

export function policyBlocked(state?: string) {
  return state === "invalid" || state === "mismatch";
}

export function policyText(state: string | undefined, t: ReturnType<typeof useLocale>["t"]) {
  if (state === "matched") return t("workerPolicyMatched");
  if (state === "invalid") return t("workerPolicyInvalid");
  if (state === "mismatch") return t("workerPolicyMismatch");
  return t("workerPolicyUnknown");
}
