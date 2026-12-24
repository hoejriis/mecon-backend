#!/usr/bin/env python3
"""Mutation check for the coverage ingester's dedup, acknowledgement, consent and bound rules.

Each mutant breaks one rule in the source; the tests must then fail. A control run of the unmutated tree comes first
and must pass, so a failure is never a broken invocation. Each edit must match its text exactly once; the file is
compared with its backup to prove the edit changed it, and restored afterwards (and compared again) whatever happens.
Run from coverage/:   python3 scripts/mutation.py [mutant ids...]
MUTATION_BASE=<commit> runs only the mutants on lines changed since that commit (see scripts/mutation_select.py); a
change to this script, the tests or the contract fixtures selects every mutant. --count prints the number selected (and
writes count=<n> to $GITHUB_OUTPUT) without running anything; with nothing selected the run exits 0 at once.
"""
import filecmp
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
SRC = ROOT / "src" / "mecon_coverage"

sys.path.insert(0, str(ROOT.parent / "scripts"))
import mutation_select  # noqa: E402  (the selection of the mutants a pull request has to run; standard library only)

# MUTATION_BASE (a commit) restricts the run to the mutants whose edit lies on a line changed since it (a pull request);
# unset, every mutant runs. A change to any path here selects every mutant: this script, the selection, and what the
# mutants' tests run against (the tests, their helpers and fixtures, the pytest configuration).
ALWAYS = ["coverage/scripts/mutation.py",
          "scripts/mutation_select.py",
          "coverage/tests/",
          "coverage/pyproject.toml",
          "contracts/coverage-ingestion/",
          "contracts/coverage-ingestion-reference.mjs",
          "contracts/validate-coverage-ingestion.mjs"]


def spans(m):
    """The (repository path, text to replace) of each edit of a mutant, for the selection."""
    return [(mutation_select.repo_path(SRC / (e[2] if len(e) > 2 else m[2])), e[0]) for e in m[3]]

