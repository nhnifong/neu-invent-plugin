/**
 * Print Plates panel: one click adds the stock from a whole printer plate.
 *
 * It lives on the Manufacturing page, which hosts plugin panels without needing
 * a particular object, and core.py adds a "Print Plates" tab to the top bar
 * which links straight here.
 *
 * The server decides everything that matters: plates.py stores the plates and
 * repeats every check. Adding has no confirmation step, so each card offers an
 * Undo instead, which lasts until the page is reloaded.
 */

const ACTION_ENDPOINT = '/api/action/';
const ACTION_NAME = 'neu-build-tools';
const PART_ENDPOINT = '/api/part/';
const SEARCH_DELAY_MS = 150;
const SEARCH_LIMIT = 8;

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

/** Add a part to an editor's lines, or one more of it if already there. */
export function addLine(lines, part) {
  const existing = lines.find((line) => line.part === part.pk);
  if (existing) {
    existing.quantity += 1;
    return existing;
  }
  const line = { part: part.pk, name: part.full_name || part.name, quantity: 1 };
  lines.push(line);
  return line;
}

/** "2 geared lever left, 4 Finger pad" */
export function addedSummary(added) {
  return added.map((row) => `${row.quantity} ${row.name}`).join(', ');
}

/** A whole number of at least one, or null. */
export function wholeNumber(text) {
  const number = Number(text);
  return Number.isInteger(number) && number >= 1 ? number : null;
}

const STYLES = `
.neu-pp { font-size: 0.875rem; line-height: 1.45; }
.neu-pp .neu-bar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 0.75rem; margin-bottom: 0.9rem;
}
.neu-pp .neu-grid {
  display: grid; gap: 0.9rem; grid-template-columns: repeat(auto-fill, minmax(min(21rem, 100%), 1fr));
  align-items: start;
}
.neu-pp .neu-card {
  display: flex; flex-direction: column; gap: 0.6rem; padding: 0.8rem; border-radius: 8px;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
}
.neu-pp .neu-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
.neu-pp .neu-name { font-size: 1rem; font-weight: 600; overflow-wrap: anywhere; }
.neu-pp table { width: 100%; border-collapse: collapse; }
.neu-pp td, .neu-pp th { padding: 0.15rem 0.35rem; vertical-align: middle; }
.neu-pp th { text-align: left; font-size: 0.75rem; font-weight: 600; }
.neu-pp .neu-num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.neu-pp .neu-muted { opacity: 0.68; }
.neu-pp .neu-warn { color: #e8590c; }
.neu-pp a { color: inherit; text-decoration: none; border-bottom: 1px dotted; }
.neu-pp .neu-actions { display: flex; gap: 0.5rem; }
.neu-pp button {
  font: inherit; font-weight: 500; cursor: pointer; color: inherit;
  padding: 0.3rem 0.75rem; border-radius: 5px; background: transparent;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-pp button:disabled { opacity: 0.5; cursor: not-allowed; }
.neu-pp button.neu-add {
  flex: 1; padding: 0.55rem 0.9rem; font-size: 1.05rem; font-weight: 600; color: #fff;
  background: #2f9e44; border-color: #2f9e44;
}
.neu-pp button.neu-add:hover:not(:disabled) { background: #2b8a3e; }
.neu-pp button.neu-save { color: #fff; background: #2f9e44; border-color: #2f9e44; }
.neu-pp button.neu-quiet { padding: 0.1rem 0.5rem; font-size: 0.8rem; font-weight: 400; }
.neu-pp button.neu-danger { color: #e03131; }
.neu-pp input {
  font: inherit; color: inherit; background: transparent; box-sizing: border-box;
  padding: 0.3rem 0.5rem; border-radius: 4px;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
}
.neu-pp input.neu-count { width: 4.2rem; text-align: right; }
.neu-pp input.neu-qty { width: 5rem; text-align: right; }
.neu-pp input.neu-wide { width: 100%; }
.neu-pp .neu-flash {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 0.5rem; padding: 0.4rem 0.6rem; border-radius: 6px;
}
.neu-pp .neu-good { background: color-mix(in srgb, #2f9e44 14%, transparent); }
.neu-pp .neu-bad { background: color-mix(in srgb, #e03131 14%, transparent); }
.neu-pp .neu-form { display: flex; flex-direction: column; gap: 0.75rem; max-width: 42rem; }
.neu-pp label { display: flex; flex-direction: column; gap: 0.2rem; font-weight: 500; }
.neu-pp .neu-results { display: flex; flex-direction: column; margin-top: 0.25rem; }
.neu-pp button.neu-result {
  text-align: left; font-weight: 400; border: 0; border-radius: 4px; padding: 0.3rem 0.5rem;
}
.neu-pp button.neu-result:hover, .neu-pp button.neu-result.neu-first {
  background: color-mix(in srgb, currentColor 9%, transparent);
}
`;

