import type { AgentResult, Finding, Language, RuleLevel, Severity, Verdict } from "./types.js";

type Category = Finding["category"];
type PartialStatus = Exclude<AgentResult["status"], "complete">;

export interface Messages {
  severity: Record<Severity, string>;
  category: Record<Category, string>;
  level: Record<RuleLevel, string>;
  likely: string;
  failureScenario: string;
  suggestion: string;
  title: string;
  noIssues: (files: number) => string;
  foundCount: (n: number) => string;
  outsideDiffHeading: string;
  skippedHeading: (n: number) => string;
  partialWarning: Record<PartialStatus, string>;
  incrementalNote: (sha7: string) => string;
  footer: (model: string, requests: number, costUsd: number, seconds: number) => string;
  exceptionsHeading: (n: number) => string;
  exceptionAddedInPr: string;
  rejectedExceptionsHeading: string;
  rejectedException: Record<"missing_reason" | "protected", string>;
  triageHeading: (n: number) => string;
  verdict: Record<Verdict | "unclassified", string>;
  why: string;
  alsoIn: string;
  commentedInline: string;
  notTriaged: (n: number) => string;
  reportErrors: (n: number) => string;
}

const usd = (n: number) => `~$${n.toFixed(2)}`;
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export const messages: Record<Language, Messages> = {
  "pt-BR": {
    severity: { critical: "crítico", high: "alto", medium: "médio", low: "baixo" },
    category: {
      bug: "bug",
      security: "segurança",
      performance: "desempenho",
      concurrency: "concorrência",
      "api-misuse": "uso incorreto de API",
      "data-loss": "perda de dados",
      architecture: "arquitetura",
      maintainability: "manutenibilidade",
    },
    level: { error: "erro", warning: "aviso", info: "info" },
    likely: "provável",
    failureScenario: "Cenário de falha",
    suggestion: "Sugestão",
    title: "Claude Review",
    noIssues: (n) => `Nenhum problema encontrado em ${n} ${plural(n, "arquivo", "arquivos")}.`,
    foundCount: (n) => `${n} ${plural(n, "problema encontrado", "problemas encontrados")}`,
    outsideDiffHeading: "Achados fora das linhas do diff",
    skippedHeading: (n) => `${n} ${plural(n, "arquivo ignorado", "arquivos ignorados")}`,
    partialWarning: {
      max_turns:
        "A revisão foi interrompida ao atingir o limite de turnos e pode estar incompleta.",
      max_tokens:
        "A revisão foi interrompida ao atingir o limite de tokens e pode estar incompleta.",
      refusal: "O modelo recusou continuar a revisão, então o resultado é parcial.",
      error: "Ocorreu um erro durante a revisão, então o resultado é parcial.",
    },
    incrementalNote: (sha) => `Revisei apenas as mudanças desde ${sha}.`,
    footer: (model, req, cost, s) =>
      `${model} · ${req} ${plural(req, "requisição", "requisições")} · ${usd(cost)} · ${Math.round(s)}s`,
    exceptionsHeading: (n) =>
      `${n} ${plural(n, "achado suprimido", "achados suprimidos")} por exceção`,
    exceptionAddedInPr: "exceção adicionada neste PR",
    rejectedExceptionsHeading: "Exceções não aplicadas",
    rejectedException: {
      missing_reason: "sem justificativa (use `reviewee-ignore ID -- motivo`)",
      protected: "regra protegida, não pode ser ignorada",
    },
    triageHeading: (n) =>
      `Triagem de ${n} ${plural(n, "achado das ferramentas", "achados das ferramentas")}`,
    verdict: {
      confirmed: "confirmado",
      false_positive: "falso positivo",
      uncertain: "incerto",
      accepted: "aceito",
      unclassified: "sem veredito",
    },
    why: "Por quê",
    alsoIn: "Também em",
    commentedInline: "comentado na linha",
    notTriaged: (n) =>
      `${n} ${plural(n, "achado não foi triado", "achados não foram triados")} (limite de tool_reports.max_findings).`,
    reportErrors: (n) =>
      `${n} ${plural(n, "relatório não pôde ser lido", "relatórios não puderam ser lidos")}`,
  },
  en: {
    severity: { critical: "critical", high: "high", medium: "medium", low: "low" },
    category: {
      bug: "bug",
      security: "security",
      performance: "performance",
      concurrency: "concurrency",
      "api-misuse": "API misuse",
      "data-loss": "data loss",
      architecture: "architecture",
      maintainability: "maintainability",
    },
    level: { error: "error", warning: "warning", info: "info" },
    likely: "likely",
    failureScenario: "Failure scenario",
    suggestion: "Suggestion",
    title: "Claude Review",
    noIssues: (n) => `No issues found in ${n} ${plural(n, "file", "files")}.`,
    foundCount: (n) => `${n} ${plural(n, "issue found", "issues found")}`,
    outsideDiffHeading: "Findings outside the diff lines",
    skippedHeading: (n) => `${n} ${plural(n, "file skipped", "files skipped")}`,
    partialWarning: {
      max_turns: "The review stopped at the turn limit and may be incomplete.",
      max_tokens: "The review stopped at the token limit and may be incomplete.",
      refusal: "The model declined to continue the review, so the result is partial.",
      error: "An error occurred during the review, so the result is partial.",
    },
    incrementalNote: (sha) => `Reviewed only the changes since ${sha}.`,
    footer: (model, req, cost, s) =>
      `${model} · ${req} ${plural(req, "request", "requests")} · ${usd(cost)} · ${Math.round(s)}s`,
    exceptionsHeading: (n) => `${n} ${plural(n, "finding", "findings")} suppressed by exception`,
    exceptionAddedInPr: "exception added in this PR",
    rejectedExceptionsHeading: "Exceptions not applied",
    rejectedException: {
      missing_reason: "no justification (use `reviewee-ignore ID -- reason`)",
      protected: "protected rule, cannot be ignored",
    },
    triageHeading: (n) => `Triage of ${n} tool ${plural(n, "finding", "findings")}`,
    verdict: {
      confirmed: "confirmed",
      false_positive: "false positive",
      uncertain: "uncertain",
      accepted: "accepted",
      unclassified: "no verdict",
    },
    why: "Why",
    alsoIn: "Also in",
    commentedInline: "commented on line",
    notTriaged: (n) =>
      `${n} ${plural(n, "finding was", "findings were")} not triaged (tool_reports.max_findings limit).`,
    reportErrors: (n) =>
      `${n} ${plural(n, "report could not be read", "reports could not be read")}`,
  },
};
