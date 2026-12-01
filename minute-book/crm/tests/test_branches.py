"""if/else branches, the compiled step program, idempotency inside branches, and step versioning."""
import json
import unittest

from crm import automations, snapshot
from crm.testing import DAY, HOUR, new_crm

SEND = lambda template: {"action": "send_email", "template": template}  # noqa: E731


def if_else(condition, then, otherwise):
    return {"action": "if_else", "condition": condition, "then": then, "else": otherwise}


def nested(levels, leaf):
    """`levels` if_else steps inside each other, with `leaf` at the bottom of the 'then' side."""
    steps = [leaf]
    for _ in range(levels):
        steps = [if_else({"has_tag": "a"}, steps, [])]
    return steps


class BranchTestCase(unittest.TestCase):
    def setUp(self):
        self.crm, self.clock = new_crm()
        self.crm.db.execute("UPDATE automations SET active = 0")  # only the automations a test installs run

    def install(self, steps, key="flow", reentry="always", validate=True):
        auto = {"key": key, "name": key, "trigger": {"event": "test.go"}, "reentry": reentry, "steps": steps}
        if validate:
            self.assertEqual(snapshot.validate_automation(auto, snapshot.catalog_from_db(self.crm)), [])
        snapshot.upsert_automation(self.crm, auto)
        return auto

    def go(self, email, tags=(), consent=True):
        cid = self.crm.upsert_contact(email, first_name="Kim")
        if consent:
            self.crm.grant_consent(cid, "express", "test")
        for tag in tags:
            self.crm.add_tag(cid, tag)
        self.crm.record_event(cid, "test.go", {})
        return cid

    def sent(self, email=None):
        rows = self.crm.db.execute("SELECT * FROM emails ORDER BY id").fetchall()
        return [r["template_key"] for r in rows if email is None or r["to_email"] == email]

    def enrollment(self, cid, key="flow"):
        return dict(self.crm.db.execute("SELECT * FROM enrollments WHERE contact_id = ? AND automation_key = ? "
                                        "ORDER BY id DESC LIMIT 1", (cid, key)).fetchone())


class CompileTests(unittest.TestCase):
    def test_flat_list_compiles_to_itself(self):
        steps = [SEND("a"), {"action": "wait", "days": 1}, SEND("b")]
        program = automations.compile_steps(steps)
        self.assertEqual([(i.kind, i.path) for i in program], [("step", "0"), ("step", "1"), ("step", "2")])
        self.assertEqual([i.step for i in program], steps)

    def test_branch_layout(self):
        program = automations.compile_steps([SEND("a"), if_else({"has_tag": "x"}, [SEND("b"), SEND("c")], [SEND("d")]),
                                             SEND("e")])
        self.assertEqual([(i.kind, i.path, i.target) for i in program], [
            ("step", "0", None), ("branch", "1", 5), ("step", "1.then.0", None), ("step", "1.then.1", None),
            ("jump", "1.end", 6), ("step", "1.else.0", None), ("step", "2", None)])
        self.assertEqual(automations.compile_steps([]), [])

    def test_empty_branches_and_determinism(self):
        steps = [if_else({"has_tag": "x"}, [], []), if_else({"has_tag": "y"}, [SEND("b")], []), SEND("c")]
        program = automations.compile_steps(steps)
        self.assertEqual([(i.kind, i.path, i.target) for i in program], [
            ("branch", "0", 1), ("branch", "1", 3), ("step", "1.then.0", None), ("step", "2", None)])
        self.assertEqual(program, automations.compile_steps(json.loads(json.dumps(steps))))
        for i, ins in enumerate(program):  # every jump goes forward: a program can't loop
            if ins.target is not None:
                self.assertGreater(ins.target, i)

    def test_actions_list_describes_new_actions(self):
        for action in ("if_else", "send_sms"):
            self.assertTrue(automations.ACTIONS[action])


