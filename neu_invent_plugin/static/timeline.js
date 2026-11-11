/**
 * Timeline panel: completed build orders as a chart over time, then by day.
 *
 * It lives on the Manufacturing page, as Print Plates does, and core.py adds a
 * "Timeline" tab to the top bar which links straight here. timeline.py sends
 * every completed order at once, so the date range and filter work locally and
 * the chart and list always show the same events.
 *
 * The chart is a time axis with one bar per order, at the moment it completed,
 * as tall as the quantity made. Orders too close together to draw side by side
 * stack into one column. Every part in the range gets its own colour, picked
 * by golden-angle steps around the hue wheel: see partColor.
 */

const ACTION_ENDPOINT = '/api/action/';
const ACTION_NAME = 'neu-build-tools';
const SEARCH_DELAY_MS = 150;
const DAY_MS = 24 * 60 * 60 * 1000;
// 360° / φ²: each new hue lands in the largest gap the earlier ones left, as
// seeds do on a sunflower head.
const GOLDEN_ANGLE = 137.50776405;
// Where the first (largest) part sits on the wheel: a mid blue.
const FIRST_HUE = 255;
// Cycled alongside the hue, so parts whose hues end up near each other once
// there are many of them still differ in lightness.
const LIGHTNESS = [0.64, 0.76, 0.52];
const CHROMA = 0.15;
const BAR_WIDTH = 6;
const BAR_GAP = 2;
const CHART_HEIGHT = 240;
const MARGIN = { top: 12, right: 12, bottom: 26, left: 36 };

const RANGES = [
  { key: '7', label: '7 days', days: 7 },
  { key: '30', label: '30 days', days: 30 },
  { key: '90', label: '90 days', days: 90 },
  { key: 'all', label: 'All', days: null },
];

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'value') node.value = value;
    else if (value !== null && value !== undefined && value !== false) {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of [].concat(children ?? [])) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs, children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value !== null && value !== undefined) node.setAttribute(key, String(value));
  }
  for (const child of [].concat(children ?? [])) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
  return node;
}

function pad(number) {
  return String(number).padStart(2, '0');
}

/**
 * When an event happened, in ms. Orders with no recorded time sit at noon on
 * their completion day: somewhere in the right day, and not on a day boundary.
 */
export function eventMoment(event) {
  if (event.time) return new Date(event.time).getTime();
  if (!event.date) return null;
  const [year, month, day] = event.date.split('-').map(Number);
  return new Date(year, month - 1, day, 12).getTime();
}

/**
 * The day an event belongs to, as "YYYY-MM-DD" in the viewer's timezone when
 * its time is known, else the order's completion date as the server has it.
 */
export function localDate(event) {
  if (!event.time) return event.date;
  const moment = new Date(event.time);
  return `${moment.getFullYear()}-${pad(moment.getMonth() + 1)}-${pad(moment.getDate())}`;
}

/**
 * Events by day, as [{date, events}], in order of first appearance. Input is
 * newest first. Days are merged rather than split if an event without a time
 * lands between two with one.
 */
export function groupByDay(events) {
  const days = new Map();
  for (const event of events) {
    const date = localDate(event);
    if (!days.has(date)) days.set(date, { date, events: [] });
    days.get(date).events.push(event);
  }
  return [...days.values()];
}

/** "Tuesday 10 November 2026" from "2026-11-10", without timezone drift. */
export function dayLabel(date) {
  if (!date) return 'No completion date';
  const [year, month, day] = date.split('-').map(Number);
  return new Date(year, month - 1, day).toLocaleDateString(undefined, {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });
}

/** "14:20" in the viewer's timezone. */
export function timeLabel(iso) {
  if (!iso) return '';
  const moment = new Date(iso);
  return `${pad(moment.getHours())}:${pad(moment.getMinutes())}`;
}

/** "3", or "2.5 m" for a part with units. */
export function quantityLabel(event) {
  return event.units ? `${event.completed} ${event.units}` : event.completed;
}

/** Units are only summed for parts without their own unit of measure. */
export function dayTotals(events) {
  let units = 0;
  for (const event of events) {
    if (!event.units) units += Number(event.completed) || 0;
  }
  const orders = events.length;
  const parts = [`${orders} ${orders === 1 ? 'order' : 'orders'}`];
  if (units) parts.push(`${units} ${units === 1 ? 'unit' : 'units'}`);
  return parts.join(' · ');
}