MUTANTS = [
    # ---- stable dedup ----
    ("d1", "a stored identifier is not looked up (a resend is inserted again)", "store.py",
     [('        if have is not None:\n            day, old, _ = have\n', '        if False:\n            day, old, _ = have\n')]),
    ("d2", "the same content again is answered accepted", "store.py",
     [('            if old == new:\n                return DUPLICATE', '            if old == new:\n                return ACCEPTED')]),
    ("d3", "a conflict keeps the larger digest", "store.py",
     [('            if new < old:  # the smaller digest wins', '            if new > old:  # the smaller digest wins')]),
    ("d4", "a conflict is answered accepted", "store.py",
     [('                self._after.append(lambda: self._index(oid, today, new))\n            return DUPLICATE', '                self._after.append(lambda: self._index(oid, today, new))\n            return ACCEPTED')]),
    ("d5", "a conflict replaces the record whatever its digest", "store.py",
     [('            if new < old:  # the smaller digest wins', '            if True:  # the smaller digest wins')]),
    ("d6", "the source is left out of the derived identifier", "items.py",
     [('"coverage-adapter-v1", source_id, t,', '"coverage-adapter-v1", "", t,')]),
    ("d7", "a coordinate tie rounds up", "canon.py",
     [('    s = "%.6f" % float(x)', '    s = "%.6f" % (float(x) + (1e-12 if x >= 0 else -1e-12))')]),
    ("d8", "the digest depends on key order", "canon.py",
     [("    return hashlib.sha256(canonical(record).encode", "    return hashlib.sha256(dumps(record).encode")]),
    ("d9", "a stored record appends no event", "store.py",
     [('                   (oid, sid, rec["captured_at"], new, dumps(rec)))\n        self._append("observation", rec)\n',
       '                   (oid, sid, rec["captured_at"], new, dumps(rec)))\n')]),
    # ---- durable acknowledgements ----
    ("a1", "a failed request commits what it stored so far", "store.py",
     [('            try:\n                db.execute("ROLLBACK")', '            try:\n                db.execute("COMMIT")')]),
    ("a2", "a failed commit is answered 200 with durable: true", "app.py",
     [("        except StorageUnavailable:\n            return error(503, \"storage_unavailable\", retryable=True, retry_after=P.STORAGE_RETRY_AFTER_S)\n        # the group's",
       "        except StorageUnavailable:\n            outcomes = iter([\"accepted\"] * len(to_store))\n        # the group's")]),
    ("a3", "the answer is sent without a commit", "store.py",
     [('            db.execute("COMMIT")\n        except BaseException as e:', '            pass\n        except BaseException as e:')]),
    ("a4", "a 429 stores the batch", "app.py",
     [("        if not self.admission.enter():\n", "        if not self.admission.enter():\n            await self._commit(items, granted, judge)\n")]),
    ("a5", "a failed begin is not storage unavailable", "store.py",
     [('            db.execute("BEGIN IMMEDIATE")\n        except sqlite3.Error as e:\n            raise StorageUnavailable(str(e)) from e\n', '            db.execute("BEGIN IMMEDIATE")\n        except sqlite3.Error as e:\n            pass\n')]),
    ("a6", "the admission slot is not given back", "app.py",
     [("        finally:\n            self.admission.leave()", "        finally:\n            pass")]),
    # ---- credential and consent ----
    ("c1", "consent is not checked", "authority.py",
     [('    if not consent:\n        return Denied(403, "consent_required")', '    if False:\n        return Denied(403, "consent_required")')]),
    ("c2", "withdrawn consent is not checked", "authority.py",
     [('    if consent is not None and "withdrawn_at" in consent:', "    if False:")]),
    ("c3", "a revoked credential is accepted", "authority.py",
     [('    if credential.get("revoked"):', "    if False:")]),
    ("c4", "the credential kind is not checked", "authority.py",
     [('    if credential.get("kind") != kind:', "    if False:")]),
    ("c7", "a credential with no Deployment is taken as this Deployment's", "authority.py",
     [('    if not credential or not credential.get("deployment_id") or credential["deployment_id"] != deployment_id:',
       '    if not credential or credential.get("deployment_id", deployment_id) != deployment_id:')]),
    ("c5", "the contact key is kept without opt-in (compatibility route)", "items.py",
     [("    if contact_opt_in and _fm(_CONTACT, contact):", "    if _fm(_CONTACT, contact):")]),
    ("c6", "the contact prefix is kept without opt-in (native route)", "items.py",
     [('    if "contact_prefix" in own and contact_opt_in is not True:', "    if False:")]),
    # ---- bounds ----
    ("b1", "a batch at the bound is refused", "app.py",
     [("        if len(items) > bound:", "        if len(items) >= bound:")]),
    ("b2", "a body at the byte bound is refused", "app.py",
     [("        if len(buf) > limit:", "        if len(buf) >= limit:"),
      ("int(declared) > limit", "int(declared) >= limit")]),
    ("b3", "the byte bound is not enforced", "app.py",
     [("        if len(buf) > limit:", "        if False:"),
      ("int(declared) > limit", "False")]),
    ("b4", "retention is not capped at 365 days", "params.py",
     [("    return min(int(setting), MAX_RETENTION_DAYS)", "    return int(setting)")]),
    ("b5", "an expired record is stored", "store.py",
     [('        if rec["captured_at"] < self.retention_cutoff():', "        if False:")]),
    ("b6", "a time too far in the future is accepted", "items.py",
     [("    if ca > now + P.MAX_FUTURE_SKEW_S:", "    if False:"),
      ("    if ts > now + P.MAX_FUTURE_SKEW_S:", "    if False:")]),
    # ---- federation catch-up ----
    ("f1", "catch-up is served without a peer credential (isolation)", "app.py",
     [("        if isinstance(granted, Denied):\n            return denied(granted)\n        try:\n            limit",
       "        if False:\n            return denied(granted)\n        try:\n            limit")]),
    ("f2", "a peer credential of another Deployment may read", "authority.py",
     [('    # A credential this directory cannot place', '    if kind == "peer" and credential:\n        return Granted(source_id="", contact_opt_in=False)\n    # A credential this directory cannot place')]),
    ("f3", "a deletion leaves no tombstone", "store.py",
     [('        self._guards.execute("INSERT OR IGNORE INTO tombstones (observation_id, known_at) VALUES (?,?)", (oid, at))\n', '')]),
    ('f4', "a tombstoned identifier is stored again", "store.py",
     [('        if oid and g.execute("SELECT 1 FROM tombstones WHERE observation_id=?", (oid,)).fetchone():\n            return "tombstoned"\n', '        if oid and g.execute("SELECT 1 FROM tombstones WHERE observation_id=?", (oid,)).fetchone():\n            pass\n')]),
    ("f5", "a retired source's record is stored again", "store.py",
     [('            return "source_retired"\n        if oid and g.execute', '            pass\n        if oid and g.execute')]),
    ("f6", "a retirement keeps the source's records", "store.py",
     [('            db.execute("DELETE FROM observations WHERE source_id=?", (sid,))\n', '')]),
    ("f7", "catch-up sends a record past retention", "store.py",
     [('                    if have is None or have[2] < cutoff or self._guarded(oid, sid):', '                    if have is None or self._guarded(oid, sid):')]),
    ("f8", "catch-up sends a superseded record", "store.py",
     [('                        continue  # superseded by a later write', '                        pass  # superseded by a later write')]),
    ("f9", "a cursor from another epoch is accepted", "store.py",
     [('        if epoch != self.epoch():\n            return False\n', '')]),
    ("f10", "compaction keeps the epoch", "store.py",
     [('        db, today, new_epoch = self._db, self._tx_day, self.epoch() + 1', '        db, today, new_epoch = self._db, self._tx_day, self.epoch()')]),
    ("f11", "a page holds one event more than asked", "store.py",
     [("            if len(events) >= limit:", "            if len(events) > limit:")]),
    ("f12", "has_more is never true", "store.py",
     [('                    more = True\n                    break', '                    more = False\n                    break')]),
    ("f13", "an expired cursor is not dropped by the reader", "federation.py",
     [('and body.get("code") == "cursor_expired" and cursor is not None:', 'and body.get("code") == "cursor_expired" and False:')]),
    ("f14", "a page is applied without saving the cursor", "federation.py",
     [('            tx.set_meta(key, body["next_cursor"])\n', "")]),
    ("f15", "a malformed page is applied", "federation.py",
     [("            _check_page(body)\n", "            pass\n")]),
    ("f16", "a page limit over 500 is allowed", "params.py",
     [("CATCHUP_MAX_LIMIT = 500", "CATCHUP_MAX_LIMIT = 501")]),
    ("f17", "tombstones are forgotten at retention, not retention plus 30 days", "store.py",
     [('        cut = self.clock() - (self.retention_days + P.TOMBSTONE_EXTRA_DAYS) * DAY_S', '        cut = self.clock() - self.retention_days * DAY_S')]),
    ("f18", "tombstones are never forgotten", "store.py",
     [('        self._guards.execute("DELETE FROM tombstones WHERE known_at < ?", (cut,))\n', '')]),
    # ---- read access and credential scope ----
    ("r1", "an Instance Admin reads raw records", "access.py",
     [('        if role == "user" and reader.get("user") is not None', '        if role == "instance_admin":\n            out.append(rec)\n        elif role == "user" and reader.get("user") is not None')]),
    ("r2", "a fleet owner reads records in full", "access.py",
     [("            out.append(coarsen(rec))", "            out.append(rec)")]),
    ("r3", "the fleet view keeps the altitude", "access.py",
     [('    hidden = ("altitude", ', '    hidden = (')]),
    ("r4", "the fleet view keeps the contact key", "access.py",
     [('"contact_prefix", "observation_id"', '"observation_id"')]),
    ("r5", "the fleet view keeps the observation identifier", "access.py",
     [('"observation_id", "source_id", "captured_at")', '"source_id", "captured_at")')]),
    ("r6", "the fleet view keeps the source identifier", "access.py",
     [('"source_id", "captured_at")', '"captured_at")')]),
    ("r7", "the fleet view keeps the exact time", "access.py",
     [('    out["captured_at"] = (rec["captured_at"] // P.COARSE_TIME_S) * P.COARSE_TIME_S', '    out["captured_at"] = rec["captured_at"]')]),
    ("r8", "the fleet view rounds to four decimals", "params.py",
     [("COARSE_DECIMALS = 3", "COARSE_DECIMALS = 4")]),
    ("r9", "the fleet view comes in identifier order", "access.py",
     [('    if role == "fleet_owner":\n        # Ordered', '    if False:\n        # Ordered')]),
    ("r10", "the fleet view is ordered by the exact time", "access.py",
     [('        out.sort(key=lambda r: _utf16(canonical([r["captured_at"],', '        out.sort(key=lambda r: _utf16(canonical([r.get("_t", 0),'),
      ('            out.append(coarsen(rec))', '            out.append({**coarsen(rec), "_t": rec["captured_at"]})')]),
    ("r11", "a user reads another owner's records", "access.py",
     [('reader.get("user") == src.get("owner_user"):', 'True:')]),
    ("r12", "a reader with no user matches a source with no owner", "access.py",
     [('        if role == "user" and reader.get("user") is not None and ', '        if role == "user" and ')]),
    ("r13", "a fleet owner reads another fleet", "access.py",
     [('src.get("fleet_id") is not None and reader.get("fleet_id") == src["fleet_id"]:', 'src.get("fleet_id") is not None:')]),
    ("m1", "a user may create a credential for another user's source", "access.py",
     [('and actor.get("user") is not None and source.get("owner_user") == actor["user"]', '')]),
    ("m2", "a user may create a credential for a fleet source they own", "access.py",
     [('        return source.get("scope") == "user" and actor.get("user")', '        return actor.get("user")')]),
    ("m3", "a fleet owner may create a credential for another fleet", "access.py",
     [('                and source.get("fleet_id") == actor.get("fleet_id"))', '                )')]),
    ("m4", "any other role may create a credential", "access.py",
     [("                and source.get(\"fleet_id\") == actor.get(\"fleet_id\"))\n    return False", "                and source.get(\"fleet_id\") == actor.get(\"fleet_id\"))\n    return True")]),
    ("m5", "a fleet owner with no fleet matches a source with no fleet", "access.py",
     [('        return (source.get("scope") == "fleet" and source.get("fleet_id") is not None\n', '        return (source.get("scope") == "fleet"\n')]),
    ("m6", "a user with no name matches a source with no owner", "access.py",
     [('and actor.get("user") is not None and source.get("owner_user") == actor["user"]', 'and source.get("owner_user") == actor.get("user")')]),
    # ---- group commit ----
    ("g1", "every request is written on its own", "group.py",
     [("            while self._queue and (not group or n + len(self._queue[0].records) <= self.max_items):",
       "            while self._queue and not group:")]),
    ("g2", "requests are answered before the group's commit", "group.py",
     [("                outcomes = [[tx.store(r) for r in j.records] for j in group]\n",
       "                outcomes = [[tx.store(r) for r in j.records] for j in group]\n                for j, o in zip(group, outcomes):\n                    j.future.set_result(o)\n")]),
    ("g3", "a failed group write fails only the first request", "group.py",
     [("            for j in group:\n                if not j.future.done():\n                    j.future.set_exception(StorageUnavailable(str(e)))",
       "            for k, j in enumerate(group):\n                if not j.future.done():\n                    j.future.set_exception(StorageUnavailable(str(e))) if k == 0 else j.future.set_result([\"accepted\"] * len(j.records))")]),
    ("g4", "the last request to join wins an identifier", "group.py",
     [("                outcomes = [[tx.store(r) for r in j.records] for j in group]\n",
       "                outcomes = [[tx.store(r) for r in j.records] for j in reversed(group)][::-1]\n")]),
    ("g5", "a linger over one second is allowed", "group.py",
     [("MAX_LINGER_S = 1.0", "MAX_LINGER_S = 2.0")]),
    ("g6", "a full group waits out the linger", "group.py",
     [("        if self._queued_items >= self.max_items:\n            self._full.set()\n", "")]),
    ("g7", "a group may hold more than its item bound", "group.py",
     [("(not group or n + len(self._queue[0].records) <= self.max_items)", "True")]),
    ("g8", "a failed writer leaves its requests waiting", "group.py",
     [("        try:\n            await self._drain()\n        except BaseException as e:", "        try:\n            await self._drain()\n        except GeneratorExit as e:")]),
    # ---- time-split files (Issue #353) ----
    ('t1', 'a stale index entry is believed without looking in its file', 'store.py',
     [('        if hint:\n            look(hint[0])\n', '        if hint:\n            found[hint[0]] = (hint[0], self._ids.execute("SELECT digest FROM ids WHERE observation_id=?", (oid,)).fetchone()[0], 0)\n')]),
    ('t2', 'the sweep skips an unfinished replacement', 'store.py',
     [('                    work[("replace", oid, day)] = partial(self._finish_replace, day, oid, old_day, dig)\n', '                    pass\n')]),
    ('t3', 'the sweep does not finish a tombstone (its guard stays missing)', 'store.py',
     [('                    work[("tombstone", oid)] = partial(self._finish_tombstone, day, oid, at)\n', '                    pass\n')]),
    ('t4', 'the probe starts at day(captured_at), not 300 s before it', 'store.py',
     [('(captured_at - P.MAX_FUTURE_SKEW_S) // DAY_S', 'captured_at // DAY_S')]),
    ('t5', 'the tombstone guard is written before its event commits', 'store.py',
     [('        db, today, now = self._db, self._tx_day, self.clock()\n        self._append_guard("tombstone", oid, None)\n', '        db, today, now = self._db, self._tx_day, self.clock()\n        self._guards.execute("INSERT OR IGNORE INTO tombstones (observation_id, known_at) VALUES (?,?)", (oid, now))\n        self._append_guard("tombstone", oid, None)\n')]),
    ('t6', "the sweep reads only today's file", 'store.py',
     [('        for day in self.existing_days():\n            db = self._day(day)\n            rows = db.execute("SELECT kind', '        for day in [d for d in self.existing_days() if d == self.today()]:\n            db = self._day(day)\n            rows = db.execute("SELECT kind')]),
    ('t7', "a day file is deleted while a live guard's event is in it", 'store.py',
     [('                    live_guard = True\n', '                    live_guard = False\n')]),
    ('t8', 'a day file is deleted while it holds a record inside retention', 'store.py',
     [('            if db.execute("SELECT 1 FROM observations WHERE captured_at >= ? LIMIT 1", (cutoff,)).fetchone():\n                continue\n', '')]),
    ('t9', 'a cursor into a deleted day file is accepted', 'store.py',
     [('        return any(self._day(d).execute("SELECT 1 FROM events WHERE seq=?", (position,)).fetchone()', '        return True or any(self._day(d).execute("SELECT 1 FROM events WHERE seq=?", (position,)).fetchone()')]),
    ('t10', 'a replacement in an older file writes no pending row', 'store.py',
     [('                    db.execute("INSERT INTO pending_delete (kind, observation_id, old_day, digest, at) "\n                               "VALUES (\'replace\', ?, ?, ?, ?)", (oid, day, new, self.clock()))\n', '')]),
    ('t11', "an unfinished replacement's newer file is not looked at", 'store.py',
     [('        for day in self._replacing.get(oid, ()):\n            look(day)\n', '')]),
    ('t12', 'the index is written before the day file commits', 'store.py',
     [('        self._append("observation", rec)\n        self._after.append(lambda: self._index(oid, today, new))\n        return ACCEPTED', '        self._append("observation", rec)\n        self._index(oid, today, new)\n        return ACCEPTED')]),
    ('t13', "an interrupted compaction's epoch is not finished by the sweep", 'store.py',
     [('            if e and int(e[0]) > self.epoch():', '            if False:')]),
    ('t14', 'the sweep does not finish a retirement', 'store.py',
     [('                    work[("retire", sid)] = partial(self._finish_retire, day, sid, at)\n', '                    pass\n')]),
    # ---- scheduled store work (slice 5) ----
    ('s1', 'an unfinished tombstone does not guard its identifier', 'store.py',
     [('        if oid and (("tombstone", oid) in self._unfinished or ("tombstone", oid) in self._tx_unfinished):', '        if oid and (("tombstone", oid) in self._tx_unfinished):')]),
    ('s2', 'an unfinished retirement does not guard its source', 'store.py',
     [('        if sid and (("retire", sid) in self._unfinished or ("retire", sid) in self._tx_unfinished):', '        if sid and (("retire", sid) in self._tx_unfinished):')]),
    ('s3', 'a commit does not first finish unfinished follow-ups', 'store.py',
     [('        if self._unfinished:\n            self.finish_pending()', '        if False:\n            self.finish_pending()')]),
    ('s4', 'a follow-up that fails is forgotten', 'store.py',
     [('            except sqlite3.Error:\n                continue  # durable already; it stays unfinished and is tried again\n', '            except sqlite3.Error:\n                pass\n')]),
    ('s5', 'a maintenance pass does not finish unfinished follow-ups', 'maintenance.py',
     [('        unfinished = s.finish_pending()', '        unfinished = len(s._unfinished)')]),
    ('s6', 'a pass expires files before it prunes guards', 'maintenance.py',
     [('        s.prune()\n        expired = s.expire_files()\n', '        expired = s.expire_files()\n        s.prune()\n')]),
    ('s7', 'a log below the event floor is compacted', 'maintenance.py',
     [('        if events < self.compact_min_events:\n            return False\n', '')]),
    ('s8', 'a mostly live log is compacted', 'maintenance.py',
     [('        return events - self.store.live_count() > self.compact_dead_share * events', '        return True')]),
    ('s9', 'the startup sweep does not keep what it could not finish', 'store.py',
     [('            self._register(work)\n', '            self._unfinished.update(work)\n            self._run_unfinished(list(work))\n            for k in work:\n                self._unfinished.pop(k, None)\n')]),
    ('s10', 'the app never starts its maintenance passes', 'app.py',
     [('        task = asyncio.create_task(maintenance.run()) if maintenance else None', '        task = None')]),
    ('s11', 'a failed pass stops the schedule', 'maintenance.py',
     [('            except Exception as e:  # never only database errors: any escape would end the task silently', '            except GeneratorExit as e:  # never only database errors: any escape would end the task silently')]),
    ('s12', "an unfinished replacement's newer file is forgotten after a failed follow-up", 'store.py',
     [('                self._replacing.setdefault(key[1], set()).add(key[2])\n', '                pass\n')]),
    ('s13', 'only database errors are caught, so any other error ends the schedule', 'maintenance.py',
     [('            except Exception as e:  # never only database errors: any escape would end the task silently', '            except (ArithmeticError, __import__("sqlite3").Error) as e:')]),
    ('s14', 'a failed pass is not counted', 'maintenance.py',
     [('                self.failed_passes += 1\n', '')]),
    # ---- the runnable service (slice 6) ----
    ('e1', 'the service runs with no authority named', 'server.py',
     [('    if not named:\n        raise ConfigError("no authority_file or core_database: the service stays off")\n', '    if not named:\n        named = ["authority_file"]\n')]),
    ('e8', 'two authorities are accepted together', 'server.py',
     [('    if len(named) > 1:\n        raise ConfigError', '    if False:\n        raise ConfigError')]),
    ('e9', 'a deployment id is not required with the core\'s database', 'server.py',
     [('    if named[0] == "core_database" and (not isinstance(cfg.get("deployment_id"), str) or not cfg["deployment_id"]):', '    if False:')]),
    ('e2', 'a change to the authority file is not read again (a revocation waits for a restart)', 'fileauthority.py',
     [('        if seen == self._seen:\n            return\n', '        if self._seen is not None:\n            return\n')]),
    ('e3', 'a broken authority file keeps the last good credentials', 'fileauthority.py',
     [('        except (OSError, ValueError) as e:  # json.JSONDecodeError is a ValueError\n            self._ok = False\n', '        except (OSError, ValueError) as e:  # json.JSONDecodeError is a ValueError\n            pass\n')]),
    ('e4', 'the credential tool stores the token itself', 'credentials.py',
     [('        entry = {"sha256": token_hash(token), "kind": a.kind, "revoked": False}', '        entry = {"sha256": token_hash(token), "token": token, "kind": a.kind, "revoked": False}')]),
    ('e5', 'an unknown config key is accepted', 'server.py',
     [('    if unknown:\n        raise ConfigError', '    if False:\n        raise ConfigError')]),
    ('e7', 'an atomic replace of the authority file goes unnoticed', 'fileauthority.py',
     [('        seen = (st.st_ino, st.st_mtime_ns, st.st_size)', '        seen = (0, st.st_mtime_ns, st.st_size)')]),
    ('e6', 'an authority file that cannot be opened keeps the last good credentials', 'fileauthority.py',
     [('            self._ok, self._seen = False, (-1, -1, -1)\n            return\n', '            return\n')]),
    # ---- the core's own records as the authority (Issue: native coverage credentials) ----
    ('ca1', 'consent is not checked: every source reads as consented', 'coreauthority.py',
     [('"consent_record": consent}', '"consent_record": {"source_id": source_id, "granted_by": "x", "granted_at": 1577836800, "notice_version": "n", "scope": "deployment_storage"}}')]),
    ('ca2', 'a withdrawal of consent is not applied', 'coreauthority.py',
     [('            if w_at is not None:\n                consent["withdrawn_at"] = w_at', '            if False:\n                consent["withdrawn_at"] = w_at')]),
    ('ca3', 'a revoked credential is accepted', 'coreauthority.py',
     [('"revoked": bool(revoked)}', '"revoked": False}')]),
    ('ca4', 'a retired source is accepted', 'coreauthority.py',
     [('"retired": bool(retired)', '"retired": False')]),
    ('ca5', 'an expired credential is accepted', 'coreauthority.py',
     [('        if expires_at is not None and self._clock() >= expires_at:', '        if False:')]),
    ('ca6', 'a database that cannot be read is answered 401, not a retryable 503', 'coreauthority.py',
     [('        return Denied(503, "storage_unavailable")', '        return Denied(401, "unauthenticated")')]),
    ('ca7', 'the core\'s file is opened writable', 'coreauthority.py',
     [('"?mode=ro"', '"?mode=rw"'), ('                db.execute("PRAGMA query_only=ON")', '                pass')]),
    ('ca8', 'the sources the core retired lose no records', 'coreauthority.py',
     [('        ids = authority.retired_sources()', '        ids = []')]),
    ('ca9', 'the Deployment named is not the one the credential is judged for', 'coreauthority.py',
     [('credential = {"deployment_id": self.deployment_id,', 'credential = {"deployment_id": "dep_other",')]),
]


