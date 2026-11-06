// SPDX-License-Identifier: Apache-2.0
import { clockText, etaLong, etaShort, modelLabel, STATE_CHIPS, stateLabel } from '../format.ts';
import { MabariDef, type LiveAgent } from '../gen/models.ts';
import { decisionColors, decisionLabels, providers, type ProviderName } from '../shared/tokens.ts';
import { useOfficeStore } from '../data/officeStore.ts';
import { R } from './background.ts';
import {
  bubbleBox,
  MAX_SETTLE,
  PINNED_RANK,
  placeBubbles,
  rowOf,
  tagBox,
  type Box,
  type BubbleItem,
} from './bubbles.ts';
import { drawChar } from './character.ts';
import { restingLook } from './resting.ts';
import type { OfficeScene, Walker } from './scene.ts';
import { moved, spreadTags, type Shift } from './tagSpread.ts';
import { chipFor } from './talk.ts';
import { inScope, matches, useOfficeUi } from './uiStore.ts';
import { placeTrophies } from './trophyLayer.ts';
import { whereWorking } from './where.ts';

const STEP_LABELS: Record<string, string> = {
  read_file: 'Read',
  edit_file: 'Edit',
  run_shell: 'Shell',
  web_search: 'Browse',
  think: 'Plan',
  spawn_agent: 'Subagent',
  approval: 'Approval',
  instruction: 'Your instruction',
  finish: 'Finished',
  start: 'Started',
  retry: 'Retry',
  interrupt: 'Interrupted',
  message: 'Message',
};

