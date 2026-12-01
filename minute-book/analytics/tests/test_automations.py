"""Automation design: presets, the linter (known-good and known-bad flows), the dry run, Resend's shape."""
import copy
import json

import pytest

from dashboard import automations as au
from dashboard.automations import END, Connection, Flow, Step
from dashboard.resend_api import ResendClient

# Fake Resend template ids (shaped like the UUIDs Resend returns; none of them exist).
TEMPLATE_IDS = {"welcome": "00000000-0000-4000-8000-000000000001", "restock": "00000000-0000-4000-8000-000000000002",
                "abandoned_cart": "00000000-0000-4000-8000-000000000003",
                "post_purchase": "00000000-0000-4000-8000-000000000004",
                "win_back": "00000000-0000-4000-8000-000000000005"}
SEGMENT_IDS = {"lapsed": "00000000-0000-4000-8000-0000000000aa"}
CONNECTION_TYPES = {"default", "condition_met", "condition_not_met", "timeout", "event_received"}


def codes(issues, level=None):
    return {i.code for i in issues if level is None or i.level == level}


def flow(steps, connections, name="Test"):
    return Flow("auto_test", name, "", steps, connections)


def trigger(key="start", event="cart.abandoned"):
    return Step(key, "trigger", {"event_name": event}, "Start")


def email(key, placeholder="welcome"):
    return Step(key, "send_email", {"template": {"local": placeholder}}, key.title())


def delay(key, duration):
    return Step(key, "delay", {"duration": duration}, f"Wait {duration}")


# ---------------------------------------------------------------- presets lint clean (and block when unmapped)

@pytest.mark.parametrize("name", sorted(au.PRESETS))
def test_each_preset_lints_clean_once_templates_are_mapped(name):
    assert au.lint(au.PRESETS[name](), template_map=TEMPLATE_IDS) == []


@pytest.mark.parametrize("name", sorted(au.PRESETS))
def test_each_preset_blocks_while_its_templates_are_unmapped(name):
    preset = au.PRESETS[name]()
    issues = au.lint(preset)
    blocked = {i.step_key for i in issues if i.level == "block" and i.code == "missing_template"}
    assert blocked == {s.key for s in preset.steps if s.type == "send_email"}
    assert codes(issues, "block") == {"missing_template"}       # nothing else is wrong with the presets


def test_a_partly_mapped_template_map_still_blocks_the_missing_one():
    issues = au.lint(au.welcome(), template_map={"welcome": TEMPLATE_IDS["welcome"]})
    assert [(i.code, i.step_key) for i in issues] == [("missing_template", "best_sellers")]


def test_presets_use_opentin_events_and_resend_step_shapes():
    assert [au.events_used(f()) for f in au.PRESETS.values()] == [
        ["contact.subscribed"], ["cart.abandoned", "order.placed"], ["order.placed"], ["customer.lapsed"]]
    cart = {s.key: s for s in au.abandoned_cart().steps}
    assert cart["wait_1_hour"].config == {"duration": "1 hour"}
    assert cart["wait_for_order"].config == {"event_name": "order.placed", "timeout": "23 hours"}
    assert cart["ordered"].config["operator"] == "exists"
    assert cart["reminder"].config == {"template": {"local": "abandoned_cart"}}
    assert au.templates_used(au.welcome()) == ["welcome", "restock"]


# ---------------------------------------------------------------- broken flows are caught

def good_flow():
    return flow([trigger(), email("first"), delay("wait", "1 day"), email("second", "restock")],
                [Connection("start", "first"), Connection("first", "wait"), Connection("wait", "second")])


def test_the_hand_built_control_flow_is_clean():
    assert au.lint(good_flow(), template_map=TEMPLATE_IDS) == []


def test_an_orphan_step_is_caught():
    f = good_flow()
    f.steps.append(email("orphan"))
    issues = au.lint(f, template_map=TEMPLATE_IDS)
    assert [(i.level, i.code, i.step_key) for i in issues] == [("block", "unreachable", "orphan")]


def test_two_triggers_are_caught():
    f = good_flow()
    f.steps.append(trigger("start_2", "order.placed"))
    f.connections.append(Connection("start_2", "first"))
    assert "many_triggers" in codes(au.lint(f, template_map=TEMPLATE_IDS), "block")


def test_no_trigger_is_caught():
    f = flow([email("first")], [])
    assert "no_trigger" in codes(au.lint(f, template_map=TEMPLATE_IDS), "block")


