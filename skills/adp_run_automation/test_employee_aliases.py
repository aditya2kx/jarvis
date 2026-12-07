"""New-hire canonical names follow the ADP Directory's "Last, First"."""
from __future__ import annotations

import unittest

from skills.adp_run_automation.employee_aliases import derive_canonical, detect_new_employees

DIRECTORY = ["Doe, Alex", "Van Berg, Anna Marie", "Lee, Sam"]


class DeriveCanonicalTests(unittest.TestCase):
    def test_comma_names_are_normalized(self):
        self.assertEqual(derive_canonical(" Doe ,  Alex "), "Doe, Alex")

    def test_two_word_surname_takes_the_directory_form(self):
        self.assertEqual(derive_canonical("Van Berg Anna Marie", DIRECTORY), "Van Berg, Anna Marie")

    def test_no_directory_falls_back_to_first_token(self):
        self.assertEqual(derive_canonical("Van Berg Anna Marie"), "Van, Berg Anna Marie")

    def test_words_must_match_in_order(self):
        self.assertEqual(derive_canonical("Berg Van Anna Marie", DIRECTORY), "Berg, Van Anna Marie")

    def test_two_directory_matches_fall_back(self):
        directory = ["Van Berg, Anna", "Van, Berg Anna"]
        self.assertEqual(derive_canonical("Van Berg Anna", directory), "Van, Berg Anna")

    def test_detect_new_employees_passes_the_directory(self):
        records = [
            {"raw_employee_name": "Van Berg Anna Marie"},
            {"raw_employee_name": "Lee Sam"},
            {"raw_employee_name": "Doe Alex"},
        ]
        pairs = detect_new_employees(records, {"Doe Alex": "Doe, Alex"}, directory_names=DIRECTORY)
        self.assertEqual(pairs, [("Van Berg Anna Marie", "Van Berg, Anna Marie"), ("Lee Sam", "Lee, Sam")])


if __name__ == "__main__":
    unittest.main()
