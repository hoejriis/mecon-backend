# `make check` runs, per component, what that component's gating lint and unit-test job runs in .github/workflows/
# (end-to-end, mutation, image and deploy jobs are left to CI). `make check-<component>` runs one component.
#
# Setup (nothing is installed globally; everything lives in untracked directories inside the repo):
#   - Python components (core capture coverage processing connector reader-backend): a virtualenv per component is
#     created at <component>/.venv on first use from its hash-pinned requirements-dev.lock, with Python 3.12
#     (override with PYTHON=python3.12). Ruff is installed once in .venv-ruff (hash-pinned in requirements-ruff.lock).
#   - reader, contracts: `npm ci` runs on first use (node_modules is untracked). Node 22 is what CI uses.
#   - capture and connector tests start a real mosquitto broker: install the `mosquitto` package for those to pass.
#
#   make check                 all components; keeps going, lists the failures at the end, exits non-zero if any failed
#   make check-<component>     one component: core capture coverage processing connector reader-backend reader contracts
#   make format-check          ruff format --check on the Python components (not part of check)
#   make throwaway-up          build and start the throwaway stack with seed data (deploy/throwaway/README.md; needs Docker)
#   make throwaway-down        delete it: containers, volumes, network, built images and the files it wrote
#   make help                  this text

PYTHON ?= python3.12
PYTEST_ARGS ?=
# reader-backend's tests run on this many processes: a CI runner gives a job at most two CPUs (Issue #391).
READER_BACKEND_TEST_WORKERS ?= 2
RUFF := $(CURDIR)/.venv-ruff/bin/ruff

PY_COMPONENTS := core capture coverage processing connector reader-backend
# core's tests run on this many processes: a CI runner gives a job at most two CPUs (Issue #390).
CORE_TEST_WORKERS ?= 2
# The connector's tests run on this many processes: a CI runner gives a job at most two CPUs (Issue #392).
CONNECTOR_TEST_WORKERS ?= 2
COMPONENTS := $(PY_COMPONENTS) reader contracts

.PHONY: help check format-check throwaway-up throwaway-down $(addprefix check-,$(COMPONENTS)) ruff-setup

help:
	@awk 'NR==1,/^PYTHON/ { if ($$0 !~ /^PYTHON/) { sub(/^# ?/, ""); print } }' Makefile

# Run every component, continue after a failure, report at the end.
check:
	@failed=""; \
	for c in $(COMPONENTS); do \
	  echo "=== check-$$c ==="; \
	  $(MAKE) --no-print-directory check-$$c || failed="$$failed $$c"; \
	done; \
	if [ -n "$$failed" ]; then echo "FAILED components:$$failed"; exit 1; fi; \
	echo "all components passed"

ruff-setup: .venv-ruff/.ok
.venv-ruff/.ok:
	$(PYTHON) -m venv .venv-ruff
	.venv-ruff/bin/pip install --quiet --require-hashes --no-deps -r requirements-ruff.lock
	touch $@

# Shared by every Python component: ruff check with the root ruff.toml.
define ruff_check
	$(RUFF) check --config $(CURDIR)/ruff.toml $(1)
endef

# Not part of `check` yet: formatting of tests and scripts (source under */src is excluded in ruff.toml).
format-check: ruff-setup
	$(RUFF) format --check --config $(CURDIR)/ruff.toml $(PY_COMPONENTS)

# pip install --require-hashes --no-deps -r requirements-dev.lock, as CI does, into <component>/.venv.
define py_venv
$(1)/.venv/.ok: $(1)/requirements-dev.lock
	$(PYTHON) -m venv $(1)/.venv
	cd $(1) && .venv/bin/pip install --quiet --require-hashes --no-deps -r requirements-dev.lock
	touch $$@
endef
$(foreach c,$(PY_COMPONENTS),$(eval $(call py_venv,$(c))))

# core: pytest, then the checks on the mutation lists and helpers.
check-core: ruff-setup core/.venv/.ok
	$(call ruff_check,core)
	cd core && .venv/bin/python -m pytest -q -ra -n $(CORE_TEST_WORKERS) --dist worksteal $(PYTEST_ARGS)
	python3 scripts/guarded_mutation.py check core-mutation core-jobs
	python3 -m unittest scripts/test_guarded_mutation.py
	python3 -m unittest scripts/test_ci_main_scope.py
	cd core && MUTATION_COV_INTEGRATION=1 .venv/bin/python -m unittest scripts/test_mutation_cov.py
	python3 -m unittest scripts/test_mutation_select.py

check-capture: ruff-setup capture/.venv/.ok
	$(call ruff_check,capture)
	cd capture && .venv/bin/python -m pytest -q -ra $(PYTEST_ARGS)
	python3 scripts/guarded_mutation.py check capture