def test_a_cycle_is_caught():
    f = good_flow()
    f.connections.append(Connection("second", "first"))
    issues = au.lint(f, template_map=TEMPLATE_IDS)
    loop = [i for i in issues if i.code == "cycle"]
    assert loop and loop[0].level == "block" and "first -> wait -> second -> first" in loop[0].message


def test_a_condition_needs_both_paths_or_a_deliberate_end():
    f = au.abandoned_cart()
    f.connections = [c for c in f.connections if c.to_key != END]            # drop "ordered? yes: end"
    issues = au.lint(f, template_map=TEMPLATE_IDS)
    assert [(i.code, i.step_key) for i in issues if i.level == "block"] == [("missing_branch", "ordered")]
    f.connections.append(Connection("ordered", END, "yes"))
    assert au.lint(f, template_map=TEMPLATE_IDS) == []


@pytest.mark.parametrize("mutate, code", [
    (lambda f: f.connections.append(Connection("first", "nowhere")), "bad_connection"),
    (lambda f: f.connections.append(Connection("first", "second")), "many_next"),
    (lambda f: f.connections.append(Connection("wait", "first", "yes")), "bad_branch"),
    (lambda f: f.connections.append(Connection("first", "start")), "trigger_has_input"),
    (lambda f: f.steps.append(Step("first", "delay", {"duration": "1 day"})), "duplicate_key"),
    (lambda f: f.steps.append(Step("end", "delay", {"duration": "1 day"})), "reserved_key"),
    (lambda f: f.steps.append(Step("x", "send_sms", {})), "unknown_type"),
    (lambda f: f.steps[2].config.update(duration="soon"), "bad_config"),
    (lambda f: f.steps[2].config.update(duration="31 days"), "bad_config"),
    (lambda f: f.steps[0].config.update(event_name="resend:email.sent"), "bad_config"),
    (lambda f: f.steps[1].config.update(template={}), "missing_template"),
])
def test_known_bad_flows_are_blocked(mutate, code):
    f = good_flow()
    mutate(f)
    assert code in codes(au.lint(f, template_map=TEMPLATE_IDS), "block")


def test_bad_condition_rules_are_blocked():
    f = au.abandoned_cart()
    cond = next(s for s in f.steps if s.key == "ordered")
    for bad in ({"type": "rule", "field": "order.placed", "operator": "exists"},        # no namespace
                {"type": "rule", "field": "event.total", "operator": "bigger", "value": 1},
                {"type": "rule", "field": "event.total", "operator": "gt"},                # no value
                {"type": "and", "rules": []},
                {"field": "event.total", "operator": "exists"}):
        cond.config = bad
        assert "bad_config" in codes(au.lint(f, template_map=TEMPLATE_IDS), "block"), bad


# ---------------------------------------------------------------- pacing warnings (both ways)

def test_back_to_back_emails_warn():
    f = flow([trigger(), email("first"), email("second", "restock")],
             [Connection("start", "first"), Connection("first", "second")])
    issues = au.lint(f, template_map=TEMPLATE_IDS)
    assert [(i.level, i.code, i.step_key) for i in issues] == [("warn", "back_to_back", "second")]


def test_too_many_emails_in_a_week_warn():
    steps, conns, prev = [trigger()], [], "start"
    for n in range(4):
        steps += [delay(f"wait_{n}", "1 day"), email(f"email_{n}")]
        conns += [Connection(prev, f"wait_{n}"), Connection(f"wait_{n}", f"email_{n}")]
        prev = f"email_{n}"
    f = flow(steps, conns)
    assert codes(au.lint(f, template_map=TEMPLATE_IDS)) == {"too_many_emails"}
    assert au.lint(f, template_map=TEMPLATE_IDS, max_per_7_days=4) == []


def test_delays_that_shift_the_time_of_day_warn_about_quiet_hours():
    f = good_flow()
    f.steps[2].config["duration"] = "12 hours"
    issues = au.lint(f, template_map=TEMPLATE_IDS)
    assert [(i.code, i.step_key) for i in issues] == [("quiet_hours", "second")]
    assert au.lint(f, template_map=TEMPLATE_IDS, quiet_hours=None) == []
    f.steps[2].config["duration"] = "1 hour"                # an hour's shift is fine
    assert au.lint(f, template_map=TEMPLATE_IDS) == []


def test_a_wait_without_timeout_warns():
    f = au.abandoned_cart()
    del next(s for s in f.steps if s.key == "wait_for_order").config["timeout"]
    assert "no_timeout" in codes(au.lint(f, template_map=TEMPLATE_IDS), "warn")


