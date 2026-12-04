"""The hello the Connector uploads after a serial DFU comes only from a hello read on the reopened application
port, in the device's current boot; and every uploaded hello is logged with its firmware version and epoch."""

import json

from fakes.fake_bootloader import FakeBootloader
from hold_rig import HoldRig
from test_dfu import armed, frames, mk, reset_into_bootloader  # noqa: F401  (mk is a fixture)

OLD, NEW = "0.3.22", "0.3.23"
NODE_KEY = "ab" * 32


def hello(fw, **extra):
    return {"v": 1, "name": "synthetic", "node_key": NODE_KEY, "device_id": "0123456789abcdef", "epoch": 1,
            "mecon_firmware_version": fw, **extra}


def log_lines(r, event):
    return [d for d in (json.loads(x) for x in r.logbuf.getvalue().splitlines() if x.startswith("{")) if d["event"] == event]


def uploaded_versions(conn):
    return [f["hello"]["mecon_firmware_version"] for f in frames(conn, "iface_hello")]


def dfu_to_rebooting(r, conn):
    armed(r, conn)
    reset_into_bootloader(r)
    r.boot.appear(FakeBootloader(clock=r.clock))
    r.jump(0.6)
    r.wait(lambda: r.bridge._dfu_phase == "rebooting")


def plug_app(r, fw, epoch=1):
    r.dev = r.opener.plug()
    r.dev.answers_hello = True
    r.dev.epoch = epoch
    r.dev.hello_result = hello(fw)
    return r.dev


def test_a_hello_kept_across_a_reboot_after_the_dfu_is_not_the_one_sent_with_dfu_resumed(mk):
    """The field timeline: the port comes back, its hello is read, the device boots again before the enrolment
    answer is in, and dfu_resumed goes up. The hello read in the boot before must not be the one uploaded."""
    r = mk()
    r.dev.hello_result = hello(OLD)
    conn = r.up()
    assert uploaded_versions(conn) == [OLD]
    dfu_to_rebooting(r, conn)
    dev = plug_app(r, OLD)  # the first boot of the port that came back reports the old version
    answer = dev._answer

    def boots_before_it_answers(rid):  # the device boots again as the enrolment probe arrives
        dev.epoch = 2
        dev.hello_result = hello(NEW)
        dev._answer = answer
        answer(rid)

    dev._answer = boots_before_it_answers
    r.wait(lambda: r.bridge._dfu_phase == "none" and NEW in uploaded_versions(conn))
    r.settle()
    assert uploaded_versions(conn) == [OLD, NEW]  # the old hello of the new link is never sent
    dropped = log_lines(r, "hello_dropped")
    assert [(d["reason"], d["source"], d["firmware"], d["epoch"]) for d in dropped] == [("stale_boot", "dfu_resumed", OLD, 1)]
    assert [d["source"] for d in log_lines(r, "hello_uploaded")][-1] == "fresh_read"
    assert r.m("hold_hello_dropped_total", "stale_boot") == 1


def test_a_hello_from_before_the_dfu_is_never_sent_with_dfu_resumed(mk):
    r = mk()
    r.dev.hello_result = hello(OLD)
    conn = r.up()
    dfu_to_rebooting(r, conn)
    before = len(frames(conn, "iface_hello"))
    b = r.bridge
    assert b._hello is None  # cleared when the application port dropped
    plug_app(r, NEW)
    r.wait(lambda: b._link is not None)  # the port came back; nothing has been read from it yet
    b._hello = hello(OLD)  # a cached hello that survived, as a mistake would leave it
    b._hello_epoch = 1
    b._hello_gen = b._link_gen - 1  # kept from the link before the reopen
    b._hello_stale = False
    b._upload_hello("dfu_resumed")
    assert len(frames(conn, "iface_hello")) == before
    d = log_lines(r, "hello_dropped")
    assert [(x["reason"], x["source"], x["firmware"], x["epoch"]) for x in d] == [
        ("not_read_on_this_link", "dfu_resumed", OLD, 1)]
    assert r.m("hold_hello_dropped_total", "not_read_on_this_link") == 1


def test_dfu_resumed_sends_the_hello_read_on_the_reopened_port(mk):
    r = mk()
    r.dev.hello_result = hello(OLD)
    conn = r.up()
    dfu_to_rebooting(r, conn)
    plug_app(r, NEW, epoch=2)
    r.wait(lambda: r.bridge._dfu_phase == "none" and len(frames(conn, "iface_hello")) == 2)
    assert uploaded_versions(conn) == [OLD, NEW]
    assert log_lines(r, "hello_dropped") == []
    ups = log_lines(r, "hello_uploaded")
    assert [(u["firmware"], u["epoch"]) for u in ups] == [(OLD, 1), (NEW, 2)]
    assert ups[-1]["source"] == "dfu_resumed"


