export function checkoutItems(lines, { store, bucket, locations = {} }) {
  return lines.map((product) => {
    const item = { productId: product.id, quantity: product.quantity };
    if (!store) return item;
    if (product.selectionMode !== "location") {
      if (!["real", "fake"].includes(bucket)) throw new Error("Choose the stock bucket for this sale.");
      return { ...item, bucket };
    }
    const locationId = String(locations[product.id] || "");
    const location = product.locations?.find((candidate) => String(candidate.id) === locationId);
    if (!location) throw new Error(`Choose the stock location for ${product.name}.`);
    if (!Number.isSafeInteger(product.quantity) || product.quantity <= 0 || product.quantity > Number(location.available)) throw new Error(`The selected location does not have enough ${product.name}.`);
    return { ...item, locationId };
  });
}
