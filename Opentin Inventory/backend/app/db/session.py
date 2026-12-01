from collections.abc import Generator

from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import Settings, get_settings


def postgres_connect_args(settings: Settings) -> dict:
    if settings.opentin_os_mode and not settings.opentin_inventory_schema:
        raise RuntimeError("OpenTin OS requires a dedicated OPENTIN_INVENTORY_SCHEMA for PostgreSQL.")
    args = {"options": f"-csearch_path={settings.opentin_inventory_schema}"} if settings.opentin_inventory_schema else {}
    if settings.opentin_os_mode and settings.is_hosted:
        args.update(sslmode="verify-full", sslrootcert=settings.opentin_inventory_database_ca_file)
    return args


def make_engine(database_url: str | None = None, settings: Settings | None = None):
    settings = settings or get_settings()
    url = database_url or settings.database_url
    if url.startswith(("postgres://", "postgresql://")):
        url = f"postgresql+psycopg://{url.split('://', 1)[1]}"
    postgres = url.startswith("postgresql+")
    connect_args = {"check_same_thread": False} if url.startswith("sqlite") else postgres_connect_args(settings) if postgres else {}
    pool_options = {"pool_size": 4, "max_overflow": 0} if postgres else {}
    return create_engine(url, pool_pre_ping=True, connect_args=connect_args, **pool_options)


engine = make_engine()
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False)


def get_db() -> Generator[Session, None, None]:
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def init_db(database_engine=None) -> None:
    from app.models import Base

    Base.metadata.create_all(bind=database_engine or engine)
