"""Print plates: add the stock from a whole 3D printer plate in one click.

A plate is a saved list of parts and how many of each it prints. Adding a plate
tops up each of those parts, in one transaction.

Why it does not use purchase orders
-----------------------------------

A purchase order would mean a supplier and a supplier part for every printed
part, then creating, issuing and receiving an order per plate. The result in
stock is the same as a stock addition, so this goes straight there, and leaves
a tracking note naming the plate on every part.

Where the plates are kept
-------------------------

In the metadata of this plugin's PluginConfig. A model of its own would need
AppMixin, the global ENABLE_PLUGINS_APP setting and migrations, and plates are a
short list which is only ever read and written whole. Parts are stored by pk, so
renaming one does not break the plates it is on.

The rules
---------

- Quantities and plate counts are whole numbers. A plate prints whole parts.
- Stock joins the same item a disassembled component would: see
  disassemble.return_to_stock.
- Trackable parts would need serial numbers, virtual parts hold no stock, and
  inactive parts cannot take new stock, so none can be on a plate. A part which
  became one of those after the plate was saved blocks the plate until edited.
"""

from uuid import uuid4

from django.db import transaction

from .disassemble import can_adjust_stock, line_blocker, number, return_to_stock

METADATA_KEY = 'print_plates'
MAX_NAME_LENGTH = 100


class PlateError(Exception):
    """A request which cannot be carried out, with a message for the user."""


def _whole(value, label: str) -> int:
    """Parse a whole number of at least one supplied by the client."""
    # int(True) and int(2.5) would both succeed and mean something else.
    if isinstance(value, (bool, float)):
        raise PlateError(f'{label} must be a whole number')

    try:
        whole = int(str(value).strip())
    except ValueError:
        raise PlateError(f'{label} must be a whole number') from None

    if whole < 1:
        raise PlateError(f'{label} must be at least 1')

    return whole


def _part_blocker(part) -> str | None:
    """Why this part cannot be on a plate, or None if it can."""
    if not part.active:
        return 'inactive part'
    return line_blocker(part)


def _config(plugin_key: str, lock: bool = False):
    """Fetch the config holding the plates, locked if about to rewrite them."""
    from plugin.models import PluginConfig

    configs = PluginConfig.objects.select_for_update() if lock else PluginConfig.objects
    return configs.get(key=plugin_key)


def _stored(config) -> list:
    return config.get_metadata(METADATA_KEY, []) or []


def _describe(plates: list) -> list:
    """The plates as the page shows them, with each part's current stock."""
    from part.models import Part

    pks = {line['part'] for plate in plates for line in plate['lines']}
    parts = Part.objects.in_bulk(pks)
    described = []

    for plate in plates:
        lines = []

        for line in plate['lines']:
            part = parts.get(line['part'])

            lines.append({
                'part': line['part'],
                'quantity': line['quantity'],
                'name': part.full_name if part else f'Part #{line["part"]}',
                'units': (part.units or '') if part else '',
                'in_stock': number(part.total_stock) if part else '0',
                'blocked': _part_blocker(part) if part else 'part was deleted',
            })

        described.append({**plate, 'lines': lines})

    return sorted(described, key=lambda plate: plate['name'].casefold())


def _validated_plate(data: dict, others: list) -> dict:
    """Check a plate sent by the editor, and reduce it to what gets stored."""
    from part.models import Part

    name = str(data.get('name') or '').strip()

    if not name:
        raise PlateError('Give the plate a name')

    if len(name) > MAX_NAME_LENGTH:
        raise PlateError(f'Plate names can be at most {MAX_NAME_LENGTH} characters')

    if any(plate['name'].casefold() == name.casefold() for plate in others):
        raise PlateError(f'There is already a plate called "{name}"')

    requested = data.get('lines')

    if not isinstance(requested, list) or not requested:
        raise PlateError('Add at least one part to the plate')

    quantities = {}

    for line in requested:
        if not isinstance(line, dict):
            raise PlateError('Malformed plate')

        part = _whole(line.get('part'), 'Part')
        label = f'Quantity of part #{part}'
        # The same part listed twice just means more of it.
        quantities[part] = quantities.get(part, 0) + _whole(line.get('quantity'), label)

    parts = Part.objects.in_bulk(quantities)

    for pk in quantities:
        if pk not in parts:
            raise PlateError(f'Part #{pk} no longer exists')

        if blocker := _part_blocker(parts[pk]):
            raise PlateError(f'{parts[pk].full_name}: {blocker}')

    return {
        'name': name,
        'lines': [{'part': pk, 'quantity': qty} for pk, qty in quantities.items()],
    }


