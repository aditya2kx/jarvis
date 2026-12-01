"""Multi-company ADP logins land on a Companies list — pick the store's company by client ID."""
from __future__ import annotations

import unittest
from unittest import mock

from skills.adp_run_automation import runner as r


class FakePage:
    def __init__(self, reads):
        self.reads, self.url = list(reads), "https://runpayrollmain.adp.com/@x/v2/"
        self.clicked = mock.MagicMock()

    def evaluate(self, _js, _iid):
        read = self.reads.pop(0) if len(self.reads) > 1 else self.reads[0]
        if isinstance(read, Exception):
            raise read
        return read

    def wait_for_timeout(self, _ms):
        pass

    def wait_for_load_state(self, _state):
        pass

    def locator(self, sel):
        assert sel == "[data-jarvis-company='1']"
        loc = mock.MagicMock()
        loc.first.click = self.clicked
        return loc


PROFILE = {"adp_run": {"iid": "30109821"}}


class SelectCompany(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(r, "_load_store_profile", return_value=PROFILE)
        p.start()
        self.addCleanup(p.stop)

    def test_single_company_dashboard_is_left_alone(self):
        page = FakePage([{"list": False}])
        r._select_company(page, store="palmetto", wait_s=0)
        page.clicked.assert_not_called()

    def test_company_list_opens_the_matching_client_id(self):
        page = FakePage([{"list": True, "rows": 1, "link": True}, {"list": False}])
        r._select_company(page, store="palmetto")
        page.clicked.assert_called_once()

    def test_waits_for_client_ids_to_render(self):
        page = FakePage([{"list": True, "rows": 0, "link": False},
                         {"list": True, "rows": 1, "link": True}, {"list": False}])
        r._select_company(page, store="palmetto")
        page.clicked.assert_called_once()

    def test_a_read_during_navigation_waits_for_the_list(self):
        page = FakePage([RuntimeError("Execution context was destroyed"),
                         {"list": True, "rows": 1, "link": True}, {"list": False}])
        r._select_company(page, store="palmetto")
        page.clicked.assert_called_once()

    def test_no_unique_match_raises_with_evidence(self):
        page = FakePage([{"list": True, "rows": 0, "link": False}])
        with mock.patch.object(r, "_raise_with_evidence", side_effect=RuntimeError("no row")) as rwe:
            with self.assertRaises(RuntimeError):
                r._select_company(page, store="palmetto")
        self.assertIn("30109821", rwe.call_args.kwargs["reason"])
        page.clicked.assert_not_called()


class CompanyPage:
    """RUN with one login over several companies: a footer Client ID and a Company List."""

    def __init__(self, active, *, menu=("sidebar", "legacy")):
        self.active, self.menu, self.listing, self.url = active, menu, False, DASHBOARD
        self.list_opens, self.reloads = 0, 0

    def evaluate(self, js, iid=None):
        if js == r._FOOTER_CLIENT_ID_JS:
            return ["29808083"] if self.listing else ([self.active] if self.active else [])
        if js == r._OPEN_COMPANY_LIST_JS:
            if ("sidebar" if iid else "legacy") in self.menu:
                self.listing, self.list_opens = True, self.list_opens + 1
            return True
        if js == r.COMPANY_ROW_JS:
            self.want = iid
            return {"list": self.listing, "rows": int(self.listing), "link": self.listing}
        raise AssertionError(js)

    def locator(self, _sel):
        loc = mock.MagicMock()

        def click(**_kw):
            self.active, self.listing = self.want, False
        loc.first.click = click
        return loc

    def wait_for_timeout(self, _ms):
        pass

    def wait_for_load_state(self, _state):
        pass

    def reload(self, **_kw):
        self.reloads += 1


class EnsureCompany(unittest.TestCase):
    """One ADP login serves both stores; the tenant URL is shared, so check the Client ID."""

    def setUp(self):
        p = mock.patch.object(r, "_load_store_profile",
                              return_value={"adp_run": {"iid": "32653321"}})
        p.start()
        self.addCleanup(p.stop)

    def test_right_company_is_left_alone(self):
        page = CompanyPage("32653321")
        r._ensure_company(page, store="houston")
        self.assertEqual(page.list_opens, 0)

    def test_other_store_open_switches_through_the_company_list(self):
        page = CompanyPage("30109821")
        r._ensure_company(page, store="houston")
        self.assertEqual(page.active, "32653321")
        self.assertEqual(page.list_opens, 1)

    def test_multi_company_shell_opens_through_the_sidebar(self):
        page = CompanyPage("30109821", menu=("sidebar",))
        r._ensure_company(page, store="houston")
        self.assertEqual(page.active, "32653321")

    def test_legacy_menu_still_works_when_the_sidebar_does_not(self):
        page = CompanyPage("30109821", menu=("legacy",))
        with mock.patch.object(r.time, "monotonic", side_effect=_clock(step=3.0)):
            r._ensure_company(page, store="houston")
        self.assertEqual(page.active, "32653321")
        self.assertEqual(page.reloads, 0)

    def test_switch_that_does_not_take_raises_naming_both_ids(self):
        page = CompanyPage("30109821", menu=())
        with mock.patch.object(r, "_raise_with_evidence", side_effect=RuntimeError("wrong")) as rwe, \
                mock.patch.object(r.time, "monotonic", side_effect=_clock()):
            with self.assertRaises(RuntimeError):
                r._ensure_company(page, store="houston")
        self.assertEqual(page.reloads, 1)
        reason = rwe.call_args.kwargs["reason"]
        self.assertIn("30109821", reason)
        self.assertIn("32653321", reason)

    def test_no_footer_id_leaves_a_breadcrumb_and_continues(self):
        page = CompanyPage("")
        with mock.patch.object(r.time, "monotonic", side_effect=_clock()):
            r._ensure_company(page, store="houston")
        self.assertEqual(page.list_opens, 0)


def _clock(step=5.0):
    t = [0.0]

    def tick():
        t[0] += step
        return t[0]
    return tick


class LandingPage:
    """A page that ADP leaves on ``url``; ``goto`` lands on ``after_goto``."""

    def __init__(self, url, after_goto=None):
        self.url, self.after_goto, self.gotos = url, after_goto, []

    def goto(self, url, **_kw):
        self.gotos.append(url)
        if self.after_goto:
            self.url = self.after_goto

    def wait_for_url(self, pattern, timeout=0):
        if not pattern.search(self.url):
            raise TimeoutError(self.url)


ERROR_PAGE = "https://ngapps.adp.com/apps/run/errorPage"
DASHBOARD = "https://runpayrollmain.adp.com/@t-1/v2/"


class ConfirmDashboard(unittest.TestCase):
    def setUp(self):
        p = mock.patch.object(r, "_load_store_profile",
                              return_value={"adp_run": {"tenant_uuid": "t-1"}})
        p.start()
        self.addCleanup(p.stop)

    def test_dashboard_is_left_alone(self):
        page = LandingPage(DASHBOARD)
        r._confirm_dashboard(page, store="palmetto")
        self.assertEqual(page.gotos, [])

    def test_error_page_reopens_the_tenant_dashboard(self):
        page = LandingPage(ERROR_PAGE, after_goto=DASHBOARD)
        r._confirm_dashboard(page, store="palmetto")
        self.assertEqual(page.gotos, [DASHBOARD])
        self.assertEqual(page.url, DASHBOARD)

    def test_still_rejected_raises_once_with_the_url(self):
        page = LandingPage(ERROR_PAGE)
        with mock.patch.object(r, "_raise_with_evidence", side_effect=RuntimeError("off")) as rwe:
            with self.assertRaises(RuntimeError):
                r._confirm_dashboard(page, store="palmetto")
        self.assertEqual(page.gotos, [DASHBOARD])
        self.assertIn(ERROR_PAGE, rwe.call_args.kwargs["reason"])

    def test_tenant_unset_raises_without_goto(self):
        page = LandingPage(ERROR_PAGE, after_goto=DASHBOARD)
        with mock.patch.object(r, "_load_store_profile", return_value={"adp_run": {}}), \
                mock.patch.object(r, "_raise_with_evidence", side_effect=RuntimeError("off")) as rwe:
            with self.assertRaises(RuntimeError):
                r._confirm_dashboard(page, store="palmetto")
        self.assertEqual(page.gotos, [])
        self.assertIn(ERROR_PAGE, rwe.call_args.kwargs["reason"])


if __name__ == "__main__":
    unittest.main()
