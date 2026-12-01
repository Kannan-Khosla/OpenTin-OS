"""Typed, explicit JSON allow trees. Undeclared operational contracts stay closed."""
from dataclasses import dataclass
from enum import StrEnum
import math
import re


class OutputKind(StrEnum):
    JSON = "json"
    FILE = "file"
    REDIRECT = "redirect"
    EMPTY = "empty"


@dataclass(frozen=True)
class AllowedFields:
    fields: dict
    optional: frozenset[str] = frozenset()
    absent: frozenset[str] = frozenset()


@dataclass(frozen=True)
class ListOf:
    item: object


@dataclass(frozen=True)
class Nullable:
    value: object


@dataclass(frozen=True)
class LiteralStrings:
    values: frozenset[str]


@dataclass(frozen=True)
class FixedStrings:
    """Replace a typed text list with declared neutral text, independent of its contents."""
    values: tuple[str, ...]


@dataclass(frozen=True)
class StringPattern:
    pattern: str


@dataclass(frozen=True)
class OneOf:
    choices: tuple[object, ...]


@dataclass(frozen=True)
class ProjectedValue:
    """An owning module transforms a fresh typed value into a declared output tree."""
    input_tree: object
    output_tree: object
    projector: object


def valid_tree(tree) -> bool:
    if isinstance(tree, ProjectedValue):
        return valid_tree(tree.input_tree) and valid_tree(tree.output_tree) and callable(tree.projector)
    if any(tree is scalar for scalar in (str, int, float, bool, type(None))):
        return True
    if isinstance(tree, (ListOf, Nullable)):
        return valid_tree(tree.item if isinstance(tree, ListOf) else tree.value)
    if isinstance(tree, FixedStrings):
        return type(tree.values) is tuple and all(type(value) is str for value in tree.values)
    if isinstance(tree, StringPattern):
        try:
            return type(tree.pattern) is str and bool(tree.pattern) and re.compile(tree.pattern) is not None
        except re.error:
            return False
    if isinstance(tree, LiteralStrings):
        return type(tree.values) is frozenset and bool(tree.values) and all(type(value) is str for value in tree.values)
    if isinstance(tree, OneOf):
        return type(tree.choices) is tuple and bool(tree.choices) and all(valid_tree(choice) for choice in tree.choices)
    return (isinstance(tree, AllowedFields) and type(tree.fields) is dict and type(tree.optional) is frozenset
            and type(tree.absent) is frozenset and all(type(key) is str for key in tree.absent)
            and not tree.absent & tree.fields.keys()
            and tree.optional <= tree.fields.keys()
            and all(type(key) is str and valid_tree(value) for key, value in tree.fields.items()))


def project_tree(value, tree):
    """Build a fresh tree; reject type mismatches instead of copying unknown objects."""
    if isinstance(tree, ProjectedValue):
        fresh = project_tree(value, tree.input_tree)
        return project_tree(tree.projector(fresh), tree.output_tree)
    if isinstance(tree, FixedStrings):
        project_tree(value, ListOf(str))
        return list(tree.values)
    if isinstance(tree, StringPattern):
        if type(value) is str and re.fullmatch(tree.pattern, value):
            return value
        raise ValueError("Undeclared response text.")
    if isinstance(tree, LiteralStrings):
        if type(value) is str and value in tree.values:
            return value
        raise ValueError("Undeclared response text.")
    if isinstance(tree, OneOf):
        for choice in tree.choices:
            try:
                return project_tree(value, choice)
            except ValueError:
                continue
        raise ValueError("Invalid response variant.")
    if isinstance(tree, AllowedFields):
        if (type(value) is not dict or not (tree.fields.keys() - tree.optional) <= value.keys()
                or tree.absent & value.keys()):
            raise ValueError("Invalid object response.")
        return {key: project_tree(value[key], child) for key, child in tree.fields.items() if key in value}
    if isinstance(tree, ListOf):
        if type(value) is not list:
            raise ValueError("Invalid list response.")
        return [project_tree(item, tree.item) for item in value]
    if isinstance(tree, Nullable):
        return None if value is None else project_tree(value, tree.value)
    if tree is float and type(value) in (float, int) and math.isfinite(value):
        return value
    if type(value) is tree and tree in (str, int, bool, type(None)):
        return value
    raise ValueError("Invalid scalar response.")


CAPABILITIES_TREE = AllowedFields({key: bool for key in (
    "inventoryRead", "inventoryCatalogWrite", "inventoryStockWrite",
    "inventoryExport", "inventoryAdmin", "inventoryFinanceRead",
)})
OWN_USER_TREE = AllowedFields({
    "authenticated": bool, "auth_required": bool,
    "user": AllowedFields({"id": int, "email": str, "display_name": str}),
    "inventoryCapabilitiesVersion": int, "inventoryCapabilities": CAPABILITIES_TREE,
})
READINESS_TREE = AllowedFields({
    "status": str, "service": str, "environment": str,
    "checks": ListOf(AllowedFields({"name": str, "ready": bool, "message": str, "count": Nullable(int)})),
})
