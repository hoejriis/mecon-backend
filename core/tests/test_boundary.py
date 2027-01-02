"""No module imports another module's internals or names another module's tables in its SQL; every route is a
core_operation (it calls the capability resolver) or on the fixed list of routes that are not caller-scoped; only the
resolver makes an Allowed. Each check also fails on a violation."""
from pathlib import Path

from boundary import (UNSCOPED_ROUTES, allowed_constructions, route_violations, schema_objects, sql_violations,
                      violations)
from identity_helpers import rig  # noqa: F401
from mecon_core import access
from mecon_core.registry import MODULES

SRC = Path(__file__).resolve().parents[1] / "src"


def test_the_core_keeps_its_module_boundaries():
    assert violations(SRC) == []


def tree(tmp_path, files):
    for rel, text in files.items():
        p = tmp_path / "mecon_core" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
    return tmp_path


ALLOWED = {
    "__init__.py": "",
    "registry.py": "from .messaging import api as messaging\nfrom mecon_core.identity.api import MODULE\n",
    "migrations.py": "",
    "messaging/__init__.py": "",
    "messaging/api.py": "from . import store\nfrom .store import thing\nfrom ..migrations import Step\n",
    "messaging/store.py": "import sqlite3\n",
    "identity/__init__.py": "",
    "identity/api.py": "from ..messaging import api\nfrom ..messaging.api import send\nimport mecon_core.messaging.api\n",
}


def test_allowed_imports_pass(tmp_path):
    assert violations(tree(tmp_path, ALLOWED)) == []


def test_each_kind_of_violation_is_caught(tmp_path):
    files = dict(ALLOWED)
    files["identity/bad.py"] = (
        "from ..messaging import store\n"            # relative, a sibling's internal module
        "from ..messaging.store import thing\n"      # relative, a name inside it
        "import mecon_core.messaging.store\n"        # absolute import
        "from mecon_core.messaging.store import x\n"  # absolute from-import
        "from mecon_core import messaging\n"         # the bare package
        "from .. import messaging\n"                 # the bare package, relative
    )
    files["service.py"] = "from .operations import store\n"  # the framework is held to the rule too
    files["operations/__init__.py"] = ""
    files["operations/store.py"] = ""
    found = violations(tree(tmp_path, files))
    assert len(found) == 7, found
    assert all("may use only" in v for v in found)
    assert sum("identity/bad.py" in v for v in found) == 6 and any("service.py" in v for v in found)


# -- SQL --------------------------------------------------------------------------------------------------------------

def test_no_module_names_another_modules_tables_outside_its_views():
    objects = schema_objects(MODULES)
    assert {"identity_accounts", "devices_assignments", "devices_v_principals", "messaging_events"} <= set(objects)
    assert objects["devices_v_principals"] == ("devices", "VIEW")
    assert sql_violations(SRC, objects) == []


SQL_OBJECTS = {"messaging_events": ("messaging", "TABLE"), "identity_accounts": ("identity", "TABLE"),
               "identity_accounts_end": ("identity", "TRIGGER"), "devices_v_list": ("devices", "VIEW"),
               "devices_devices": ("devices", "TABLE")}


def test_allowed_sql_passes(tmp_path):
    files = {
        "__init__.py": "",
        "access.py": 'Q = "SELECT device_id FROM devices_v_list WHERE account_id = ?"\n',
        "messaging/__init__.py": "",
        "messaging/store.py": 'Q = "SELECT * FROM messaging_events"\n',
        "devices/__init__.py": "",
        "devices/store.py": '"""Reads devices_devices, not identity_accounts: a docstring is prose."""\n'
                            'Q = "SELECT * FROM devices_devices JOIN devices_v_list"\n',
        "devices/migrations.py": 'UP = "CREATE TRIGGER t AFTER UPDATE ON identity_accounts BEGIN '
                                 'INSERT INTO messaging_events VALUES (1); END"\n',
    }
    assert sql_violations(tree(tmp_path, files), SQL_OBJECTS) == []


def test_each_kind_of_sql_violation_is_caught(tmp_path):
    files = {
        "__init__.py": "",
        "access.py": 'Q = "SELECT * FROM devices_devices"\n',                         # the framework, a table
        "devices/__init__.py": "",
        "devices/store.py": 'Q = f"SELECT state FROM identity_accounts WHERE x = {1}"\n'  # an f-string
                            'def f():\n    """doc"""\n    return "DROP TRIGGER identity_accounts_end"\n',
        "identity/__init__.py": "",
        "identity/migrations.py": 'Q = "SELECT * FROM devices_devices"\n',             # exempt: a migration step
        "identity/store.py": 'Q = ("INSERT INTO "\n     "messaging_events (seq) VALUES (1)")\n',
    }
    found = sql_violations(tree(tmp_path, files), SQL_OBJECTS)
    assert len(found) == 4, found
    assert sum("devices/store.py" in v for v in found) == 2
    assert any("access.py" in v and "the framework" in v for v in found)
    assert any("identity/store.py" in v and "messaging_events" in v for v in found)