class BranchRunTests(BranchTestCase):
    def test_then_and_else_pick_different_emails_then_carry_on(self):
        self.install([if_else({"has_tag": "vip"}, [SEND("welcome_1")], [SEND("welcome_2")]), SEND("winback")])
        vip = self.go("vip@example.com", tags=["vip"])
        self.go("plain@example.com")
        self.crm.run_due()
        self.assertEqual(self.sent("vip@example.com"), ["welcome_1", "winback"])
        self.assertEqual(self.sent("plain@example.com"), ["welcome_2", "winback"])
        enr = self.enrollment(vip)
        keys = [r["idempotency_key"] for r in self.crm.db.execute(
            "SELECT idempotency_key FROM emails WHERE contact_id = ? ORDER BY id", (vip,))]
        self.assertEqual(keys, [f"enr{enr['id']}:s0.then.0", f"enr{enr['id']}:s1"])
        self.assertEqual(enr["status"], "completed")

    def test_same_template_in_both_branches_gets_different_keys(self):
        self.install([if_else({"has_tag": "vip"}, [SEND("welcome_1")], [SEND("welcome_1")])])
        a = self.go("a@example.com", tags=["vip"])
        b = self.go("b@example.com")
        self.crm.run_due()
        keys = {r["contact_id"]: r["idempotency_key"] for r in self.crm.db.execute("SELECT * FROM emails")}
        self.assertTrue(keys[a].endswith(":s0.then.0"))
        self.assertTrue(keys[b].endswith(":s0.else.0"))

    def test_empty_branches_just_continue(self):
        self.install([if_else({"has_tag": "vip"}, [], []), if_else({"has_tag": "vip"}, [], [SEND("welcome_2")]),
                      SEND("winback")])
        self.go("vip@example.com", tags=["vip"])
        self.go("plain@example.com")
        self.crm.run_due()
        self.assertEqual(self.sent("vip@example.com"), ["winback"])
        self.assertEqual(self.sent("plain@example.com"), ["welcome_2", "winback"])

    def test_nested_branches_reach_the_right_leaf(self):
        spender = {"field": "fields.total_spent", "gte": 100}
        self.install([if_else({"has_tag": "customer"},
                              [if_else(spender, [SEND("welcome_1")], [SEND("welcome_2")])],
                              [if_else({"not": {"has_tag": "newsletter"}}, [SEND("winback")], [])]),
                      {"action": "add_tag", "tag": "done"}])
        big = self.crm.upsert_contact("big@example.com", fields={"total_spent": 250})
        small = self.crm.upsert_contact("small@example.com", fields={"total_spent": 20})
        for cid in (big, small):
            self.crm.grant_consent(cid, "express", "test")
            self.crm.add_tag(cid, "customer")
            self.crm.record_event(cid, "test.go", {})
        self.go("new@example.com")
        self.go("sub@example.com", tags=["newsletter"])
        self.crm.run_due()
        self.assertEqual(self.sent("big@example.com"), ["welcome_1"])
        self.assertEqual(self.sent("small@example.com"), ["welcome_2"])
        self.assertEqual(self.sent("new@example.com"), ["winback"])
        self.assertEqual(self.sent("sub@example.com"), [])
        for email in ("big@example.com", "small@example.com", "new@example.com", "sub@example.com"):
            self.assertIn("done", self.crm.get_contact(self.crm.find_contact(email))["tags"])  # all carried on

    def test_five_levels_run(self):
        self.install(nested(5, SEND("welcome_1")))
        self.go("deep@example.com", tags=["a"])
        self.crm.run_due()
        self.assertEqual(self.sent(), ["welcome_1"])

    def test_wait_and_exit_inside_a_branch(self):
        self.install([if_else({"has_tag": "vip"},
                              [{"action": "wait", "days": 1},
                               {"action": "exit_if", "condition": {"event_since_enrollment": "order.paid"}},
                               SEND("welcome_1")],
                              [SEND("welcome_2")]),
                      SEND("winback")])
        payer = self.go("payer@example.com", tags=["vip"])
        waiter = self.go("waiter@example.com", tags=["vip"])
        self.crm.run_due()
        self.assertEqual(self.sent("waiter@example.com"), [])  # waiting inside the 'then' part
        self.assertEqual(self.enrollment(waiter)["step"], 2)  # program position after the wait
        self.clock.advance(hours=5)
        self.crm.record_event(payer, "order.paid", {})
        self.clock.advance(hours=19)
        self.crm.run_due()
        self.assertEqual(self.sent("payer@example.com"), [])  # exited inside the branch: nothing after it either
        self.assertEqual(self.enrollment(payer)["status"], "exited")
        self.assertEqual(self.sent("waiter@example.com"), ["welcome_1", "winback"])

    def test_condition_sees_events_since_enrollment(self):
        self.install([{"action": "wait", "hours": 2},
                      if_else({"event_since_enrollment": "order.paid"}, [SEND("welcome_1")], [SEND("welcome_2")])])
        buyer = self.go("buyer@example.com")
        self.go("browser@example.com")
        self.crm.record_event(buyer, "order.paid", {})
        self.clock.advance(hours=2)
        self.crm.run_due()
        self.assertEqual(self.sent("buyer@example.com"), ["welcome_1"])
        self.assertEqual(self.sent("browser@example.com"), ["welcome_2"])

    def test_rerun_after_a_crash_never_double_sends(self):
        self.install([if_else({"has_tag": "vip"}, [SEND("welcome_1")], [SEND("welcome_2")]), SEND("winback")])
        cid = self.go("vip@example.com", tags=["vip"])
        self.crm.run_due()
        before = len(self.crm.provider.sent)
        enr = self.enrollment(cid)
        # Pretend the runner died before saving progress: the whole program runs again from the start.
        self.crm.db.execute("UPDATE enrollments SET status = 'active', step = 0, next_run_at = ? WHERE id = ?",
                            (self.clock(), enr["id"]))
        self.crm.run_due()
        self.assertEqual(len(self.crm.provider.sent), before)
        self.assertEqual(self.sent(), ["welcome_1", "winback"])

    def test_malformed_tree_saved_without_validation_errors_the_enrollment(self):
        self.install(nested(6, SEND("welcome_1")), validate=False)
        cid = self.go("deep@example.com", tags=["a"])
        self.crm.run_due()
        enr = self.enrollment(cid)
        self.assertEqual(enr["status"], "error")
        self.assertIn("nested more than 5", enr["error"])
        self.assertEqual(self.sent(), [])


