# neu-invent-plugin

Build order tooling for the local InvenTree instance (InvenTree 1.4.1, running
via docker compose in `~/nate-inventree`).

## What it does

`NeuBuildToolsPlugin` (slug `neu-build-tools`) makes **Complete Build Order** a
one-click operation when build outputs are still in production.

Stock InvenTree refuses to close such an order: the dialog fails with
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
| `AUTO_COMPLETE_OUTPUTS` | on | Master switch. Turn it off to restore stock InvenTree behaviour exactly. |
| `PRODUCE_REMAINING_QUANTITY` | on | Step 2 above. Turn it off to complete only the outputs that already exist, and allow orders to close short of their full quantity. |

## How it works (and the caveat)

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

If a future feature adds files under a `static/` directory, also re-collect
them (Caddy serves them from `inventree-data/static/plugins/<slug>/`):

```bash
docker exec -w /home/inventree/src/backend/InvenTree inventree-server \
    python manage.py collectplugins
```

## Notes

- UI plugin features (panels, dashboard items, primary actions) are gated
  behind the global setting **Settings → Plugin Settings → Enable interface
  integration** (`ENABLE_PLUGINS_INTERFACE`), which is off by default. It is
  currently on, though this plugin no longer needs it.
- `pyproject.toml` declares the `inventree_plugins` entry point, so the same
  code can instead be installed with pip (`pip install .`) if the bind-mount
  approach is later dropped.