/**
 * Panel entry point. InvenTree calls this with the target element and a context
 * holding the API client and navigate function.
 */
export function renderPrintPlates(target, ctx) {
  const api = ctx?.api;

  if (!target || !api) {
    console.error('neu-build-tools: print plates rendered without a target or API');
    return;
  }

  const body = el('div');
  const root = el('div', { class: 'neu-pp' }, [el('style', null, STYLES), body]);
  target.replaceChildren(root);

  let plates = [];
  let busy = false;
  let pageError = null;

  // By plate id: how many the next click adds, and the additions it can undo.
  const counts = new Map();
  const history = new Map();
  // By plate id: what happened last, as {good, text}.
  const notices = new Map();

  /**
   * The action endpoint reports refusals as 200 with result: false, and turns
   * an unexpected server error into a 404 "no matching action".
   */
  async function call(data) {
    let response;

    try {
      response = await api.post(ACTION_ENDPOINT, {
        action: ACTION_NAME,
        data: { tool: 'plates', ...data },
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

  function countFor(plate) {
    return counts.get(plate.id) ?? 1;
  }

  function addLabel(count) {
    return count === 1 ? '+1 plate' : `+${count ?? '?'} plates`;
  }

  /** Run a request against one plate's card, showing the outcome on that card. */
  async function onCard(plate, request) {
    if (busy) return;
    busy = true;
    notices.delete(plate.id);
    showPlates();

    try {
      await request();
    } catch (error) {
      notices.set(plate.id, { good: false, text: `Nothing was changed. ${error.message}` });
    } finally {
      busy = false;
      showPlates();
    }
  }

  function addPlate(plate) {
    const count = countFor(plate);

    onCard(plate, async () => {
      const result = await call({ operation: 'add', id: plate.id, count });

      plates = result.plates;
      counts.delete(plate.id);

      const undoable = history.get(plate.id) ?? [];
      undoable.push({ count, added: result.added });
      history.set(plate.id, undoable);

      notices.set(plate.id, { good: true, text: `Added ${addedSummary(result.added)}` });
    });
  }

  function undoAdd(plate) {
    const undoable = history.get(plate.id);
    if (!undoable?.length) return;

    onCard(plate, async () => {
      const last = undoable[undoable.length - 1];

      const result = await call({
        operation: 'undo',
        name: plate.name,
        added: last.added.map(({ stock_item, quantity }) => ({ stock_item, quantity })),
      });

      plates = result.plates;
      undoable.pop();

      notices.set(plate.id, { good: true, text: `Took back ${addedSummary(last.added)}` });
    });
  }

  function partLink(line) {
    return el('a', {
      href: `/web/part/${line.part}/`,
      onClick: (event) => {
        if (ctx.navigate) {
          event.preventDefault();
          ctx.navigate(`/part/${line.part}/`);
        }
      },
    }, line.name);
  }

  function plateCard(plate) {
    const blockers = plate.lines.filter((line) => line.blocked);
    const notice = notices.get(plate.id);
    const canUndo = (history.get(plate.id)?.length ?? 0) > 0;

    const addButton = el('button', {
      class: 'neu-add',
      type: 'button',
      disabled: busy || blockers.length > 0,
      'aria-label': `Add ${plate.name} to stock`,
      onClick: () => addPlate(plate),
    }, addLabel(countFor(plate)));

    const countInput = el('input', {
      class: 'neu-count',
      type: 'number',
      min: 1,
      step: 1,
      title: 'How many plates the button adds',
      'aria-label': `Number of ${plate.name} plates`,
      value: String(countFor(plate)),
      // Updates the button in place: redrawing would take focus from this box.
      onInput: (event) => {
        const count = wholeNumber(event.target.value);
        if (count === null) counts.delete(plate.id);
        else counts.set(plate.id, count);
        addButton.textContent = addLabel(count);
        addButton.disabled = busy || blockers.length > 0 || count === null;
      },
      onKeyDown: (event) => {
        // Not while the box is empty or invalid, which the count would ignore.
        if (event.key === 'Enter' && !addButton.disabled) addPlate(plate);
      },
    });

    return el('div', { class: 'neu-card' }, [
      el('div', { class: 'neu-head' }, [
        el('div', { class: 'neu-name' }, plate.name),
        el('button', {
          class: 'neu-quiet',
          type: 'button',
          disabled: busy,
          onClick: () => showEditor(plate),
        }, 'Edit'),
      ]),
      el('table', null, [
        el('thead', null, el('tr', null, [
          el('th', { class: 'neu-num' }, 'Prints'),
          el('th', null, 'Part'),
          el('th', { class: 'neu-num' }, 'In stock'),
        ])),
        el('tbody', null, plate.lines.map((line) => el('tr', null, [
          el('td', { class: 'neu-num' }, String(line.quantity)),
          el('td', null, [
            partLink(line),
            line.blocked ? el('span', { class: 'neu-warn' }, ` (${line.blocked})`) : null,
          ]),
          el('td', { class: 'neu-num neu-muted' }, `${line.in_stock}${line.units ? ` ${line.units}` : ''}`),
        ]))),
      ]),
      blockers.length > 0
        ? el('div', { class: 'neu-warn' }, 'Edit this plate to remove the marked parts.')
        : null,
      el('div', { class: 'neu-actions' }, [addButton, countInput]),
      notice || canUndo ? el('div', { class: `neu-flash ${notice?.good === false ? 'neu-bad' : 'neu-good'}` }, [
        el('span', null, notice?.text ?? `${history.get(plate.id).length} addition(s) can be undone`),
        canUndo ? el('button', {
          class: 'neu-quiet',
          type: 'button',
          disabled: busy,
          onClick: () => undoAdd(plate),
        }, 'Undo') : null,
      ]) : null,
    ]);
  }

  function showPlates() {
    const newButton = el('button', {
      type: 'button',
      disabled: busy,
      onClick: () => showEditor(null),
    }, 'New plate');

    body.replaceChildren(
      el('div', { class: 'neu-bar' }, [
        el('div', { class: 'neu-muted' }, 'Add a whole plate of printed parts to stock.'),
        newButton,
      ]),
      pageError ? el('div', { class: 'neu-flash neu-bad' }, pageError) : '',
      plates.length > 0
        ? el('div', { class: 'neu-grid' }, plates.map(plateCard))
        : el('p', { class: 'neu-muted' }, 'No plates yet. Make one with New plate.'),
    );
  }

  function showEditor(plate) {
    const lines = (plate?.lines ?? []).map(({ part, name, quantity, blocked }) => ({
      part, name, quantity, blocked,
    }));

    let results = [];
    let searchToken = 0;
    let searchTimer = null;
    const quantityInputs = new Map();

    const lineBody = el('tbody');
    const resultList = el('div', { class: 'neu-results' });
    const flash = el('div');

    const nameInput = el('input', {
      class: 'neu-wide',
      maxlength: 100,
      placeholder: 'e.g. Finger plate',
      value: plate?.name ?? '',
    });

    const searchInput = el('input', {
      class: 'neu-wide',
      placeholder: 'Type a part name, Enter adds the highlighted one',
      onInput: () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => search(), SEARCH_DELAY_MS);
      },
      onKeyDown: async (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        clearTimeout(searchTimer);
        // Enter can beat the delay, so look up what was typed before choosing.
        await search();
        if (results[0]) pick(results[0]);
      },
    });

    function showError(message) {
      flash.replaceChildren(message ? el('div', { class: 'neu-flash neu-bad' }, message) : '');
    }

    async function search() {
      const text = searchInput.value.trim();
      const token = ++searchToken;

      if (!text) {
        results = [];
        drawResults();
        return;
      }

      try {
        const response = await api.get(PART_ENDPOINT, {
          params: {
            search: text, limit: SEARCH_LIMIT, active: true, trackable: false, virtual: false,
          },
        });

        // A slower, older search must not replace a newer one.
        if (token !== searchToken) return;

        results = response.data?.results ?? response.data ?? [];
        drawResults();
      } catch (error) {
        showError(`Could not search parts: ${error.message}`);
      }
    }

    function drawResults() {
      resultList.replaceChildren(...results.map((part, index) => el('button', {
        class: `neu-result${index === 0 ? ' neu-first' : ''}`,
        type: 'button',
        onClick: () => pick(part),
      }, [
        part.full_name || part.name,
        part.description ? el('span', { class: 'neu-muted' }, ` - ${part.description}`) : null,
      ])));
    }

    /** Add a part, then go to its quantity, so typing can continue from the keyboard. */
    function pick(part) {
      const line = addLine(lines, part);
      searchInput.value = '';
      results = [];
      drawResults();
      drawLines();

      const input = quantityInputs.get(line.part);
      input?.focus();
      input?.select();
    }

    function drawLines() {
      quantityInputs.clear();

      lineBody.replaceChildren(...lines.map((line) => {
        const input = el('input', {
          class: 'neu-qty',
          type: 'number',
          min: 1,
          step: 1,
          'aria-label': `Quantity of ${line.name} per plate`,
          value: String(line.quantity),
          onInput: (event) => {
            line.quantity = wholeNumber(event.target.value);
          },
          onKeyDown: (event) => {
            if (event.key === 'Enter') searchInput.focus();
          },
        });

        quantityInputs.set(line.part, input);

        return el('tr', null, [
          el('td', null, input),
          el('td', null, [
            line.name,
            line.blocked ? el('span', { class: 'neu-warn' }, ` (${line.blocked})`) : null,
          ]),
          el('td', { class: 'neu-num' }, el('button', {
            class: 'neu-quiet',
            type: 'button',
            'aria-label': `Remove ${line.name} from the plate`,
            onClick: () => {
              lines.splice(lines.indexOf(line), 1);
              drawLines();
            },
          }, 'Remove')),
        ]);
      }));
    }

    async function send(button, request) {
      if (busy) return;
      busy = true;
      button.disabled = true;
      showError(null);

      try {
        plates = (await call(request)).plates;
        busy = false;
        showPlates();
      } catch (error) {
        busy = false;
        button.disabled = false;
        showError(error.message);
      }
    }

    const saveButton = el('button', {
      class: 'neu-save',
      type: 'button',
      onClick: () => {
        if (lines.some((line) => line.quantity === null)) {
          showError('Each quantity must be a whole number of at least 1.');
          return;
        }

        send(saveButton, {
          operation: 'save',
          id: plate?.id,
          name: nameInput.value,
          lines: lines.map(({ part, quantity }) => ({ part, quantity })),
        });
      },
    }, 'Save plate');

    const deleteButton = plate ? el('button', {
      class: 'neu-danger',
      type: 'button',
      onClick: () => {
        if (globalThis.confirm(`Delete the plate "${plate.name}"? Stock stays as it is.`)) {
          send(deleteButton, { operation: 'delete', id: plate.id });
        }
      },
    }, 'Delete plate') : null;

    drawLines();

    body.replaceChildren(el('div', { class: 'neu-form' }, [
      el('label', null, ['Plate name', nameInput]),
      el('table', null, [
        el('thead', null, el('tr', null, [
          el('th', null, 'Per plate'),
          el('th', null, 'Part'),
          el('th'),
        ])),
        lineBody,
      ]),
      el('label', null, ['Add a part', el('div', null, [searchInput, resultList])]),
      flash,
      el('div', { class: 'neu-actions' }, [
        saveButton,
        el('button', { type: 'button', onClick: () => showPlates() }, 'Cancel'),
        deleteButton,
      ]),
    ]));

    (plate ? searchInput : nameInput).focus();
  }

  body.appendChild(el('p', { class: 'neu-muted' }, 'Loading...'));

  call({ operation: 'list' }).then((result) => {
    plates = result.plates;
    showPlates();
  }).catch((error) => {
    pageError = `Could not load the plates: ${error.message}`;
    showPlates();
  });
}
