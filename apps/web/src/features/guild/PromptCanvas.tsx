import { useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
  CalendarClock,
  FileText,
  Link2Off,
  Maximize,
  Minus,
  Play,
  Plus,
  Table2,
} from "lucide-react";
import { Avatar, cn, Icon, IconButton, Select } from "@guildsrun/ui";
import type { Agent } from "../../api/types/agents";
import type { useTriggerRoutine } from "../agent/routine/useTriggerRoutine";
import { agentLook } from "../../app/agents";
import {
  edgePath,
  type MapEdge,
  type MapNode,
  type PromptMap,
  type PromptTarget,
} from "./promptMap";

const symbols = {
  routine: { icon: CalendarClock, tone: "bg-t-ochre text-t-ochre-fg" },
  note: { icon: FileText, tone: "bg-t-sig text-t-sig-fg" },
  table: { icon: Table2, tone: "bg-t-tide text-t-tide-fg" },
};

type SymbolProps = { node: MapNode };

function MapSymbol({ node }: SymbolProps) {
  if (node.target.kind === "prompt") {
    return (
      <Avatar size={64} name={node.name} {...agentLook(node.target.agent)} className="shadow-pop" />
    );
  }
  const symbol = symbols[node.target.kind === "preview" ? node.target.resource : node.target.kind];
  return (
    <span
      className={cn(
        "flex size-14 items-center justify-center rounded-xl border border-paper-hi shadow-pop",
        node.warning ? "bg-paper text-error" : symbol.tone,
      )}
    >
      <Icon icon={node.warning ? Link2Off : symbol.icon} size={24} className="size-8" />
    </span>
  );
}

type MapItemProps = {
  triggerFor: ReturnType<typeof useTriggerRoutine>;
  node: MapNode;
  faded: boolean;
  description: string;
  onFocus: (id: string | null) => void;
  onOpen: (target: PromptTarget) => void;
};

function MapItem({ node, faded, description, onFocus, onOpen, triggerFor }: MapItemProps) {
  const routine = node.target.kind === "routine" ? node.target.routine : null;
  const trigger = routine && triggerFor(routine, routine.agent.name);
  return (
    <div
      style={{ left: node.x, top: node.y - 32 }}
      onPointerEnter={() => onFocus(node.id)}
      onPointerLeave={() => onFocus(null)}
      onFocus={() => onFocus(node.id)}
      onBlur={() => onFocus(null)}
      className={cn("absolute w-48 -translate-x-1/2 transition-opacity", faded && "opacity-35")}
    >
      <button
        type="button"
        aria-label={node.label}
        aria-description={description}
        title={`${node.label}\n${node.detail}`}
        onClick={() => onOpen(node.target)}
        className="group flex w-full cursor-pointer flex-col items-center rounded-xl"
      >
        <span className="flex h-16 items-center transition-transform group-hover:scale-105">
          <MapSymbol node={node} />
        </span>
        <span className="mt-1 max-w-full truncate rounded-md px-2 py-0.5 text-md font-semibold group-hover:bg-ink-fill group-hover:text-on-ink group-focus-visible:bg-ink-fill group-focus-visible:text-on-ink">
          {node.name}
        </span>
        <span
          className={cn("max-w-full truncate text-sm", node.warning ? "text-error" : "text-muted")}
        >
          {node.detail}
        </span>
      </button>
      {routine && trigger ? (
        <IconButton
          icon={Play}
          size={32}
          round
          variant="ink"
          className="absolute -top-2 left-1/2 ml-3 ring-2 ring-paper"
          label={`Trigger now: ${node.name} on ${routine.agent.name}`}
          title={trigger.triggerBlocked ?? `Trigger ${node.name} now`}
          disabled={!!trigger.triggerBlocked}
          onClick={trigger.onTrigger}
        />
      ) : null}
    </div>
  );
}

const lineColors = { routine: "text-t-ochre-fg", embed: "text-signal-t", reference: "text-fg-2" };

type ConnectionsProps = { map: PromptMap; focus: string | null };

