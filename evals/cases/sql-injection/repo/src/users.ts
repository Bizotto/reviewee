import type { Db } from "./db.js";

export interface User {
  id: number;
  name: string;
  email: string;
}

export function searchUsers(db: Db, term: string): Promise<User[]> {
  return db.query<User>("SELECT id, name, email FROM users WHERE name LIKE '%" + term + "%' LIMIT 50");
}
