/**
 * Build Planner panel for InvenTree part pages.
 *
 * Renders a multi-level BOM tree in which *every* level carries the same
 * columns - including "Can build", which core InvenTree only shows on the top
 * level of the BOM table (see BomSubassemblyTable.tsx, which hard-codes four
 * columns and disables column switching).
 *
 * It also fixes what that column actually measures. Core computes it in
 * part/filters.py as:
 *
 *     available_stock_of_sub_part / line_quantity
 *
 * which is stock-only: it never recurses into the sub-part's own BOM, so an
 * assembly you could build ten of reads as zero if none are on the shelf.
 * Here, "Can build" is the deep figure - how many you could produce given
 * everything reachable through the BOM - and the stock-only number core would
 * show is kept alongside it for comparison.
 *
 * The whole BOM graph arrives once in the panel context (see bom_graph.py);
 * all netting happens here so the quantity control responds instantly.
 *
 * Supply model
 * ------------
 *
 * A part's supply is assembled from up to three sources:
 *
 *   free stock          part.available  - core's available_stock, which already
 *                                         has build and sales allocations taken off
 * + reserved stock      part.allocated_builds - physically on the shelf, but
 *                                         committed to an active build order
 * + on order            part.on_order   - inbound on a purchase order
 *
 * Stock reserved by a build order is counted by default. Without it a component
 * held by an open build order reads as though it does not exist, and the
 * assembly it belongs to reads as unbuildable - even though every piece is
 * sitting on the shelf and the only obstacle is finishing (or unwinding) that
 * order.
 *
 * What is deliberately *not* counted is `in_production`: the output an active
 * build order has yet to deliver. Counting both would double count, because a
 * build order's future output is exactly what its reserved inputs turn into.
 * Reserved stock is the more useful of the two to count, since it is what
 * blocks the plan; in-production quantities are surfaced as a notice instead,
 * so an order already covering the target is visible rather than silently
 * netted away.
 */

const EPS = 1e-6;
const MAX_SEARCH = 4096;

/* ------------------------------------------------------------------ *
 * Netting
 * ------------------------------------------------------------------ */

/**
 * Gross quantity of a sub-part needed to produce `count` of its parent,
 * applying the same setup/attrition maths core uses in annotate_bom_item_can_build.
 */
function lineQuantity(line, count) {
  return count * line.quantity * (1 + (line.attrition || 0) / 100) + (line.setup_quantity || 0);
}

/**
 * Total supply of a part under the current options. See the supply model note
 * at the top of this file for why `in_production` is excluded.
 */
export function supplyOf(part, opts) {
  const options = opts || {};
  return part.available
    + (options.countReserved === false ? 0 : (part.allocated_builds || 0))
    + (options.includeOnOrder ? (part.on_order || 0) : 0);
}

/**
 * Explode `qty` of `rootPk` against a shared stock pool.
 *
 * The pool is the important part: each part is drawn down once, globally, so a
 * component used by two different sub-assemblies cannot be counted against the
 * same stock twice. Doing this per-branch is what makes a naive reading of the
 * BOM optimistic.
 */
export function explode(graph, rootPk, qty, opts) {
  const options = opts || {};
  const ignoreRootStock = !!options.ignoreRootStock;

  const pool = {};
  const buy = {};
  const build = {};
  const required = {};

  function available(pk) {
    if (!(pk in pool)) {
      const part = graph.parts[pk];
      if (!part) {
        pool[pk] = 0;
      } else if (ignoreRootStock && pk === rootPk) {
        pool[pk] = 0;
      } else {
        pool[pk] = supplyOf(part, options);
      }
    }
    return pool[pk];
  }

  function walk(pk, need, depth) {
    if (depth > 32) return;

    required[pk] = (required[pk] || 0) + need;

    const have = available(pk);
    const used = Math.min(have, need);
    pool[pk] = have - used;

    const short = need - used;
    if (short <= EPS) return;

    const lines = graph.bom[pk];

    if (lines && lines.length > 0) {
      build[pk] = (build[pk] || 0) + short;
      for (const line of lines) {
        walk(line.sub, lineQuantity(line, short), depth + 1);
      }
    } else {
      buy[pk] = (buy[pk] || 0) + short;
    }
  }

  walk(rootPk, qty, 0);

  return { buy, build, required, pool };
}