/** Whether an event matches the filter text, by part, IPN, order or title. */
export function matches(event, text) {
  if (!text) return true;
  const needle = text.toLowerCase();
  return [event.part_name, event.ipn, event.reference, event.title]
    .some((field) => field && field.toLowerCase().includes(needle));
}

/**
 * Part pk -> colour slot (0-based), for every part among these events, by
 * units made, most first. Ties go to the part made most recently. The first
 * slots are the furthest apart, so the biggest parts are the easiest to tell
 * apart.
 */
export function assignSlots(events) {
  const totals = new Map();
  events.forEach((event, index) => {
    const entry = totals.get(event.part) ?? { units: 0, first: index };
    entry.units += Number(event.completed) || 0;
    totals.set(event.part, entry);
  });
  const ranked = [...totals.entries()]
    .sort((a, b) => b[1].units - a[1].units || a[1].first - b[1].first)
  return new Map(ranked.map(([part], slot) => [part, slot]));
}

/**
 * Bars which would overlap at this scale, stacked into columns. Takes
 * [{x, event}] and returns [{x, items}], each x being the column's left edge.
 */
export function columns(placed, width) {
  const sorted = [...placed].sort((a, b) => a.x - b.x);
  const result = [];
  for (const item of sorted) {
    const last = result[result.length - 1];
    if (last && item.x - last.x < width) last.items.push(item.event);
    else result.push({ x: item.x, items: [item.event] });
  }
  return result;
}

/** About `count` round tick values from 0 to at least `max`. */
export function niceTicks(max, count = 4) {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const power = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw);
  const ticks = [];
  for (let index = 0; index * step < max + step; index++) {
    ticks.push(Number((index * step).toPrecision(12)));
  }
  return ticks;
}

/** Midnight-aligned time ticks, and how to label them, for a span. */
function timeTicks(start, end, width) {
  const span = end - start;
  const maxTicks = Math.max(2, Math.floor(width / 70));
  const stepsInDays = [1, 2, 7, 14, 30.4, 61, 91, 182, 365];
  const stepDays = stepsInDays.find((days) => span / (days * DAY_MS) <= maxTicks) ?? 365;
  const ticks = [];
  const first = new Date(start);
  first.setHours(0, 0, 0, 0);

  if (stepDays >= 30) {
    const months = Math.round(stepDays / 30.4);
    const cursor = new Date(first.getFullYear(), first.getMonth(), 1);
    while (cursor.getTime() <= end) {
      if (cursor.getTime() >= start) ticks.push(cursor.getTime());
      cursor.setMonth(cursor.getMonth() + months);
    }
    return { ticks, format: { month: 'short', year: '2-digit' } };
  }

  const cursor = new Date(first);
  if (stepDays === 7 || stepDays === 14) {
    // Start weeks on Monday.
    cursor.setDate(cursor.getDate() - ((cursor.getDay() + 6) % 7));
  }
  while (cursor.getTime() <= end) {
    if (cursor.getTime() >= start) ticks.push(cursor.getTime());
    cursor.setDate(cursor.getDate() + stepDays);
  }
  return { ticks, format: { day: 'numeric', month: 'short' } };
}

/** A bar segment's outline: square, or with 2px rounded top corners. */
function barPath(x, y, width, height, roundTop) {
  const r = roundTop ? Math.min(2, height / 2, width / 2) : 0;
  return `M${x},${y + height}V${y + r}` +
    (r ? `Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}` : `H${x + width}`) +
    `V${y + height}Z`;
}

