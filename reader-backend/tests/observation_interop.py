"""A one-off interop harness: the authorized observation cases over HTTP and SSE, against any server serving them.

The published observation cases (contracts/observations/v1/cases, read in place) are replayed as `replay.Replay`
replays them, but over a real socket and against a server a **driver** names: the facade on one side, a reference
implementation on the other. The driver seeds each case's world and performs its runner actions (`sign-in`,
`end-session`, `add-reception`, `age-out-events`); a driver that cannot express one raises `NotApplicable`.

Observer ids are keyed per caller and cursors are opaque, so their values can never be compared across two
implementations. What can be compared is each case's verdict: the cases themselves check scoping, id forms and cursor
behaviour, so two servers that scope and page alike give the same verdict on every case, and fail a case (if they
fail it) at the same step with the same unmet expectation, ids and times masked. Two reports are compared with

    python tests/observation_interop.py --compare facade.jsonl reference.jsonl

`FacadeDriver` serves the facade's observation routes over the fake scope and store on a loopback socket; CI runs
every case through it (`test_observation_interop.py`). A driver for a reference implementation is written on that
side and loaded by name (`--driver module:factory`); its URL and any secret stay in the environment. The server
under test is reached with the synthetic origin `https://reader.example.test` as Host and Origin, so a throwaway
stack is configured with that origin.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import pathlib
import sys
import time
from dataclasses import dataclass
from typing import Any, AsyncIterator, Protocol

import httpx

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))

from facade_interop import COOKIE_DOMAIN, Report, Result, SocketTransport, failure_signature, load_driver, read_stream  # noqa: E402
from mecon_reader_backend import FacadeConfig, create_app  # noqa: E402
from mecon_reader_backend.app import COOKIE  # noqa: E402
from replay import BASE, OBSERVATIONS, SAME_ORIGIN, CaseFailed, NotApplicable, Replay  # noqa: E402
from stub_core import serve  # noqa: E402


class ObservationDriver(Protocol):
    """The server's side of a case. `case` seeds the named world and yields the base URL the server under test is
    reached at (its observation routes under `/api/observations/v1/authorized`). `add_reception` names the observer
    and the packet by the world's names, as the case does."""

    def case(self, world_name: str, world: dict) -> contextlib.AbstractAsyncContextManager[str]: ...
    async def sign_in(self, user: str) -> str: ...
    async def end_session(self, credential: str) -> None: ...
    async def add_reception(self, observer: str, packet: str, rssi: int) -> None: ...
    async def age_out_events(self) -> None: ...


class FacadeDriver:
    """The facade's observation routes over the fake scope and store, a fresh world per case, on a loopback socket."""

    def __init__(self, config: FacadeConfig | None = None):
        self.config = config
        self.world = None

    def prepare(self, world, ports: dict) -> None:
        """A hook on the freshly built world and observation ports, before the app is built (the tests' broken
        servers use it)."""

    @contextlib.asynccontextmanager
    async def case(self, world_name: str, world: dict) -> AsyncIterator[str]:
        self.world, lookup, core, ports = OBSERVATIONS.build(world)
        self.world.reader_origins = (SAME_ORIGIN,)
        self.prepare(self.world, ports)
        app = create_app(lookup, core, self.config or FacadeConfig(reader_origins=(SAME_ORIGIN,)), **ports)
        async with serve(app) as url:
            yield url

    async def sign_in(self, user: str) -> str:
        return self.world.mint_session(user).credential

    async def end_session(self, credential: str) -> None:
        session = self.world.sessions.get(credential)
        if session is None:
            raise CaseFailed("end-session: the client holds no session the server issued")
        self.world.revoke(session, "ended")

    async def add_reception(self, observer: str, packet: str, rssi: int) -> None:
        self.world.add_reception(observer, packet, rssi)

    async def age_out_events(self) -> None:
        self.world.age_out()


