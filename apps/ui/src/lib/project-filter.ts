import { useNavigate, useSearch } from "@tanstack/react-router";

export function useProjectFilter() {
  const { projectId } = useSearch({ strict: false });
  const navigate = useNavigate();

  function setProject(value: string) {
    void navigate({ to: ".", search: { projectId: value || undefined }, replace: true });
  }

  return [projectId ?? "", setProject] as const;
}

// IDs remain visible when display names collide, and when a removed project
// still has events or work items in the current result set.
export function projectLabels(
  projects: readonly { id: string; name: string }[] | undefined,
  referenced: readonly string[],
) {
  const labels = new Map<string, string>();
  for (const { id, name } of projects ?? []) {
    labels.set(id, name && name !== id ? `${name} · ${id}` : id);
  }
  for (const id of referenced) if (id && !labels.has(id)) labels.set(id, id);
  return labels;
}
