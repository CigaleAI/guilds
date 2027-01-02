import {
  Link,
  Outlet,
  useMatchRoute,
  useNavigate,
  useParams,
  useSearch,
} from "@tanstack/react-router";
import { BookmarkPlus, Eraser, SearchX, Settings, Sparkles, UserPlus } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError } from "../../api/client";
import { useCaptureRecipe } from "../../api/queries/recipes";
import { useGroupChatState } from "../../api/queries/chat";
import { useGuild } from "../../api/queries/guilds";
import { useGuildAgents } from "../../api/queries/agents";
import { useOpenIssues } from "../../api/queries/issues";
import { useObjectives } from "../../api/queries/objectives";
import { useStudioSessions } from "../../api/queries/studio";
import { useGuildStream } from "../../api/streams";
import type { Agent } from "../../api/types/agents";
import type { Guild } from "../../api/types/guilds";
import { agentLook } from "../../app/agents";
import { useIdentity } from "../../app/identity";
import { ReturnButton } from "../../app/ReturnButton";
import { useMediaQuery, wideScreen } from "../../app/media";
import { writeStored } from "../../app/storage";
import {
  TabsNav,
  tabsTrigger,
  EmptyState,
  PageError,
  Skeleton,
  GuildHeader,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  toast,
  PillCount,
} from "@guildsrun/ui";
import { CreateAgentDialog } from "../agent/CreateAgentDialog";
import { OpenApplyStrip } from "../recipes/OpenApplyStrip";
import { ClearGroupChatDialog } from "./ClearGroupChatDialog";
import { ObjectivesPanel } from "../objectives/ObjectivesPanel";
import { GroupChat } from "./GroupChat";
import { useSendQueuedMessages } from "./GroupQueue";
import { MessageBudget } from "./MessageBudget";
import { isGuildAdmin } from "./permissions";

/** The last guild opened, so the app can return to it. */
export const lastGuildKey = "guilds-last-guild";

/** The guild's pages after its group chat, by route. */
const otherTabs = [
  { route: "/guilds/$guildId/objectives", label: "Objectives" },
  { route: "/guilds/$guildId/settings", label: "Settings" },
  { route: "/guilds/$guildId/state", label: "State" },
  { route: "/guilds/$guildId/prompts", label: "Prompt map" },
  { route: "/guilds/$guildId/routines", label: "Routines" },
  { route: "/guilds/$guildId/issues", label: "Issues" },
  { route: "/guilds/$guildId/tools", label: "Tools" },
  { route: "/guilds/$guildId/secrets", label: "Secrets" },
  { route: "/guilds/$guildId/usage", label: "Usage" },
] as const;

const noAgents: readonly Agent[] = [];

