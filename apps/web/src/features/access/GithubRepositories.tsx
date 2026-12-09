import { ExternalLink, Trash2 } from "lucide-react";
import { useGithubRepositories, useSetGithubRepositories } from "../../api/queries/access";
import type {
  GithubReachableRepositories,
  GithubRepository,
  GithubSelectedRepository,
  McpServerAccess,
} from "../../api/types/access";
import { repositoryNameFrom } from "../../app/names";
import { Icon, IconButton, Select, Tag, toast } from "@guildsrun/ui";
import { selectedRepositories } from "./githubSettings";

type GithubSettingsProps = {
  server: McpServerAccess;
  owned: string | null;
};

/**
 * The repositories this GitHub login's subscription agents clone. Editable on the scope's own login;
 * inherited logins are read-only until the operator connects here.
 */
export function GithubSettings({ server, owned }: GithubSettingsProps) {
  const connectionId = owned ?? server.connection_id ?? "";
  const save = useSetGithubRepositories(connectionId);
  const reachable = useGithubRepositories(connectionId || null);
  const selected =
    (save.isPending ? save.variables : undefined) ?? selectedRepositories(server.settings);

  const persist = (next: GithubSelectedRepository[]) => {
    if (!owned) return;
    save.mutate(next, {
      onError: (error) =>
        toast({
          kind: "error",
          title: "Couldn't change the repositories",
          description: error.message,
        }),
    });
  };

  return (
    <div className="flex flex-col gap-2">
      {selected.length ? (
        <div className="flex flex-col overflow-hidden rounded-lg bg-paper">
          {selected.map((repository) => (
            <div
              key={`${repository.name}:${repository.url}`}
              className="flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0"
            >
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono text-sm font-medium">{repository.name}</span>
                <span className="truncate text-xs text-muted">
                  {repository.url} · {repository.default_branch}
                </span>
              </div>
              {owned ? (
                <IconButton
                  type="button"
                  icon={Trash2}
                  label={`Remove ${repository.name}`}
                  variant="ghost"
                  size={28}
                  disabled={save.isPending}
                  onClick={() => persist(selected.filter((item) => item.name !== repository.name))}
                />
              ) : (
                <Tag font="sans">inherited</Tag>
              )}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted">No repositories on this login yet.</p>
      )}
      {owned ? (
        <RepositoryPicker
          accountHint={server.account_hint}
          reached={reachable.data}
          selected={selected}
          loading={reachable.isLoading}
          error={reachable.isError ? reachable.error.message : null}
          busy={save.isPending}
          onPick={(picked) =>
            persist([
              ...selected,
              {
                name: repositoryNameFrom(picked.name),
                url: picked.url,
                default_branch: picked.default_branch,
              },
            ])
          }
        />
      ) : (
        <p className="text-xs text-muted">
          Repositories on the inherited login. Connect here to pick a different set.
        </p>
      )}
    </div>
  );
}

type RepositoryPickerProps = {
  /** The GitHub account the login reaches, for the picker's label. */
  accountHint: string;
  /** What the login reaches and the GitHub page that changes it; undefined until it is listed. */
  reached: GithubReachableRepositories | undefined;
  /** The repositories already picked, which the picker leaves out. */
  selected: GithubSelectedRepository[];
  loading: boolean;
  /** Why the reachable repositories could not be listed; null when they were. */
  error: string | null;
  busy: boolean;
  onPick: (repository: GithubRepository) => void;
};

/** Adds one of the repositories the scope's own GitHub login reaches, and links to where GitHub changes them. */
function RepositoryPicker({
  accountHint,
  reached,
  selected,
  loading,
  error,
  busy,
  onPick,
}: RepositoryPickerProps) {
  const added = new Set(selected.map((item) => item.url.toLowerCase()));
  const pickable = (reached?.repositories ?? []).filter(
    (item) => !added.has(item.url.toLowerCase()),
  );
  return (
    <div className="flex flex-col gap-1.5">
      <Select
        tone="paper"
        label={`From GitHub · ${accountHint || "GitHub"}`}
        placeholder={loading ? "Loading repositories…" : "Pick a repository"}
        value=""
        disabled={busy || !pickable.length}
        onValueChange={(value) => {
          const picked = pickable.find((item) => item.full_name === value);
          if (picked) onPick(picked);
        }}
        options={pickable.map((item) => ({
          value: item.full_name,
          label: item.full_name,
          description: item.private ? "private" : "public",
        }))}
        {...(error ? { error } : {})}
      />
      {reached ? (
        <a
          href={reached.access_url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex w-fit items-center gap-1 text-xs underline"
        >
          Change repository access on GitHub
          <Icon icon={ExternalLink} size={14} />
        </a>
      ) : null}
    </div>
  );
}
