"""Manufacturing timeline: completed build orders, newest first.

Each event is one completed build order: the part it made, how many, when and
by whom.

When an order was completed
---------------------------

Build.completion_date is a date only, which cannot order a day's events. So
each order also gets the time of its last BUILD_OUTPUT_COMPLETED tracking
entry. Completing an order completes its remaining outputs (see patches.py), so
that is the moment the order closed. If the entry is missing, or falls on a
different day from completion_date (outputs completed earlier, order closed
later), the event shows the date alone rather than a misleading time.

Events are sorted by that same moment, falling back to the start of
completion_date, so the page can group them by day in the viewer's own timezone
without the order and the grouping disagreeing.
"""

from django.db.models import CharField, DateTimeField, F, Max, OuterRef, Subquery
from django.db.models.functions import Cast, Greatest
from django.utils import timezone

from .disassemble import number

# Every completed order is sent at once, so the chart and list can filter by
# date and text without a round trip. A row is ~100 bytes; this caps the reply.
MAX_EVENTS = 20000


class TimelineError(Exception):
    """A request which cannot be carried out, with a message for the user."""


def can_view(user) -> bool:
    """The role the Manufacturing page itself needs."""
    from users.permissions import check_user_role

    return check_user_role(user, 'build', 'view')


def _event(build) -> dict:
    finished = build.finished_at
    time = None

    if finished is not None:
        local = timezone.localtime(finished)
        if build.completion_date is None or local.date() == build.completion_date:
            time = local.isoformat()

    date = build.completion_date or (timezone.localtime(finished).date() if finished else None)

    return {
        'build': build.pk,
        'reference': build.reference,
        'title': build.title or '',
        'part': build.part_id,
        'part_name': build.part.full_name,
        'ipn': build.part.IPN or '',
        'units': build.part.units or '',
        'completed': number(build.completed),
        'target': number(build.quantity),
        'date': date.isoformat() if date else None,
        'time': time,
        'user': build.completed_by.username if build.completed_by else None,
    }


def _last_output_completed():
    """Subquery: time of the last BUILD_OUTPUT_COMPLETED event for each build.

    InvenTree 1.7 moved stock tracking into the audit log (AuditLogEntry) and
    dropped the StockItemTracking table, so both layouts are supported.
    """
    from stock.status_codes import StockHistoryCode

    code = StockHistoryCode.BUILD_OUTPUT_COMPLETED.value

    try:
        from stock.models import StockItemTracking
    except ImportError:
        StockItemTracking = None

    if StockItemTracking is not None:
        return (
            StockItemTracking.objects.filter(
                item__build=OuterRef('pk'), tracking_type=code
            )
            .values('item__build')
            .annotate(last=Max('date'))
            .values('last')
        )

    from audit.models import AuditLogEntry
    from django.contrib.contenttypes.models import ContentType
    from stock.models import StockItem

    # Entries are keyed by object_pk (a string, and indexed), so match the
    # build's outputs on their pk cast to text.
    outputs = StockItem.objects.filter(build=OuterRef(OuterRef('pk'))).values(
        pk_text=Cast('pk', CharField())
    )

    return (
        AuditLogEntry.objects.filter(
            content_type=ContentType.objects.get_for_model(StockItem),
            event_type=code,
            object_pk__in=Subquery(outputs),
        )
        .order_by('-timestamp')
        .values('timestamp')[:1]
    )


def events() -> dict:
    """Every completed build order, newest first."""
    from build.models import Build
    from build.status_codes import BuildStatus

    last_output = _last_output_completed()

    builds = (
        Build.objects.filter(status=BuildStatus.COMPLETE.value)
        .select_related('part', 'completed_by')
        .annotate(finished_at=Subquery(last_output))
        # An output completed on an earlier day than the order sorts at the
        # start of the completion day instead. PostgreSQL's GREATEST skips NULLs.
        .annotate(
            sort_at=Greatest(
                F('finished_at'), Cast('completion_date', output_field=DateTimeField())
            )
        )
        .order_by(F('sort_at').desc(nulls_last=True), '-pk')
    )

    # One extra row says whether the reply was cut short.
    rows = list(builds[: MAX_EVENTS + 1])

    return {
        'events': [_event(build) for build in rows[:MAX_EVENTS]],
        'truncated': len(rows) > MAX_EVENTS,
    }


def handle(user, data) -> dict:
    """Entry point from the plugin's action handler."""
    if not can_view(user):
        raise TimelineError('You need the build order view permission')

    return events()