# One suite run's limit in seconds. MUTATION_TIMEOUT_S raises it where the runner is slow (a shared runner under load);
# 120 is the floor, so the variable can never lower it.
RUN_TIMEOUT_S = max(120, int(os.environ.get("MUTATION_TIMEOUT_S") or 0))


def run_tests():
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    try:
        p = subprocess.run([sys.executable, "-m", "pytest", "-q", "-x", "-p", "no:cacheprovider"],
                           cwd=ROOT, capture_output=True, text=True, env=env, timeout=RUN_TIMEOUT_S)
    except subprocess.TimeoutExpired:
        return 124, "FAILED (timeout: the suite hung under this mutant)"
    return p.returncode, p.stdout + p.stderr


def main(argv):
    count_only = "--count" in argv
    wanted = set(a for a in argv if a != "--count")
    unknown = wanted - {m[0] for m in MUTANTS}
    if unknown:
        print(f"unknown mutant ids: {sorted(unknown)}")
        return 2
    todo = mutation_select.select([m for m in MUTANTS if not wanted or m[0] in wanted], spans, ALWAYS)
    if count_only:
        mutation_select.report_count(len(todo))
        return 0
    if not todo:
        print("no mutant selected for this run: nothing to try, no control run")
        return 0
    rc, out = run_tests()
    if rc != 0:
        print("control run FAILED; no mutant was tried\n" + out[-3000:])
        return 1
    print("control run passed")
    survived = []
    with tempfile.TemporaryDirectory() as tmp:
        for mid, desc, default_file, edits in todo:
            files = sorted({e[2] if len(e) > 2 else default_file for e in edits})
            backups = {}
            try:
                for f in files:
                    backups[f] = pathlib.Path(tmp) / f"{mid}-{f}"
                    shutil.copy2(SRC / f, backups[f])
                for e in edits:
                    old, new = e[0], e[1]
                    f = e[2] if len(e) > 2 else default_file
                    text = (SRC / f).read_text("utf-8")
                    n = text.count(old)
                    if n != 1:
                        raise SystemExit(f"{mid}: the text to replace occurs {n} times in {f}, expected once")
                    (SRC / f).write_text(text.replace(old, new), "utf-8")
                for f in files:
                    if filecmp.cmp(SRC / f, backups[f], shallow=False):
                        raise SystemExit(f"{mid}: the edit did not change {f}")
                rc, out = run_tests()
            finally:
                for f, b in backups.items():
                    shutil.copy2(b, SRC / f)
                    if not filecmp.cmp(SRC / f, b, shallow=False):
                        raise SystemExit(f"{mid}: {f} was not restored")
            if rc == 0:
                survived.append(mid)
                print(f"SURVIVED {mid}: {desc}")
            else:
                print(f"killed   {mid}: {desc}")
    if survived:
        print(f"{len(survived)} mutant(s) survived: {' '.join(survived)}")
        return 1
    print("every mutant was killed")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
