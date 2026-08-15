"""Build order tooling plugin for InvenTree."""

from django.utils.translation import gettext_lazy as _

import structlog

from plugin import InvenTreePlugin
from plugin.mixins import SettingsMixin, UserInterfaceMixin

from . import bom_graph, patches
from .version import PLUGIN_VERSION

logger = structlog.get_logger('inventree')


class NeuBuildToolsPlugin(SettingsMixin, UserInterfaceMixin, InvenTreePlugin):
    """Smooths out the 'complete build order' workflow.

    Out of the box, a build order cannot be completed while any of its outputs
    are still in production - the dialog simply refuses to proceed. This plugin
    turns the existing checkbox in that dialog into 'Make all remaining build
    outputs complete', ticked by default, so the order can be closed in one
    click. See patches.py for how (and why) that is done.

    It also adds a Build Planner panel to assembly part pages, which shows the
    multi-level BOM with a truthful, recursive 'can build' figure and a
    shortfall list for a chosen build quantity. See bom_graph.py.
    """

    NAME = 'NeuBuildTools'
    SLUG = 'neu-build-tools'
    TITLE = _('NEU Build Tools')
    DESCRIPTION = _('Complete build orders in one click, outputs and all')
    VERSION = PLUGIN_VERSION
    AUTHOR = 'NEU'

    SETTINGS = {
        'AUTO_COMPLETE_OUTPUTS': {
            'name': _('Auto-complete build outputs'),
            'description': _(
                'When completing a build order, also complete any build outputs '
                'which are still in production'
            ),
            'default': True,
            'validator': bool,
        },
        'PRODUCE_REMAINING_QUANTITY': {
            'name': _('Produce remaining quantity'),
            'description': _(
                'Also produce (and complete) any build quantity which has not '
                'been built yet. Turn this off to allow build orders to be '
                'closed short of their full quantity'
            ),
            'default': True,
            'validator': bool,
        },
        'ENABLE_BUILD_PLANNER': {
            'name': _('Build planner panel'),
            'description': _(
                'Show the Build Planner panel on assembly part pages, with a '
                'recursive "can build" figure and a shortfall list'
            ),
            'default': True,
            'validator': bool,
        },
        'ENABLE_QUICK_STOCK': {
            'name': _('Quick Stock panel'),
            'description': _(
                'Show the Quick Stock panel on part pages, with a one-click '
                'button to remove a single unit from stock'
            ),
            'default': True,
            'validator': bool,
        },
    }

    def get_ui_panels(self, request, context, **kwargs):
        """Add this plugin's panels to part detail pages."""
        context = context or {}

        if context.get('target_model') != 'part':
            return []

        target_id = context.get('target_id')

        if target_id is None:
            return []

        try:
            from part.models import Part

            part = Part.objects.get(pk=target_id)
        except Exception:
            return []

        panels = []

        panels.extend(self._quick_stock_panel(part))
        panels.extend(self._build_planner_panel(part))

        return panels

    def _quick_stock_panel(self, part) -> list:
        """One-click "remove a single unit" panel.

        This would sit better in the row action menu of the parts list, but that
        menu is not extensible: PartTable.tsx hard-codes its rowActions, and no
        plugin UI feature type applies to table rows. Hence a part-page panel.
        """
        if not self.get_setting('ENABLE_QUICK_STOCK'):
            return []

        # Virtual parts hold no stock, so there is nothing to decrement.
        if getattr(part, 'virtual', False):
            return []

        return [
            {
                'key': 'neu-quick-stock',
                'title': _('Quick Stock'),
                'icon': 'ti:square-minus:outline',
                'source': self.plugin_static_file('quick_stock.js:renderQuickStock'),
                'context': {'part_id': part.pk},
            }
        ]

    def _build_planner_panel(self, part) -> list:
        """Multi-level BOM planner panel.

        The entire BOM graph is serialised into the panel context here, rather
        than exposed through a plugin URL, so the panel works without the
        global ENABLE_PLUGINS_URL setting and so the quantity control can
        recompute locally without a round-trip.
        """
        if not self.get_setting('ENABLE_BUILD_PLANNER'):
            return []

        if not part.assembly:
            return []

        try:
            graph = bom_graph.build_graph(part)
        except Exception:
            logger.exception('neu-build-tools: failed to build BOM graph for part %s', part.pk)
            return []

        if not graph['bom']:
            return []

        return [
            {
                'key': 'neu-build-planner',
                'title': _('Build Planner'),
                'icon': 'ti:hierarchy-2:outline',
                'source': self.plugin_static_file('bom_planner.js:renderBuildPlanner'),
                'context': {'graph': graph},
            }
        ]

    def __init__(self):
        """Apply the core patches when the plugin is loaded."""
        super().__init__()

        try:
            patches.apply_patches()
        except Exception:
            logger.exception('neu-build-tools: failed to patch BuildCompleteSerializer')
