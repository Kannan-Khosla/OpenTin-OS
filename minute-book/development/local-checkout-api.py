"""Isolated invented stock for the local checkout demonstration; never a deploy entry point."""
import json
import os
from pathlib import Path

assert os.environ.get('APP_ENV') == 'test' and not os.environ.get('DYNO')
root = Path(os.environ['OPENTIN_LOCAL_CHECKOUT_DIR']).resolve()
settings = json.loads((root / 'settings.json').read_text())
database_url = os.environ['DATABASE_URL']
if database_url.startswith('postgresql'):
    from urllib.parse import urlparse
    target = urlparse(database_url.replace('postgresql+psycopg:', 'postgresql:'))
    assert target.hostname == '127.0.0.1' and target.path.startswith('/opentin_wcpay_local_')
    assert os.environ['OPENTIN_INVENTORY_SCHEMA'] == 'opentin_native_checkout'
else:
    assert database_url == 'sqlite:///' + str(root / 'inventory.sqlite')
from app.core.config import Settings
Settings.model_config['env_file'] = None
from app.db.session import engine
from app.models import Base, InventoryItem, InventoryItemLocation, InventoryLocation, WooItemMapping
from app.models.external_checkout import ExternalStockAuthority
from sqlalchemy.orm import Session
from sqlalchemy import event, select

@event.listens_for(engine, 'connect')
def foreign_keys(connection, _record):
    if engine.dialect.name == 'sqlite':
        connection.execute('PRAGMA foreign_keys=ON')

if database_url.startswith('postgresql'):
    from alembic import command
    from alembic.config import Config
    config = Config(str(Path(__file__).resolve().parents[2] / 'Opentin Inventory/backend/alembic.ini'))
    config.set_main_option('script_location', str(Path(__file__).resolve().parents[2] / 'Opentin Inventory/backend/alembic'))
    command.upgrade(config, 'head')
else:
    Base.metadata.create_all(engine)
with Session(engine) as db:
    if not db.scalar(select(ExternalStockAuthority)):
        db.add(ExternalStockAuthority(id=1, instance_id=settings['authorityInstanceId'], generation=1,
            commerce_instance_id=settings['commerceInstanceId'], environment='local_test', active=True))
        products = settings.get('products', [{'productId':101,'name':'Test · Classic Tin','stock':40}, {'productId':102,'name':'Test · Gift Tin','stock':30}])
        for i, product_data in enumerate(products, 1):
            product, name, stock = int(product_data['productId']), product_data['name'], product_data['stock']
            db.add(InventoryLocation(id=i, warehouse='Local test shop', location_code='SHELF-' + str(i), location_name='Test shelf ' + str(i), active=True))
            db.add(InventoryItem(id=i, sku='TEST-' + str(product), description=name, woo_name=name, active=True,
                non_inventory=False, in_stock=stock, allocated=0, sellable=stock, woo_product_id=product,
                woo_product_type='simple', woo_manage_stock=True, unit_cost=5))
            db.flush()
            db.add(InventoryItemLocation(id=i, inventory_item_id=i, location_id=i, active=True,
                warehouse='Local test shop', inventory_location='SHELF-' + str(i), in_stock=stock, allocated=0, sellable=stock))
            db.add(WooItemMapping(item_id=i, woo_product_id=product, active=True))
        db.commit()

from app.main import create_app
from app.services.external_checkout import StockComposition
app = create_app()
app.state.checkout_composition = StockComposition(authority_instance_id=settings['authorityInstanceId'], generation=1,
    commerce_instance_id=settings['commerceInstanceId'], environment='local_test')
app.state.checkout_test_payments = not settings.get('nativeWoo', False)

if __name__ == '__main__':
    import uvicorn
    uvicorn.run(app, host='127.0.0.1', port=int(os.environ['OPENTIN_LOCAL_API_PORT']), access_log=False)