def save_plate(plugin_key: str, data: dict) -> list:
    """Create a plate, or replace the one named by data['id']."""
    plate_id = data.get('id')

    with transaction.atomic():
        config = _config(plugin_key, lock=True)
        plates = _stored(config)

        if plate_id and not any(plate['id'] == plate_id for plate in plates):
            raise PlateError('That plate no longer exists. Reload the page.')

        others = [plate for plate in plates if plate['id'] != plate_id]
        saved = {'id': plate_id or uuid4().hex, **_validated_plate(data, others)}

        config.set_metadata(METADATA_KEY, [*others, saved])

    return _describe([*others, saved])


def delete_plate(plugin_key: str, data: dict) -> list:
    """Forget a plate. Stock already added from it stays."""
    with transaction.atomic():
        config = _config(plugin_key, lock=True)
        remaining = [plate for plate in _stored(config) if plate['id'] != data.get('id')]
        config.set_metadata(METADATA_KEY, remaining)

    return _describe(remaining)


def add_plate(user, plugin_key: str, data: dict) -> dict:
    """Add the stock from a number of plates, all of it or none of it."""
    from part.models import Part

    count = _whole(data.get('count'), 'Number of plates')

    stored = _stored(_config(plugin_key))
    plate = next((plate for plate in stored if plate['id'] == data.get('id')), None)

    if plate is None:
        raise PlateError('That plate no longer exists. Reload the page.')

    parts = Part.objects.in_bulk(line['part'] for line in plate['lines'])

    for line in plate['lines']:
        part = parts.get(line['part'])

        if part is None:
            raise PlateError(f'Part #{line["part"]} no longer exists. Edit this plate.')

        if blocker := _part_blocker(part):
            raise PlateError(f'{part.full_name}: {blocker}. Edit this plate.')

    note = f'Printed on plate "{plate["name"]}" x {count}'

    with transaction.atomic():
        added = [
            return_to_stock(parts[line['part']], line['quantity'] * count, None, user, note)
            for line in plate['lines']
        ]

    return {'count': count, 'added': added, 'plates': _describe(stored)}


def undo_add(user, plugin_key: str, data: dict) -> dict:
    """Take back what add_plate reported adding, all of it or none of it.

    This trusts the client only as far as /api/stock/remove/ would, given the
    same permissions, and it will not take stock which has since been allocated.
    """
    from stock.models import StockItem

    added = data.get('added')

    if not isinstance(added, list) or not added:
        raise PlateError('Nothing to undo')

    note = f'Undo of print plate addition: {str(data.get("name") or "")[:MAX_NAME_LENGTH]}'

    with transaction.atomic():
        for entry in added:
            if not isinstance(entry, dict):
                raise PlateError('Malformed undo')

            quantity = _whole(entry.get('quantity'), 'Quantity')
            pk = _whole(entry.get('stock_item'), 'Stock item')

            try:
                item = StockItem.objects.select_for_update().get(pk=pk)
            except StockItem.DoesNotExist:
                raise PlateError(f'Stock item #{pk} no longer exists') from None

            if not item.in_stock or quantity > item.unallocated_quantity():
                raise PlateError(
                    f'Stock item #{pk} no longer has {quantity} free to take back'
                )

            item.take_stock(quantity, user, notes=note)

    return {'plates': _describe(_stored(_config(plugin_key)))}


def handle(user, data, plugin_key: str) -> dict:
    """Run one request from the page."""
    if not can_adjust_stock(user):
        raise PlateError('You need stock add and change permissions')

    if not isinstance(data, dict):
        raise PlateError('Malformed request')

    operation = data.get('operation')

    if operation == 'list':
        return {'plates': _describe(_stored(_config(plugin_key)))}

    if operation == 'save':
        return {'plates': save_plate(plugin_key, data)}

    if operation == 'delete':
        return {'plates': delete_plate(plugin_key, data)}

    if operation == 'add':
        return add_plate(user, plugin_key, data)

    if operation == 'undo':
        return undo_add(user, plugin_key, data)

    raise PlateError(f'Unknown operation: {operation}')
