import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  GitBranch,
  GitCompare,
  Link2,
  Play,
  Plus,
  Sparkles,
} from 'lucide-react';
import type { HcTerminal, LedgerEvent, PmRecord } from '../../bridge/types';
import {
  arcHops,
  contextLabel,
  hoverCardPosition,
  layoutTopologyGraph,
  logText,
  parentThread,
  parseTaskSteps,
  pmColor,
  projectDisplayName,
  resolveTaskAgent,
  sampleWire,
  shortPath,
  t,
  type Lang,
  type MergedPmState,
  type TopologyEndedNode,
  type TopologyGraphLayout,
  type TopologyJunctionNode,
  type TopologyLabelRow,
  type TopologyPmNode,
  type TopologyTaskNode,
} from '../../domain';
import { DuduLogo } from '../ui';
import { BoardStatusMark } from './BoardStatusMark';
import styles from './BoardView.module.css';

interface ActivePacket {
  id: string;
  colorToken: string;
  hollow: boolean;
  hops: Array<{ from: { x: number; y: number }; to: { x: number; y: number }; duration: number }>;
  startedAt: number;
  totalDuration: number;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

function FlowPacketOverlay({
  graph,
  events,
  idleReplay,
}: {
  graph: TopologyGraphLayout;
  events: LedgerEvent[];
  idleReplay: boolean;
}) {
  const [packets, setPackets] = useState<ActivePacket[]>([]);
  const [, setFrameTick] = useState(0);
  const seenEventKeysRef = useRef<Set<string> | null>(null);
  const packetSeqRef = useRef(0);

  const wireById = useMemo(() => {
    const map = new Map(graph.wires.map((w) => [w.id, w]));
    return map;
  }, [graph.wires]);

  const spawnPacketForRoute = useCallback(
    (wireIds: string[], colorToken: string, reverse: boolean, hollow: boolean) => {
      if (prefersReducedMotion()) return;
      const orderedIds = reverse ? [...wireIds].reverse() : wireIds;
      const hops: ActivePacket['hops'] = [];
      for (const id of orderedIds) {
        const wire = wireById.get(id);
        if (!wire) continue;
        const samples = sampleWire(wire.points);
        const wireHops = arcHops(samples, reverse);
        for (const h of wireHops) {
          hops.push({ from: h.from, to: h.to, duration: Math.max(16, h.duration) });
        }
      }
      if (hops.length === 0) return;
      const totalDuration = hops.reduce((acc, h) => acc + h.duration, 0);
      const now = performance.now();
      const id = `pkt-${++packetSeqRef.current}`;
      setPackets((prev) => [
        ...prev.slice(-10),
        { id, colorToken, hollow, hops, startedAt: now, totalDuration },
      ]);
    },
    [wireById],
  );

  // Trigger packet pulses when new ledger events arrive
  useEffect(() => {
    const currentKeys = new Set<string>();
    const newlyArrived: LedgerEvent[] = [];
    for (const ev of events.slice(-40)) {
      const k = ev.event_key || `${ev.pm || ''}:${ev.task || ''}:${ev.at || ev.at_ms || ''}:${ev.text || ''}`;
      currentKeys.add(k);
      if (seenEventKeysRef.current && !seenEventKeysRef.current.has(k)) {
        newlyArrived.push(ev);
      }
    }
    if (!seenEventKeysRef.current) {
      seenEventKeysRef.current = currentKeys;
      return;
    }
    seenEventKeysRef.current = currentKeys;

    for (const ev of newlyArrived.slice(-4)) {
      const pmKey = ev.pm || '';
      const taskKey = ev.task ? `task:${ev.task}` : '';
      const taskRoute = taskKey ? graph.routes[taskKey] : undefined;
      const fullRoute: string[] = [];
      if (pmKey && wireById.has(`pm:${pmKey}`)) {
        fullRoute.push(`pm:${pmKey}`);
      }
      if (taskRoute && taskRoute.length > 0) {
        fullRoute.push(...taskRoute);
      }
      if (fullRoute.length === 0) continue;
      const isDispatch = ev.by === 'pm' || ev.type === 'dispatch' || ev.type === 'pm';
      spawnPacketForRoute(fullRoute, pmColor(pmKey), !isDispatch, !isDispatch);
    }
  }, [events, graph.routes, wireById, spawnPacketForRoute]);

  // Optional idle replay pulse (off by default)
  useEffect(() => {
    if (!idleReplay || prefersReducedMotion()) return;
    const activeWires = graph.wires.filter((w) => w.active && !w.ended);
    const pool = activeWires.length > 0 ? activeWires : graph.wires.filter((w) => !w.ended);
    if (pool.length === 0) return;

    let cursor = 0;
    const timer = window.setInterval(() => {
      const pick = pool[cursor % pool.length];
      cursor += 1;
      if (!pick) return;
      const reverse = cursor % 2 === 0;
      spawnPacketForRoute([pick.id], pmColor(pick.pm), reverse, reverse);
    }, 2200);
    return () => window.clearInterval(timer);
  }, [idleReplay, graph.wires, spawnPacketForRoute]);

  // Animate active packets only while packets exist
  useEffect(() => {
    if (packets.length === 0) return;
    let rafId = 0;
    const step = () => {
      const now = performance.now();
      let anyAlive = false;
      setPackets((prev) => {
        const next = prev.filter((p) => now - p.startedAt < p.totalDuration);
        anyAlive = next.length > 0;
        return next.length === prev.length ? prev : next;
      });
      setFrameTick((n) => (n + 1) % 100_000);
      if (anyAlive) {
        rafId = window.requestAnimationFrame(step);
      }
    };
    rafId = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(rafId);
  }, [packets.length]);

  if (packets.length === 0) return null;

  const now = performance.now();
  const rendered: Array<{ id: string; x: number; y: number; color: string; hollow: boolean }> = [];
  for (const pkt of packets) {
    let elapsed = now - pkt.startedAt;
    if (elapsed < 0 || elapsed >= pkt.totalDuration) continue;
    for (const hop of pkt.hops) {
      if (elapsed <= hop.duration) {
        const u = Math.max(0, Math.min(1, elapsed / hop.duration));
        rendered.push({
          id: pkt.id,
          x: hop.from.x + (hop.to.x - hop.from.x) * u,
          y: hop.from.y + (hop.to.y - hop.from.y) * u,
          color: `var(--${pkt.colorToken})`,
          hollow: pkt.hollow,
        });
        break;
      }
      elapsed -= hop.duration;
    }
  }

  return (
    <g data-testid="board-flow-packets">
      {rendered.map((p) => (
        <g key={p.id}>
          <circle cx={p.x} cy={p.y} r={6} fill={p.color} opacity={0.18} />
          <circle
            cx={p.x}
            cy={p.y}
            r={3.8}
            fill={p.hollow ? 'var(--background)' : p.color}
            stroke={p.color}
            strokeWidth={p.hollow ? 1.8 : 1}
          />
        </g>
      ))}
    </g>
  );
}

export interface BoardFlowViewProps {
  lang: Lang;
  filteredState: MergedPmState;
  allTasks: MergedPmState['tasks'];
  terminals: HcTerminal[];
  boardScopePm: string;
  homeDir?: string;
  hasAnyFilter: boolean;
  /** False until the first fetch for this host finishes; an empty list is not yet real. */
  projectsLoaded?: boolean;
  forceOpenEnded: boolean;
  forceShowDropped: boolean;
  openEndedPms: string[];
  showDroppedPms: string[];
  idleReplay: boolean;
  onToggleIdleReplay: () => void;
  onToggleEndedPm: (pmKey: string) => void;
  onToggleShowDropped: (e: React.MouseEvent, pmKey: string) => void;
  onSelectProject: (pmKey: string, opts?: { threadId?: string | null; openDiff?: boolean }) => void;
  onBackToConversation: () => void;
  onOpenNewProject: () => void;
  onArchivePm: (pm: PmRecord) => void;
  onClearFilters: () => void;
  onTaskContextMenu: (
    e: React.MouseEvent<HTMLElement>,
    task: TopologyTaskNode['raw'],
    pm: PmRecord | null,
    openDiff: (diff: boolean) => void,
  ) => void;
}

export function BoardFlowView({
  lang,
  filteredState,
  allTasks,
  terminals,
  boardScopePm,
  homeDir,
  hasAnyFilter,
  projectsLoaded = true,
  forceOpenEnded,
  forceShowDropped,
  openEndedPms,
  showDroppedPms,
  idleReplay,
  onToggleIdleReplay,
  onToggleEndedPm,
  onToggleShowDropped,
  onSelectProject,
  onBackToConversation,
  onOpenNewProject,
  onArchivePm,
  onClearFilters,
  onTaskContextMenu,
}: BoardFlowViewProps) {
  const zh = lang === 'zh';
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 960,
    height: 580,
  });
  const [scrollTop, setScrollTop] = useState(0);

  const [hoveredPm, setHoveredPm] = useState<string | null>(null);
  const [hoveredTask, setHoveredTask] = useState<TopologyTaskNode | null>(null);
  const [hoveredEnded, setHoveredEnded] = useState<TopologyEndedNode | null>(null);
  const hoverOpenTimerRef = useRef<number | null>(null);
  const hoverCloseTimerRef = useRef<number | null>(null);

  const clearHoverTimers = useCallback(() => {
    if (hoverOpenTimerRef.current !== null) {
      window.clearTimeout(hoverOpenTimerRef.current);
      hoverOpenTimerRef.current = null;
    }
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);

  useEffect(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const nextW = Math.floor(rect.width);
        const nextH = Math.floor(rect.height);
        setCanvasSize((prev) =>
          prev.width === nextW && prev.height === nextH ? prev : { width: nextW, height: nextH },
        );
      }
    };
    updateSize();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pmByKey = useMemo(() => {
    const map = new Map<string, PmRecord>();
    for (const pm of filteredState.pms) {
      map.set(pm.name || '', pm);
    }
    return map;
  }, [filteredState.pms]);

  const effectiveOpenEndedPms = useMemo(() => {
    if (!forceOpenEnded) return openEndedPms;
    const set = new Set(openEndedPms);
    for (const pm of filteredState.pms) set.add(pm.name || '');
    for (const tk of filteredState.tasks) set.add(tk.pm || '');
    return [...set];
  }, [forceOpenEnded, openEndedPms, filteredState.pms, filteredState.tasks]);

  const effectiveShowDroppedPms = useMemo(() => {
    if (!forceShowDropped) return showDroppedPms;
    const set = new Set(showDroppedPms);
    for (const pm of filteredState.pms) set.add(pm.name || '');
    for (const tk of filteredState.tasks) set.add(tk.pm || '');
    return [...set];
  }, [forceShowDropped, showDroppedPms, filteredState.pms, filteredState.tasks]);

  const graphStageWidth = Math.max(560, canvasSize.width - 36);
  const graphStageHeight = Math.max(360, canvasSize.height - 28);

  const graph = useMemo(
    () =>
      layoutTopologyGraph(filteredState, terminals, graphStageWidth, graphStageHeight, {
        open: effectiveOpenEndedPms,
        dropped: effectiveShowDroppedPms,
        fitHeight: effectiveOpenEndedPms.length === 0,
        lang,
      }),
    [
      filteredState,
      terminals,
      graphStageWidth,
      graphStageHeight,
      effectiveOpenEndedPms,
      effectiveShowDroppedPms,
      lang,
    ],
  );

  // Clear stale hover card if the hovered task disappeared after filter change
  useEffect(() => {
    if (hoveredTask && !graph.taskNodes.some((n) => n.id === hoveredTask.id)) {
      setHoveredTask(null);
    }
  }, [graph.taskNodes, hoveredTask]);

  const focusedPm = hoveredPm || hoveredTask?.pm || hoveredEnded?.pm || null;
  const highlightedWireIds = useMemo(() => {
    if (!hoveredTask) return null;
    const route = graph.routes[hoveredTask.id] || [];
    return new Set<string>([`pm:${hoveredTask.pm}`, ...route]);
  }, [hoveredTask, graph.routes]);

  const stageTotalHeight = Math.max(graph.height, graphStageHeight - 28);

  const hoverCardBox = useMemo(() => {
    if (!hoveredTask) return null;
    const steps = parseTaskSteps(hoveredTask.raw, lang);
    const estHeight = steps.hasPlan ? Math.min(310, 178 + Math.min(steps.steps.length, 5) * 22) : 206;
    return hoverCardPosition(
      hoveredTask,
      stageTotalHeight,
      {
        top: scrollTop,
        bottom: scrollTop + graphStageHeight,
        left: 0,
        right: graph.width,
      },
      estHeight,
      graph.scale,
      {
        columnX: graph.taskX,
        stageWidth: graph.width,
        minWidth: 260,
        maxSideWidth: 372,
      },
    );
  }, [hoveredTask, stageTotalHeight, scrollTop, graphStageHeight, graph.width, graph.scale, graph.taskX, lang]);

  const endedPreviewBox = useMemo(() => {
    if (!hoveredEnded || hoveredEnded.open || hoveredEnded.recent.length === 0) return null;
    return hoverCardPosition(
      hoveredEnded,
      stageTotalHeight,
      {
        top: scrollTop,
        bottom: scrollTop + graphStageHeight,
        left: 0,
        right: graph.width,
      },
      128,
      graph.scale,
      {
        columnX: graph.taskX,
        stageWidth: graph.width,
        minWidth: 220,
        maxSideWidth: 320,
      },
    );
  }, [hoveredEnded, stageTotalHeight, scrollTop, graphStageHeight, graph.width, graph.scale, graph.taskX]);

  const scheduleHoverTask = useCallback(
    (node: TopologyTaskNode) => {
      clearHoverTimers();
      setHoveredEnded(null);
      if (hoveredTask) {
        setHoveredTask(node);
        return;
      }
      hoverOpenTimerRef.current = window.setTimeout(() => {
        setHoveredTask(node);
      }, 120);
    },
    [clearHoverTimers, hoveredTask],
  );

  const scheduleLeaveTask = useCallback(() => {
    clearHoverTimers();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      setHoveredTask(null);
    }, 150);
  }, [clearHoverTimers]);

  const keepHoverCardOpen = useCallback(() => {
    clearHoverTimers();
  }, [clearHoverTimers]);

  const taskById = useMemo(() => {
    const map = new Map(allTasks.map((tk) => [tk.id, tk]));
    return map;
  }, [allTasks]);

  const isEndedStatus = (st: string) => ['done', 'merged', 'released'].includes(st);
  const isDroppedStatus = (st: string) => ['abandoned', 'cancelled'].includes(st);

  return (
    <div className={styles.flowCard} data-testid="board-flow-view">
      {/* Subtle top-right canvas control: Idle Replay toggle */}
      {graph.pmNodes.length > 0 && (
        <div className={styles.flowCanvasControls}>
          <button
            type="button"
            data-testid="board-flow-idle-replay-btn"
            aria-pressed={idleReplay}
            onClick={onToggleIdleReplay}
            className={`${styles.flowReplayToggle} ${
              idleReplay ? styles.flowReplayToggleActive : ''
            }`}
            title={t(lang, 'idleReplay')}
          >
            <Play size={10.5} />
            <span>{t(lang, 'idleReplay')}</span>
          </button>
        </div>
      )}

      <div
        ref={stageContainerRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className={styles.flowStageScroll}
      >
        {graph.pmNodes.length === 0 ? (
          hasAnyFilter ? (
            <div className={styles.emptyStateCard} data-testid="board-filter-empty">
              <Sparkles size={26} className={styles.emptyStateIcon} />
              <div className={styles.emptyStateTitle}>{t(lang, 'boardFilterEmptyTitle')}</div>
              <div className={styles.emptyStateHint}>{t(lang, 'boardFilterEmptyHint')}</div>
              <button
                type="button"
                data-testid="board-empty-clear-filters-btn"
                onClick={onClearFilters}
                className={styles.emptyPrimaryBtn}
              >
                <span>{t(lang, 'boardFilterClear')}</span>
              </button>
            </div>
          ) : !projectsLoaded ? (
            <div className={styles.emptyStateCard} role="status" data-testid="board-projects-loading">
              <span className="conversation-loading-lines" aria-hidden="true"><i /><i /></span>
              <div className={styles.emptyStateHint}>{t(lang, 'loadingProjects')}</div>
            </div>
          ) : (
            <div className={styles.emptyStateCard}>
              <DuduLogo size={34} />
              <div className={styles.emptyStateTitle}>{t(lang, 'noProjects')}</div>
              <button
                type="button"
                onClick={onOpenNewProject}
                className={styles.emptyPrimaryBtn}
              >
                <Plus size={14} />
                <span>{t(lang, 'newProject')}</span>
              </button>
            </div>
          )
        ) : (
          <div
            className={styles.flowStageInner}
            style={{ width: graph.width, height: stageTotalHeight }}
          >
            {/* SVG Cubic Bezier Wires & Live Flow Overlay */}
            <svg
              width={graph.width}
              height={stageTotalHeight}
              className={styles.flowWireSvg}
              data-testid="board-flow-svg"
            >
              {/* Vertical dashed day guides for expanded ended tasks */}
              {graph.guides.map((guide) => {
                const dimmed = Boolean(focusedPm && focusedPm !== guide.pm);
                return (
                  <line
                    key={guide.id}
                    x1={guide.x}
                    y1={guide.y}
                    x2={guide.x}
                    y2={guide.y + guide.h}
                    stroke="var(--border)"
                    strokeWidth="1.2"
                    strokeDasharray="3 3"
                    opacity={dimmed ? 0.2 : 0.62}
                  />
                );
              })}

              {/* Project-colored Cubic Bezier paths + live working flow overlay */}
              {graph.wires.map((wire) => {
                const colorVar = `var(--${pmColor(wire.pm)})`;
                const dimmedByPm = Boolean(focusedPm && focusedPm !== wire.pm);
                const highlightedByTask = Boolean(
                  highlightedWireIds && highlightedWireIds.has(wire.id),
                );
                const baseStroke = wire.ended
                  ? 'var(--dim)'
                  : highlightedByTask
                    ? 'var(--accent)'
                    : colorVar;
                const baseOpacity = dimmedByPm
                  ? 0.22
                  : highlightedByTask
                    ? 0.96
                    : wire.ended
                      ? 0.35
                      : 0.44;

                return (
                  <g key={wire.id}>
                    <path
                      d={wire.d}
                      className="wire-path"
                      style={{
                        stroke: baseStroke,
                        opacity: baseOpacity,
                        strokeWidth: highlightedByTask ? 2.1 : 1.5,
                      }}
                    />
                    {wire.active && (
                      <path
                        d={wire.d}
                        className="wire-path-live"
                        style={{
                          stroke: colorVar,
                          opacity: dimmedByPm ? 0.28 : 0.94,
                        }}
                      />
                    )}
                  </g>
                );
              })}

              {/* Arc-length packet pulses */}
              <FlowPacketOverlay
                graph={graph}
                events={filteredState.events}
                idleReplay={idleReplay}
              />
            </svg>

            {/* Multi-machine Legend Chips */}
            {graph.machines.length > 1 &&
              graph.machines.map((mc) => (
                <div
                  key={`mc:${mc.machine || 'local'}`}
                  className={styles.flowMachineChip}
                  style={{
                    left: mc.x,
                    top: mc.y,
                    height: Math.max(18, mc.h),
                  }}
                >
                  {mc.label}
                </div>
              ))}

            {/* Topology Nodes Layer */}
            {graph.rows.map((row) => {
              if (row.type === 'hub') {
                return (
                  <div
                    key={row.id}
                    data-testid="board-flow-hub"
                    className={styles.flowHubNode}
                    style={{
                      left: row.x,
                      top: row.y,
                      width: row.w,
                      height: row.h,
                    }}
                  >
                    <div className={styles.flowHubBrand}>
                      <DuduLogo size={26} />
                      <div className={styles.flowHubText}>
                        <div className={styles.flowHubTitle}>{row.title}</div>
                        <div className={`${styles.flowHubSub} tabular-nums`}>
                          {graph.pmNodes.length} {zh ? '个项目' : 'projects'}
                        </div>
                      </div>
                    </div>

                    <div
                      className={`${styles.flowHubStatus} ${
                        row.waiting > 0 ? styles.flowHubStatusBlocked : ''
                      }`}
                    >
                      {row.waiting > 0
                        ? t(lang, 'waitingCount', row.waiting)
                        : t(lang, 'nothingWaiting')}
                    </div>
                  </div>
                );
              }

              if (row.type === 'pm') {
                const pmNode = row as TopologyPmNode;
                const dimmed = Boolean(focusedPm && focusedPm !== pmNode.name);
                const isFocused = hoveredPm === pmNode.name;
                const pmAccent = `var(--${pmNode.colorToken})`;
                const liveDotColor =
                  pmNode.waiting > 0 || pmNode.liveStatus === 'blocked'
                    ? 'var(--blocked)'
                    : pmNode.liveStatus === 'working'
                      ? 'var(--working)'
                      : pmNode.liveStatus === 'offline'
                        ? 'var(--dim)'
                        : pmAccent;

                return (
                  <div
                    key={pmNode.id}
                    role="button"
                    tabIndex={0}
                    data-testid={`board-pm-node-${pmNode.name}`}
                    onMouseEnter={() => setHoveredPm(pmNode.name)}
                    onMouseLeave={() =>
                      setHoveredPm((cur) => (cur === pmNode.name ? null : cur))
                    }
                    onClick={() => {
                      if (boardScopePm === pmNode.name) {
                        onBackToConversation();
                      } else {
                        onSelectProject(pmNode.name);
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (boardScopePm === pmNode.name) {
                          onBackToConversation();
                        } else {
                          onSelectProject(pmNode.name);
                        }
                      }
                    }}
                    className={`${styles.flowPmNode} ${isFocused ? styles.flowPmNodeHover : ''}`}
                    style={{
                      left: pmNode.x,
                      top: pmNode.y,
                      width: pmNode.w,
                      height: pmNode.h,
                      opacity: dimmed ? 0.35 : 1,
                    }}
                  >
                    <span
                      className={styles.flowPmAccentBar}
                      style={{ backgroundColor: pmAccent }}
                    />
                    <span
                      className={`${styles.flowPmDot} ${
                        pmNode.liveStatus === 'working' ? styles.flowPmDotWorking : ''
                      }`}
                      style={{ backgroundColor: liveDotColor }}
                    />
                    <div className={styles.flowPmInfo}>
                      <div className={styles.flowPmTitleRow}>
                        <span className={styles.flowPmTitle}>{pmNode.title}</span>
                        {pmNode.machineNumber && (
                          <span className={`${styles.flowPmMachineNum} tabular-nums`}>
                            {pmNode.machineNumber}
                          </span>
                        )}
                      </div>
                      {pmNode.repo && (
                        <div className={`${styles.flowPmRepo} font-mono`}>
                          {shortPath(pmNode.repo, homeDir)}
                        </div>
                      )}
                    </div>

                    {pmNode.waiting > 0 && (
                      <span className={`${styles.flowPmWaitingBadge} tabular-nums`}>
                        {pmNode.waiting}
                      </span>
                    )}

                    {!boardScopePm && pmNode.pm && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onArchivePm(pmNode.pm);
                        }}
                        title={t(lang, 'archiveProject')}
                        aria-label={t(lang, 'archiveProject')}
                        className={styles.flowPmArchiveBtn}
                      >
                        <Archive size={12} />
                      </button>
                    )}
                  </div>
                );
              }

              if (row.type === 'junction') {
                const jNode = row as TopologyJunctionNode;
                const dimmed = Boolean(focusedPm && focusedPm !== jNode.pm);
                return (
                  <div
                    key={jNode.id}
                    className={styles.flowJunction}
                    style={{
                      left: jNode.x,
                      top: jNode.y,
                      width: jNode.w,
                      height: jNode.h,
                      backgroundColor: `var(--${pmColor(jNode.pm)})`,
                      opacity: dimmed ? 0.25 : 0.72,
                    }}
                  />
                );
              }

              if (row.type === 'label' || row.type === 'day') {
                const lNode = row as TopologyLabelRow;
                const dimmed = Boolean(focusedPm && focusedPm !== lNode.pm);
                return (
                  <div
                    key={lNode.id}
                    className={`${styles.flowBundleLabel} ${
                      lNode.status === 'blocked' ? styles.flowBundleLabelBlocked : ''
                    }`}
                    style={{
                      left: lNode.x,
                      top: lNode.y,
                      width: lNode.w,
                      height: lNode.h,
                      opacity: dimmed ? 0.35 : 1,
                    }}
                  >
                    <span>{lNode.title}</span>
                    {lNode.count !== undefined && (
                      <span className={`${styles.flowBundleCount} tabular-nums`}>
                        {lNode.count}
                      </span>
                    )}
                  </div>
                );
              }

              if (row.type === 'ended') {
                const eNode = row as TopologyEndedNode;
                const dimmed = Boolean(focusedPm && focusedPm !== eNode.pm);
                return (
                  <div
                    key={eNode.id}
                    role="button"
                    tabIndex={0}
                    data-testid={`board-ended-toggle-${eNode.pm}`}
                    aria-expanded={eNode.open}
                    onMouseEnter={() => {
                      clearHoverTimers();
                      setHoveredTask(null);
                      setHoveredEnded(eNode);
                    }}
                    onMouseLeave={() =>
                      setHoveredEnded((cur) => (cur?.id === eNode.id ? null : cur))
                    }
                    onClick={() => onToggleEndedPm(eNode.pm)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onToggleEndedPm(eNode.pm);
                      }
                    }}
                    className={styles.flowEndedNode}
                    style={{
                      left: eNode.x,
                      top: eNode.y,
                      width: eNode.w,
                      height: eNode.h,
                      opacity: dimmed ? 0.35 : 0.92,
                    }}
                  >
                    {eNode.open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span className={`${styles.flowEndedTitle} tabular-nums`}>
                      {t(lang, 'endedCount', eNode.count)}
                    </span>
                    {!eNode.open && eNode.recent.length > 0 && (
                      <span className={styles.flowEndedPreview}>
                        · {eNode.recent.join(' · ')}
                      </span>
                    )}
                    {eNode.open && eNode.dropped > 0 && (
                      <button
                        type="button"
                        onClick={(ev) => onToggleShowDropped(ev, eNode.pm)}
                        className={styles.flowDroppedToggle}
                      >
                        {eNode.showDropped
                          ? t(lang, 'hideDropped', eNode.dropped)
                          : t(lang, 'showDropped', eNode.dropped)}
                      </button>
                    )}
                  </div>
                );
              }

              // `row.type === 'task'`
              const tNode = row as TopologyTaskNode;
              const dimmed = Boolean(focusedPm && focusedPm !== tNode.pm);
              const isWaiting = tNode.status === 'blocked' && !tNode.answered;
              const ended = isEndedStatus(tNode.status);
              const dropped = isDroppedStatus(tNode.status);
              const pm = pmByKey.get(tNode.pm) ?? null;
              const steps = !tNode.entry && !ended && !dropped ? parseTaskSteps(tNode.raw, lang) : null;
              const agent = !tNode.entry && tNode.w >= 460 ? resolveTaskAgent(tNode.raw, pm, terminals) : null;
              const isHovered = hoveredTask?.id === tNode.id;

              const statusColor = isWaiting
                ? 'var(--blocked)'
                : tNode.status === 'review'
                  ? 'var(--status-review-fg)'
                  : tNode.liveWorking
                    ? 'var(--working)'
                    : ended
                      ? 'var(--done)'
                      : 'var(--muted)';

              return (
                <div
                  key={tNode.id}
                  role="button"
                  tabIndex={0}
                  data-testid={`board-task-row-${tNode.taskId}`}
                  onMouseEnter={() => scheduleHoverTask(tNode)}
                  onMouseLeave={scheduleLeaveTask}
                  onContextMenu={(e) =>
                    onTaskContextMenu(e, tNode.raw, pm, (openDiff) =>
                      onSelectProject(tNode.pm, { threadId: tNode.taskId, openDiff }),
                    )
                  }
                  onClick={() => onSelectProject(tNode.pm, { threadId: tNode.taskId })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectProject(tNode.pm, { threadId: tNode.taskId });
                    }
                  }}
                  className={`${styles.flowTaskNode} ${
                    isWaiting
                      ? styles.flowTaskNodeBlocked
                      : tNode.entry
                        ? styles.flowTaskNodeEntry
                        : ''
                  } ${isHovered ? styles.flowTaskNodeHover : ''}`}
                  style={{
                    left: tNode.x,
                    top: tNode.y,
                    width: tNode.w,
                    height: tNode.h,
                    opacity: dimmed ? 0.35 : 1,
                  }}
                >
                  <BoardStatusMark
                    status={tNode.status}
                    liveWorking={tNode.liveWorking}
                    waiting={isWaiting}
                    offline={tNode.offline}
                    ended={ended}
                    dropped={dropped}
                    size={tNode.entry ? 13 : 14.5}
                  />

                  {tNode.number != null && (
                    <span className={`${styles.flowTaskNum} font-mono tabular-nums`}>
                      #{tNode.number}
                    </span>
                  )}

                  <span
                    className={`${styles.flowTaskTitle} ${
                      isWaiting
                        ? styles.flowTaskTitleBlocked
                        : tNode.entry
                          ? styles.flowTaskTitleEntry
                          : ''
                    }`}
                  >
                    {tNode.title}
                  </span>

                  <span className={styles.flowTaskRight}>
                    {steps?.hasPlan && steps.pill && (
                      <span className={`${styles.stepChip} font-mono tabular-nums`}>
                        {steps.pill}
                      </span>
                    )}

                    {!tNode.entry && tNode.branch && (
                      <span className={`${styles.branchChip} font-mono`} title={tNode.branch}>
                        {tNode.branch}
                      </span>
                    )}

                    {agent && agent.displayChip && (
                      <span className={`${styles.agentMiniChip} font-mono`}>
                        {agent.displayChip}
                      </span>
                    )}

                    <span
                      className={`${styles.flowStatusPill} tabular-nums`}
                      style={{
                        color: tNode.entry ? 'var(--dim)' : statusColor,
                        backgroundColor: tNode.entry
                          ? 'transparent'
                          : `color-mix(in srgb, ${statusColor} 14%, transparent)`,
                      }}
                    >
                      {tNode.entry && tNode.time ? tNode.time : tNode.statusText}
                    </span>
                  </span>
                </div>
              );
            })}

            {/* Smart-Avoidance Interactive Hover Card for Tasks */}
            {hoveredTask && hoverCardBox && (() => {
              const pm = pmByKey.get(hoveredTask.pm) ?? null;
              const pmLabel = pm ? projectDisplayName(pm) || hoveredTask.pm : hoveredTask.pm;
              const agent = resolveTaskAgent(hoveredTask.raw, pm, terminals);
              const steps = parseTaskSteps(hoveredTask.raw, lang);
              const parentRef = parentThread(allTasks, hoveredTask.raw);
              const parentRec = parentRef ? taskById.get(parentRef.task) : undefined;
              const depTasks = (hoveredTask.dependsOn ?? [])
                .map((depId) => ({ id: depId, rec: taskById.get(depId) }))
                .slice(0, 4);
              const ctxLbl = contextLabel(hoveredTask.contextTokens ?? hoveredTask.raw.context_tokens, lang);

              return (
                <div
                  data-testid="board-flow-hover-card"
                  onMouseEnter={keepHoverCardOpen}
                  onMouseLeave={scheduleLeaveTask}
                  className={`${styles.flowHoverCard} animate-fade-in`}
                  style={{
                    left: hoverCardBox.x,
                    top: hoverCardBox.y,
                    width: hoverCardBox.w,
                  }}
                >
                  {/* Top meta line */}
                  <div className={styles.hoverCardTop}>
                    <span
                      className={styles.hoverCardDot}
                      style={{ backgroundColor: `var(--${pmColor(hoveredTask.pm)})` }}
                    />
                    {hoveredTask.number != null && (
                      <span className={`${styles.hoverCardNum} font-mono tabular-nums`}>
                        #{hoveredTask.number}
                      </span>
                    )}
                    <span className={styles.hoverCardPm}>{pmLabel}</span>
                    {hoveredTask.machine && (
                      <span className={`${styles.hoverCardMetaChip} font-mono`}>
                        {hoveredTask.machine}
                      </span>
                    )}
                    {agent.displayChip && (
                      <span className={`${styles.hoverCardMetaChip} font-mono`}>
                        {agent.displayChip}
                      </span>
                    )}
                  </div>

                  {/* Full title */}
                  <div className={styles.hoverCardTitle}>{hoveredTask.title}</div>

                  {/* Branch / Commit / Status / Context row */}
                  <div className={styles.hoverCardMetaRow}>
                    <span className={styles.hoverCardStatus}>{hoveredTask.statusText}</span>
                    {hoveredTask.branch && (
                      <span className={`${styles.hoverCardBranch} font-mono`}>
                        <GitBranch size={10.5} />
                        <span>{hoveredTask.branch}</span>
                      </span>
                    )}
                    {hoveredTask.commit && (
                      <span className={`${styles.hoverCardCommit} font-mono`}>
                        {hoveredTask.commit}
                      </span>
                    )}
                    {ctxLbl && (
                      <span className={`${styles.hoverCardCtx} tabular-nums`}>{ctxLbl}</span>
                    )}
                  </div>

                  {/* Vertical Steps checklist */}
                  {steps.hasPlan && steps.steps.length > 0 && (
                    <div className={styles.hoverCardSteps}>
                      {steps.steps.slice(0, 5).map((st, idx) => (
                        <div
                          key={idx}
                          className={`${styles.hoverCardStepRow} ${
                            st.state === 'done'
                              ? styles.hoverCardStepDone
                              : st.state === 'doing'
                                ? styles.hoverCardStepDoing
                                : ''
                          }`}
                        >
                          {st.state === 'done' ? (
                            <Check size={11} className={styles.hoverCardStepIconDone} />
                          ) : (
                            <Circle
                              size={9}
                              className={
                                st.state === 'doing'
                                  ? styles.hoverCardStepIconDoing
                                  : styles.hoverCardStepIconPending
                              }
                            />
                          )}
                          <span className={styles.hoverCardStepText}>{st.text}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Parent & depends_on clickable pills */}
                  {(parentRef || depTasks.length > 0) && (
                    <div className={styles.hoverCardRelRow}>
                      {parentRef && (
                        <button
                          type="button"
                          onClick={() =>
                            onSelectProject(parentRec?.pm || hoveredTask.pm, {
                              threadId: parentRef.task,
                            })
                          }
                          className={`${styles.hoverCardRelPill} font-mono`}
                        >
                          <span>↳ {parentRef.number ? `#${parentRef.number}` : parentRef.title}</span>
                        </button>
                      )}
                      {depTasks.map((dep) => (
                        <button
                          key={dep.id}
                          type="button"
                          onClick={() =>
                            onSelectProject(dep.rec?.pm || hoveredTask.pm, {
                              threadId: dep.rec?.id || dep.id,
                            })
                          }
                          className={`${styles.hoverCardRelPill} font-mono`}
                        >
                          <Link2 size={10} />
                          <span>
                            {dep.rec?.number ? `#${dep.rec.number}` : dep.id}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Cleaned latest log */}
                  {hoveredTask.latest && (
                    <div className={styles.hoverCardLatest}>
                      {logText(lang, hoveredTask.latest, true)}
                    </div>
                  )}

                  {/* Quick action footer */}
                  <div className={styles.hoverCardActions}>
                    <button
                      type="button"
                      onClick={() =>
                        onSelectProject(hoveredTask.pm, { threadId: hoveredTask.taskId })
                      }
                      className={styles.hoverCardActionBtn}
                    >
                      <ArrowUpRight size={11.5} />
                      <span>{t(lang, 'boardOpenDetails')}</span>
                    </button>
                    {hoveredTask.branch && (
                      <button
                        type="button"
                        onClick={() =>
                          onSelectProject(hoveredTask.pm, {
                            threadId: hoveredTask.taskId,
                            openDiff: true,
                          })
                        }
                        className={styles.hoverCardActionBtn}
                      >
                        <GitCompare size={11.5} />
                        <span>{t(lang, 'boardViewChanges')}</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })()}

            {/* Ended Fold Hover Preview Card */}
            {hoveredEnded && endedPreviewBox && (
              <div
                data-testid="board-flow-ended-preview"
                className={`${styles.flowHoverCard} animate-fade-in`}
                style={{
                  left: endedPreviewBox.x,
                  top: endedPreviewBox.y,
                  width: endedPreviewBox.w,
                  pointerEvents: 'none',
                }}
              >
                <div className={styles.hoverCardTop}>
                  <span className={styles.hoverCardPm}>
                    {t(lang, 'endedCount', hoveredEnded.count)}
                  </span>
                </div>
                <div className={styles.hoverCardSteps}>
                  {hoveredEnded.recent.slice(0, 3).map((title, idx) => (
                    <div key={idx} className={styles.hoverCardStepRow}>
                      <Check size={11} className={styles.hoverCardStepIconDone} />
                      <span className={styles.hoverCardStepText}>{title}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
