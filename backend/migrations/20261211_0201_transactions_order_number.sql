-- Human-readable receipt number for POS sales (for example "ORDER #A001-K3QZ").
-- transactions.id is now always a client-generated UUID so checkout validation and
-- offline replay accept it; the short number the cashier and customer see lives here.
alter table public.transactions
  add column if not exists order_number text;
