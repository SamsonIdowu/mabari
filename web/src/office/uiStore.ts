// SPDX-License-Identifier: Apache-2.0
import { create } from 'zustand';
import type { Answer, MessageMode, TeamLine } from '../data/api.ts';
import type { AccountKind, LiveAgent } from '../gen/models.ts';
import { hashWith } from '../routes.ts';
import { nextZoom } from './camera.ts';
import { onFloor, STATE_LOCATIONS } from './layout.ts';

export type StatusFilter = 'all' | 'needs' | 'active';

/** Which part of the floor shows: everyone, only the work area, or only the lounge. */
export type AreaFilter = 'all' | 'work' | 'lounge';

/** The Projects page's tab: every project, the open ones, or the completed ones. */
export type ProjectsTab = 'all' | 'open' | 'done';

export interface OfficeFilters {
  project: string;
  provider: string;
  model: string;
  status: StatusFilter;
  area: AreaFilter;
  team: string | null;
}

interface OfficeUi extends OfficeFilters {
  selected: string | null;
  zoom: number;
  pan: { x: number; y: number };
  follow: boolean;
  spotlight: boolean;
  fullscreen: boolean;
  /**
   * The list of everyone on the floor, beside it: shown or hidden by choice, or null to show it
   * when the window is wide enough. In full screen it is hidden unless `floorListFull` is set.
   */
  floorList: boolean | null;
  floorListFull: boolean;
  /** The auto approve banner, shown briefly after it is turned on. */
  autoBanner: boolean;
  /** The Create a new agent dialog, with the desk or project it was opened for. */
  newAgent: { desk?: number; project?: string; account?: AccountKind } | null;
  /** The free desk someone clicked, to put an agent file's agent at it with a task. */
  startAtDesk: number | null;
  /** The New project chat. */
  newProject: boolean;
  /** The project whose chat is open on the Projects page. */
  projectChat: string | null;
  /** Full screen's panel of Mabari's latest updates. */
  mabariUpdates: boolean;
  mode: MessageMode;
  /** "auto", "selected", "everyone" or an agent id. */
  target: string;
  panelTab: 'live' | 'trail' | 'chats';
  highlight: string | null;
  /** The approval whose card is open. It closes if that approval is settled or replaced. */
  reviewing: string | null;
  /** The card was opened by voice, so it says a click is still needed. */
  spokenApproval: boolean;
  autoDialog: boolean;
  answers: Record<string, Answer>;
  teamAnswer: { question: string; lines: TeamLine[] } | null;
  /** The open conversation: "all" or a thread key, the two names sorted and joined by "|". */
  thread: string;
  /** The Conversations page's project tab. */
  threadProject: string;
  projectsTab: ProjectsTab;
  /** Counts the clicks on Where on the floor, so the view frames a part again on a second click. */
  areaFramed: number;
  /** Shows only one part of the floor, or all of it, and frames it in the view. */
  showArea: (area: AreaFilter) => void;
  zoomBy: (direction: number) => void;
  fit: () => void;
  set: (patch: Partial<OfficeUiFields>) => void;
  clearFilters: () => void;
  /** Forgets what the office was showing, after a wipe or a demo load replaced it. */
  resetOffice: () => void;
}

type OfficeUiFields = Omit<OfficeUi, 'set' | 'clearFilters' | 'resetOffice'>;

const NO_FILTERS: OfficeFilters = {
  project: 'all',
  provider: 'all',
  model: 'all',
  status: 'all',
  area: 'all',
  team: null,
};

/** What a fresh office shows. Layout choices such as spotlight and full screen are kept. */
const FRESH_VIEW = {
  ...NO_FILTERS,
  selected: null,
  zoom: 1,
  pan: { x: 0, y: 0 },
  follow: false,
  autoBanner: false,
  newAgent: null,
  startAtDesk: null,
  newProject: false,
  projectChat: null,
  mabariUpdates: false,
  target: 'auto',
  panelTab: 'live',
  highlight: null,
  reviewing: null,
  spokenApproval: false,
  autoDialog: false,
  answers: {},
  teamAnswer: null,
  thread: 'all',
  threadProject: 'all',
  projectsTab: 'all',
} satisfies Partial<OfficeUiFields>;

export const useOfficeUi = create<OfficeUi>((set) => ({
  ...FRESH_VIEW,
  spotlight: true,
  fullscreen: false,
  floorList: null,
  floorListFull: false,
  mode: 'instruct',
  areaFramed: 0,
  showArea: (area) =>
    set((state) => ({ area, areaFramed: state.areaFramed + 1, follow: false, team: null })),
  zoomBy: (direction) =>
    set((state) => {
      const zoom = nextZoom(state.zoom, direction);
      // The scene keeps the pan inside the office, so a wide office stays where it was.
      return { zoom, team: null, follow: false };
    }),
  fit: () => set({ zoom: 1, pan: { x: 0, y: 0 }, follow: false, team: null }),
  set: (patch) => set(patch),
  clearFilters: () => set(NO_FILTERS),
  resetOffice: () => set(FRESH_VIEW),
}));

/**
 * Opens an agent from anywhere, as the prototype does: the floor widens only if the agent is out of
 * view, and messages typed next go to that agent.
 */
