"""No module imports another module's internals; and the check itself fails on a violation."""
from pathlib import Path

from boundary import violations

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
