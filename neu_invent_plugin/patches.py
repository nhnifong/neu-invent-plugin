"""Patches applied to InvenTree core, to support one-click build completion.

Background
----------

The "Complete Build Order" dialog is rendered by the React frontend, which
enumerates the fields it wants to show (`accept_overallocated`,
`accept_unallocated`, `accept_incomplete`). A plugin cannot add a *new* field
to that dialog - an unknown field name is simply never rendered.

What a plugin *can* influence is the metadata of an existing field: the label,
help text and default value all come from the DRF serializer, via the OPTIONS
request the form makes before it opens.

So this module repurposes the existing `accept_incomplete` field:

- it is relabelled to "Make all remaining build outputs complete"
- it defaults to True, so the box is already ticked when the dialog opens
- when set, in-progress build outputs are completed before the order is closed

Without this, `BuildCompleteSerializer.validate()` hard-fails with
"Build order has incomplete outputs" and there is no way to proceed from the
dialog at all.

Everything here is gated on the plugin being active *and* its
AUTO_COMPLETE_OUTPUTS setting being enabled, so the patch is inert otherwise.
"""

from django.db import transaction

import structlog
from rest_framework import serializers
from rest_framework.serializers import ValidationError

logger = structlog.get_logger('inventree')

PLUGIN_SLUG = 'neu-build-tools'

FIELD_LABEL = 'Make all remaining build outputs complete'
FIELD_HELP_TEXT = (
    'Complete any build outputs which are still in production, and produce '
    'any quantity which has not been built yet'
)


def _plugin():
    """Return the active plugin instance, or None if it is not active."""
    from plugin.registry import registry

    return registry.get_plugin(PLUGIN_SLUG, active=True)


def _auto_complete_enabled(data) -> bool:
    """Should incomplete build outputs be completed automatically?"""
    if not data.get('accept_incomplete'):
        return False

    plugin = _plugin()

    return bool(plugin and plugin.get_setting('AUTO_COMPLETE_OUTPUTS'))


def _produce_remaining_enabled() -> bool:
    """Should un-built quantity be produced when completing a build order?"""
    plugin = _plugin()

    return bool(plugin and plugin.get_setting('PRODUCE_REMAINING_QUANTITY'))


class _NoIncompleteOutputs:
    """Proxy around a Build which reports zero incomplete outputs.

    Used so that the core validation logic can run unmodified, with only the
    "build order has incomplete outputs" check neutralised.
    """

    incomplete_count = 0

    def __init__(self, build):
        """Wrap the provided build instance."""
        self._build = build

    def __getattr__(self, name):
        """Delegate any other attribute access to the wrapped build."""
        return getattr(self._build, name)


def complete_outputs(build, user) -> int:
    """Make a build order fully built.

    Completes every output which is still in production, then - if the full
    build quantity still has not been produced - creates an output for the
    outstanding quantity and completes that too.

    Returns the number of outputs which were completed.
    """
    from stock.status_codes import StockStatus

    location = build.destination

    if location is None:
        location = build.part.get_default_location()

    kwargs = {'status': StockStatus.OK.value, 'notes': 'Completed with build order'}

    if location is not None:
        kwargs['location'] = location

    completed = 0

    for output in list(build.incomplete_outputs):
        build.complete_build_output(output, user, **kwargs)
        completed += 1

    # complete_build_output() updates build.completed in place, so build.remaining
    # is up to date here without a refresh
    if build.remaining > 0 and _produce_remaining_enabled():
        completed += produce_remaining(build, user, location, kwargs)

    if completed:
        logger.info(
            'neu-build-tools: completed %s build output(s) for build %s',
            completed,
            build.pk,
        )

    return completed


def produce_remaining(build, user, location, complete_kwargs) -> int:
    """Create and complete an output covering the un-built build quantity."""
    quantity = build.remaining
    part = build.part

    # Serialised outputs cannot be conjured up: we would have to invent serial
    # numbers. Fail loudly rather than quietly closing an order with no stock.
    if part.trackable:
        raise ValidationError(
            f'{part.name} is a trackable part: create and serialise the '
            f'remaining {quantity} build output(s) before completing this order'
        )

    if part.has_trackable_parts:
        raise ValidationError(
            f'{part.name} has trackable components: create the remaining '
            f'{quantity} build output(s) manually before completing this order'
        )

    outputs = build.create_build_output(quantity, user=user, location=location)

    count = 0

    for output in outputs:
        build.complete_build_output(output, user, **complete_kwargs)
        count += 1

    logger.info(
        'neu-build-tools: produced %s outstanding unit(s) for build %s',
        quantity,
        build.pk,
    )

    return count


def apply_patches() -> bool:
    """Patch BuildCompleteSerializer. Returns True if the patch was applied."""
    from build.serializers import BuildCompleteSerializer

    if getattr(BuildCompleteSerializer, '_neu_patched', False):
        return True

    if 'accept_incomplete' not in BuildCompleteSerializer._declared_fields:
        logger.warning(
            'neu-build-tools: BuildCompleteSerializer has no accept_incomplete '
            'field - skipping patch (InvenTree version change?)'
        )
        return False

    # Note: the field object must be *replaced*, not mutated. DRF rebuilds each
    # field from its original constructor arguments when a serializer instance
    # deep-copies the declared fields, so attribute changes would be discarded.
    BuildCompleteSerializer._declared_fields['accept_incomplete'] = (
        serializers.BooleanField(
            label=FIELD_LABEL,
            help_text=FIELD_HELP_TEXT,
            required=False,
            default=True,
        )
    )

    original_validate = BuildCompleteSerializer.validate
    original_save = BuildCompleteSerializer.save

    def validate(self, data):
        """Run core validation, ignoring incomplete outputs if we will fix them."""
        build = self.context['build']

        if not _auto_complete_enabled(data):
            return original_validate(self, data)

        self.context['build'] = _NoIncompleteOutputs(build)

        try:
            return original_validate(self, data)
        finally:
            self.context['build'] = build

    def save(self):
        """Complete any outstanding build outputs, then complete the build."""
        build = self.context['build']
        request = self.context.get('request')

        with transaction.atomic():
            if _auto_complete_enabled(self.validated_data):
                if complete_outputs(build, request.user if request else None):
                    build.refresh_from_db()

            return original_save(self)

    BuildCompleteSerializer.validate = validate
    BuildCompleteSerializer.save = save
    BuildCompleteSerializer._neu_patched = True

    logger.info('neu-build-tools: patched BuildCompleteSerializer')

    return True