class VersioningTests(BranchTestCase):
    def test_enrolled_contacts_keep_their_steps_after_an_edit(self):
        old = self.install([{"action": "wait", "days": 1}, SEND("welcome_1")])
        first = self.go("first@example.com")
        self.crm.run_due()  # first is now waiting at program position 1
        new_steps = [if_else({"has_tag": "vip"}, [SEND("winback")], []), {"action": "wait", "days": 1}, SEND("welcome_2")]
        self.install(new_steps)  # edited while first is mid-way
        second = self.go("second@example.com", tags=["vip"])
        self.crm.run_due()
        self.clock.advance(days=1)
        self.crm.run_due()
        self.assertEqual(self.sent("first@example.com"), ["welcome_1"])  # old steps
        self.assertEqual(self.sent("second@example.com"), ["winback", "welcome_2"])  # new steps
        ctx_first = json.loads(self.enrollment(first)["context"])
        ctx_second = json.loads(self.enrollment(second)["context"])
        self.assertEqual(ctx_first["steps"], old["steps"])
        self.assertEqual(ctx_second["steps"], new_steps)
        self.assertNotEqual(ctx_first["steps_version"], ctx_second["steps_version"])
        self.assertEqual(ctx_second["steps_version"], automations.steps_version(new_steps))

    def test_old_enrollments_without_a_copy_use_the_live_steps(self):
        self.install([{"action": "wait", "days": 1}, SEND("welcome_1")])
        cid = self.go("legacy@example.com")
        self.crm.run_due()
        enr = self.enrollment(cid)
        ctx = json.loads(enr["context"])
        del ctx["steps"], ctx["steps_version"]  # what an enrollment made before this change looks like
        self.crm.db.execute("UPDATE enrollments SET context = ? WHERE id = ?", (json.dumps(ctx), enr["id"]))
        self.install([{"action": "wait", "days": 1}, SEND("welcome_2")])
        self.clock.advance(days=1)
        self.crm.run_due()
        self.assertEqual(self.sent(), ["welcome_2"])

    def test_turning_an_automation_off_still_cancels_running_copies(self):
        self.install([{"action": "wait", "days": 1}, SEND("welcome_1")])
        cid = self.go("off@example.com")
        self.crm.run_due()
        self.crm.db.execute("UPDATE automations SET active = 0 WHERE key = 'flow'")
        self.clock.advance(days=1)
        self.crm.run_due()
        self.assertEqual(self.enrollment(cid)["status"], "cancelled")
        self.assertEqual(self.sent(), [])


