export interface Page<T> {
  items: T[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

/** Returns one page of `items`. `page` is 1-based, as sent by the API clients. */
export function paginate<T>(items: T[], page: number, pageSize: number): Page<T> {
  const total = items.length;
  const totalPages = Math.ceil(total / pageSize);
  const start = page * pageSize;
  const end = start + pageSize;
  return { items: items.slice(start, end), page, pageSize, total, totalPages };
}