class ObservationReplay(Replay):
    """`Replay` for the observation contract, over a socket to the driver's server, with the actions sent to the
    driver."""

    def __init__(self, case: dict, driver: ObservationDriver, *, stream_bound_s: float = 3.0,
                 revocation_settle_s: float = 0.3):
        self.case, self.contract, self.driver = case, OBSERVATIONS, driver
        self.captures: dict[str, Any] = {}
        self.clients: dict[str, httpx.AsyncClient] = {}
        self.stream_bound_s = stream_bound_s
        self.revocation_settle_s = revocation_settle_s
        self.log: list[str] = []
        self.operations_seen: set[str] = set()
        self.csrf_tokens: dict[int, str] = {}
        self.server_url = ""

    def client(self, name: str | None) -> httpx.AsyncClient:
        def make() -> httpx.AsyncClient:
            return httpx.AsyncClient(transport=SocketTransport(self.server_url), base_url=BASE)
        if name is None:
            return make()
        if name not in self.clients:
            self.clients[name] = make()
        return self.clients[name]

    async def stream(self, client: httpx.AsyncClient, url: str, headers: dict[str, str]):
        return await read_stream(client, url, headers, self.stream_bound_s)

    async def act_async(self, step: dict) -> None:
        name, args = step["action"], self.sub(step.get("args", {}))
        d = self.driver
        if name not in OBSERVATIONS.actions:
            raise NotApplicable(f"action {name} is not mapped for {OBSERVATIONS.name}")
        if "capture" in step:
            raise NotApplicable(f"action {name} does not capture")
        if name == "sign-in":
            credential = await d.sign_in(args["user"])
            self.client(args["client"]).cookies.set(COOKIE, credential, domain=COOKIE_DOMAIN, path="/")
        elif name == "end-session":
            credential = self.client(args["client"]).cookies.get(COOKIE)
            if credential is None:
                raise CaseFailed(f"end-session: client {args['client']} holds no session")
            await d.end_session(credential)
            # A server may learn of the end through a feed, not in this call: give it a moment, as #185's harness does.
            await asyncio.sleep(self.revocation_settle_s)
        elif name == "add-reception":
            await d.add_reception(args["observer"], args["packet"], args["rssi"])
        elif name == "age-out-events":
            await d.age_out_events()
        else:
            raise NotApplicable(f"action {name} is not mapped by this harness")

    async def run(self) -> None:
        desc = OBSERVATIONS.worlds["worlds"][self.case["world"]]
        async with self.driver.case(self.case["world"], desc) as url:
            self.server_url = url
            try:
                for i, step in enumerate(self.case["steps"], 1):
                    if "action" in step:
                        await self.act_async(step)
                    elif "observe" in step:
                        raise NotApplicable(f"observe {step['observe']} is not mapped for {OBSERVATIONS.name}")
                    else:
                        await self.request(i, step)
            finally:
                for c in self.clients.values():
                    await c.aclose()


async def replay_one(case: dict, driver: ObservationDriver, **kw) -> Result:
    started = time.monotonic()
    try:
        await ObservationReplay(case, driver, **kw).run()
    except NotApplicable as e:
        return Result(case["id"], "not_applicable", str(e), time.monotonic() - started)
    except Exception as e:  # noqa: BLE001 - every unmet expectation, refusal or fault is a reported difference
        return Result(case["id"], "fail", f"{type(e).__name__}: {e}"[:2000], time.monotonic() - started)
    return Result(case["id"], "pass", "", time.monotonic() - started)


async def replay_all(driver: ObservationDriver, only: set[str] | None = None, **kw) -> Report:
    report = Report()
    cases = OBSERVATIONS.load_cases()
    unknown = (only or set()) - {c["id"] for _, c in cases}
    if unknown:
        raise SystemExit(f"--case names no published case: {', '.join(sorted(unknown))}")
    for _, case in cases:
        if not only or case["id"] in only:
            report.results.append(await replay_one(case, driver, **kw))
    return report