/** True if `qty` of `pk` can be produced with nothing further purchased. */
function isSatisfiable(graph, pk, qty, opts) {
  const result = explode(graph, pk, qty, opts);
  return Object.keys(result.buy).length === 0;
}

/**
 * Largest number of `pk` producible from everything reachable through the BOM,
 * excluding any finished units of `pk` already in stock.
 *
 * This is the honest "can build" figure. Binary search over the netted
 * explosion is used rather than a per-line minimum, because a per-line minimum
 * cannot see that two branches compete for the same shared component.
 */
export function maxBuildable(graph, pk, opts, cache) {
  const key = pk
    + (opts && opts.includeOnOrder ? ':o' : '')
    + (opts && opts.countReserved === false ? '' : ':r');
  if (cache && key in cache) return cache[key];

  const options = Object.assign({}, opts, { ignoreRootStock: true });

  let result;

  if (!graph.bom[pk] || graph.bom[pk].length === 0) {
    // Not an assembly - it cannot be "built" at all.
    result = 0;
  } else if (!isSatisfiable(graph, pk, 1, options)) {
    result = 0;
  } else {
    // Expand upwards to bracket the answer, then bisect.
    let low = 1;
    let high = 2;
    while (high <= MAX_SEARCH && isSatisfiable(graph, pk, high, options)) {
      low = high;
      high *= 2;
    }
    if (high > MAX_SEARCH) {
      result = MAX_SEARCH;
    } else {
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (isSatisfiable(graph, pk, mid, options)) low = mid;
        else high = mid;
      }
      result = low;
    }
  }

  if (cache) cache[key] = result;
  return result;
}

/** The stock-only figure core would show for this BOM line, for comparison. */
function coreCanBuild(graph, line) {
  const part = graph.parts[line.sub];
  if (!part || !line.quantity) return 0;
  const divisor = line.quantity * (1 + (line.attrition || 0) / 100);
  if (divisor <= 0) return 0;
  return Math.max(0, (part.available - (line.setup_quantity || 0)) / divisor);
}

/* ------------------------------------------------------------------ *
 * Rendering helpers
 * ------------------------------------------------------------------ */

function fmt(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return '-';
  const rounded = Math.round(value * 1000) / 1000;
  if (Number.isInteger(rounded)) return String(rounded);
  return rounded.toFixed(2).replace(/\.?0+$/, '');
}

function el(tag, attrs, children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'style') node.setAttribute('style', value);
      else if (key === 'class') node.className = value;
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (value !== null && value !== undefined) {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of [].concat(children || [])) {
    if (child === null || child === undefined) continue;
    node.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
  }
  return node;
}

