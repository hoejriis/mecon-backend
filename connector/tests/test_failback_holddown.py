"""The failback hold-down grows when a better broker flaps and starts over once it has been stable."""

from conftest import Rig, make_cfg

HOLD, STABLE = 60.0, 30.0


def make_rig(**backoff):
    b = {"jitter": 0.0, "stable_after_s": STABLE, "hold_down_s": HOLD}
    b.update(backoff)
    return Rig(cfg=make_cfg(brokers=("primary", "backup"), mqtt={"backoff": b}))


def on(rig):
    return rig.bridge.snapshot()["broker_name"]


def run_until(rig, name, max_s=2000, dt=0.5):
    """Seconds of fake time until the bridge is on `name`."""
    t0 = rig.clock()
    while on(rig) != name:
        rig.step(1, dt=dt)
        assert rig.clock() - t0 <= max_s, f"never reached {name}"
    return rig.clock() - t0


def flap_gaps(rig, n):
    """The primary is up but drops each connection at once. Returns the time spent on the backup before each
    return to the primary."""
    gaps = []
    for _ in range(n):
        assert on(rig) == "backup"
        gaps.append(run_until(rig, "primary"))
        rig.transport.drop_session()  # the primary ends the connection before it was stable
        rig.step(2)
        assert on(rig) == "backup"
    return gaps


def start_on_backup(rig):
    rig.net.brokers["primary"].up = False
    rig.step(5)
    assert on(rig) == "backup"
    rig.net.brokers["primary"].up = True


def test_the_hold_down_doubles_under_flapping_up_to_the_cap():
    rig = make_rig()
    start_on_backup(rig)
    gaps = flap_gaps(rig, 6)
    floors = [HOLD, 2 * HOLD, 4 * HOLD, 8 * HOLD, 8 * HOLD, 8 * HOLD]  # base, then doubled per flap, capped at 8x
    for g, floor in zip(gaps, floors):
        assert g >= floor, (gaps, floors)
    assert gaps[1] >= 2 * HOLD and gaps[3] >= 8 * HOLD
    assert gaps[5] < 8 * HOLD + 120  # the cap holds: no growth past 8x (plus probe and backoff slack)


def test_a_cap_of_one_keeps_the_hold_down_fixed():
    rig = make_rig(hold_down_max_factor=1)
    start_on_backup(rig)
    gaps = flap_gaps(rig, 4)
    assert all(HOLD <= g < 2 * HOLD for g in gaps), gaps


def test_the_hold_down_starts_over_after_the_better_broker_was_stable():
    rig = make_rig()
    start_on_backup(rig)
    gaps = flap_gaps(rig, 3)
    assert gaps[2] >= 4 * HOLD
    run_until(rig, "primary")
    rig.step(int((STABLE + 5) / 0.5), dt=0.5)  # stays up past the stability time
    assert on(rig) == "primary"
    rig.transport.drop_session()  # a later, unrelated loss
    rig.step(2)
    assert on(rig) == "backup"
    g = run_until(rig, "primary")
    assert HOLD <= g < 2 * HOLD, g  # back to the base hold-down, not 8x


def test_a_return_that_fails_to_connect_also_grows_the_hold_down():
    from mecon_connector.transport import ConnectResult
    rig = make_rig()
    start_on_backup(rig)
    rig.net.brokers["primary"].accept = "refused"  # the TLS-only probe cannot see this; the real session is refused
    rig.transport.probe = lambda b, t: ConnectResult(True)
    rig.step(int(HOLD * 3 / 0.5), dt=0.5)
    assert rig.net.brokers["primary"].connects >= 2  # the first start plus at least one return that failed
    assert rig.bridge._hold_factor[0] >= 2
    # each return whose probe passed and whose real connection failed is counted, once per such return
    assert rig.metrics.get("broker_failback_refused_after_probe_total") == rig.net.brokers["primary"].connects - 1
    assert rig.metrics.get("broker_failback_refused_after_probe_total") >= 1
    assert on(rig) == "backup"


def test_a_failed_probe_is_not_a_refused_return():
    rig = make_rig()
    rig.net.brokers["primary"].up = False
    rig.step(int(HOLD * 3 / 0.5), dt=0.5)
    assert rig.metrics.get("broker_failback_refused_after_probe_total") == 0
    assert rig.metrics.get("broker_connect_attempts_total", "probe") >= 1
