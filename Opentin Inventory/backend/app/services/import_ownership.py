"""Private import ownership, captured from the existing verified auth dependency."""
from dataclasses import dataclass
from uuid import UUID

from fastapi import Depends, HTTPException

from app.core.config import Settings, get_settings
from app.models.auth import User
from app.services.auth import require_authenticated_user


@dataclass(frozen=True)
class ImportOwner:
    kind: str
    key: str | None


def valid_owner(kind: str, key: str | None) -> bool:
    if kind == "optional":
        return key is None
    if kind != "user" or not isinstance(key, str):
        return False
    try:
        return str(UUID(key)) == key
    except ValueError:
        return False


def require_import_owner(user: User | None = Depends(require_authenticated_user), settings: Settings = Depends(get_settings)) -> ImportOwner:
    if user is not None and valid_owner("user", user.import_owner_key):
        return ImportOwner("user", user.import_owner_key)
    if user is None and not settings.opentin_os_mode and not settings.auth_required:
        return ImportOwner("optional", None)
    raise HTTPException(status_code=401, detail="A verified Inventory identity is required.")


def owns_import(resource, owner: ImportOwner) -> bool:
    return valid_owner(resource.owner_kind, resource.owner_key) and valid_owner(owner.kind, owner.key) and (resource.owner_kind, resource.owner_key) == (owner.kind, owner.key)


def owner_filter(model, owner: ImportOwner):
    if not valid_owner(owner.kind, owner.key):
        return False
    return (model.owner_kind == owner.kind) & (model.owner_key == owner.key)
