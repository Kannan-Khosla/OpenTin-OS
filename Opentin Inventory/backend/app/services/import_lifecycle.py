"""Process-owned exclusion for stored previews, including per-row stock commits."""
from contextlib import contextmanager
from functools import wraps
from hashlib import sha256
from inspect import signature
import os
from pathlib import Path
import tempfile

from fastapi import HTTPException
from sqlalchemy import text

if os.name == 'nt':  # Windows development machines: msvcrt byte-range lock instead of flock
    import msvcrt

    def _try_lock(descriptor):
        try:
            msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        except OSError:
            raise BlockingIOError from None

    def _unlock(descriptor):
        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
else:
    import fcntl

    def _try_lock(descriptor):
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def _unlock(descriptor):
        pass  # flock is released when the descriptor closes


def preview_busy():
    return HTTPException(status_code=409, detail={'code': 'preview_in_progress', 'message': 'This import preview is in use. Retry after the current request completes.'})


def preview_interrupted():
    return HTTPException(status_code=409, detail={'code': 'preview_interrupted', 'message': 'The import connection was interrupted. Retry this preview to recover the import.'})


@contextmanager
def preview_exclusion(db, preview_id):
    # Only persisted-preview entry points call this; their prefix is an owner lookup.
    if db.new or db.dirty or db.deleted:
        raise RuntimeError('Preview exclusion must precede changes to the request transaction.')
    original_bind = db.bind
    engine = db.get_bind()
    db.rollback()
    if engine.dialect.name == 'postgresql':
        key = int.from_bytes(sha256(f'opentin-import-preview:{preview_id}'.encode()).digest()[:8], 'big', signed=True)
        with engine.connect() as connection:
            acquired = False
            try:
                acquired = connection.scalar(text('SELECT pg_try_advisory_lock(:key)'), {'key': key})
                connection.commit()
                if not acquired:
                    raise preview_busy()
                # An externally owned Connection stays checked out through Session.commit().
                db.bind = connection
                yield
            except Exception:
                if connection.invalidated:
                    raise preview_interrupted() from None
                raise
            finally:
                try:
                    db.rollback()
                    if acquired and not connection.invalidated:
                        if not connection.scalar(text('SELECT pg_advisory_unlock(:key)'), {'key': key}):
                            raise RuntimeError('Preview exclusion was not owned by this connection.')
                        connection.commit()
                except BaseException as error:
                    disconnected = connection.invalidated
                    connection.invalidate()
                    if disconnected and isinstance(error, Exception):
                        raise preview_interrupted() from None
                    raise
                finally:
                    db.bind = original_bind
    else:
        database = engine.url.database
        identity = str(Path(database).resolve()) if database and database != ':memory:' else str(id(engine))
        digest = sha256(f'{identity}:{preview_id}'.encode()).hexdigest()
        directory = Path(tempfile.gettempdir()) / 'opentin-import-locks'
        directory.mkdir(mode=0o700, exist_ok=True)
        descriptor = os.open(directory / digest, os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0), 0o600)
        locked = False
        try:
            try:
                _try_lock(descriptor)
                locked = True
            except BlockingIOError:
                raise preview_busy() from None
            yield
        finally:
            db.rollback()
            try:
                if locked:
                    _unlock(descriptor)
            finally:
                os.close(descriptor)


def serialized_preview(function):
    parameters = signature(function)
    @wraps(function)
    def operation(*args, **kwargs):
        arguments = parameters.bind(*args, **kwargs).arguments
        preview, db = arguments["preview"], arguments["db"]
        preview_id = preview.id
        owner = preview.owner_kind, preview.owner_key
        with preview_exclusion(db, preview_id):
            db.refresh(preview)
            if (preview.owner_kind, preview.owner_key) != owner:
                raise HTTPException(status_code=403, detail={'code': 'preview_access_denied', 'message': 'This import preview belongs to another user.'})
            return function(*args, **kwargs)
    return operation