function esc(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

/** Only touches the DOM when the content changed, because this runs every frame. */
function setHtml(element: Element, html: string): void {
  const cached = element as Element & { lastHtml?: string };
  if (cached.lastHtml !== html) {
    element.innerHTML = html;
    cached.lastHtml = html;
  }
}

const providerClass = (agent: LiveAgent) =>
  providers[agent.provider as ProviderName]?.cssClass ?? 'p-custom';

function fmtClock(value: number): string {
  const seconds = Math.max(0, Math.round(value));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${hours ? `${hours}:${pad(minutes)}` : minutes}:${pad(seconds % 60)}`;
}

const fmtK = (value: number) => (value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value));

/** How much tags and bubbles are drawn at, for an office zoom: they grow and shrink with it. */
function overlayScale(zoom: number): number {
  return Number(Math.max(0.72, Math.min(1.6, zoom / 1.05)).toFixed(2));
}

/** Name tags and speech bubbles, positioned over the canvas every frame. */
/** Tags and bubbles grow and shrink with the office, and quiet bubbles hide when it's small. */
function scaleTags(layer: HTMLElement, scene: OfficeScene): void {
  const overlay = layer.closest<HTMLElement>('.ovl');
  if (!overlay) return;
  const zoom = scene.matrix().a;
  // On a big floor drawn very small, tags show only names, so neighbours don't run together.
  overlay.classList.toggle('tiny', zoom < 0.6);
  const scale = overlayScale(zoom).toFixed(2);
  if (overlay.dataset.oz === scale) return;
  overlay.dataset.oz = scale;
  overlay.style.setProperty('--oz', scale);
  overlay.classList.toggle('far', Number(scale) < 0.86);
}

/**
 * An element's size before the overlay's scaling, measured only when what is in it changed:
 * this runs every frame, and reading a size forces the page to lay out. A bubble that is not
 * showing is shown for the moment it takes to measure. Null when it takes no room at all.
 */
interface Size {
  key: string;
  width: number;
  height: number;
  /** For a bubble: its height cut to one line, with the class `one`. */
  oneLine: number;
}
const measured = new WeakMap<Element, Size>();
function sizeOf(element: HTMLElement, key: string): Size | null {
  const known = measured.get(element);
  if (known?.key === key) return known;
  const wasHidden = element.hidden;
  const wasOne = element.classList.contains('one');
  element.hidden = false;
  element.classList.remove('one');
  const size: Size = { key, width: element.offsetWidth, height: element.offsetHeight, oneLine: 0 };
  element.classList.add('one');
  size.oneLine = element.offsetHeight;
  element.classList.toggle('one', wasOne);
  element.hidden = wasHidden;
  if (!size.width && !size.height) {
    measured.delete(element);
    return null;
  }
  measured.set(element, size);
  return size;
}

/** The bubbles that were cut to one line last frame, so this frame draws them that way again. */
const cutShort = new WeakSet<Element>();

/** What one agent's bubble and tag need from the placing pass, once their content is in. */
interface Placing {
  id: string;
  bubble: HTMLElement;
  tag: HTMLElement;
  /** Where the tag hangs from, and where the bubble sits when nothing is in its way, in pixels. */
  at: { x: number; y: number };
  bubbleAt: { x: number; y: number };
  /** How far the bubble may come down towards its agent, in pixels. */
  settle: number;
  rank: number;
  /** Not wanted at all: nothing to say, walking, or in the spotlight. */
  quiet: boolean;
  /** Well off the screen, so its tag takes no part in keeping tags apart. */
  offscreen: boolean;
  /** What the bubble says, so quiet bubbles that say the same in a row show once. */
  text: string;
  /** May be cut to one line to make room. A reply is read in full, and an approval is brief. */
  shortenable: boolean;
  tagKey: string;
  bubbleKey: string;
}

/** How far past the floor's edge, in pixels, an agent is before it counts as off the screen. */
const OFFSCREEN = 90;

/** A session running as Mabari, the default agent, is "Mabari · Shop", after its folder. */
const shownName = (agent: Pick<LiveAgent, 'name' | 'defId'>) =>
  agent.defId === MabariDef ? `Mabari · ${agent.name}` : agent.name;

function renderTags(layer: HTMLElement, scene: OfficeScene, agents: LiveAgent[]): Placing[] {
  const ui = useOfficeUi.getState();
  const { width, height } = scene.size;
  const seen = new Set<string>();
  const messages = useOfficeStore.getState().office?.messages ?? [];
  const projects = useOfficeStore.getState().office?.projects ?? [];
  const now = Date.now();
  const nameOf = (id: string) => scene.walkers.get(id)?.name ?? 'someone';
  const placing: Placing[] = [];
  for (const walker of scene.walkers.values()) {
    seen.add(walker.id);
    let element = layer.querySelector<HTMLElement>(`[data-o="${CSS.escape(walker.id)}"]`);
    if (!element) {
      element = document.createElement('div');
      element.dataset.o = walker.id;
      element.innerHTML = `<div class="bub"></div><div class="tag ${providerClass(walker)}"><span class="nt"></span><span class="qd" hidden>Waiting to deliver</span><span class="mchip" hidden></span></div>`;
      layer.appendChild(element);
    }
    // An agent on its way across the floor has no tag over the part that is covered.
    const visible =
      inScope(walker, ui, agents) && matches(walker, ui) && !scene.outsideArea(walker);
    element.hidden = !visible;
    if (!visible) continue;

    const bubble = element.firstElementChild as HTMLElement;
    const tag = element.lastElementChild as HTMLElement;
    const point = scene.screenOf(walker);
    const left = `${(point.x / width) * 100}%`;
    element.style.setProperty('--ac', walker.hue);
    tag.style.left = left;
    tag.style.top = `${(point.y / height) * 100}%`;

    const eta = etaShort(walker);
    // Short lines stacked, rather than one long pill, so neighbouring tags keep apart: the name,
    // then for a workflow sub-agent where it works, then the model and time left.
    const where = walker.workflow ? whereWorking(walker, projects) : null;
    const tagHtml =
      `<span class="nn"><span class="pdot" style="width:7px;height:7px;border-radius:2px"></span><b>${esc(shownName(walker))}</b></span>` +
      (where
        ? `<span class="pj"><i style="background:${esc(where.color)}"></i><span class="pjn">${esc(where.name)}</span></span>`
        : '') +
      `<span class="nm"><small>${esc(modelLabel(walker.model))}</small>${eta ? `<em>${eta}</em>` : ''}</span>`;
    setHtml(tag.firstElementChild!, tagHtml);
    const attention = walker.state === 'approval' || walker.state === 'error';
    tag.className = `tag ${providerClass(walker)}${ui.selected === walker.id ? ' sel' : ''}${attention ? ' attn' : ''}`;
    const queued = Boolean(walker.queued?.length);
    tag.querySelector<HTMLElement>('.qd')!.hidden = !queued;
    const chip = chipFor(walker.id, messages, now, nameOf);
    const chipElement = tag.querySelector<HTMLElement>('.mchip')!;
    chipElement.hidden = !chip;
    if (chip) {
      if (chipElement.textContent !== chip.text) chipElement.textContent = chip.text;
      chipElement.style.setProperty('--mc', chip.color);
      chipElement.className = `mchip ${chip.outlined ? 'mc-out' : 'mc-in'}`;
    }

    const isReply = walker.bubbleKind === 'reply';
    const isTalk = walker.bubbleKind === 'talk';
    const isAsk = walker.bubbleKind === 'ask';
    const spotlit = ui.selected === walker.id && !ui.team && ui.spotlight;
    // An agent well off the screen, as one is when the view is zoomed in on a party or a desk, has
    // nothing to say: its quiet bubble would only be pushed in at the edge, away from its agent.
    const offscreen =
      point.x < -OFFSCREEN ||
      point.x > width + OFFSCREEN ||
      point.y < -OFFSCREEN ||
      point.y > height + OFFSCREEN;
    const quiet = !walker.bubble || (walker.path.length > 0 && !isReply) || (spotlit && !isReply);
    // What needs you and what answers you is never hidden. See bubbles.ts.
    const asking = isAsk || (walker.state === 'approval' && !isTalk);
    const rank = asking ? 3 : isReply || (walker.state === 'error' && !isTalk) ? 2 : isTalk ? 1 : 0;
    const away = offscreen && rank < PINNED_RANK;
    bubble.hidden = quiet || away;
    if (bubble.textContent !== walker.bubble) bubble.textContent = walker.bubble;
    const bubbleClass = `bub${isReply ? ' reply' : ''}${isTalk ? ' talk' : ''}${isAsk ? ' ask' : ''}${walker.state === 'approval' && !isTalk ? ' red' : ''}${rank >= PINNED_RANK ? ' pin' : ''}`;
    bubble.className = cutShort.has(bubble) ? `${bubbleClass} one` : bubbleClass;
    bubble.style.borderColor = isTalk ? walker.talkColor : '';
    const raised = walker.state === 'thinking' || walker.state === 'error' ? 26 : 0;
    const bubblePoint = scene.screenOf({ x: walker.x, y: walker.y - 48 - raised });
    // A raised bubble may come back down to the usual place, and a little nearer than that.
    const usual = raised ? scene.screenOf({ x: walker.x, y: walker.y - 48 }).y : bubblePoint.y;
    placing.push({
      id: walker.id,
      bubble,
      tag,
      at: point,
      bubbleAt: bubblePoint,
      settle: MAX_SETTLE + Math.max(0, usual - bubblePoint.y),
      rank,
      quiet: quiet || away,
      offscreen,
      text: walker.bubble ?? '',
      shortenable: rank < 3 && !isReply,
      tagKey: `${tagHtml}|${chip?.text ?? ''}|${queued}|${tag.className}`,
      bubbleKey: `${walker.bubble}|${bubbleClass}`,
    });
  }
  for (const element of [...layer.querySelectorAll<HTMLElement>('[data-o]')]) {
    if (!seen.has(element.dataset.o!)) element.remove();
  }
  return placing;
}

/**
 * A label other than an agent's: a resting agent file's tag in the lounge, or Mabari's. They take
 * part in keeping tags apart, so neither is ever drawn over an agent's name.
 */
interface Label {
  id: string;
  element: HTMLElement;
  /** Where it hangs from, in pixels from the floor's top left corner. */
  at: { x: number; y: number };
  /** What is in it, so its size is measured only when that changes. */
  key: string;
  /** Mabari's label sits over its head on its rounds, hanging up from where it is anchored. */
  above?: boolean;
  /** At its desk, Mabari's label sits flush under it, not 4 pixels lower like a tag. */
  flush?: boolean;
  /** Not drawn when the layer hides tags (the quiet ones, not Mabari's label on its rounds). */
  quiet: boolean;
}

/** Moves an element by margin, which no transform of its own undoes. Writes only on a change. */
function shiftBy(element: HTMLElement, shift: Shift | undefined): void {
  const place = shift ? `${shift.dx}|${shift.dy}` : '';
  if (element.dataset.shift === place) return;
  if (place) element.dataset.shift = place;
  else delete element.dataset.shift;
  element.style.marginLeft = shift && shift.dx ? `${shift.dx}px` : '';
  element.style.marginTop = shift && shift.dy ? `${shift.dy}px` : '';
}

/**
 * Where a label's box is, given the way the overlay scales and positions it. A tag hangs 4 pixels
 * under its anchor; Mabari's label hangs flush under it at its desk, and up from its head out on
 * its rounds. All of them scale about the edge they hang from.
 */
function labelBox(label: Label, size: Size, scale: number): Box {
  if (label.above) return bubbleBox(label.at.x, label.at.y, size.width, size.height, scale);
  const box = tagBox(label.at.x, label.at.y, size.width, size.height, scale);
  if (!label.flush) return box;
  return { ...box, top: label.at.y, bottom: label.at.y + scale * size.height };
}

/**
 * Puts each name tag clear of the others, then each bubble over its agent, moved clear of the
 * name tags and of other bubbles, or hidden if it cannot be, and keeps it on the floor. See
 * tagSpread.ts and bubbles.ts for the rules.
 */
function placeOnFloor(
  layer: HTMLElement,
  scene: OfficeScene,
  placing: Placing[],
  labels: Label[],
): void {
  const { width, height } = scene.size;
  const overlay = layer.closest<HTMLElement>('.ovl');
  const scale = overlayScale(scene.matrix().a);
  const far = overlay?.classList.contains('far') ?? false;
  const tiny = overlay?.classList.contains('tiny') ? 'tiny' : '';
  const tagsHidden = layer.classList.contains('hide-tags');
  const bubblesHidden = layer.classList.contains('hide-bub');
  // Every tag on the floor, with the box it fills where it hangs. A tag that is not drawn covers
  // nothing, and takes no room.
  const shown: { id: string; element: HTMLElement; box: Box; fixed: boolean }[] = [];
  for (const entry of placing) {
    const selected = entry.tag.classList.contains('sel') || entry.tag.classList.contains('attn');
    if (!entry.offscreen && (!tagsHidden || selected)) {
      const size = sizeOf(entry.tag, `${entry.tagKey}|${tiny}`);
      if (size) {
        shown.push({
          id: `o:${entry.id}`,
          element: entry.tag,
          box: tagBox(entry.at.x, entry.at.y, size.width, size.height, scale),
          fixed: selected,
        });
      }
    }
  }
  for (const label of labels) {
    if (label.element.hidden || (label.quiet && tagsHidden)) {
      shiftBy(label.element, undefined);
      continue;
    }
    const size = sizeOf(label.element, `${label.key}|${tiny}`);
    if (size) {
      shown.push({
        id: `l:${label.id}`,
        element: label.element,
        box: labelBox(label, size, scale),
        fixed: false,
      });
    }
  }
  const shifts = spreadTags(
    shown.map(({ id, box, fixed }) => ({ id, box, fixed })),
    width,
  );
  // A tag that is not drawn this frame goes back to where it hangs, so it is not stale when it is.
  const drawn = new Set(shown.map((one) => one.element));
  for (const entry of placing) if (!drawn.has(entry.tag)) shiftBy(entry.tag, undefined);
  for (const one of shown) shiftBy(one.element, shifts.get(one.id));
  // Bubbles keep clear of the tags where they now are.
  const tags: Box[] = shown.map((one) => moved(one.box, shifts.get(one.id)));
  const items: BubbleItem[] = [];
  for (const entry of placing) {
    // A bubble the zoom or the noise filters already hide needs no place.
    const pinned = entry.rank >= PINNED_RANK;
    if (entry.quiet || (!pinned && (far || bubblesHidden))) continue;
    const size = sizeOf(entry.bubble, entry.bubbleKey);
    if (size) {
      const { x, y } = entry.bubbleAt;
      const box = bubbleBox(x, y, size.width, size.height, scale);
      const short =
        entry.shortenable && size.oneLine < size.height - 1
          ? bubbleBox(x, y, size.width, size.oneLine, scale)
          : undefined;
      items.push({
        id: entry.id,
        rank: entry.rank,
        box,
        short,
        settle: entry.settle,
        text: entry.text,
        row: rowOf(entry.at.y),
      });
    }
  }
  const placed = placeBubbles(items, tags, width);
  for (const entry of placing) {
    const place = placed.get(entry.id);
    if (place) {
      entry.bubble.hidden = place.hidden;
      entry.bubble.classList.toggle('one', place.short);
      if (place.short) cutShort.add(entry.bubble);
      else cutShort.delete(entry.bubble);
    }
    entry.bubble.style.left = `${((entry.bubbleAt.x + (place?.shift ?? 0)) / width) * 100}%`;
    entry.bubble.style.top = `${((entry.bubbleAt.y - (place?.lift ?? 0)) / height) * 100}%`;
  }
}

/**
 * Quiet name tags for the agent definitions resting in the lounge. They aren't agents, so they
 * have no model, bubble or message chip, and a search or filter doesn't pick them out.
 */
function renderResting(layer: HTMLElement, scene: OfficeScene): Label[] {
  const { width, height } = scene.size;
  const shown = scene.restingShown();
  const seen = new Set<string>();
  const labels: Label[] = [];
  for (const { def, walker } of scene.resting) {
    seen.add(walker.id);
    let element = layer.querySelector<HTMLElement>(`[data-r="${CSS.escape(walker.id)}"]`);
    if (!element) {
      const look = restingLook(def);
      element = document.createElement('div');
      element.dataset.r = walker.id;
      element.className = `tag rest ${providers[look.provider].cssClass}`;
      element.innerHTML = `<span class="rn"><span class="pdot" style="width:7px;height:7px;border-radius:2px"></span><b>${esc(def.name)}</b></span>`;
      element.style.setProperty('--ac', look.hue);
      layer.appendChild(element);
    }
    element.hidden = !shown;
    if (!shown) continue;
    const point = scene.screenOf(walker);
    element.style.left = `${(point.x / width) * 100}%`;
    element.style.top = `${(point.y / height) * 100}%`;
    labels.push({ id: walker.id, element, at: point, key: `rest|${def.name}`, quiet: true });
  }
  for (const element of [...layer.querySelectorAll<HTMLElement>('[data-r]')]) {
    if (!seen.has(element.dataset.r!)) element.remove();
  }
  return labels;
}

function renderReadout(readout: HTMLElement, agents: LiveAgent[], selected: LiveAgent | null) {
  const ui = useOfficeUi.getState();
  let rows: [string, string][];
  if (selected) {
    rows = [
      ['Elapsed', fmtClock(selected.elapsed)],
      ['Left', selected.estimate ? fmtClock(selected.estimate.secondsLeft) : '–'],
      ['Tokens', `${fmtK(selected.tokensIn)} in · ${fmtK(selected.tokensOut)} out`],
      ['Cost', `$${selected.cost.toFixed(2)}`],
    ];
  } else {
    const scoped = agents.filter((agent) => inScope(agent, ui, agents));
    const finish = Math.max(0, ...scoped.map((agent) => agent.estimate?.finishAt ?? 0));
    rows = [
      ['Agents', String(scoped.length)],
      ['Working', String(scoped.filter((agent) => agent.working).length)],
      ['Finish', finish ? `~${clockText(finish)}` : '–'],
    ];
  }
  setHtml(
    readout,
    rows
      .map(([label, value]) => `<div><span>${label}</span><b class="num">${esc(value)}</b></div>`)
      .join(''),
  );
  readout.hidden = agents.length === 0;
}

function renderSpotlight(
  layer: HTMLElement,
  scene: OfficeScene,
  walker: Walker | null,
  t: number,
): void {
  const ui = useOfficeUi.getState();
  const show = !!walker && !ui.team && ui.spotlight;
  layer.hidden = !show;
  if (!show || !walker) return;

  const svg = layer.querySelector('svg')!;
  const hero = layer.querySelector<HTMLElement>('.fhero')!;
  const info = layer.querySelector<HTMLElement>('.finfo')!;
  const steps = layer.querySelector<HTMLElement>('.fsteps')!;
  const { width: cw, height: ch } = scene.size;

  // The selected agent, drawn large and facing you.
  const unit = Math.max(3, Math.min(7, Math.floor(Math.min(ch * 0.5, 320) / 48)));
  const heroW = 48 * unit;
  const heroH = 60 * unit;
  const canvas = hero.querySelector('canvas')!;
  if (canvas.width !== heroW || canvas.height !== heroH) {
    canvas.width = heroW;
    canvas.height = heroH;
  }
  const g = canvas.getContext('2d')!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, heroW, heroH);
  g.imageSmoothingEnabled = false;
  g.setTransform(unit, 0, 0, unit, 0, 0);
  drawChar(
    g,
    { ...walker, x: 24, y: 54, path: [], front: true, popUntil: 0, dir: 0 },
    t,
    false,
    false,
  );
  if (['editing', 'running', 'reading', 'browsing'].includes(walker.state)) {
    const screen = (providers[walker.provider as ProviderName] ?? providers.custom).color;
    R(g, 13, 36, 22, 2, '#3A3D4D');
    R(g, 15, 27, 18, 10, '#4A4E61');
    R(g, 16, 28, 16, 8, screen);
    R(g, 16, 28, 16, 2, 'rgba(255,255,255,.25)');
  }
  if (walker.state === 'thinking') {
    const phase = Math.floor(t / 350) % 3;
    for (let dot = 0; dot < 3; dot++) {
      g.globalAlpha = dot <= phase ? 1 : 0.25;
      R(g, 30 + dot * 4, 4 - dot * 2, 3, 3, '#C9C9CE');
    }
    g.globalAlpha = 1;
  }

  const heroX = Math.round(cw / 2 - heroW / 2);
  const heroY = Math.round(ch / 2 - heroH / 2 + 10);
  Object.assign(hero.style, {
    left: `${heroX}px`,
    top: `${heroY}px`,
    width: `${heroW}px`,
    height: `${heroH}px`,
  });

  const name = hero.querySelector('.fhname')!;
  setHtml(
    name,
    `<span class="idot" style="--ac:${esc(walker.hue)}"></span><b>${esc(walker.name)}</b><span class="muted">${esc(walker.model.split(' · ')[0] ?? '')}</span>`,
  );

  const label = walker.bubble || stateLabel(walker.state);
  const bubble = hero.querySelector('.fbubble')!;
  if (bubble.textContent !== label) bubble.textContent = label;
  bubble.className = `fbubble${walker.state === 'approval' ? ' red' : ''}`;

  const eta = etaLong(walker);
  setHtml(
    info,
    `<div class="fhead"><span>Info</span><span class="fstate">${esc(stateLabel(walker.state))}</span></div><div class="fname"><span class="idot" style="--ac:${esc(walker.hue)}"></span><b>${esc(walker.name)}</b><span class="mono muted">#A-${String(walker.n).padStart(4, '0')}</span></div><div class="ftask">${esc(walker.task)}</div><div class="fmeta"><span class="chip ${STATE_CHIPS[walker.state] ?? ''}">${walker.estimate ? '<i></i>' : ''}${esc(stateLabel(walker.state))}</span>${etaShort(walker) ? `<span class="muted">${esc(eta)}</span>` : ''}</div>`,
  );

  const colours: Record<string, string> = decisionColors;
  const labels: Record<string, string> = decisionLabels;
  const items = [
    { kind: 'now', text: label, when: 'live', title: 'Now' },
    ...(walker.feed ?? []).slice(0, 2).map((event) => ({
      kind: event.tool,
      text: event.summary,
      when: clockText(event.time),
      title: STEP_LABELS[event.tool] ?? labels[event.tool] ?? event.tool,
    })),
  ];
  setHtml(
    steps,
    items
      .map((item, index) => {
        const colour =
          colours[item.kind] ?? (item.kind === 'message' ? '#1DD1A1' : 'var(--accent)');
        return `<div class="fstep${index === 0 ? ' live' : ''}" style="--dc:${colour}"><div class="fsh"><span class="dec" style="--dc:${colour}">${esc(item.title)}</span><span class="mono muted">${esc(item.when)}</span></div><div class="fst">${esc(item.text)}</div></div>`;
      })
      .join(''),
  );

  const infoW = info.offsetWidth || 220;
  const infoH = info.offsetHeight || 110;
  const stepsW = steps.offsetWidth || 236;
  const stepsH = steps.offsetHeight || 190;
  const gap = Math.max(28, Math.min(72, (cw - heroW - infoW - stepsW) / 2 - 24));
  const middle = heroY + heroH * 0.52;
  let stepsX = heroX + heroW + gap;
  const infoX = heroX - gap - infoW;
  const showInfo = infoX >= 8;
  info.hidden = !showInfo;
  if (stepsX + stepsW > cw - 8) stepsX = cw - 8 - stepsW;
  const stepsY = Math.min(ch - stepsH - 60, Math.max(12, middle - stepsH / 2));
  const infoY = Math.min(ch - infoH - 60, Math.max(12, middle - infoH / 2));
  steps.style.left = `${stepsX}px`;
  steps.style.top = `${stepsY}px`;
  info.style.left = `${infoX}px`;
  info.style.top = `${infoY}px`;

  svg.setAttribute('viewBox', `0 0 ${cw} ${ch}`);
  const fromX = heroX + heroW - unit * 8;
  const midX = (fromX + stepsX) / 2;
  let lines = '';
  [...steps.children].forEach((step, index) => {
    const element = step as HTMLElement;
    const y = stepsY + element.offsetTop + element.offsetHeight / 2;
    const live = index === 0 ? ' live' : '';
    lines += `<path d="M${fromX} ${middle} H${midX} V${y} H${stepsX}" class="fl${live}"/><circle cx="${stepsX}" cy="${y}" r="3.5" class="fn${live}"/>`;
  });
  lines += `<circle cx="${fromX}" cy="${middle}" r="4" class="fn live"/>`;
  if (showInfo) {
    const edge = infoX + infoW;
    const infoMiddle = infoY + infoH / 2;
    const toX = heroX + unit * 8;
    lines += `<path d="M${edge} ${infoMiddle} H${(edge + toX) / 2} V${middle} H${toX}" class="fl"/><circle cx="${edge}" cy="${infoMiddle}" r="3.5" class="fn"/><circle cx="${toX}" cy="${middle}" r="4" class="fn"/>`;
  }
  setHtml(svg, lines);
}