const STYLES = `
.neu-bp { font-size: 0.86rem; line-height: 1.45; }
.neu-bp h4 { margin: 0 0 0.35rem 0; font-size: 0.95rem; }
.neu-bp .neu-muted { opacity: 0.65; }
.neu-bp .neu-controls {
  display: flex; flex-wrap: wrap; gap: 0.75rem; align-items: center;
  padding: 0.6rem 0.75rem; margin-bottom: 0.85rem; border-radius: 6px;
  background: color-mix(in srgb, currentColor 6%, transparent);
}
.neu-bp .neu-controls label { display: flex; align-items: center; gap: 0.4rem; }
.neu-bp input[type=number] {
  width: 5rem; padding: 0.2rem 0.4rem; font: inherit; border-radius: 4px;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent);
  background: transparent; color: inherit;
}
.neu-bp .neu-cards { display: flex; flex-wrap: wrap; gap: 0.75rem; margin-bottom: 1rem; }
.neu-bp .neu-card {
  flex: 1 1 10rem; padding: 0.6rem 0.75rem; border-radius: 6px;
  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
}
.neu-bp .neu-card .neu-big { font-size: 1.6rem; font-weight: 600; line-height: 1.1; }
.neu-bp .neu-card .neu-label { font-size: 0.75rem; opacity: 0.7; }
.neu-bp table { width: 100%; border-collapse: collapse; }
.neu-bp th, .neu-bp td {
  padding: 0.25rem 0.5rem; text-align: right; white-space: nowrap;
  border-bottom: 1px solid color-mix(in srgb, currentColor 12%, transparent);
}
.neu-bp th { font-weight: 600; font-size: 0.75rem; opacity: 0.75; }
.neu-bp th.neu-l, .neu-bp td.neu-l { text-align: left; }
.neu-bp td.neu-part { white-space: normal; min-width: 16rem; }
.neu-bp .neu-scroll { overflow-x: auto; }
.neu-bp .neu-twisty {
  display: inline-block; width: 1.1rem; cursor: pointer; user-select: none;
  text-align: center; opacity: 0.7;
}
.neu-bp .neu-twisty.neu-leaf { cursor: default; opacity: 0.18; }
.neu-bp a.neu-link { color: inherit; text-decoration: none; border-bottom: 1px dotted; }
.neu-bp a.neu-link:hover { opacity: 0.75; }
.neu-bp .neu-short { color: #e03131; font-weight: 600; }
.neu-bp .neu-ok { color: #2f9e44; }
.neu-bp .neu-warn { color: #e8590c; }
.neu-bp .neu-pill {
  display: inline-block; padding: 0 0.35rem; border-radius: 3px; font-size: 0.7rem;
  border: 1px solid color-mix(in srgb, currentColor 30%, transparent); opacity: 0.8;
}
.neu-bp section { margin-bottom: 1.25rem; }
.neu-bp .neu-notice {
  padding: 0.5rem 0.75rem; margin-bottom: 0.85rem; border-radius: 6px;
  border-left: 3px solid #e8590c;
  background: color-mix(in srgb, #e8590c 8%, transparent);
}
`;

/* ------------------------------------------------------------------ *
 * Panel
 * ------------------------------------------------------------------ */