def test_parse_duration():
    assert [au.parse_duration(t) for t in ("1 hour", "3 days", "30 minutes", "1 week", "23 hours", "2.5 hrs")] == \
        [1, 72, 0.5, 168, 23, 2.5]
    assert au.parse_duration("soon") is None and au.parse_duration(None) is None


# ---------------------------------------------------------------- simulate

def test_abandoned_cart_without_an_order_sends_the_reminder():
    trail = au.simulate(au.abandoned_cart(), events={"order.placed": False})
    assert [r["key"] for r in trail if r.get("would_send")] == ["reminder"]
    by_key = {r["key"]: r for r in trail}
    assert by_key["wait_for_order"]["branch"] == "timeout" and by_key["ordered"]["branch"] == "no"
    assert by_key["wait_1_hour"]["detail"] == "Waits 1 hour."
    assert trail[-1]["type"] == "end"
    assert "nothing is sent" in by_key["reminder"]["detail"]


def test_abandoned_cart_with_an_order_ends_without_email():
    trail = au.simulate(au.abandoned_cart(), events={"order.placed": True})
    assert not any(r.get("would_send") for r in trail)
    assert [r["key"] for r in trail] == ["start", "wait_1_hour", "wait_for_order", "ordered", None]
    assert trail[-1]["type"] == "end" and "on purpose" in trail[-1]["detail"]


def test_simulate_stops_when_it_cant_decide():
    trail = au.simulate(au.abandoned_cart())                    # nobody said whether the order arrives
    assert trail[-1]["type"] == "stop" and "order.placed" in trail[-1]["detail"]
    assert not any(r.get("would_send") for r in trail)


def test_win_back_is_decided_by_contact_fields():
    clicked = au.simulate(au.win_back(), contact={"properties": {"win_back_clicked": "yes"}})
    assert "add_lapsed" not in [r["key"] for r in clicked] and clicked[-1]["type"] == "end"
    ignored = au.simulate(au.win_back(), contact={"first_name": "Test"})
    assert [r["key"] for r in ignored][-2:] == ["add_lapsed", None]
    assert [r["key"] for r in ignored if r.get("would_send")] == ["win_back_email"]
    assert au.simulate(au.win_back())[-1]["type"] == "stop"   # no contact given: can't decide


def test_welcome_and_post_purchase_walk_to_the_end():
    welcome = au.simulate(au.welcome())
    assert [r["key"] for r in welcome if r.get("would_send")] == ["welcome_email", "best_sellers"]
    assert welcome[-1] == {"key": None, "type": "end", "label": "End", "detail": "No next step: the run is complete."}
    assert [r["key"] for r in au.simulate(au.post_purchase()) if r.get("would_send")] == ["check_in"]


def test_simulate_guards_against_loops():
    f = good_flow()
    f.connections.append(Connection("second", "first"))
    trail = au.simulate(f, max_steps=10)
    assert trail[-1]["type"] == "stop" and "loop" in trail[-1]["detail"]


# ---------------------------------------------------------------- Resend's shape

def test_to_resend_matches_resends_documented_example():
    # https://resend.com/docs/api-reference/automations/create-automation ("Welcome series"); the
    # connection "type" is the documented default (see the Retrieve Automation response).
    documented = {"name": "Welcome series",
                  "steps": [{"key": "start", "type": "trigger", "config": {"event_name": "user.created"}},
                            {"key": "welcome", "type": "send_email",
                             "config": {"template": {"id": "34a080c9-b17d-4187-ad80-5af20266e535"}}}],
                  "connections": [{"from": "start", "to": "welcome", "type": "default"}]}
    f = Flow("auto_doc", "Welcome series", "", [Step("start", "trigger", {"event_name": "user.created"}),
                                               Step("welcome", "send_email", {"template": {"local": "welcome"}})],
             [Connection("start", "welcome")])
    assert au.to_resend(f, {"welcome": "34a080c9-b17d-4187-ad80-5af20266e535"}) == documented