const STYLES = `
.neu-tl {
  --neu-grid: #e1e0d9; --neu-axis: #c3c2b7; --neu-ink-muted: #898781;
  --neu-tip-bg: #ffffff; --neu-tip-border: rgba(11, 11, 11, 0.12);
  font-size: 0.875rem; line-height: 1.45;
}
[data-mantine-color-scheme="dark"] .neu-tl {
  --neu-grid: #2c2c2a; --neu-axis: #383835;
  --neu-tip-bg: #25262b; --neu-tip-border: rgba(255, 255, 255, 0.14);
}
.neu-tl .neu-bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; margin-bottom: 0.75rem;
}
.neu-tl .neu-ranges { display: inline-flex; gap: 0.25rem; }
.neu-tl .neu-ranges button[aria-pressed="true"] {
  font-weight: 600; background: color-mix(in srgb, currentColor 10%, transparent);
}
.neu-tl input {
  font: inherit; color: inherit; background: transparent; box-sizing: border-box;
  padding: 0.3rem 0.5rem; border-radius: 4px; width: min(18rem, 100%);
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-tl .neu-status { margin-left: auto; }
.neu-tl .neu-muted { opacity: 0.68; }
.neu-tl .neu-chart { position: relative; margin-bottom: 0.5rem; }
.neu-tl .neu-chart svg { display: block; overflow: visible; }
.neu-tl .neu-chart text { fill: var(--neu-ink-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.neu-tl .neu-seg { cursor: pointer; }
.neu-tl .neu-seg:hover, .neu-tl .neu-seg.neu-on { filter: brightness(1.15) saturate(1.1); }
.neu-tl .neu-tip {
  position: absolute; pointer-events: none; z-index: 5; min-width: 11rem; max-width: 18rem;
  padding: 0.45rem 0.6rem; border-radius: 6px; font-size: 0.8rem; line-height: 1.35;
  background: var(--neu-tip-bg); border: 1px solid var(--neu-tip-border);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.15);
}
.neu-tl .neu-tip-qty { font-size: 1rem; font-weight: 700; }
.neu-tl .neu-tip-part { display: flex; align-items: center; gap: 0.4rem; font-weight: 600; }
.neu-tl .neu-key { display: inline-block; flex: none; width: 10px; height: 10px; border-radius: 2px; }
.neu-tl .neu-tip .neu-key { width: 12px; height: 3px; border-radius: 1px; }
.neu-tl .neu-legend {
  display: flex; flex-wrap: wrap; gap: 0.3rem 1rem; margin-bottom: 1.25rem; font-size: 0.8rem;
}
.neu-tl .neu-legend span { display: inline-flex; align-items: center; gap: 0.35rem; }
.neu-tl .neu-list { max-width: 52rem; }
.neu-tl .neu-day { margin-bottom: 1.25rem; }
.neu-tl .neu-day-head {
  display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between;
  gap: 0.5rem; padding-bottom: 0.3rem; margin-bottom: 0.4rem;
  border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent);
}
.neu-tl .neu-day-name { font-size: 1rem; font-weight: 600; }
.neu-tl ol { list-style: none; margin: 0; padding: 0; }
.neu-tl li {
  display: grid; grid-template-columns: 3rem 1rem 1fr auto; column-gap: 0.5rem;
  align-items: start; padding: 0.3rem 0;
}
.neu-tl .neu-time { font-variant-numeric: tabular-nums; text-align: right; padding-top: 0.05rem; }
.neu-tl .neu-rail { position: relative; align-self: stretch; }
.neu-tl .neu-rail::before {
  content: ''; position: absolute; left: 50%; top: -0.3rem; bottom: -0.3rem; width: 2px;
  transform: translateX(-50%); background: color-mix(in srgb, currentColor 16%, transparent);
}
.neu-tl li:first-child .neu-rail::before { top: 0.55rem; }
.neu-tl li:last-child .neu-rail::before { bottom: calc(100% - 0.55rem); }
.neu-tl .neu-rail::after {
  content: ''; position: absolute; left: 50%; top: 0.3rem; width: 0.6rem; height: 0.6rem;
  transform: translateX(-50%); border-radius: 50%; background: var(--neu-dot, currentColor);
}
.neu-tl .neu-part { font-weight: 600; overflow-wrap: anywhere; }
.neu-tl .neu-meta { font-size: 0.8rem; }
.neu-tl .neu-qty {
  font-size: 1rem; font-weight: 600; white-space: nowrap; font-variant-numeric: tabular-nums;
  text-align: right;
}
.neu-tl .neu-short { font-size: 0.75rem; font-weight: 400; color: #e8590c; }
.neu-tl a { color: inherit; text-decoration: none; border-bottom: 1px dotted; }
.neu-tl button {
  font: inherit; font-weight: 500; cursor: pointer; color: inherit;
  padding: 0.3rem 0.75rem; border-radius: 5px; background: transparent;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-tl .neu-bad {
  padding: 0.4rem 0.6rem; border-radius: 6px; margin-bottom: 0.75rem;
  background: color-mix(in srgb, #e03131 14%, transparent);
}
`;

