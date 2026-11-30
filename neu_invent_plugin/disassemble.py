"""Disassemble stock of an assembly back into its BOM components.

InvenTree can turn components into an assembly (a build order) but has no
reverse operation. By hand it means one Remove Stock and then one Add Stock per
BOM line, with the count wrong if you stop halfway. Here it is one transaction.

Why this runs on the server
---------------------------

Driving /api/stock/remove/ and /api/stock/add/ from the browser could fail
part-way, leaving the assembly gone and only some components returned. It is
reached through ActionMixin (POST /api/action/) because that endpoint is always
available, whereas UrlsMixin would need the global ENABLE_PLUGINS_URL setting.

That endpoint only checks that the user is logged in, so the role check is ours
to make, and it reports any exception as "no matching action", so expected
failures are raised as DisassembleError and returned as a readable message.

The rules
---------

- One BOM level. A sub-assembly comes back as stock of that sub-assembly, and
  can then be disassembled in turn if wanted.
- Whole units only, taken from one stock item, and never more than its
  unallocated quantity, so stock committed to an order is not taken from it.
- A line returns at most its BOM quantity x units. Less is fine, because glue
  and cut line do not always come back, but the most must be capped or this
  would be a way of minting stock. Attrition and setup quantity are ignored:
  they describe what a build lost, which is not there to recover.
- Consumable lines default to returning nothing, which the dialog applies.
- Trackable components would need serial numbers and virtual parts hold no
  stock, so neither can be returned here.
"""

from decimal import Decimal, InvalidOperation

from django.db import transaction


class DisassembleError(Exception):
    """A request which cannot be carried out, with a message for the user."""


def can_adjust_stock(user) -> bool:
    """The same stock role permissions as a stock add and remove require."""
    from users.permissions import check_user_role

    return check_user_role(user, 'stock', 'add') and check_user_role(
        user, 'stock', 'change'
    )


def number(value: Decimal) -> str:
    """Render a quantity as plain text: '24', not '24.00000' or '2.4E+1'."""
    return format(Decimal(value).normalize(), 'f')


def _parse_quantity(value, label: str) -> Decimal:
    """Parse a non-negative quantity supplied by the client."""
    try:
        quantity = Decimal(str(value))
    except InvalidOperation:
        raise DisassembleError(f'{label}: "{value}" is not a number') from None

    if not quantity.is_finite() or quantity < 0:
        raise DisassembleError(f'{label}: "{value}" is not a valid quantity')

    return quantity


def _get_part(data: dict):
    """Fetch the part named by the request, which must have a BOM to undo."""
    from part.models import Part

    try:
        part = Part.objects.get(pk=int(data.get('part')))
    except (Part.DoesNotExist, TypeError, ValueError):
        raise DisassembleError('Part not found') from None

    if not part.assembly:
        raise DisassembleError(f'{part.full_name} is not an assembly')

    return part


def _location_name(location) -> str | None:
    return location.pathstring if location else None


def _source_blocker(item) -> str | None:
    """Why this in-stock item cannot be disassembled, or None if it can."""
    if item.serialized:
        return 'serialized'
    if item.installed_item_count() > 0:
        return 'has installed items'
    if item.unallocated_quantity() < 1:
        return 'allocated to orders'
    return None


def line_blocker(sub_part) -> str | None:
    """Why this component cannot be returned to stock, or None if it can."""
    if sub_part.trackable:
        return 'trackable, needs serial numbers: add it by hand'
    if getattr(sub_part, 'virtual', False):
        return 'virtual part, holds no stock'
    return None


def _top_up_target(sub_part):
    """Choose the existing stock item a returned component should join.

    Components go back to where that part is already kept, rather than leaving
    a new stock item per component per disassembly. Prefers the oldest item
    which has a location, since an item with none does not say where the bin is.

    Anything an addition would misrepresent is passed over: serialized, batched,
    expired, or not in OK condition.
    """
    from stock.models import StockItem
    from stock.status_codes import StockStatus

    candidates = [
        item
        for item in StockItem.objects
        .filter(StockItem.IN_STOCK_FILTER, part=sub_part, status=StockStatus.OK.value)
        .select_related('location')
        .order_by('creation_date', 'pk')
        if not item.serialized and not item.batch and not item.is_expired()
    ]

    located = (item for item in candidates if item.location_id)

    return next(located, candidates[0] if candidates else None)


def preview(part) -> dict:
    """Everything the dialog needs to show what disassembling would do."""
    from stock.models import StockItem

    sources = []

    items = (
        StockItem.objects
        .filter(StockItem.IN_STOCK_FILTER, part=part)
        .select_related('location')
        .order_by('creation_date', 'pk')
    )

    for item in items:
        sources.append({
            'pk': item.pk,
            'quantity': number(item.quantity),
            # Disassembly works in whole units
            'free': int(max(item.unallocated_quantity(), 0)),
            'location': item.location_id,
            'location_name': _location_name(item.location),
            'creation_date': str(item.creation_date or ''),
            'blocked': _source_blocker(item),
        })

    lines = []

    for bom_item in part.get_bom_items().select_related('sub_part'):
        sub_part = bom_item.sub_part
        blocker = line_blocker(sub_part)
        target = None if blocker else _top_up_target(sub_part)
        default_location = None if blocker else sub_part.get_default_location()

        lines.append({
            'bom_item': bom_item.pk,
            'sub_part': sub_part.pk,
            'name': sub_part.full_name,
            'units': sub_part.units or '',
            'per_unit': number(bom_item.quantity),
            'consumable': bool(bom_item.consumable),
            'optional': bool(bom_item.optional),
            'reference': bom_item.reference or '',
            'blocked': blocker,
            'target': {
                'pk': target.pk,
                'quantity': number(target.quantity),
                'location_name': _location_name(target.location),
            }
            if target
            else None,
            # Only used when there is no target to top up
            'default_location_name': _location_name(default_location),
        })

    return {
        'part': {'pk': part.pk, 'name': part.full_name},
        'sources': sources,
        'lines': lines,
    }


