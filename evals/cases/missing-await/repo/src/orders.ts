import type { Db } from "./db.js";

export async function archiveExpiredOrders(db: Db, now: number): Promise<number> {
  const orders = await db.select("orders", { status: "open" });
  let archived = 0;
  for (const order of orders) {
    if (order.expiresAt < now) {
      db.update("orders", order.id, { status: "archived" });
      archived++;
    }
  }
  return archived;
}