def test_a_paged_hello_does_not_join_pages_of_two_boots(mk):
    r = mk()
    dev = r.dev
    dev.hello_result = hello(OLD)

    def pages(cursor):
        if dev.epoch == 1:
            if cursor == 0:
                return hello(OLD, capabilities=["a"], next=1)
            dev.epoch = 2  # the device boots between the pages
            return hello(NEW, capabilities=["b"])
        return hello(NEW, capabilities=["c"])

    dev.hello_page_fn = pages
    conn = r.up()
    r.wait(lambda: r.bridge._hello is not None and r.bridge._hello.get("capabilities") == ["c"])
    assert r.bridge._hello["mecon_firmware_version"] == NEW
    r.settle()
    assert [f["hello"].get("capabilities") for f in frames(conn, "iface_hello")] == [["c"]]


def test_the_hello_log_line_carries_version_and_epoch_and_no_secret(mk):
    r = mk()
    r.dev.hello_result = hello(NEW, capabilities=["status.get"], sig="SIGSECRET", usig="USIGSECRET", pubkey="PUBSECRET")
    r.dev.epoch = 7
    r.up()
    (line,) = log_lines(r, "hello_uploaded")
    assert line["level"] == "info"
    assert set(line) == {"ts", "level", "event", "firmware", "firmware_source", "epoch", "source"}
    assert (line["firmware"], line["firmware_source"], line["epoch"], line["source"]) == (NEW, "mecon_firmware_version", 7, "socket_open")
    text = r.logbuf.getvalue()
    for secret in (NODE_KEY, "SIGSECRET", "USIGSECRET", "PUBSECRET", "U1lOVEhFVElD"):
        assert secret not in text


def test_a_reboot_first_seen_in_the_hello_answer_closes_the_gate_and_nothing_goes_out_until_it_reopens(mk):
    from test_dfu import req
    r = mk()
    conn = r.up()
    r.wait(lambda: r.bridge._gate_open)
    dev = r.dev
    dev.enrolment = "silent"  # the enrolment probe is not answered: the gate stays closed after it closes
    dev.epoch = 2  # the device rebooted; the first thing the Connector hears of it is its hello answer
    r.bridge._need_hello = True
    r.bridge._next_hello = 0.0
    r.wait(lambda: r.m("hold_hello_total", "reboot") == 1)
    assert not r.bridge._gate_open
    assert r.m("downlink_gate_closes_total", "epoch_changed") == 1
    sent = len(dev.messages)
    req(conn, "q9")
    r.settle()
    assert len(dev.messages) == sent  # nothing is written to the rebooted device
    assert r.m("downlink_closed_total") >= 1


def console_hello(**extra):
    return {"v": 1, "name": "synthetic", "node_key": NODE_KEY, "device_id": "0123456789abcdef", "epoch": 1, **extra}


def console_line(tmp_path, hello_result):
    r = HoldRig(tmp_path, mode="console")
    r.dev.hello_result = hello_result
    r.up()
    (line,) = log_lines(r, "hello_uploaded")
    return r, line


def test_a_console_hello_with_a_version_field_logs_that_version_and_its_source(tmp_path):
    r, line = console_line(tmp_path, console_hello(firmware_version=NEW, sig="SIGSECRET", usig="USIGSECRET", pubkey="PUBSECRET"))
    assert (line["firmware"], line["firmware_source"]) == (NEW, "firmware_version")
    assert set(line) == {"ts", "level", "event", "firmware", "firmware_source", "epoch", "source"}
    for secret in (NODE_KEY, "SIGSECRET", "USIGSECRET", "PUBSECRET"):
        assert secret not in r.logbuf.getvalue()


def test_a_console_hello_with_a_plain_version_field_logs_it(tmp_path):
    _, line = console_line(tmp_path, console_hello(version=NEW))
    assert (line["firmware"], line["firmware_source"]) == (NEW, "version")


def test_the_named_firmware_field_wins_over_the_console_ones(tmp_path):
    _, line = console_line(tmp_path, console_hello(mecon_firmware_version=NEW, version=OLD, firmware_version=OLD))
    assert (line["firmware"], line["firmware_source"]) == (NEW, "mecon_firmware_version")


def test_a_console_hello_without_any_version_says_none_explicitly(tmp_path):
    r, line = console_line(tmp_path, console_hello(sig="SIGSECRET", usig="USIGSECRET"))
    assert line["firmware"] is None and line["firmware_source"] == "none"
    assert set(line) == {"ts", "level", "event", "firmware", "firmware_source", "epoch", "source"}
    for secret in (NODE_KEY, "SIGSECRET", "USIGSECRET", "U1lOVEhFVElD"):
        assert secret not in r.logbuf.getvalue()


def test_a_version_that_is_not_a_short_string_counts_as_none(tmp_path):
    for bad in (7, "", "x" * 65, ["0.3.23"], None):
        sub = tmp_path / f"d{len(repr(bad))}{type(bad).__name__}"
        sub.mkdir()
        _, line = console_line(sub, console_hello(version=bad))
        assert line["firmware"] is None and line["firmware_source"] == "none", bad


def test_the_uploaded_hello_is_the_device_hello_unchanged(tmp_path):
    r = HoldRig(tmp_path, mode="console")
    r.dev.hello_result = console_hello(version=NEW)
    conn = r.up()
    assert [f["hello"] for f in frames(conn, "iface_hello")] == [r.dev.hello_result]
