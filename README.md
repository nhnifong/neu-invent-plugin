# neu-invent-plugin

Build order tooling for the local InvenTree instance (InvenTree 1.7.4, running
via docker compose in `~/nate-inventree`). See [InvenTree version](#inventree-version)
before changing the pinned version.

## What it does

`NeuBuildToolsPlugin` (slug `neu-build-tools`) does six things:

1. adds a **Build Planner** panel to assembly part pages, with a truthful
   multi-level "can build" figure and a shortfall list
2. adds a **Quick Stock** panel to part pages, with a one-click "remove one
   unit" button
3. makes **Complete Build Order** a one-click operation when build outputs are
   still in production
4. adds a **Disassemble** button to assembly part pages, returning stock of the
   assembly to its BOM components
5. adds a **Print Plates** tab to the top bar, adding the stock from a saved 3D
   printer plate in one click
6. adds a **Timeline** tab to the top bar, listing completed build orders by
   day with the part and quantity made

## 1. Build Planner panel

A **Build Planner** tab appears on any part with a BOM. It shows the whole
multi-level BOM in one tree, with the *same columns at every level*, plus a
"buy or print" list for a chosen build quantity.

### Why the stock "Can Build" column misleads

Core computes that column in `part/filters.py::annotate_bom_item_can_build` as

```
can_build = (available_stock + variants + substitutes - setup_quantity)
            / (line_quantity × (1 + attrition))
```

It is **stock-only**. Two consequences:

- **It never recurses.** A sub-assembly you could build four of reads as `0`
  (in red) if none are finished on the shelf. On a deep BOM this makes almost
  every intermediate assembly look like a blocker.
- **It double-counts shared parts.** Each line is evaluated against full stock
  independently, so a component consumed by two different sub-assemblies is
  counted against the same stock twice. The BOM therefore looks more buildable
  than it is.

The panel's **Can build** column is the *deep* figure: the largest quantity
producible from everything reachable through the BOM, netting every part
against a single shared stock pool so nothing is spent twice. Where it differs
from the stock-only number, core's figure is shown after it in brackets.

It is computed by binary search over a full netted explosion rather than as a
per-line minimum, because a per-line minimum cannot see two branches competing
for the same component.

### Why it is a panel and not the BOM tab

The expanded sub-BOM in the stock BOM tab is a separate frontend component,
`BomSubassemblyTable.tsx`. It hard-codes exactly four columns (part, IPN,
reference, quantity) and passes `enableColumnSwitching: false`. There is no
setting that adds a column, and a plugin cannot change core React components —
only a frontend fork could. So the planner is a panel alongside the BOM tab.

Note that the data was never the problem: the API already returns `can_build`
on those rows, because the annotation is applied to every BOM queryset. The
component simply does not render it.

### Active build orders

`Part.available_stock` has stock allocated to open build orders subtracted, so
a reserved component reads as though it does not exist — and every assembly
above it reads as unbuildable. That is the right answer for "can I start
another build right now", and the wrong one for "do I own the parts for this",
which is what you are asking when planning.

So a part's supply is assembled from up to three sources:

| Source | Field | Counted by default |
| --- | --- | --- |
| Free stock | `available` | always |
| Reserved by an active build order | `allocated_builds` | yes |
| Inbound on a purchase order | `on_order` | yes |

What is **not** counted is `in_production` — the output an active build order
has yet to deliver. Counting it as well would double count, because a build
order's future output is exactly what its reserved inputs turn into. Reserved
stock is the more useful of the two to count, since it is what blocks the plan;
in-production quantities are surfaced as a notice and a card instead, so an
order already covering the target is visible rather than silently netted away.

The **Reserved** column shows which orders hold the stock, struck through when
the toggle is excluding it, so the number is visibly ignored rather than
missing.

### Controls

- **Plan for N units** — recomputes the shortfall list for any target quantity.
- **Count stock on order** — treat quantities already on a purchase order as
  though they were in stock. Off answers "can I build this today", on answers
  "do I need to order anything".
- **Count stock reserved by build orders** — count stock that is physically
  present but allocated to an active build order. Untick to see what can be
  built without disturbing those orders.

### How the data gets there

`bom_graph.build_graph()` walks the BOM once and serialises every reachable
part with its stock position — including build order allocations, gathered in
two bulk queries rather than per-part accessors — into the panel context
(~69 KB / 126 parts for Stringman). All netting happens in the browser, so the quantity control is
instant. This deliberately avoids `UrlsMixin`, which would require the global
`ENABLE_PLUGINS_URL` setting to be turned on.

The panel is plain DOM, not React, so it needs no build step — it is served
straight from `static/bom_planner.js`.

## 2. Quick Stock panel

A **Quick Stock** tab on every part page with a single button that removes one
unit from stock, skipping the usual Remove Stock dialog. For when you have just
taken a part off the shelf and want the count to follow.

### Why it is not in the parts list row menu

The natural home is the row action (vertical dots) menu on the parts list.
That menu cannot be extended: `PartTable.tsx` hard-codes its `rowActions` to
`RowEditAction` and `RowDuplicateAction`, and none of the seven plugin UI
feature types the backend defines (`spotlight_action`, `dashboard`, `panel`,
`template_editor`, `template_preview`, `navigation`, `primary_action`) apply to
table rows. Only a frontend fork could add an entry there.

### Which stock item it takes from

A part may hold several stock items — 10 of them do here. The panel consumes
the **oldest first** (FIFO by `creation_date`), skipping any whose *unallocated*
quantity is below one, so stock already committed to a build order is not taken
out from under it. The chosen item, its quantity and its location are named in
the panel before you click, so the button is never a guess.

The button is disabled, with an explanation, when the part has no stock or when
every stock item is fully allocated.

### Undo

The removal posts to `/api/stock/remove/`; an **Undo** button appears
afterwards and posts the unit back to the same stock item via
`/api/stock/add/`. Both carry a note identifying them, so the part's stock
tracking history shows what happened. Undo only covers the most recent removal
in the current page view — reload and it is gone, though the tracking history
still has it.

## 3. One-click build order completion

Stock InvenTree refuses to close a build order whose outputs are still in
production: the dialog fails with
*"Build order has incomplete outputs"* and there is no checkbox to override it.
With this plugin, the dialog's checkbox reads **"Make all remaining build
outputs complete"** and is ticked by default. With it ticked, completing the
order will:

1. complete every build output still in production, and
2. if the full build quantity still has not been produced, create an output for
   the outstanding quantity and complete that too

So a 20-unit order with no outputs at all yields 20 units of stock in one click,
rather than closing with nothing produced.

Completed outputs are placed in the build order's destination location, falling
back to the part's default location, with status OK.

**Trackable parts are refused**, with an error naming the part and the
outstanding quantity. Producing them would mean inventing serial numbers, so
those outputs must be created and serialised by hand first.

### Settings

Settings → Plugins → NEU Build Tools:

| Setting | Default | Purpose |
| --- | --- | --- |
| `ENABLE_BUILD_PLANNER` | on | Show the Build Planner panel on assembly part pages. |
| `ENABLE_QUICK_STOCK` | on | Show the Quick Stock panel, with its one-click single-unit removal. |
| `AUTO_COMPLETE_OUTPUTS` | on | Master switch for the build-completion patch. Turn it off to restore stock InvenTree behaviour exactly. |
| `PRODUCE_REMAINING_QUANTITY` | on | Step 2 above. Turn it off to complete only the outputs that already exist, and allow orders to close short of their full quantity. |
| `ENABLE_DISASSEMBLE` | on | Show the Disassemble button on assembly part pages, and accept its requests. |
| `ENABLE_PRINT_PLATES` | on | Show the Print Plates tab and panel, and accept their requests. |

### How it works (and the caveat)

The Complete Build Order dialog is rendered by the React frontend, which
hard-codes the list of fields it displays (`accept_overallocated`,
`accept_unallocated`, `accept_incomplete`). A plugin **cannot add a new field**
to that dialog — an unrecognised field name is never rendered.

What a plugin *can* change is the metadata of an existing field, since the form
pulls label / help text / default from the serializer via an OPTIONS request.
So [patches.py](neu_invent_plugin/patches.py) repurposes the existing
`accept_incomplete` field:

- replaces it with a field labelled "Make all remaining build outputs complete",
  defaulting to `True`
- wraps `BuildCompleteSerializer.validate()` so the "incomplete outputs" check
  is skipped when the box is ticked
- wraps `BuildCompleteSerializer.save()` to complete those outputs first, in the
  same transaction

Two consequences worth knowing:

1. **It monkey-patches core.** The patch is guarded — if a future InvenTree
   release renames the field, it logs a warning and no-ops, leaving stock
   behaviour. Re-check this after upgrading InvenTree.
2. **It applies to the API too**, not just the web UI, because `accept_incomplete`
   now defaults to `True`. An API client that POSTs to `/api/build/<pk>/finish/`
   without that field will now complete outstanding outputs. Set
   `AUTO_COMPLETE_OUTPUTS` off if that is not wanted.
3. **Closing an order short now takes a deliberate step.** With the box ticked,
   the outstanding quantity gets produced. Unticking it does not close short
   either — core then rejects the order with "Required build quantity has not
   been completed". To genuinely build fewer units than ordered, either reduce
   the order quantity, or turn `PRODUCE_REMAINING_QUANTITY` off.

The patch is inert unless the plugin is active *and* the setting is on.

## 4. Disassemble

An orange **Disassemble** button in the header of any assembly part page with a
BOM, for users with stock add and change permissions. It is the reverse of a
build: choose a stock item and a number of units, adjust what actually came
back, and the assembly leaves stock while its components return.

### What it does

- **One BOM level at a time.** A sub-assembly comes back as stock of that
  sub-assembly, which can then be disassembled in turn.
- **Whole units, from one stock item,** up to its unallocated quantity, so stock
  committed to an order stays put. Serialized items and items with others
  installed in them are refused.
- **Every returned quantity is editable,** defaulting to BOM quantity x units,
  so whatever did not survive can be reduced or set to zero. It cannot exceed
  that default, which would create stock from nothing. Consumable lines default
  to zero. Attrition and setup quantity are ignored, as they describe what the
  original build lost.
- **Components go back where that part is kept.** Each joins the oldest stock
  item of that part which has a location, or the oldest with none. Items which
  are batched, serialized, expired or not in OK condition are passed over. With
  no such item, a new one is created in the part's default location, or failing
  that the location of the item being disassembled. The dialog shows the
  destination of every line before you commit.
- **Trackable and virtual components are not returned.** The first would need
  serial numbers and the second holds no stock. The dialog flags these lines,
  and trackable ones have to be added by hand.

Each stock change records a tracking note naming the disassembly. There is no
Undo button, and a stock item taken to zero may be deleted, as with any removal.

### How it works

The button is a `primary_action` UI feature, and the operation goes through
`ActionMixin` (`POST /api/action/`) to [disassemble.py](neu_invent_plugin/disassemble.py).
It runs on the server so that it can be one transaction: a failure part-way
leaves stock untouched. Doing it from the browser with `/api/stock/remove/` and
`/api/stock/add/` could not promise that, and `UrlsMixin` would need
`ENABLE_PLUGINS_URL`. The action endpoint itself only requires a login, so
`disassemble.py` checks the stock roles itself.

## 5. Print Plates

A **Print Plates** tab in the top bar, for users with stock add and change
permissions, opens a page with one card per saved plate. Each card lists what
the plate prints and the current stock of those parts, above a **+1 plate**
button. So from anywhere it is two clicks to record a finished plate: the tab,
then the button. The box beside the button adds several at once.

There is no confirmation. Each card has an **Undo** instead, which steps back
through that plate's additions until the page is reloaded.

### Making a plate

**New plate**, then type a name and search for parts. It works from the keyboard
alone: Enter adds the highlighted part and moves to its quantity, and Enter again
returns to the search. **Edit** on a card changes or deletes a plate. Deleting a
plate leaves stock as it is.

### What it does

- **Stock joins the item the part already has,** by the same rule as Disassemble:
  the oldest usable stock item with a location, or the oldest with none, or
  failing that a new one in the part's default location. Each change records a
  tracking note naming the plate.
- **All or nothing.** A plate is added in one transaction, and so is an Undo.
- **Whole numbers only,** for both per-plate quantities and plate counts.
- **Trackable, virtual and inactive parts cannot be on a plate.** If a part
  becomes one of those, or is deleted, after the plate was saved, the card marks
  it and the button is disabled until the plate is edited.
- **Undo will not take stock since allocated to an order.** It refuses, and
  changes nothing.

### How it works

Plugins cannot add frontend routes. But the `navigation` UI feature adds a top
bar tab pointing at any URL, and the Manufacturing page hosts plugin panels
without needing a particular object, so the "page" is a panel at
`/web/manufacturing/index/neu-print-plates` with a tab linking to it. Opening it
from the tab does not change what the Manufacturing tab opens by default.
Viewing it needs the build order view role, as the Manufacturing page does.

Plates are stored in the metadata of this plugin's `PluginConfig`, under
`print_plates`. They are in database backups, but would be lost if the plugin's
config row were deleted. A model of its own would need `AppMixin`, the global
`ENABLE_PLUGINS_APP` setting and migrations. Parts are stored by pk, so renaming
one does not affect its plates.

It does not go through purchase orders, which would need a supplier part for
every printed part, and an order created, issued and received per plate, to reach
the same stock. Requests use the same `/api/action/` route as Disassemble. A
plugin gets one action name, so both send `neu-build-tools` and name their `tool`.

## 6. Timeline

A **Timeline** tab in the top bar, for users with the build order view role,
opens a page charting completed build orders over time, above a list of them by
day.

- **The chart** has time across and quantity up. Each completed order is a bar
  at the moment it completed, as tall as the quantity made. Orders too close
  together to draw side by side at the current scale stack into one column,
  oldest at the bottom, with a gap between orders. Hovering a bar shows the part,
  quantity, order, who completed it and when; clicking opens the order.
- **Colour**: every part in the selected range gets its own, however many there
  are. Parts are ranked by units made, and each one's hue is a golden-angle step
  (137.5°) round the wheel from the last, so each new hue lands in the widest gap
  left by those before it. The largest parts, coming first, are the furthest
  apart. Lightness cycles through three levels alongside, and colours are
  OKLCH so every hue looks equally light. Past a dozen or so parts, neighbours
  get hard to tell apart, especially with colour blindness; the tooltip always
  names the part. Colours follow the date range, not the filter box, so
  filtering never repaints the parts that remain.
- **The list** shows every order in range, newest first, grouped by day: time,
  part, quantity, order, title and user, with a dot in the part's chart colour.
  An order closed short of its target says how many were ordered. Day headings
  count orders and units; units are only summed for parts without a unit of
  measure.
- **Controls**: 7 days, 30 days (the default), 90 days or all, and a filter on
  part name, IPN, order reference or title. Both act on chart and list alike.

### When an order was completed

`Build.completion_date` is a date only, which cannot place an order within its
day. So each order also takes the time of its last `BUILD_OUTPUT_COMPLETED`
stock tracking event (an `AuditLogEntry` on InvenTree 1.7+, a
`StockItemTracking` row before that). Completing an order completes its remaining outputs
(section 3), so that is when the order closed. An order with no such entry (its
outputs since used up or deleted, or none built), or one whose last output was
completed on an earlier day than the order, shows a dash for its time in the list
and is drawn at noon on its completion day. Times and days are shown in the
viewer's timezone; the server runs in UTC.

### How it works

The same as Print Plates: a panel at `/web/manufacturing/index/neu-timeline`
with a top bar tab pointing at it. `timeline.py` sends every completed order in
one reply through `/api/action/` with `tool: 'timeline'` (~70 KB for 303
orders), so ranges and filtering need no round trip. It is fetched when the page
opens, not computed whenever the Manufacturing page lists its panels. The chart
is an inline SVG drawn by `static/timeline.js`, with no charting library.

## How it is installed

The package directory is bind-mounted into the InvenTree plugin directory by
`~/nate-inventree/docker-compose.yml` (on both `inventree-server` and
`inventree-worker`):

```yaml
- /home/nhn/neu-invent-plugin/neu_invent_plugin:/home/inventree/data/plugins/neu_invent_plugin:ro
```

So edits made here land in the container directly.

## Applying changes

```bash
cd ~/nate-inventree
docker compose restart inventree-server inventree-worker
```

Whenever `neu_invent_plugin/static/` changes (e.g. `bom_planner.js`), also
re-collect it after the restart — Caddy serves it from
`inventree-data/static/plugins/<slug>/`:

```bash
docker exec -w /home/inventree/src/backend/InvenTree inventree-server \
    python manage.py collectplugins
```

## InvenTree version

Pinned to **InvenTree 1.7.4** (`INVENTREE_TAG=1.7.4` in `~/nate-inventree/.env`).
The pin is deliberate: the plugin reaches into InvenTree internals, so upgrade
on purpose and re-check these first:

- **`BuildCompleteSerializer`** — `patches.py` replaces its `accept_incomplete`
  field and wraps `validate()` / `save()`. Unchanged between 1.4.1 and 1.7.4.
- **`Build.complete_build_output()` / `create_build_output()`** — called by
  `patches.py` with `status`, `location` and `notes` keyword arguments.
- **Stock tracking** — 1.7 moved stock history into the audit log
  (`audit.models.AuditLogEntry`, `event_type` = `StockHistoryCode`) and dropped
  the `StockItemTracking` table. `timeline.py` and `disassemble.py` detect which
  one is present, so the code still runs on 1.4.1.
- **Python version** — the worker's `sitecustomize.py` mount in
  `docker-compose.yml` hard-codes `python3.14`.

Also worth knowing on 1.7: completing a build order sets its status to
Complete from a background task, so the worker must be running. The plugin
package is imported as `plugins.neu_invent_plugin`, not `neu_invent_plugin`.

Upgrade history: 1.4.1 → 1.7.4 on 2026-11-30.

## Notes

- UI plugin features (panels, dashboard items, primary actions) are gated
  behind the global setting **Settings → Plugin Settings → Enable interface
  integration** (`ENABLE_PLUGINS_INTERFACE`), which is off by default. It is
  currently on, and the Build Planner panel **requires** it — turning it off
  hides the panel. The build-completion patch is unaffected either way.
- `ENABLE_PLUGINS_URL` is off, and nothing here needs it: panels receive their
  data through the panel context or `/api/action/` rather than a plugin URL.
- `pyproject.toml` declares the `inventree_plugins` entry point, so the same
  code can instead be installed with pip (`pip install .`) if the bind-mount
  approach is later dropped.