def test_to_resend_matches_resends_documented_condition_example():
    # https://resend.com/docs/dashboard/automations/condition ("Plan-based Welcome").
    documented = {"name": "Plan-based Welcome",
                  "steps": [{"key": "start", "type": "trigger", "config": {"event_name": "user.created"}},
                            {"key": "check_plan", "type": "condition",
                             "config": {"type": "rule", "field": "event.plan", "operator": "eq", "value": "pro"}},
                            {"key": "send_pro_email", "type": "send_email",
                             "config": {"template": {"id": "pro-welcome-template-id"}}},
                            {"key": "send_free_email", "type": "send_email",
                             "config": {"template": {"id": "free-welcome-template-id"}}}],
                  "connections": [{"from": "start", "to": "check_plan", "type": "default"},
                                  {"from": "check_plan", "to": "send_pro_email", "type": "condition_met"},
                                  {"from": "check_plan", "to": "send_free_email", "type": "condition_not_met"}]}
    f = au.flow_from_dict(documented)                     # Resend's spelling of connections is accepted too
    assert [c.branch for c in f.connections] == [None, "yes", "no"]
    assert au.to_resend(f, {}) == documented
    trail = au.simulate(f, payload={"plan": "pro"})
    assert [r["key"] for r in trail if r.get("would_send")] == ["send_pro_email"]


def test_to_resend_abandoned_cart_shape():
    body = au.to_resend(au.abandoned_cart(), TEMPLATE_IDS)
    assert set(body) == {"name", "steps", "connections"}           # no status: Resend defaults to disabled
    assert body["steps"][0]["type"] == "trigger"
    assert all(set(s) == {"key", "type", "config"} for s in body["steps"])
    assert all(set(c) == {"from", "to", "type"} and c["type"] in CONNECTION_TYPES for c in body["connections"])
    assert {(c["from"], c["to"], c["type"]) for c in body["connections"]} == {
        ("start", "wait_1_hour", "default"), ("wait_1_hour", "wait_for_order", "default"),
        ("wait_for_order", "ordered", "event_received"), ("wait_for_order", "ordered", "timeout"),
        ("ordered", "reminder", "condition_not_met")}             # the deliberate END isn't sent
    reminder = next(s for s in body["steps"] if s["key"] == "reminder")
    assert reminder["config"] == {"template": {"id": TEMPLATE_IDS["abandoned_cart"]}}
    assert "local" not in json.dumps(body)


def test_to_resend_refuses_unmapped_placeholders():
    with pytest.raises(ValueError, match="abandoned_cart"):
        au.to_resend(au.abandoned_cart(), {})
    with pytest.raises(ValueError, match="lapsed"):
        au.to_resend(au.win_back(), TEMPLATE_IDS)                 # the segment isn't mapped yet
    body = au.to_resend(au.win_back(), TEMPLATE_IDS, SEGMENT_IDS)
    assert next(s for s in body["steps"] if s["key"] == "add_lapsed")["config"] == {"segment_id": SEGMENT_IDS["lapsed"]}


def test_to_resend_does_not_change_the_flow():
    f = au.abandoned_cart()
    before = copy.deepcopy(au.flow_to_dict(f))
    au.to_resend(f, TEMPLATE_IDS)
    assert au.flow_to_dict(f) == before


@pytest.mark.parametrize("name", sorted(au.PRESETS))
def test_flows_round_trip_through_json(name):
    f = au.PRESETS[name]()
    assert au.flow_from_dict(json.loads(json.dumps(au.flow_to_dict(f)))) == f


# ---------------------------------------------------------------- syncing as a draft (fake Resend)

class FakeTransport:
    def __init__(self):
        self.calls = []

    def __call__(self, method, path, params, body):
        self.calls.append((method, path, copy.deepcopy(body)))
        if (method, path) == ("GET", "/events"):
            return {"has_more": False, "data": [{"id": "e1", "name": "order.placed"}]}
        return {"object": "automation", "id": "resend-auto-1"}


def test_sync_creates_missing_events_and_a_disabled_automation():
    fake = FakeTransport()
    c = ResendClient(transport=fake, allow_writes=True)
    synced = au.sync_to_resend(c, au.abandoned_cart(), TEMPLATE_IDS)
    assert (synced.resend_id, synced.status) == ("resend-auto-1", "synced")
    writes = [(m, p, b) for m, p, b in fake.calls if m != "GET"]
    assert writes[0] == ("POST", "/events", {"name": "cart.abandoned"})        # order.placed already exists
    assert writes[1][:2] == ("POST", "/automations") and writes[1][2]["status"] == "disabled"
    assert len(writes) == 2

    au.sync_to_resend(c, synced, TEMPLATE_IDS)                                 # second sync updates in place
    method, path, body = fake.calls[-1]
    assert (method, path) == ("PATCH", "/automations/resend-auto-1") and "status" not in body


def test_sync_refuses_a_blocked_flow_before_calling_resend():
    fake = FakeTransport()
    with pytest.raises(ValueError, match="Fix these first"):
        au.sync_to_resend(ResendClient(transport=fake, allow_writes=True), au.abandoned_cart(), {})
    assert fake.calls == []
