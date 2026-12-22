export interface SarifResult {
  ruleId: string;
  message: { text: string };
  /** Set by the analyzer. CodeQL's primaryLocationLineHash is a hash of the line's text. */
  partialFingerprints?: Record<string, string>;
  location: { path: string; startLine: number };
}

export interface ToolFinding {
  id: string;
  ruleId: string;
  path: string;
  line: number;
  message: string;
}