check-coverage: ruff-setup coverage/.venv/.ok
	$(call ruff_check,coverage)
	cd coverage && .venv/bin/python -m pytest -q -ra $(PYTEST_ARGS)
	python3 scripts/guarded_mutation.py check coverage

check-processing: ruff-setup processing/.venv/.ok
	$(call ruff_check,processing)
	cd processing && .venv/bin/python -m pytest -q -ra $(PYTEST_ARGS)
	python3 scripts/guarded_mutation.py check processing

check-reader-backend: ruff-setup reader-backend/.venv/.ok
	$(call ruff_check,reader-backend)
	cd reader-backend && .venv/bin/python -m pytest -q -ra -n $(READER_BACKEND_TEST_WORKERS) --dist worksteal $(PYTEST_ARGS) -m "not interop"
	cd reader-backend && .venv/bin/python -m pytest -q -ra -n $(READER_BACKEND_TEST_WORKERS) --dist worksteal -m interop
	python3 scripts/guarded_mutation.py check reader-backend

check-connector: ruff-setup connector/.venv/.ok
	$(call ruff_check,connector)
	cd connector && .venv/bin/python -m pytest -q -ra -n $(CONNECTOR_TEST_WORKERS) --dist worksteal $(PYTEST_ARGS)
	cd connector && PYTHONDONTWRITEBYTECODE=1 .venv/bin/python -m unittest scripts/test_mutation_narrow.py
	python3 scripts/guarded_mutation.py check connector connector-hold connector-deploy
	cd connector && .venv/bin/python scripts/gen_fixtures.py
	git diff --exit-code -- contracts/connector/v1/fixtures
	cd connector && .venv/bin/python scripts/gen_hold_fixtures.py --check

# reader: ci.yml's `reader` job without the end-to-end steps (build and bench-string check included).
check-reader: reader/node_modules/.package-lock.json
	python3 scripts/guarded_mutation.py check reader
	cd reader && npm run typecheck
	cd reader && npm run lint
	cd reader && { RENDER_GIT_COMMIT=$$(git rev-parse HEAD) npm test -- $(READER_TESTS) >vitest.log 2>&1; status=$$?; cat vitest.log; exit $$status; }
	cd reader && npm test -- $(READER_TESTS)
	cd reader && npm run build
	@if grep -rIl -e '__bench' reader/dist; then echo "reader/dist contains a __bench string: bench code reached the production build" >&2; exit 1; fi

reader/node_modules/.package-lock.json: reader/package-lock.json
	cd reader && npm ci

# contracts: contracts.yml's `validate` job: reader-core's document and shared cases are what its generator writes, then lint, validation
# and unit tests via `npm test`. PyYAML goes to contracts/.pydeps from its lock (`--target`: not every CI image has venv).
check-contracts: contracts/node_modules/.package-lock.json contracts/.pydeps/.ok
	cd contracts && PYTHONPATH=.pydeps python3 scripts/gen_reader_core.py --check
	cd contracts && PYTHONPATH=.pydeps python3 -m unittest scripts/test_gen_reader_core.py scripts/test_gen_reader_core_cases.py
	cd contracts && { npm test >npm-test.log 2>&1; status=$$?; cat npm-test.log; exit $$status; }

contracts/.pydeps/.ok: scripts/requirements-compose-check.lock
	rm -rf contracts/.pydeps
	python3 -m pip install --quiet --require-hashes --no-deps --target contracts/.pydeps -r $<
	touch $@

contracts/node_modules/.package-lock.json: contracts/package-lock.json
	cd contracts && npm ci --ignore-scripts

# The throwaway stack (deploy/throwaway/README.md). Its images name the checkout they are built from: the commit, `git
# describe` as the version (it ends in `-dirty` when the files differ from that commit) and the time. Without git: none.
THROWAWAY := docker compose -f deploy/throwaway/compose.yml --profile seed
throwaway-up:
	THROWAWAY_COMMIT="$$(git rev-parse HEAD 2>/dev/null)" \
	THROWAWAY_VERSION="$$(git describe --tags --always --dirty 2>/dev/null | sed 's/^v//')" \
	THROWAWAY_BUILT_AT="$$(date -u +%Y-%m-%dT%H:%M:%SZ)" $(THROWAWAY) build
	docker compose -f deploy/throwaway/compose.yml up -d --wait --wait-timeout 180 broker core facade coverage reader device
	scripts/seed_throwaway.sh

throwaway-down:
	$(THROWAWAY) down --volumes --remove-orphans
	docker image rm -f mecon-throwaway-core mecon-throwaway-facade mecon-throwaway-coverage mecon-throwaway-reader
	rm -rf deploy/throwaway/out
