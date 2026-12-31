import type { DispatchHarness } from "@xartifact/x-tinker-shared";

export function executionBindings(arbiterUrl: string, runRoot: string, harness: DispatchHarness | "") {
  // Omitted fields preserve old bindings. A cleared control must explicitly unbind.
  return {
    arbiterUrl: arbiterUrl.trim() || null,
    runRoot: runRoot.trim() || null,
    harness: harness || null,
  };
}