function Connections({ map, focus }: ConnectionsProps) {
  const arrow = useId();
  return (
    <svg
      aria-hidden
      className="pointer-events-none absolute inset-0"
      width={map.width}
      height={map.height}
    >
      <defs>
        <marker
          id={arrow}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          markerUnits="userSpaceOnUse"
          orient="auto"
        >
          <path d="M0 0 L10 5 L0 10 Z" fill="context-stroke" />
        </marker>
      </defs>
      {map.edges.map((edge) => {
        const active = edge.from.id === focus || edge.to.id === focus;
        return (
          <path
            key={JSON.stringify([edge.from.id, edge.to.id])}
            d={edgePath(edge)}
            fill="none"
            stroke="currentColor"
            strokeWidth={active ? 2.5 : 1.6}
            strokeLinecap="round"
            strokeDasharray={edge.kind === "reference" ? "4 5" : undefined}
            markerEnd={`url(#${arrow})`}
            opacity={active ? 1 : focus ? 0.1 : 0.58}
            className={edge.to.warning ? "text-error" : lineColors[edge.kind]}
          />
        );
      })}
    </svg>
  );
}

type DiagramProps = Pick<MapItemProps, "onOpen" | "triggerFor"> & { map: PromptMap };

/** Speak the relationships drawn by the arrows when navigating by keyboard. */
function descriptions(map: PromptMap) {
  const links = new Map(map.nodes.map((node) => [node, [node.detail]]));
  for (const { from, to, kind } of map.edges) {
    if (kind === "routine") {
      links.get(from)?.push(`Routine ${to.name}`);
      links.get(to)?.push(`Wakes ${from.name}`);
    } else {
      links.get(from)?.push(`${kind === "embed" ? "Embeds" : "References"} ${to.name}`);
      links.get(to)?.push(`${kind === "embed" ? "Embedded" : "Referenced"} by ${from.name}`);
    }
  }
  return links;
}

function Diagram({ map, onOpen, triggerFor }: DiagramProps) {
  const [focus, setFocus] = useState<string | null>(null);
  const labels = descriptions(map);
  const lit = new Set([focus]);
  for (const { from, to } of map.edges) {
    if (from.id === focus) lit.add(to.id);
    if (to.id === focus) lit.add(from.id);
  }
  return (
    <>
      <Connections map={map} focus={focus} />
      {map.nodes.map((node) => (
        <MapItem
          key={node.id}
          node={node}
          description={labels.get(node)?.join(". ") ?? node.detail}
          faded={!!focus && !lit.has(node.id)}
          onFocus={setFocus}
          onOpen={onOpen}
          triggerFor={triggerFor}
        />
      ))}
    </>
  );
}

type LegendProps = { kind: MapEdge["kind"]; label: string };

function Legend({ kind, label }: LegendProps) {
  return (
    <span className="flex items-center gap-1.5 whitespace-nowrap">
      <span
        className={cn("w-6 border-t-2", lineColors[kind], kind === "reference" && "border-dashed")}
      />
      {label}
    </span>
  );
}

type Drag = { x: number; y: number };

