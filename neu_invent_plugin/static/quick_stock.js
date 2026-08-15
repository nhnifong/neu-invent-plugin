/**
 * Quick Stock panel for InvenTree part pages.
 *
 * One click removes a single unit from stock, without the usual "Remove Stock"
 * dialog. Intended for the case where you have just physically taken one part
 * off the shelf and want the count to follow.
 *
 * Why it is here and not in the parts list
 * ----------------------------------------
 *
 * The obvious home would be the row action (vertical dots) menu on the parts
 * list. That menu is not extensible: PartTable.tsx hard-codes its rowActions
 * array to RowEditAction and RowDuplicateAction, and none of the seven plugin
 * UI feature types the backend defines apply to table rows. Only a frontend
 * fork could add an entry there. So the action lives on the part detail page.
 *
 * Which stock item gets decremented
 * ---------------------------------
 *
 * A part may hold several stock items. This consumes the oldest first (FIFO by
 * creation date), skipping any whose unallocated quantity is below one so that
 * stock already committed to a build order is not quietly taken out from under
 * it. The chosen item is named in the panel before you click, so the button is
 * never a guess.
 */

const REMOVE_ENDPOINT = '/api/stock/remove/';
const ADD_ENDPOINT = '/api/stock/add/';
const NOTE = 'Quick Stock: single unit removed from part page';
const UNDO_NOTE = 'Quick Stock: undo of single unit removal';

/* ------------------------------------------------------------------ *
 * Selection
 * ------------------------------------------------------------------ */

/** Unallocated quantity of a stock item - what can be taken without stealing. */
function freeQuantity(item) {
  return Number(item.quantity || 0) - Number(item.allocated || 0);
}

/**
 * Choose the stock item to draw a single unit from: oldest first, skipping any
 * that cannot spare a whole unit.
 *
 * Returns {item, blocked} - `blocked` lists items passed over because their
 * stock is spoken for, so the panel can explain itself.
 */
export function chooseStockItem(items) {
  const usable = (items || []).filter((item) => Number(item.quantity || 0) > 0);

  const ordered = usable.slice().sort((a, b) => {
    const left = String(a.creation_date || '');
    const right = String(b.creation_date || '');
    if (left === right) return a.pk - b.pk;
    return left < right ? -1 : 1;
  });

  const blocked = [];

  for (const item of ordered) {
    if (freeQuantity(item) >= 1) return { item, blocked };
    blocked.push(item);
  }

  return { item: null, blocked };
}

/* ------------------------------------------------------------------ *
 * Rendering helpers
 * ------------------------------------------------------------------ */

function fmt(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return '-';
  const rounded = Math.round(number * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'style') node.setAttribute('style', value);
      else if (key === 'class') node.className = value;
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value !== null && value !== undefined && value !== false) {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of [].concat(children || [])) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
  return node;
}

const STYLES = `
.neu-qs { font-size: 0.86rem; line-height: 1.45; }
.neu-qs .neu-row { display: flex; flex-wrap: wrap; gap: 1rem; align-items: center; }
.neu-qs .neu-total { font-size: 2rem; font-weight: 600; line-height: 1; }
.neu-qs .neu-label { font-size: 0.75rem; opacity: 0.7; }
.neu-qs button.neu-take {
  font: inherit; font-size: 1.05rem; font-weight: 600; cursor: pointer;
  padding: 0.45rem 1.1rem; border-radius: 6px; color: inherit;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
  background: color-mix(in srgb, #e03131 12%, transparent);
}
.neu-qs button.neu-take:hover:not(:disabled) {
  background: color-mix(in srgb, #e03131 22%, transparent);
}
.neu-qs button.neu-take:disabled { opacity: 0.45; cursor: not-allowed; }
.neu-qs button.neu-undo {
  font: inherit; cursor: pointer; padding: 0.25rem 0.7rem; border-radius: 5px;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
  background: transparent; color: inherit;
}
.neu-qs .neu-target {
  padding: 0.5rem 0.75rem; border-radius: 6px;
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.neu-qs .neu-muted { opacity: 0.65; }
.neu-qs .neu-err { color: #e03131; }
.neu-qs .neu-ok { color: #2f9e44; }
.neu-qs .neu-flash { padding: 0.4rem 0.75rem; border-radius: 6px; margin-top: 0.75rem; }
.neu-qs .neu-flash.neu-good { background: color-mix(in srgb, #2f9e44 12%, transparent); }
.neu-qs .neu-flash.neu-bad  { background: color-mix(in srgb, #e03131 14%, transparent); }
.neu-qs a.neu-link { color: inherit; text-decoration: none; border-bottom: 1px dotted; }
`;

/* ------------------------------------------------------------------ *
 * Panel
 * ------------------------------------------------------------------ */