export interface OverlayElements {
  tags: HTMLElement;
  readout: HTMLElement;
  spotlight: HTMLElement;
  hint: HTMLElement | null;
  zoom: HTMLElement | null;
  /** The design note about amber tags, kept beside the first agent with a waiting instruction. */
  queueNote: HTMLElement | null;
}

function placeQueueNote(note: HTMLElement, scene: OfficeScene, agents: LiveAgent[]): void {
  const waiting = agents.find((agent) => (agent.queued?.length ?? 0) > 0);
  const walker = waiting ? scene.walkers.get(waiting.id) : undefined;
  if (!walker) return;
  const { width, height } = scene.floor;
  note.style.left = `${Math.max(1, Math.min(70, (walker.x / width) * 100 - 14))}%`;
  note.style.top = `${Math.min(80, (walker.y / height) * 100 + 9)}%`;
}

/**
 * Mabari's label. At its desk it sits under Mabari, as in the prototype; out on its rounds it
 * goes above its head, over the bubbles, so it's never hidden by whoever it's with.
 */
function renderMabari(layer: HTMLElement, scene: OfficeScene): Label {
  let element = layer.querySelector<HTMLElement>('.mabtag');
  if (!element) {
    element = document.createElement('div');
    element.className = 'mabtag';
    layer.appendChild(element);
  }
  const { width, height } = scene.size;
  const m = scene.manager;
  const point = scene.screenOf({ x: m.x, y: scene.mabariHome ? m.y + 20 : m.y - 58 });
  element.classList.toggle('away', !scene.mabariHome);
  // Its desk is in the lobby, outside the work area and the lounge, so it goes with the floor there.
  element.hidden = scene.outsideArea(m);
  element.style.left = `${(point.x / width) * 100}%`;
  element.style.top = `${(point.y / height) * 100}%`;
  if (element.textContent !== scene.mabariLabel) element.textContent = scene.mabariLabel;
  return {
    id: 'mabari',
    element,
    at: point,
    key: `mabari|${scene.mabariLabel}|${scene.mabariHome}`,
    above: !scene.mabariHome,
    flush: scene.mabariHome,
    // At its desk the label goes when tags are hidden; out on its rounds it stays.
    quiet: scene.mabariHome,
  };
}

