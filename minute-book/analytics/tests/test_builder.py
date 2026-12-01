"""The automation builder's editing: blocks go where they're dropped, branches stay intact, the tree draws them."""
from dashboard import automations as auto
from dashboard.workspace import flow_tree, insert_step, remove_step

DESIGNS = [{"id": "tpl_x", "name": "X"}]


def _outs(flow, key):
    return sorted((c.to_key, c.branch or "") for c in flow.connections if c.from_key == key)


def test_insert_between_two_steps():
    flow = auto.welcome("auto_t1")
    new = insert_step(flow, "welcome_email", "delay", designs=DESIGNS)
    assert _outs(flow, "welcome_email") == [(new, "")]
    assert _outs(flow, new) == [("wait_3_days", "")]
    assert not [i for i in auto.lint(flow, template_map={"welcome": "r1", "restock": "r2"}) if i.level == "block"]


def test_if_else_splits_yes_onwards_and_no_to_the_end():
    flow = auto.welcome("auto_t2")
    new = insert_step(flow, "welcome_email", "condition", designs=DESIGNS)
    assert _outs(flow, new) == [("end", "no"), ("wait_3_days", "yes")]
    tree = flow_tree(flow)
    split = tree["root"]["next"]["next"]
    assert split["kind"] == "split" and [b["branch"] for b in split["branches"]] == ["yes", "no"]
    assert split["branches"][1]["child"]["kind"] == "end"


def test_blocks_can_go_inside_a_branch_that_ended():
    flow = auto.abandoned_cart("auto_t3")
    new = insert_step(flow, "ordered", "send_email", branch="yes", designs=DESIGNS)
    assert ("ordered", new, "yes") in {(c.from_key, c.to_key, c.branch) for c in flow.connections}
    assert _outs(flow, new) == []                      # it was the end of that branch, so the run ends after it
    assert insert_step(flow, "ordered", "delay") is None   # a branching step needs a branch named


def test_a_wait_whose_outcomes_join_is_drawn_once():
    tree = flow_tree(auto.abandoned_cart("auto_t4"))
    wait = tree["root"]["next"]["next"]
    assert wait["step"].key == "wait_for_order" and wait["merged"] == "event arrives or time runs out"
    assert not tree["orphans"]


def test_remove_joins_neighbours_and_refuses_live_splits():
    flow = auto.welcome("auto_t5")
    assert remove_step(flow, "wait_3_days")
    assert _outs(flow, "welcome_email") == [("best_sellers", "")]
    assert not remove_step(flow, "start")
    flow2 = auto.welcome("auto_t6")
    cond = insert_step(flow2, "welcome_email", "condition", designs=DESIGNS)
    insert_step(flow2, cond, "send_email", branch="no", designs=DESIGNS)
    assert not remove_step(flow2, cond)                # both branches lead somewhere: nothing silently cut off