def _validated_returns(part, units: Decimal, requested: list) -> list:
    """Pair each BOM line with its requested quantity, enforcing the limits."""
    bom_items = {
        item.pk: item for item in part.get_bom_items().select_related('sub_part')
    }

    returns = []

    for entry in requested:
        try:
            bom_item = bom_items[int(entry.get('bom_item'))]
        except (AttributeError, KeyError, TypeError, ValueError):
            raise DisassembleError(
                'A component is no longer on this BOM. Reopen the dialog.'
            ) from None

        sub_part = bom_item.sub_part
        quantity = _parse_quantity(entry.get('quantity'), sub_part.full_name)

        if quantity == 0:
            continue

        if blocker := line_blocker(sub_part):
            raise DisassembleError(f'{sub_part.full_name}: {blocker}')

        limit = bom_item.quantity * units

        if quantity > limit:
            raise DisassembleError(
                f'{sub_part.full_name}: cannot return {number(quantity)}, '
                f'{number(units)} unit(s) only contain {number(limit)}'
            )

        returns.append((sub_part, quantity))

    if not returns:
        raise DisassembleError('Nothing would be returned to stock')

    return returns


def return_to_stock(sub_part, quantity, source_location, user, note) -> dict:
    """Put a quantity of a component back into stock."""
    from stock.models import StockItem
    from stock.status_codes import StockHistoryCode, StockStatus

    target = _top_up_target(sub_part)
    created = target is None

    if target:
        target.add_stock(quantity, user, notes=note)
    else:
        target = StockItem(
            part=sub_part,
            quantity=quantity,
            location=sub_part.get_default_location() or source_location,
            status=StockStatus.OK.value,
        )
        tracking = {
            'notes': note,
            'deltas': {'quantity': float(quantity)},
            'location': target.location,
        }

        if hasattr(target, 'tracking_event'):
            # InvenTree 1.7+: the save and the event become one audit log entry
            with target.tracking_event(StockHistoryCode.CREATED, user, **tracking):
                target.save(add_note=False)
        else:
            target.save(add_note=False)
            target.add_tracking_entry(StockHistoryCode.CREATED, user, **tracking)

    return {
        'sub_part': sub_part.pk,
        'name': sub_part.full_name,
        'units': sub_part.units or '',
        'quantity': number(quantity),
        'stock_item': target.pk,
        'created': created,
        'location_name': _location_name(target.location),
    }


def perform(user, part, data: dict) -> dict:
    """Carry out a disassembly, all of it or none of it."""
    from stock.models import StockItem

    units = _parse_quantity(data.get('quantity'), 'Units to disassemble')

    if units < 1 or units != units.to_integral_value():
        raise DisassembleError('Disassemble a whole number of units')

    requested = data.get('lines')

    if not isinstance(requested, list):
        raise DisassembleError('No component quantities were supplied')

    returns = _validated_returns(part, units, requested)

    with transaction.atomic():
        # Locked so that two requests cannot both spend the same free stock.
        try:
            source = StockItem.objects.select_for_update().get(
                pk=int(data.get('stock_item')), part=part
            )
        except (StockItem.DoesNotExist, TypeError, ValueError):
            raise DisassembleError(
                f'That stock item is not stock of {part.full_name}'
            ) from None

        source_pk = source.pk
        source_location = source.location

        if not source.in_stock:
            raise DisassembleError(f'Stock item #{source_pk} is not in stock')

        if blocker := _source_blocker(source):
            raise DisassembleError(f'Stock item #{source_pk}: {blocker}')

        free = source.unallocated_quantity()

        if units > free:
            raise DisassembleError(
                f'Stock item #{source_pk} only has {number(free)} unallocated'
            )

        source.take_stock(
            units,
            user,
            notes=f'Disassembled {number(units)} into BOM components',
        )

        note = (
            f'Returned by disassembling {number(units)} x {part.full_name} '
            f'(stock item #{source_pk})'
        )

        returned = [
            return_to_stock(sub_part, quantity, source_location, user, note)
            for sub_part, quantity in returns
        ]

    return {
        'stock_item': source_pk,
        'quantity': number(units),
        'returned': returned,
    }


def handle(user, data) -> dict:
    """Run one request from the dialog."""
    if not can_adjust_stock(user):
        raise DisassembleError('You need stock add and change permissions')

    if not isinstance(data, dict):
        raise DisassembleError('Malformed request')

    part = _get_part(data)
    operation = data.get('operation')

    if operation == 'preview':
        return preview(part)

    if operation == 'perform':
        return perform(user, part, data)

    raise DisassembleError(f'Unknown operation: {operation}')