/**
 * The colour for slot n, as CSS oklch(). OKLCH keeps the same lightness and
 * chroma looking equally light and vivid at every hue, which HSL does not.
 */
export function partColor(slot) {
  const hue = (FIRST_HUE + slot * GOLDEN_ANGLE) % 360;
  const lightness = LIGHTNESS[slot % LIGHTNESS.length];
  return `oklch(${lightness} ${CHROMA} ${hue.toFixed(1)})`;
}

function slotColor(slot) {
  return slot === undefined ? 'currentColor' : partColor(slot);
}

/**
 * Panel entry point. InvenTree calls this with the target element and a context
 * holding the API client and navigate function.
 */
export function renderTimeline(target, ctx) {
  const api = ctx?.api;

  if (!target || !api) {
    console.error('neu-build-tools: timeline rendered without a target or API');
    return;
  }

  let allEvents = [];
  let truncated = false;
  let loading = true;
  let error = null;
  let search = '';
  let range = '30';
  let searchTimer = null;

  const status = el('span', { class: 'neu-muted neu-status' });
  const rangeButtons = RANGES.map((option) => el('button', {
    type: 'button',
    onClick: () => {
      range = option.key;
      show();
    },
  }, option.label));
  const searchBox = el('input', {
    type: 'search',
    placeholder: 'Filter by part or order',
    'aria-label': 'Filter by part or order',
    onInput: () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        search = searchBox.value.trim();
        show();
      }, SEARCH_DELAY_MS);
    },
  });

  const tip = el('div', { class: 'neu-tip', role: 'tooltip', hidden: true });
  const chart = el('div', { class: 'neu-chart' });
  const legend = el('div', { class: 'neu-legend' });
  const list = el('div', { class: 'neu-list' });
  const root = el('div', { class: 'neu-tl' }, [
    el('style', null, STYLES),
    el('div', { class: 'neu-bar' }, [
      el('div', { class: 'neu-ranges', role: 'group', 'aria-label': 'Date range' }, rangeButtons),
      searchBox,
      status,
    ]),
    chart,
    legend,
    list,
  ]);
  target.replaceChildren(root);

  let lastWidth = 0;
  const resize = new ResizeObserver(() => {
    const width = chart.clientWidth;
    if (width && width !== lastWidth) {
      lastWidth = width;
      show();
    }
  });
  resize.observe(chart);

  async function call(data) {
    let response;

    try {
      response = await api.post(ACTION_ENDPOINT, {
        action: ACTION_NAME,
        data: { tool: 'timeline', ...data },
      });
    } catch (failure) {
      const detail = failure?.response?.data;
      throw new Error(detail?.error || detail?.detail || failure?.message || 'Request failed');
    }

    if (!response.data?.result) {
      throw new Error(response.data?.error || 'The server refused the request');
    }

    return response.data.info;
  }

  function link(route, text) {
    return el('a', {
      href: `/web${route}`,
      onClick: (event) => {
        if (ctx.navigate) {
          event.preventDefault();
          ctx.navigate(route);
        }
      },
    }, text);
  }

  /** The events in the chosen date range, and that range's start and end. */
  function inRange() {
    const now = Date.now();
    const option = RANGES.find((r) => r.key === range);
    const dated = allEvents.filter((event) => eventMoment(event) !== null);
    let start;

    if (option.days) {
      const midnight = new Date(now);
      midnight.setHours(0, 0, 0, 0);
      start = midnight.getTime() - (option.days - 1) * DAY_MS;
    } else {
      const earliest = Math.min(...dated.map(eventMoment));
      const day = new Date(Number.isFinite(earliest) ? earliest : now);
      day.setHours(0, 0, 0, 0);
      start = day.getTime();
    }

    return {
      events: dated.filter((event) => eventMoment(event) >= start),
      start,
      end: now,
    };
  }

  function showTip(event, slot, anchor) {
    const lines = [
      el('div', { class: 'neu-tip-qty' }, [
        `× ${quantityLabel(event)}`,
        event.completed !== event.target
          ? el('span', { class: 'neu-short' }, ` of ${event.target} ordered`) : null,
      ]),
      el('div', { class: 'neu-tip-part' }, [
        el('span', { class: 'neu-key', style: `background:${slotColor(slot)}` }),
        el('span', null, event.part_name),
      ]),
      el('div', { class: 'neu-muted' }, [
        event.reference,
        event.title ? ` · ${event.title}` : '',
        event.user ? ` · ${event.user}` : '',
      ]),
      el('div', { class: 'neu-muted' },
        `${dayLabel(localDate(event))}${event.time ? `, ${timeLabel(event.time)}` : ' (time not recorded)'}`),
    ];
    tip.replaceChildren(...lines);
    tip.hidden = false;

    const box = chart.getBoundingClientRect();
    const mark = anchor.getBoundingClientRect();
    const tipWidth = tip.offsetWidth;
    let left = mark.left - box.left + mark.width / 2 - tipWidth / 2;
    left = Math.max(0, Math.min(left, box.width - tipWidth));
    let top = mark.top - box.top - tip.offsetHeight - 8;
    if (top < 0) top = mark.bottom - box.top + 8;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
  }

  function hideTip() {
    tip.hidden = true;
  }

  function drawChart(events, start, end, slots) {
    const width = chart.clientWidth || 800;
    const plotWidth = Math.max(50, width - MARGIN.left - MARGIN.right);
    const plotHeight = CHART_HEIGHT - MARGIN.top - MARGIN.bottom;
    const span = Math.max(end - start, 1);
    const xOf = (ms) => MARGIN.left + ((ms - start) / span) * (plotWidth - BAR_WIDTH);

    const placed = events.map((event) => ({ x: xOf(eventMoment(event)), event }));
    const cols = columns(placed, BAR_WIDTH + BAR_GAP);
    const heights = cols.map((col) =>
      col.items.reduce((sum, event) => sum + (Number(event.completed) || 0), 0));
    const yTicks = niceTicks(Math.max(1, ...heights));
    const yMax = yTicks[yTicks.length - 1];
    const yOf = (value) => MARGIN.top + plotHeight - (value / yMax) * plotHeight;

    const nodes = [];

    for (const value of yTicks) {
      const y = yOf(value);
      nodes.push(svg('line', {
        x1: MARGIN.left, x2: MARGIN.left + plotWidth, y1: y, y2: y,
        stroke: value === 0 ? 'var(--neu-axis)' : 'var(--neu-grid)', 'stroke-width': 1,
        'shape-rendering': 'crispEdges',
      }));
      nodes.push(svg('text', { x: MARGIN.left - 6, y: y + 4, 'text-anchor': 'end' }, value));
    }

    const { ticks, format } = timeTicks(start, end, plotWidth);
    for (const tick of ticks) {
      const x = xOf(tick) + BAR_WIDTH / 2;
      nodes.push(svg('line', {
        x1: x, x2: x, y1: MARGIN.top + plotHeight, y2: MARGIN.top + plotHeight + 4,
        stroke: 'var(--neu-axis)', 'stroke-width': 1, 'shape-rendering': 'crispEdges',
      }));
      nodes.push(svg('text', {
        x, y: MARGIN.top + plotHeight + 17, 'text-anchor': 'middle',
      }, new Date(tick).toLocaleDateString(undefined, format)));
    }

    // Stack each column's orders oldest at the bottom, with a 2px gap between.
    cols.forEach((col) => {
      const stack = [...col.items].sort((a, b) => eventMoment(a) - eventMoment(b));
      let base = 0;
      stack.forEach((event, index) => {
        const quantity = Number(event.completed) || 0;
        const top = yOf(base + quantity);
        const bottom = yOf(base) - (index > 0 ? BAR_GAP : 0);
        base += quantity;
        const height = bottom - top;
        if (height <= 0) return;

        const slot = slots.get(event.part);
        const path = svg('path', {
          class: 'neu-seg',
          d: barPath(col.x, top, BAR_WIDTH, height, index === stack.length - 1),
          fill: slotColor(slot),
          'aria-label': `${event.part_name}: ${quantityLabel(event)}, ${event.reference}`,
        });
        // The hit area is wider than the 6px bar so it can be aimed at.
        const hit = svg('rect', {
          x: col.x - 3, y: top, width: BAR_WIDTH + 6, height: Math.max(height, 4),
          fill: 'transparent', style: 'cursor:pointer',
        });
        const on = () => {
          path.classList.add('neu-on');
          showTip(event, slot, path);
        };
        const off = () => {
          path.classList.remove('neu-on');
          hideTip();
        };
        for (const node of [path, hit]) {
          node.addEventListener('pointerenter', on);
          node.addEventListener('pointerleave', off);
          node.addEventListener('click', () => ctx.navigate?.(`/manufacturing/build-order/${event.build}/`));
        }
        nodes.push(path, hit);
      });
    });

    const graphic = svg('svg', {
      width, height: CHART_HEIGHT, role: 'img',
      'aria-label': `Units completed per build order over time, ${events.length} orders`,
    }, nodes);

    chart.replaceChildren(graphic, tip);
    hideTip();
  }

  function drawLegend(events, slots) {
    const names = new Map(events.map((event) => [event.part, event.part_name]));
    const entries = [...slots.entries()]
      .filter(([part]) => names.has(part))
      .sort((a, b) => a[1] - b[1])
      .map(([part, slot]) =>
      el('span', null, [
        el('span', { class: 'neu-key', style: `background:${slotColor(slot)}` }),
        names.get(part),
      ]));
    legend.replaceChildren(...entries);
  }

  function eventRow(event, slot) {
    const short = event.completed !== event.target;
    const meta = [link(`/manufacturing/build-order/${event.build}/`, event.reference)];
    if (event.title) meta.push(` · ${event.title}`);
    if (event.user) meta.push(` · ${event.user}`);

    return el('li', null, [
      el('span', { class: 'neu-time neu-muted', title: event.time ? null : 'Time not recorded' },
        timeLabel(event.time) || '—'),
      el('span', { class: 'neu-rail', 'aria-hidden': 'true', style: `--neu-dot:${slotColor(slot)}` }),
      el('div', null, [
        el('div', { class: 'neu-part' }, link(`/part/${event.part}/`, event.part_name)),
        el('div', { class: 'neu-meta neu-muted' }, meta),
      ]),
      el('div', { class: 'neu-qty' }, [
        el('div', null, `× ${quantityLabel(event)}`),
        short ? el('div', { class: 'neu-short' }, `of ${event.target} ordered`) : null,
      ]),
    ]);
  }

  function drawList(events, slots) {
    const children = groupByDay(events).map((day) => el('section', { class: 'neu-day' }, [
      el('div', { class: 'neu-day-head' }, [
        el('span', { class: 'neu-day-name' }, dayLabel(day.date)),
        el('span', { class: 'neu-muted' }, dayTotals(day.events)),
      ]),
      el('ol', null, day.events.map((event) => eventRow(event, slots.get(event.part)))),
    ]));
    list.replaceChildren(...children);
  }

  function show() {
    rangeButtons.forEach((button, index) =>
      button.setAttribute('aria-pressed', String(RANGES[index].key === range)));

    if (loading || error) {
      chart.replaceChildren();
      legend.replaceChildren();
      list.replaceChildren(error
        ? el('div', { class: 'neu-bad' }, error)
        : el('p', { class: 'neu-muted' }, 'Loading...'));
      status.textContent = '';
      return;
    }

    const { events: ranged, start, end } = inRange();
    // Colours follow the date range, not the filter, so filtering never
    // repaints the parts which remain.
    const slots = assignSlots(ranged);
    const shown = ranged.filter((event) => matches(event, search));

    let units = 0;
    for (const event of shown) if (!event.units) units += Number(event.completed) || 0;
    status.textContent = `${shown.length} ${shown.length === 1 ? 'order' : 'orders'}` +
      (units ? ` · ${units} ${units === 1 ? 'unit' : 'units'}` : '') +
      (truncated ? ' · oldest orders not loaded' : '');

    drawChart(shown, start, end, slots);
    drawLegend(shown, slots);

    if (!shown.length) {
      list.replaceChildren(el('p', { class: 'neu-muted' }, search
        ? `No completed build orders in this range match "${search}".`
        : 'No build orders were completed in this range.'));
      return;
    }

    drawList(shown, slots);
  }

  call({}).then((info) => {
    allEvents = info.events;
    truncated = info.truncated;
  }).catch((failure) => {
    error = `Could not load the timeline: ${failure.message}`;
  }).finally(() => {
    loading = false;
    show();
  });

  show();
}