export function openAgent(agent: LiveAgent, agents: LiveAgent[]): void {
  const ui = useOfficeUi.getState();
  const widen = inScope(agent, ui, agents)
    ? {}
    : { project: 'all', area: 'all' as const, team: null };
  ui.set({ ...widen, selected: agent.id, target: 'selected' });
  // The address names the agent, so a link or a reload opens its panel and Back closes it.
  window.location.hash = hashWith('office', 'agent', agent.id);
}

/**
 * What clicking an agent on the floor does, from the canvas or the list beside it: opens its
 * panel, sends what is typed next to it, and opens its approval for review if it is waiting.
 */
export function selectAgent(agent: Pick<LiveAgent, 'id' | 'state' | 'approval'>): void {
  useOfficeUi.getState().set({
    selected: agent.id,
    target: 'selected',
    reviewing: agent.state === 'approval' ? (agent.approval?.id ?? null) : null,
  });
}

/**
 * What clicking an agent file resting in the lounge does, on the floor or in the list beside it:
 * its panel opens, as any agent's does. Its key is restKey's, `def:` and the file's id.
 */
export function selectResting(key: string): void {
  useOfficeUi.getState().set({ selected: key, follow: false, reviewing: null });
}

/**
 * Agent files resting in the lounge belong to no project or team, so a filter on either hides
 * them, as does showing only the work area.
 */
export function filesShown(filters: Pick<OfficeFilters, 'project' | 'team' | 'area'>): boolean {
  return !filters.team && filters.project === 'all' && filters.area !== 'work';
}

/**
 * Which part of the floor an agent is in, by what it is doing: in the work area at its desk,
 * resting in the lounge when idle, or elsewhere, which is a room such as the meeting room, where a
 * lead briefs a new sub-agent. A workflow sub-agent never rests in the lounge: off duty, it leaves
 * from where it worked. It follows the agent's state, so an agent leaves a view as it gets up.
 */
export function areaOf(agent: Pick<LiveAgent, 'state' | 'workflow'>): 'work' | 'lounge' | 'room' {
  const location = STATE_LOCATIONS[agent.state] ?? 'desk';
  if (location === 'lounge') return agent.workflow ? 'work' : 'lounge';
  return location === 'desk' ? 'work' : 'room';
}

/** The key of the conversation between two agents, by name. */
export function threadKey(first: string, second: string): string {
  return [first, second].sort().join('|');
}

/** Opens one conversation between agents on the Conversations page, across every project. */
export function openThread(key: string): void {
  useOfficeUi.getState().set({ thread: key, threadProject: 'all' });
  window.location.hash = '#conversations?tab=between';
}

const working = (agent: LiveAgent) => agent.working;

/** Approvals and errors: the only things that are red. */
export function urgent(agent: Pick<LiveAgent, 'state'>): boolean {
  return agent.state === 'approval' || agent.state === 'error';
}

/**
 * The one meaning of "needs you" (decision 1 of the first UX round): an agent waiting for
 * something only you can give, which is an approval, an error or an open question. A queued
 * instruction is a wait, not a request, so it does not count. The rail badge, Home, the floor
 * header, the Needs me tab and the Needs you group all come from this, so they always agree.
 */
export function needsYou(agent: Pick<LiveAgent, 'state' | 'question'>): boolean {
  return urgent(agent) || Boolean(agent.question);
}

/** Instructions are waiting for the agent's next checkpoint: amber, and counted apart from needs you. */
export function hasQueued(agent: Pick<LiveAgent, 'queued'>): boolean {
  return (agent.queued?.length ?? 0) > 0;
}

/**
 * The colour a count of agents who need you takes: red when an approval or an error waits, and
 * calm when only questions do, which wait quietly. Only approvals and errors are red.
 */
export function needsTone(agents: Pick<LiveAgent, 'state'>[]): 'red' | 'calm' {
  return agents.some(urgent) ? 'red' : 'calm';
}

/** The agents the office counts: those on the floor, and not on their way out. */
export function counted(agents: LiveAgent[]): LiveAgent[] {
  return onFloor(agents).filter((agent) => !agent.leaving);
}

/** Everyone in the office who needs you, wherever the filters point. The rail badge and Home use it. */
export function whoNeedsYou(agents: LiveAgent[]): LiveAgent[] {
  return counted(agents).filter(needsYou);
}

/** Project, team and area decide who is on the floor. Hidden agents keep working. */
export function inScope(agent: LiveAgent, filters: OfficeFilters, agents: LiveAgent[]): boolean {
  if (filters.area !== 'all' && areaOf(agent) !== filters.area) return false;
  if (filters.team) {
    const lead = agents.find((item) => item.id === filters.team);
    if (!lead || (agent.id !== lead.id && agent.leadId !== lead.id)) return false;
  }
  return filters.project === 'all' || agent.projectId === filters.project;
}

/** The other filters only fade agents, so the room stays readable. */
export function matches(agent: LiveAgent, filters: OfficeFilters): boolean {
  if (filters.provider !== 'all' && agent.provider !== filters.provider) return false;
  if (filters.model !== 'all' && agent.model !== filters.model) return false;
  if (filters.status === 'needs') return needsYou(agent);
  if (filters.status === 'active') return working(agent);
  return true;
}