export function renderBuildPlanner(target, ctx) {
  if (!target) {
    console.error('neu-build-tools: no target supplied to renderBuildPlanner');
    return;
  }

  const graph = ctx?.context?.graph;

  if (!graph || !graph.parts || !graph.parts[graph.root]) {
    target.innerHTML = '<p>No BOM data available for this part.</p>';
    return;
  }

  const state = {
    quantity: 1,
    includeOnOrder: true,
    countReserved: true,
    expanded: new Set([graph.root]),
  };

  const root = document.createElement('div');
  root.className = 'neu-bp';
  root.appendChild(el('style', null, STYLES));

  const controls = el('div', { class: 'neu-controls' });
  const notice = el('div');
  const cards = el('div', { class: 'neu-cards' });
  const shortfallBox = el('section');
  const treeBox = el('section');

  root.appendChild(controls);
  root.appendChild(notice);
  root.appendChild(cards);
  root.appendChild(shortfallBox);
  root.appendChild(treeBox);

  target.innerHTML = '';
  target.appendChild(root);

  function partLink(part) {
    const anchor = el('a', {
      class: 'neu-link',
      href: `/web/part/${part.pk}`,
      onClick: (event) => {
        if (ctx.navigate) {
          event.preventDefault();
          ctx.navigate(`/part/${part.pk}`);
        }
      },
    }, part.name);
    return anchor;
  }

  /* ---------------- controls ---------------- */

  function buildControls() {
    controls.innerHTML = '';

    const input = el('input', { type: 'number', min: '1', step: '1', value: String(state.quantity) });
    input.addEventListener('change', () => {
      const parsed = Number.parseInt(input.value, 10);
      state.quantity = Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
      input.value = String(state.quantity);
      refresh();
    });

    controls.appendChild(el('label', null, ['Plan for', input, 'unit(s)']));

    for (const n of [1, 2, 5, 10, 25]) {
      controls.appendChild(el('button', {
        type: 'button',
        style: 'font: inherit; cursor: pointer; padding: 0.15rem 0.5rem; border-radius: 4px;'
          + ' border: 1px solid color-mix(in srgb, currentColor 25%, transparent);'
          + ' background: transparent; color: inherit;',
        onClick: () => { state.quantity = n; refresh(); },
      }, String(n)));
    }

    const onOrder = el('input', { type: 'checkbox' });
    onOrder.checked = state.includeOnOrder;
    onOrder.addEventListener('change', () => {
      state.includeOnOrder = onOrder.checked;
      refresh();
    });

    controls.appendChild(el('label', {
      title: 'Treat quantities already on a purchase order as though they were in stock',
    }, [onOrder, 'Count stock on order']));

    const reserved = el('input', { type: 'checkbox' });
    reserved.checked = state.countReserved;
    reserved.addEventListener('change', () => {
      state.countReserved = reserved.checked;
      refresh();
    });

    controls.appendChild(el('label', {
      title: 'Count stock that is physically in stock but allocated to an active build '
        + 'order. Untick to see what can be built without disturbing those orders.',
    }, [reserved, 'Count stock reserved by build orders']));
  }

  /* ---------------- active build order notice ---------------- */

  function buildNotice() {
    notice.innerHTML = '';

    const rootPart = graph.parts[graph.root];
    const producing = rootPart.produced_by || [];

    // Every part in the BOM whose stock is tied up by an active build order.
    const reserved = Object.values(graph.parts)
      .filter((part) => (part.allocated_builds || 0) > EPS);

    if (producing.length === 0 && reserved.length === 0) return;

    const bits = [];

    if (producing.length > 0) {
      const total = producing.reduce((sum, b) => sum + b.quantity, 0);
      bits.push(el('div', null, [
        el('strong', null, `${fmt(total)} already in production`),
        ' on ',
        ...producing.map((b, i) => el('span', null, [
          i > 0 ? ', ' : '',
          el('a', {
            class: 'neu-link',
            href: `/web/manufacturing/build-order/${b.pk}`,
            onClick: (event) => {
              if (ctx.navigate) {
                event.preventDefault();
                ctx.navigate(`/manufacturing/build-order/${b.pk}`);
              }
            },
          }, b.reference),
        ])),
        '. The figures below are for units built ',
        el('em', null, 'in addition'),
        ' to that.',
      ]));
    }

    if (reserved.length > 0) {
      const names = reserved.slice(0, 4).map((p) => p.name).join(', ');
      const more = reserved.length > 4 ? ` and ${reserved.length - 4} more` : '';
      bits.push(el('div', { style: 'margin-top: 0.25rem;' }, [
        `${reserved.length} part(s) reserved by active build orders (${names}${more}). `,
        state.countReserved
          ? 'These are counted as available - untick above to exclude them.'
          : 'These are excluded - tick "Count stock reserved by build orders" to include them.',
      ]));
    }

    notice.appendChild(el('div', { class: 'neu-notice' }, bits));
  }

  /* ---------------- summary ---------------- */

  function buildCards(cache, opts, result) {
    cards.innerHTML = '';

    const rootPart = graph.parts[graph.root];
    const deep = maxBuildable(graph, graph.root, opts, cache);
    const stockOnly = Math.floor(rootPart.available);
    const shortCount = Object.keys(result.buy).length;

    function card(value, label, cls, title) {
      return el('div', { class: 'neu-card', title: title || '' }, [
        el('div', { class: `neu-big ${cls || ''}` }, value),
        el('div', { class: 'neu-label' }, label),
      ]);
    }

    cards.appendChild(card(
      fmt(deep),
      'Can build (whole BOM)',
      deep > 0 ? 'neu-ok' : 'neu-short',
      'How many could be produced by building every sub-assembly needed, '
      + 'netting shared components against a single stock pool.',
    ));

    cards.appendChild(card(
      fmt(stockOnly),
      'In stock, finished',
      null,
      'Finished units of this part already on the shelf.',
    ));

    const inProduction = rootPart.in_production || 0;

    if (inProduction > EPS) {
      cards.appendChild(card(
        fmt(inProduction),
        'In production',
        'neu-warn',
        'Outstanding quantity on active build orders for this part. Not counted '
        + 'towards the figures above, which are for additional units.',
      ));
    }

    cards.appendChild(card(
      fmt(Object.keys(result.build).length),
      'Sub-assemblies to build',
      null,
      `Distinct assemblies that must be built to reach ${state.quantity} unit(s).`,
    ));

    cards.appendChild(card(
      fmt(shortCount),
      'Parts to buy or print',
      shortCount > 0 ? 'neu-warn' : 'neu-ok',
      `Distinct parts short of the ${state.quantity}-unit target.`,
    ));
  }

  /**
   * Cell showing how much of a part is tied up by active build orders, naming
   * them. Struck through when the toggle is excluding that stock, so it is
   * clear the number is being ignored rather than counted.
   */
  function reservedCell(part) {
    const quantity = part.allocated_builds || 0;

    if (quantity <= EPS) return el('td', { class: 'neu-muted' }, '-');

    const refs = (part.allocated_to || []).map((b) => b.reference).join(', ');

    return el('td', {
      class: state.countReserved ? 'neu-warn' : 'neu-muted',
      style: state.countReserved ? '' : 'text-decoration: line-through;',
      title: refs ? `Allocated to ${refs}` : '',
    }, fmt(quantity));
  }

  /* ---------------- shortfall list ---------------- */

  function buildShortfall(result) {
    shortfallBox.innerHTML = '';

    const entries = Object.entries(result.buy)
      .map(([pk, qty]) => ({ part: graph.parts[pk], qty }))
      .filter((entry) => entry.part)
      .sort((a, b) => b.qty - a.qty);

    shortfallBox.appendChild(el('h4', null,
      `To reach ${state.quantity} unit(s): buy or print`));

    if (entries.length === 0) {
      shortfallBox.appendChild(el('p', { class: 'neu-muted' },
        'Nothing outstanding - everything needed is in stock'
        + (state.includeOnOrder ? ' or already on order.' : '.')));
      return;
    }

    const rows = entries.map((entry) => el('tr', null, [
      el('td', { class: 'neu-l neu-part' }, [
        partLink(entry.part),
        entry.part.has_supplier ? null : el('span', {
          class: 'neu-pill',
          style: 'margin-left: 0.4rem;',
          title: 'This part has no supplier part recorded, so it cannot be added to a purchase order.',
        }, 'no supplier'),
      ]),
      el('td', { class: 'neu-l neu-muted' }, entry.part.ipn),
      el('td', { class: 'neu-short' }, fmt(entry.qty)),
      el('td', null, fmt(entry.part.in_stock)),
      reservedCell(entry.part),
      el('td', null, fmt(entry.part.on_order)),
      el('td', { class: 'neu-l neu-muted' },
        entry.part.suppliers.map((s) => s.supplier).join(', ') || '-'),
    ]));

    const table = el('table', null, [
      el('thead', null, el('tr', null, [
        el('th', { class: 'neu-l' }, 'Part'),
        el('th', { class: 'neu-l' }, 'IPN'),
        el('th', null, 'Shortfall'),
        el('th', null, 'In stock'),
        el('th', { title: 'In stock but allocated to an active build order' }, 'Reserved'),
        el('th', null, 'On order'),
        el('th', { class: 'neu-l' }, 'Supplier'),
      ])),
      el('tbody', null, rows),
    ]);

    shortfallBox.appendChild(el('div', { class: 'neu-scroll' }, table));
  }

  /* ---------------- the tree ---------------- */

  function buildTree(cache, opts, result) {
    treeBox.innerHTML = '';
    treeBox.appendChild(el('h4', null, 'Multi-level BOM'));
    treeBox.appendChild(el('p', { class: 'neu-muted', style: 'margin: 0 0 0.5rem 0;' },
      '"Can build" counts sub-assemblies you could build, not just finished ones in '
      + 'stock. The stock-only figure core shows is in brackets where the two differ.'));

    const body = el('tbody');

    function addRow(pk, line, count, depth, path) {
      const part = graph.parts[pk];
      if (!part) return;

      const key = path + '/' + pk;
      const lines = graph.bom[pk] || [];
      const isAssembly = lines.length > 0;
      const expanded = state.expanded.has(key) || (depth === 0);

      const deep = isAssembly ? maxBuildable(graph, pk, opts, cache) : null;
      const stockOnly = line ? coreCanBuild(graph, line) : part.available;
      const supply = supplyOf(part, opts);
      const shortfall = Math.max(0, count - supply);

      const twisty = el('span', {
        class: `neu-twisty${isAssembly ? '' : ' neu-leaf'}`,
      }, isAssembly ? (expanded ? '▾' : '▸') : '·');

      if (isAssembly && depth > 0) {
        twisty.addEventListener('click', () => {
          if (state.expanded.has(key)) state.expanded.delete(key);
          else state.expanded.add(key);
          refresh();
        });
      }

      // "Can build" for this line: the deep figure for assemblies, the
      // stock-only quotient for bought parts (where they agree anyway).
      let canBuildCell;
      if (isAssembly) {
        const differs = Math.floor(stockOnly) !== deep;
        canBuildCell = el('td', { class: deep > 0 ? '' : 'neu-short' }, [
          el('span', null, fmt(deep)),
          differs ? el('span', { class: 'neu-muted', style: 'margin-left: 0.3rem;' },
            `(${fmt(Math.floor(stockOnly))})`) : null,
        ]);
      } else {
        canBuildCell = el('td', { class: 'neu-muted' }, fmt(Math.floor(stockOnly)));
      }

      body.appendChild(el('tr', null, [
        el('td', { class: 'neu-l neu-part' }, [
          el('span', { style: `display:inline-block; width:${depth * 1.1}rem;` }),
          twisty,
          ' ',
          partLink(part),
          part.trackable ? el('span', { class: 'neu-pill', style: 'margin-left:0.4rem;' }, 'tracked') : null,
        ]),
        el('td', { class: 'neu-l neu-muted' }, part.ipn),
        el('td', { class: 'neu-l neu-muted' }, line ? line.reference : ''),
        el('td', null, line ? fmt(line.quantity) : '-'),
        el('td', null, fmt(count)),
        el('td', null, fmt(part.available)),
        reservedCell(part),
        el('td', { class: part.on_order > 0 ? 'neu-ok' : 'neu-muted' }, fmt(part.on_order)),
        canBuildCell,
        el('td', { class: shortfall > EPS ? 'neu-short' : 'neu-muted' },
          shortfall > EPS ? fmt(shortfall) : '-'),
      ]));

      if (isAssembly && expanded) {
        // Children are shown at the quantity implied by the shortfall, which is
        // what actually has to be built, not the gross requirement.
        const toBuild = Math.max(0, count - supply);
        for (const child of lines) {
          addRow(child.sub, child, lineQuantity(child, toBuild), depth + 1, key);
        }
      }
    }

    addRow(graph.root, null, state.quantity, 0, '');

    const table = el('table', null, [
      el('thead', null, el('tr', null, [
        el('th', { class: 'neu-l' }, 'Part'),
        el('th', { class: 'neu-l' }, 'IPN'),
        el('th', { class: 'neu-l' }, 'Reference'),
        el('th', null, 'Per'),
        el('th', null, 'Required'),
        el('th', null, 'Available'),
        el('th', { title: 'In stock but allocated to an active build order' }, 'Reserved'),
        el('th', null, 'On order'),
        el('th', null, 'Can build'),
        el('th', null, 'Short'),
      ])),
      body,
    ]);

    treeBox.appendChild(el('div', { class: 'neu-scroll' }, table));
  }

  /* ---------------- refresh ---------------- */

  function refresh() {
    const opts = {
      includeOnOrder: state.includeOnOrder,
      countReserved: state.countReserved,
    };
    const cache = {};
    const result = explode(graph, graph.root, state.quantity,
      Object.assign({ ignoreRootStock: true }, opts));

    buildControls();
    buildNotice();
    buildCards(cache, opts, result);
    buildShortfall(result);
    buildTree(cache, opts, result);
  }

  refresh();
}

/** Only show the panel for assemblies that actually have a BOM. */
export function isPanelHidden(ctx) {
  return !ctx?.context?.graph?.bom || Object.keys(ctx.context.graph.bom).length === 0;
}
