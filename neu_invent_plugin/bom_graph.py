"""Build a serialisable multi-level BOM graph for the build planner panel.

The panel needs to answer two questions that core InvenTree does not:

1. How many of this assembly can I *actually* build, counting sub-assemblies I
   could build rather than only ones already sitting in stock?
2. If I want N of them, what do I need to buy?

Rather than answer those here for one particular N, this module ships the whole
graph - every part reachable through the BOM, plus its stock position - to the
browser once. The panel then does the netting arithmetic locally, so the
quantity slider responds instantly and no extra API round-trip (and no
``ENABLE_PLUGINS_URL``) is needed.

The netting itself lives in the front-end because it is cheap; the expensive
part is the database walk, which happens exactly once here.

Active build orders
-------------------

``Part.available_stock`` subtracts stock allocated to open build orders, so a
component reserved by a build order reads as though it does not exist. That is
right for "can I start another build today", but wrong for "is this assembly
achievable with what I own" - the stock is on the shelf, just spoken for.

So each part also carries what is allocated to active build orders, and what
active build orders will produce, letting the panel offer both readings without
double counting. See the supply model note in bom_planner.js.
"""

from decimal import Decimal

# Safety valve: BOMs should not be recursive, but a cycle would hang the walk.
MAX_DEPTH = 24


def _active_build_data() -> tuple[dict, dict]:
    """Collect active build order allocations and outputs, in two queries.

    Returns ``(allocated, producing)`` keyed by part pk:

    - ``allocated[pk]``: {'quantity': n, 'builds': [{reference, pk, quantity}]}
      - stock of that part currently reserved by active build orders
    - ``producing[pk]``: {'quantity': n, 'builds': [...]}
      - quantity of that part active build orders are yet to deliver

    Doing this in bulk matters: the per-part accessors
    (``Part.build_order_allocation_count``) each issue their own query, which
    would mean a query per part in the BOM.
    """
    from django.db.models import Sum

    from build.models import Build, BuildItem
    from build.status_codes import BuildStatusGroups

    allocated: dict[int, dict] = {}
    producing: dict[int, dict] = {}

    allocations = (
        BuildItem.objects.filter(
            build_line__build__status__in=BuildStatusGroups.ACTIVE_CODES
        )
        .values(
            'stock_item__part',
            'build_line__build__pk',
            'build_line__build__reference',
        )
        .annotate(total=Sum('quantity'))
    )

    for row in allocations:
        pk = row['stock_item__part']
        if pk is None:
            continue
        entry = allocated.setdefault(pk, {'quantity': 0.0, 'builds': []})
        quantity = _decimal(row['total'])
        entry['quantity'] += quantity
        entry['builds'].append({
            'pk': row['build_line__build__pk'],
            'reference': row['build_line__build__reference'],
            'quantity': quantity,
        })

    builds = Build.objects.filter(
        status__in=BuildStatusGroups.ACTIVE_CODES
    ).values('pk', 'part', 'reference', 'quantity', 'completed')

    for row in builds:
        pk = row['part']
        # Build.remaining, without instantiating each Build object.
        remaining = max(_decimal(row['quantity']) - _decimal(row['completed']), 0.0)
        if remaining <= 0:
            continue
        entry = producing.setdefault(pk, {'quantity': 0.0, 'builds': []})
        entry['quantity'] += remaining
        entry['builds'].append({
            'pk': row['pk'],
            'reference': row['reference'],
            'quantity': remaining,
        })

    return allocated, producing


def _decimal(value) -> float:
    """Coerce a Decimal/None quantity to a plain float for JSON."""
    if value is None:
        return 0.0
    if isinstance(value, Decimal):
        return float(value)
    return float(value)


def _part_payload(part, allocated: dict, producing: dict) -> dict:
    """Summarise a single part's identity and stock position."""
    suppliers = [
        {
            'supplier': sp.supplier.name if sp.supplier else '',
            'sku': sp.SKU or '',
            'pk': sp.pk,
        }
        for sp in part.supplier_parts.all()[:4]
    ]

    allocation = allocated.get(part.pk) or {'quantity': 0.0, 'builds': []}
    production = producing.get(part.pk) or {'quantity': 0.0, 'builds': []}

    return {
        'pk': part.pk,
        'name': part.name,
        'ipn': part.IPN or '',
        'units': part.units or '',
        'assembly': bool(part.assembly),
        'purchaseable': bool(part.purchaseable),
        'trackable': bool(part.trackable),
        'active': bool(part.active),
        'in_stock': _decimal(part.total_stock),
        # available_stock already has build and sales allocations subtracted
        'available': _decimal(part.available_stock),
        'on_order': _decimal(part.on_order),
        # Physically in stock, but reserved by an active build order
        'allocated_builds': allocation['quantity'],
        'allocated_to': allocation['builds'],
        # Yet to be delivered by active build orders which produce this part
        'in_production': production['quantity'],
        'produced_by': production['builds'],
        'suppliers': suppliers,
        'has_supplier': len(suppliers) > 0,
    }


def build_graph(root) -> dict:
    """Walk the BOM from ``root`` and return the full graph as plain data.

    Returns a dict with:

    - ``root``: pk of the top-level part
    - ``parts``: {pk: part payload}, every part reachable through the BOM
    - ``bom``: {pk: [line, ...]} for every assembly encountered
    - ``cycles``: list of pks where the walk hit ``MAX_DEPTH``

    Each part appears once regardless of how many BOMs reference it, which is
    what lets the front-end net shared stock correctly instead of
    double-counting it down separate branches (the bug that makes the stock
    ``can_build`` column optimistic about shared sub-parts).
    """
    parts: dict[int, dict] = {}
    bom: dict[int, list] = {}
    cycles: list[int] = []

    allocated, producing = _active_build_data()

    def visit(part, depth: int) -> None:
        if part.pk in parts:
            return

        parts[part.pk] = _part_payload(part, allocated, producing)

        if not part.assembly:
            return

        if depth >= MAX_DEPTH:
            cycles.append(part.pk)
            return

        lines = []

        for item in part.get_bom_items().prefetch_related('sub_part'):
            sub = item.sub_part

            lines.append({
                'sub': sub.pk,
                'quantity': _decimal(item.quantity),
                'setup_quantity': _decimal(getattr(item, 'setup_quantity', 0)),
                'attrition': _decimal(getattr(item, 'attrition', 0)),
                'consumable': bool(item.consumable),
                'optional': bool(item.optional),
                'reference': item.reference or '',
                'note': item.note or '',
            })

            visit(sub, depth + 1)

        bom[part.pk] = lines

    visit(root, 0)

    return {'root': root.pk, 'parts': parts, 'bom': bom, 'cycles': cycles}
