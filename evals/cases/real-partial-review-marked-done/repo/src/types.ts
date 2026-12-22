export interface Finding {
  path: string;
  line: number;
  severity: "high" | "medium" | "low";
  title: string;
}

export interface Review {
  body: string;
}

export interface ReviewComment extends Finding {
  resolved: boolean;
}

export interface AgentResult {
  /** "complete", or why the agent stopped before looking at everything. */
  status: "complete" | "max_turns" | "max_tokens" | "error";
  findings: Finding[];
  summary: string;
}