/** Everything drawn in HTML over the canvas, updated once a frame. */
export function renderOverlays(
  elements: OverlayElements,
  scene: OfficeScene,
  agents: LiveAgent[],
): void {
  const ui = useOfficeUi.getState();
  const walker = ui.selected ? (scene.walkers.get(ui.selected) ?? null) : null;
  const shown = walker && inScope(walker, ui, agents) && matches(walker, ui) ? walker : null;
  const placing = renderTags(elements.tags, scene, agents);
  const labels = [...renderResting(elements.tags, scene), renderMabari(elements.tags, scene)];
  scaleTags(elements.tags, scene);
  placeOnFloor(elements.tags, scene, placing, labels);
  const overlay = elements.tags.closest<HTMLElement>('.ovl');
  if (overlay) placeTrophies(overlay, scene);
  renderReadout(elements.readout, agents, walker);
  renderSpotlight(elements.spotlight, scene, shown, performance.now());
  if (elements.hint) elements.hint.hidden = walker !== null;
  if (elements.queueNote && document.body.classList.contains('notes')) {
    placeQueueNote(elements.queueNote, scene, agents);
  }
  if (elements.zoom) {
    const text = `${Math.round(scene.view.s * 100)}%`;
    if (elements.zoom.textContent !== text) elements.zoom.textContent = text;
  }
}
