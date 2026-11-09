/**
 * Disassemble dialog, opened from a button in the part page header.
 *
 * The server decides everything that matters: disassemble.py supplies the
 * preview and repeats every check when the request is made. This file only lets
 * you choose the stock item, the number of units and what actually came back.
 *
 * The dialog is plain DOM attached to document.body, like the plugin's panels,
 * so it needs no build step. Being outside any panel it cannot inherit colours,
 * so it reads Mantine's CSS variables, which follow the light and dark themes.
 */

const ACTION_ENDPOINT = '/api/action/';
const ACTION_NAME = 'neu-build-tools';

/** Quantities are stored to five decimal places, so round float noise to that. */
function round5(value) {
  return Math.round(value * 1e5) / 1e5;
}

function fmt(value) {
  const number = Number(value);
  return Number.isFinite(number) ? String(round5(number)) : '-';
}

/** What a BOM line returns by default for this many units. */
export function defaultReturn(line, units) {
  if (line.blocked || line.consumable) return 0;
  return round5(Number(line.per_unit) * units);
}

/** Describe where a line's returned quantity will end up. */
export function destinationText(line, source) {
  if (line.blocked) return line.blocked;

  if (line.target) {
    const where = line.target.location_name || 'no location';
    return `Add to stock item #${line.target.pk} (${fmt(line.target.quantity)} in ${where})`;
  }

  const where = line.default_location_name || source?.location_name || 'no location';
  return `New stock item in ${where}`;
}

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

const STYLES = `
.neu-dis-backdrop {
  position: fixed; inset: 0; z-index: 1000; overflow-y: auto; padding: 5vh 1rem;
  background: rgba(0, 0, 0, 0.5);
}
.neu-dis {
  max-width: 860px; margin: 0 auto; padding: 1.25rem; border-radius: 8px;
  font-size: 0.875rem; line-height: 1.45;
  color: var(--mantine-color-text, #212529);
  background: var(--mantine-color-body, #fff);
  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
}
.neu-dis h2 { margin: 0 0 1rem; font-size: 1.15rem; font-weight: 600; }
.neu-dis .neu-controls { display: flex; flex-wrap: wrap; gap: 1rem; margin-bottom: 1rem; }
.neu-dis label { display: flex; flex-direction: column; gap: 0.2rem; font-weight: 500; }
.neu-dis select, .neu-dis input {
  font: inherit; font-weight: 400; color: inherit; background: transparent;
  padding: 0.3rem 0.5rem; border-radius: 4px;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-dis select option { color: #212529; background: #fff; }
.neu-dis input.neu-units { width: 6rem; }
.neu-dis input.neu-qty { width: 6rem; text-align: right; }
.neu-dis .neu-scroll { overflow-x: auto; }
.neu-dis table { width: 100%; border-collapse: collapse; }
.neu-dis th {
  text-align: left; font-weight: 600; font-size: 0.78rem; padding: 0.35rem 0.5rem;
  border-bottom: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-dis td {
  padding: 0.35rem 0.5rem; vertical-align: middle;
  border-bottom: 1px solid color-mix(in srgb, currentColor 10%, transparent);
}
.neu-dis .neu-num { text-align: right; white-space: nowrap; }
.neu-dis .neu-muted { opacity: 0.68; }
.neu-dis .neu-tag {
  margin-left: 0.4rem; padding: 0 0.35rem; border-radius: 3px; font-size: 0.72rem;
  background: color-mix(in srgb, currentColor 12%, transparent);
}
.neu-dis .neu-warn { color: #e8590c; }
.neu-dis .neu-flash { margin-top: 0.75rem; padding: 0.45rem 0.75rem; border-radius: 6px; }
.neu-dis .neu-flash.neu-good { background: color-mix(in srgb, #2f9e44 14%, transparent); }
.neu-dis .neu-flash.neu-bad { background: color-mix(in srgb, #e03131 14%, transparent); }
.neu-dis .neu-footer {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end;
  gap: 0.6rem; margin-top: 1rem;
}
.neu-dis .neu-summary { flex: 1 1 16rem; }
.neu-dis button {
  font: inherit; font-weight: 500; cursor: pointer; color: inherit;
  padding: 0.4rem 0.9rem; border-radius: 5px; background: transparent;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-dis button.neu-go { color: #fff; background: #d9480f; border-color: #d9480f; }
.neu-dis button:disabled { opacity: 0.5; cursor: not-allowed; }
`;

/**
 * Entry point. InvenTree's primary action calls this with
 * {featureContext, inventreeContext, serverContext}.
 */