/** One guild: who is in it, and its pages; an agent's inspector opens over the group chat. */
export function GuildWorkspace() {
  const { guildId } = useParams({ from: "/guilds/$guildId" });
  const matchRoute = useMatchRoute();
  const wide = useMediaQuery(wideScreen);
  const [addingAgent, setAddingAgent] = useState(false);
  const [clearingChat, setClearingChat] = useState(false);
  const navigate = useNavigate();
  const inspecting = Boolean(matchRoute({ to: "/guilds/$guildId/agents/$agentId", fuzzy: true }));
  useGuildStream(guildId);
  const guild = useGuild(guildId);
  const agents = useGuildAgents(guildId);
  const state = useGroupChatState(guildId);
  const members = agents.data ?? noAgents;
  useSendQueuedMessages(guildId, members, state.data);

  useEffect(() => {
    writeStored(lastGuildKey, guildId);
  }, [guildId]);

  if (guild.isError) return <GuildLoadError error={guild.error} />;

  const active = members.filter((agent) => agent.generating).length;

  return (
    <>
      {guild.data ? (
        <GuildHeader
          compact={!wide}
          name={guild.data.name}
          about={guild.data.about}
          visibility={guild.data.visibility}
          routinesEnabled={guild.data.routines_enabled}
          maxAgents={guild.data.max_agents}
          agents={members.map((agent) => ({
            id: agent.id,
            name: agent.name,
            ...agentLook(agent),
          }))}
          onAgentSelect={(agent) => {
            if (!agent.id) return;
            void navigate({
              to: "/guilds/$guildId/agents/$agentId",
              params: { guildId, agentId: agent.id },
              search: {},
            });
          }}
          activeCount={active}
          actions={
            <>
              {state.data ? <MessageBudget guildId={guildId} state={state.data} /> : null}
              <GuildOptionsMenu
                guild={guild.data}
                agentCount={members.length}
                compact={!wide}
                onAddAgent={() => setAddingAgent(true)}
                onClearChat={() => setClearingChat(true)}
              />
            </>
          }
        />
      ) : (
        <GuildHeaderSkeleton wide={wide} />
      )}
      <GuildTabs guildId={guildId} inspecting={inspecting} />
      <OpenApplyStrip guildId={guildId} />
      {inspecting && guild.data ? (
        <GroupChat guild={guild.data} agents={members} state={state.data} />
      ) : null}
      {inspecting ? null : <ReturnButton />}
      <Outlet />
      <CreateAgentDialog
        guild={addingAgent && guild.data ? { id: guildId, name: guild.data.name } : null}
        onClose={() => setAddingAgent(false)}
      />
      {guild.data ? (
        <ClearGroupChatDialog
          guild={guild.data}
          open={clearingChat}
          onOpenChange={setClearingChat}
        />
      ) : null}
    </>
  );
}

type GuildLoadErrorProps = { error: Error };

/** Why the guild did not load: it is not there for this operator, or the request failed. */
function GuildLoadError({ error }: GuildLoadErrorProps) {
  if (error instanceof ApiError && error.status === 404) {
    return (
      <div className="grid flex-1 place-items-center p-6">
        <EmptyState
          icon={SearchX}
          title="This guild isn't here"
          description="It was deleted, it's private, or it belongs to another organisation."
          action={
            <Link to="/" className="font-semibold text-signal-t underline">
              Back to your guilds
            </Link>
          }
        />
      </div>
    );
  }
  return (
    <div className="grid flex-1 place-items-center p-6">
      <PageError title="Couldn't load this guild" description={error.message} />
    </div>
  );
}

type GuildOptionsMenuProps = {
  guild: Guild;
  agentCount: number;
  /** The narrow screen's smaller trigger. */
  compact: boolean;
  onAddAgent: () => void;
  onClearChat: () => void;
};

/** The guild's options: Studio, a new agent, saving it as a recipe, settings, clearing the chat. */
function GuildOptionsMenu({
  guild,
  agentCount,
  compact,
  onAddAgent,
  onClearChat,
}: GuildOptionsMenuProps) {
  const { user } = useIdentity();
  const sessions = useStudioSessions();
  const capture = useCaptureRecipe();
  const navigate = useNavigate();
  const full = agentCount >= guild.max_agents;

  /** Studio resumes the guild's latest live session, or starts one. */
  const openStudio = () => {
    const live = sessions.data?.find(
      (session) => session.source_guild_id === guild.id && session.status === "active",
    );
    void (live
      ? navigate({ to: "/studio/$sessionId", params: { sessionId: live.id } })
      : navigate({ to: "/studio", search: { guild: guild.id } }));
  };

  const saveAsRecipe = () =>
    capture.mutate(guild.id, {
      onSuccess: (row) => {
        toast({ kind: "success", title: `Saved ${row.name} as a draft recipe` });
        void navigate({ to: "/recipes/$recipeId", params: { recipeId: row.id } });
      },
      onError: (error) =>
        toast({ kind: "error", title: "Couldn't save the recipe", description: error.message }),
    });

  return (
    <Menu>
      <MenuTrigger variant="on-plum" label="Guild options" {...(compact ? { size: 28 } : {})} />
      <MenuContent>
        <MenuItem icon={Sparkles} onSelect={openStudio}>
          Open in Studio
        </MenuItem>
        <MenuItem icon={UserPlus} disabled={full} onSelect={onAddAgent}>
          {full ? `New agent (full at ${guild.max_agents})` : "New agent"}
        </MenuItem>
        <MenuItem icon={BookmarkPlus} disabled={capture.isPending} onSelect={saveAsRecipe}>
          Save as recipe
        </MenuItem>
        <MenuItem
          icon={Settings}
          onSelect={() =>
            void navigate({ to: "/guilds/$guildId/settings", params: { guildId: guild.id } })
          }
        >
          Guild settings
        </MenuItem>
        {isGuildAdmin(guild, user.id) ? (
          <>
            <MenuSeparator />
            <MenuItem icon={Eraser} destructive onSelect={onClearChat}>
              Clear group chat
            </MenuItem>
          </>
        ) : null}
      </MenuContent>
    </Menu>
  );
}

