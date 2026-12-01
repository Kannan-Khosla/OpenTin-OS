from dashboard.contract import iter_metrics
from dashboard.glossary import BY_PATH, GLOSSARY

UNITS = {"count", "ratio", "cad", "words", "chars", "position", "list"}


def test_every_metric_has_exactly_one_entry(demo, real):
    paths = [d.path for d in GLOSSARY]
    assert len(paths) == len(set(paths)), "duplicate glossary entries"
    for payload in (demo, real):
        assert {p for p, _ in iter_metrics(payload)} == set(BY_PATH)


def test_entries_are_complete():
    for d in GLOSSARY:
        assert d.unit in UNITS, d.path
        assert d.name and d.definition and d.formula and d.source, d.path
