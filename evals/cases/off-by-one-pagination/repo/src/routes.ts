import { paginate } from "./pagination.js";

export function listProducts(all: string[], query: { page?: string }) {
  // The public API documents `page` as 1-based; the first page is page=1.
  const page = Number(query.page ?? "1");
  return paginate(all, page, 20);
}
