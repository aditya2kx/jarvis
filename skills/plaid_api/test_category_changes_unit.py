"""Unit tests for batch category changes (Issue #593).

Patterns are synthetic — never use real merchant / store / personal brands.
"""
from __future__ import annotations

import unittest

from skills.plaid_api.category_changes import (
    NODE_DEFAULTS,
    RULE_DEFAULTS,
    plan_upserts,
)


class TestPlanUpserts(unittest.TestCase):
    def test_new_node_gets_defaults_and_slug(self):
        [(old, new)] = plan_upserts({}, [{"id": "travel__lodging", "parent_id": "travel", "label": "Lodging"}], NODE_DEFAULTS)
        self.assertIsNone(old)
        self.assertEqual(new["slug"], "lodging")
        self.assertEqual(new["sort_order"], 999)
        self.assertTrue(new["enabled"])

    def test_unchanged_row_is_skipped(self):
        stored = {"id": "r1", **RULE_DEFAULTS, "match_pattern": "x", "category_id": "ops"}
        self.assertEqual(
            plan_upserts({"r1": stored}, [{"id": "r1", "match_pattern": "x", "category_id": "ops"}], RULE_DEFAULTS),
            [],
        )

    def test_update_keeps_fields_it_does_not_name(self):
        stored = {"id": "r1", **RULE_DEFAULTS, "match_pattern": "x", "category_id": "ops", "priority": 120}
        [(old, new)] = plan_upserts({"r1": stored}, [{"id": "r1", "enabled": False}], RULE_DEFAULTS)
        self.assertEqual(old, stored)
        self.assertFalse(new["enabled"])
        self.assertEqual(new["priority"], 120)
        self.assertEqual(new["match_pattern"], "x")


if __name__ == "__main__":
    unittest.main()
