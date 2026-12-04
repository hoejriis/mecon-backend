"""The hello the Connector uploads after a serial DFU comes only from a hello read on the reopened application
port, in the device's current boot; and every uploaded hello is logged with its firmware version and epoch."""

import json

from fakes.fake_bootloader import FakeBootloader
from hold_rig import HoldRig
from test_dfu import armed, frames, mk, reset_into_bootloader  # noqa: F401  (mk is a fixture)

OLD, NEW = "0.3.22", "0.3.23"
NODE_KEY = "ab" * 32


def hello(fw, epoch=1, **extra):
    """A hello result with the keys a public-firmware device returns (console and Companion alike)."""
    return {"interface": "mecon-device", "device_id": "0123456789abcdef", "node_key": NODE_KEY, "device_id_sig": "SIG0",
            "role": "repeater", "hardware": "synthetic-board", "firmware": fw, "variant": "synthetic", "upstream": "v1.18.0",
            "epoch": epoch, "channel_nonce": "00" * 8, "capabilities": ["hello"], "limits": {"max_request": 2048}, **extra}


def log_lines(r, event):
    return [d for d in (json.loads(x) for x in r.logbuf.getvalue().splitlines() if x.startswith("{")) if d["event"] == event]


def uploaded_versions(conn):
    return [f["hello"]["firmware"] for f in frames(conn, "iface_hello")]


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
    assert r.bridge._hello["firmware"] == NEW
    r.settle()
    assert [f["hello"].get("capabilities") for f in frames(conn, "iface_hello")] == [["c"]]


def test_the_hello_log_line_carries_version_and_epoch_and_no_secret(mk):
    r = mk()
    r.dev.hello_result = hello(NEW, capabilities=["status.get"], sig="SIGSECRET", usig="USIGSECRET", pubkey="PUBSECRET")
    r.dev.epoch = 7
    r.up()
    (line,) = log_lines(r, "hello_uploaded")
    assert line["level"] == "info"
    assert set(line) == {"ts", "level", "event", "firmware", "firmware_source", "epoch", "epoch_source", "source"}
    assert (line["firmware"], line["firmware_source"], line["epoch"], line["source"]) == (NEW, "firmware", 7, "socket_open")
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


def console_line(tmp_path, hello_result, epoch=1, mode="console"):
    r = HoldRig(tmp_path, mode=mode)
    r.dev.hello_result = hello_result
    r.dev.epoch = epoch
    r.up()
    (line,) = log_lines(r, "hello_uploaded")
    return r, line


def test_a_console_hello_logs_its_firmware_and_the_source(tmp_path):
    r, line = console_line(tmp_path, hello(NEW, sig="SIGSECRET", usig="USIGSECRET", pubkey="PUBSECRET"))
    assert (line["firmware"], line["firmware_source"]) == (NEW, "firmware")
    assert set(line) == {"ts", "level", "event", "firmware", "firmware_source", "epoch", "epoch_source", "source"}
    for secret in (NODE_KEY, "SIGSECRET", "USIGSECRET", "PUBSECRET", "SIG0"):
        assert secret not in r.logbuf.getvalue()


def test_a_companion_hello_logs_its_firmware_too(tmp_path):
    _, line = console_line(tmp_path, hello(NEW), mode="companion")
    assert (line["firmware"], line["firmware_source"]) == (NEW, "firmware")


def test_other_version_like_keys_are_not_read(tmp_path):
    h = hello(NEW)
    del h["firmware"]
    _, line = console_line(tmp_path, {**h, "version": OLD, "firmware_version": OLD, "mecon_firmware_version": OLD, "upstream": OLD})
    assert line["firmware"] is None and line["firmware_source"] == "none"


def test_a_console_hello_without_a_firmware_says_none_explicitly(tmp_path):
    h = hello(NEW, sig="SIGSECRET", usig="USIGSECRET")
    del h["firmware"]
    r, line = console_line(tmp_path, h)
    assert line["firmware"] is None and line["firmware_source"] == "none"
    for secret in (NODE_KEY, "SIGSECRET", "USIGSECRET", "U1lOVEhFVElD"):
        assert secret not in r.logbuf.getvalue()


def test_a_firmware_that_is_not_a_version_label_is_invalid_and_never_logged(tmp_path):
    bads = (7, "", "x" * 65, ["0.3.23"], "v1\nINJECT", "v1\rX", "v 1", 'v1"x', "v1\x00", "é1", "v1/2", {"a": 1})
    for n, bad in enumerate(bads):
        sub = tmp_path / f"d{n}"
        sub.mkdir()
        r, line = console_line(sub, hello(bad))
        assert line["firmware"] is None and line["firmware_source"] == "invalid", bad
        if isinstance(bad, str) and len(bad) > 1:
            assert bad not in r.logbuf.getvalue()


def test_a_firmware_of_64_characters_and_the_real_form_are_accepted(tmp_path):
    for n, ok in enumerate(("v1.18.0-mecon.0.3.25", "a" * 64, "0.3.23+build_1")):
        sub = tmp_path / f"o{n}"
        sub.mkdir()
        _, line = console_line(sub, hello(ok))
        assert (line["firmware"], line["firmware_source"]) == (ok, "firmware")


def test_a_null_firmware_is_none_not_invalid(tmp_path):
    _, line = console_line(tmp_path, hello(None))
    assert line["firmware"] is None and line["firmware_source"] == "none"


def test_the_hello_own_epoch_is_logged_when_the_frame_carries_none(tmp_path):
    _, line = console_line(tmp_path, hello(NEW, epoch=5), epoch=None)
    assert (line["epoch"], line["epoch_source"]) == (5, "hello")


def test_the_frame_epoch_wins_over_the_hello_own(tmp_path):
    _, line = console_line(tmp_path, hello(NEW, epoch=5), epoch=9)
    assert (line["epoch"], line["epoch_source"]) == (9, "frame")


def test_a_bad_hello_epoch_is_invalid_and_an_absent_one_is_none(tmp_path):
    for n, (bad, src) in enumerate(((True, "invalid"), (-1, "invalid"), ("3", "invalid"), (2**32, "invalid"), (1.5, "invalid"),
                                    (None, "none"))):
        sub = tmp_path / f"e{n}"
        sub.mkdir()
        _, line = console_line(sub, hello(NEW, epoch=bad), epoch=None)
        assert line["epoch"] is None and line["epoch_source"] == src, bad
    sub = tmp_path / "eabsent"
    sub.mkdir()
    h = hello(NEW)
    del h["epoch"]
    _, line = console_line(sub, h, epoch=None)
    assert line["epoch"] is None and line["epoch_source"] == "none"
    sub = tmp_path / "emax"
    sub.mkdir()
    _, line = console_line(sub, hello(NEW, epoch=2**32 - 1), epoch=None)
    assert (line["epoch"], line["epoch_source"]) == (2**32 - 1, "hello")


def test_the_uploaded_hello_is_the_device_hello_unchanged(tmp_path):
    r = HoldRig(tmp_path, mode="console")
    r.dev.hello_result = hello(NEW)
    conn = r.up()
    assert [f["hello"] for f in frames(conn, "iface_hello")] == [r.dev.hello_result]