export function renderQuickStock(target, ctx) {
  if (!target) {
    console.error('neu-build-tools: no target supplied to renderQuickStock');
    return;
  }

  const partId = ctx?.id ?? ctx?.context?.part_id;
  const api = ctx?.api;

  if (!partId || !api) {
    target.innerHTML = '<p>Quick Stock is unavailable (no part context).</p>';
    return;
  }

  const root = document.createElement('div');
  root.className = 'neu-qs';
  root.appendChild(el('style', null, STYLES));

  const body = el('div');
  const flash = el('div');
  root.appendChild(body);
  root.appendChild(flash);

  target.innerHTML = '';
  target.appendChild(root);

  let items = [];
  let busy = false;
  let lastAction = null;

  function setFlash(message, good) {
    flash.innerHTML = '';
    if (!message) return;
    flash.appendChild(el('div', {
      class: `neu-flash ${good ? 'neu-good' : 'neu-bad'}`,
    }, message));
  }

  /** Pull the current in-stock items for this part. */
  async function load() {
    const response = await api.get('/api/stock/', {
      // location_detail gives us the location name rather than just its pk
      params: { part: partId, in_stock: true, location_detail: true },
    });
    const data = response.data;
    items = Array.isArray(data) ? data : (data.results || []);
  }

  function errorText(error) {
    const data = error?.response?.data;
    if (!data) return error?.message || 'Request failed';
    if (typeof data === 'string') return data;
    if (data.detail) return data.detail;
    if (data.non_field_errors) return [].concat(data.non_field_errors).join(' ');
    // DRF nests item errors under 'items'
    try {
      return JSON.stringify(data);
    } catch (err) {
      return 'Request failed';
    }
  }

  async function take(stockItem) {
    if (busy) return;
    busy = true;
    setFlash(null);
    render();

    try {
      await api.post(REMOVE_ENDPOINT, {
        items: [{ pk: stockItem.pk, quantity: 1 }],
        notes: NOTE,
      });

      lastAction = { pk: stockItem.pk, location: stockItem.location_detail };
      await load();

      setFlash(`Removed 1 from stock item #${stockItem.pk}.`, true);
    } catch (error) {
      setFlash(`Could not remove stock: ${errorText(error)}`, false);
    } finally {
      busy = false;
      ctx.reloadInstance?.();
      render();
    }
  }

  async function undo() {
    if (busy || !lastAction) return;
    busy = true;
    setFlash(null);
    render();

    try {
      await api.post(ADD_ENDPOINT, {
        items: [{ pk: lastAction.pk, quantity: 1 }],
        notes: UNDO_NOTE,
      });

      setFlash(`Put 1 back into stock item #${lastAction.pk}.`, true);
      lastAction = null;
      await load();
    } catch (error) {
      setFlash(`Could not undo: ${errorText(error)}`, false);
    } finally {
      busy = false;
      ctx.reloadInstance?.();
      render();
    }
  }

  function render() {
    body.innerHTML = '';

    const total = items.reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    const free = items.reduce((sum, item) => sum + Math.max(0, freeQuantity(item)), 0);
    const { item: target_item, blocked } = chooseStockItem(items);

    const button = el('button', {
      class: 'neu-take',
      type: 'button',
      disabled: busy || !target_item,
      title: target_item
        ? `Remove one unit from stock item #${target_item.pk}`
        : 'No stock item has a spare unit',
      onClick: () => target_item && take(target_item),
    }, busy ? 'Working...' : '− 1 from stock');

    body.appendChild(el('div', { class: 'neu-row' }, [
      el('div', null, [
        el('div', { class: 'neu-total' }, fmt(total)),
        el('div', { class: 'neu-label' },
          free === total ? 'in stock' : `in stock (${fmt(free)} unallocated)`),
      ]),
      button,
      lastAction ? el('button', {
        class: 'neu-undo', type: 'button', disabled: busy,
        onClick: () => undo(),
      }, 'Undo') : null,
    ]));

    if (target_item) {
      const location = target_item.location_detail?.pathstring
        || target_item.location_detail?.name
        || (target_item.location ? `location ${target_item.location}` : 'no location');

      body.appendChild(el('div', { class: 'neu-target', style: 'margin-top: 0.75rem;' }, [
        el('div', null, [
          'Will take from ',
          el('a', {
            class: 'neu-link',
            href: `/web/stock/item/${target_item.pk}`,
            onClick: (event) => {
              if (ctx.navigate) {
                event.preventDefault();
                ctx.navigate(`/stock/item/${target_item.pk}`);
              }
            },
          }, `stock item #${target_item.pk}`),
          ` - ${fmt(target_item.quantity)} in ${location}`,
        ]),
        items.length > 1 ? el('div', { class: 'neu-muted' },
          `Oldest of ${items.length} stock items (added ${target_item.creation_date}).`) : null,
        blocked.length > 0 ? el('div', { class: 'neu-muted' },
          `Skipped ${blocked.length} older item(s) with no unallocated stock to spare.`) : null,
      ]));
    } else if (items.length === 0) {
      body.appendChild(el('p', { class: 'neu-muted' }, 'No stock on hand for this part.'));
    } else {
      body.appendChild(el('p', { class: 'neu-err' },
        'All stock for this part is allocated to build or sales orders. '
        + 'Free some up, or use the standard Remove Stock action to override.'));
    }
  }

  render();

  load().then(render).catch((error) => {
    setFlash(`Could not load stock: ${errorText(error)}`, false);
  });
}
