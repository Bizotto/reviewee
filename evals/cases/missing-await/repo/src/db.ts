export interface Db {
  update(table: string, id: string, values: Record<string, unknown>): Promise<void>;
  select(table: string, where: Record<string, unknown>): Promise<Array<{ id: string; expiresAt: number }>>;
}
