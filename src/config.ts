import { parse } from "yaml";
import { type Config, ConfigSchema } from "./types.js";

export interface ConfigOverrides {
  model?: string;
  effort?: string;
  max_findings?: number;
}

/** Parses `.review-agent.yml` text, applies action-input overrides and validates. */
export function parseConfig(yamlText: string | null, overrides: ConfigOverrides): Config {
  let raw: unknown = {};
  if (yamlText !== null && yamlText.trim() !== "") {
    try {
      raw = parse(yamlText) ?? {};
    } catch (err) {
      throw new Error(`Invalid .review-agent.yml: ${(err as Error).message}`);
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Invalid .review-agent.yml: top level must be a mapping");
    }
  }

  const merged: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  if (overrides.model) merged.model = overrides.model;
  if (overrides.effort) merged.effort = overrides.effort;
  if (overrides.max_findings !== undefined && !Number.isNaN(overrides.max_findings)) {
    merged.max_findings = overrides.max_findings;
  }

  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid .review-agent.yml: ${issues}`);
  }
  return parsed.data;
}