class BranchValidatorTests(BranchTestCase):
    def errors(self, steps, **extra):
        auto = {"key": "flow", "name": "Flow", "trigger": {"event": "test.go"}, "reentry": "never", "steps": steps,
                **extra}
        return "\n".join(snapshot.validate_automation(auto, snapshot.catalog_from_db(self.crm)))

    def test_good_tree_passes(self):
        self.assertEqual(self.errors(nested(5, SEND("welcome_1"))), "")
        self.assertEqual(self.errors([if_else({"has_tag": "x"}, [], [])]), "")

    def test_known_bad_branches_are_rejected(self):
        cases = [
            (nested(6, SEND("welcome_1")), "nested more than 5"),
            ([{"action": "if_else", "then": [], "else": []}], "steps[0]: condition is missing"),
            ([if_else({"field": "fields.x"}, [], [])], "needs one of"),
            ([if_else({"bogus": 1}, [], [])], "unknown condition"),
            ([{"action": "if_else", "condition": {"has_tag": "x"}, "else": []}], "steps[0].then must be a list"),
            ([{"action": "if_else", "condition": {"has_tag": "x"}, "then": [], "else": {"action": "wait"}}],
             "steps[0].else must be a list"),
            ([if_else({"has_tag": "x"}, [{"action": "teleport"}], [])], "steps[0].then[0]: unknown action 'teleport'"),
            ([if_else({"has_tag": "x"}, [], [SEND("nope")])], "steps[0].else[0]: unknown template 'nope'"),
            ([if_else({"has_tag": "x"}, [{"action": "send_sms", "template": "nope"}], [])], "unknown SMS template"),
            ([if_else({"has_tag": "x"}, ["send_email"], [])], "a step must be an object"),
            ([if_else({"has_tag": "x"}, [if_else({"has_tag": "y"}, [{"action": "wait"}], [])], [])],
             "steps[0].then[0].then[0]: wait needs a positive"),
        ]
        for steps, expected in cases:
            self.assertIn(expected, self.errors(steps), expected)

    def test_known_bad_automation_shapes_are_rejected(self):
        self.assertIn("steps must be a list", self.errors({"action": "wait"}))
        self.assertIn("steps is empty", self.errors([]))
        self.assertIn("trigger must be an object", self.errors([SEND("welcome_1")], trigger="form.submitted"))
        self.assertIn("trigger.event must be", self.errors([SEND("welcome_1")], trigger={"event": ""}))
        self.assertIn("key must be lowercase", self.errors([SEND("welcome_1")], key="Bad Key!"))
        self.assertIn("automation.key is missing", self.errors([SEND("welcome_1")], key=""))
        self.assertIn("must be an object", "\n".join(snapshot.validate_automation(["not", "a", "dict"], {})))

    def test_snapshot_validate_reports_branch_problems(self):
        snap = snapshot.read("ecommerce")
        snap["automations"].append({"key": "bad_branch", "trigger": {"event": "x.y"},
                                    "steps": [if_else({"has_tag": "x"}, [SEND("missing_tpl")], [])]})
        errors = "\n".join(snapshot.validate(snap))
        self.assertIn("automations.bad_branch.steps[0].then[0]: unknown template 'missing_tpl'", errors)


class PublicHelperTests(BranchTestCase):
    def test_catalog_from_db_shape(self):
        crm, _ = new_crm("services-booking")
        catalog = snapshot.catalog_from_db(crm)
        self.assertEqual(set(catalog), {"templates", "sms_templates", "segments", "settings"})
        self.assertEqual(set(catalog["templates"]["booking_reminder"]), {"kind", "subject", "html", "text"})
        self.assertEqual(catalog["sms_templates"]["booking_reminder_sms"]["kind"], "transactional")
        self.assertEqual(catalog["segments"]["open_inquiries"]["rules"]["all"][0], {"has_tag": "inquiry"})
        self.assertEqual(catalog["settings"]["business_name"], "Demo Business (fictional)")

    def test_every_shipped_automation_passes_validate_automation_against_the_db(self):
        for name in ("ecommerce", "services-booking", "lead-gen"):
            crm, _ = new_crm(name)
            catalog = snapshot.catalog_from_db(crm)
            for auto in automations.load(crm, active_only=False):
                self.assertEqual(snapshot.validate_automation(auto, catalog), [], (name, auto["key"]))

    def test_upsert_automation_inserts_then_updates(self):
        auto = {"key": "new_one", "name": "New", "trigger": {"event": "test.go"}, "steps": [SEND("welcome_1")]}
        snapshot.upsert_automation(self.crm, auto)
        snapshot.upsert_automation(self.crm, {**auto, "name": "Renamed", "active": False})
        saved = automations.get(self.crm, "new_one")
        self.assertEqual((saved["name"], saved["active"], saved["reentry"]), ("Renamed", False, "never"))


if __name__ == "__main__":
    unittest.main()