function useMapViewport(map: PromptMap) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [zoom, updateZoom] = useState<number | "fit" | null>(null);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setSize(entry.contentRect);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const fit = Math.min(1, size.width / map.width, size.height / map.height);
  const scale = zoom === "fit" ? fit || 1 : (zoom ?? Math.max(0.8, fit || 1));
  // Half a viewport of space on each side lets any icon pan to the centre.
  // The scroll offset is the map coordinate at the centre, even across zooms.
  const firstAgent = map.nodes[0]?.y ?? 0;
  const previous = useRef(scale);
  const moved = useRef(false);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !size.width) return;
    if (!moved.current) {
      element.scrollLeft = Math.min(map.width * scale, size.width) / 2;
      const initial = Math.min(map.height * scale, size.height) / 2;
      element.scrollTop = Math.max(initial, firstAgent * scale);
    } else if (scale !== previous.current) {
      element.scrollLeft *= scale / previous.current;
      element.scrollTop *= scale / previous.current;
    }
    previous.current = scale;
  }, [size, scale, map.width, map.height, firstAgent]);
  function fitMap() {
    moved.current = false;
    updateZoom("fit");
    if (viewport.current) {
      viewport.current.scrollLeft = (map.width * fit) / 2;
      viewport.current.scrollTop = (map.height * fit) / 2;
    }
  }
  function start(event: PointerEvent<HTMLDivElement>) {
    if (
      event.pointerType === "touch" ||
      event.button !== 0 ||
      (event.target instanceof Element && event.target.closest("button"))
    )
      return;
    const el = event.currentTarget;
    moved.current = true;
    el.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX + el.scrollLeft, y: event.clientY + el.scrollTop };
  }
  function move(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.scrollLeft = drag.current.x - event.clientX;
    event.currentTarget.scrollTop = drag.current.y - event.clientY;
  }
  function pan() {
    moved.current = true;
  }
  function setZoom(value: number) {
    pan();
    updateZoom(value);
  }
  return { viewport, scale, setZoom, start, move, fitMap, pan, size };
}

type CanvasProps = DiagramProps & {
  agents: readonly Agent[];
  selected: string;
  onSelect: (id: string) => void;
};

export function PromptCanvas({ map, agents, selected, onSelect, onOpen, triggerFor }: CanvasProps) {
  const { viewport, scale, setZoom, start, move, fitMap, pan, size } = useMapViewport(map);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 md:px-6">
        <Select
          aria-label="Show prompts for"
          className="w-36"
          tone="surface"
          fieldClassName="h-9"
          value={selected}
          onValueChange={onSelect}
          options={[
            { value: "all", label: "All agents" },
            ...agents.map((agent) => ({ value: agent.id, label: agent.name })),
          ]}
        />
        <div className="order-last flex w-full items-center justify-center gap-4 text-xs text-muted md:order-none md:w-auto">
          <Legend kind="routine" label="Routine" />
          <Legend kind="embed" label="Embed" />
          <Legend kind="reference" label="Reference" />
        </div>
        <div className="flex items-center rounded-lg bg-surface p-0.5">
          <IconButton
            variant="ghost"
            size={28}
            icon={Minus}
            label="Zoom out"
            disabled={scale <= 0.25}
            onClick={() => setZoom(Math.max(0.25, scale / 1.25))}
          />
          <button
            type="button"
            className="w-12 cursor-pointer text-xs tabular-nums"
            title="Actual size"
            onClick={() => setZoom(1)}
          >
            {Math.round(scale * 100)}%
          </button>
          <IconButton
            variant="ghost"
            size={28}
            icon={Plus}
            label="Zoom in"
            disabled={scale >= 2}
            onClick={() => setZoom(Math.min(2, scale * 1.25))}
          />
          <IconButton
            variant="ghost"
            size={28}
            icon={Maximize}
            label="Fit map"
            title="Fit map"
            onClick={fitMap}
          />
        </div>
      </div>
      <div
        ref={viewport}
        role="region"
        aria-label="Prompt map"
        tabIndex={0}
        className="min-h-0 flex-1 cursor-grab overflow-auto overscroll-contain border-t border-line bg-paper select-none active:cursor-grabbing"
        style={{
          backgroundImage: "radial-gradient(var(--line-2) 1px, transparent 1px)",
          backgroundSize: "20px 20px",
          backgroundAttachment: "local",
        }}
        onPointerDown={start}
        onPointerMove={move}
        onWheel={pan}
        onTouchMove={pan}
      >
        <div className="w-max" style={{ padding: `${size.height / 2}px ${size.width / 2}px` }}>
          <div
            className="relative overflow-hidden"
            style={{ width: map.width * scale, height: map.height * scale }}
          >
            <div
              className="absolute origin-top-left"
              style={{ width: map.width, height: map.height, transform: `scale(${scale})` }}
            >
              <Diagram map={map} onOpen={onOpen} triggerFor={triggerFor} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
