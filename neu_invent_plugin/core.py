"""Build order tooling plugin for InvenTree."""

from django.utils.translation import gettext_lazy as _

import structlog

from plugin import InvenTreePlugin
from plugin.mixins import SettingsMixin

from . import patches
from .version import PLUGIN_VERSION

logger = structlog.get_logger('inventree')


class NeuBuildToolsPlugin(SettingsMixin, InvenTreePlugin):
    """Smooths out the 'complete build order' workflow.

    Out of the box, a build order cannot be completed while any of its outputs
    are still in production - the dialog simply refuses to proceed. This plugin
    turns the existing checkbox in that dialog into 'Make all remaining build
    outputs complete', ticked by default, so the order can be closed in one
    click. See patches.py for how (and why) that is done.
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
    }

    def __init__(self):
        """Apply the core patches when the plugin is loaded."""
        super().__init__()

        try:
            patches.apply_patches()
        except Exception:
            logger.exception('neu-build-tools: failed to patch BuildCompleteSerializer')
