// Stored catalogue and connection dictionaries can contain finance or administration fields.
export function salesState(state) {
  return {
    mode: state.mode,
    currency: state.currency,
    taxLabel: state.taxLabel,
    businessDate: state.businessDate,
    categories: state.categories,
    products: state.products == null ? state.products : state.products.map(product => ({
      id: product.id,
      name: product.name,
      sku: product.sku,
      priceCents: product.priceCents,
      stock: product.stock,
      category: product.category,
      supported: product.supported,
      available: product.available,
      disabledReason: product.disabledReason,
      bucketInitialized: product.bucketInitialized,
      selectionMode: product.selectionMode,
      locations: product.locations == null ? product.locations : product.locations.map(location => ({
        id: location.id,
        name: location.name,
        warehouse: location.warehouse,
        available: location.available
      }))
    })),
    transactions: [],
    payments: [],
    outbox: [],
    connection: state.connection == null ? state.connection : {
      connected: state.connection.connected,
      inventory: state.connection.inventory == null ? state.connection.inventory : { ready: state.connection.inventory.ready },
      wooPayments: state.connection.wooPayments == null ? state.connection.wooPayments : { testMode: state.connection.wooPayments.testMode }
    },
    catalogue: state.catalogue == null ? state.catalogue : { stale: state.catalogue.stale }
  };
}