type GuildHeaderSkeletonProps = { wide: boolean };

/** The guild header's place while the guild loads. */
function GuildHeaderSkeleton({ wide }: GuildHeaderSkeletonProps) {
  return (
    <div className={`flex flex-col gap-3 bg-plum ${wide ? "px-10 py-8" : "px-4 py-2.5"}`}>
      {wide ? (
        <>
          <Skeleton className="h-3 w-16 bg-on-plum-hover" />
          <Skeleton className="h-8 w-72 bg-on-plum-hover" />
        </>
      ) : (
        <Skeleton className="h-5 w-40 bg-on-plum-hover" />
      )}
    </div>
  );
}

type GuildTabsProps = {
  guildId: string;
  /** An agent's inspector is open over the group chat, which keeps its tab current. */
  inspecting: boolean;
};

/** The guild's pages, the objectives tab counting the active objectives and the issues tab the open issues. */
function GuildTabs({ guildId, inspecting }: GuildTabsProps) {
  const openIssues = useOpenIssues(guildId);
  const activeObjectives = useObjectives(guildId, "active");
  const counts = new Map<string, number>([
    ["/guilds/$guildId/issues", openIssues.data?.length ?? 0],
    ["/guilds/$guildId/objectives", activeObjectives.data?.active_count ?? 0],
  ]);
  return (
    <TabsNav aria-label="Guild pages">
      <Link
        to="/guilds/$guildId"
        params={{ guildId }}
        activeOptions={{ exact: true, includeSearch: false }}
        {...(inspecting ? { "aria-current": "page" as const } : {})}
        className={tabsTrigger({ look: "bar" })}
      >
        Group chat
      </Link>
      {otherTabs.map(({ route, label }) => (
        <Link key={route} to={route} params={{ guildId }} className={tabsTrigger({ look: "bar" })}>
          {label}
          {(counts.get(route) ?? 0) > 0 ? <PillCount>{counts.get(route)}</PillCount> : null}
        </Link>
      ))}
    </TabsNav>
  );
}

/** The guild's index page: its group chat. */
export function GuildChatPage() {
  const { guildId } = useParams({ from: "/guilds/$guildId" });
  const { seq, request, objective } = useSearch({ from: "/guilds/$guildId/" });
  const guild = useGuild(guildId);
  const agents = useGuildAgents(guildId);
  const state = useGroupChatState(guildId);
  return guild.data ? (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <GroupChat
          key={request ?? seq ?? "end"}
          guild={guild.data}
          agents={agents.data ?? []}
          state={state.data}
          {...(seq !== undefined ? { focusSeq: seq } : {})}
          {...(request !== undefined ? { focusRequestId: request } : {})}
          {...(objective !== undefined ? { mentionObjectiveId: objective } : {})}
        />
      </div>
      <ObjectivesPanel key={guildId} guild={guild.data} agents={agents.data ?? []} />
    </div>
  ) : null;
}