# -- routes -----------------------------------------------------------------------------------------------------------

def test_every_route_is_a_core_operation_or_unscoped(rig):  # noqa: F811
    app = rig.client.app
    assert route_violations(app) == []
    scoped = {r.path: r.endpoint.core_operation for r in app.routes if r.path not in UNSCOPED_ROUTES}
    assert scoped == {"/reader/devices/list": ("listDevices", "devices.list"),
                      "/reader/assignment-offers/list": ("listAssignmentOffers", "assignment_offers.read"),
                      "/reader/assignment-offers/decline": ("declineAssignmentOffer", "assignment_offers.answer"),
                      "/reader/events/read": ("readEvents", "events.read"),
                      "/reader/conversations/list": ("listConversations", "messaging.read"),
                      "/reader/conversations/get": ("getConversation", "messaging.read"),
                      "/reader/conversations/mark-read": ("markConversationRead", "messaging.mark_read"),
                      "/reader/messages/list": ("listMessages", "messaging.read"),
                      "/reader/identities/list": ("listIdentities", "messaging.read"),
                      "/tokens/mint": ("mintToken", "tokens.manage"),
                      "/tokens/list": ("listTokens", "tokens.manage"),
                      "/tokens/revoke": ("revokeToken", "tokens.manage"),
                      "/coverage-sources/list": ("listCoverageSources", "coverage_sources.read"),
                      "/coverage-sources/create": ("createCoverageSource", "coverage_sources.write"),
                      "/coverage-sources/get": ("getCoverageSource", "coverage_sources.read"),
                      "/coverage-sources/consent": ("recordCoverageConsent", "coverage_sources.write"),
                      "/coverage-sources/withdraw": ("withdrawCoverageConsent", "coverage_sources.write"),
                      "/coverage-sources/rotate": ("rotateCoverageCredential", "coverage_sources.write"),
                      "/coverage-sources/revoke": ("revokeCoverageCredential", "coverage_sources.write"),
                      "/observations/sources/list": ("listSources", "sources.read"),
                      "/observations/sources/create": ("createSource", "sources.write"),
                      "/observations/sources/action": ("runAction", "sources.write"),
                      "/operations/retention": ("getRetention", "retention.read"),
                      "/operations/settings/preview": ("previewChanges", "retention.write"),
                      "/operations/settings/apply": ("applyChanges", "retention.write"),
                      "/reader/leases/create": ("createLease", "leases.issue"),
                      "/reader/leases/keys": ("listLeaseKeys", "leases.keys"),
                      "/push-native/put": ("registerNativePush", "push_native.manage"),
                      "/push-native/delete": ("deregisterNativePush", "push_native.manage"),
                      "/diagnostics/submit": ("submitDiagnostics", "diagnostics.submit"),
                      "/device-management/devices/read": ("getDevice", "device.read"),
                      "/device-management/fleets/devices": ("listFleetDevices", "fleet.inventory"),
                      "/device-management/offers/list": ("listDeviceAssignmentOffers", "offers.list"),
                      "/reader/endpoint-discovery/grant": ("issueEndpointGrant", "endpoints.grant"),
                      "/device-management/fleets/list": ("listFleets", "fleets.list"),
                      "/device-management/fleets/accounts": ("listFleetAccounts", "fleet.accounts"),
                      "/device-management/capabilities": ("getCapabilities", "device.read"),
                      "/device-management/jobs/read": ("getJob", "jobs.read"),
                      "/device-management/jobs/list": ("listJobs", "jobs.read"),
                      "/jobs/brokers/status": ("getBrokerStatus", "brokers.read")}


def test_a_route_outside_the_wrapper_is_caught(rig):  # noqa: F811
    from starlette.routing import Route
    app = rig.client.app

    async def plain(request):
        return None
    app.router.routes.append(Route("/reader/devices", plain, methods=["POST"]))
    app.router.routes.append(access.core_operation(rig.identity, "/reader/scoped", "op", capability="devices.list",
                                                   request=dict, answer=None))
    found = route_violations(app)
    assert found == ["/reader/devices: not declared through access.core_operation"]


def test_only_the_resolver_constructs_allowed(tmp_path):
    assert allowed_constructions(SRC) == []
    files = {"__init__.py": "", "access.py": "Allowed('a')\n",
             "devices/store.py": "from ..access import Allowed\nx = Allowed('a', False, 'c', None, frozenset())\n",
             "app.py": "from . import access\ny = access.Allowed('a')\n"}
    found = allowed_constructions(tree(tmp_path, files))
    assert len(found) == 2 and not any("access.py" in f for f in found), found
