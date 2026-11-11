"""Build order tooling plugin for InvenTree."""

import re

from django.utils.translation import gettext_lazy as _

import structlog

from plugin import InvenTreePlugin
from plugin.mixins import ActionMixin, SettingsMixin, UserInterfaceMixin

from . import bom_graph, disassemble, patches, plates, timeline
from .version import PLUGIN_VERSION

logger = structlog.get_logger('inventree')

# The frontend only says which page it is on, e.g. /web/part/110/details
PART_PAGE = re.compile(r'/part/(\d+)(?:/|$)')

PRINT_PLATES_KEY = 'neu-print-plates'
PRINT_PLATES_URL = f'/manufacturing/index/{PRINT_PLATES_KEY}'

TIMELINE_KEY = 'neu-timeline'
TIMELINE_URL = f'/manufacturing/index/{TIMELINE_KEY}'


class NeuBuildToolsPlugin(ActionMixin, SettingsMixin, UserInterfaceMixin, InvenTreePlugin):
    """Smooths out the 'complete build order' workflow.

    Out of the box, a build order cannot be completed while any of its outputs
    are still in production - the dialog simply refuses to proceed. This plugin
    turns the existing checkbox in that dialog into 'Make all remaining build
    outputs complete', ticked by default, so the order can be closed in one
    click. See patches.py for how (and why) that is done.

    It also adds a Build Planner panel to assembly part pages, which shows the
    multi-level BOM with a truthful, recursive 'can build' figure and a
    shortfall list for a chosen build quantity. See bom_graph.py.

    Assembly part pages also get a Disassemble button, which turns stock of the
    assembly back into its BOM components. See disassemble.py.

    A Print Plates page adds the stock from a saved printer plate in one click.
    See plates.py.

    A Timeline page lists completed build orders by day. See timeline.py.
    """

    NAME = 'NeuBuildTools'
    SLUG = 'neu-build-tools'
    TITLE = _('NEU Build Tools')
    DESCRIPTION = _('Complete build orders in one click, outputs and all')
    VERSION = PLUGIN_VERSION
    AUTHOR = 'NEU'
    # A plugin gets one action name, so requests say which tool they are for.
    ACTION_NAME = 'neu-build-tools'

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
        'ENABLE_DISASSEMBLE': {
            'name': _('Disassemble button'),
            'description': _(
                'Show a Disassemble button on assembly part pages, which returns '
                'stock of the assembly to its BOM components'
            ),
            'default': True,
            'validator': bool,
        },
        'ENABLE_PRINT_PLATES': {
            'name': _('Print Plates page'),
            'description': _(
                'Show a Print Plates tab in the top bar, which adds the stock from '
                'a saved 3D printer plate in one click'
            ),
            'default': True,
            'validator': bool,
        },
        'ENABLE_TIMELINE': {
            'name': _('Timeline page'),
            'description': _(
                'Show a Timeline tab in the top bar, listing completed build orders '
                'by day with the part and quantity made'
            ),
            'default': True,
            'validator': bool,
        },
    }

    def get_ui_navigation_items(self, request, context, **kwargs):
        """Add top bar tabs leading straight to this plugin's pages."""
        items = []

        if self._show_print_plates(request):
            items.append({
                'key': PRINT_PLATES_KEY,
                'title': _('Print Plates'),
                'options': {'url': PRINT_PLATES_URL},
            })

        if self._show_timeline(request):
            items.append({
                'key': TIMELINE_KEY,
                'title': _('Timeline'),
                'options': {'url': TIMELINE_URL},
            })

        return items

    def _show_timeline(self, request) -> bool:
        return self.get_setting('ENABLE_TIMELINE') and timeline.can_view(request.user)

    def _show_print_plates(self, request) -> bool:
        return self.get_setting('ENABLE_PRINT_PLATES') and disassemble.can_adjust_stock(
            request.user
        )

    def get_ui_primary_actions(self, request, context, **kwargs):
        """Add a Disassemble button to the header of assembly part pages.

        Primary actions are requested for every detail page, and are told only
        the page's path, so the part has to be worked out from that.
        """
        if not self.get_setting('ENABLE_DISASSEMBLE'):
            return []

        match = PART_PAGE.search((context or {}).get('location') or '')

        if not match or not disassemble.can_adjust_stock(request.user):
            return []

        from part.models import Part

        part = Part.objects.filter(pk=match.group(1), assembly=True).first()

        if part is None or getattr(part, 'virtual', False):
            return []

        if not part.get_bom_items().exists():
            return []

        return [
            {
                'key': 'neu-disassemble',
                'title': _('Disassemble'),
                'icon': 'ti:tools:outline',
                'source': self.plugin_static_file(
                    'disassemble.js:openDisassembleDialog'
                ),
                'options': {'color': 'orange'},
                'context': {'part_id': part.pk},
            }
        ]

    def get_response(self, user=None, data=None):
        """Handle a request from the Disassemble dialog, Print Plates or Timeline.

        All of the work happens here rather than in perform_action. Core calls
        the two separately on this shared plugin instance, so there is no safe
        place to keep a result between them, and raising would reach the user
        as "no matching action found".
        """
        response = {'action': self.action_name(), 'result': False}
        tool = data.get('tool') if isinstance(data, dict) else None

        if tool == 'disassemble':
            setting = 'ENABLE_DISASSEMBLE'
            handler = disassemble.handle
            expected_error = disassemble.DisassembleError
        elif tool == 'plates':
            setting = 'ENABLE_PRINT_PLATES'
            handler = lambda user, data: plates.handle(user, data, self.slug)
            expected_error = plates.PlateError
        elif tool == 'timeline':
            setting = 'ENABLE_TIMELINE'
            handler = timeline.handle
            expected_error = timeline.TimelineError
        else:
            return {**response, 'error': f'Unknown tool: {tool}'}

        if not self.get_setting(setting):
            return {**response, 'error': 'This is turned off in the plugin settings'}

        try:
            return {**response, 'result': True, 'info': handler(user, data)}
        except expected_error as error:
            return {**response, 'error': str(error)}
        except Exception:
            logger.exception('neu-build-tools: %s request failed', tool)
            return {
                **response,
                'error': 'Unexpected server error, see the server log. Nothing was changed.',
            }

    def get_ui_panels(self, request, context, **kwargs):
        """Add this plugin's panels to part detail pages."""
        context = context or {}

        if context.get('target_model') == 'manufacturing':
            return self._print_plates_panel(request) + self._timeline_panel(request)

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

    def _print_plates_panel(self, request) -> list:
        """The Print Plates page, as a panel on the Manufacturing page.

        Plugins cannot add routes to the frontend, but its index pages host
        plugin panels without needing a particular object, and a panel has a URL
        of its own for the top bar tab to link to.
        """
        if not self._show_print_plates(request):
            return []

        return [
            {
                'key': PRINT_PLATES_KEY,
                'title': _('Print Plates'),
                'icon': 'ti:printer:outline',
                'source': self.plugin_static_file('print_plates.js:renderPrintPlates'),
            }
        ]

    def _timeline_panel(self, request) -> list:
        """The Timeline page, hosted on the Manufacturing page like Print Plates."""
        if not self._show_timeline(request):
            return []

        return [
            {
                'key': TIMELINE_KEY,
                'title': _('Timeline'),
                'icon': 'ti:timeline:outline',
                'source': self.plugin_static_file('timeline.js:renderTimeline'),
            }
        ]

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