@dataclass
class Difference:
    id: str
    left: str  # the verdict in the first report, then " at " and its first failure when it failed; or "missing"
    right: str


def published_ids() -> set[str]:
    return {c["id"] for _, c in OBSERVATIONS.load_cases()}


def read_report(path: pathlib.Path, *, require: set[str] | None = None) -> dict[str, tuple[str, str | None]]:
    """case id -> (verdict, first failure masked). A line that is neither a case nor the summary is refused, and so
    is a report with no case, or (with `require`) one that does not cover exactly those cases: a damaged, empty or
    filtered report is never read as agreement."""
    out: dict[str, tuple[str, str | None]] = {}
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        row = json.loads(line)
        if "summary" in row:
            continue
        if row.get("outcome") not in ("pass", "fail", "not_applicable") or not isinstance(row.get("id"), str):
            raise ValueError(f"{path}:{n}: not a report line")
        if row["id"] in out:
            raise ValueError(f"{path}:{n}: case {row['id']} reported twice")
        failure = None
        if row["outcome"] == "fail":
            failure = failure_signature(row.get("detail") or "")
            if not failure:
                raise ValueError(f"{path}:{n}: a failed case without its failure")
        out[row["id"]] = (row["outcome"], failure)
    if not out:
        raise ValueError(f"{path}: no case in the report")
    if require is not None and set(out) != require:
        missing, extra = sorted(require - set(out)), sorted(set(out) - require)
        raise ValueError(f"{path}: does not cover the published cases (missing {missing}, unknown {extra})")
    return out


def _show(v: tuple[str, str | None] | None) -> str:
    if v is None:
        return "missing"
    return v[0] if v[1] is None else f"{v[0]} at {v[1]}"


def compare(left: dict, right: dict) -> list[Difference]:
    """Every case whose verdict or first failure differs, a case one report lacks included, sorted by id."""
    return [Difference(i, _show(left.get(i)), _show(right.get(i)))
            for i in sorted(set(left) | set(right)) if left.get(i) != right.get(i)]


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--driver", help="module:factory returning an ObservationDriver; 'facade' for the facade")
    p.add_argument("--report", type=pathlib.Path, help="where to write the JSON lines report")
    p.add_argument("--case", action="append", default=[], help="replay only this case id (repeatable)")
    p.add_argument("--compare", nargs=2, type=pathlib.Path, metavar=("LEFT", "RIGHT"),
                   help="compare two reports of every published case; exit 1 when any differs, 2 when one is unusable")
    p.add_argument("--stream-bound-s", type=float, default=3.0, help="the longest one event stream read waits")
    p.add_argument("--revocation-settle-s", type=float, default=0.3, help="how long to wait after end-session")
    args = p.parse_args(argv)
    if args.compare:
        ids = published_ids()
        try:
            diffs = compare(read_report(args.compare[0], require=ids), read_report(args.compare[1], require=ids))
        except ValueError as e:
            print(f"compare: {e}", file=sys.stderr)
            return 2
        for d in diffs:
            print(json.dumps({"id": d.id, "left": d.left, "right": d.right}))
        print(json.dumps({"differences": len(diffs)}))
        return 1 if diffs else 0
    if not args.driver or not args.report:
        p.error("--driver and --report are required unless --compare is given")
    driver: ObservationDriver = FacadeDriver() if args.driver == "facade" else load_driver(args.driver)
    report = asyncio.run(replay_all(driver, set(args.case) or None, stream_bound_s=args.stream_bound_s,
                                    revocation_settle_s=args.revocation_settle_s))
    args.report.write_text("\n".join(report.lines()) + "\n", encoding="utf-8")
    print(json.dumps(report.summary()))
    return 1 if report.summary()["fail"] else 0


if __name__ == "__main__":
    sys.exit(main())
