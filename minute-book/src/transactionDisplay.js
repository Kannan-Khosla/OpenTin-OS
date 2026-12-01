export function canManageCounterSale(transaction) {
  return transaction?.source === "woocommerce" && transaction.type === "sale" && transaction.channel !== "website";
}

export function transactionChannel(transaction) {
  if (transaction.channel === "website") return "Website";
  if (transaction.source === "woocommerce") return "Counter sale";
  return transaction.type === "expense" ? "Expense book" : "Local workspace";
}