export async function openDisassembleDialog({ inventreeContext, serverContext }) {
  const api = inventreeContext?.api;
  const partId = serverContext?.part_id;

  if (!api || !partId) {
    console.error('neu-build-tools: disassemble opened without an API or part');
    return;
  }

  // A second click must not stack a second dialog.
  if (document.querySelector('.neu-dis-backdrop')) return;

  const panel = el('div', { class: 'neu-dis', role: 'dialog', 'aria-modal': 'true' });
  const backdrop = el('div', { class: 'neu-dis-backdrop' }, [el('style', null, STYLES), panel]);

  let busy = false;
  let done = false;

  function close() {
    if (busy) return;
    document.removeEventListener('keydown', onKeyDown, true);
    backdrop.remove();
  }

  function onKeyDown(event) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    }
  }

  document.addEventListener('keydown', onKeyDown, true);
  document.body.appendChild(backdrop);

  /**
   * The action endpoint reports refusals as 200 with result: false, and turns
   * an unexpected server error into a 404 "no matching action".
   */
  async function call(data) {
    let response;

    try {
      response = await api.post(ACTION_ENDPOINT, {
        action: ACTION_NAME,
        data: { tool: 'disassemble', part: partId, ...data },
      });
    } catch (error) {
      const detail = error?.response?.data;
      throw new Error(detail?.error || detail?.detail || error?.message || 'Request failed');
    }

    if (!response.data?.result) {
      throw new Error(response.data?.error || 'The server refused the request');
    }

    return response.data.info;
  }

  function showMessage(message) {
    panel.replaceChildren(
      el('h2', null, 'Disassemble'),
      el('div', { class: 'neu-flash neu-bad' }, message),
      el('div', { class: 'neu-footer' }, [
        el('button', { type: 'button', onClick: close }, 'Close'),
      ]),
    );
  }

  panel.appendChild(el('p', { class: 'neu-muted' }, 'Loading...'));

  let preview;

  try {
    preview = await call({ operation: 'preview' });
  } catch (error) {
    showMessage(`Could not load this part: ${error.message}`);
    return;
  }

  const usable = preview.sources.filter((source) => !source.blocked);
  let source = usable[0] ?? null;
  let units = 1;

  // Quantities the user has typed, by BOM item. Anything else follows the units.
  const overrides = new Map();

  function returnFor(line) {
    return overrides.has(line.bom_item) ? overrides.get(line.bom_item) : defaultReturn(line, units);
  }

  /** Why the request cannot be sent right now, or null. */
  function problem() {
    if (!source) return 'No stock can be disassembled.';
    if (!Number.isInteger(units) || units < 1) return 'Units must be a whole number of at least 1.';
    if (units > source.free) return `Stock item #${source.pk} only has ${source.free} unallocated.`;

    for (const line of preview.lines) {
      const quantity = returnFor(line);
      const limit = round5(Number(line.per_unit) * units);
      if (!Number.isFinite(quantity) || quantity < 0) return `${line.name}: invalid quantity.`;
      if (quantity > limit) return `${line.name}: ${units} unit(s) only contain ${fmt(limit)}.`;
    }

    if (!preview.lines.some((line) => returnFor(line) > 0)) {
      return 'Nothing would be returned to stock.';
    }

    return null;
  }

  async function submit() {
    if (busy || problem()) return;
    busy = true;
    update();

    try {
      const result = await call({
        operation: 'perform',
        stock_item: source.pk,
        quantity: units,
        lines: preview.lines.map((line) => ({
          bom_item: line.bom_item,
          quantity: String(returnFor(line)),
        })),
      });

      done = true;
      busy = false;
      showResult(result);
      // Refresh the page's stock figures and tables behind the dialog.
      inventreeContext.queryClient?.invalidateQueries?.();
    } catch (error) {
      busy = false;
      update(`Nothing was changed. ${error.message}`);
    }
  }

  function showResult(result) {
    panel.replaceChildren(
      el('h2', null, `Disassembled ${result.quantity} x ${preview.part.name}`),
      el('div', { class: 'neu-scroll' }, el('table', null, [
        el('thead', null, el('tr', null, [
          el('th', null, 'Returned'),
          el('th', { class: 'neu-num' }, 'Quantity'),
          el('th', null, 'Now in'),
        ])),
        el('tbody', null, result.returned.map((row) => el('tr', null, [
          el('td', null, row.name),
          el('td', { class: 'neu-num' }, `${fmt(row.quantity)} ${row.units}`),
          el('td', null, `${row.created ? 'New stock item' : 'Stock item'} #${row.stock_item}`
            + ` (${row.location_name || 'no location'})`),
        ]))),
      ])),
      el('div', { class: 'neu-footer' }, [
        el('button', { type: 'button', onClick: close }, 'Close'),
      ]),
    );
  }

  let quantityInputs = new Map();
  let destinationCells = new Map();
  let limitCells = new Map();
  let summary;
  let flash;
  let goButton;
  let cancelButton;

  /** Refresh the parts of the dialog which depend on its inputs, leaving focus alone. */
  function update(message) {
    if (done) return;

    for (const line of preview.lines) {
      const input = quantityInputs.get(line.bom_item);
      // Not the box being typed in, or clearing it to retype would refill it.
      if (input && input !== document.activeElement && !overrides.has(line.bom_item)) {
        input.value = String(returnFor(line));
      }
      destinationCells.get(line.bom_item).textContent = destinationText(line, source);
      limitCells.get(line.bom_item).textContent = fmt(Number(line.per_unit) * units);
    }

    const issue = problem();

    summary.className = `neu-summary ${issue ? 'neu-warn' : 'neu-muted'}`;
    summary.textContent = issue
      ?? `Removes ${units} from stock item #${source.pk}. There is no automatic undo.`;

    flash.replaceChildren();
    if (message) flash.appendChild(el('div', { class: 'neu-flash neu-bad' }, message));

    goButton.disabled = busy || Boolean(issue);
    goButton.textContent = busy ? 'Working...' : 'Disassemble';
    cancelButton.disabled = busy;
  }

  function sourceLabel(item) {
    const where = item.location_name || 'no location';
    const held = Number(item.quantity) === item.free ? `${item.free}` : `${item.free} free of ${fmt(item.quantity)}`;
    return `#${item.pk}: ${held} in ${where}${item.blocked ? ` (${item.blocked})` : ''}`;
  }

  function lineRow(line) {
    const tags = [
      line.consumable ? el('span', { class: 'neu-tag' }, 'consumable') : null,
      line.optional ? el('span', { class: 'neu-tag' }, 'optional') : null,
    ];

    const destination = el('td', { class: line.blocked ? 'neu-warn' : 'neu-muted' });
    const limit = el('td', { class: 'neu-num neu-muted' });
    destinationCells.set(line.bom_item, destination);
    limitCells.set(line.bom_item, limit);

    let quantityCell = el('span', { class: 'neu-muted' }, '0');

    if (!line.blocked) {
      const input = el('input', {
        class: 'neu-qty',
        type: 'number',
        min: 0,
        step: 'any',
        'aria-label': `Quantity of ${line.name} to return`,
        value: String(returnFor(line)),
        onInput: (event) => {
          // An empty box means "back to the default", not zero.
          if (event.target.value === '') overrides.delete(line.bom_item);
          else overrides.set(line.bom_item, Number(event.target.value));
          update();
        },
        onBlur: () => update(),
      });
      quantityInputs.set(line.bom_item, input);
      quantityCell = input;
    }

    return el('tr', null, [
      el('td', null, [line.name, ...tags]),
      limit,
      el('td', { class: 'neu-num' }, [quantityCell, line.units ? ` ${line.units}` : null]),
      destination,
    ]);
  }

  function showForm() {
    quantityInputs = new Map();
    destinationCells = new Map();
    limitCells = new Map();

    if (preview.sources.length === 0 || !source) {
      showMessage(preview.sources.length === 0
        ? `${preview.part.name} has no stock to disassemble.`
        : `None of the stock of ${preview.part.name} can be disassembled: `
          + preview.sources.map((item) => `#${item.pk} is ${item.blocked}`).join(', ') + '.');
      return;
    }

    summary = el('div');
    flash = el('div');
    goButton = el('button', { class: 'neu-go', type: 'button', onClick: submit }, 'Disassemble');
    cancelButton = el('button', { type: 'button', onClick: close }, 'Cancel');

    panel.replaceChildren(
      el('h2', null, `Disassemble ${preview.part.name}`),
      el('div', { class: 'neu-controls' }, [
        el('label', null, ['Stock item', el('select', {
          onChange: (event) => {
            source = usable.find((item) => item.pk === Number(event.target.value));
            update();
          },
        }, preview.sources.map((item) => el('option', {
          value: item.pk,
          disabled: Boolean(item.blocked),
          selected: item.pk === source.pk,
        }, sourceLabel(item))))]),
        el('label', null, ['Units', el('input', {
          class: 'neu-units',
          type: 'number',
          min: 1,
          step: 1,
          value: '1',
          onInput: (event) => {
            units = Number(event.target.value);
            update();
          },
        })]),
      ]),
      el('div', { class: 'neu-scroll' }, el('table', null, [
        el('thead', null, el('tr', null, [
          el('th', null, 'Component'),
          el('th', { class: 'neu-num' }, 'In BOM'),
          el('th', { class: 'neu-num' }, 'Return'),
          el('th', null, 'Goes to'),
        ])),
        el('tbody', null, preview.lines.map(lineRow)),
      ])),
      flash,
      el('div', { class: 'neu-footer' }, [summary, cancelButton, goButton]),
    );

    update();
  }

  showForm();
}
